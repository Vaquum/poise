from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
import json
import tempfile
from pathlib import Path

from github_interface.atoms.issues import linked_issues, provisional_linked_issues


class ProbeClient:
    def __init__(self):
        self.issues = {}
        self.search_requests = 0
        self.graphql_requests = 0
        self.issue_reads = 0
        self.invalid_nodes = None
        self.count = None
        self.extra_issues = {}
        self.recent = []
        self.rest_points = 0
        self.graphql_points = 0

    def charge_rest(self, points=1):
        self.rest_points += points
        if self.rest_points > 900:
            raise RuntimeError("modeled shared REST secondary quota exhausted")

    def charge_graphql(self, points=5):
        self.graphql_points += points
        if self.graphql_points > 2000:
            raise RuntimeError("modeled shared GraphQL secondary quota exhausted")

    async def graphql(self, query, variables):
        self.charge_graphql()
        self.graphql_requests += 1
        if "q" not in variables:
            nodes = [{"number": issue["number"], "title": issue["title"], "body": issue["body"],
                      "state": issue["state"].upper(), "updatedAt": issue["updated_at"]}
                     for issue in self.issues.values()]
            return {"repository": {"issues": {"nodes": nodes, "totalCount": len(nodes),
                                               "pageInfo": {"hasNextPage": False}}}}
        assert 'repo:o/r type:issue in:body "https://github.com/o/r/pull/1"' == variables["q"]
        nodes = [{"__typename": "Issue", "number": number, "updatedAt": issue["updated_at"]}
                 for number, issue in self.issues.items()]
        nodes = self.invalid_nodes if self.invalid_nodes is not None else nodes
        return {"search": {"nodes": nodes, "issueCount": len(nodes) if self.count is None else self.count},
                "repository": {"issues": {"totalCount": len(self.recent), "pageInfo": {"hasNextPage": False},
                                           "nodes": self.recent}}}

    async def get(self, path, params=None):
        self.charge_rest()
        if path == "/search/issues":
            self.search_requests += 1
            if self.search_requests > 30:
                raise RuntimeError("modeled Search quota exhausted")
            return {"items": list(self.issues.values()), "total_count": len(self.issues), "incomplete_results": False}
        self.issue_reads += 1
        number = int(path.rsplit("/", 1)[1])
        return dict(self.extra_issues[number] if number in self.extra_issues else self.issues[number])


