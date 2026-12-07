"""Single-chain seed batch. These isolated API stand-ins are not cycle proof."""
import asyncio
from unittest import IsolatedAsyncioTestCase
from unittest.mock import ANY, AsyncMock, patch

from github_interface.behaviors import chain_seed, issue_comments, issue_work, read_issue

PAYLOAD = {"repository": "example/repo", "token_user": "author", "issue": "#7", "branch": "poise/issue-7"}
ISSUE = {"number": 7, "title": "Seed", "body": "", "state": "open", "labels": [], "updated_at": "2026-11-14T00:34:29Z"}
RAW_COMMENTS = [{"id": 3, "user": {"login": "reviewer"}, "body": "note",
                 "created_at": "2026-10-01T00:00:00Z", "updated_at": "2026-10-01T00:00:00Z",
                 "html_url": "https://github.com/example/repo/issues/7#issuecomment-3"}]


def client():
    mock = AsyncMock()

    async def fake_get(path, **kwargs):
        if path == "/repos/example/repo/issues/7":
            return dict(ISSUE)
        if path == "/repos/example/repo":
            return {"full_name": "example/repo", "default_branch": "main"}
        raise AssertionError(f"unexpected read {path}")

    async def fake_paginate(path, params=None):
        if path == "/repos/example/repo/issues/7/comments":
            return [dict(RAW_COMMENTS[0])]
        if path == "/repos/example/repo/pulls":
            return []
        raise AssertionError(f"unexpected read {path}")

    mock.get.side_effect = fake_get
    mock.paginate.side_effect = fake_paginate
    mock.graphql.return_value = {"repository": {"ref": None,
        "defaultBranchRef": {"target": {"oid": "c" * 40}},
        "issue": {"blockedBy": {"nodes": [], "totalCount": 0, "pageInfo": {"hasNextPage": False}},
                  "closedByPullRequestsReferences": {"nodes": [], "pageInfo": {"hasNextPage": False}}}}}
    return mock


