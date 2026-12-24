import json
import io
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from itertools import chain, repeat
from pathlib import Path
from threading import Event
from unittest.mock import patch

from github_datastore.db import connect, get_state, set_state
from github_datastore.cli import main
from github_datastore.github_api import GitHubRateLimitError, ItemGraphError
from github_datastore.store import (
    INVENTORY_RETRY_KEY,
    ITEM_SYNC_ERRORS,
    RECONCILE_LISTING_KEY,
    RECONCILE_PROGRESS_KEY,
    store_expanded,
    sync_once,
)
from tests.test_store import BatchReader, base_expanded, initialize_sync_state, repo_row


class ResumeReader(BatchReader):
    def __init__(self) -> None:
        self.repos = [repo_row()]
        self.items = [100, 101, 102]
        self.versions: dict[int, str] = {}
        self.expanded: list[int] = []
        self.enumerated: list[str] = []
        self.fail_on: int | None = None

    def list_org_repos(self, org: str) -> list[dict]:
        return self.repos

    def list_repo_issues(self, name: str, include_issues: bool = True) -> list[dict]:
        self.enumerated.append(name)
        return [{"id": item, "number": item, "item_kind": "issue",
                 "updated_at": self.versions.get(item, "2026-01-02T00:00:00Z")}
                for item in self.items]

    def list_repo_changed_items(self, *args: object) -> list[dict]:
        return []

    def expand_issue_or_pr(self, repo: dict, item: dict) -> dict:
        if item["id"] == self.fail_on:
            raise RuntimeError("interrupted expansion")
        self.expanded.append(item["id"])
        result = base_expanded(str(item["id"]), [])
        result["repo"] = repo
        result["issue"].update(id=item["id"], node_id=f'I_{item["id"]}',
                               number=item["number"], updated_at=self.versions.get(item["id"], item["updated_at"]))
        return result


def spent_budget():
    """A clock that shows the budget used up at the first check."""
    return patch("github_datastore.store.time.monotonic", side_effect=chain([0], repeat(2)))


class TimedReader(ResumeReader):
    """Charges a fake clock what GitHub takes for one large repository."""

    LISTING_SECONDS = 21
    BATCH_SECONDS = 3

    def __init__(self) -> None:
        super().__init__()
        self.now = 0.0
        self.batches: list[int] = []

    def list_repo_issues(self, name: str, include_issues: bool = True) -> list[dict]:
        self.now += self.LISTING_SECONDS
        return super().list_repo_issues(name, include_issues)

    def fetch_initial_item_graphs(self, repo: dict, items: list[dict]) -> dict:
        self.now += self.BATCH_SECONDS
        self.batches.append(len(items))
        return super().fetch_initial_item_graphs(repo, items)


class ReconcileResumeTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "github.sqlite"
        initialize_sync_state(self.path, "2026-01-01T00:00:00Z")
        self.reader = ResumeReader()
        self.patch = patch("github_datastore.store.GitHubOrgReader", return_value=self.reader)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def state(self, key: str, scope: str = "org") -> str | None:
        conn = connect(self.path)
        try:
            return get_state(conn, scope, key)
        finally:
            conn.close()

    def chunk(self) -> bool:
        with patch("github_datastore.store.ITEM_GRAPH_BATCH_SIZE", 1), spent_budget():
            return sync_once(self.path, workers=1, reconcile=True, reconcile_max_seconds=1)

    def item_ids(self) -> list[int]:
        with closing(connect(self.path)) as conn:
            return [row[0] for row in conn.execute("SELECT item_id FROM items ORDER BY item_id")]

    def scopes(self) -> set[str]:
        with closing(connect(self.path)) as conn:
            return {row[0] for row in conn.execute("SELECT DISTINCT scope FROM sync_state")}

    def test_a_listing_slower_than_the_budget_is_not_paid_for_by_every_chunk(self) -> None:
        reader = TimedReader()
        reader.items = list(range(100, 340))
        chunks = 0
        with patch("github_datastore.store.GitHubOrgReader", return_value=reader), \
                patch("github_datastore.store.time.monotonic", side_effect=lambda: reader.now):
            complete = False
            while not complete and chunks < 10:
                chunks += 1
                complete = sync_once(self.path, workers=1, reconcile=True, reconcile_max_seconds=20)
                sync_once(self.path, workers=1)
        self.assertTrue(complete, f"{len(reader.expanded)} of {len(reader.items)} items after {chunks} chunks")
        self.assertEqual(chunks, 4)
        self.assertEqual(reader.enumerated, ["Vaquum/Test"] * 2)
        self.assertEqual(reader.batches, [20] * 12)
        self.assertEqual(reader.expanded, reader.items)
        self.assertEqual(self.item_ids(), reader.items)

    def test_item_added_between_chunks_is_not_removed_by_the_saved_listing(self) -> None:
        self.assertFalse(self.chunk())
        self.reader.items.append(103)
        added = {"id": 103, "number": 103, "item_kind": "issue", "updated_at": "2026-01-02T00:00:00Z"}
        with patch.object(self.reader, "list_repo_changed_items", return_value=[added]):
            sync_once(self.path, workers=1)
        self.assertFalse(self.chunk())
        self.assertEqual(self.reader.expanded, [100, 103, 101])
        self.assertEqual(self.item_ids(), [100, 101, 103])
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.item_ids(), [100, 101, 102, 103])

    def test_failed_item_is_attempted_once_in_a_pass(self) -> None:
        attempts: list[int] = []
        original = self.reader.expand_issue_or_pr

        def expand(repo: dict, item: dict) -> dict:
            attempts.append(item["id"])
            if item["id"] == 100:
                raise ItemGraphError("bad graph")
            return original(repo, item)

        with patch.object(self.reader, "expand_issue_or_pr", side_effect=expand):
            for _ in range(3):
                self.assertFalse(self.chunk())
            self.assertTrue(self.chunk())
            self.assertEqual(attempts, [100, 101, 102])
            self.assertIsNotNone(self.state("100", ITEM_SYNC_ERRORS))
            sync_once(self.path, workers=1)
        self.assertEqual(attempts, [100, 101, 102, 100])

    def test_item_deleted_on_github_during_a_pass_leaves_no_retry(self) -> None:
        self.assertFalse(self.chunk())
        self.reader.items.remove(101)
        original = self.reader.expand_issue_or_pr

        def expand(repo: dict, item: dict) -> dict:
            if item["id"] == 101:
                raise ItemGraphError("missing graph or identity mismatch")
            return original(repo, item)

        with patch.object(self.reader, "expand_issue_or_pr", side_effect=expand):
            self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.item_ids(), [100, 102])
        self.assertNotIn(ITEM_SYNC_ERRORS, self.scopes())

    def test_interrupted_run_finishes_its_listing_before_requesting_another(self) -> None:
        self.reader.fail_on = 101
        with self.assertRaisesRegex(RuntimeError, "interrupted expansion"):
            sync_once(self.path, workers=1, reconcile=True)
        self.reader.fail_on = None
        self.assertFalse(self.chunk())
        self.assertEqual(self.reader.expanded, [100, 102, 101])
        self.assertEqual(self.reader.enumerated, ["Vaquum/Test"])
        self.assertTrue(self.chunk())
        self.assertEqual(self.reader.expanded, [100, 102, 101])
        self.assertEqual(self.reader.enumerated, ["Vaquum/Test"] * 2)

    def test_ordinary_full_refresh_between_chunks_keeps_the_progress_of_the_pass(self) -> None:
        self.assertFalse(self.chunk())
        with closing(connect(self.path)) as conn, conn:
            set_state(conn, "repo:10", INVENTORY_RETRY_KEY, "incomplete")
        sync_once(self.path, workers=1)
        self.assertEqual(self.reader.enumerated, ["Vaquum/Test"] * 2)
        self.assertFalse(self.chunk())
        self.assertEqual(self.reader.enumerated, ["Vaquum/Test"] * 2)
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.reader.expanded.count(100), 1)

    def test_renamed_repository_discards_its_saved_listing(self) -> None:
        self.assertFalse(self.chunk())
        self.reader.repos[0].update(name="Renamed", full_name="Vaquum/Renamed")
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.reader.enumerated, ["Vaquum/Test", "Vaquum/Renamed"])
        self.assertEqual(self.reader.expanded, [100, 100, 101, 102])

    def test_pass_removes_the_checkpoints_of_a_repository_that_left_the_account(self) -> None:
        self.reader.repos.append(dict(repo_row(), id=20, node_id="R_20", name="Second", full_name="Vaquum/Second"))
        self.assertFalse(self.chunk())
        self.assertIn("reconcile:10", self.scopes())
        del self.reader.repos[0]
        self.reader.items = []
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertFalse([scope for scope in self.scopes() if scope.startswith("reconcile:")])

    def test_budget_yields_without_false_completion_and_delta_can_run_between_chunks(self) -> None:
        self.assertFalse(self.chunk())
        self.assertEqual(self.reader.expanded, [100])
        self.assertIsNone(self.state("last_reconcile_at"))
        self.assertEqual(self.state("last_sync_at"), "2026-01-01T00:00:00Z")
        self.assertEqual(self.state("full_build_complete", "repo:10"), "1")
        sync_once(self.path, workers=1)
        self.assertEqual(self.reader.enumerated, ["Vaquum/Test"])
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.reader.expanded, [100, 101, 102])
        self.assertEqual(self.reader.enumerated, ["Vaquum/Test"] * 2)
        self.assertIsNone(self.state(RECONCILE_PROGRESS_KEY))
        self.assertIsNotNone(self.state("last_reconcile_at"))
        self.reader.expanded.clear()
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.reader.expanded, [100, 101, 102])

    def test_resume_reenumerates_edits_additions_and_removals_with_exact_membership(self) -> None:
        self.assertFalse(self.chunk())
        self.reader.items = [100, 102, 103]
        self.reader.versions[100] = "2026-01-03T00:00:00Z"
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.reader.expanded, [100, 101, 102, 100, 103])
        conn = connect(self.path)
        try:
            self.assertEqual([row[0] for row in conn.execute("SELECT item_id FROM items ORDER BY item_id")], [100, 102, 103])
            self.assertEqual(conn.execute("SELECT updated_at FROM items WHERE item_id = 100").fetchone()[0], self.reader.versions[100])
        finally:
            conn.close()

    def test_exception_and_legacy_retry_markers_resume_mid_repository(self) -> None:
        conn = connect(self.path)
        with conn:
            set_state(conn, "repo:10", "full_build_retry_required", "1")
        conn.close()
        self.reader.fail_on = 101
        with self.assertRaisesRegex(RuntimeError, "interrupted expansion"):
            sync_once(self.path, workers=1)
        self.assertEqual(self.reader.expanded, [100, 102])
        self.reader.fail_on = None
        self.assertTrue(sync_once(self.path, workers=1))
        self.assertEqual(self.reader.expanded, [100, 102, 101])
        self.assertIsNone(self.state("full_build_retry_required", "repo:10"))

    def test_completed_repository_is_not_repeated_after_budget_yields(self) -> None:
        self.reader.items = []
        self.reader.repos.append(dict(repo_row(), id=20, node_id="R_20", name="Second", full_name="Vaquum/Second"))
        self.assertFalse(self.chunk())
        self.assertEqual(json.loads(self.state(RECONCILE_PROGRESS_KEY))["remaining"], ["20"])
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.reader.enumerated, ["Vaquum/Test", "Vaquum/Second"])

    def test_resume_does_not_trust_checkpoint_if_local_item_was_removed(self) -> None:
        self.assertFalse(self.chunk())
        conn = connect(self.path)
        with conn:
            conn.execute("DELETE FROM items WHERE item_id = 100")
        conn.close()
        self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        self.assertEqual(self.reader.expanded, [100, 101, 102, 100])

    def test_invalid_budget_and_corrupt_progress_fail_explicitly(self) -> None:
        for value in [0, -1, float("nan"), float("inf")]:
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "positive finite"):
                sync_once(self.path, reconcile=True, reconcile_max_seconds=value)
        with self.assertRaisesRegex(ValueError, "requires reconcile"):
            sync_once(self.path, reconcile_max_seconds=1)
        conn = connect(self.path)
        with conn:
            set_state(conn, "org", RECONCILE_PROGRESS_KEY, '{"remaining": []}')
        conn.close()
        with self.assertRaisesRegex(RuntimeError, "invalid reconciliation progress"):
            sync_once(self.path, workers=1, reconcile=True)
        with closing(connect(self.path)) as conn, conn:
            conn.execute("DELETE FROM sync_state WHERE key = ?", (RECONCILE_PROGRESS_KEY,))
            set_state(conn, "reconcile:10", RECONCILE_LISTING_KEY, '{"repo": ["Vaquum/Test", true], "items": [{"id": 100}]}')
        with self.assertRaisesRegex(RuntimeError, "invalid reconciliation listing for Vaquum/Test"):
            sync_once(self.path, workers=1, reconcile=True)

    def test_real_cli_reports_partial_and_completed_chunks(self) -> None:
        args = ["--db", str(self.path), "sync", "--workers", "1", "--reconcile",
                "--reconcile-max-seconds", "1"]
        output = io.StringIO()
        with redirect_stdout(output), patch("github_datastore.store.ITEM_GRAPH_BATCH_SIZE", 1), spent_budget():
            main(args)
        self.assertEqual(json.loads(output.getvalue()), {"reconcile_complete": False})
        self.assertIsNone(self.state("last_reconcile_at"))
        for complete in (False, True):
            output = io.StringIO()
            with redirect_stdout(output), patch("github_datastore.store.time.monotonic", return_value=0):
                main(args)
            self.assertEqual(json.loads(output.getvalue()), {"reconcile_complete": complete})
        self.assertEqual(self.reader.expanded, [100, 101, 102])

    def test_issues_setting_change_revisits_a_repository_completed_in_an_earlier_chunk(self) -> None:
        self.reader.repos[0]["has_issues"] = False
        self.reader.repos.append(dict(repo_row(), id=20, node_id="R_20", name="Second", full_name="Vaquum/Second"))
        self.reader.items = []
        self.assertFalse(self.chunk())
        self.reader.repos[0]["has_issues"] = True
        stub = {"id": 100, "number": 100, "item_kind": "issue", "updated_at": "2026-01-02T00:00:00Z"}
        with patch.object(self.reader, "list_repo_issues", side_effect=lambda name: [stub] if name == "Vaquum/Test" else []):
            self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        conn = connect(self.path)
        try:
            self.assertEqual([tuple(row) for row in conn.execute("SELECT item_id, repo_full_name FROM items")], [(100, "Vaquum/Test")])
        finally:
            conn.close()

    def test_newer_concurrent_delta_does_not_abort_reconciliation_as_a_backward_timestamp(self) -> None:
        self.reader.items = [100]
        original = self.reader.list_repo_issues

        def enumerate_then_delta(name: str) -> list[dict]:
            stubs = original(name)
            self.reader.versions[100] = "2026-01-03T00:00:00Z"
            latest = self.reader.expand_issue_or_pr(repo_row(), stubs[0])
            conn = connect(self.path)
            try:
                store_expanded(conn, latest)
            finally:
                conn.close()
            return stubs

        with patch.object(self.reader, "list_repo_issues", side_effect=enumerate_then_delta):
            self.assertTrue(sync_once(self.path, workers=1, reconcile=True))
        conn = connect(self.path)
        try:
            self.assertEqual(conn.execute("SELECT updated_at FROM items WHERE item_id = 100").fetchone()[0], "2026-01-03T00:00:00Z")
        finally:
            conn.close()

    def test_quota_failure_in_a_batch_is_not_hidden_by_a_spent_budget(self) -> None:
        self.reader.items = [100, 101]
        quota_raised = Event()
        original = self.reader.expand_issue_or_pr

        def expand(repo: dict, item: dict) -> dict:
            if item["id"] == 101:
                quota_raised.set()
                raise GitHubRateLimitError("quota exhausted", 2_000_000_000)
            if not quota_raised.wait(2):
                raise AssertionError("quota worker did not start")
            return original(repo, item)

        with patch.object(self.reader, "expand_issue_or_pr", side_effect=expand), spent_budget():
            with self.assertRaises(GitHubRateLimitError) as caught:
                sync_once(self.path, workers=2, reconcile=True, reconcile_max_seconds=1)
        self.assertEqual(caught.exception.reset_at, 2_000_000_000)
        self.assertIsNone(self.state("last_reconcile_at"))
