from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
import json
import tempfile
from pathlib import Path

from github_interface.atoms import review_diff as rd
from github_interface.atoms.pulls import _thread_summary
from github_interface.behaviors import pr_review

HEAD = "a" * 40
BASE = "b" * 40
ISSUE_SINCE = "2026-11-29T04:30:00Z"


def review(identity=1, state="CHANGES_REQUESTED", head=HEAD, body="  Repair the current blocker.\n", user="Reviewer"):
    return {"id": identity, "state": state, "commit_id": head, "body": body, "user": {"login": user},
            "submitted_at": f"2026-11-08T19:51:{identity:02d}Z", "html_url": f"https://github.com/o/r/pull/1#pullrequestreview-{identity}"}


class TestReviewSummaries(IsolatedAsyncioTestCase):
    def setUp(self):
        self.client = AsyncMock()
        self.client.token = "test-token"
        self.client.get.return_value = {"merge_base_commit": {"sha": BASE}}
        self.client.paginate.return_value = []
        self.enterContext(patch.object(pr_review, "issue_scan_start", return_value=ISSUE_SINCE))
        self.enterContext(patch.object(pr_review, "get_pull", AsyncMock(return_value={"head": {"sha": HEAD}, "base": {"sha": BASE}})))
        for name in ("list_inline_comments", "issue_comments", "list_review_threads", "linked_issues"):
            self.enterContext(patch.object(pr_review, name, AsyncMock(return_value=[])))
        self.enterContext(patch.object(rd, "_git", return_value=b""))
        self.enterContext(patch.object(rd, "_blob_sizes", AsyncMock(return_value={})))

    async def packet(self):
        return await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD})

    async def test_provisional_packet_is_only_used_when_explicitly_requested(self):
        original = [{"number": 3, "updated_at": "before"}]
        provisional = [{"number": 3, "updated_at": "after"}]
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "provisional_linked_issues", AsyncMock(return_value=provisional)) as probe:
            path = Path(directory) / "prior.json"
            path.write_text(json.dumps({"packet": {"repository": "o/r", "pull_number": 1, "head_sha": HEAD,
                                                   "linked_issues": original}, "force_issues": [3]}))
            packet = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                        "provisional_packet": str(path)})
            self.assertEqual(packet["linked_issues"], provisional)
            probe.assert_awaited_once_with(self.client, "o", "r", 1, original, force=[3])
            pr_review.linked_issues.assert_not_awaited()
            await self.packet()
            pr_review.linked_issues.assert_awaited_once()

    async def test_54_provisional_checks_reuse_pinned_diff_and_final_rebuilds(self):
        original = await self.packet()
        fields = ("diff", "files", "excluded_files", "coverage", "merge_base_sha", "since_head_sha", "review_scope")
        diff = {key: original[key] for key in fields}
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "provisional_linked_issues", AsyncMock(return_value=[])), \
                patch.object(pr_review, "review_diff", AsyncMock(return_value=diff)) as build:
            path = Path(directory) / "prior.json"
            path.write_text(json.dumps({"packet": original, "force_issues": []}))
            for _ in range(54):
                current = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                             "provisional_packet": str(path)})
                self.assertEqual({key: current[key] for key in fields}, diff)
            build.assert_not_awaited()
            await self.packet()
            build.assert_awaited_once()

    async def test_changed_base_rebuilds_provisional_diff(self):
        original = await self.packet()
        original["pull"] = {**original["pull"], "base": {"sha": "c" * 40}}
        fields = ("diff", "files", "excluded_files", "coverage", "merge_base_sha", "since_head_sha", "review_scope")
        diff = {key: original[key] for key in fields}
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "provisional_linked_issues", AsyncMock(return_value=[])), \
                patch.object(pr_review, "review_diff", AsyncMock(return_value=diff)) as build:
            path = Path(directory) / "prior.json"
            path.write_text(json.dumps({"packet": original, "force_issues": []}))
            await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                              "provisional_packet": str(path)})
            build.assert_awaited_once()

    async def test_verified_packet_combines_search_and_direct_issue_evidence(self):
        prior = [{"number": 3, "updated_at": "new"}]
        verified = [{"number": 3, "updated_at": "new", "body": "verified"}]
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "linked_issues", AsyncMock(return_value=verified)) as discovery:
            path = Path(directory) / "prior.json"
            path.write_text(json.dumps(prior))
            packet = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                        "verified_issues": str(path)})
            self.assertEqual(packet["linked_issues"], verified)
            discovery.assert_awaited_once_with(self.client, "o", "r", 1, previous=prior, since=ISSUE_SINCE)

    async def test_publication_basis_detects_54_changes_without_search_or_diff_rebuild(self):
        original = await self.packet()
        pr_review.linked_issues.reset_mock()
        changed = {**original["pull"], "title": "changed"}
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "get_pull", AsyncMock(return_value=changed)), \
                patch.object(pr_review, "review_diff", AsyncMock()) as rebuild:
            path = Path(directory) / "basis.json"
            path.write_text(json.dumps({"packet": original, "force_issues": []}))
            for _ in range(54):
                current = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                             "publication_basis": str(path)})
                self.assertEqual(current["pull"]["title"], "changed")
            pr_review.linked_issues.assert_not_awaited()
            rebuild.assert_not_awaited()

    async def test_publication_basis_unchanged_still_requires_complete_discovery_and_diff(self):
        pr_review.get_pull.return_value["created_at"] = "2026-11-29T00:00:00Z"
        original = await self.packet()
        pr_review.linked_issues.reset_mock()
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "provisional_linked_issues", AsyncMock(return_value=[])) as provisional:
            path = Path(directory) / "basis.json"
            path.write_text(json.dumps({"packet": original, "force_issues": []}))
            current = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                         "publication_basis": str(path)})
            self.assertFalse(current.pop("_caller_publication_precheck"))
            self.assertEqual(current, original)
            provisional.assert_awaited_once()
            pr_review.linked_issues.assert_awaited_once_with(self.client, "o", "r", 1, previous=original["linked_issues"], since=ISSUE_SINCE)

    async def test_publication_and_resumed_verification_find_unindexed_old_issue_link(self):
        from github_interface.atoms.issues import linked_issues

        pr_review.get_pull.return_value["created_at"] = "2026-01-01T00:00:00Z"
        original = await self.packet()
        pr_review.issue_scan_start.return_value = "2026-11-29T06:00:00Z"
        issue = {"number": 7, "title": "New evidence", "state": "open", "updated_at": "2026-11-29T05:00:00Z",
                 "body": "https://github.com/o/r/pull/1"}
        async def inventory(_query, variables):
            floor = variables["since"]
            return {"repository": {"issues": {
                "totalCount": 3003 if not floor or floor < ISSUE_SINCE else 1,
                "pageInfo": {"hasNextPage": False}, "nodes": [{
                "number": 7, "title": issue["title"], "body": issue["body"], "state": "OPEN", "updatedAt": issue["updated_at"],
                }] if floor and floor <= issue["updated_at"] else [],
            }}}
        self.client.graphql.side_effect = inventory
        async def get(path, **_kwargs):
            if path == "/search/issues":
                return {"total_count": 0, "items": [], "incomplete_results": False}
            self.assertEqual(path, "/repos/o/r/issues/7")
            return dict(issue)

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "linked_issues", linked_issues), \
                patch.object(pr_review, "provisional_linked_issues", AsyncMock(return_value=[])), \
                patch.object(self.client, "get", AsyncMock(side_effect=get)), \
                patch.object(pr_review, "review_diff", AsyncMock(return_value={
                    key: original[key] for key in ("diff", "files", "excluded_files", "coverage", "merge_base_sha", "since_head_sha", "review_scope")
                })):
            for mode in ("publication_basis", "verified_issues"):
                with self.subTest(mode=mode):
                    path = Path(directory) / "basis.json"
                    path.write_text(json.dumps({"packet": original, "force_issues": []}
                                               if mode == "publication_basis" else {"issues": [], "since": ISSUE_SINCE}))
                    current = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                               mode: str(path)})
                    self.assertEqual(current["linked_issues"], [issue])
                    self.assertNotEqual(current["linked_issues"], original["linked_issues"])
        self.assertEqual([call.args[1]["since"] for call in self.client.graphql.await_args_list], [ISSUE_SINCE] * 2)

    async def test_publication_precheck_failure_falls_back_to_full_verification(self):
        import io
        from contextlib import redirect_stderr
        original = await self.packet()
        pr_review.linked_issues.reset_mock()
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "provisional_linked_issues", AsyncMock(side_effect=RuntimeError("private"))):
            path = Path(directory) / "basis.json"
            path.write_text(json.dumps({"packet": original, "force_issues": []}))
            error = io.StringIO()
            with redirect_stderr(error):
                current = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                             "publication_basis": str(path)})
            self.assertFalse(current.pop("_caller_publication_precheck"))
            self.assertEqual(current, original)
            self.assertEqual(error.getvalue(), "publication_precheck_degraded: RuntimeError\n")
            pr_review.linked_issues.assert_awaited_once()

    async def test_publication_precheck_and_full_verification_failure_propagates(self):
        original = await self.packet()
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "provisional_linked_issues", AsyncMock(side_effect=RuntimeError("unavailable"))), \
                patch.object(pr_review, "linked_issues", AsyncMock(side_effect=RuntimeError("full check failed"))):
            path = Path(directory) / "basis.json"
            path.write_text(json.dumps({"packet": original, "force_issues": []}))
            with self.assertRaisesRegex(RuntimeError, "full check failed"):
                await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                   "publication_basis": str(path)})

    async def test_publication_precheck_rechecks_head_before_returning_changed_packet(self):
        original = await self.packet()
        changed = {**original["pull"], "title": "changed"}
        latest = {**changed, "head": {"sha": "c" * 40}}
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "get_pull", AsyncMock(side_effect=[changed, latest])):
            path = Path(directory) / "basis.json"
            path.write_text(json.dumps({"packet": original, "force_issues": []}))
            current = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                         "publication_basis": str(path)})
            self.assertEqual(current["outcome"], "superseded")
            self.assertEqual(current["head_sha"], "c" * 40)

    async def test_publication_basis_changed_issue_is_not_published_without_reanalysis(self):
        original = await self.packet()
        original["linked_issues"] = [{"number": 3, "updated_at": "same", "body": "old"}]
        pr_review.linked_issues.reset_mock()
        changed = [{"number": 3, "updated_at": "same", "body": "new"}]
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(pr_review, "provisional_linked_issues", AsyncMock(return_value=changed)) as provisional, \
                patch.object(pr_review, "review_diff", AsyncMock()) as rebuild:
            path = Path(directory) / "basis.json"
            path.write_text(json.dumps({"packet": original, "force_issues": [3]}))
            current = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                         "publication_basis": str(path)})
            self.assertEqual(current["linked_issues"], changed)
            provisional.assert_awaited_once_with(self.client, "o", "r", 1, original["linked_issues"], force=[3])
            pr_review.linked_issues.assert_not_awaited()
            rebuild.assert_not_awaited()

    async def test_only_latest_effective_current_head_substantive_requests_are_retained(self):
        current = review()
        cases = [
            ([current], [current]),
            ([review(head=BASE)], []),
            ([review(state="DISMISSED")], []),
            ([review(body=" \n\t")], []),
            ([review(body=None)], []),
            ([current, review(2, "APPROVED", body="", user="reviewer")], []),
            ([current, review(2, "APPROVED", head=BASE, body="")], []),
            ([current, review(2, "DISMISSED", head=BASE, body="")], []),
            ([current, review(2, head=BASE)], []),
            ([current, review(2, body="")], []),
            ([current, review(2, "COMMENTED", body="")], [current]),
            ([current, review(2, "PENDING", body="")], [current]),
            ([current, review(2, body="Another blocker.", user="other")], [current, review(2, body="Another blocker.", user="other")]),
            ([current, review(2, body="Replacement blocker.")], [review(2, body="Replacement blocker.")]),
        ]
        for reviews, expected in cases:
            with self.subTest(reviews=reviews):
                self.client.paginate.return_value = list(reversed(reviews))
                packet = await self.packet()
                self.assertEqual(packet["change_request_reviews"], [
                    {"id": item["id"], "user": item["user"]["login"], "state": item["state"],
                     "commit_id": item["commit_id"], "submitted_at": item["submitted_at"],
                     "url": item["html_url"], "body": item["body"]}
                    for item in expected
                ])
                self.assertEqual(packet["review_threads"], [])
        self.client.paginate.assert_awaited_with("/repos/o/r/pulls/1/reviews")

    async def test_only_current_answer_to_own_feedback_can_be_verified(self):
        def thread(root, *, edited_at=None, more=False, reviewer="Reviewer"):
            return _thread_summary({
                "id": f"thread-{root}", "isResolved": False, "isOutdated": True,
                "path": "fix.py", "line": None, "originalLine": root, "diffSide": "RIGHT",
                "comments": {"pageInfo": {"hasNextPage": more}, "nodes": [
                    {"databaseId": root, "body": "Blocking defect.", "author": {"login": reviewer},
                     "createdAt": "2026-11-08T19:50:00Z",
                     "updatedAt": edited_at or "2026-11-08T19:50:00Z"},
                    {"databaseId": root + 1000, "body": f"Fixed the defect.\n\n<!-- poise-reply {'a' * 32} {root} -->",
                     "author": {"login": "Author"}, "createdAt": "2026-11-08T19:52:00Z",
                     "updatedAt": "2026-11-08T19:52:00Z"},
                ]},
            })

        threads = [thread(1), thread(2, edited_at="2026-11-08T19:53:00Z"), thread(3, more=True),
                   thread(4, reviewer="Other"), thread(5, edited_at="2026-11-08T19:52:00Z")]
        pull = {"head": {"sha": HEAD}, "base": {"sha": BASE}, "user": {"login": "Author"}}
        with patch.object(pr_review, "get_pull", AsyncMock(return_value=pull)), \
                patch.object(pr_review, "list_review_threads", AsyncMock(return_value=threads)):
            packet = await pr_review.run(self.client, {"repository": "o/r", "pr": 1, "expected_head": HEAD,
                                                       "token_user": "reviewer"})
        self.assertEqual(packet["verification_candidates"], [1])
        self.assertEqual([t["root_comment_id"] for t in packet["review_threads"] if "repair_answer" in t], [1, 4])

    async def test_review_read_failure_fails_the_packet(self):
        self.client.paginate.side_effect = RuntimeError("GitHub review read failed")
        with self.assertRaisesRegex(RuntimeError, "GitHub review read failed"):
            await self.packet()

    async def test_missing_or_malformed_revisions_never_prove_packet_supersession(self):
        initial = {"head": {"sha": HEAD}, "base": {"sha": BASE}}
        for phase in ("before", "after"):
            for field in ("head", "base"):
                for invalid in (None, {}, {"sha": ""}, {"sha": "z" * 40}):
                    observed = {"head": {"sha": "c" * 40}, "base": {"sha": "d" * 40}, field: invalid}
                    with self.subTest(phase=phase, field=field, invalid=invalid), \
                            patch.object(pr_review, "get_pull", AsyncMock(side_effect=[observed] if phase == "before" else [initial, observed])), \
                            patch.object(pr_review, "review_diff", AsyncMock(return_value={})), \
                            self.assertRaises(ValueError):
                        await self.packet()

    async def test_review_summary_overflow_fails_instead_of_dropping_blockers(self):
        with patch.object(rd, "MAX_PACKET_BYTES", 6000):
            await self.packet()
            self.client.paginate.return_value = [review(body="é" * 6000)]
            with self.assertRaisesRegex(rd.ReviewPacketTooLarge, "review_packet_too_large"):
                await self.packet()
