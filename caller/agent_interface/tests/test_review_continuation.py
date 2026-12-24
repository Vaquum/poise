"""Caller protocol proof; providers and GitHub writes are isolated stand-ins."""
import json
import io
import os
import sqlite3
import subprocess
import sys
import tempfile
import zlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager, nullcontext, redirect_stderr, redirect_stdout
from hashlib import sha256
from pathlib import Path
from threading import Barrier
from time import time
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch
from uuid import uuid4

import httpx

import agent_interface as api
from agent_interface import atoms, issue_review, pr_approve, pr_review, progress, review_budget, review_continuation as continuation, review_evidence, \
    review_receipt, review_repository, review_stages, structured_review
from agent_interface.model_catalog import CATALOG
from github_interface.atoms.review_response import qualifying_response
from github_interface.atoms import review_checkout
from github_interface import cli as github_cli
from github_interface.client import GitHubRequestError
from review_submission_fixture import submission_args

HEAD, BASE = "a" * 40, "b" * 40
MODEL = CATALOG.resolve("gpt-6-astra-ultra")
ASSESSMENT = {"verdict": "Verified the supplied change and all required cross-unit contracts.",
              "reviewed_context": "Inspected the pinned diff, required source pages and unit boundaries.",
              "limitations": "Isolated protocol proof; no application tests run by the reviewer."}


def packet(count=1):
    names = [f"src/f{index:03d}.py" for index in range(count)]
    return {"repository": "o/r", "pull_number": 12, "head_sha": HEAD,
            "pull": {"base": {"sha": BASE}, "title": "Continuation regression", "body": "Review context"},
            "merge_base_sha": BASE, "files": [{"filename": name} for name in names],
            "linked_issues": [],
            "excluded_files": [{"path": "data.zip", "reason": "archive payload"}], "coverage": "complete",
            "diff": "\n".join(f"diff --git a/{name} b/{name}\n--- /dev/null\n+++ b/{name}\n"
                               "@@ -0,0 +1,2 @@\n+contract = 'value'\n+consumer(contract)" for name in names)}


def verified_packet_fixture(fetch):
    """Existing packet mocks represent completed, independently verified reads."""
    def run(*args, **kwargs):
        raw = fetch(*args, **kwargs)
        if kwargs.get("publication_basis") is not None and isinstance(raw, str):
            value = json.loads(raw)
            if isinstance(value, dict) and value.get("outcome") != "superseded":
                raw = json.dumps({**value, "_caller_publication_precheck": False})
        return raw
    return run


def supplied(prompt):
    return json.JSONDecoder().raw_decode(prompt.split("PR packet:\n", 1)[1])[0]


def verdict(prompt, comments=(), requests=()):
    evidence = json.loads(prompt.split("Required evidence IDs for a terminal verdict: ", 1)[1].splitlines()[0])
    return json.dumps({"action": "inspect" if requests else "request_changes" if comments else "reviewed_clean",
                       "comments": list(comments), "assessment": ASSESSMENT, "requests": list(requests),
                       "evidence": [] if requests else evidence})