class TestProvisionalLinkedIssues(IsolatedAsyncioTestCase):
    async def test_unchanged_publication_checks_leave_modeled_shared_capacity(self):
        from github_interface.behaviors import pr_review
        head, base = "a" * 40, "b" * 40
        client = ProbeClient()
        for number in range(1, 6):
            client.issues[number] = {"number": number, "updated_at": "same", "title": f"Issue {number}", "state": "open",
                                     "body": f"https://github.com/o/r/pull/1 issue {number}"}
        pull = {"head": {"sha": head}, "base": {"sha": base}, "user": {"login": "author"}, "title": "title"}
        source = {"diff": "+changed", "files": [{"filename": "file.py", "status": "modified"}],
                  "excluded_files": [], "coverage": "complete", "merge_base_sha": base,
                  "since_head_sha": None, "review_scope": "complete"}
        async def pull_read(*_):
            client.charge_rest()
            return pull
        async def rest_read(*_):
            client.charge_rest()
            return []
        async def thread_read(*_):
            client.charge_graphql()
            return []
        payload = {"repository": "o/r", "pr": 1, "expected_head": head}
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "get_pull", AsyncMock(side_effect=pull_read)), \
                patch.object(pr_review, "list_inline_comments", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "issue_comments", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "list_review_threads", AsyncMock(side_effect=thread_read)), \
                patch.object(pr_review, "list_reviews", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "review_diff", AsyncMock(return_value=source)):
            previous = await pr_review.run(client, payload)
            client.search_requests = 0
            path = Path(directory) / "basis.json"
            path.write_text(json.dumps({"packet": previous, "force_issues": list(range(1, 6))}))
            for _ in range(20):
                current = await pr_review.run(client, {**payload, "publication_basis": str(path)})
                self.assertFalse(current.pop("_caller_publication_precheck"))
                self.assertEqual(current, previous)
            for _ in range(6):
                await linked_issues(client, "o", "r", 1)
            client.charge_rest(300)
            for _ in range(18):
                client.charge_graphql()
            self.assertEqual((client.search_requests, client.graphql_requests), (26, 40))
            self.assertLess(client.rest_points, 900)
            self.assertLess(client.graphql_points, 2000)

    async def test_publication_check_preserves_search_for_54_same_timestamp_issue_changes(self):
        from github_interface.behaviors import pr_review
        head, base = "a" * 40, "b" * 40
        client = ProbeClient()
        client.issues[1] = {"number": 1, "updated_at": "same", "body": "https://github.com/o/r/pull/1 original",
                            "title": "Issue 1", "state": "open"}
        pull = {"head": {"sha": head}, "base": {"sha": base}, "user": {"login": "author"}, "title": "title"}
        source = {"diff": "+changed", "files": [{"filename": "file.py", "status": "modified"}],
                  "excluded_files": [], "coverage": "complete", "merge_base_sha": base,
                  "since_head_sha": None, "review_scope": "complete"}
        async def pull_read(*_):
            client.charge_rest()
            return pull
        async def rest_read(*_):
            client.charge_rest()
            return []
        async def thread_read(*_):
            client.charge_graphql()
            return []
        payload = {"repository": "o/r", "pr": 1, "expected_head": head}
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "get_pull", AsyncMock(side_effect=pull_read)), \
                patch.object(pr_review, "list_inline_comments", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "issue_comments", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "list_review_threads", AsyncMock(side_effect=thread_read)), \
                patch.object(pr_review, "list_reviews", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "review_diff", AsyncMock(return_value=source)) as rebuild:
            previous = await pr_review.run(client, payload)
            client.search_requests = 0
            rebuild.reset_mock()
            path = Path(directory) / "basis.json"
            for change in range(54):
                client.issues[1] = {"number": 1, "updated_at": "same",
                                    "body": f"https://github.com/o/r/pull/1 evidence {change}", "title": "Issue 1", "state": "open"}
                path.write_text(json.dumps({"packet": previous, "force_issues": [1]}))
                previous = await pr_review.run(client, {**payload, "publication_basis": str(path)})
                self.assertTrue(previous.pop("_caller_publication_precheck"))
                self.assertTrue(previous["linked_issues"][0]["body"].endswith(str(change)))
                if change % 9 == 8:
                    await linked_issues(client, "o", "r", 1)
                    client.charge_rest(50)
                    for _ in range(3):
                        client.charge_graphql()
            self.assertEqual((client.search_requests, client.graphql_requests), (6, 54))
            rebuild.assert_not_awaited()
            path.write_text(json.dumps({"packet": previous, "force_issues": [1]}))
            current = await pr_review.run(client, {**payload, "publication_basis": str(path)})
            self.assertFalse(current.pop("_caller_publication_precheck"))
            self.assertEqual(current, previous)
            self.assertEqual(client.search_requests, 7)
            rebuild.assert_awaited_once()
            self.assertLess(client.rest_points, 900)
            self.assertLess(client.graphql_points, 2000)

    async def test_54_changes_preserve_unrelated_search_quota(self):
        client = ProbeClient()
        client.issues[1] = {"number": 1, "updated_at": "2026-11-29T05:00:00Z",
                            "body": "https://github.com/o/r/pull/1 original", "score": 1.0}
        previous = [dict(client.issues[1])]
        for change in range(54):
            client.issues[1] = {"number": 1, "updated_at": f"2026-11-29T05:00:{change + 1:02d}Z",
                                "body": f"https://github.com/o/r/pull/1 {change}", "closed_by": None}
            previous = await provisional_linked_issues(client, "o", "r", 1, previous)
            self.assertEqual(previous[0]["body"], f"https://github.com/o/r/pull/1 {change}")
            if change % 9 == 8:
                await linked_issues(client, "o", "r", 1)
        self.assertEqual((client.graphql_requests, client.issue_reads, client.search_requests), (54, 54, 6))

    async def test_unchanged_issue_uses_prior_exact_representation(self):
        client = ProbeClient()
        issue = {"number": 1, "updated_at": "same", "body": "old", "score": 1.0}
        client.issues[1] = dict(issue)
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, [issue]), [issue])
        self.assertEqual(client.issue_reads, 0)

    async def test_added_removed_and_inconsistent_issues(self):
        client = ProbeClient()
        client.issues[2] = {"number": 2, "updated_at": "now", "body": "new https://github.com/o/r/pull/1", "closed_by": None}
        client.extra_issues[1] = {"number": 1, "updated_at": "now", "body": "removed"}
        previous = [{"number": 1, "updated_at": "old", "body": "removed"}]
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, previous),
                         [{"number": 2, "updated_at": "now", "body": "new https://github.com/o/r/pull/1"}])
        client.invalid_nodes = [{"__typename": "PullRequest", "number": 2, "updatedAt": "now"}]
        with self.assertRaises(ValueError):
            await provisional_linked_issues(client, "o", "r", 1, previous)

    async def test_rejects_issue_changed_between_discovery_and_read(self):
        client = ProbeClient()
        client.issues[1] = {"number": 1, "updated_at": "current", "body": "new"}
        client.invalid_nodes = [{"__typename": "Issue", "number": 1, "updatedAt": "stale"}]
        with self.assertRaisesRegex(ValueError, "changed during"):
            await provisional_linked_issues(client, "o", "r", 1, [])

    async def test_different_ranking_does_not_restart_unchanged_review(self):
        client = ProbeClient()
        issue1 = {"number": 1, "updated_at": "1"}
        issue2 = {"number": 2, "updated_at": "2"}
        client.issues = {2: issue2, 1: issue1}
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, [issue1, issue2]), [issue1, issue2])

    async def test_detects_unindexed_link_and_same_timestamp_edit_from_live_issues(self):
        body = "https://github.com/o/r/pull/1"
        client = ProbeClient()
        old = {"number": 1, "title": "old title", "state": "open", "updated_at": "same", "body": body}
        edited = {**old, "title": "new title"}
        added = {**old, "number": 2, "title": "new issue"}
        client.issues = {1: old}  # Neither edit is reflected in Search.
        client.extra_issues = {1: edited, 2: added}
        client.recent = [{"number": issue["number"], "title": issue["title"], "state": "OPEN",
                          "updatedAt": "same", "body": body} for issue in (edited, added)]
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, [old]), [edited, added])
        self.assertEqual((client.graphql_requests, client.issue_reads, client.search_requests), (1, 2, 0))

    async def test_stale_index_does_not_remove_a_still_linked_issue(self):
        client = ProbeClient()
        issue = {"number": 1, "updated_at": "2026-11-29T05:00:00Z",
                 "body": "Related: https://github.com/o/r/pull/1", "score": 1.0}
        client.extra_issues[1] = {**issue, "closed_by": None}
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, [issue]), [issue])

    async def test_direct_read_recovers_an_issue_newer_than_search(self):
        from github_interface.atoms.issues import reconcile_linked_issues
        client = ProbeClient()
        latest = {"number": 1, "updated_at": "2026-11-29T05:00:01Z",
                  "body": "New evidence https://github.com/o/r/pull/1", "score": 1.0}
        older = {**latest, "updated_at": "2026-11-29T05:00:00Z", "body": "Old evidence"}
        client.extra_issues[1] = {**latest, "closed_by": None}
        self.assertEqual(await reconcile_linked_issues(client, "o", "r", 1, [latest], [older]), [latest])

    async def test_direct_read_checks_changed_content_with_same_timestamp(self):
        from github_interface.atoms.issues import reconcile_linked_issues
        client = ProbeClient()
        latest = {"number": 1, "updated_at": "2026-11-29T05:00:00Z",
                  "body": "New https://github.com/o/r/pull/1", "score": 1.0}
        older = {**latest, "body": "Old https://github.com/o/r/pull/1"}
        client.extra_issues[1] = {**latest, "closed_by": None}
        self.assertEqual(await reconcile_linked_issues(client, "o", "r", 1, [latest], [older]), [latest])
        self.assertEqual(client.issue_reads, 1)

    async def test_changed_issue_hint_reads_same_timestamp_directly(self):
        client = ProbeClient()
        previous = {"number": 1, "updated_at": "2026-11-29T05:00:00Z",
                    "body": "old https://github.com/o/r/pull/1", "score": 1.0}
        latest = {**previous, "body": "new https://github.com/o/r/pull/1"}
        client.issues[1] = latest
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, [previous], force=[1]), [latest])
        self.assertEqual(client.issue_reads, 1)

    async def test_changed_issue_hint_finds_link_before_search_indexes_it(self):
        client = ProbeClient()
        latest = {"number": 2, "updated_at": "2026-11-29T05:00:00Z",
                  "body": "new https://github.com/o/r/pull/1"}
        client.extra_issues[2] = latest
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, [], force=[2]), [latest])
        self.assertEqual(client.issue_reads, 1)

    async def test_changed_issue_hint_drops_a_removed_link_even_if_index_lags(self):
        client = ProbeClient()
        previous = {"number": 1, "updated_at": "2026-11-29T05:00:00Z",
                    "body": "old https://github.com/o/r/pull/1"}
        client.issues[1] = {**previous, "body": "link removed"}
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, [previous], force=[1]), [])

    async def test_unforced_stale_search_entries_do_not_add_or_keep_unlinked_issues(self):
        client = ProbeClient()
        client.issues[1] = {"number": 1, "updated_at": "new", "body": "link removed"}
        client.issues[2] = {"number": 2, "updated_at": "new", "body": "unrelated"}
        previous = [{"number": 1, "updated_at": "old", "body": "https://github.com/o/r/pull/1"}]
        self.assertEqual(await provisional_linked_issues(client, "o", "r", 1, previous), [])

    async def test_review_packet_monitor_preserves_search_quota_and_pinned_source(self):
        from github_interface.behaviors import pr_review
        head, base = "a" * 40, "b" * 40
        client = ProbeClient()
        client.issues[1] = {"number": 1, "updated_at": "2026-11-29T05:00:00Z",
                            "body": "https://github.com/o/r/pull/1", "score": 1.0, "title": "Issue 1", "state": "open"}
        pull = {"head": {"sha": head}, "base": {"sha": base}, "user": {"login": "author"}}
        source = {"diff": "+changed", "files": [{"filename": "file.py", "status": "modified"}],
                  "excluded_files": [], "coverage": "complete", "merge_base_sha": base,
                  "since_head_sha": None, "review_scope": "complete"}
        previous = {"repository": "o/r", "pull_number": 1, "head_sha": head, "pull": pull,
                    "linked_issues": [dict(client.issues[1])], **source}
        payload = {"repository": "o/r", "pr": 1, "expected_head": head}
        async def pull_read(*_):
            client.charge_rest()
            return pull
        async def rest_read(*_):
            client.charge_rest()
            return []
        async def thread_read(*_):
            client.charge_graphql()
            return []
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "get_pull", AsyncMock(side_effect=pull_read)), \
                patch.object(pr_review, "list_inline_comments", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "issue_comments", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "list_review_threads", AsyncMock(side_effect=thread_read)), \
                patch.object(pr_review, "list_reviews", AsyncMock(side_effect=rest_read)), \
                patch.object(pr_review, "review_diff", AsyncMock(return_value=source)) as rebuild:
            path = Path(directory) / "packet.json"
            for change in range(54):
                client.issues[1] = {"number": 1, "updated_at": f"2026-11-29T05:00:{change + 1:02d}Z",
                                    "body": f"https://github.com/o/r/pull/1 evidence {change}", "title": "Issue 1", "state": "open"}
                path.write_text(json.dumps({"packet": previous, "force_issues": [1]}))
                previous = await pr_review.run(client, {**payload, "provisional_packet": str(path)})
                self.assertTrue(previous["linked_issues"][0]["body"].endswith(str(change)))
                if change % 9 == 8:
                    await linked_issues(client, "o", "r", 1)
                    # Independent modeled work shares the secondary budgets.
                    client.charge_rest(50)
                    for _ in range(3):
                        client.charge_graphql()
            self.assertEqual((client.search_requests, client.graphql_requests, client.issue_reads), (6, 54, 54))
            rebuild.assert_not_awaited()
            path.write_text(json.dumps(previous["linked_issues"]))
            await pr_review.run(client, {**payload, "verified_issues": str(path)})
            self.assertEqual(client.search_requests, 7)
            rebuild.assert_awaited_once()
            self.assertLess(client.rest_points, 900)
            self.assertLess(client.graphql_points, 2000)
