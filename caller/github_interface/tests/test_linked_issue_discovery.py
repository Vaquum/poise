from unittest import IsolatedAsyncioTestCase

from github_interface.atoms.issues import linked_issues, provisional_linked_issues


LINK = "https://github.com/o/r/pull/12"


class Repository:
    def __init__(self, issues=202):
        self.rows = {number: {"number": number, "title": f"Issue {number}", "state": "open",
                              "updated_at": "t0", "body": LINK if number < 202 else "unlinked"}
                     for number in range(1, issues + 1)}
        self.searches = self.graphql_requests = self.direct_reads = 0
        self.incomplete = False
        self.swap_links = False
        self.churn = False
        self.unstable = False
        self.windows = []
        self.filter_since = False
        self.search_excludes = set()

    async def get(self, path, *, params=None):
        if path == "/search/issues":
            self.searches += 1
            assert params["per_page"] == 100
            assert params.get("page", 1) == 1
            matches = [dict(row) for row in self.rows.values() if row["body"].startswith(LINK) and row["number"] not in self.search_excludes]
            return {"total_count": len(matches), "incomplete_results": self.incomplete, "items": matches[:100]}
        self.direct_reads += 1
        return dict(self.rows[int(path.rsplit("/", 1)[1])])

    async def graphql(self, _query, variables):
        self.graphql_requests += 1
        self.windows.append(variables.get("since"))
        cursor = int(variables.get("cursor") or "0")
        if cursor == 100 and self.swap_links:
            self.rows[50]["body"], self.rows[202]["body"] = "unlinked", LINK
            self.swap_links = False
        if not cursor and self.churn:
            self.rows[1]["title"] = f"Edited {self.graphql_requests}"
        rows = list(self.rows.values())
        if self.filter_since and variables.get("since"):
            rows = [row for row in rows if row["updated_at"] >= variables["since"]]
        selected = rows[cursor:cursor + 100]
        next_cursor = cursor + len(selected)
        def node(issue):
            return {**{key: issue[key] for key in ("number", "title", "body")},
                    "state": "OPEN", "updatedAt": issue["updated_at"]}
        result = {"repository": {"issues": {
            "totalCount": len(rows), "nodes": [node(row) for row in selected],
            "pageInfo": {"hasNextPage": next_cursor < len(rows), "endCursor": str(next_cursor)},
        }}}
        if variables.get("q"):
            indexed = [row for row in rows if row["body"].startswith(LINK)]
            result["search"] = {"issueCount": len(indexed), "nodes": [
                {"__typename": "Issue", "number": row["number"], "updatedAt": row["updated_at"]}
                for row in indexed[:100]]}
        if self.unstable and cursor:
            result["repository"]["issues"]["totalCount"] -= 1
        return result