class TestReviewContinuation(TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(api, "DB", Path(self.directory.name) / "calls.sqlite3"))
        self.stack.enter_context(patch.object(api, "RESPONSES", Path(self.directory.name) / "responses"))
        api.init_db()
        self.clock = SimpleNamespace(now=0.0)
        for module in (review_budget, structured_review, continuation):
            self.stack.enter_context(patch.object(module, "monotonic", lambda: self.clock.now))
        self.stack.enter_context(patch.object(review_evidence, "read_clock", return_value=("test-boot", 0)))
        def fake_watch(*_args):
            gate = Path(self.directory.name) / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(check_closed=lambda: None, gate_path=str(gate)))
        self.stack.enter_context(patch.object(structured_review, "ReviewWatch", side_effect=fake_watch))
        # The fixture binds a native-source Call in this process, so cleanup
        # takes the legacy host-wide process scan; an unreadable runner-owned
        # /proc entry must not fail settlement. Production keeps its
        # fail-closed scan; allocation, physical cleanup and receipts stay real.
        self.stack.enter_context(patch.object(issue_review, "_cwd_pids", return_value=[]))
        self.posts = []
        self.stack.enter_context(patch.object(structured_review.subprocess, "run", side_effect=self.submit))
        self.repository = SimpleNamespace(diff_packet=lambda value, _limit, **_kwargs: value, inspect=self.inspect)
        self.inspections = []

    def inspect(self, requests, *, timeout_s):
        self.inspections.extend(requests)
        return {"action": "review_context", "head_sha": HEAD, "results": [
            {"request": request, "lines": [{"line": request["start_line"], "text": "pinned evidence"}],
             "truncated": False, "next_line": None} for request in requests]}

    def submit(self, command, **_kwargs):
        if "--pr-review" in command:
            node = self.review_packet
            if "--manifest-only" in command and not node.get("diff_deferred"):
                node = {**node, "diff": "", "diff_deferred": True, "coverage": "incomplete"}
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(node))
        database, call_id = review_receipt._call.get()
        with review_receipt.invocation_environment(database, call_id, True, initialize=False):
            body = review_receipt.begin_submission("Verified final verdict", HEAD)
        self.posts.append((submission_args(command), body))
        return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(
            {"action": "requested_changes" if "--request-changes" in command else "approved_pr" if "--approve-pr" in command else "reviewed_clean",
             "review_id": 91, "head_sha": HEAD}))

    @contextmanager
    def call(self, node, resume=None, slot="sol", policy="policy", behavior="pr_review", *,
               source="poise:behavior-chain", units_per_call=None):
        self.review_packet = node
        call_id = api.track(MODEL.identity, "", "12", "o/r", "reviewer", behavior,
                            expected_head=HEAD, source=source, managed_review=units_per_call is not None)
        review_receipt.bind(api.DB, call_id)
        with review_budget.ReviewBudget(), review_receipt.invocation_environment(api.DB, call_id, True), \
                continuation.request(slot, resume, units_per_call):
            review_receipt.prepare_response(json.dumps(node), MODEL.identity, policy=policy)
            try:
                yield call_id
            finally:
                api.resource_ownership.cleanup_remaining(api.DB, call_id)
                with sqlite3.connect(api.DB) as conn:
                    conn.execute("update calls set status='failed', resources_settled_at=1 where id=?", (call_id,))

    def run_review(self, node, ask, behavior="pr_review", **kwargs):
        raw = json.dumps(node)
        mock_packet = atoms.packet
        packet_fixture = patch.object(atoms, "packet", side_effect=verified_packet_fixture(mock_packet)) \
            if isinstance(mock_packet, Mock) else nullcontext()
        with (patch.dict(structured_review.ASK, {"codex": ask}) if ask is not None else nullcontext()), packet_fixture:
            return structured_review.run(self.directory.name, "system", "PR packet:\n" + raw, MODEL, behavior,
                                        "https://github.com/o/r/pull/12", "reviewer", HEAD, 1413,
                                        repository=self.repository, packet=raw, continuation_policy="policy", **kwargs)

    def artifact(self, call):
        with sqlite3.connect(api.DB) as conn:
            return json.loads(conn.execute("select artifact from calls where id=?", (call,)).fetchone()[0])

    def saved(self, root):
        with sqlite3.connect(api.DB) as conn:
            return json.loads(conn.execute("select artifact from calls where id=?", (root,)).fetchone()[0])["review_progress"]

    def resume(self, root):
        return f"{root}:{self.saved(root)['generation']}"

    def test_twenty_two_groups_resume_a_later_deadline_and_publish_one_verified_verdict(self):
        self.later_deadline(176, 22)

    def test_oversized_diff_line_continues_all_files_before_one_review(self):
        node = packet(40)
        source = node["diff"].replace("+contract = 'value'", "+contract = '" + "x" * 120_000 + "'", 1) + "\n"
        paths = [entry["filename"] for entry in node["files"]]
        checkout = Path(self.directory.name) / "checkout"
        (checkout / ".git").mkdir(parents=True)
        (checkout / ".git" / "caller-review.diff").write_text(source)
        (checkout / ".git" / review_checkout.MANIFEST).write_text(json.dumps({"head_sha": HEAD,
            "files": paths, "diff_files": paths}))
        self.repository = review_repository.Repository(checkout, {"head_sha": HEAD})
        self.repository.inspect = lambda requests, **_kwargs: review_checkout.inspect(checkout, requests)
        node.update(diff="", diff_deferred=True, coverage="incomplete")
        seen = set()

        def ask(*args):
            value = supplied(args[3])
            seen.update(entry["filename"] for entry in value["files"])
            return verdict(args[3])

        root = resume = None
        with patch.object(atoms, "packet", return_value=json.dumps(node)):
            for _ in range(10):
                with self.call(node, resume, units_per_call=2) as call_id:
                    try:
                        result = self.run_review(node, ask)
                    except continuation.Continuation as held:
                        self.assertEqual(held.result["outcome"], "continuation_required")
                        self.assertEqual(self.posts, [])
                    else:
                        self.assertIn('"review_id": 91', result)
                        break
                    root = root or call_id
                resume = self.resume(root)
            else:
                self.fail("bounded review did not reach finalization")
        self.assertEqual(seen, set(paths))
        self.assertEqual(len(self.posts), 1)
        self.assertIn("--reviewed-clean", self.posts[0][0])
        self.assertEqual(self.repository.warnings, [])

    def test_six_unit_slices_of_a_22_group_review_keep_original_receipts(self):
        node = packet(176)
        seen = []

        def ask(*args):
            self.clock.now += 68
            value = supplied(args[3])
            if "required_cross_unit_evidence" in value:
                self.assertEqual(len(value["required_cross_unit_evidence"]), 22)
                seen.append("integration")
            else:
                seen.append(value["files"][0]["filename"])
            return verdict(args[3])

        for source in ("poise:behavior-chain", "poise:review-new-prs"):
            with self.subTest(source=source), patch.object(atoms, "packet", return_value=json.dumps(node)):
                root, resume = None, None
                self.posts.clear()
                seen.clear()
                for completed in (6, 12, 18, 23):
                    with self.call(node, resume, slot=source, source=source, units_per_call=6) as call_id:
                        if completed < 23:
                            with self.assertRaises(continuation.Continuation) as stopped:
                                self.run_review(node, ask)
                            self.assertEqual(stopped.exception.result["outcome"], "continuation_required")
                            self.assertEqual(self.posts, [])
                        else:
                            self.assertIn('"review_id": 91', self.run_review(node, ask))
                        with sqlite3.connect(api.DB) as conn:
                            call_source, raw = conn.execute("select source,artifact from calls where id=?", (call_id,)).fetchone()
                        self.assertEqual(call_source, source)
                        root = root or call_id
                        evidence = json.loads(raw)["review_checkpoint"]
                        self.assertEqual((evidence["root_call"], evidence["unit"], evidence["required_units"]), (root, completed, 23))
                        self.assertGreaterEqual(evidence["spent_ms"], completed * 68_000)
                        self.assertGreater(evidence["last_progress_at"], 0)
                    resume = self.resume(root)
                self.assertEqual(seen, [f"src/f{i:03d}.py" for i in range(0, 176, 8)] + ["integration"])
                self.assertEqual(self.saved(root)["publisher"], call_id)
                self.assertEqual(len(self.posts), 1)

    def test_resumes_a_checkpoint_created_before_progress_metadata(self):
        node = packet(9)
        seen = []

        def ask(*args):
            value = supplied(args[3])
            seen.append("integration" if "required_cross_unit_evidence" in value else value["files"][0]["filename"])
            return verdict(args[3])

        with self.call(node, units_per_call=1) as root:
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, ask)
        with sqlite3.connect(api.DB) as conn:
            artifact = json.loads(conn.execute("select artifact from calls where id=?", (root,)).fetchone()[0])
            del artifact["review_checkpoint"]
            for key in ("required_units", "last_progress_at", "progress_call"):
                del artifact["review_progress"][key]
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))

        with self.call(node, self.resume(root), units_per_call=6) as final, \
                patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.assertIn('"review_id": 91', self.run_review(node, ask))
        self.assertEqual(seen, ["src/f000.py", "src/f008.py", "integration"])
        self.assertEqual(self.saved(root)["required_units"], 3)
        self.assertEqual(self.saved(root)["publisher"], final)
        self.assertEqual(len(self.posts), 1)

    def test_completed_resumed_review_starts_retention_on_its_final_call(self):
        node = packet(9)
        ask = lambda *args: verdict(args[3])
        with self.call(node, units_per_call=1) as root:
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, ask)
        with self.call(node, self.resume(root), units_per_call=6) as final, \
                patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.assertIn('"review_id": 91', self.run_review(node, ask))
        self.assertNotEqual(root, final)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set status='completed',head_sha=?,action='reviewed_clean' where id=?", (HEAD, final))
            self.assertEqual(review_evidence.retire_completed(conn, now=200, clock=("test-boot", 20)), 1)
            self.assertEqual(conn.execute("select retired_at from review_evidence_epochs where root=? and epoch=0", (root,)).fetchone()[0], 200)

    def test_twenty_two_groups_can_spend_more_than_one_call_and_publish_once(self):
        node = packet(176)
        completed = []
        unit_seconds = 68

        def ask(*args):
            prompt, timeout = args[3], args[-1]
            self.clock.now += min(timeout, unit_seconds)
            if timeout < unit_seconds:
                raise subprocess.TimeoutExpired("isolated provider", timeout)
            value = supplied(prompt)
            if "required_cross_unit_evidence" in value:
                self.assertEqual(len(value["required_cross_unit_evidence"]), 22)
                completed.append("integration")
            else:
                completed.append(value["files"][0]["filename"])
            return verdict(prompt)

        with self.call(node) as root:
            with self.assertRaises(continuation.Continuation) as stopped:
                self.run_review(node, ask)
            self.assertEqual(stopped.exception.result["outcome"], "continuation_required")
            self.assertEqual(self.saved(root)["unit"], len(completed))
            self.assertTrue(0 < len(completed) < 22)
            self.assertLessEqual(self.clock.now, review_budget.REVIEW_TIMEOUT_SECONDS - continuation.FINALIZATION_RESERVE_SECONDS)
            self.assertEqual(self.posts, [])

        with self.call(node, self.resume(root)) as publisher:
            output = self.run_review(node, ask)
            with sqlite3.connect(api.DB) as conn:
                receipt = json.loads(conn.execute("select artifact from calls where id=?", (publisher,)).fetchone()[0])
        self.assertEqual(completed, [f"src/f{i:03d}.py" for i in range(0, 176, 8)] + ["integration"])
        self.assertGreater(len(completed) * unit_seconds, review_budget.REVIEW_TIMEOUT_SECONDS)
        self.assertGreaterEqual(self.saved(root)["spent_ms"], len(completed) * unit_seconds * 1000)
        self.assertEqual(self.saved(root)["publisher"], publisher)
        self.assertEqual(receipt["review_response"]["coverage"], "complete")
        self.assertIn('"review_id": 91', output)
        self.assertEqual(len(self.posts), 1)

    def test_isomora_821_resumes_group_four_of_ten(self):
        self.later_deadline(74, 10)

    def later_deadline(self, files, groups):
        node = packet(files)
        observed, interrupted = [], False

        def ask(root, _model, _system, prompt, _schema, _watch, timeout):
            nonlocal interrupted
            # Codex, Antigravity and Muse read this file as their output
            # schema; without evidence their verdicts cannot validate.
            on_disk = json.loads((root / "verdict.schema.json").read_text())
            self.assertIn("evidence", on_disk["required"])
            self.assertIn("evidence", on_disk["properties"])
            value = supplied(prompt)
            group = value.get("review_scope", "integration")
            integration = "required_cross_unit_evidence" in value
            if not integration:
                observed.append(value["files"][0]["filename"])
            self.clock.now += 0.1 if interrupted else 1
            if f"file group 4 of {groups}" in group and not interrupted:
                interrupted = True
                self.clock.now += timeout
                raise subprocess.TimeoutExpired("isolated provider", timeout)
            return verdict(prompt)

        with self.call(node) as root:
            with self.assertRaises(continuation.Continuation) as stopped:
                self.run_review(node, ask)
            self.assertEqual(stopped.exception.result["outcome"], "continuation_required")
            self.assertEqual(self.saved(root)["unit"], 3)  # Isomora #821, group 4/10 shape.
            with self.assertRaisesRegex(RuntimeError, "complete, exclusively reserved"):
                review_receipt.complete_response(ASSESSMENT, HEAD)
            self.assertEqual(self.posts, [])
        with self.call(node, self.resume(root)) as publisher:
            output = self.run_review(node, ask)
            self.assertIn('"review_id": 91', output)
            with sqlite3.connect(api.DB) as conn:
                response = json.loads(conn.execute("select artifact from calls where id=?", (publisher,)).fetchone()[0])["review_response"]
            self.assertEqual(response["coverage"], "complete")
            self.assertEqual(response["invocation_id"], publisher)
            self.assertEqual(self.saved(root)["publisher"], publisher)
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(observed.count("src/f000.py"), 1)
        self.assertEqual(observed.count("src/f024.py"), 2)
        self.assertEqual(self.saved(root)["unit"], groups + 1)

    def test_failed_lookup_warns_and_valid_sibling_evidence_survives_resume(self):
        node = packet()
        missing = {"operation": "read", "path": "src/missing.py", "query": "", "start_line": 1}
        available = {**missing, "path": "src/f000.py"}

        def inspect(requests, *, timeout_s):
            result = self.inspect(requests, timeout_s=timeout_s)
            result["results"] = [result["results"][1], {"request": missing, "error": "tracked regular file not found"}]
            return result

        def ask(*args):
            prompt = args[3]
            if not self.inspections:
                return verdict(prompt, requests=[missing, available])
            self.assertIn("tracked regular file not found", prompt)
            self.assertIn("pinned evidence", prompt)
            return verdict(prompt)

        self.repository.inspect = inspect
        with self.call(node, units_per_call=1) as root:
            with api.progress.Progress(api.DB, root), self.assertRaises(continuation.Continuation) as yielded:
                self.run_review(node, ask)
        self.assertEqual(yielded.exception.result["outcome"], "continuation_required")
        with sqlite3.connect(api.DB) as conn:
            event = json.loads(conn.execute("select diagnostic from calls where id=?", (root,)).fetchone()[0])
        self.assertEqual(event["severity"], "warning")
        self.assertEqual(event["operation"], "github-interface.review-context")
        self.assertIn("Repository read of src/missing.py from line 1 failed. tracked regular file not found", event["stderr"])
        self.assertEqual(self.inspections, [missing, available])
        self.assertEqual(self.posts, [])

        with self.call(node, self.resume(root), units_per_call=1), patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.run_review(node, lambda *args: verdict(args[3]))
        self.assertEqual(len(self.posts), 1)
        command, _ = self.posts[0]
        self.assertIn("--reviewed-clean", command)
        assessment = json.loads(command[command.index("--assessment-json") + 1])
        self.assertIn("src/missing.py", assessment["limitations"])
        self.assertIn("tracked regular file not found", assessment["limitations"])

    def test_resumed_prompt_contains_the_cause_when_every_lookup_failed(self):
        node = packet()
        missing = {"operation": "read", "path": "src/missing.py", "query": "", "start_line": 1}

        def inspect(requests, *, timeout_s):
            self.inspections.extend(requests)
            return {"action": "review_context", "head_sha": HEAD,
                    "results": [{"request": missing, "error": "tracked regular file not found"}]}

        def timeout_after_inspection(*args):
            if not self.inspections:
                return verdict(args[3], requests=[missing])
            raise subprocess.TimeoutExpired("isolated provider", args[-1])

        def resumed(*args):
            prompt = args[3]
            self.assertIn('"inspection": []', prompt)
            self.assertIn("Repository read of src/missing.py from line 1 failed. tracked regular file not found", prompt)
            return verdict(prompt)

        self.repository.inspect = inspect
        with self.call(node) as root, self.assertRaises(continuation.Continuation) as yielded:
            self.run_review(node, timeout_after_inspection)
        self.assertEqual(yielded.exception.result["outcome"], "continuation_required")
        with self.call(node, self.resume(root)):
            self.run_review(node, resumed)
        self.assertEqual(self.inspections, [missing])
        self.assertEqual(len(self.posts), 1)

    def test_deferred_diff_keeps_the_available_file_and_submits_a_partial_note(self):
        source, node = packet(), packet(2)
        node.update(diff="", diff_deferred=True)
        repo = review_repository.Repository(Path(self.directory.name), {"head_sha": HEAD})
        lines = source["diff"].splitlines()

        def inspect(requests, *, timeout_s):
            request = requests[0]
            if request["start_line"] == 1:
                result = {"request": request, "lines": [{"line": index, "text": line}
                    for index, line in enumerate(lines, 1)], "truncated": True, "next_line": len(lines) + 1}
            else:
                result = {"request": request, "error": "git diff process exited"}
            return {"action": "review_context", "head_sha": HEAD, "results": [result]}

        def ask(*args):
            self.assertIn("consumer(contract)", supplied(args[3])["diff"])
            return verdict(args[3])

        self.repository = repo
        with patch.object(repo, "inspect", side_effect=inspect), self.call(node) as root:
            self.run_review(node, ask)
        command, _ = self.posts[0]
        self.assertIn("--partial-note", command)
        self.assertNotIn("--approve-pr", command)
        assessment = json.loads(command[command.index("--assessment-json") + 1])
        self.assertIn("git diff process exited", assessment["limitations"])
        self.assertIn("src/f001.py", assessment["limitations"])
        with sqlite3.connect(api.DB) as conn:
            artifact = json.loads(conn.execute("select artifact from calls where id=?", (root,)).fetchone()[0])
        self.assertEqual(artifact["review_response"]["coverage"], "incomplete")

    def test_staged_review_recovers_the_complete_packet_when_checkout_cannot_supply_source(self):
        ordinary = {**packet(12), "author_pr_comments": [{"id": 1, "body": "Earlier context"}]}
        manifest = {**ordinary, "diff": "", "diff_deferred": True, "coverage": "incomplete",
                    "author_pr_comments": [{"id": 2, "body": "Current context"}]}
        self.repository = review_repository.Repository(Path(self.directory.name), {"head_sha": HEAD},
                                                      unavailable="pinned checkout unavailable")
        commands = []
        seen = []

        def command(args, **kwargs):
            if "--pr-review" not in args:
                return self.submit(args, **kwargs)
            commands.append("--manifest-only" in args)
            node = manifest if commands[-1] else ordinary
            if "--publication-basis" in args:
                node = {**node, "_caller_publication_precheck": False}
            return SimpleNamespace(returncode=0, stdout=json.dumps(node), stderr="")

        def ask(*args):
            value = supplied(args[3])
            self.assertEqual(value["author_pr_comments"], manifest["author_pr_comments"])
            if "required_cross_unit_evidence" not in value:
                seen.extend(file["filename"] for file in value["files"])
            return verdict(args[3])

        with self.call(manifest, units_per_call=6) as root, patch.object(atoms.subprocess, "run", side_effect=command):
            selected = atoms.packet(self.directory.name, "https://github.com/o/r/pull/12", "reviewer", HEAD)
            self.run_review(json.loads(selected), ask)
        self.assertEqual(commands, [False, True, True])
        self.assertEqual(seen, [file["filename"] for file in ordinary["files"]])
        self.assertEqual(len(self.posts), 1)
        self.assertNotIn("--partial-note", self.posts[0][0])
        self.assertEqual(self.artifact(root)["review_response"]["coverage"], "complete")
        self.assertTrue(any("pinned checkout unavailable" in warning for warning in self.repository.warnings))

    def test_source_outage_retries_on_a_new_root_after_settlement(self):
        ordinary = packet(12)
        manifest = {**ordinary, "diff": "", "diff_deferred": True, "coverage": "incomplete"}
        message = "pinned checkout unavailable"
        self.repository = review_repository.Repository(Path(self.directory.name), {"head_sha": HEAD}, unavailable=message)
        with self.call(manifest, units_per_call=1) as failed:
            with self.assertRaises(atoms.AgentPreflightError) as caught:
                self.run_review(manifest, lambda *_: self.fail("reviewer ran without required source"))
            error = caught.exception
            self.assertEqual(error.code, review_repository.SOURCE_UNAVAILABLE)
            self.assertIn(message, error.diagnostic["stderr"])
            self.assertEqual(error.diagnostic["submission"], "none")
            api.finish(failed, "failed", action="not_started", outcome="preflight_failed",
                       error=str(error), error_code=error.code, diagnostic=error.diagnostic)
        self.assertIsNone(self.artifact(failed).get("review_checkpoint"))
        self.assertIsNone(self.artifact(failed).get("review_response"))
        self.assertEqual(self.posts, [])

        self.repository = SimpleNamespace(diff_packet=lambda *_args, **_kwargs: json.dumps(ordinary), inspect=self.inspect)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set resources_settled_at=null where id=?", (failed,))
        with self.call(manifest, units_per_call=1):
            with self.assertRaisesRegex(continuation.Continuation, "has not released its resources"):
                self.run_review(manifest, lambda *_: self.fail("reviewer ran before settlement"))
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set resources_settled_at=1 where id=?", (failed,))
        with self.call(manifest, units_per_call=1) as root:
            with self.assertRaises(continuation.Continuation) as caught:
                self.run_review(manifest, lambda *args: verdict(args[3]))
            self.assertEqual(caught.exception.result["outcome"], "continuation_required")
        self.assertEqual(self.artifact(root)["review_checkpoint"]["root_call"], root)
        self.assertEqual(self.saved(root)["attempts"], self.saved(failed)["attempts"] + 2)
        self.assertEqual(self.posts, [])

        with self.call(manifest, self.resume(root), units_per_call=6), \
                patch.object(atoms, "packet", return_value=json.dumps(manifest)):
            self.run_review(manifest, lambda *args: verdict(args[3]))
        self.assertEqual(len(self.posts), 1)
        self.assertNotIn("--partial-note", self.posts[0][0])

    STANDALONE = (("pr_review", "poise:review-new-prs"), ("pr_approve", "poise:approve-prs"))

    def outage(self, kind):
        """Fail the way each provider path fails, through its own classifier."""
        if kind == "rate-limited run":
            raise review_budget.ReviewLimitError(
                "Provider rate-limited this run for over a minute (codex); handing off so the next model can run instead",
                "review_provider_error")
        if kind == "retries exhausted":
            structured_review.provider_error("codex", "exceeded retry limit, last status: 429 Too Many Requests")
        structured_review.provider_failure({
            "balance": "Error: API error (status 402 Payment Required): Grok Build usage balance exhausted",
            "sign-in": "Your access token could not be refreshed because your refresh token was already used",
            "client exit": "muse: workspace root: /tmp/work",
            "content refusal": "safeguards flagged this message",
        }[kind], provider="codex", exit_code=1)

    def standalone(self, node, ask, behavior="pr_review", source="poise:review-new-prs", *, prepared=0.0):
        """One launch as Poise makes it: a slot, a unit limit and no saved review."""
        with self.call(node, behavior=behavior, source=source, units_per_call=6) as call_id, \
                patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.clock.now += prepared
            try:
                self.run_review(node, ask, behavior=behavior)
            except (atoms.AgentPreflightError, review_budget.ReviewLimitError) as error:
                return call_id, error
        return call_id, None

    def cut_off(self, node, kind, behavior="pr_review", source="poise:review-new-prs", *, after=1, ran=3.0, prepared=0.0):
        """Launch a review whose provider goes down in its next file group."""
        asked = []

        def ask(*args):
            asked.append(args[3])
            if len(asked) <= after:
                return self.clean(args[3], behavior)
            self.clock.now += ran
            self.outage(kind)

        return self.standalone(node, ask, behavior, source, prepared=prepared)

    @staticmethod
    def clean(prompt, behavior="pr_review"):
        return verdict(prompt).replace("reviewed_clean", "approve" if behavior == "pr_approve" else "reviewed_clean")

    def test_a_review_cut_off_by_its_provider_continues_from_its_saved_group(self):
        node = packet(24)
        kinds = {"balance": "review_provider_blocked", "sign-in": "authentication_failed", "client exit": "review_provider_exit",
                 "retries exhausted": "review_provider_error", "rate-limited run": "review_provider_error"}
        for behavior, source in self.STANDALONE:
            for kind, code in kinds.items():
                with self.subTest(source=source, kind=kind):
                    self.posts.clear()
                    root, error = self.cut_off(node, kind, behavior, source)
                    # Poise pauses the reviewer on the provider's own error.
                    self.assertEqual(error.code, code)
                    saved = self.saved(root)
                    self.assertEqual((saved["phase"], saved["owner"], saved["unit"]), ("paused", None, 1))
                    self.assertTrue(saved["reason"].startswith(f"{code}: "))
                    self.assertEqual(self.posts, [])
                    reviewed = []

                    def ask(*args):
                        value = supplied(args[3])
                        if "required_cross_unit_evidence" not in value:
                            reviewed.extend(file["filename"] for file in value["files"])
                        return self.clean(args[3], behavior)

                    call_id, error = self.standalone(node, ask, behavior, source)
                    self.assertIsNone(error)
                    self.assertEqual(self.artifact(call_id)["review_resume"]["root_call"], root)
                    self.assertEqual(reviewed, [f"src/f{index:03d}.py" for index in range(8, 24)])
                    self.assertEqual(len(self.posts), 1)
                with sqlite3.connect(api.DB) as conn:
                    conn.execute("delete from calls")

    def test_provider_outages_use_up_neither_review_time_nor_retries(self):
        node = packet(24)
        root, _ = self.cut_off(node, "balance", prepared=30)
        before = self.saved(root)["spent_ms"]
        for _ in range(20):
            call_id, error = self.cut_off(node, "balance", after=0, prepared=40)
            self.assertEqual(error.code, "review_provider_blocked")
            self.assertEqual(self.artifact(call_id)["review_resume"]["root_call"], root)
        # Twenty failed launches cost the seconds the provider ran, not their preparation.
        self.assertEqual(self.saved(root)["spent_ms"] - before, 20 * 3_000)

        def timed_out(*_args):
            raise review_budget.ReviewLimitError("Review file-group time limit reached", "review_budget_exhausted")

        # A first real timeout still has its second attempt.
        _, error = self.standalone(node, timed_out)
        self.assertEqual(error.result["outcome"], "continuation_required")
        _, error = self.standalone(node, lambda *args: verdict(args[3]))
        self.assertIsNone(error)
        self.assertEqual(len(self.posts), 1)

    def test_a_provider_that_dies_late_on_every_run_exhausts_the_review(self):
        node = packet(24)
        for launches in range(1, 8):
            _, error = self.cut_off(node, "client exit", after=0, ran=600)
            if isinstance(error, continuation.Continuation):
                break
        self.assertEqual(launches, 5)
        self.assertRegex(str(error), "^cumulative review time allowance exhausted")
        self.assertEqual(error.result["outcome"], "held")
        _, error = self.standalone(node, lambda *_: self.fail("an exhausted review launched its provider"))
        self.assertEqual(error.code, "review_continuation_held")
        self.assertEqual(self.posts, [])

    def test_a_review_held_on_an_outage_by_an_older_version_continues(self):
        stuck = "for over a minute (codex); handing off so the next model can run instead"
        for files, reason in enumerate(("authentication_failed: codex review failed: refresh token was already used",
                                        # A stuck provider was saved without its code.
                                        f"Provider rate-limited this run {stuck}",
                                        f"Provider kept reconnecting {stuck}"), 24):
            with self.subTest(reason):
                self.posts.clear()
                node = packet(files)
                root, _ = self.cut_off(node, "sign-in")
                with sqlite3.connect(api.DB) as conn:
                    artifact = self.artifact(root)
                    artifact["review_progress"].update(phase="held", reason=reason)
                    conn.execute("update calls set artifact=?,action='not_started',outcome='preflight_failed' where id=?",
                                 (json.dumps(artifact), root))
                    self.assertEqual(review_evidence.retire_idle(conn, now=time()), 1)
                call_id, error = self.standalone(node, lambda *args: verdict(args[3]))
                self.assertIsNone(error)
                self.assertEqual(self.artifact(call_id)["review_resume"]["root_call"], root)
                self.assertEqual(len(self.posts), 1)
                with sqlite3.connect(api.DB) as conn:
                    conn.execute("delete from calls")

    def test_only_an_outage_lets_a_stopped_review_continue(self):
        node = packet(24)
        unused = lambda *_: self.fail("a refused launch started its provider")
        refused = "saved review already exists"
        with self.subTest("the provider refused the content"):
            root, error = self.cut_off(node, "content refusal")
            self.assertEqual((error.code, self.saved(root)["phase"]), ("review_provider_blocked", "held"))
            self.assertRegex(str(self.standalone(node, unused)[1]), refused)
        with self.subTest("the reviewer returned no valid verdict"):
            other = packet(25)
            root, error = self.standalone(other, lambda *_: "not a verdict")
            self.assertEqual((error.code, self.saved(root)["phase"]), ("review_contract_violation", "held"))
            self.assertRegex(str(self.standalone(other, unused)[1]), refused)
        with self.subTest("the cut-off Call may still be running"):
            other = packet(26)
            root, _ = self.cut_off(other, "balance")
            with sqlite3.connect(api.DB) as conn:
                conn.execute("update calls set resources_settled_at=null where id=?", (root,))
            self.assertRegex(str(self.standalone(other, unused)[1]), "has not released its resources")
        with self.subTest("a behavior chain names the review it continues"):
            other, chain = packet(27), {"source": "poise:behavior-chain"}
            root, _ = self.cut_off(other, "balance", **chain)
            self.assertRegex(str(self.standalone(other, unused, **chain)[1]), refused)
        self.assertEqual(self.posts, [])

    def test_source_outage_retries_the_checkpoint_admitted_before_context_moved(self):
        original, changed = packet(12), packet(12)
        changed["pull"]["body"] = "Updated context while the review was paused"
        manifest = {**changed, "diff": "", "diff_deferred": True, "coverage": "incomplete"}
        with self.call(original, units_per_call=1) as root:
            with self.assertRaises(continuation.Continuation):
                self.run_review(original, lambda *args: verdict(args[3]))
        admitted = self.resume(root)
        self.repository = review_repository.Repository(Path(self.directory.name), {"head_sha": HEAD},
                                                      unavailable="pinned checkout unavailable")
        with self.call(manifest, admitted, units_per_call=6) as failed:
            with self.assertRaises(atoms.AgentPreflightError) as caught:
                self.run_review(manifest, lambda *_: self.fail("reviewer ran without refreshed source"))
            self.assertEqual(caught.exception.code, review_repository.SOURCE_UNAVAILABLE)
            api.finish(failed, "failed", action="not_started", outcome="preflight_failed",
                       error=str(caught.exception), error_code=caught.exception.code)
        self.assertNotEqual(admitted, self.resume(root))
        self.assertEqual(self.posts, [])

        self.repository = SimpleNamespace(diff_packet=lambda *_args, **_kwargs: json.dumps(changed), inspect=self.inspect)
        with self.call(manifest, admitted, units_per_call=6) as resumed, \
                patch.object(atoms, "packet", return_value=json.dumps(manifest)):
            self.run_review(manifest, lambda *args: verdict(args[3]))
        self.assertEqual(self.artifact(resumed)["review_checkpoint"]["root_call"], root)
        self.assertEqual(len(self.posts), 1)
        self.assertNotIn("--partial-note", self.posts[0][0])

    def test_inspection_cap_defers_nonbreaking_findings_without_pr_round_flags(self):
        node = packet(37)
        read = {"operation": "read", "path": "src/f016.py", "query": "", "start_line": 1}
        finding = {"path": "src/f016.py", "line": 2, "side": "RIGHT", "body": "[p1] Consumer uses the wrong contract."}
        def inspect(requests, *, timeout_s):
            response = self.inspect(requests, timeout_s=timeout_s)
            result = response["results"][0]
            result.update(truncated=requests[0]["start_line"] < 14,
                          next_line=requests[0]["start_line"] + 1 if requests[0]["start_line"] < 14 else None)
            return response

        self.repository.inspect = inspect
        calls = []

        def ask(_root, _model, _system, prompt, *_args):
            value = supplied(prompt)
            if "file group 3 of 5" in value.get("review_scope", ""):
                pending = json.loads(prompt.split("Optional unfinished inspection requests: ", 1)[1].splitlines()[0])
                request = pending or [read]
                calls.append(request[0]["start_line"])
                if request[0]["start_line"] == 3:
                    self.assertIn("This is the last inspection round. No further inspection rounds will follow.", prompt)
                if "Repository inspection is finished" not in prompt:
                    return verdict(prompt, [finding], request)
            return verdict(prompt)

        with self.call(node) as root, \
                patch.object(structured_review, "_file_capped_followup", return_value=("issue #18", None)) as ticket:
            self.run_review(node, ask)
        self.assertEqual(calls, [1, 2, 3, 4])
        self.assertEqual([request["start_line"] for request in self.inspections], [1, 2, 3])
        command = self.posts[0][0]
        self.assertIn("--reviewed-clean", command)
        self.assertEqual(ticket.call_args.args[4:7], (None, None, [finding]))
        self.assertEqual(self.artifact(root)["deferred_findings"], "issue #18")
        assessment = json.loads(command[command.index("--assessment-json") + 1])
        self.assertIn("src/f016.py from line 4 was not read", assessment["limitations"])
        self.assertIn("reached its round limit", assessment["limitations"])

    def test_inspection_rounds_are_shared_across_groups_and_resumed_calls(self):
        node = packet(9)
        final_rounds = []

        def ask(_root, _model, _system, prompt, *_args):
            value = supplied(prompt)
            if "Repository inspection is finished" in prompt:
                self.assertEqual(len(self.inspections), 3)
                return verdict(prompt)
            count = len(self.inspections)
            if count == 1 and value["files"][0]["filename"] == "src/f000.py":
                return verdict(prompt)
            if count == 2:
                final_rounds.append(prompt)
            read = {"operation": "read", "path": value["files"][0]["filename"], "query": "", "start_line": count + 1}
            return verdict(prompt, [], [read])

        with self.call(node, units_per_call=1) as root, self.assertRaises(continuation.Continuation):
            self.run_review(node, ask)
        self.assertEqual(len(self.inspections), 1)
        with self.call(node, self.resume(root), units_per_call=6) as finished, \
                patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.run_review(node, ask)
        self.assertNotIn("deferred_findings", self.artifact(finished))
        self.assertEqual(len(final_rounds), 1)
        self.assertIn("Inspection round 3 of 3", final_rounds[0])
        self.assertIn("No further inspection rounds will follow", final_rounds[0])
        self.assertEqual(len(self.posts), 1)

    def test_each_material_basis_uses_a_fresh_codex_conversation(self):
        original = packet()
        bases = [original]
        for index in range(1, 54):
            updated = json.loads(json.dumps(bases[-1]))
            updated["pull"]["body"] = f"New verification evidence {index}."
            if index == 1:
                updated["linked_issues"] = [{"number": 19, "title": "New issue", "body": "Context"}]
            bases.append(updated)
        conversations = []

        def run_codex(command, *, input, **kwargs):
            thread = command[command.index("resume") + 1] if "resume" in command else str(uuid4())
            conversations.append(thread)
            Path(command[command.index("--output-last-message") + 1]).write_text(verdict(input))
            events = [{"type": "thread.started", "thread_id": thread}, {"type": "turn.completed"}]
            return SimpleNamespace(returncode=0, stdout="\n".join(map(json.dumps, events)), stderr="")

        def watch(*_args):
            gate = Path(self.directory.name) / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(check_closed=lambda: None, run=run_codex, gate_path=str(gate)))
        with self.call(original, units_per_call=6) as root, \
                patch.object(structured_review, "ReviewWatch", side_effect=watch), \
                patch.object(structured_review, "codex_environment", return_value={}), \
                patch.object(atoms, "packet", side_effect=[json.dumps(value) for value in [*bases[1:], bases[-1]]]):
            self.run_review(original, structured_review.ask_codex)
        self.assertEqual(len(conversations), 108)
        self.assertTrue(all(conversations[index] == conversations[index + 1] for index in range(0, 108, 2)))
        self.assertEqual(len(set(conversations)), 54)
        self.assertEqual(len(self.posts), 1)
        with sqlite3.connect(api.DB) as conn:
            epochs = [review_evidence.read(conn, root, index) for index in range(54)]
            for epoch in epochs:
                events = [item["input"] for item in epoch["inputs"]]
                self.assertEqual([event["type"] for event in events if event["type"] != "basis"],
                                 ["request", "native_request", "native_result", "response"] * 2)
                self.assertEqual(sum(event["type"] == "basis" for event in events), 1)
                self.assertTrue(all("env" not in event for event in events))
                for event in (event for event in events if event["type"] == "native_request"):
                    self.assertEqual([item["name"] for item in event["files"]], ["verdict.schema.json"])
                    self.assertEqual(event["files"][0]["sha256"], sha256(event["files"][0]["content"].encode()).hexdigest())
            self.assertTrue(all(epoch["superseded_at"] is not None for epoch in epochs[:-1]))
            self.assertIsNone(epochs[-1]["superseded_at"])
            last_change = max(epoch["superseded_at"] for epoch in epochs[:-1])
            while True:
                batch = review_evidence.expire(conn, now=last_change + review_evidence.RETENTION_SECONDS,
                                               clock=("test-boot", review_evidence.RETENTION_SECONDS))
                self.assertLessEqual(batch["records"], 64)
                if not batch["more"]:
                    break
            for index in range(53):
                self.assertTrue(all(event["input"] is None for event in review_evidence.read(conn, root, index)["inputs"]))
            self.assertTrue(all(event["input"] is not None for event in review_evidence.read(conn, root, 53)["inputs"]))

    def test_changed_review_basis_has_time_after_prior_basis_spends_its_allowance(self):
        original = packet()
        edited = json.loads(json.dumps(original))
        edited["pull"]["body"] = "Changed verification evidence"
        with self.call(original, units_per_call=6) as call_id:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.funded(lambda grant: setattr(self.clock, "now", self.clock.now + grant),
                           continuation.OBLIGATION_TIME_MS / 1000 - continuation.FINALIZATION_RESERVE_SECONDS)
            previous_spent = self.saved(call_id)["spent_ms"]
            session.restart(json.dumps(edited), MODEL.identity, "policy", "")
            from agent_interface.review_deadline import DeadlineRenewal
            renewal = DeadlineRenewal(api.DB, call_id)
            self.assertTrue(renewal.consume())
            self.assertFalse(renewal.consume())
            self.assertEqual(review_budget.timeout(review_budget.REVIEW_TIMEOUT_SECONDS), review_budget.REVIEW_TIMEOUT_SECONDS)
            usage = review_budget.usage()
            self.assertEqual(usage["total_seconds"] - usage["used_seconds"], review_budget.REVIEW_TIMEOUT_SECONDS)
            session.funded(lambda _grant: None, 1)
            self.assertGreaterEqual(self.saved(call_id)["spent_ms"], previous_spent)
        self.assertEqual(self.posts, [])

    def test_unchanged_basis_does_not_renew_the_call_deadline(self):
        original = packet()
        with self.call(original, units_per_call=6) as call_id:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            self.clock.now += 100
            before = review_budget.timeout(review_budget.REVIEW_TIMEOUT_SECONDS)
            with patch.object(review_budget, "renew_material_basis") as renew:
                session.restart(json.dumps(original), MODEL.identity, "policy", "")
            renew.assert_not_called()
            self.assertEqual(review_budget.timeout(review_budget.REVIEW_TIMEOUT_SECONDS), before)
            self.assertNotIn("review_deadline", self.artifact(call_id))

    def test_unchanged_restart_does_not_erase_a_pending_changed_basis_grant(self):
        from agent_interface.review_deadline import DeadlineRenewal

        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "Changed evidence"
        with self.call(original, units_per_call=6) as call_id:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            renewal = DeadlineRenewal(api.DB, call_id)
            session.restart(json.dumps(changed), MODEL.identity, "policy", "")
            session.restart(json.dumps(changed), MODEL.identity, "policy", "")
            self.assertTrue(renewal.consume())
            self.assertFalse(renewal.consume())

    def test_unchanged_restart_cannot_reuse_an_already_consumed_grant(self):
        from agent_interface.review_deadline import DeadlineRenewal

        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "Changed evidence"
        again = json.loads(json.dumps(changed))
        again["pull"]["body"] = "Changed again"
        with self.call(original, units_per_call=6) as call_id:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            renewal = DeadlineRenewal(api.DB, call_id)
            session.restart(json.dumps(changed), MODEL.identity, "policy", "")
            self.assertTrue(renewal.consume())
            session.restart(json.dumps(changed), MODEL.identity, "policy", "")
            self.assertFalse(renewal.consume())
            session.restart(json.dumps(again), MODEL.identity, "policy", "")
            self.assertTrue(renewal.consume())

    def test_restarted_review_uses_fresh_call_time_and_finishes(self):
        original = packet()
        fresh = json.loads(json.dumps(original))
        fresh["pull"]["body"] = "Changed verification evidence"
        observed = []

        def ask(*args):
            observed.append(supplied(args[3]))
            if len(observed) <= 2:
                self.clock.now += 600
            elif len(observed) == 3:
                self.clock.now += 100
            return verdict(args[3])

        with self.call(original, units_per_call=6) as call_id, \
                patch.object(atoms, "packet", return_value=json.dumps(fresh)):
            self.run_review(original, ask)
            self.assertEqual(self.saved(call_id)["supersessions"], 1)
            self.assertEqual(len(self.posts), 1)
            self.assertEqual(observed[-1]["pull"]["body"], fresh["pull"]["body"])
            self.assertEqual(review_budget.usage()["used_seconds"], 1300)

    def test_fifty_four_basis_changes_each_renew_the_bounded_deadlines(self):
        from agent_interface.review_deadline import DeadlineRenewal

        original = packet()
        with self.call(original, units_per_call=6) as call_id:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            renewal = DeadlineRenewal(api.DB, call_id)
            for index in range(54):
                changed = json.loads(session.live_packet)
                changed["pull"]["body"] = f"Changed evidence {index}"
                self.clock.now += 1
                session.restart(json.dumps(changed), MODEL.identity, "policy", "")
                self.assertTrue(renewal.consume())
                self.assertFalse(renewal.consume())
                self.assertEqual(review_budget.timeout(review_budget.REVIEW_TIMEOUT_SECONDS), review_budget.REVIEW_TIMEOUT_SECONDS)
            self.assertEqual(self.saved(call_id)["supersessions"], 54)
            self.assertEqual(review_budget.usage()["used_seconds"], 54)
            self.assertEqual(review_budget.usage()["total_seconds"], 54 + review_budget.REVIEW_TIMEOUT_SECONDS)

    def test_provider_file_evidence_captures_exact_bytes_and_rejects_foreign_paths(self):
        root = Path(self.directory.name)
        prompt, schema = root / "prompt.txt", root / "verdict.schema.json"
        prompt.write_text("exact prompt with ünicode\n")
        schema.write_text('{ "type": "object" }\n')
        files = continuation.native_file_inputs(["fixture", "--prompt-file", str(prompt), "--output-schema", str(schema)], root)
        self.assertEqual([item["content"] for item in files], [prompt.read_text(), schema.read_text()])
        self.assertEqual([item["sha256"] for item in files], [sha256(prompt.read_bytes()).hexdigest(), sha256(schema.read_bytes()).hexdigest()])
        with self.assertRaisesRegex(ValueError, "escaped"):
            continuation.native_file_inputs(["fixture", "--prompt-file", "/etc/passwd"], root)
        prompt.unlink()
        prompt.symlink_to("/etc/passwd")
        with self.assertRaises(OSError):
            continuation.native_file_inputs(["fixture", "--prompt-file", str(prompt)], root)

    def test_provider_adapters_expose_their_actual_prompt_and_schema_files(self):
        root = Path(self.directory.name)
        schema = {"type": "object"}
        (root / "verdict.schema.json").write_text(json.dumps(schema))
        cases = (("grok-4.6-xhigh", structured_review.ask_grok, {"stopReason": "end_turn", "num_turns": 1, "structuredOutput": {}}),
                 ("gemini-3.8-flash-high", structured_review.ask_antigravity, {"event": "result", "result": {"status": "SUCCESS", "structured_output": {}}}),
                 ("muse-spark-1.3-contributor-max", structured_review.ask_muse, {"payload_type": "run.terminal", "payload": {"terminal": "completed", "text": "{}"}}))
        for model, adapter, result in cases:
            with self.subTest(model=model):
                captured = []
                def run(command, **_kwargs):
                    captured.extend(continuation.native_file_inputs(command, root))
                    return SimpleNamespace(returncode=0, stdout=json.dumps(result), stderr="")
                with patch.object(structured_review, "muse_environment", return_value={}):
                    adapter(root, CATALOG.resolve(model), "policy", "exact input", schema, SimpleNamespace(run=run), 10)
                self.assertIn("verdict.schema.json" if "gemini" in model or "muse" in model else "prompt.txt",
                              [item["name"] for item in captured])
                for item in captured:
                    self.assertEqual(item["content"], (root / item["name"]).read_text())

    def test_unowned_provider_file_holds_review_without_launching_or_publishing(self):
        node = packet()
        launches = []
        watcher = SimpleNamespace(check_closed=lambda: None, run=lambda *_args, **_kwargs: launches.append(True))
        def ask(root, _model, _system, _prompt, _schema, watch, timeout):
            return watch.run(["fixture", "--prompt-file", "/etc/passwd"], input="", cwd=str(root),
                             timeout=timeout, env={}, provider="grok")
        with self.call(node, units_per_call=6) as call, \
                patch.object(structured_review, "ReviewWatch", return_value=nullcontext(watcher)):
            with self.assertRaisesRegex(continuation.Continuation, "provider input evidence could not be captured"):
                self.run_review(node, ask)
            self.assertEqual(self.saved(call)["phase"], "held")
            self.assertIsNone(self.saved(call)["owner"])
        self.assertEqual((launches, self.posts), ([], []))

    def test_volatile_pull_metadata_does_not_fund_a_new_basis(self):
        original = packet()
        volatile = json.loads(json.dumps(original))
        volatile["pull"]["updated_at"] = "2026-11-28T19:00:00Z"
        with self.call(original, units_per_call=6):
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.funded(lambda grant: setattr(self.clock, "now", self.clock.now + grant),
                           continuation.OBLIGATION_TIME_MS / 1000 - continuation.FINALIZATION_RESERVE_SECONDS)
            session.restart(json.dumps(volatile), MODEL.identity, "policy", "")
            with self.assertRaisesRegex(continuation.Continuation, "cumulative review time allowance exhausted"):
                session.funded(lambda _grant: None, 1)
        self.assertEqual(self.posts, [])

    def test_policy_only_restart_records_an_explicit_change_summary(self):
        node = packet()
        with self.call(node, units_per_call=6) as root:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            session.require_basis(json.dumps(node))
            session.restart(json.dumps(node), MODEL.identity, "changed policy", "")
        with sqlite3.connect(api.DB) as conn:
            evidence = review_evidence.inventory(conn, root, 0)
        self.assertEqual(evidence["changed_fields"], ["analysis identity changed; packet fields unchanged"])

    def test_expired_idle_checkpoint_restarts_without_resetting_spend(self):
        node = packet()
        with self.call(node, units_per_call=6) as root:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            session.require_basis(json.dumps(node))
            session.initialize(self.repository)
            session.funded(lambda _grant: setattr(self.clock, "now", self.clock.now + 10), 20)
            with self.assertRaises(continuation.Continuation):
                session.pause("checkpoint ready")
        before = self.saved(root)
        self.assertIsNotNone(before["checkpoint"])
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete' where id=?", (root,))
            self.assertEqual(review_evidence.retire_idle(conn, now=100, clock=("boot", 10)), 1)
            review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                                   clock=("boot", 10 + review_evidence.RETENTION_SECONDS))
        with self.call(node, self.resume(root), units_per_call=6):
            resumed = continuation.Session(json.dumps(node), MODEL.identity)
            self.assertIsNone(resumed.manifest)
            self.assertEqual(resumed.state["unit"], 0)
            self.assertGreaterEqual(resumed.saved["spent_ms"], before["spent_ms"])
            self.assertEqual(resumed.saved["attempts"], before["attempts"])
            self.assertEqual(resumed.saved["basis_retained_bytes"], before["basis_retained_bytes"])
            resumed.require_basis(json.dumps(node))
        with sqlite3.connect(api.DB) as conn:
            evidence = review_evidence.inventory(conn, root, 0)
            self.assertTrue(evidence["baseline_missing"])
            self.assertEqual(evidence["coverage"], "incomplete")
            self.assertEqual(review_evidence.basis_packet(conn, root, 0), node)
        self.assertEqual(self.posts, [])

    def test_unchanged_idle_checkpoint_remains_usable_before_expiry(self):
        self.stack.enter_context(patch.object(review_evidence, "admit_storage"))
        node = packet()
        since = "2026-11-29T04:30:00Z"
        node["pull"]["_caller_issue_since"] = since
        with self.call(node, units_per_call=6) as root:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            session.require_basis(json.dumps(node))
            session.initialize(self.repository)
            with self.assertRaises(continuation.Continuation):
                session.pause("checkpoint ready")
        before = self.saved(root)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete' where id=?", (root,))
            self.assertEqual(review_evidence.retire_idle(conn, now=100, clock=("boot", 10)), 1)
        fresh = {**node, "pull": {**node["pull"], "_caller_issue_since": "2026-11-29T06:00:00Z"}}
        with self.call(fresh, self.resume(root), units_per_call=6):
            resumed = continuation.Session(json.dumps(fresh), MODEL.identity)
            self.assertEqual(resumed.saved["checkpoint"], before["checkpoint"])
            self.assertIsNotNone(resumed.manifest)
            self.assertEqual(json.loads(resumed.live_packet)["pull"]["_caller_issue_since"], since)
        with sqlite3.connect(api.DB) as conn:
            self.assertIsNone(review_evidence.inventory(conn, root, 0)["retired_at"])

    def test_changed_inputs_resume_after_idle_evidence_expiry(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "new review input"
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.require_basis(json.dumps(original))
            session.initialize(self.repository)
            with self.assertRaises(continuation.Continuation):
                session.pause("checkpoint ready")
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete' where id=?", (root,))
            self.assertEqual(review_evidence.retire_idle(conn, now=100, clock=("boot", 10)), 1)
            review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                                   clock=("boot", 10 + review_evidence.RETENTION_SECONDS))
        with self.call(changed, self.resume(root), units_per_call=6), \
                patch.object(atoms, "packet", return_value=json.dumps(changed)):
            self.run_review(changed, lambda *args: verdict(args[3]))
        with sqlite3.connect(api.DB) as conn:
            evidence = review_evidence.inventory(conn, root, 0)
        self.assertEqual(evidence["changed_fields"], ["prior inputs unavailable"])
        self.assertEqual(evidence["coverage"], "incomplete")
        self.assertEqual(len(self.posts), 1)

    def test_reverting_a_material_change_restarts_and_keeps_both_prior_records(self):
        original = packet()
        edited = json.loads(json.dumps(original))
        edited["pull"]["body"] = "Temporary change"
        with self.call(original, units_per_call=6) as root:
            from agent_interface.review_deadline import DeadlineRenewal
            renewal = DeadlineRenewal(api.DB, root)
            self.assertFalse(renewal.consume())
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.record_provider_event({"type": "request", "prompt": "original"})
            session.restart(json.dumps(edited), MODEL.identity, "policy", "")
            self.assertTrue(renewal.consume())
            self.assertFalse(renewal.consume())
            session.record_provider_event({"type": "request", "prompt": "temporary"})
            session.restart(json.dumps(original), MODEL.identity, "policy", "")
            self.assertTrue(renewal.consume())
            self.assertFalse(renewal.consume())
            self.assertEqual(self.saved(root)["supersessions"], 2)
        with sqlite3.connect(api.DB) as conn:
            first = review_evidence.read(conn, root, 0)
            second = review_evidence.read(conn, root, 1)
            self.assertEqual(first["basis"], second["next_basis"])
            self.assertEqual([item["input"]["prompt"] for item in first["inputs"] if item["input"]["type"] == "request"], ["original"])
            self.assertEqual([item["input"]["prompt"] for item in second["inputs"] if item["input"]["type"] == "request"], ["temporary"])

    def test_changes_during_a_provider_step_restart_before_it_finishes(self):
        from agent_interface import review_watch
        original = packet()
        live = json.loads(json.dumps(original))
        remaining = ["first", "second", "third"]
        launches = []
        def fetch(*_args, **_kwargs):
            if remaining:
                live["pull"]["body"] = remaining.pop(0)
            return json.dumps(live)
        def ask(root, _model, _system, prompt, _schema, watch, timeout):
            launches.append(supplied(prompt)["pull"].get("body"))
            output = verdict(prompt)
            script = f"import time; time.sleep(.2); print({output!r})"
            return watch.run([sys.executable, "-c", script], input="", cwd=str(root), timeout=timeout,
                             env=os.environ.copy(), provider="codex").stdout
        def head(watch, _timeout):
            watch.context_moved = bool(remaining)
            return None
        with self.call(original, units_per_call=6) as root, \
                patch.object(structured_review, "ReviewWatch", review_watch.ReviewWatch), \
                patch.object(review_watch.ReviewWatch, "changed_head", autospec=True, side_effect=head), \
                patch.multiple(review_watch, POLL_SECONDS=.03, PROGRESS_SECONDS=.01, STOP_GRACE_SECONDS=.01), \
                patch.object(atoms, "packet", side_effect=fetch):
            self.run_review(original, ask)
        self.assertEqual(launches, [original["pull"].get("body"), "first", "second", "third", "third"])
        self.assertEqual(self.saved(root)["supersessions"], 3)
        self.assertEqual(len(self.posts), 1)

    def test_fifty_four_signaled_mixed_changes_interrupt_live_provider_steps(self):
        from agent_interface import review_watch
        original = packet()
        live = json.loads(json.dumps(original))
        remaining = list(range(54))
        launches = []
        def fetch(*_args, **_kwargs):
            if remaining:
                value = remaining.pop(0)
                if value % 4 == 0:
                    live["pull"]["body"] = f"body {value}"
                elif value % 4 == 1:
                    live["pull"]["title"] = f"title {value}"
                elif value % 4 == 2:
                    live["linked_issues"] = [{"number": value + 1, "title": f"issue {value}", "body": f"context {value}"}]
                else:
                    live["author_pr_comments"] = [{"id": value + 1, "body": f"comment {value}"}]
            return json.dumps(live)
        def ask(root, _model, _system, prompt, _schema, watch, timeout):
            launches.append(True)
            output = verdict(prompt)
            script = f"import time; time.sleep(.06); print({output!r})"
            return watch.run([sys.executable, "-c", script], input="", cwd=str(root), timeout=timeout,
                             env=os.environ.copy(), provider="codex").stdout
        def head(watch, _timeout):
            watch.context_moved = bool(remaining)
            return None
        with self.call(original, units_per_call=6) as root, \
                patch.object(structured_review, "ReviewWatch", review_watch.ReviewWatch), \
                patch.object(review_watch.ReviewWatch, "changed_head", autospec=True, side_effect=head), \
                patch.multiple(review_watch, POLL_SECONDS=.01, PROGRESS_SECONDS=.005, STOP_GRACE_SECONDS=.002), \
                patch.object(atoms, "packet", side_effect=fetch):
            self.run_review(original, ask)
        self.assertEqual(self.saved(root)["supersessions"], 54)
        self.assertEqual(len(launches), 56)
        self.assertEqual(len(self.posts), 1)

    def test_mirror_signal_confirms_a_comment_change_without_polling_github_when_unchanged(self):
        from agent_interface import review_watch
        from test_review_input_hint import mirror
        path = Path(self.directory.name) / "mirror.sqlite"
        mirror(path)
        original = packet()
        original["pull"].update(title="title", body="body", user={"login": "author"}, state="open")
        original["author_pr_comments"] = [{"id": 1, "user": "author", "body": "comment", "created_at": "t1"}]
        live = json.loads(json.dumps(original))
        launches, lookups = [], []
        def fetch(*_args, **_kwargs):
            lookups.append(True)
            return json.dumps(live)
        def ask(root, _model, _system, prompt, _schema, watch, timeout):
            launches.append(True)
            if len(launches) == 1:
                live["author_pr_comments"] = [{"id": 1, "user": "author", "body": "new evidence", "created_at": "t1"}]
                with sqlite3.connect(path) as conn:
                    conn.execute("update comments set body='new evidence' where comment_id=1")
            output = verdict(prompt)
            script = f"import time; time.sleep(.2); print({output!r})"
            return watch.run([sys.executable, "-c", script], input="", cwd=str(root), timeout=timeout,
                             env=os.environ.copy(), provider="codex").stdout
        with patch.dict(os.environ, {"AGENT_INTERFACE_REVIEW_HINT_DB": str(path)}), \
                self.call(original, units_per_call=6) as root, \
                patch.object(structured_review, "ReviewWatch", review_watch.ReviewWatch), \
                patch.object(review_watch.ReviewWatch, "changed_head", return_value=None), \
                patch.multiple(review_watch, POLL_SECONDS=.03, PROGRESS_SECONDS=.01, STOP_GRACE_SECONDS=.01), \
                patch.object(atoms, "packet", side_effect=fetch):
            continuation.prime_input_hint(self.directory.name, "https://github.com/o/r/pull/12")
            self.run_review(original, ask)
        self.assertEqual(self.saved(root)["supersessions"], 1)
        self.assertEqual(len(launches), 3)
        self.assertEqual(len(lookups), 2)  # One signal confirmation and the existing final guard.
        self.assertEqual(len(self.posts), 1)

    def test_mirror_hint_survives_a_temporarily_stale_github_search(self):
        from agent_interface import review_watch
        from test_review_input_hint import mirror
        path = Path(self.directory.name) / "mirror.sqlite"
        mirror(path)
        original = packet()
        live = json.loads(json.dumps(original))
        launches, lookups = [], []
        def fetch(*_args, **_kwargs):
            lookups.append(True)
            # The first authoritative packet still has the old search result.
            return json.dumps(original if len(lookups) == 1 else live)
        def ask(root, _model, _system, prompt, _schema, watch, timeout):
            launches.append(True)
            if len(launches) == 1:
                live["linked_issues"] = [{"number": 20, "title": "updated", "body": "new context"}]
                with sqlite3.connect(path) as conn:
                    conn.execute("update items set raw_json=? where item_id=2", (json.dumps({"body": "new context"}),))
            output = verdict(prompt)
            script = f"import time; time.sleep(.3); print({output!r})"
            return watch.run([sys.executable, "-c", script], input="", cwd=str(root), timeout=timeout,
                             env=os.environ.copy(), provider="codex").stdout
        with patch.dict(os.environ, {"AGENT_INTERFACE_REVIEW_HINT_DB": str(path)}), \
                self.call(original, units_per_call=6) as root, \
                patch.object(structured_review, "ReviewWatch", review_watch.ReviewWatch), \
                patch.object(review_watch.ReviewWatch, "changed_head", return_value=None), \
                patch.multiple(review_watch, POLL_SECONDS=.03, PROGRESS_SECONDS=.01, STOP_GRACE_SECONDS=.01), \
                patch.object(atoms, "packet", side_effect=fetch):
            continuation.prime_input_hint(self.directory.name, "https://github.com/o/r/pull/12")
            self.run_review(original, ask)
        self.assertEqual(self.saved(root)["supersessions"], 1)
        self.assertGreaterEqual(len(lookups), 3)
        self.assertEqual(len(self.posts), 1)

    def test_mirror_signal_interrupts_without_waiting_for_head_poll(self):
        from agent_interface import review_watch
        from test_review_input_hint import mirror
        from time import monotonic as clock
        path = Path(self.directory.name) / "mirror.sqlite"
        mirror(path)
        original = packet()
        live = json.loads(json.dumps(original))
        launches = []
        def ask(root, _model, _system, prompt, _schema, watch, timeout):
            launches.append(True)
            if len(launches) == 1:
                live["author_pr_comments"] = [{"id": 1, "body": "new evidence"}]
                with sqlite3.connect(path) as conn:
                    conn.execute("update comments set body='new evidence' where comment_id=1")
            output = verdict(prompt)
            script = f"import time; time.sleep({3 if len(launches) == 1 else .05}); print({output!r})"
            return watch.run([sys.executable, "-c", script], input="", cwd=str(root), timeout=timeout,
                             env=os.environ.copy(), provider="codex").stdout
        started = clock()
        with patch.dict(os.environ, {"AGENT_INTERFACE_REVIEW_HINT_DB": str(path)}), \
                self.call(original, units_per_call=6) as root, \
                patch.object(structured_review, "ReviewWatch", review_watch.ReviewWatch), \
                patch.object(review_watch.ReviewWatch, "changed_head", side_effect=AssertionError("head poll ran too early")), \
                patch.multiple(review_watch, POLL_SECONDS=30, SIGNAL_POLL_SECONDS=1, PROGRESS_SECONDS=.02, STOP_GRACE_SECONDS=.01), \
                patch.object(atoms, "packet", side_effect=lambda *_args, **_kwargs: json.dumps(live)):
            continuation.prime_input_hint(self.directory.name, "https://github.com/o/r/pull/12")
            self.run_review(original, ask)
        self.assertLess(clock() - started, 2.5)
        self.assertEqual(self.saved(root)["supersessions"], 1)
        self.assertEqual(len(self.posts), 1)

    def test_mirror_signals_fifty_four_changes_but_requires_a_quota_budget(self):
        from agent_interface import review_watch
        from test_review_input_hint import mirror
        path = Path(self.directory.name) / "mirror.sqlite"
        mirror(path)
        original = packet()
        original["pull"].update(title="title", body="body", user={"login": "author"}, state="open")
        original["author_pr_comments"] = [{"id": 1, "user": "author", "body": "comment", "created_at": "t1"}]
        live = json.loads(json.dumps(original))
        launches, lookups = [], []
        def fetch(*_args, **_kwargs):
            lookups.append(True)
            return json.dumps(live)
        def ask(root, _model, _system, prompt, _schema, watch, timeout):
            value = len(launches)
            launches.append(True)
            if value < 54:
                with sqlite3.connect(path) as conn:
                    if value % 4 == 0:
                        live["pull"]["title"] = f"title {value}"
                        conn.execute("update items set title=? where item_id=1", (f"title {value}",))
                    elif value % 4 == 1:
                        live["pull"]["body"] = f"body {value}"
                        conn.execute("update items set body=? where item_id=1", (f"body {value}",))
                    elif value % 4 == 2:
                        live["linked_issues"] = [{"number": 20, "title": f"issue {value}", "body": f"context {value}"}]
                        conn.execute("update items set raw_json=? where item_id=2", (json.dumps({"body": f"context {value}"}),))
                    else:
                        live["author_pr_comments"] = [{"id": 1, "user": "author", "body": f"comment {value}", "created_at": "t1"}]
                        conn.execute("update comments set body=? where comment_id=1", (f"comment {value}",))
            output = verdict(prompt)
            script = f"import time; time.sleep(.06); print({output!r})"
            return watch.run([sys.executable, "-c", script], input="", cwd=str(root), timeout=timeout,
                             env=os.environ.copy(), provider="codex").stdout
        with patch.dict(os.environ, {"AGENT_INTERFACE_REVIEW_HINT_DB": str(path)}), \
                self.call(original, units_per_call=6) as root, \
                patch.object(structured_review, "ReviewWatch", review_watch.ReviewWatch), \
                patch.object(review_watch.ReviewWatch, "changed_head", return_value=None), \
                patch.multiple(review_watch, POLL_SECONDS=.01, PROGRESS_SECONDS=.005, STOP_GRACE_SECONDS=.002), \
                patch.object(atoms, "packet", side_effect=fetch):
            continuation.prime_input_hint(self.directory.name, "https://github.com/o/r/pull/12")
            self.run_review(original, ask)
        self.assertEqual(self.saved(root)["supersessions"], 54)
        self.assertEqual(len(lookups), 55)
        self.assertEqual(len(self.posts), 1)

    def test_changed_linked_issue_inputs_receive_a_fresh_basis_allowance(self):
        original = packet()
        original["linked_issues"] = [{"number": 7, "title": "Same issue", "body": "Same content",
                                      "updated_at": "2026-11-28T18:00:00Z", "comments": 1}]
        volatile = json.loads(json.dumps(original))
        volatile["linked_issues"][0].update(updated_at="2026-11-28T19:00:00Z", comments=2)
        with self.call(original, units_per_call=6):
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.funded(lambda grant: setattr(self.clock, "now", self.clock.now + grant),
                           continuation.OBLIGATION_TIME_MS / 1000 - continuation.FINALIZATION_RESERVE_SECONDS)
            session.restart(json.dumps(volatile), MODEL.identity, "policy", "")
            session.funded(lambda _grant: None, 1)
        self.assertEqual(self.posts, [])

    def test_changed_linked_issue_inputs_restart_the_review(self):
        original = packet()
        original["linked_issues"] = [{"number": 7, "title": "Same issue", "body": "Same content",
                                      "updated_at": "2026-11-28T18:00:00Z", "comments": 1}]
        volatile = json.loads(json.dumps(original))
        volatile["linked_issues"][0].update(updated_at="2026-11-28T19:00:00Z", comments=2)
        seen = []
        def ask(*args):
            seen.append(supplied(args[3]))
            return verdict(args[3])
        with self.call(original, units_per_call=6) as call_id, \
                patch.object(atoms, "packet", side_effect=[json.dumps(volatile), json.dumps(volatile)]):
            self.run_review(original, ask)
            self.assertEqual(self.saved(call_id).get("supersessions", 0), 1)
        self.assertEqual(len(seen), 4)
        self.assertEqual(len(self.posts), 1)

    def test_fifty_four_changed_bases_retain_lifetime_spend_and_each_remains_bounded(self):
        node = packet()
        with patch.object(continuation, "OBLIGATION_TIME_MS", 125_000), self.call(node, units_per_call=6) as call_id:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            for index in range(54):
                session.funded(lambda grant: setattr(self.clock, "now", self.clock.now + grant), 5)
                if index < 53:
                    node = {**node, "pull": {**node["pull"], "body": f"material change {index}"}}
                    session.restart(json.dumps(node), MODEL.identity, "policy", "")
            saved = self.saved(call_id)
            self.assertEqual(saved["spent_ms"], 54 * 5000)
            self.assertEqual(saved["supersessions"], 53)
            with self.assertRaisesRegex(continuation.Continuation, "cumulative review time allowance exhausted"):
                session.funded(lambda _grant: None, 1)
        self.assertEqual(self.posts, [])

    def test_changed_review_basis_can_progress_after_old_artifacts_fill_its_allowance(self):
        original = packet()
        edited = json.loads(json.dumps(original))
        edited["pull"]["body"] = "Changed verification evidence"
        with patch.object(continuation, "MAX_STORAGE_BYTES", 100), self.call(original, units_per_call=6):
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.put("x" * 50)
            session.restart(json.dumps(edited), MODEL.identity, "policy", "")
            session.put("y" * 50)
        self.assertEqual(self.posts, [])

    def test_actual_disk_pressure_holds_without_losing_existing_review_evidence(self):
        node = packet()
        with self.call(node, units_per_call=6):
            session = continuation.Session(json.dumps(node), MODEL.identity)
            reference = session.put("retained before pressure")
            pressure = SimpleNamespace(total=10_000_000_000, used=9_600_000_000, free=400_000_000)
            with patch.object(review_evidence.shutil, "disk_usage", return_value=pressure):
                with self.assertRaisesRegex(continuation.Continuation, "disk capacity is low"):
                    session.put("new evidence")
            self.assertEqual(session.read(reference), "retained before pressure")
        self.assertEqual(self.posts, [])

    def test_basis_capture_pressure_releases_ownership_before_or_after_restart(self):
        for restart in (False, True):
            original = packet()
            original["pull"]["body"] = f"independent review {restart}"
            changed = json.loads(json.dumps(original))
            changed["pull"]["body"] = "Changed input"
            with self.subTest(restart=restart), self.call(original, units_per_call=6) as root:
                session = continuation.Session(json.dumps(original), MODEL.identity) if restart else None
                with patch.object(review_evidence, "admit_storage", side_effect=review_evidence.CapacityError("disk capacity low")):
                    with self.assertRaisesRegex(continuation.Continuation, "disk capacity low"):
                        if session:
                            session.restart(json.dumps(changed), MODEL.identity, "policy", "")
                        else:
                            continuation.Session(json.dumps(original), MODEL.identity)
                saved = self.saved(root)
                self.assertEqual(saved["phase"], "held")
                self.assertIsNone(saved["owner"])
                self.assertIn("disk capacity low", saved["reason"])
                if restart:
                    with sqlite3.connect(api.DB) as conn:
                        self.assertEqual(review_evidence.basis_packet(conn, root, 0), original)

    def test_preexisting_file_backed_review_evidence_remains_readable(self):
        node = packet()
        value = {"legacy": "pinned review input"}
        raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
        reference = {"id": uuid4().hex, "sha256": sha256(raw).hexdigest(), "bytes": len(raw)}
        (api.RESPONSES / f"{reference['id']}.txt").write_bytes(raw)
        with self.call(node, units_per_call=6):
            session = continuation.Session(json.dumps(node), MODEL.identity)
            self.assertEqual(session.read(reference), value)

    def test_legacy_resume_marks_reconstructed_basis_as_missing_original_evidence(self):
        node = packet()
        with self.call(node, units_per_call=6) as root:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            with self.assertRaises(continuation.Continuation):
                session.pause("yield")
        with sqlite3.connect(api.DB) as conn:
            conn.execute("delete from review_evidence_inputs where root=? and kind='basis'", (root,))
        with self.call(node, self.resume(root), units_per_call=6) as current:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            for event in ({"type": "request"}, {"type": "native_request", "provider": "codex"},
                          {"type": "native_result"}, {"type": "response"}):
                session.record_provider_event(event)
            self.assertEqual(self.artifact(current)["review_evidence_gap"]["coverage"], "incomplete")
            with sqlite3.connect(api.DB) as conn:
                inventory = review_evidence.inventory(conn, root, 0)
                self.assertTrue(inventory["baseline_missing"])
                self.assertEqual(inventory["coverage"], "incomplete")

    def test_missing_superseded_evidence_is_visible_in_progress_and_diagnostics(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "New verification evidence"
        with self.call(original, units_per_call=6) as root, progress.Progress(api.DB, root) as observer:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.put("source retained without a provider transcript")
            session.restart(json.dumps(changed), MODEL.identity, "policy", "")
            self.assertIn("replay evidence", observer.state["warning"])
            self.assertEqual(self.artifact(root)["review_evidence_gap"],
                             {"root_call": root, "epoch": 0, "coverage": "unavailable"})
            with sqlite3.connect(api.DB) as conn:
                diagnostic = json.loads(conn.execute("select diagnostic from calls where id=?", (root,)).fetchone()[0])
            self.assertEqual((diagnostic["severity"], diagnostic["outcome"]), ("warning", "incomplete_evidence"))

    def test_corrupt_prior_basis_is_reported_when_a_later_call_restarts(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "Changed input"
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            for value in ({"type": "request"}, {"type": "native_request", "provider": "codex"},
                          {"type": "native_result"}, {"type": "response"}):
                session.record_provider_event(value)
            with self.assertRaises(continuation.Continuation):
                session.pause("yield")
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update review_evidence_inputs set payload=? where root=? and epoch=0 and kind='basis'", (b"bad", root))
        with self.call(changed, self.resume(root), units_per_call=6) as current:
            continuation.Session(json.dumps(changed), MODEL.identity)
            self.assertEqual(self.artifact(current)["review_evidence_gap"]["coverage"], "incomplete")
        with sqlite3.connect(api.DB) as conn:
            evidence = review_evidence.inventory(conn, root, 0)
            self.assertEqual(evidence["coverage"], "incomplete")
            self.assertEqual(evidence["changed_fields"], ["prior inputs unavailable"])

    def test_completed_caller_review_enters_bounded_retention_after_settlement(self):
        node = packet()
        with self.call(node, units_per_call=6) as root, patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.run_review(node, lambda *args: verdict(args[3]))
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set status='completed',action='reviewed_clean',head_sha=? where id=?", (HEAD, root))
            self.assertEqual(review_evidence.retire_completed(conn, now=200, clock=("test-boot", 20)), 1)
            self.assertEqual(review_evidence.read(conn, root, 0)["retired_at"], 200)
            review_evidence.expire(conn, now=200 + review_evidence.RETENTION_SECONDS,
                                   clock=("test-boot", 20 + review_evidence.RETENTION_SECONDS))
            self.assertTrue(all(item["input"] is None for item in review_evidence.read(conn, root, 0)["inputs"]))

    def test_changed_basis_can_resume_a_released_review_held_by_its_old_time_limit(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "New verification evidence"
        with patch.object(continuation, "OBLIGATION_TIME_MS", 125_000):
            with self.call(original, units_per_call=6) as root:
                session = continuation.Session(json.dumps(original), MODEL.identity)
                session.initialize(self.repository)
                session.funded(lambda grant: setattr(self.clock, "now", self.clock.now + grant), 5)
                with self.assertRaises(continuation.Continuation):
                    session.pause("old basis exhausted")
            self.assertEqual(self.saved(root)["phase"], "held")
            with self.call(original, self.resume(root), units_per_call=6):
                with self.assertRaises(continuation.Continuation):
                    self.run_review(original, lambda *_: self.fail("unchanged held basis resumed"))
            with self.call(changed, self.resume(root), units_per_call=6) as current, \
                    patch.object(atoms, "packet", return_value=json.dumps(changed)):
                self.run_review(changed, lambda *args: verdict(args[3]))
            self.assertGreaterEqual(self.saved(root)["spent_ms"], 5_000)
            self.assertEqual(self.artifact(current)["review_evidence_gap"],
                             {"root_call": root, "epoch": 0, "coverage": "unavailable"})
            with sqlite3.connect(api.DB) as conn:
                diagnostic = json.loads(conn.execute("select diagnostic from calls where id=?", (current,)).fetchone()[0])
                superseded = review_evidence.read(conn, root, 0)
                self.assertEqual(superseded["changed_fields"], ["pull.body"])
                self.assertEqual(review_evidence.basis_packet(conn, root, 0), original)
            self.assertEqual((diagnostic["severity"], diagnostic["operation"], diagnostic["outcome"]),
                             ("warning", "caller.review-evidence", "incomplete_evidence"))
        self.assertEqual(len(self.posts), 1)

    def test_expired_budget_hold_stays_fenced_until_inputs_change(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "new review input"
        with patch.object(continuation, "OBLIGATION_TIME_MS", 125_000):
            with self.call(original, units_per_call=6) as root:
                session = continuation.Session(json.dumps(original), MODEL.identity)
                session.require_basis(json.dumps(original))
                session.initialize(self.repository)
                session.funded(lambda grant: setattr(self.clock, "now", self.clock.now + grant), 5)
                with self.assertRaises(continuation.Continuation):
                    session.pause("old basis exhausted")
            with sqlite3.connect(api.DB) as conn:
                conn.execute("update calls set action='not_started',outcome='incomplete',error_code='review_continuation_held' where id=?", (root,))
                self.assertEqual(review_evidence.retire_idle(conn, now=100, clock=("boot", 10)), 1)
                review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                                       clock=("boot", 10 + review_evidence.RETENTION_SECONDS))
            with self.call(original, self.resume(root), units_per_call=6):
                with self.assertRaises(continuation.Continuation):
                    self.run_review(original, lambda *_: self.fail("unchanged held basis resumed"))
            with self.call(changed, self.resume(root), units_per_call=6), \
                    patch.object(atoms, "packet", return_value=json.dumps(changed)):
                self.run_review(changed, lambda *args: verdict(args[3]))
        self.assertEqual(len(self.posts), 1)

    def test_changed_basis_does_not_override_a_stopped_review(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "New verification evidence"
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.initialize(self.repository)
            with self.assertRaises(continuation.Continuation):
                session.pause("operator stopped this review", terminal=True)
        with self.call(changed, self.resume(root), units_per_call=6):
            with self.assertRaises(continuation.Continuation):
                self.run_review(changed, lambda *_: self.fail("stopped review launched analysis"))
        self.assertEqual(self.posts, [])

    def test_changed_basis_can_resume_after_old_attempt_limit_is_proven(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "New verification evidence"
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.initialize(self.repository)
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["attempts"] = continuation.OBLIGATION_ATTEMPTS
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            with self.assertRaises(continuation.Continuation):
                session.pause("cumulative review execution attempts exhausted", terminal=True)
        with self.call(changed, self.resume(root), units_per_call=6), \
                patch.object(atoms, "packet", return_value=json.dumps(changed)):
            self.run_review(changed, lambda *args: verdict(args[3]))
        self.assertGreater(self.saved(root)["attempts"], continuation.OBLIGATION_ATTEMPTS)
        self.assertEqual(len(self.posts), 1)

    def test_budget_hold_probe_compares_current_packet_and_fences_races(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["linked_issues"] = [{"number": 7, "title": "New context"}]
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["attempts"] = continuation.OBLIGATION_ATTEMPTS
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            with self.assertRaises(continuation.Continuation):
                session.pause("cumulative review execution attempts exhausted", terminal=True)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete',error_code='review_continuation_held' where id=?", (root,))
        generation = self.saved(root)["generation"]
        unchanged = continuation.probe_held(api.DB, root, generation, lambda _: original)
        moved = continuation.probe_held(api.DB, root, generation, lambda _: changed)
        self.assertFalse(unchanged["changed"])
        self.assertTrue(moved["changed"])
        self.assertNotIn("packet", moved)
        self.assertTrue(continuation.probe_held(api.DB, root, generation, lambda _: original,
                                               note_sha=sha256(b"new instructions").hexdigest())["changed"])
        self.assertTrue(continuation.probe_held(api.DB, root, generation, lambda _: original,
                                               scope_sha=sha256(b"new review scope").hexdigest())["changed"])
        output = io.StringIO()
        with patch.object(atoms, "packet", return_value=json.dumps(changed)) as fetch, \
                patch.object(sys, "argv", ["agent-interface", "--probe-held-review", "--root", root,
                                           "--generation", str(generation), "--priority", "p1"]), redirect_stdout(output):
            api._main()
        self.assertTrue(json.loads(output.getvalue())["changed"])
        self.assertEqual(fetch.call_args.args[1:4], ("https://github.com/o/r/pull/12", "reviewer", HEAD))
        self.assertEqual(fetch.call_args.args[4], "p1")
        self.assertTrue(fetch.call_args.kwargs["fresh"])
        output = io.StringIO()
        empty_hash = sha256(b"").hexdigest()
        with patch.object(atoms, "packet", return_value=json.dumps(original)), \
                patch.object(continuation, "current_analysis_identity", return_value=self.artifact(root)["review_context"]["analysis_sha"]), \
                patch.object(sys, "argv", ["agent-interface", "--probe-held-review", "--root", root,
                    "--generation", str(generation), "--priority", "p2", "--note-sha", empty_hash,
                    "--scope-sha", empty_hash, "--review-round", "1", "--review-cap", "3"]), redirect_stdout(output):
            api._main()
        self.assertFalse(json.loads(output.getvalue())["changed"])
        def changed_while_reading(_):
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["generation"] += 1
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            return changed
        with self.assertRaisesRegex(ValueError, "not a released budget hold"):
            continuation.probe_held(api.DB, root, generation, changed_while_reading)

    def test_current_analysis_identity_matches_real_review_entry_points(self):
        node = packet()
        raw = json.dumps(node)
        note, scope = "review note with ünicode", "specific scope"
        repository = SimpleNamespace(prompt=lambda: "\n\nPinned review repository: fixture")
        for module, behavior in ((pr_review, "pr_review"), (pr_approve, "pr_approve")):
            for model in (MODEL.identity, "opus-5-high", "grok-4.6-xhigh", "gemini-3.8-flash-high", "muse-spark-1.3-contributor-max"):
                for round_number, cap in ((1, 3), (3, 3)):
                    with self.subTest(behavior=behavior, model=model, round=round_number):
                        observed = []
                        def capture(_pwd, system, text, _tools, _behavior, _seconds, **kwargs):
                            policy = atoms.analysis_policy(system, text, kwargs["packet"])
                            policy += "\n" + json.dumps([kwargs["capped"], kwargs["review_round"], kwargs["review_cap"]])
                            observed.append(continuation.analysis_basis(node, policy + "\n" + kwargs["review_scope"]))
                            return "done"
                        with continuation.request("sol", None, 6), patch.object(atoms, "packet", return_value=raw), \
                                patch.object(atoms, "last_reviewed_head", return_value=None), \
                                patch.object(review_repository, "prepare_current", return_value=nullcontext((repository, raw))), \
                                patch.object(atoms, "run_agent", side_effect=capture):
                            module.run(self.directory.name, "https://github.com/o/r/pull/12", "reviewer", HEAD,
                                       note=note, p=None, model=model, review_scope=scope,
                                       capped=round_number == cap, review_round=round_number, review_cap=cap)
                        identity = {"behavior": behavior, "model": model, "note": note, "scope": scope}
                        self.assertEqual(continuation.current_analysis_identity(identity, node, priority="p2",
                                         round_number=round_number, cap=cap), observed[0])

    def test_budget_hold_probe_rejects_stop_unsettled_and_possible_publication(self):
        original = packet()
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["attempts"] = continuation.OBLIGATION_ATTEMPTS
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            with self.assertRaises(continuation.Continuation):
                session.pause("cumulative review execution attempts exhausted", terminal=True)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete',error_code='review_continuation_held' where id=?", (root,))
            original_row = conn.execute("select artifact,resource_ownership,resources_settled_at from calls where id=?", (root,)).fetchone()
        for case in ("operator_stop", "unsettled", "published", "wrong_head", "missing_basis"):
            with self.subTest(case=case), sqlite3.connect(api.DB) as conn:
                conn.execute("update calls set artifact=?,resource_ownership=?,resources_settled_at=?,review_id=null,expected_head=? where id=?", (*original_row, HEAD, root))
                if case == "operator_stop":
                    artifact = json.loads(original_row[0])
                    artifact["review_progress"]["reason"] = "operator stopped this review"
                    conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
                elif case == "unsettled":
                    conn.execute("update calls set resources_settled_at=null where id=?", (root,))
                elif case == "published":
                    conn.execute("update calls set review_id='91' where id=?", (root,))
                elif case == "wrong_head":
                    conn.execute("update calls set expected_head=? where id=?", ("d" * 40, root))
                else:
                    conn.execute("delete from review_evidence_inputs where root=? and kind='basis'", (root,))
            with self.subTest(case=case), self.assertRaises(ValueError):
                continuation.probe_held(api.DB, root, self.saved(root)["generation"], lambda _: self.fail("unsafe probe fetched GitHub"))

    def test_a_standalone_stop_of_any_cause_reports_whether_its_inputs_changed(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["linked_issues"] = [{"number": 7, "title": "New context"}]
        for behavior, source, code in (("pr_review", "poise:review-new-prs", "authentication_failed"),
                                       ("pr_approve", "poise:approve-prs", "review_continuation_held")):
            launch = {"slot": source, "source": source, "behavior": behavior, "units_per_call": 6}
            with self.subTest(source=source):
                with self.call(original, **launch) as root:
                    session = continuation.Session(json.dumps(original), MODEL.identity)
                    with self.assertRaises(continuation.Continuation):
                        session.pause("the provider refused this review", terminal=True)
                with sqlite3.connect(api.DB) as conn:
                    conn.execute("update calls set action='not_started',outcome='preflight_failed',error_code=? where id=?", (code, root))
                generation = self.saved(root)["generation"]
                self.assertFalse(continuation.probe_held(api.DB, root, generation, lambda _: original)["changed"])
                self.assertTrue(continuation.probe_held(api.DB, root, generation, lambda _: changed)["changed"])
                # The probe agrees with admission: only changed inputs start again.
                with self.call(original, **launch), \
                        self.assertRaisesRegex(continuation.Continuation, "saved review already exists"):
                    continuation.Session(json.dumps(original), MODEL.identity)
                with self.call(changed, **launch) as fresh:
                    continuation.Session(json.dumps(changed), MODEL.identity)
                self.assertEqual(self.saved(fresh)["phase"], "analyzing")
                # A chain probes only its budget holds.
                with sqlite3.connect(api.DB) as conn:
                    conn.execute("update calls set source='poise:behavior-chain' where id=?", (root,))
                with self.assertRaisesRegex(ValueError, "not a released budget hold"):
                    continuation.probe_held(api.DB, root, generation, lambda _: self.fail("unsafe probe fetched GitHub"))

    def test_a_standalone_stop_that_may_still_write_is_not_probed(self):
        original, source = packet(), "poise:review-new-prs"
        with self.call(original, source=source, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            with self.assertRaises(continuation.Continuation):
                session.pause("the provider refused this review", terminal=True)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='preflight_failed',error_code='review_provider_exit' where id=?", (root,))
            row = conn.execute("select artifact,resource_ownership,resources_settled_at from calls where id=?", (root,)).fetchone()
        for case, column, value in (("running", "resources_settled_at", None), ("published", "review_id", "91"), ("wrong head", "expected_head", "d" * 40)):
            with sqlite3.connect(api.DB) as conn:
                conn.execute("update calls set artifact=?,resource_ownership=?,resources_settled_at=?,review_id=null,expected_head=? where id=?", (*row, HEAD, root))
                conn.execute(f"update calls set {column}=? where id=?", (value, root))
            with self.subTest(case=case), self.assertRaises(ValueError):
                continuation.probe_held(api.DB, root, self.saved(root)["generation"], lambda _: self.fail("unsafe probe fetched GitHub"))

    def test_observed_changed_budget_hold_runs_the_new_basis_once(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["linked_issues"] = [{"number": 7, "title": "Fresh issue evidence"}]
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["attempts"] = continuation.OBLIGATION_ATTEMPTS
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            with self.assertRaises(continuation.Continuation):
                session.pause("cumulative review execution attempts exhausted", terminal=True)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete',error_code='review_continuation_held' where id=?", (root,))
        generation = self.saved(root)["generation"]
        self.assertTrue(continuation.probe_held(api.DB, root, generation, lambda _: changed)["changed"])
        with self.call(changed, units_per_call=6) as current, patch.object(atoms, "packet", return_value=json.dumps(changed)):
            self.run_review(changed, lambda *args: verdict(args[3]))
        self.assertEqual(self.artifact(current)["review_resume"]["root_call"], root)
        self.assertEqual(len(self.posts), 1)

    def test_legacy_hold_without_packet_uses_original_analysis_hash_and_reports_gap(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "Changed legacy input"
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["attempts"] = continuation.OBLIGATION_ATTEMPTS
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            with self.assertRaises(continuation.Continuation):
                session.pause("cumulative review execution attempts exhausted", terminal=True)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete',error_code='review_continuation_held' where id=?", (root,))
            conn.execute("delete from review_evidence_inputs where root=? and kind='basis'", (root,))
        generation = self.saved(root)["generation"]
        analysis = lambda _identity, fresh: continuation.analysis_basis(fresh, "policy\n")
        same = continuation.probe_held(api.DB, root, generation, lambda _: original, current_analysis=analysis)
        moved = continuation.probe_held(api.DB, root, generation, lambda _: changed, current_analysis=analysis)
        self.assertFalse(same["changed"])
        self.assertTrue(moved["changed"])
        self.assertFalse(moved["basis_available"])
        with self.call(changed, units_per_call=6) as current, patch.object(atoms, "packet", return_value=json.dumps(changed)):
            self.run_review(changed, lambda *args: verdict(args[3]))
        self.assertEqual(self.artifact(current)["review_evidence_gap"]["coverage"], "unavailable")
        self.assertEqual(len(self.posts), 1)

    def test_legacy_probe_cli_matches_the_real_review_policy_without_original_packet(self):
        original = packet()
        original["p"] = "p2"
        changed = json.loads(json.dumps(original))
        changed["linked_issues"] = [{"number": 7, "title": "New issue"}]
        raw, note, scope = json.dumps(original), "original instructions", "original scope"
        repository = SimpleNamespace(prompt=lambda: "\n\nPinned review repository: fixture")
        observed = []
        def capture(_pwd, system, text, _tools, _behavior, _seconds, **kwargs):
            observed.append(atoms.analysis_policy(system, text, kwargs["packet"]) + "\n" + json.dumps([False, 1, 3]))
            return "done"
        with continuation.request("sol", None, 6), patch.object(atoms, "packet", return_value=raw), \
                patch.object(review_repository, "prepare_current", return_value=nullcontext((repository, raw))), \
                patch.object(atoms, "run_agent", side_effect=capture):
            pr_review.run(self.directory.name, "https://github.com/o/r/pull/12", "reviewer", HEAD,
                          note=note, p="p2", model=MODEL.identity, review_scope=scope, review_round=1, review_cap=3)
        with self.call(original, units_per_call=6) as root:
            with sqlite3.connect(api.DB) as conn:
                conn.execute("update calls set prompt=? where id=?", (note, root))
            review_receipt.prepare_response(raw, MODEL.identity, scope, policy=observed[0])
            session = continuation.Session(raw, MODEL.identity)
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["attempts"] = continuation.OBLIGATION_ATTEMPTS
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            with self.assertRaises(continuation.Continuation):
                session.pause("cumulative review execution attempts exhausted", terminal=True)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete',error_code='review_continuation_held' where id=?", (root,))
            conn.execute("delete from review_evidence_inputs where root=? and kind='basis'", (root,))
        args = ["agent-interface", "--probe-held-review", "--root", root, "--generation", str(self.saved(root)["generation"]),
                "--priority", "p2", "--note-sha", sha256(note.encode()).hexdigest(), "--scope-sha", sha256(scope.encode()).hexdigest(),
                "--review-round", "1", "--review-cap", "3"]
        for value, expected in ((original, False), (changed, True)):
            output = io.StringIO()
            with patch.object(sys, "argv", args), patch.object(atoms, "packet", return_value=json.dumps(value)), redirect_stdout(output):
                api._main()
            self.assertEqual((json.loads(output.getvalue())["changed"], json.loads(output.getvalue())["basis_available"]), (expected, False))
        for flag, value in (("--priority", "p1"), ("--note-sha", sha256(b"new note").hexdigest()),
                            ("--scope-sha", sha256(b"new scope").hexdigest()), ("--review-cap", "4")):
            revised = list(args)
            revised[revised.index(flag) + 1] = value
            output = io.StringIO()
            with self.subTest(flag=flag), patch.object(sys, "argv", revised), \
                    patch.object(atoms, "packet", return_value=raw), redirect_stdout(output):
                api._main()
            self.assertTrue(json.loads(output.getvalue())["changed"])

    def test_input_reverting_after_probe_keeps_the_budget_hold_observable(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "Changed and then reverted"
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["attempts"] = continuation.OBLIGATION_ATTEMPTS
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            with self.assertRaises(continuation.Continuation):
                session.pause("cumulative review execution attempts exhausted", terminal=True)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete',error_code='review_continuation_held' where id=?", (root,))
        generation = self.saved(root)["generation"]
        self.assertTrue(continuation.probe_held(api.DB, root, generation, lambda _: changed)["changed"])
        with self.call(original, units_per_call=6) as reverted:
            with self.assertRaisesRegex(continuation.Continuation, "cumulative review execution attempts exhausted"):
                continuation.Session(json.dumps(original), MODEL.identity)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set action='not_started',outcome='incomplete',error_code='review_continuation_held' where id=?", (reverted,))
        self.assertEqual(self.saved(root)["last_call"], reverted)
        generation = self.saved(root)["generation"]
        self.assertFalse(continuation.probe_held(api.DB, root, generation, lambda _: original)["changed"])
        self.assertTrue(continuation.probe_held(api.DB, root, generation, lambda _: changed)["changed"])
        with self.call(changed, units_per_call=6) as current, patch.object(atoms, "packet", return_value=json.dumps(changed)):
            self.run_review(changed, lambda *args: verdict(args[3]))
        self.assertEqual(self.artifact(current)["review_resume"]["root_call"], root)
        self.assertEqual(len(self.posts), 1)

    def test_new_admission_reuses_the_changed_held_review_obligation(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "New verification evidence"
        with patch.object(continuation, "OBLIGATION_TIME_MS", 125_000):
            with self.call(original, source="poise:review-new-prs", units_per_call=6) as root:
                session = continuation.Session(json.dumps(original), MODEL.identity)
                session.initialize(self.repository)
                session.funded(lambda grant: setattr(self.clock, "now", self.clock.now + grant), 5)
                with self.assertRaises(continuation.Continuation):
                    session.pause("old basis exhausted")
            with self.call(changed, source="poise:review-new-prs", units_per_call=6) as current, \
                    patch.object(atoms, "packet", return_value=json.dumps(changed)):
                self.run_review(changed, lambda *args: verdict(args[3]))
            self.assertEqual(self.artifact(current)["review_resume"]["root_call"], root)
            self.assertGreaterEqual(self.saved(root)["spent_ms"], 5_000)
        self.assertEqual(len(self.posts), 1)

    def test_changed_input_cannot_adopt_another_model_held_obligation(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "Changed input"
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            with sqlite3.connect(api.DB) as conn:
                artifact = self.artifact(root)
                artifact["review_progress"]["attempts"] = continuation.OBLIGATION_ATTEMPTS
                conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
            with self.assertRaises(continuation.Continuation):
                session.pause("cumulative review execution attempts exhausted", terminal=True)
        other = "different-model"
        with self.call(changed, self.resume(root), units_per_call=6) as current:
            with sqlite3.connect(api.DB) as conn:
                conn.execute("update calls set model=? where id=?", (other, current))
            review_receipt.prepare_response(json.dumps(changed), other, policy="policy")
            with self.assertRaisesRegex(continuation.Continuation, "material review basis changed"):
                continuation.Session(json.dumps(changed), other)
        with self.call(changed, units_per_call=6) as current:
            with sqlite3.connect(api.DB) as conn:
                conn.execute("update calls set model=? where id=?", (other, current))
            review_receipt.prepare_response(json.dumps(changed), other, policy="policy")
            session = continuation.Session(json.dumps(changed), other)
            self.assertEqual(session.root, current)
        self.assertEqual(self.saved(root)["phase"], "held")

    def test_changed_basis_can_resume_after_old_basis_storage_limit(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "New verification evidence"
        with patch.object(continuation, "MAX_STORAGE_BYTES", 100):
            with self.call(original, units_per_call=6) as root:
                session = continuation.Session(json.dumps(original), MODEL.identity)
                session.put("x" * 50)
                with self.assertRaises(continuation.Continuation) as exhausted:
                    session.put("y" * 50)
                with self.assertRaises(continuation.Continuation):
                    session.pause(str(exhausted.exception), terminal=True)
        with self.call(changed, self.resume(root), units_per_call=6), \
                patch.object(atoms, "packet", return_value=json.dumps(changed)):
            self.run_review(changed, lambda *args: verdict(args[3]))
        self.assertEqual(len(self.posts), 1)

    def test_large_repeated_input_changes_do_not_exhaust_artifacts(self):
        diff = "x" * 855_860
        node = packet()
        node["diff"] = diff
        with self.call(node, units_per_call=6):
            session = continuation.Session(json.dumps(node), MODEL.identity)
            for index in range(54):
                if index:
                    node = {**node, "pull": {**node["pull"], "body": f"material input revision {index}"}}
                    session.restart(json.dumps(node), MODEL.identity, "policy", "")
                try:
                    session.put(json.dumps(node))
                except continuation.Continuation as error:
                    self.fail(f"modeled change {index + 1} of 54 stopped after {len(diff.encode())} diff bytes: {error}")

    def test_restart_retains_each_actual_provider_prompt_before_supersession(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "New verification evidence"
        observed = []

        def ask(_root, model, system, prompt, schema, *_args):
            observed.append((model.identity, system, prompt, schema))
            return verdict(prompt)

        with self.call(original, units_per_call=6) as root, \
                patch.object(atoms, "packet", side_effect=[json.dumps(changed), json.dumps(changed)]):
            self.run_review(original, ask)
        with sqlite3.connect(api.DB) as conn:
            old = review_evidence.read(conn, root, 0)
            current = review_evidence.read(conn, root, 1)
        self.assertEqual(old["changed_fields"], ["pull.body"])
        self.assertIsNotNone(old["superseded_at"])
        self.assertIsNone(current["superseded_at"])
        events = [item["input"] for item in old["inputs"] + current["inputs"]]
        stored = [item for item in events if item["type"] == "request"]
        self.assertEqual([(item["model"], item["system"], item["prompt"], item["schema"]) for item in stored], observed)
        self.assertEqual([item["output"] for item in events if item["type"] == "response"],
                         [verdict(item[2]) for item in observed])
        self.assertEqual(len(self.posts), 1)

    def test_large_native_stream_is_retained_in_exact_bounded_chunks(self):
        node = packet()
        stream = "x" * 4_100_000
        gate = Path(self.directory.name) / "large-stream-gate"
        gate.touch()
        watch = SimpleNamespace(check_closed=lambda: None, gate_path=str(gate), run=lambda *_args, **_kwargs:
                                SimpleNamespace(returncode=0, stdout=stream, stderr=""))

        def ask(root, _model, _system, prompt, _schema, observer, timeout):
            done = observer.run(["fixture"], input="input", cwd=str(root), timeout=timeout,
                                env={"EXAMPLE_SECRET": "must not be retained"}, provider="grok")
            self.assertEqual(done.stdout, stream)
            return verdict(prompt)

        with self.call(node, units_per_call=6) as root, \
                patch.object(structured_review, "ReviewWatch", return_value=nullcontext(watch)), \
                patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.run_review(node, ask)
        with sqlite3.connect(api.DB) as conn:
            events = [item["input"] for item in review_evidence.read(conn, root, 0)["inputs"]]
        chunks = [item for item in events if item["type"] == "native_chunk"]
        self.assertEqual(len(chunks), 4)
        self.assertEqual("".join(item["text"] for item in chunks[:2]), stream)
        self.assertEqual("".join(item["text"] for item in chunks[2:]), stream)
        self.assertTrue(all("env" not in item for item in events))
        self.assertNotIn("must not be retained", json.dumps(events))

    def test_review_restarts_immediately_for_repeated_material_changes(self):
        original = packet()
        edited = json.loads(json.dumps(original))
        edited["pull"]["body"] = "New verification evidence."
        revised = json.loads(json.dumps(edited))
        revised["linked_issues"] = [{"number": 19, "title": "New issue", "body": "Context"}]
        seen = []

        def ask(*args):
            current = supplied(args[3])
            seen.append((current["pull"]["body"], len(current["linked_issues"])))
            return verdict(args[3])

        with self.call(original, units_per_call=6) as call_id, \
                patch.object(atoms, "packet", side_effect=[json.dumps(edited), json.dumps(revised), json.dumps(revised)]):
            self.run_review(original, ask)
            saved = self.saved(call_id)
        self.assertEqual(seen, [("Review context", 0)] * 2 + [("New verification evidence.", 0)] * 2
                         + [("New verification evidence.", 1)] * 2)
        self.assertEqual(saved["supersessions"], 2)
        self.assertEqual(saved["superseded_fields"], ["linked_issues"])
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.artifact(call_id)["review_response"]["context_sha"],
                         self.artifact(call_id)["review_context"]["context_sha"])

    def test_pre_post_context_refusal_restarts_only_when_no_write_occurred(self):
        for refusal in ("pull-request review context changed before approval",
                        "retained review response differs from the current PR context"):
            with self.subTest(refusal=refusal):
                original = packet()
                original["pull"]["title"] = refusal
                changed = json.loads(json.dumps(original))
                changed["pull"]["body"] = "Latest evidence"
                seen, attempts = [], []
                fresh_repo = SimpleNamespace(warnings=[], diff_packet=lambda value, _limit, **_kwargs: value,
                                             inspect=self.inspect)

                def ask(*args):
                    seen.append(supplied(args[3])["pull"]["body"])
                    return verdict(args[3])

                def submit(command, **kwargs):
                    attempts.append(command)
                    if len(attempts) == 1:
                        return SimpleNamespace(returncode=1, stderr="error: " + refusal, stdout="")
                    return self.submit(command, **kwargs)

                self.posts.clear()
                with self.call(original, units_per_call=6) as call_id, \
                        patch.object(atoms, "packet", side_effect=[json.dumps(original), json.dumps(changed), json.dumps(changed)]), \
                        patch.object(review_repository, "prepare", return_value=nullcontext(fresh_repo)), \
                        patch.object(structured_review.subprocess, "run", side_effect=submit):
                    self.run_review(original, ask)
                    self.assertEqual(self.saved(call_id)["supersessions"], 1)
                self.assertEqual(seen, ["Review context"] * 2 + ["Latest evidence"] * 2)
                self.assertEqual(len(attempts), 2)
                self.assertEqual(len(self.posts), 1)

    def test_pre_post_refusal_does_not_retry_uncertain_publication_or_unchanged_inputs(self):
        for published in (False, True):
            with self.subTest(publication_uncertain=published):
                original = packet()
                original["pull"]["title"] = str(published)
                changed = json.loads(json.dumps(original))
                changed["pull"]["body"] = "Latest evidence"
                attempts = []
                fresh_repo = SimpleNamespace(warnings=[], diff_packet=lambda value, _limit, **_kwargs: value,
                                             inspect=self.inspect)

                def submit(command, **kwargs):
                    attempts.append(command)
                    if published:
                        self.submit(command, **kwargs)
                    return SimpleNamespace(returncode=1, stderr="error: pull-request review context changed before approval", stdout="")

                self.posts.clear()
                next_packet = changed if published else original
                with self.call(original, units_per_call=6), \
                        patch.object(atoms, "packet", side_effect=[json.dumps(original), json.dumps(next_packet)]), \
                        patch.object(review_repository, "prepare", return_value=nullcontext(fresh_repo)), \
                        patch.object(structured_review.subprocess, "run", side_effect=submit):
                    with self.assertRaises((continuation.Continuation, review_budget.ReviewLimitError)):
                        self.run_review(original, lambda *args: verdict(args[3]))
                self.assertEqual(len(attempts), 1)
                self.assertEqual(len(self.posts), int(published))

    def test_recorded_failure_shapes_continue_in_the_same_call(self):
        # The observed history contains 40 pre-submission and 13 resume
        # failures. The original packets are not available for every Call;
        # exercise each failure shape with independently varied inputs.
        def changed(node, index):
            value = json.loads(json.dumps(node))
            if index % 4 == 0:
                value["pull"]["body"] = f"New evidence {index}"
            elif index % 4 == 1:
                value["pull"]["title"] += " updated"
            elif index % 4 == 2:
                value["linked_issues"] = [{"number": index + 1, "title": "New issue", "body": "Context"}]
            else:
                value["review_threads"] = [{"root_comment_id": index + 1, "id": "thread",
                                            "repair_answer": {"revision": "v2", "body": "Updated"}}]
            return value

        for index in range(53):
            with self.subTest(incident=index):
                original = packet()
                original["pull"]["title"] = f"Recorded failure shape {index}"
                fresh = changed(original, index)
                behavior = "pr_approve" if index % 2 else "pr_review"
                observed = []

                def ask(*args):
                    observed.append(supplied(args[3]))
                    result = json.loads(verdict(args[3]))
                    if behavior == "pr_approve":
                        result["action"] = "approve"
                    return json.dumps(result)

                self.posts.clear()
                if index < 40:
                    with self.call(original, behavior=behavior, units_per_call=6) as current, \
                            patch.object(atoms, "packet", side_effect=[json.dumps(fresh), json.dumps(fresh)]):
                        self.run_review(original, ask, behavior=behavior)
                else:
                    with self.call(original, behavior=behavior, units_per_call=6) as root:
                        session = continuation.Session(json.dumps(original), MODEL.identity)
                        session.initialize(self.repository)
                        with self.assertRaises(continuation.Continuation):
                            session.pause("completed the scheduled review units; continue the saved checkpoint")
                    with self.call(fresh, self.resume(root), behavior=behavior, units_per_call=6) as current, \
                            patch.object(atoms, "packet", return_value=json.dumps(fresh)):
                        self.run_review(fresh, ask, behavior=behavior)
                self.assertEqual(len(self.posts), 1)
                self.assertEqual(observed[-1]["pull"], fresh["pull"])
                self.assertEqual(observed[-1]["linked_issues"], fresh["linked_issues"])
                self.assertEqual(observed[-1].get("review_threads", []), fresh.get("review_threads", []))
                self.assertEqual(self.artifact(current)["review_response"]["context_sha"],
                                 self.artifact(current)["review_context"]["context_sha"])

    def test_same_checkout_restart_retains_inspection_warnings(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["body"] = "New evidence"
        self.repository.warnings = ["Pinned source inspection was unavailable."]
        assessments = []
        original_submit = self.submit

        def submit(command, **kwargs):
            assessment = json.loads(command[command.index("--assessment-json") + 1])
            assessments.append(assessment)
            return original_submit(command, **kwargs)

        with self.call(original, units_per_call=6), \
                patch.object(atoms, "packet", side_effect=[json.dumps(changed), json.dumps(changed), json.dumps(changed)]), \
                patch.object(structured_review.subprocess, "run", side_effect=submit):
            self.run_review(original, lambda *args: verdict(args[3]))
        self.assertIn("Pinned source inspection was unavailable.", assessments[0]["limitations"])

    def test_changed_base_rebuilds_the_pinned_checkout(self):
        original = packet()
        changed = json.loads(json.dumps(original))
        changed["pull"]["base"]["sha"] = changed["merge_base_sha"] = "c" * 40
        fresh = SimpleNamespace(warnings=[], diff_packet=lambda value, _limit, **_kwargs: value, inspect=self.inspect)
        seen = []

        def ask(*args):
            seen.append(supplied(args[3])["pull"]["base"]["sha"])
            return verdict(args[3])

        with self.call(original, units_per_call=6), \
                patch.object(atoms, "packet", side_effect=[json.dumps(changed), json.dumps(changed)]), \
                patch.object(review_repository, "prepare", return_value=nullcontext(fresh)) as checkout:
            self.run_review(original, ask)
        self.assertEqual(seen, [BASE, BASE, "c" * 40, "c" * 40])
        self.assertEqual(json.loads(checkout.call_args.args[4]), changed)
        self.assertEqual(len(self.posts), 1)

    def test_refreshed_packet_cannot_change_the_admitted_target(self):
        for field, value in (("repository", "another/repo"), ("pull_number", 13), ("head_sha", "c" * 40)):
            with self.subTest(field=field):
                original = packet()
                original["pull"]["title"] = f"Target {field}"
                changed = {**original, field: value}
                with self.call(original, units_per_call=6), \
                        patch.object(atoms, "packet", return_value=json.dumps(changed)):
                    with self.assertRaisesRegex(atoms.AgentPreflightError, "differs from the pinned target"):
                        self.run_review(original, lambda *args: verdict(args[3]))
                self.assertEqual(self.posts, [])

    def test_resumed_moved_input_does_not_retry_possible_publication(self):
        for phase, response in (("submitting_review", None), ("reviewing", {})):
            with self.subTest(phase=phase, response=response):
                original = packet()
                original["pull"]["title"] = f"Prior phase {phase}"
                with self.call(original, units_per_call=6) as root:
                    session = continuation.Session(json.dumps(original), MODEL.identity)
                    session.initialize(self.repository)
                    with self.assertRaises(continuation.Continuation):
                        session.pause("completed the scheduled review units; continue the saved checkpoint")
                with sqlite3.connect(api.DB) as conn:
                    artifact = self.artifact(root)
                    artifact["phase"] = phase
                    if response is not None:
                        artifact["review_response"] = response
                    conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
                changed = json.loads(json.dumps(original))
                changed["pull"]["body"] = "New evidence"
                with self.call(changed, self.resume(root), units_per_call=6):
                    with self.assertRaisesRegex(continuation.Continuation, "material review basis changed"):
                        self.run_review(changed, lambda *_: self.fail("possible publication launched analysis"))
                self.assertEqual(self.posts, [])

    def test_changed_repair_answer_discards_saved_verifications_on_resume(self):
        original = packet()
        original.update(verification_candidates=[17], review_threads=[{"root_comment_id": 17, "id": "thread",
                        "repair_answer": {"revision": "v1", "body": "First answer"}}])
        with self.call(original, units_per_call=6) as root:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            session.initialize(self.repository)
            session.state["verified"] = session.verified([17])
            session.checkpoint()
            with self.assertRaises(continuation.Continuation):
                session.pause("completed the scheduled review units; continue the saved checkpoint")
        changed = json.loads(json.dumps(original))
        changed["review_threads"][0]["repair_answer"].update(revision="v2", body="New answer")
        seen = []

        def ask(*args):
            seen.append(supplied(args[3])["review_threads"][0]["repair_answer"]["revision"])
            return verdict(args[3])

        with self.call(changed, self.resume(root), units_per_call=6) as current, \
                patch.object(atoms, "packet", return_value=json.dumps(changed)):
            self.run_review(changed, ask)
            response = self.artifact(current)["review_response"]
        self.assertEqual(seen, ["v2", "v2"])
        self.assertEqual(response.get("verified_fixes", {}), {})
        self.assertEqual(len(self.posts), 1)

    def test_resumed_changed_head_uses_the_new_admitted_head(self):
        node = packet()
        with self.call(node, units_per_call=6) as root:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            session.initialize(self.repository)
            with self.assertRaises(continuation.Continuation):
                session.pause("completed the scheduled review units; continue the saved checkpoint")
        new = json.loads(json.dumps(node))
        new["head_sha"] = "c" * 40
        call_id = api.track(MODEL.identity, "", "12", "o/r", "reviewer", "pr_review",
                            expected_head=new["head_sha"], source="poise:behavior-chain", managed_review=True)
        review_receipt.bind(api.DB, call_id)
        with review_budget.ReviewBudget(), review_receipt.invocation_environment(api.DB, call_id, True), \
                continuation.request("sol", self.resume(root), 6):
            review_receipt.prepare_response(json.dumps(new), MODEL.identity, policy="policy")
            session = continuation.Session(json.dumps(new), MODEL.identity)
            self.assertIsNone(session.manifest)
            self.assertEqual(session.state["unit"], 0)
            self.assertEqual(session.saved["supersessions"], 1)
        api.resource_ownership.cleanup_remaining(api.DB, call_id)
        self.assertEqual(self.posts, [])

    def test_returning_to_a_superseded_head_creates_a_new_review(self):
        node = packet()
        with self.call(node, units_per_call=6) as old:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            session.initialize(self.repository)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set status='superseded',action=null,outcome='superseded',head_sha=? where id=?", ("c" * 40, old))
        with self.call(node, units_per_call=6) as current, patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.run_review(node, lambda *args: verdict(args[3]))
            self.assertEqual(self.artifact(current)["prior_superseded_review"], old)
        self.assertEqual(self.saved(old)["head_replaced_by"], current)
        self.assertEqual(len(self.posts), 1)

    def test_returning_head_never_replaces_an_unproven_superseded_review(self):
        for cause in ("unsettled", "receipt", "uncertain", "operator_stop", "other_error", "different_slot"):
            with self.subTest(cause=cause):
                node = packet()
                node["pull"]["title"] = cause
                with self.call(node, units_per_call=6) as old:
                    session = continuation.Session(json.dumps(node), MODEL.identity)
                    session.initialize(self.repository)
                with sqlite3.connect(api.DB) as conn:
                    artifact = self.artifact(old)
                    if cause == "uncertain":
                        artifact["github_failure"] = {"submission": "uncertain"}
                    if cause == "different_slot":
                        artifact["review_resume"]["slot"] = "other"
                    conn.execute("update calls set status='superseded',action=null,outcome='superseded',head_sha=?,artifact=?, "
                                 "resources_settled_at=?,review_id=?,error_code=? where id=?",
                                 ("c" * 40, json.dumps(artifact), None if cause == "unsettled" else 1,
                                  "123" if cause == "receipt" else None,
                                  "stopped" if cause == "operator_stop" else "unknown" if cause == "other_error" else None, old))
                with self.call(node, units_per_call=6):
                    with self.assertRaisesRegex(continuation.Continuation, "saved review already exists"):
                        continuation.Session(json.dumps(node), MODEL.identity)
                self.assertNotIn("head_replaced_by", self.saved(old))
        self.assertEqual(self.posts, [])

    def test_fifty_four_alternating_head_changes_allow_the_final_review(self):
        heads = (HEAD, "c" * 40)
        for index in range(54):
            node = packet()
            node["head_sha"] = heads[index % 2]
            call = api.track(MODEL.identity, "", "12", "o/r", "reviewer", "pr_review",
                             expected_head=node["head_sha"], source="poise:behavior-chain", managed_review=True)
            review_receipt.bind(api.DB, call)
            with review_budget.ReviewBudget(), review_receipt.invocation_environment(api.DB, call, True), \
                    continuation.request("sol", None, 6):
                review_receipt.prepare_response(json.dumps(node), MODEL.identity, policy="policy")
                session = continuation.Session(json.dumps(node), MODEL.identity)
                session.require_basis(json.dumps(node))
            api.resource_ownership.cleanup_remaining(api.DB, call)
            with sqlite3.connect(api.DB) as conn:
                conn.execute("update calls set status='superseded',action=null,outcome='superseded',head_sha=?,resources_settled_at=1 where id=?",
                             (heads[(index + 1) % 2], call))
        node = packet()
        with self.call(node, units_per_call=6), patch.object(atoms, "packet", return_value=json.dumps(node)):
            self.run_review(node, lambda *args: verdict(args[3]))
        self.assertEqual(len(self.posts), 1)

    def test_changed_policy_discards_progress_and_changed_slot_is_refused(self):
        node = packet()
        node.update(verification_candidates=[17], review_threads=[{"root_comment_id": 17, "id": "thread",
                    "repair_answer": {"revision": "answer-v1", "body": "Fixed the caller"}}])
        with self.call(node) as root:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            session.require_basis(json.dumps(node))
            session.initialize(self.repository)
            session.state["verified"] = session.verified([17])
            session.checkpoint()
            with self.assertRaises(continuation.Continuation):
                session.pause("inspection checkpoint committed before acknowledgement")
        with self.call(node, self.resume(root), "other-slot", "policy"):
            with self.assertRaisesRegex(continuation.Continuation, "material review basis changed"):
                continuation.Session(json.dumps(node), MODEL.identity)
        with self.call(node, self.resume(root), "sol", "changed policy"):
            session = continuation.Session(json.dumps(node), MODEL.identity)
            self.assertIsNone(session.manifest)
            self.assertEqual(session.state["verified"], {})
        with sqlite3.connect(api.DB) as conn:
            evidence = review_evidence.inventory(conn, root, 0)
        self.assertEqual(evidence["changed_fields"], ["analysis identity changed; packet fields unchanged"])
        self.assertEqual(self.posts, [])

    def test_standalone_review_keeps_lifetime_spend_when_inputs_change_and_revert(self):
        source = "poise:review-new-prs"
        original = packet()
        edited = {**original, "pull": {**original["pull"], "body": "Checks now pass."}}

        def pause(node):
            with self.call(node, source=source, units_per_call=6) as call_id:
                session = continuation.Session(json.dumps(node), MODEL.identity)
                session.funded(lambda _grant: setattr(self.clock, "now", self.clock.now + 10), 20)
                with self.assertRaises(continuation.Continuation):
                    session.pause("completed the scheduled review units; continue the saved checkpoint")
            return call_id

        first = pause(original)
        previous = self.saved(first)
        with self.call(edited, self.resume(first), source=source, units_per_call=6) as stale:
            session = continuation.Session(json.dumps(edited), MODEL.identity)
            self.assertIsNone(session.manifest)
            self.assertNotEqual(session.saved["basis"], previous["basis"])
            self.assertEqual(session.saved["spent_ms"], previous["spent_ms"])
            with self.assertRaises(continuation.Continuation):
                session.pause("completed the scheduled review units; continue the saved checkpoint")
        with self.call(original, self.resume(first), source=source, units_per_call=6) as resumed:
            session = continuation.Session(json.dumps(original), MODEL.identity)
            self.assertEqual(session.root, first)
            self.assertIsNone(session.manifest)
            self.assertEqual(session.saved["supersessions"], 2)
            self.assertEqual(self.saved(first)["last_call"], resumed)
            self.assertEqual(self.saved(first)["spent_ms"], previous["spent_ms"])
            self.assertEqual(self.saved(first)["allowance_ms"] - self.saved(first)["spent_ms"],
                             continuation.OBLIGATION_TIME_MS)
        self.assertEqual(self.posts, [])

    def test_standalone_exact_input_recovery_requires_released_resources(self):
        source = "poise:review-new-prs"
        node = packet()
        with self.call(node, source=source, units_per_call=6) as first:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            with self.assertRaises(continuation.Continuation):
                session.pause("completed the scheduled review units; continue the saved checkpoint")
        previous = self.saved(first)
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set resources_settled_at=null where id=?", (first,))
        with self.call(node, source=source, units_per_call=6):
            with self.assertRaisesRegex(continuation.Continuation, "has not released its resources"):
                continuation.Session(json.dumps(node), MODEL.identity)
        self.assertEqual(self.saved(first), previous)
        self.assertEqual(self.posts, [])

    def test_two_distinct_claimants_cannot_spend_or_overwrite_the_same_generation(self):
        node = packet()
        with self.call(node) as root:
            first = continuation.Session(json.dumps(node), MODEL.identity)
            first.initialize(self.repository)
            first.checkpoint()  # Simulate commit followed by loss of acknowledgement.
        resume = self.resume(root)
        ids = [api.track(MODEL.identity, "", "12", "o/r", "reviewer", "pr_review",
                         expected_head=HEAD, source="poise:behavior-chain") for _ in range(2)]
        for call_id in ids:
            review_receipt.bind(api.DB, call_id)
            with review_receipt.invocation_environment(api.DB, call_id, True), continuation.request("sol", resume):
                review_receipt.prepare_response(json.dumps(node), MODEL.identity, policy="policy")
        barrier = Barrier(2)
        finding = {"path": "src/f000.py", "line": 2, "side": "RIGHT", "body": "[p1] Winner retained this contract defect."}

        def ask(*args):
            before = self.saved(root)
            first.state["provisional"] = [{"kept": "stale worker"}]
            with self.assertRaisesRegex(continuation.Continuation, "stale review claimant"):
                first.checkpoint()  # Old worker result arrives after the winner's claim.
            self.assertEqual(self.saved(root), before)
            return verdict(args[3], [finding])

        def race(call_id):
            review_receipt.bind(api.DB, call_id)
            with continuation.request("sol", resume):
                barrier.wait(timeout=5)
                try:
                    self.run_review(node, None)
                    return "published"
                except continuation.Continuation:
                    return "held"

        with patch.dict(structured_review.ASK, {"codex": ask}), ThreadPoolExecutor(max_workers=2) as workers:
            outcomes = list(workers.map(race, ids))
        self.assertEqual(sorted(outcomes), ["held", "published"])
        self.assertEqual(len(self.posts), 1)
        command = self.posts[0][0]
        self.assertEqual(json.loads(command[command.index("--comments") + 1]), [finding])
        self.assertIn(self.saved(root)["publisher"], ids)

    def test_transient_preflight_reuses_the_completed_approval(self):
        node = packet()
        attempts = []

        def failed_read(command, **_kwargs):
            self.assertIn("--approve-pr", command)
            attempts.append("read")
            review_receipt.record_github_failure("GET", "/repos/o/r/pulls/12", 500, True)
            return SimpleNamespace(returncode=1, stdout="", stderr="error: GitHub 500:")

        def approve(*args):
            result = json.loads(verdict(args[3]))
            result["action"] = "approve"
            return json.dumps(result)

        with patch.object(atoms, "packet", return_value=json.dumps(node)), \
                self.call(node, behavior="pr_approve", source="poise:approve-prs", units_per_call=6) as root:
            with patch.object(structured_review.subprocess, "run", side_effect=failed_read):
                with self.assertRaises(continuation.Continuation) as stopped:
                    self.run_review(node, approve, behavior="pr_approve")
            self.assertEqual(stopped.exception.result["outcome"], "continuation_required")
            self.assertIn("GET pull request", str(stopped.exception))
            self.assertEqual(stopped.exception.diagnostic["operation"], "github-interface.review-submission")
            self.assertEqual(stopped.exception.diagnostic["submission"], "none")
            diagnostic = api._caller_context(stopped.exception.diagnostic, root, None, "o/r", 12,
                                             "reviewer", "pr_approve", HEAD)
            api.finish(root, "failed", error=str(stopped.exception), error_code=stopped.exception.code,
                       action="not_started", outcome="incomplete", diagnostic=diagnostic)
            recorded, = api.logs_selected({"latest": [], "ids": [root]})
            self.assertEqual(recorded["diagnostic"]["call_id"], root)
            self.assertIn("GET pull request", recorded["diagnostic"]["message"])
            self.assertEqual(self.saved(root)["finalization"]["step"], "ready")
            self.assertEqual(self.artifact(root)["github_failure"]["submission"], "none")
        with patch.object(atoms, "packet", return_value=json.dumps(node)), \
                self.call(node, self.resume(root), behavior="pr_approve", source="poise:approve-prs", units_per_call=6):
            output = self.run_review(node, lambda *_: self.fail("completed approval must not be reviewed again"), behavior="pr_approve")
            self.assertIn('"review_id": 91', output)
        self.assertEqual(attempts, ["read"])
        self.assertEqual(len(self.posts), 1)

    def test_github_cli_records_failure_phase_without_response_body(self):
        node = packet()
        for after_write in (False, True):
            with self.subTest(after_write=after_write), self.call(node, behavior="pr_approve") as call:
                if after_write:
                    review_receipt.complete_response(ASSESSMENT, HEAD)
                    review_receipt.begin_submission("Verdict", HEAD)
                operation = "POST" if after_write else "GET"
                path = "/repos/o/r/pulls/12/reviews" if after_write else "/repos/o/r/pulls/12"

                async def fail(_payload):
                    raise GitHubRequestError("GitHub 500: private response body", operation, path, 500, not after_write)

                stderr = io.StringIO()
                with patch.object(github_cli, "approve_pr", fail), \
                        patch.object(sys, "argv", ["github-interface", "--approve-pr", "#12", "--expected-head", HEAD,
                                                   "--repository", "o/r", "--token-user", "reviewer"]), \
                        redirect_stderr(stderr), self.assertRaises(SystemExit):
                    github_cli.main()
                evidence = self.artifact(call)["github_failure"]
                self.assertEqual(evidence["submission"], "uncertain" if after_write else "none")
                self.assertEqual(evidence["operation"], "pull request reviews" if after_write else "pull request")
                self.assertNotIn("private response body", json.dumps(evidence))
                self.assertNotIn("private response body", stderr.getvalue())
                self.assertEqual(review_receipt.pre_submission_failure(), None if after_write else evidence)

    def test_transient_transport_read_yields_a_no_write_continuation(self):
        node = packet()

        def failed_read(command, **_kwargs):
            self.assertIn("--reviewed-clean", command)
            review_receipt.record_github_failure("GET", "/repos/o/r/pulls/12", None, True)
            return SimpleNamespace(returncode=1, stdout="", stderr="error: httpx.ReadTimeout: private details")

        with patch.object(atoms, "packet", return_value=json.dumps(node)), self.call(node, units_per_call=6), \
                patch.object(structured_review.subprocess, "run", side_effect=failed_read):
            with self.assertRaises(continuation.Continuation) as stopped:
                self.run_review(node, lambda *args: verdict(args[3]))
            self.assertEqual(stopped.exception.result["outcome"], "continuation_required")
            self.assertEqual(stopped.exception.diagnostic["submission"], "none")
            self.assertIn("httpx.ReadTimeout: GET pull request", str(stopped.exception))
            self.assertNotIn("private details", str(stopped.exception))

    def test_repeated_preflight_failure_holds_after_one_recovery(self):
        node = packet()

        def failed_read(command, **_kwargs):
            self.assertIn("--reviewed-clean", command)
            review_receipt.record_github_failure("GET", "/repos/o/r/pulls/12", 500, True)
            return SimpleNamespace(returncode=1, stdout="", stderr="error: GitHub 500: unavailable")

        with patch.object(atoms, "packet", return_value=json.dumps(node)), \
                patch.object(structured_review.subprocess, "run", side_effect=failed_read):
            with self.call(node, units_per_call=6) as root:
                with self.assertRaises(continuation.Continuation) as first:
                    self.run_review(node, lambda *args: verdict(args[3]))
                self.assertEqual(first.exception.result["outcome"], "continuation_required")
            with self.call(node, self.resume(root), units_per_call=6):
                with self.assertRaises(continuation.Continuation) as second:
                    self.run_review(node, lambda *_: self.fail("completed verdict must be reused"))
                self.assertEqual(second.exception.result["outcome"], "held")
        self.assertEqual(self.saved(root)["finalization"]["pre_submission_recoveries"], 2)
        self.assertEqual(self.posts, [])

    def test_post_failure_reconciles_exact_delayed_receipt_without_another_write(self):
        node = packet()
        attempts = []

        def failed_post(command, **_kwargs):
            review_receipt.begin_submission("Original verdict", HEAD)
            attempts.append(command)
            review_receipt.record_github_failure("POST", "/repos/o/r/pulls/12/reviews", 500, False)
            return SimpleNamespace(returncode=1, stdout="", stderr="error: GitHub 500: private response body")

        with patch.object(atoms, "packet", return_value=json.dumps(node)), self.call(node, units_per_call=6) as root:
            with patch.object(structured_review.subprocess, "run", side_effect=failed_post):
                with self.assertRaises(continuation.Continuation) as stopped:
                    self.run_review(node, lambda *args: verdict(args[3]))
            self.assertEqual(stopped.exception.result["outcome"], "continuation_required")
            self.assertTrue(stopped.exception.result["publication_started"])
            self.assertEqual(stopped.exception.diagnostic["submission"], "uncertain")
            self.assertNotIn("private response body", str(stopped.exception))
        response = self.artifact(root)["review_response"]
        state = {"repository": "o/r", "pull_number": 12, "head_sha": HEAD, "review_context": response["context_sha"],
                 "my_reviews": [{"id": 91, "state": "COMMENTED", "commit_id": HEAD,
                    "submitted_at": api.utc_stamp(api.time()), "invocation_id": root, "review_response": response}]}

        accepted = state["my_reviews"]
        state["my_reviews"] = []

        def reconcile(command, **_kwargs):
            self.assertIn("--pull-action-state", command)
            return SimpleNamespace(returncode=0, stdout=json.dumps(state), stderr="")

        with patch.object(atoms, "packet", return_value=json.dumps(node)), \
                self.call(node, self.resume(root), units_per_call=6), \
                patch.object(structured_review.subprocess, "run", side_effect=reconcile):
            with self.assertRaisesRegex(continuation.Continuation, "original review publication is uncertain"):
                self.run_review(node, lambda *_: self.fail("missing receipt must not trigger a new review"))
        state["my_reviews"] = accepted
        with patch.object(atoms, "packet", return_value=json.dumps(node)), \
                self.call(node, self.resume(root), units_per_call=6), \
                patch.object(structured_review.subprocess, "run", side_effect=reconcile):
            output = self.run_review(node, lambda *_: self.fail("publication reconciliation must not rerun the model"))
            self.assertIn('"review_id": 91', output)
        self.assertEqual(len(attempts), 1)

    def test_github_cli_records_transport_operation_as_uncertain_after_write(self):
        node = packet()
        with self.call(node, behavior="pr_approve") as call:
            review_receipt.complete_response(ASSESSMENT, HEAD)
            review_receipt.begin_submission("Verdict", HEAD)

            async def fail(_payload):
                error = httpx.ReadTimeout("private transport details")
                error.poise_request = ("POST", "/repos/o/r/pulls/12/reviews", False)
                raise error

            stderr = io.StringIO()
            with patch.object(github_cli, "approve_pr", fail), \
                    patch.object(sys, "argv", ["github-interface", "--approve-pr", "#12", "--expected-head", HEAD,
                                               "--repository", "o/r", "--token-user", "reviewer"]), \
                    redirect_stderr(stderr), self.assertRaises(SystemExit):
                github_cli.main()
            evidence = self.artifact(call)["github_failure"]
            self.assertEqual((evidence["method"], evidence["status"], evidence["submission"]), ("POST", None, "uncertain"))
            self.assertNotIn("private transport details", stderr.getvalue())

    def test_lost_publication_ack_keeps_the_original_publisher_fence(self):
        node = packet()
        attempts = []

        def lost_ack(command, **_kwargs):
            if "--pr-review" in command:
                return self.submit(command, **_kwargs)
            body = review_receipt.begin_submission("Original verdict", HEAD)
            attempts.append(body)
            raise subprocess.TimeoutExpired(command, 10)

        with self.call(node) as root:
            with patch.object(structured_review.subprocess, "run", side_effect=lost_ack):
                with self.assertRaises(review_receipt.SubmissionError):
                    self.run_review(node, lambda *_args: verdict(_args[3]))
        original = self.saved(root)
        self.assertEqual(original["publisher"], root)
        response = self.artifact(root)["review_response"]
        state = {"repository": "o/r", "pull_number": 12, "head_sha": HEAD, "review_context": response["context_sha"],
                 "my_reviews": [{"id": 91, "state": "COMMENTED", "commit_id": HEAD,
                    "submitted_at": api.utc_stamp(api.time()), "invocation_id": root, "review_response": response}]}

        def reconcile(command, **_kwargs):
            self.assertIn("--pull-action-state", command)
            return SimpleNamespace(returncode=0, stdout=json.dumps(state), stderr="")

        original_state = json.loads(json.dumps(state))
        for mismatch in ("sibling", "altered_response", "missing"):
            state = json.loads(json.dumps(original_state))
            if mismatch == "sibling":
                state["my_reviews"][0]["invocation_id"] = "d" * 32
            elif mismatch == "altered_response":
                state["my_reviews"][0]["review_response"]["assessment"]["verdict"] = "Another Call's verdict"
            else:
                state["my_reviews"] = []
            with self.subTest(mismatch=mismatch), self.call(node, self.resume(root)), \
                    patch.object(structured_review.subprocess, "run", side_effect=reconcile):
                with self.assertRaisesRegex(continuation.Continuation, "original review publication"):
                    self.run_review(node, lambda *_: self.fail("unattributed review repeated analysis"))
        state = original_state
        with self.call(node, self.resume(root)), patch.object(structured_review.subprocess, "run", side_effect=reconcile):
            output = self.run_review(node, lambda *_args: self.fail("uncertain publication must not launch a provider"))
            self.assertIn('"review_id": 91', output)
            self.assertEqual(review_receipt.get()["review_response"], response)
        self.assertEqual(self.saved(root)["publisher"], original["publisher"])
        self.assertEqual(len(attempts), 1)

    def test_large_completed_review_resumes_only_its_unfinished_remap_or_submission(self):
        node = packet(176)
        path = "src/f175.py"
        since = (f"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n"
                 "@@ -10,3 +10,2 @@\n context\n-removed\n context2")
        full = (f"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n"
                "@@ -4,3 +10,3 @@\n context\n-removed\n+added\n context2")
        node.update(since_head_sha="c" * 40, p="p2")
        node["diff"] = node["diff"].split(f"diff --git a/{path}", 1)[0] + since
        finding = {"path": path, "line": 11, "side": "LEFT", "body": "[p1] Removed contract still has a consumer."}
        original_validate = structured_review._validate_since_positions

        for boundary in ("remap", "ready"):
            with self.subTest(boundary=boundary):
                calls = []

                def ask(*args):
                    prompt = args[3]
                    calls.append(prompt)
                    return verdict(prompt, [finding] if path in supplied(prompt)["diff"] else [])

                def validate(*args):
                    if boundary == "remap":
                        raise review_budget.ReviewLimitError("pre-write remap deadline", "review_budget_exhausted")
                    return original_validate(*args)

                def before_submission(phase, *_args, **_kwargs):
                    if phase == "submitting":
                        raise review_budget.ReviewLimitError("pre-write submission deadline", "review_budget_exhausted")

                with self.call(node, policy=boundary, slot=boundary) as root, \
                        patch.object(structured_review, "fetch_packet", return_value=json.dumps({**node, "diff": full})), \
                        patch.object(structured_review, "_validate_since_positions", side_effect=validate), \
                        patch.object(structured_review.progress, "stage", side_effect=before_submission):
                    with self.assertRaises(continuation.Continuation) as stopped:
                        self.run_review(node, ask)
                    self.assertEqual(stopped.exception.result["outcome"], "continuation_required")
                    self.assertEqual(self.saved(root)["finalization"]["step"], boundary)
                    response = self.artifact(root)["review_response"]
                self.assertEqual(len(calls), 23)
                posts_before = len(self.posts)
                with self.call(node, self.resume(root), policy=boundary, slot=boundary) as resumed, \
                        patch.object(structured_review, "fetch_packet", return_value=json.dumps({**node, "diff": full})) as fetch:
                    self.run_review(node, lambda *_: self.fail("finalization repeated provider analysis"))
                    retained = self.artifact(resumed)["review_response"]
                    self.assertEqual(retained, response)
                    self.assertTrue(qualifying_response(retained, node["pull"], "o/r", 12, HEAD, "reviewer"))
                    self.assertEqual(fetch.call_count, 1 if boundary == "remap" else 0)
                self.assertEqual(len(self.posts), posts_before + 1)
                command, body = self.posts[-1]
                self.assertEqual(json.loads(command[command.index("--comments") + 1]), [{**finding, "line": 5}])
                self.assertTrue(body.endswith(f"<!-- poise-invocation {root} -->"))
                self.assertEqual(self.saved(root)["publisher"], root)
                link = self.artifact(resumed)["review_resume"]
                with sqlite3.connect(api.DB) as conn:
                    publisher_started = conn.execute("select started_at from calls where id=?", (root,)).fetchone()[0]
                self.assertEqual(link["publication_call"], root)
                self.assertEqual(link["publisher_started_at"], api.utc_stamp(publisher_started))

    def test_capped_followup_receipt_or_lost_ack_survives_a_deadline_before_approval(self):
        base_finding = {"path": "src/f000.py", "line": 2, "side": "RIGHT", "body": "[p1] Optional caller uses the wrong contract."}
        for lost_ack in (False, True):
            finding = {**base_finding, "body": base_finding["body"] + (" Lost acknowledgement." if lost_ack else "")}
            node = packet()
            created, approvals = [], []

            def post(command, **kwargs):
                if "--pr-review" in command:
                    return self.submit(command, **kwargs)
                if "--read-issue" in command:
                    return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(
                        {"action": "read_issue", "repository": "o/r", "issue_number": 18, "issue": created[-1]}))
                if "--create-pr-linked-issue" in command:
                    issue = {"number": 18, "html_url": "https://github.com/o/r/issues/18", "user": {"login": "reviewer"},
                             "title": command[command.index("--title") + 1],
                             "body": command[command.index("--body") + 1].strip() + "\n\nRelated PR: https://github.com/o/r/pull/12"}
                    created.append(issue)
                    if lost_ack:
                        raise subprocess.TimeoutExpired(command, kwargs["timeout"])
                    return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(
                        {"action": "created_pr_linked_issue", "issue": issue}))
                approvals.append(command)
                return self.submit(command, **kwargs)

            def deadline(phase, *_args, **_kwargs):
                if phase == "submitting":
                    raise review_budget.ReviewLimitError("pre-write approval deadline", "review_budget_exhausted")

            policy = f"capped-{lost_ack}"
            cap = {"behavior": "pr_approve", "capped": True, "review_round": 5, "review_cap": 5}
            with self.subTest(lost_ack=lost_ack), self.call(node, policy=policy, slot=policy, behavior="pr_approve") as root, \
                    patch.object(structured_review.subprocess, "run", side_effect=post), \
                    patch.object(structured_review.progress, "stage", side_effect=deadline):
                with self.assertRaises(review_receipt.SubmissionError if lost_ack else continuation.Continuation):
                    self.run_review(node, lambda *args: verdict(args[3], [finding]), **cap)
                self.assertEqual(self.artifact(root)["phase"], "filing_followup")
            self.assertEqual(len(created), 1)
            self.assertEqual(approvals, [])
            if lost_ack:
                with self.call(node, self.resume(root), policy=policy, slot=policy, behavior="pr_approve"), \
                        patch.object(structured_review.subprocess, "run", side_effect=post):
                    with self.assertRaisesRegex(continuation.Continuation, "original follow-up creation is uncertain"):
                        self.run_review(node, lambda *_: self.fail("lost issue acknowledgement repeated analysis"), **cap)
            node["linked_issues"] = created
            with self.call(node, policy=policy, slot=policy, behavior="pr_approve"):
                with self.assertRaisesRegex(continuation.Continuation, "saved review already exists"):
                    self.run_review(node, lambda *_: self.fail("omitting resume replayed a follow-up effect"), **cap)
            with self.call(node, self.resume(root), policy=policy, slot=policy, behavior="pr_approve"), \
                    patch.object(structured_review.subprocess, "run", side_effect=post):
                output = self.run_review(node, lambda *_: self.fail("completed capped review repeated analysis"), **cap)
                self.assertIn('"review_id": 91', output)
            self.assertEqual(len(created), 1)
            self.assertEqual(len(approvals), 1)
            self.assertIn("--approve-pr", approvals[0])
            self.assertIn(f"<!-- poise-invocation {root} -->", created[0]["body"])
            self.assertTrue(self.posts[-1][1].endswith(f"<!-- poise-invocation {root} -->"))

    def test_edited_capped_followup_recovers_checkpoint_receipt_before_claim_confirmation(self):
        from agent_interface import review_cap
        node = packet()
        finding = {"path": "src/f000.py", "line": 2, "side": "RIGHT", "body": "[p1] Optional caller uses the wrong contract."}
        created, approvals = [], []
        def post(command, **kwargs):
            if "--pr-review" in command:
                return self.submit(command, **kwargs)
            if "--read-issue" in command:
                return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(
                    {"action": "read_issue", "repository": "o/r", "issue_number": 18, "issue": created[0]}))
            if "--create-pr-linked-issue" in command:
                issue = {"number": 18, "html_url": "https://github.com/o/r/issues/18", "user": {"login": "reviewer"},
                         "title": command[command.index("--title") + 1],
                         "body": command[command.index("--body") + 1].strip() + "\n\nRelated PR: https://github.com/o/r/pull/12"}
                created.append(issue)
                return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({"action": "created_pr_linked_issue", "issue": issue}))
            approvals.append(command)
            return self.submit(command, **kwargs)

        cap = {"behavior": "pr_approve", "capped": True, "review_round": 5, "review_cap": 5}
        checked = []
        def interrupted(repository, number, actor, title, body, original, *, invocation):
            edited = {**original, "body": original["body"] + "\n\nAdditional reviewed context."}
            created[0] = edited
            current = json.dumps({**node, "linked_issues": [edited]})
            matching = review_cap.find_capped_issue(current, str(number), HEAD, [finding])
            self.assertEqual(matching, edited)
            # A direct read that differs from the reviewed packet cannot be adopted.
            with self.assertRaises(review_receipt.SubmissionError):
                review_cap.ordinary_followup(self.directory.name, repository, number, actor, title, body, current,
                    claim=False, invocation=invocation, known_issue=18, current_issue={**edited, "body": "changed again"})
            # A different issue number cannot be inferred from the checkpoint.
            with self.assertRaises(review_receipt.SubmissionError):
                review_cap.ordinary_followup(self.directory.name, repository, number, actor, title, body, current,
                    claim=False, invocation=invocation, known_issue=19, current_issue=edited)
            with sqlite3.connect(api.DB) as conn:
                original_artifact = conn.execute("select artifact from calls where id=?", (invocation,)).fetchone()[0]
                conn.execute("update calls set artifact=json_set(artifact,'$.review_progress.finalization.followup.receipt_sha','wrong') where id=?", (invocation,))
            try:
                with self.assertRaisesRegex(review_receipt.SubmissionError, "original checkpoint receipt"):
                    review_cap.ordinary_followup(self.directory.name, repository, number, actor, title, body, current,
                        claim=False, invocation=invocation, known_issue=18, current_issue=matching)
            finally:
                with sqlite3.connect(api.DB) as conn:
                    conn.execute("update calls set artifact=? where id=?", (original_artifact, invocation))
            _, adopted = review_cap.ordinary_followup(self.directory.name, repository, number, actor, title, body, current,
                claim=False, invocation=invocation, known_issue=18, current_issue=matching)
            self.assertEqual(adopted, edited)
            checked.append(True)

        with self.call(node, policy="edited-receipt", slot="edited-receipt", behavior="pr_approve"), \
                patch.object(structured_review.subprocess, "run", side_effect=post), \
                patch.object(review_cap, "confirm_ordinary_followup", side_effect=interrupted):
            self.run_review(node, lambda *args: verdict(args[3], [finding]), **cap)
        self.assertEqual(checked, [True])
        self.assertEqual(len(created), 1)
        self.assertEqual(len(approvals), 1)

    def test_final_pr_round_files_nonbreaking_findings_even_when_a_break_remains(self):
        node = packet()
        next_step = {"path": "src/f000.py", "line": 2, "side": "RIGHT", "body": "[p1] Optional consumer ignores a status."}
        blocking = {"path": "src/f000.py", "line": 2, "side": "RIGHT", "body": "[p0] Existing callers now crash."}
        for index, findings in enumerate(([next_step], [next_step, blocking])):
            with self.subTest(findings=findings), self.call(node, slot=f"review-{index}") as original, \
                    patch.object(structured_review, "_file_capped_followup", return_value=("issue #18", None)) as file_ticket:
                self.run_review(node, lambda *args: verdict(args[3], findings),
                                capped=True, review_round=3, review_cap=3)
            self.assertEqual(file_ticket.call_args.args[6], [next_step])
            command = self.posts[-1][0]
            if blocking in findings:
                self.assertIn("--request-changes", command)
                self.assertEqual(json.loads(command[command.index("--comments") + 1]), [blocking])
            else:
                self.assertIn("--reviewed-clean", command)
            self.assertIsNotNone(self.artifact(original))

    def test_capped_approval_entry_hydrates_manifest_coverage_before_deferring_findings(self):
        node = packet()
        node.update(coverage="incomplete", diff_deferred=True)
        finding = {"path": "src/f000.py", "line": 2, "side": "RIGHT", "body": "[p1] Optional caller uses the wrong contract."}
        repository = SimpleNamespace(prompt=lambda: "", inspect=self.inspect,
            diff_packet=lambda value, _limit, **_kwargs: json.dumps({**json.loads(value), "coverage": "complete", "diff_deferred": False}))
        creations = []

        def post(command, **kwargs):
            if "--create-pr-linked-issue" in command:
                creations.append(command)
                issue = {"number": 18, "html_url": "https://github.com/o/r/issues/18",
                         "title": command[command.index("--title") + 1],
                         "body": command[command.index("--body") + 1].strip() + "\n\nRelated PR: https://github.com/o/r/pull/12",
                         "user": {"login": "reviewer"}}
                return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({"action": "created_pr_linked_issue",
                    "issue": issue}))
            return self.submit(command, **kwargs)

        with self.call(node, behavior="pr_approve"), patch.object(atoms, "last_reviewed_head", return_value=None), \
                patch.object(atoms, "packet", return_value=json.dumps(node)), \
                patch.object(review_repository, "prepare", return_value=nullcontext(repository)), \
                patch.dict(structured_review.ASK, {"codex": lambda *args: verdict(args[3], [finding])}), \
                patch.object(structured_review.subprocess, "run", side_effect=post):
            pr_approve.run(self.directory.name, "https://github.com/o/r/pull/12", "reviewer", HEAD,
                           model=MODEL.identity, capped=True, review_round=5, review_cap=5)
        self.assertEqual(len(creations), 1)
        self.assertIn("--approve-pr", self.posts[0][0])

    def test_completed_finalization_refuses_wrong_head_altered_result_and_unreleased_worker(self):
        node = packet()

        def deadline(phase, *_args, **_kwargs):
            if phase == "submitting":
                raise review_budget.ReviewLimitError("pre-write deadline", "review_budget_exhausted")

        with self.call(node) as root, patch.object(structured_review.progress, "stage", side_effect=deadline):
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, lambda *args: verdict(args[3]))
        changed = {**node, "head_sha": "d" * 40}
        with self.call(changed, self.resume(root)):
            with self.assertRaisesRegex(RuntimeError, "differs from its admitted target"):
                self.run_review(changed, lambda *_: self.fail("wrong target launched analysis"))
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set resources_settled_at=null where id=?", (root,))
        with self.call(node, self.resume(root)):
            with self.assertRaisesRegex(continuation.Continuation, "has not released its resources"):
                self.run_review(node, lambda *_: self.fail("unreleased worker launched analysis"))
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set resources_settled_at=1 where id=?", (root,))
        reference = self.saved(root)["finalization"]["verdict"]
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update review_evidence_artifacts set payload=? where id=?", (zlib.compress(b"{}"), reference["id"]))
        with self.call(node, self.resume(root)):
            with self.assertRaisesRegex(continuation.Continuation, "digest or length differs"):
                self.run_review(node, lambda *_: self.fail("altered retained verdict launched analysis"))
        self.assertEqual(self.posts, [])

    def test_core_quota_pauses_ordinary_finalization_and_reuses_the_verdict_once(self):
        self._replay_ordinary_quota(False)

    def test_core_quota_resume_reanalyzes_changed_ordinary_inputs(self):
        self._replay_ordinary_quota(True)

    def test_graphql_quota_pauses_ordinary_finalization_and_reuses_the_verdict_once(self):
        self._replay_ordinary_quota(False, "graphql")

    def _replay_ordinary_quota(self, changed_input, resource="core"):
        from agent_interface import ordinary_review_evidence
        node = packet()
        pr = "https://github.com/o/r/pull/12"
        reset = int(time()) + 900
        blocked = False

        def ask(*_args):
            nonlocal blocked
            blocked = True
            return json.dumps({"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})

        def command(args, **kwargs):
            if blocked and "--pr-review" in args:
                headers = {"x-ratelimit-resource": resource, "x-ratelimit-remaining": "0", "x-ratelimit-reset": str(reset)}
                prefix = "GitHub GraphQL" if resource == "graphql" else "GitHub 403"
                return SimpleNamespace(returncode=1, stdout="", stderr=f"error: {prefix} rate-limit: {headers}")
            return self.submit(args, **kwargs)

        def prepare():
            raw = atoms.packet(self.directory.name, pr, "reviewer", HEAD)
            self.assertFalse(continuation.enabled())
            review_receipt.prepare_response(raw, MODEL.identity, policy="policy")

        with patch.object(structured_review.subprocess, "run", side_effect=command):
            with self.call(node, units_per_call=6) as root:
                prepare()
                with self.assertRaises(continuation.Continuation) as paused:
                    self.run_review(node, ask)
                self.assertEqual(paused.exception.code, "review_continuation_required")
                self.assertFalse(paused.exception.result["publication_started"])
                self.assertEqual(self.artifact(root)["review_finalization_quota_reset_at"], reset * 1000)
                api.finish(root, "failed", error=str(paused.exception), error_code=paused.exception.code,
                           action="not_started", outcome="incomplete")
            self.assertFalse(self.posts)
            blocked = False
            with self.call(node, f"{root}:1", units_per_call=6):
                prepare()
                with self.assertRaisesRegex(review_budget.ReviewLimitError, "lacks its settled"):
                    self.run_review(node, lambda *_: self.fail("attempted analysis before quota reset"))
            self.assertFalse(self.posts)
            with patch.object(ordinary_review_evidence, "time", return_value=reset + 1):
                if changed_input:
                    node["pull"]["body"] = "New material input after the original review"
                refreshed = Mock(return_value=json.dumps({"action": "reviewed_clean", "comments": [],
                    "assessment": ASSESSMENT, "requests": []}))
                with self.call(node, f"{root}:1", units_per_call=6) as retry:
                    prepare()
                    result = self.run_review(node, refreshed)
                    self.assertIn('"review_id": 91', result)
                    self.assertEqual(self.artifact(retry)["finalization_origin"], root)
                self.assertEqual(refreshed.call_count, int(changed_input))
                with self.call(node, f"{root}:1", units_per_call=6):
                    prepare()
                    with self.assertRaisesRegex(review_budget.ReviewLimitError, "lacks its settled"):
                        self.run_review(node, lambda *_: self.fail("the checkpoint admitted a second worker"))
        self.assertEqual(len(self.posts), 1)

    def test_core_quota_pauses_staged_finalization_without_spending_the_whole_publication_grant(self):
        node = packet()
        reset = int(time()) * 1000
        denied = atoms.PacketQuotaError("core quota exhausted during a read-only packet refresh", reset)
        with self.call(node) as root, patch.object(atoms, "publication_review_packet", side_effect=denied):
            with self.assertRaises(continuation.Continuation) as paused:
                self.run_review(node, lambda *args: verdict(args[3]))
            self.assertEqual(paused.exception.code, "review_continuation_required")
            self.assertEqual(self.artifact(root)["review_finalization_quota_reset_at"], reset)
            self.assertGreater(paused.exception.result["remaining_ms"], structured_review.VERIFICATION_RESERVE_SECONDS * 1000)
        self.assertFalse(self.posts)
        with self.call(node, self.resume(root)):
            self.run_review(node, lambda *_: self.fail("duplicated staged analysis"))
        self.assertEqual(len(self.posts), 1)

    def test_staged_quota_records_one_failure_before_remap_or_followup_publication(self):
        node = packet()
        reset = int(time()) * 1000
        denied = atoms.PacketQuotaError("GraphQL quota exhausted during a read-only packet refresh", reset)
        finding = {"path": "src/f000.py", "line": 2, "side": "RIGHT", "body": "[p1] Optional caller uses the wrong contract."}
        for phase in ("remap", "followup"):
            remap_error = atoms.AgentPreflightError("Could not remap review position") if phase == "remap" else None
            options = {"capped": True, "review_round": 3, "review_cap": 3} if phase == "followup" else {}
            with self.subTest(phase=phase), self.call(node, slot=phase) as root, \
                    patch.object(structured_review, "_validate_since_positions", side_effect=remap_error), \
                    patch.object(atoms, "publication_review_packet", side_effect=denied), \
                    patch.object(structured_review, "_file_capped_followup") as file_ticket, \
                    patch.object(continuation.Session, "finalization_failure", autospec=True,
                                 side_effect=continuation.Session.finalization_failure) as failure:
                with self.assertRaises(continuation.Continuation) as paused:
                    self.run_review(node, lambda *args: verdict(args[3], [finding]), **options)
                self.assertEqual(paused.exception.code, "review_continuation_required")
                self.assertEqual(self.artifact(root)["review_finalization_quota_reset_at"], reset)
                self.assertEqual(failure.call_count, 1)
                self.assertIs(failure.call_args.args[1], denied)
                file_ticket.assert_not_called()
        self.assertFalse(self.posts)

    def test_unsubmitted_finalization_restarts_on_changed_inputs(self):
        node = packet()

        def deadline(phase, *_args, **_kwargs):
            if phase == "submitting":
                raise review_budget.ReviewLimitError("pre-write deadline", "review_budget_exhausted")

        with self.call(node) as root, patch.object(structured_review.progress, "stage", side_effect=deadline):
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, lambda *args: verdict(args[3]))
        changed = json.loads(json.dumps(node))
        changed["pull"]["body"] = "Evidence added before publication"
        seen = []

        def ask(*args):
            seen.append(supplied(args[3])["pull"]["body"])
            return verdict(args[3])

        with self.call(changed, self.resume(root)):
            self.run_review(changed, ask)
        self.assertEqual(seen, ["Evidence added before publication"] * 2)
        self.assertIn("superseded_finalization", self.saved(root))
        self.assertEqual(len(self.posts), 1)

    def test_completed_finalization_cannot_spend_its_cumulative_verification_reserve(self):
        node = packet()

        def deadline(phase, *_args, **_kwargs):
            if phase == "submitting":
                raise review_budget.ReviewLimitError("pre-write deadline", "review_budget_exhausted")

        with self.call(node) as root, patch.object(structured_review.progress, "stage", side_effect=deadline):
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, lambda *args: verdict(args[3]))
        artifact = self.artifact(root)
        saved = artifact["review_progress"]
        saved["spent_ms"] = saved["allowance_ms"] - structured_review.VERIFICATION_RESERVE_SECONDS * 1000
        with sqlite3.connect(api.DB) as conn:
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), root))
        with self.call(node, self.resume(root)):
            with self.assertRaisesRegex(continuation.Continuation, "cumulative review time allowance exhausted"):
                self.run_review(node, lambda *_: self.fail("exhausted finalization repeated analysis"))
        self.assertEqual(self.saved(root)["phase"], "held")
        self.assertEqual(self.posts, [])

    def test_completed_101_finding_review_is_held_with_every_finding_retained(self):
        node = packet(101)

        def ask(*args):
            source = supplied(args[3])
            comments = [] if "required_cross_unit_evidence" in source else [
                {"path": entry["filename"], "line": 2, "side": "RIGHT", "body": f"[p1] Broken consumer in {entry['filename']}"}
                for entry in source["files"]]
            return verdict(args[3], comments)

        with self.call(node) as root:
            with self.assertRaisesRegex(continuation.Continuation, "101 findings"):
                self.run_review(node, ask)
        self.assertEqual(self.saved(root)["phase"], "held")
        reference = self.saved(root)["finalization"]["verdict"]
        with sqlite3.connect(api.DB) as conn:
            retained, found = review_evidence.get_artifact(conn, root, reference)
        self.assertTrue(found)
        self.assertEqual(len(retained["comments"]), 101)
        with self.call(node, self.resume(root)):
            with self.assertRaisesRegex(continuation.Continuation, "101 findings"):
                self.run_review(node, lambda *_: self.fail("held verdict repeated analysis"))
        self.assertEqual(self.posts, [])

    def test_released_analysis_keeps_its_publication_owner_while_competing_finalizers_claim_once(self):
        node = packet(9)

        def deadline(phase, *_args, **_kwargs):
            if phase == "submitting":
                raise review_budget.ReviewLimitError("pre-write deadline", "review_budget_exhausted")

        with self.call(node) as root, patch.object(structured_review.progress, "stage", side_effect=deadline):
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, lambda *args: verdict(args[3]))
        pending = self.saved(root)
        self.assertEqual(pending["owner"], root)
        self.assertTrue(pending["complete"])
        # Released physical resources do not retire the publication obligation.
        # Another eligible slot can reserve and release its own workspace.
        with self.call(node, slot="unrelated"):
            with api.resource_ownership.temporary_directory(prefix="unrelated-review-"):
                self.assertEqual(self.saved(root), pending)
        resume = self.resume(root)
        ids = [api.track(MODEL.identity, "", "12", "o/r", "reviewer", "pr_review", expected_head=HEAD,
                         source="poise:behavior-chain") for _ in range(2)]
        for call_id in ids:
            review_receipt.bind(api.DB, call_id)
            with review_receipt.invocation_environment(api.DB, call_id, True), continuation.request("sol", resume):
                review_receipt.prepare_response(json.dumps(node), MODEL.identity, policy="policy")
        barrier = Barrier(2)

        def ask(*_args):
            self.fail("competing finalizer repeated analysis")

        def race(call_id):
            review_receipt.bind(api.DB, call_id)
            with continuation.request("sol", resume):
                barrier.wait(timeout=5)
                try:
                    self.run_review(node, None)
                    return "published"
                except continuation.Continuation:
                    return "held"

        # Keep the provider override in place until both workers exit.
        with patch.dict(structured_review.ASK, {"codex": ask}), ThreadPoolExecutor(max_workers=2) as workers:
            self.assertEqual(sorted(workers.map(race, ids)), ["held", "published"])
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.saved(root)["publisher"], root)
        self.assertTrue(self.posts[0][1].endswith(f"<!-- poise-invocation {root} -->"))

    def test_legacy_and_native_entry_points_reconcile_the_original_review_already_in_their_inventory(self):
        for native in (False, True):
            node = packet()
            policy = f"entry-{native}"

            def lost_ack(command, **kwargs):
                if "--pr-review" in command:
                    return self.submit(command, **kwargs)
                review_receipt.begin_submission("Original verdict", HEAD)
                raise subprocess.TimeoutExpired(command, kwargs["timeout"])

            with self.subTest(native=native), self.call(node, policy=policy, slot=policy) as root, \
                    patch.object(structured_review.subprocess, "run", side_effect=lost_ack):
                with self.assertRaises(review_receipt.SubmissionError):
                    self.run_review(node, lambda *args: verdict(args[3]))
            response = self.artifact(root)["review_response"]
            submitted = api.utc_stamp(api.time())
            review_id = 91 + int(native)
            inventory = {"id": review_id, "state": "COMMENTED", "commit": HEAD, "submitted_at": submitted}
            facts = {"repository": "o/r", "pull_number": 12, "state": "OPEN", "draft": False, "head_sha": HEAD,
                     "reviewer_reviews_since_items": [inventory], "review_context": response["context_sha"]}
            state = {**facts, "my_reviews": [{"id": review_id, "state": "COMMENTED", "commit_id": HEAD,
                      "submitted_at": submitted, "invocation_id": root, "review_response": response}]}

            def read(command, **_kwargs):
                self.assertIn("--pull-action-state", command)
                return SimpleNamespace(returncode=0, stdout=json.dumps(state), stderr="")

            def execute(*_args, **_kwargs):
                review_receipt.prepare_response(json.dumps(node), MODEL.identity, policy=policy)
                return self.run_review(node, lambda *_: self.fail("entry point repeated completed analysis"))

            def boundary(call_id, _correlation):
                # Kernel-boundary stand-in; routing, native receipts, generation
                # fencing and actual registered-directory cleanup remain real.
                with sqlite3.connect(api.DB) as conn:
                    conn.execute("update calls set resource_ownership=? where id=?",
                                 (api.resource_ownership.initial(), call_id))

            correlation = uuid4().hex
            with patch.object(api, "review_facts", return_value=facts), \
                    patch.object(api.pr_review, "run", side_effect=execute), \
                    patch.object(structured_review.subprocess, "run", side_effect=read), \
                    patch.object(api, "_enter_native_call", side_effect=boundary), redirect_stdout(io.StringIO()):
                if native:
                    argv = ["agent-interface", "--pr-review", "https://github.com/o/r/pull/12", "--actor", "reviewer",
                            "--expected-head", HEAD, "--source", "poise:behavior-chain", "--correlation-id", correlation,
                            "--model", MODEL.identity, "--review-slot", policy, "--resume-review", self.resume(root),
                            "--pwd", self.directory.name]
                    with patch.object(sys, "argv", argv):
                        api.main()
                else:
                    api.run_pr_review("https://github.com/o/r/pull/12", "reviewer", HEAD, "poise:behavior-chain", correlation,
                                      pwd=self.directory.name, model=MODEL.identity, review_slot=policy, resume_review=self.resume(root))
            with sqlite3.connect(api.DB) as conn:
                row = conn.execute("select status,outcome,artifact,resources_settled_at from calls where correlation_id=?",
                                   (correlation,)).fetchone()
            self.assertEqual(row[:2], ("completed", "clean"))
            self.assertEqual(json.loads(row[2])["review_response"], response)
            if native:
                self.assertIsNotNone(row[3])
        self.assertEqual(self.posts, [])

    def test_missing_evidence_and_storage_exhaustion_never_clear_a_review(self):
        node = packet()
        for kind in ("missing", "malformed", "storage"):
            with self.subTest(kind=kind), self.call(node, policy=kind) as root:
                session = continuation.Session(json.dumps(node), MODEL.identity)
                session.initialize(self.repository)
                if kind in {"missing", "malformed"}:
                    reference = session.manifest["units"][0]
                    with sqlite3.connect(api.DB) as conn:
                        if kind == "missing":
                            conn.execute("delete from review_evidence_artifacts where id=?", (reference["id"],))
                        else:
                            conn.execute("update review_evidence_artifacts set payload=? where id=?",
                                         (zlib.compress(b"{}"), reference["id"]))
                    with self.assertRaisesRegex(continuation.Continuation, "evidence"):
                        session.read(reference)
                else:
                    with patch.object(continuation, "MAX_STORAGE_BYTES", self.saved(root)["retained_bytes"]):
                        with self.assertRaisesRegex(continuation.Continuation, "storage allowance"):
                            session.put("another allocation")
                with self.assertRaises(RuntimeError):
                    review_receipt.complete_response(ASSESSMENT, HEAD)
        self.assertEqual(self.posts, [])

    def test_cumulative_time_exhaustion_retains_interrupted_charges_across_calls(self):
        node = packet(176)
        call_seconds = review_budget.REVIEW_TIMEOUT_SECONDS - continuation.FINALIZATION_RESERVE_SECONDS

        def interrupted(_grant):
            raise RuntimeError("worker interrupted")

        def timed_out(*args):
            timeout = args[-1]
            self.assertEqual(timeout, continuation.FINALIZATION_RESERVE_SECONDS)
            self.clock.now += timeout
            raise subprocess.TimeoutExpired("isolated provider", timeout)

        with self.call(node) as root:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            session.initialize(self.repository)
            with self.assertRaisesRegex(RuntimeError, "worker interrupted"):
                session.funded(interrupted, call_seconds)

        with self.call(node, self.resume(root)):
            session = continuation.Session(json.dumps(node), MODEL.identity)
            with self.assertRaisesRegex(RuntimeError, "worker interrupted"):
                session.funded(interrupted, call_seconds)

        with self.call(node, self.resume(root)):
            with self.assertRaisesRegex(continuation.Continuation, "cumulative review time allowance exhausted") as stopped:
                self.run_review(node, timed_out)
            self.assertEqual(stopped.exception.result["outcome"], "held")
            self.assertEqual(self.saved(root)["spent_ms"], 2 * call_seconds * 1000 + 120_000)

        with self.call(node, self.resume(root)):
            with self.assertRaisesRegex(continuation.Continuation, "cumulative review time allowance exhausted"):
                self.run_review(node, lambda *_args: self.fail("exhausted allowance launched work"))
        self.assertEqual(self.posts, [])

    def test_identical_inspections_do_not_add_evidence_and_a_missing_verdict_names_its_cause(self):
        node = packet()
        read = {"operation": "read", "path": "src/f000.py", "query": "", "start_line": 1}

        def ask(*args):
            return verdict(args[3], requests=[read])

        with self.call(node) as root:
            with self.assertRaisesRegex(atoms.ReviewVerdictError, "Reviewer requested more source after inspection ended") as stopped:
                self.run_review(node, ask)
        self.assertEqual(stopped.exception.diagnostic["phase"], "validating")
        saved = self.saved(root)
        with sqlite3.connect(api.DB) as conn:
            state, found = review_evidence.get_artifact(conn, root, saved["checkpoint"])
        self.assertTrue(found)
        self.assertEqual(len(state["inspection"]), 1)
        self.assertEqual(self.posts, [])

    def test_isomora_841_two_later_deadlines_resume_validated_pages_within_cumulative_allowance(self):
        node = packet(37)
        failures, turns, credited = 0, 0, []
        read = {"operation": "read", "path": "src/f016.py", "query": "", "start_line": 1}

        def inspect(requests, *, timeout_s):
            response = self.inspect(requests, timeout_s=timeout_s)
            page = requests[0]["start_line"]
            response["results"][0].update(truncated=page < 3, next_line=page + 1 if page < 3 else None)
            return response

        self.repository.inspect = inspect

        def ask(*args):
            nonlocal failures, turns
            prompt, timeout = args[3], args[-1]
            source = supplied(prompt)
            if "file group 3 of 5" in source.get("review_scope", ""):
                turns += 1
                self.clock.now += 0.1
                if turns == 1:
                    pending = json.loads(prompt.split("Optional unfinished inspection requests: ", 1)[1].splitlines()[0])
                    return verdict(prompt, requests=pending or [read])
                if failures < 2:
                    failures += 1
                    self.clock.now += timeout
                    raise subprocess.TimeoutExpired("isolated provider", timeout)
            else:
                if "required_cross_unit_evidence" not in source:
                    credited.append(source["files"][0]["filename"])
                self.clock.now += 10 if not failures else 0.1
            return verdict(prompt)

        with self.call(node) as root:
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, ask)
            self.assertEqual(self.saved(root)["unit"], 2)
            first_spend = self.saved(root)["spent_ms"]
        turns = 0
        with self.call(node, self.resume(root)):
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, ask)
            self.assertEqual(self.saved(root)["unit"], 2)
            self.assertGreater(self.saved(root)["spent_ms"], first_spend)
        turns = 0
        with self.call(node, self.resume(root)):
            self.run_review(node, ask)
        self.assertEqual([request["start_line"] for request in self.inspections], [1, 2, 3])
        self.assertEqual(credited.count("src/f000.py"), 1)
        self.assertEqual(credited.count("src/f008.py"), 1)
        self.assertEqual(self.saved(root)["allowance_ms"], continuation.OBLIGATION_TIME_MS)
        self.assertLess(self.saved(root)["spent_ms"], continuation.OBLIGATION_TIME_MS - 120_000)
        self.assertEqual(len(self.posts), 1)

    def test_verification_keeps_its_original_revision_and_cannot_attach_to_a_refreshed_answer(self):
        node = packet()
        node.update(verification_candidates=[17], review_threads=[{"root_comment_id": 17, "id": "thread",
                    "repair_answer": {"revision": "answer-v1", "body": "Fixed the caller"}}])
        read = {"operation": "read", "path": "src/f000.py", "query": "", "start_line": 1}
        observed = False

        def ask(*args):
            nonlocal observed
            value = json.loads(verdict(args[3], requests=[] if observed else [read]))
            value["assessment"]["verified_fixes"] = [17]
            observed = True
            return json.dumps(value)

        with self.call(node) as root:
            self.run_review(node, ask)
            with sqlite3.connect(api.DB) as conn:
                artifact = json.loads(conn.execute("select artifact from calls where id=?", (root,)).fetchone()[0])
            self.assertEqual(artifact["review_response"]["verified_fixes"], {"17": {"id": "thread", "revision": "answer-v1"}})
            node["review_threads"][0]["repair_answer"]["revision"] = "answer-v2"
            review_receipt.prepare_response(json.dumps(node), MODEL.identity, policy="policy")
            with self.assertRaisesRegex(RuntimeError, "complete, exclusively reserved"):
                review_receipt.complete_response({**ASSESSMENT, "verified_fixes": [17]}, HEAD)

    def test_reconciling_resume_after_packet_drift_keeps_link_and_checkpoint_on_the_original_basis(self):
        node = packet()

        def post_deadline(command, **kwargs):
            if "--pr-review" in command:
                return self.submit(command, **kwargs)
            raise review_budget.ReviewLimitError("post-reservation deadline", "review_budget_exhausted")

        with self.call(node) as root, patch.object(structured_review.subprocess, "run", side_effect=post_deadline):
            with self.assertRaises(continuation.Continuation):
                self.run_review(node, lambda *args: verdict(args[3]))
        self.assertEqual(self.saved(root)["finalization"]["step"], "submitting")
        changed = json.loads(json.dumps(node))
        changed["reviews"] = [{"id": 1, "state": "commented", "body": "A new review landed during finalization"}]
        with self.call(changed, self.resume(root)) as resumed:
            continuation.Session(json.dumps(changed), MODEL.identity)
            current = self.artifact(resumed)
            self.assertEqual(current["review_resume"]["basis"], current["review_checkpoint"]["basis"])
            self.assertEqual(current["review_resume"]["basis"], self.saved(root)["basis"])
        self.assertEqual(self.posts, [])

    def test_omitting_resume_cannot_reset_the_saved_basis_budget(self):
        node = packet()
        with self.call(node) as root:
            session = continuation.Session(json.dumps(node), MODEL.identity)
            session.initialize(self.repository)
            with self.assertRaises(continuation.Continuation):
                session.pause("Call boundary")
        before = self.saved(root)
        with self.call(node):
            with self.assertRaisesRegex(continuation.Continuation, "saved review already exists"):
                continuation.Session(json.dumps(node), MODEL.identity)
        self.assertEqual(self.saved(root), before)

    def test_manifest_unit_bound_is_checked_before_rendering_or_launching_work(self):
        node = packet(9)
        with self.call(node), patch.object(continuation, "MAX_UNITS", 1), \
                patch.object(review_stages, "_render", side_effect=AssertionError("rendered an over-limit manifest")):
            with self.assertRaisesRegex(continuation.Continuation, "unit count exceeds its bounded manifest"):
                self.run_review(node, lambda *_args: self.fail("over-limit manifest launched a provider"))
        self.assertEqual(self.posts, [])

    def test_large_single_file_retains_end_defect_and_cross_boundary_evidence(self):
        node = packet()
        path = node["files"][0]["filename"]
        additions = ["+MODE = 'strict'", "+def encode(value): return {'value': value}"]
        additions += [f"+value_{index} = {index}" for index in range(2997)]
        additions += ["+decoded = encode('x')['payload']", "+result = 1 / 0"]
        node["diff"] = f"diff --git a/{path} b/{path}\n--- /dev/null\n+++ b/{path}\n@@ -0,0 +1,3001 @@\n" + "\n".join(additions)
        finding = {"path": path, "line": 3001, "side": "RIGHT", "body": "[p1] End-of-file arithmetic always crashes."}
        crossing = {"path": path, "line": 3000, "side": "RIGHT", "body": "[p1] Consumer reads payload although encode returns value."}
        seen, cross = [], []

        def ask(*args):
            value = supplied(args[3])
            if "required_cross_unit_evidence" in value:
                self.assertEqual(value["diff"], node["diff"])
                cross.extend(value["required_cross_unit_evidence"])
                boundaries = json.dumps(value["required_cross_unit_evidence"])
                self.assertIn("def encode(value): return {'value': value}", boundaries)
                self.assertIn("decoded = encode('x')['payload']", boundaries)
                return verdict(args[3], [crossing])
            seen.extend(line for line in value["diff"].splitlines() if line.startswith("+") and not line.startswith("+++"))
            return verdict(args[3], [finding] if "+result = 1 / 0" in value["diff"] else [])

        with patch.object(review_stages, "STAGE_MAX_DIFF_BYTES", 4000), self.call(node):
            self.run_review(node, ask)
        self.assertEqual(seen, additions)
        self.assertGreater(len(cross), 1)
        command = self.posts[0][0]
        self.assertEqual(json.loads(command[command.index("--comments") + 1]), [finding, crossing])

    def test_oversized_integration_retains_unit_evidence_and_inspection(self):
        node = packet(40)
        names = [entry["filename"] for entry in node["files"]]
        node["diff"] = "\n".join(
            f"diff --git a/{name} b/{name}\n--- /dev/null\n+++ b/{name}\n@@ -0,0 +1,200 @@\n"
            + "\n".join(f"+line_{index} = '{'x' * 90}'" for index in range(200)) for name in names
        )
        seen, integrated, groups = [], [], []

        def ask(*args):
            value = supplied(args[3])
            if "required_cross_unit_evidence" not in value:
                groups.append(value)
                seen.extend(entry["filename"] for entry in value["files"])
                return verdict(args[3])
            integrated.append(value)
            self.assertEqual(value["diff"], "")
            self.assertIn("omitted here due to the prompt limit", value["review_scope"])
            self.assertEqual(len(value["required_cross_unit_evidence"]), len(groups))
            self.assertTrue(all(item["boundary_diff"] and item["verdict"] for item in value["required_cross_unit_evidence"]))
            if not self.inspections:
                return verdict(args[3], requests=[{"operation": "read", "path": names[0], "query": "", "start_line": 1}])
            self.assertIn("pinned evidence", args[3])
            return verdict(args[3])

        with patch.object(review_stages, "STAGE_MAX_DIFF_BYTES", 50_000), \
                patch.object(structured_review, "MAX_GOVERNED_PROMPT_BYTES", 100_000), self.call(node):
            self.run_review(node, ask)
        self.assertEqual(set(seen), set(names))
        self.assertEqual(len(integrated), 2)
        self.assertEqual(len(self.posts), 1)