class ChainSeed(IsolatedAsyncioTestCase):
    async def test_facets_match_the_individual_behaviors_on_identical_inputs(self):
        read = await read_issue.run(client(), dict(PAYLOAD))
        comments = await issue_comments.run(client(), dict(PAYLOAD))
        publication = await issue_work.run(client(), {**PAYLOAD, "mode": "inspect"})
        seed = await chain_seed.run(client(), dict(PAYLOAD))
        self.assertEqual(seed["action"], "chain_seed")
        self.assertEqual(seed["repository"], "example/repo")
        self.assertEqual(seed["issue_number"], 7)
        self.assertEqual(seed["actor"], "author")
        self.assertEqual(seed["branch"], "poise/issue-7")
        self.assertEqual(seed["issue"], read["issue"])
        self.assertEqual(seed["comments"], comments["comments"])
        self.assertEqual(seed["publication"], publication)
        self.assertEqual(seed["comments"], [{"id": 3, "author": "reviewer", "body": "note",
            "created_at": "2026-10-01T00:00:00Z", "updated_at": "2026-10-01T00:00:00Z",
            "url": "https://github.com/example/repo/issues/7#issuecomment-3"}])
        self.assertIsNone(seed["publication"]["pull_number"])

    async def test_live_prerequisites_refresh_without_an_issue_timestamp_change_and_incomplete_reads_are_not_empty(self):
        mock = client()
        first = await chain_seed.run(mock, dict(PAYLOAD))
        expected = {"repo": "example/repo", "number": 7, "found": True, "complete": True, "prerequisites": []}
        self.assertEqual(first["publication"]["prerequisites"], expected)
        connection = mock.graphql.return_value["repository"]["issue"]["blockedBy"]
        node = {"number": 6, "repository": {"nameWithOwner": "EXAMPLE/Repo"}}
        connection.update(nodes=[node, {"number": 5, "repository": {"nameWithOwner": "other/repo"}}], totalCount=2)
        current = await chain_seed.run(mock, dict(PAYLOAD))
        self.assertEqual(current["issue"], first["issue"])
        self.assertEqual(current["publication"]["prerequisites"],
                         {**expected, "prerequisites": [{"repo": "example/repo", "number": 6}]})
        self.assertEqual(mock.graphql.await_count, 2)
        self.assertIn("blockedBy(first:100)", mock.graphql.call_args.args[0])
        self.assertEqual(mock.graphql.call_args.args[1]["number"], 7)
        for invalid in (None, {}, {"nodes": []}, {**connection, "pageInfo": {}},
                        {**connection, "pageInfo": {"hasNextPage": True}},
                        {**connection, "totalCount": 3}, {**connection, "nodes": [None]},
                        {**connection, "nodes": [{"number": 6}]},
                        {**connection, "nodes": [node] * 101, "totalCount": 101}):
            with self.subTest(invalid=invalid):
                mock.graphql.return_value["repository"]["issue"]["blockedBy"] = invalid
                seed = await chain_seed.run(mock, dict(PAYLOAD))
                self.assertFalse(seed["publication"]["prerequisites"]["complete"])
        mock.post.assert_not_awaited()
        mock.patch.assert_not_awaited()

    async def test_facets_share_one_client_and_inspect_without_writing(self):
        mock = client()
        with patch("github_interface.behaviors.chain_seed.read_issue") as read, \
                patch("github_interface.behaviors.chain_seed.issue_comments") as comments, \
                patch("github_interface.behaviors.chain_seed.issue_work") as work:
            read.run = AsyncMock(return_value={"issue": {"number": 7}})
            comments.run = AsyncMock(return_value={"comments": []})
            work.run = AsyncMock(return_value={"pull_number": None})
            work.BRANCH = issue_work.BRANCH
            seed = await chain_seed.run(mock, dict(PAYLOAD))
        read.run.assert_awaited_once_with(mock, PAYLOAD)
        comments.run.assert_awaited_once_with(mock, PAYLOAD)
        work.run.assert_awaited_once_with(mock, {**PAYLOAD, "mode": "inspect"}, seed_issue=ANY)
        self.assertEqual((seed["issue"], seed["comments"], seed["publication"]),
                         ({"number": 7}, [], {"pull_number": None}))

    async def test_seed_issue_and_publication_rest_reads_can_overlap(self):
        mock = client()
        get = mock.get.side_effect
        repository_read = asyncio.Event()

        async def overlapping_get(path, **kwargs):
            if path == "/repos/example/repo/issues/7":
                await asyncio.wait_for(repository_read.wait(), timeout=1)
            if path == "/repos/example/repo":
                repository_read.set()
            return await get(path, **kwargs)

        mock.get.side_effect = overlapping_get
        seed = await chain_seed.run(mock, dict(PAYLOAD))
        self.assertNotIn("external_merge", seed)
        self.assertFalse(mock.graphql.await_args.args[1]["external"])

    async def test_closed_seed_proves_external_merge_in_one_graphql_read(self):
        mock = client()
        get = mock.get.side_effect

        async def closed_issue(path, **kwargs):
            if path == "/repos/example/repo/issues/7":
                return {**ISSUE, "state": "closed"}
            return await get(path, **kwargs)

        mock.get.side_effect = closed_issue
        repository = mock.graphql.return_value["repository"]
        repository.update(nameWithOwner="example/repo")
        repository["defaultBranchRef"]["name"] = "main"
        merge = {"number": 8, "merged": True, "baseRepository": {"nameWithOwner": "example/repo"},
                 "baseRefName": "main", "mergeCommit": {"oid": "b" * 40}}
        external = {"nodes": [{"number": 9, "merged": False}, merge], "pageInfo": {"hasNextPage": False}}
        issue = repository["issue"]
        issue.update(state="CLOSED", external=external, closedByPullRequestsReferences={
            "nodes": [{"number": 9, "url": "https://github.com/example/repo/pull/9",
                       "repository": {"nameWithOwner": "example/repo"}, "headRefName": "other"}],
            "pageInfo": {"hasNextPage": False},
        })

        seed = await chain_seed.run(mock, dict(PAYLOAD))
        self.assertEqual(seed["external_merge"], {"pull_number": 8, "merge_sha": "b" * 40})
        self.assertEqual(seed["publication"]["existing_pulls"], ["https://github.com/example/repo/pull/9"])
        self.assertNotIn("external_merge", seed["publication"])
        mock.graphql.assert_awaited_once()
        query, variables = mock.graphql.await_args.args
        self.assertIn("external:closedByPullRequestsReferences(first:100,includeClosedPrs:true)", query)
        self.assertTrue(variables["external"])
        mock.post.assert_not_awaited()

        issue["state"] = "OPEN"
        reopened = await chain_seed.run(mock, dict(PAYLOAD))
        self.assertIsNone(reopened["external_merge"])
        issue["state"] = "CLOSED"
        external["pageInfo"]["hasNextPage"] = True
        with self.assertRaisesRegex(ValueError, "external merge closing PR evidence is incomplete"):
            await chain_seed.run(mock, dict(PAYLOAD))
        self.assertEqual(mock.graphql.await_count, 3)

    async def test_one_facet_failure_fails_the_read_without_a_partial_envelope(self):
        mock = client()
        healthy = mock.paginate.side_effect

        async def failing_paginate(path, params=None):
            if path == "/repos/example/repo/issues/7/comments":
                raise RuntimeError("comments unavailable")
            return await healthy(path, params)

        mock.paginate.side_effect = failing_paginate
        with self.assertRaisesRegex(RuntimeError, "comments unavailable"):
            await chain_seed.run(mock, dict(PAYLOAD))
        mock.post.assert_not_awaited()

    async def test_rejects_a_non_chain_branch_before_any_read(self):
        mock = client()
        with self.assertRaisesRegex(ValueError, "poise/ branch"):
            await chain_seed.run(mock, {**PAYLOAD, "branch": "main"})
        mock.get.assert_not_awaited()
        mock.paginate.assert_not_awaited()
        mock.graphql.assert_not_awaited()

    async def test_rejects_a_missing_actor_before_any_read(self):
        mock = client()
        payload = dict(PAYLOAD)
        del payload["token_user"]
        with self.assertRaises(ValueError):
            await chain_seed.run(mock, payload)
        mock.get.assert_not_awaited()