class TestLinkedIssueDiscovery(IsolatedAsyncioTestCase):
    async def test_final_verification_reads_fields_outside_the_repository_version_projection(self):
        client = Repository(1)
        client.rows[1].update(closed_at="2026-11-29T05:00:00Z", score=1.0)
        previous = [{**client.rows[1], "closed_at": "2026-11-28T05:00:00Z"}]
        found = await linked_issues(client, "o", "r", 12, previous=previous)
        self.assertEqual(found, [client.rows[1]])
        self.assertEqual(client.direct_reads, 1)

    async def test_large_historical_repository_verifies_review_window_changes_and_older_known_links(self):
        client = Repository(3003)
        for row in client.rows.values():
            row.update(body="unrelated", updated_at="2026-11-01T00:00:00Z")
        client.rows[1]["body"] = LINK
        previous = [dict(client.rows[1]), {**client.rows[2], "body": LINK}]
        client.rows[2]["updated_at"] = "2026-12-01T00:00:00Z"
        client.rows[3003].update(body=LINK, updated_at="2026-12-01T00:00:00Z")
        client.search_excludes = {3003}
        client.filter_since = True
        since = "2026-11-29T00:00:00Z"
        found = await linked_issues(client, "o", "r", 12, previous=previous, since=since)
        self.assertCountEqual(found, [client.rows[1], client.rows[3003]])
        self.assertEqual((client.searches, client.graphql_requests, client.direct_reads), (1, 1, 3))
        self.assertEqual(client.windows, [since])

    async def test_partial_search_keeps_complete_discovery_for_links_older_than_pr_creation(self):
        client = Repository(2)
        client.rows[1].update(body="unrelated", updated_at="2026-11-01T00:00:00Z")
        client.rows[2].update(body=LINK, updated_at="2026-11-01T00:00:00Z")
        client.incomplete = True
        client.search_excludes = {2}
        client.filter_since = True
        found = await linked_issues(client, "o", "r", 12, previous=[], since="2026-11-29T00:00:00Z")
        self.assertEqual(found, [client.rows[2]])
        self.assertEqual(client.windows, [None])
        large = Repository(3003)
        large.incomplete = True
        with self.assertRaisesRegex(ValueError, "exceeds the review read limit"):
            await linked_issues(large, "o", "r", 12, previous=[], since="2026-11-29T00:00:00Z")

    async def test_complete_inventory_drops_a_deleted_search_hit_without_a_failing_direct_read(self):
        client = Repository(1)
        stale = dict(client.rows[1])
        client.rows.clear()
        original_get = client.get
        async def get(path, *, params=None):
            if path == "/search/issues":
                return {"total_count": 1, "incomplete_results": True, "items": [stale]}
            return await original_get(path, params=params)
        client.get = get
        self.assertEqual(await linked_issues(client, "o", "r", 12), [])
        self.assertEqual(client.direct_reads, 0)

    async def test_a_verified_row_is_not_reread_and_replaced_with_a_later_partial_link_move(self):
        client = Repository(2)
        client.rows[1].update(body=LINK + " fresh", updated_at="2026-12-01T00:00:00Z")
        client.rows[2].update(body="unrelated", updated_at="2026-12-01T00:00:00Z")
        reads = 0
        original_get = client.get
        async def get(path, *, params=None):
            nonlocal reads
            if path == "/search/issues":
                client.searches += 1
                return {"total_count": 1, "incomplete_results": False,
                        "items": [{**client.rows[1], "body": LINK + " stale"}]}
            if path.endswith("/1"):
                reads += 1
                if reads == 2:
                    client.rows[1]["body"], client.rows[2]["body"] = "unrelated", LINK
            return await original_get(path, params=params)
        client.get = get
        found = await linked_issues(client, "o", "r", 12, previous=[], since="2026-11-29T00:00:00Z")
        self.assertEqual([row["number"] for row in found], [1])
        self.assertEqual(found[0]["body"], LINK + " fresh")
        self.assertEqual(reads, 1)

    async def test_observed_entry_into_the_interval_retries_discovery_instead_of_omitting_both_links(self):
        client = Repository(2)
        client.rows[1].update(body=LINK, updated_at="2026-11-01T00:00:00Z")
        client.rows[2].update(body="unrelated", updated_at="2026-11-01T00:00:00Z")
        client.filter_since = True
        original_get = client.get
        moved = False
        async def get(path, *, params=None):
            nonlocal moved
            if path.endswith("/1") and not moved:
                moved = True
                client.rows[1].update(body="unrelated", updated_at="2026-12-01T00:00:00Z")
                client.rows[2].update(body=LINK, updated_at="2026-12-01T00:00:00Z")
            return await original_get(path, params=params)
        client.get = get
        found = await linked_issues(client, "o", "r", 12, previous=[], since="2026-11-29T00:00:00Z")
        self.assertEqual([row["number"] for row in found], [2])
        self.assertEqual(client.graphql_requests, 2)

    async def test_final_verification_discovers_old_links_without_search_or_recent_window(self):
        client = Repository(3)
        client.rows[1]["body"] = client.rows[3]["body"] = "unrelated"
        client.rows[2]["updated_at"] = "2026-11-29T05:00:00Z"
        found = await linked_issues(client, "o", "r", 12, previous=[])
        self.assertEqual(found, [client.rows[2]])
        self.assertEqual((client.searches, client.graphql_requests), (0, 1))
        self.assertEqual(client.windows, [None])

    async def test_final_verification_preserves_complete_multi_page_link_swap_checks(self):
        client = Repository()
        previous = [dict(row) for row in client.rows.values() if row["body"] == LINK]
        client.swap_links = True
        found = await linked_issues(client, "o", "r", 12, previous=previous)
        self.assertCountEqual(found, [row for row in client.rows.values() if row["body"] == LINK])
        self.assertNotIn(50, [row["number"] for row in found])
        self.assertIn(202, [row["number"] for row in found])
        self.assertEqual((client.searches, client.graphql_requests), (0, 9))

    async def test_final_verification_refuses_incomplete_repository_evidence(self):
        client = Repository()
        client.unstable = True
        with self.assertRaisesRegex(RuntimeError, "bounded repository verification"):
            await linked_issues(client, "o", "r", 12, previous=[])
        self.assertEqual(client.searches, 0)
        self.assertLessEqual(client.graphql_requests, 9)

    async def test_same_count_link_swap_cannot_mix_pages_before_publication(self):
        client = Repository()
        client.swap_links = True
        found = await linked_issues(client, "o", "r", 12)
        self.assertEqual(len(found), 201)
        self.assertCountEqual(found, [row for row in client.rows.values() if row["body"] == LINK])
        self.assertNotIn(50, [row["number"] for row in found])
        self.assertIn(202, [row["number"] for row in found])
        self.assertEqual((client.searches, client.graphql_requests), (1, 9))

    async def test_repeated_large_input_changes_use_no_search_requests(self):
        client = Repository()
        previous = await linked_issues(client, "o", "r", 12)
        client.searches = client.graphql_requests = client.direct_reads = 0
        for number in range(54):
            # Same-second edits exercise live body comparison, without a mirror hint.
            client.rows[1]["body"] = f"{LINK} edit {number}"
            previous = await provisional_linked_issues(client, "o", "r", 12, previous)
            self.assertEqual(previous[0], client.rows[1])
        self.assertEqual(len(previous), 201)
        self.assertEqual((client.searches, client.graphql_requests, client.direct_reads), (0, 216, 54))
        self.assertLess(client.direct_reads + 300 + 6, 900)
        self.assertLess((client.graphql_requests + 54 + 18) * 5, 2000)

    async def test_single_search_page_stays_fast_and_partial_search_recovers(self):
        client = Repository(41)
        found = list(client.rows.values())
        self.assertEqual(await linked_issues(client, "o", "r", 12), found)
        self.assertEqual((client.searches, client.graphql_requests), (1, 0))
        client.incomplete = True
        self.assertEqual(await linked_issues(client, "o", "r", 12), found)
        self.assertEqual((client.searches, client.graphql_requests), (2, 1))

    async def test_persistent_drift_is_bounded_and_refuses_to_complete(self):
        for adverse in ("churn", "unstable"):
            with self.subTest(adverse=adverse):
                client = Repository()
                setattr(client, adverse, True)
                with self.assertRaisesRegex(RuntimeError, "bounded repository verification"):
                    await linked_issues(client, "o", "r", 12)
                self.assertEqual(client.searches, 1)
                self.assertEqual(client.direct_reads, 0)
                self.assertLessEqual(client.graphql_requests, 9)
