"""Governed Claude entry-point proof with isolated provider and GitHub launches."""
import io
import json
import os
import signal
import shlex
import subprocess
import sys
import tempfile
from contextlib import ExitStack, nullcontext, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import Mock, patch
from uuid import uuid4

import agent_interface as api
from agent_interface import atoms, bash_guard, issue_review, pr_approve, pr_review, review_budget, \
    review_continuation as continuation, review_evidence, review_receipt, review_repository, review_watch, structured_review
from agent_interface.model_catalog import CATALOG
from review_submission_fixture import submission_args
from test_review_continuation import ASSESSMENT, HEAD, packet, supplied, verdict, verified_packet_fixture

MODEL = CATALOG.resolve("opus-5-high")
REAL_WATCH = review_watch.ReviewWatch
EARLY = {"path": "src/f000.py", "line": 2, "side": "RIGHT", "body": "[p1] Consumer uses an obsolete contract."}
LATE = {"path": "src/f008.py", "line": 2, "side": "RIGHT", "body": "[p0] The common path loses its input."}


class TestGovernedClaudeContinuation(TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        for name, value in (("DB", self.root / "calls.sqlite3"), ("RESPONSES", self.root / "responses")):
            self.stack.enter_context(patch.object(api, name, value))
        api.init_db()
        self.node = packet(9)
        self.clock = SimpleNamespace(now=0.0)
        for module in (review_budget, continuation, structured_review):
            self.stack.enter_context(patch.object(module, "monotonic", lambda: self.clock.now))
        self.stack.enter_context(patch.object(issue_review, "_cwd_pids", return_value=[]))
        self.stack.enter_context(patch.dict(os.environ, {"CLAUDE_CLI": "fixture-claude"}))
        self.posts, self.launches = [], []
        self.followups = []
        self.followup_issues = {}
        self.reply = lambda prompt: verdict(prompt)
        self.lost_ack = False
        self.review_state, self.review_reads = None, 0
        self.repository = SimpleNamespace(root=self.root, warnings=[], prompt=lambda: "\n\nPinned review repository: fixture",
            diff_packet=lambda value, _limit, **_kwargs: json.dumps({**json.loads(value),
                "diff": self.node["diff"], "diff_deferred": False, "coverage": self.node["coverage"]}),
            inspect=lambda requests, **_kwargs: {"action": "review_context", "head_sha": HEAD, "results": [
                {"request": request, "lines": [{"line": 1, "text": "pinned consumer evidence"}],
                 "truncated": False, "next_line": None} for request in requests]})
        self.stack.enter_context(patch.object(review_repository, "prepare",
            side_effect=lambda *_args, **_kwargs: nullcontext(self.repository)))
        (self.root / "gate").touch()
        gate = self.root / "gate"
        def fake_watch(*_args):
            nonlocal gate
            if gate.exists() and gate.read_text() == "cancelled\n":
                gate = self.root / f"gate-{uuid4().hex}"
                gate.touch()
            watch = SimpleNamespace(run=self.launch, check_closed=lambda: None,
                prepare_submission_input=lambda *args, **kwargs: None,
                gate_path=str(gate), receipt_path=str(self.root / "receipt"))
            return nullcontext(watch)
        for module in (structured_review, review_watch):
            self.stack.enter_context(patch.object(module, "ReviewWatch", side_effect=fake_watch))
        self.stack.enter_context(patch.object(subprocess, "run", side_effect=self.github))
        from agent_interface.review_input_probe import InputProbe
        self.stack.enter_context(patch.object(InputProbe, "run_command", side_effect=self.github))
        self.stack.enter_context(patch.object(api, "review_facts", side_effect=self.facts))

    def facts(self, *_args):
        items = [{"id": 91, "commit": HEAD, "state": "CHANGES_REQUESTED" if "--request-changes" in command
                  else "APPROVED" if "--approve-pr" in command else "COMMENTED",
                  "submitted_at": "2026-11-14T10:00:00Z"} for command, _body in self.posts]
        return {"state": "OPEN", "draft": False, "head_sha": HEAD, "repository": "o/r", "pull_number": 12,
                "reviewer_pending_reviews": 0, "reviewer_reviews_since": len(items),
                "reviewer_change_requests_since": sum(item["state"] == "CHANGES_REQUESTED" for item in items),
                "reviewer_approvals_since": sum(item["state"] == "APPROVED" for item in items),
                "reviewer_comments_since": sum(item["state"] == "COMMENTED" for item in items),
                "reviewer_latest_any_review_id": 91 if items else None,
                "reviewer_reviews_since_items": items}

    def github(self, command, **_kwargs):
        flag = command[1]
        if flag == "--pr-review":
            node = self.node
            if "--manifest-only" in command:
                node = {**node, "diff": "", "diff_deferred": True, "coverage": "incomplete"}
            if "--publication-basis" in command:
                node = {**node, "_caller_publication_precheck": False}
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(node))
        if flag == "--review-activity-since":
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({"reviewer_latest_complete_commit": HEAD}))
        if flag == "--pull-action-state":
            self.assertIn("--queue-evidence", command)
            self.assertIsNotNone(self.review_state)
            self.review_reads += 1
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(self.review_state))
        if flag == "--create-pr-linked-issue":
            self.followups.append(command[command.index("--body") + 1])
            issue = {"number": 13, "html_url": "https://github.com/o/r/issues/13",
                     "title": command[command.index("--title") + 1],
                     "body": self.followups[-1].strip() + "\n\nRelated PR: https://github.com/o/r/pull/12",
                     "user": {"login": "reviewer"}}
            self.followup_issues[13] = issue
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({
                "action": "created_pr_linked_issue", "issue": issue}))
        if flag == "--read-issue":
            number = int(command[2].lstrip("#"))
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({
                "action": "read_issue", "repository": "o/r", "issue_number": number, "issue": self.followup_issues[number]}))
        self.assertIn(flag, ("--request-changes", "--approve-pr", "--reviewed-clean"))
        body = review_receipt.begin_submission("Verified final verdict", HEAD)
        self.posts.append((submission_args(command), body))
        if self.lost_ack:
            raise subprocess.TimeoutExpired(command, 10)
        return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({"review_id": 91, "head_sha": HEAD,
            "action": "requested_changes" if flag == "--request-changes" else "approved_pr" if flag == "--approve-pr" else "reviewed_clean"}))

    def launch(self, command, **kwargs):
        self.assertEqual(command[0], "fixture-claude")
        self.assertEqual(command[command.index("--model") + 1], MODEL.selector)
        self.assertEqual(command[command.index("--effort") + 1], MODEL.effort)
        self.assertEqual(kwargs["provider"], "claude")
        self.launches.append((review_receipt._call.get()[1], command, kwargs))
        self.clock.now += 1
        raw = self.reply(kwargs["input"])
        if isinstance(raw, BaseException):
            raise raw
        return raw if not isinstance(raw, str) else SimpleNamespace(returncode=0, stderr="", stdout=json.dumps(
            {"type": "result", "subtype": "success", "is_error": False, "result": raw}))

    def execute(self, behavior="pr_review", resume=None, *, capped=False, cleanup=True, units=1):
        output = io.StringIO()
        mock_packet = atoms.packet
        packet_fixture = patch.object(atoms, "packet", side_effect=verified_packet_fixture(mock_packet)) \
            if isinstance(mock_packet, Mock) else nullcontext()
        with redirect_stdout(output), packet_fixture:
            try:
                api.run_governed_behavior(pr_review if behavior == "pr_review" else pr_approve, behavior,
                    "https://github.com/o/r/pull/12", "reviewer", HEAD, "poise:behavior-chain", uuid4().hex,
                    pwd=str(self.root), model=MODEL.identity, review_slot="primary", resume_review=resume,
                    review_units_per_call=units, capped=capped,
                    review_round=2 if capped else None, review_cap=2 if capped else None)
            except SystemExit as stopped:
                self.assertEqual(stopped.code, 1)
        result = json.loads(output.getvalue())
        if cleanup:
            self.release(result["id"])
        with api.db() as conn:
            return dict(conn.execute("select * from calls where id=?", (result["id"],)).fetchone()), result

    def release(self, call_id):
        api.resource_ownership.cleanup_remaining(api.DB, call_id)
        with api.db() as conn:
            conn.execute("update calls set resources_settled_at=1 where id=?", (call_id,))

    def progress(self, call_id):
        with api.db() as conn:
            return json.loads(conn.execute("select artifact from calls where id=?", (call_id,)).fetchone()[0])["review_progress"]

    def resume(self, root):
        return f"{root}:{self.progress(root)['generation']}"

    def guard_analysis(self):
        command, kwargs = self.launches[-1][1:]
        rules = [review_repository.INSPECTION_RULE]
        self.assertEqual(json.loads(command[command.index("--settings") + 1])["permissions"]["allow"], rules)
        self.assertEqual(kwargs["env"]["GITHUB_INTERFACE_REVIEW_ROOT"], str(self.root))
        attempts = pr_approve.allowed("#12", "reviewer", HEAD) + pr_review.allowed("#12", "reviewer", HEAD) + [
            "Bash(github-interface --create-pr-linked-issue '#12' --title * --body * --token-user reviewer)"]
        for rule in attempts:
            mutation = rule[5:-1].replace("*", "'[]'")
            with patch.dict(os.environ, kwargs["env"]), patch.object(sys, "argv", ["guard", mutation]), \
                    patch.object(subprocess, "run") as executed, self.assertRaisesRegex(SystemExit, "blocked by agent-interface"):
                bash_guard.main()
            executed.assert_not_called()
        read = shlex.join(["github-interface", "--review-context", "--requests-json", "[]"])
        with patch.dict(os.environ, kwargs["env"]), patch.object(sys, "argv", ["guard", read]), \
                patch.object(subprocess, "run", return_value=SimpleNamespace(returncode=0)) as executed, self.assertRaises(SystemExit) as stopped:
            bash_guard.main()
        self.assertEqual(stopped.exception.code, 0)
        executed.assert_called_once_with(shlex.split(read), text=True)

    def large_review(self, behavior, capped=False):
        first = True
        request = {"operation": "read", "path": EARLY["path"], "query": "", "start_line": 1}

        def reply(prompt):
            nonlocal first
            self.guard_analysis()
            if first:
                first = False
                return verdict(prompt, [EARLY], [request])
            if len(self.launches) == 2:
                return SimpleNamespace(returncode=1, stderr="", stdout=json.dumps({"type": "result", "is_error": True,
                    "subtype": "error_during_execution", "errors": ["output token maximum reached"]}))
            source = supplied(prompt)
            if "required_cross_unit_evidence" in source:
                self.assertEqual(len(source["required_cross_unit_evidence"]), 2)
                self.assertIn(LATE, source["required_cross_unit_evidence"][1]["verdict"]["comments"])
            step = json.loads(verdict(prompt, [LATE] if source["files"][0]["filename"] == LATE["path"] else []))
            if behavior == "pr_approve" and step["action"] == "reviewed_clean":
                step["action"] = "approve"
            return json.dumps(step)

        self.reply = reply
        row, result = self.execute(behavior, capped=capped)
        root = row["id"]
        self.assertIn("continuation", result, result)
        self.assertEqual(result["continuation"]["outcome"], "continuation_required")
        self.assertEqual(self.progress(root)["unit"], 0)
        for _ in range(3):
            self.assertEqual(self.posts, [])
            self.assertIsNone(row["recovery_model"])
            row, result = self.execute(behavior, self.resume(root), capped=capped)
        self.assertEqual((row["status"], row["action"], row["outcome"]), ("completed", "requested_changes", "changes_requested"))
        response = json.loads(row["artifact"])["review_response"]
        self.assertEqual((response["model"], response["head_sha"], response["coverage"], response["invocation_id"]),
                         (MODEL.identity, HEAD, "complete", row["id"]))
        self.assertEqual(self.progress(root)["publisher"], row["id"])
        self.assertEqual(len(self.posts), 1)
        command, body = self.posts[0]
        self.assertEqual(json.loads(command[command.index("--comments") + 1]), [LATE] if capped else [EARLY, LATE])
        if capped:
            self.assertEqual(len(self.followups), 1)
            self.assertIn(EARLY["body"], self.followups[0])
            self.assertNotIn(LATE["body"], self.followups[0])
        else:
            self.assertEqual(self.followups, [])
        self.assertIn(row["id"], body)
        self.assertEqual(len({call for call, _command, _kwargs in self.launches}), 4)

    def test_governed_large_review_resumes_validated_inspection_without_provider_recovery(self):
        self.large_review("pr_review")

    def test_governed_capped_approval_files_an_early_p1_and_requests_changes_for_a_late_p0(self):
        self.large_review("pr_approve", capped=True)

    def test_original_resources_must_release_before_claude_can_resume(self):
        row, _result = self.execute(cleanup=False)
        root = row["id"]
        launches = len(self.launches)
        row, result = self.execute(resume=self.resume(root))
        self.assertIn("has not released its resources", result["error"])
        self.assertEqual(len(self.launches), launches)
        self.release(root)
        row, result = self.execute(resume=self.resume(root))
        self.assertEqual(result["continuation"]["outcome"], "continuation_required")
        self.assertEqual(self.posts, [])

    def test_base_move_restarts_claude_in_the_new_pinned_checkout(self):
        original = json.loads(json.dumps(self.node))
        changed = json.loads(json.dumps(original))
        changed["pull"]["base"]["sha"] = changed["merge_base_sha"] = "c" * 40
        checkout = self.root / "fresh-checkout"
        checkout.mkdir()
        fresh = SimpleNamespace(root=checkout, warnings=[], prompt=lambda: "\n\nPinned review repository: fresh",
            diff_packet=self.repository.diff_packet, inspect=self.repository.inspect)
        with patch.object(atoms, "packet", side_effect=[json.dumps(original), json.dumps(changed), json.dumps(changed), json.dumps(changed)]), \
                patch.object(review_repository, "prepare", side_effect=[nullcontext(self.repository), nullcontext(fresh)]):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], result["outcome"]), ("completed", "clean"))
        self.assertEqual([launch[2]["cwd"] for launch in self.launches],
                         [str(self.root)] * 3 + [str(checkout)] * 3)
        self.assertEqual(len(self.posts), 1)

    def test_changed_context_restarts_claude_and_missing_coverage_never_publishes(self):
        row, _result = self.execute()
        root = row["id"]
        self.node["head_sha"] = "c" * 40
        launches = len(self.launches)
        _row, result = self.execute(resume=self.resume(root))
        self.assertIn("differs from its admitted target", result["error"])
        self.assertEqual(len(self.launches), launches)
        self.node["head_sha"] = HEAD
        self.node["pull"]["body"] = "changed context"
        _row, result = self.execute(resume=self.resume(root))
        self.assertEqual(result["continuation"]["outcome"], "continuation_required")
        self.assertEqual(len(self.launches), launches + 1)
        self.assertEqual(self.posts, [])
        self.reply = lambda prompt: json.dumps({**json.loads(verdict(prompt)), "evidence": []})
        _row, result = self.execute(resume=self.resume(root))
        self.assertEqual(result["error_code"], "review_contract_violation")
        self.assertEqual(self.posts, [])

    def test_user_stop_prevents_unit_completion_and_publication(self):
        def stop(prompt):
            with api.db() as conn:
                conn.execute("update calls set error_code='stopping' where id=?", (review_receipt._call.get()[1],))
            return verdict(prompt)
        self.reply = stop
        row, _result = self.execute()
        self.assertEqual(row["error_code"], "stopped")
        self.assertEqual(self.posts, [])

    def test_omitted_source_publishes_a_claude_review_note_with_incomplete_coverage(self):
        self.node["coverage"] = "incomplete"
        self.node["omitted_files"] = [{"path": "src/omitted.py", "reason": "capacity"}]
        row, _result = self.execute(units=6)
        self.assertTrue(self.launches)
        self.assertEqual(len(self.posts), 1)
        self.assertIn("--partial-note", self.posts[0][0])
        artifact = json.loads(row["artifact"])
        self.assertEqual(artifact["review_response"]["coverage"], "incomplete")
        self.assertTrue(any("src/omitted.py" in warning for warning in artifact["review_context_warnings"]))

    def test_unknown_publication_retains_first_publisher_without_another_claude_launch(self):
        self.lost_ack = True
        row, _result = self.execute(units=6)
        root = row["id"]
        self.assertEqual(row["error_code"], "review_submission_failed")
        response = json.loads(row["artifact"])["review_response"]
        self.review_state = {"repository": "o/r", "pull_number": 12, "head_sha": HEAD,
                             "review_context": response["context_sha"], "my_reviews": []}
        launches = len(self.launches)
        row, result = self.execute(resume=self.resume(root), units=6)
        self.assertIn("reconcile that Call", result["error"])
        self.assertEqual(len(self.launches), launches)
        self.assertEqual(self.progress(root)["publisher"], root)
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(self.review_reads, 1)

    def test_small_approval_keeps_ordinary_claude_output_limit_recovery(self):
        self.node = packet(1)
        self.reply = lambda _prompt: SimpleNamespace(returncode=1, stderr="", stdout=json.dumps(
            {"type": "result", "result": "output token maximum reached"}))
        recovery = CATALOG.review_model("pr_approve", CATALOG.behaviors["review_recovery"])
        seen = []
        def ask(_root, model, _system, _text, _schema, _watch, _timeout):
            seen.append(model.identity)
            return json.dumps({"action": "approve", "comments": [], "assessment": ASSESSMENT})
        with patch.dict(structured_review.ASK, {recovery.provider: ask}):
            row, _result = self.execute("pr_approve", units=6)
        self.assertEqual((row["status"], row["action"], row["recovery_model"]), ("completed", "approved", recovery.identity), row["error"])
        self.assertEqual(seen, [recovery.identity])
        self.assertNotIn("review_progress", json.loads(row["artifact"]))
        self.assertEqual(json.loads(row["artifact"])["review_response"]["model"], recovery.identity)
        self.assertEqual(len(self.posts), 1)

    def test_small_approval_keeps_governed_terminal_tools(self):
        self.node = packet(1)
        def approve(_prompt):
            command = self.launches[-1][1]
            rules = json.loads(command[command.index("--settings") + 1])["permissions"]["allow"]
            self.assertEqual(rules, pr_approve.allowed("https://github.com/o/r/pull/12", "reviewer", HEAD)
                             + [review_repository.INSPECTION_RULE])
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = self.github(["github-interface", "--approve-pr", "#12", "--repository", "o/r"])
            review_receipt.record(done.stdout)
            return "Completed the ordinary governed approval."
        self.reply = approve
        row, _result = self.execute("pr_approve", units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "approved"), row["error"])
        self.assertEqual(len(self.posts), 1)

    def test_small_structured_approvals_keep_their_pinned_repository(self):
        raw = json.dumps(packet(1))
        for model, round_number, cap, expected_tools in (
            ("gpt-6-astra-ultra", None, None, []),
            (MODEL.identity, 2, 2, [review_repository.INSPECTION_RULE]),
        ):
            with self.subTest(model=model):
                def select_small(*_args, **_kwargs):
                    continuation.ordinary_review()
                    return raw
                with continuation.request("primary", None, 6), \
                        patch.object(atoms, "packet", side_effect=select_small), \
                        patch.object(atoms, "last_reviewed_head", return_value=None), \
                        patch.object(review_repository, "prepare_current", return_value=nullcontext((self.repository, raw))) as prepare, \
                        patch.object(atoms, "run_agent", return_value="done") as run:
                    pr_approve.run(str(self.root), "https://github.com/o/r/pull/12", "reviewer", HEAD,
                                   model=model, capped=round_number is not None,
                                   review_round=round_number, review_cap=cap)
                prepare.assert_called_once()
                self.assertIs(run.call_args.kwargs["repository"], self.repository)
                self.assertEqual(run.call_args.args[3], expected_tools)
                self.assertIn(atoms.STRUCTURED_POLICY, run.call_args.args[2])

    def test_small_review_keeps_ordinary_governed_terminal_tools(self):
        self.node = packet(1)
        def review(_prompt):
            command = self.launches[-1][1]
            rules = json.loads(command[command.index("--settings") + 1])["permissions"]["allow"]
            self.assertEqual(rules, pr_review.allowed("https://github.com/o/r/pull/12", "reviewer", HEAD) + [review_repository.INSPECTION_RULE])
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = self.github(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            review_receipt.record(done.stdout)
            return "Completed the ordinary governed review."
        self.reply = review
        row, _result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), row["error"])
        self.assertNotIn("review_progress", json.loads(row["artifact"]))
        self.assertEqual(json.loads(row["artifact"])["review_response"]["model"], MODEL.identity)
        self.assertEqual(len(self.posts), 1)

    def test_ordinary_post_result_input_check_budget_failure_keeps_no_action_unpublished(self):
        from agent_interface.process_diagnostic import diagnostic_envelope
        self.node = packet(1)
        self.reply = lambda _prompt: "The provider finished without submitting a review."
        evidence = diagnostic_envelope(operation="fetch", phase="git", outcome="timed_out", timeout_seconds=1)
        with patch.object(atoms, "fresh_review_packet", side_effect=review_budget.ReviewLimitError(
                "Review reached its total time limit; needs attention", "review_budget_exhausted", evidence)):
            row, result = self.execute(units=6)
        self.assertEqual(len(self.launches), 1)
        self.assertEqual(self.posts, [])
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["error_code"], "review_contract_violation", result)
        artifact = json.loads(row["artifact"])
        monitor = artifact["review_input_monitor"]
        self.assertIn("ordinary review input check unavailable", monitor["active_reasons"])
        self.assertEqual(artifact["review_input_monitor_last_failure"]["outcome"], "timed_out")

    def test_ordinary_post_result_input_check_cannot_override_a_published_receipt(self):
        self.node = packet(1)
        def review(_prompt):
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = self.github(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            review_receipt.record(done.stdout)
            return "Completed the ordinary governed review."
        self.reply = review
        with patch.object(atoms, "fresh_review_packet", side_effect=review_budget.ReviewLimitError(
                "review budget exhausted", "review_budget_exhausted")) as check:
            row, _ = self.execute(units=6)
        check.assert_not_called()
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"))
        self.assertEqual(len(self.posts), 1)

    def test_ordinary_input_monitor_keeps_failure_evidence_after_recovery(self):
        from agent_interface.process_diagnostic import diagnostic_envelope
        self.node = packet(1)
        self.reply = lambda _prompt: "The provider finished without submitting a review."
        evidence = diagnostic_envelope(operation="fetch", phase="git", outcome="timed_out", timeout_seconds=1)
        class Watch:
            gate_path = str(self.root / "gate")
            receipt_path = str(self.root / "receipt")
            def __enter__(watch): return watch
            def __exit__(watch, *_args): pass
            def prepare_submission_input(watch, *_args, **_kwargs): pass
            def set_input_probe(watch, probe, **_kwargs): watch.probe = probe
            def run(watch, command, **kwargs):
                self.assertIsNone(watch.probe(1, self.github))
                self.assertIsNone(watch.probe(1, self.github))
                return self.launch(command, **kwargs)
        with patch.object(review_watch, "ReviewWatch", return_value=Watch()), \
                patch.object(atoms, "fresh_review_packet", side_effect=[
                    atoms.AgentPreflightError("git timed out", diagnostic=evidence), json.dumps(self.node), json.dumps(self.node)]):
            row, _ = self.execute(units=6)
        artifact = json.loads(row["artifact"])
        self.assertEqual(artifact["review_input_monitor_last_failure"]["outcome"], "timed_out")
        self.assertEqual(artifact["review_input_monitor"]["active_reasons"], [])
        self.assertEqual(self.posts, [])

    def test_small_single_pass_review_stops_when_inputs_move_before_submission(self):
        self.node = packet(1)
        (self.root / "gate").unlink()
        def changed(prompt):
            self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed during review"}}
            review_receipt.complete_response(ASSESSMENT, HEAD)
            rejected = subprocess.run(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            self.assertNotEqual(rejected.returncode, 0)
            return "The review could not be submitted because the input changed."
        self.reply = changed
        original = self.github
        def github(command, **kwargs):
            if command[1] in {"--reviewed-clean", "--approve-pr", "--request-changes"}:
                return SimpleNamespace(returncode=1, stdout="", stderr="error: retained review response differs from the current PR context")
            return original(command, **kwargs)
        with patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(units=6)
        self.assertEqual(row["status"], "failed")
        self.assertEqual(row["error_code"], "review_contract_violation", result)
        self.assertEqual(len(self.launches), 1)
        self.assertEqual(self.posts, [])
        self.assertIn("exactly one atomic", result["error"])

    def test_small_review_restarts_after_a_proven_stale_context_refusal(self):
        self.node = packet(1)
        original_packet = json.loads(json.dumps(self.node))
        (self.root / "gate").touch()
        original = self.github
        def github(command, **kwargs):
            if command[1] in {"--reviewed-clean", "--approve-pr", "--request-changes"} and len(self.launches) == 1:
                return SimpleNamespace(returncode=1, stdout="", stderr="error: retained review response differs from the current PR context")
            return original(command, **kwargs)
        def review(_prompt):
            if len(self.launches) == 1:
                self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed during review"}}
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = subprocess.run(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            if done.returncode == 0:
                review_receipt.record(done.stdout)
            return "Review attempt finished."
        self.reply = review
        with patch.object(subprocess, "run", side_effect=github), \
                patch.object(review_evidence, "read_clock", return_value=("test-boot", 0.0)):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual(len(self.launches), 2)
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(json.loads(row["artifact"])["review_evidence_gap"]["coverage"], "native_stream_unverified")
        with api.db() as conn:
            root = conn.execute("select root from ordinary_review_links where call_id=? and state='superseded'", (row["id"],)).fetchone()[0]
            evidence = review_evidence.inventory(conn, root, 0)
            self.assertEqual(evidence["coverage"], "native_stream_unverified")
            self.assertEqual(review_evidence.read_item(conn, root, 0, sequence=0)["packet"], original_packet)
            self.assertEqual(review_evidence.read_item(conn, root, 0, artifact=evidence["artifacts"][0]["id"])["assessment"], ASSESSMENT)
            old_hash = evidence["inputs"][0]["sha256"]
            limit = review_evidence.RETENTION_SECONDS
            review_evidence.expire(conn, now=evidence["superseded_at"] + limit - 1, clock=("test-boot", limit - 1))
            self.assertEqual(review_evidence.read_item(conn, root, 0, sequence=0)["packet"], original_packet)
            review_evidence.expire(conn, now=evidence["superseded_at"] + limit, clock=("test-boot", limit))
            expired = review_evidence.inventory(conn, root, 0)
            self.assertEqual(expired["inputs"][0]["sha256"], old_hash)
            self.assertFalse(expired["inputs"][0]["available"])
        output = io.StringIO()
        with patch.object(sys, "argv", ["agent-interface", "--list-ordinary-review-evidence", "--call-id", row["id"], "--limit", "1"]), \
                redirect_stdout(output):
            api._main()
        first = json.loads(output.getvalue())
        self.assertEqual((first["items"][0]["root"], first["items"][0]["state"]), (root, "superseded"))
        self.assertIsNotNone(first["next"])
        output = io.StringIO()
        with patch.object(sys, "argv", ["agent-interface", "--list-ordinary-review-evidence", "--call-id", row["id"],
                                        "--after", str(first["next"]), "--limit", "1"]), redirect_stdout(output):
            api._main()
        self.assertEqual(json.loads(output.getvalue())["items"][0]["state"], "active")

    def test_small_approval_restarts_after_a_proven_stale_context_refusal(self):
        self.node = packet(1)
        (self.root / "gate").touch()
        original = self.github
        def github(command, **kwargs):
            if command[1] == "--approve-pr" and len(self.launches) == 1:
                return SimpleNamespace(returncode=1, stdout="", stderr="retained review context changed")
            return original(command, **kwargs)
        def review(_prompt):
            if len(self.launches) == 1:
                self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed during approval"}}
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = subprocess.run(["github-interface", "--approve-pr", "#12", "--repository", "o/r"])
            if done.returncode == 0:
                review_receipt.record(done.stdout)
            return "Approval attempt finished."
        self.reply = review
        with patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(behavior="pr_approve", units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "approved"), result)
        self.assertEqual((len(self.launches), len(self.posts)), (2, 1))

    def test_small_review_does_not_restart_when_the_submission_is_uncertain(self):
        self.node = packet(1)
        (self.root / "gate").write_text("uncertain\n")
        def review(_prompt):
            self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed during review"}}
            review_receipt.complete_response(ASSESSMENT, HEAD)
            return "Review attempt finished."
        self.reply = review
        self.execute(units=6)
        self.assertEqual(len(self.launches), 1)
        self.assertEqual(self.posts, [])

    def test_small_review_does_not_restart_after_an_operator_stop(self):
        self.node = packet(1)
        (self.root / "gate").touch()
        def review(_prompt):
            self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed during review"}}
            review_receipt.complete_response(ASSESSMENT, HEAD)
            with api.db() as conn:
                conn.execute("update calls set error_code='stopping' where id=?", (review_receipt._call.get()[1],))
            return "Review attempt finished."
        self.reply = review
        self.execute(units=6)
        self.assertEqual(len(self.launches), 1)
        self.assertEqual(self.posts, [])

    def test_small_review_does_not_restart_from_another_pull_request(self):
        self.node = packet(1)
        (self.root / "gate").touch()
        def review(_prompt):
            self.node = {**self.node, "pull_number": 13,
                         "pull": {**self.node["pull"], "body": "changed on another pull"}}
            review_receipt.complete_response(ASSESSMENT, HEAD)
            return "Review attempt ended without a publication."
        self.reply = review
        row, _ = self.execute(units=6)
        self.assertEqual(row["status"], "failed")
        self.assertEqual((len(self.launches), len(self.posts)), (1, 0))

    def test_small_review_can_restart_as_a_larger_continuation(self):
        self.node = packet(1)
        (self.root / "gate").touch()
        original = self.github
        def github(command, **kwargs):
            if command[1] in {"--reviewed-clean", "--approve-pr", "--request-changes"} and len(self.launches) == 1:
                return SimpleNamespace(returncode=1, stdout="", stderr="error: retained review response differs from the current PR context")
            return original(command, **kwargs)
        def review(prompt):
            if len(self.launches) == 1:
                self.node = packet(9)
                review_receipt.complete_response(ASSESSMENT, HEAD)
                subprocess.run(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
                return "Review attempt finished."
            return verdict(prompt)
        self.reply = review
        with patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual(len(self.posts), 1)

    def test_small_review_can_restart_when_the_new_full_packet_exceeds_admission(self):
        self.node = packet(1)
        (self.root / "gate").touch()
        original = self.github
        def github(command, **kwargs):
            if command[1] == "--pr-review" and len(self.launches) and "--manifest-only" not in command:
                return SimpleNamespace(returncode=1, stdout="", stderr="error: review_packet_too_large: controlled")
            if command[1] == "--reviewed-clean" and len(self.launches) == 1:
                return SimpleNamespace(returncode=1, stdout="", stderr="retained review context changed")
            return original(command, **kwargs)
        def review(prompt):
            if len(self.launches) == 1:
                self.node = packet(9)
                review_receipt.complete_response(ASSESSMENT, HEAD)
                subprocess.run(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
                return "Review attempt finished."
            return verdict(prompt)
        self.reply = review
        with patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual(len(self.posts), 1)

    def test_completed_small_review_evidence_is_retired_after_resources_settle(self):
        self.node = packet(1)
        original = json.loads(json.dumps(self.node))
        def review(_prompt):
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = self.github(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            review_receipt.record(done.stdout)
            return "Review completed."
        self.reply = review
        row, _ = self.execute(units=6)
        self.assertEqual(row["status"], "completed")
        self.assertNotIn("review_evidence_gap", json.loads(row["artifact"]))
        with api.db() as conn:
            root = conn.execute("select root from ordinary_review_links where call_id=? and state='active'", (row["id"],)).fetchone()[0]
            self.assertEqual(review_evidence.pending_gap(conn)["root"], root)
            self.assertEqual(review_evidence.retire_ordinary(conn, now=100, clock=("test-boot", 0)), 1)
            self.assertIsNone(review_evidence.pending_gap(conn))
            self.assertEqual(review_evidence.read_item(conn, root, 0, sequence=0)["packet"], original)
            limit = review_evidence.RETENTION_SECONDS
            review_evidence.expire(conn, now=100 + limit, clock=("test-boot", limit))
            self.assertFalse(review_evidence.inventory(conn, root, 0)["inputs"][0]["available"])

    def test_evidence_capacity_failure_after_publication_keeps_the_receipt(self):
        from agent_interface.ordinary_review_evidence import OrdinaryEvidence
        self.node = packet(1)
        def review(_prompt):
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = self.github(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            review_receipt.record(done.stdout)
            return "Review completed."
        self.reply = review
        with patch.object(OrdinaryEvidence, "finish", side_effect=review_evidence.CapacityError("full")):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(json.loads(row["artifact"])["review_evidence_gap"]["coverage"], "incomplete")

    def test_evidence_capacity_failure_without_a_receipt_does_not_publish(self):
        from agent_interface.ordinary_review_evidence import OrdinaryEvidence
        self.node = packet(1)
        self.reply = lambda _prompt: "Review attempt ended without a publication."
        with patch.object(OrdinaryEvidence, "finish", side_effect=review_evidence.CapacityError("full")):
            row, _ = self.execute(units=6)
        self.assertEqual(row["status"], "failed")
        self.assertEqual(len(self.launches), 1)
        self.assertEqual(self.posts, [])

    def test_provider_failure_keeps_its_type_when_evidence_storage_fails(self):
        from agent_interface.ordinary_review_evidence import OrdinaryEvidence
        self.node = packet(1)
        self.reply = lambda _prompt: review_budget.ReviewLimitError("original provider failure", "review_recovery_failed")
        with patch.object(OrdinaryEvidence, "finish", side_effect=review_evidence.CapacityError("storage full")):
            row, _ = self.execute(units=6)
        self.assertEqual((row["status"], row["error_code"]), ("failed", "review_recovery_failed"))
        self.assertIn("original provider failure", row["error"])
        self.assertEqual(json.loads(row["artifact"])["review_evidence_gap"]["coverage"], "incomplete")
        self.assertEqual(self.posts, [])

    def test_interrupted_small_review_exposes_its_missing_native_stream(self):
        self.node = packet(1)
        def fail(_prompt):
            raise RuntimeError("controlled provider interruption")
        self.reply = fail
        row, _ = self.execute(units=6)
        self.assertEqual(row["status"], "failed")
        with api.db() as conn:
            root = conn.execute("select root from ordinary_review_links where call_id=? and state='active'", (row["id"],)).fetchone()[0]
            self.assertEqual(review_evidence.pending_gap(conn), {"root": root, "epoch": 0, "coverage": "incomplete"})
            self.assertEqual(review_evidence.retire_ordinary(conn, now=100, clock=("test-boot", 0)), 1)
            self.assertEqual(review_evidence.pending_gap(conn), {"root": root, "epoch": 0, "coverage": "incomplete"})

    def test_killed_call_retains_its_input_and_exposes_the_evidence_gap(self):
        self.node = packet(1)
        original = json.loads(json.dumps(self.node))
        self.reply = lambda _prompt: os.kill(os.getpid(), signal.SIGKILL)
        pid = os.fork()
        if pid == 0:
            try:
                self.execute(units=6, cleanup=False)
            finally:
                os._exit(1)
        _, status = os.waitpid(pid, 0)
        self.assertTrue(os.WIFSIGNALED(status))
        self.assertEqual(os.WTERMSIG(status), signal.SIGKILL)
        # This Mac fixture has no production namespace identity. Model the
        # supervisor's positive proof that the killed worker is gone.
        with patch.object(api.process_identity, "state", return_value="gone"):
            self.assertEqual(api.reap_interrupted(), 1)
        with api.db() as conn:
            row = conn.execute("select root from ordinary_review_links where state='active'").fetchone()
            self.assertIsNotNone(row)
            root = row[0]
            self.assertEqual(review_evidence.pending_gap(conn), {"root": root, "epoch": 0, "coverage": "incomplete"})
            self.assertEqual(review_evidence.read_item(conn, root, 0, sequence=0)["packet"], original)

    def test_small_review_restarts_for_fifty_four_sequential_changes(self):
        self.node = packet(1)
        original = self.github
        def github(command, **kwargs):
            if command[1] in {"--reviewed-clean", "--approve-pr", "--request-changes"} and len(self.launches) <= 54:
                return SimpleNamespace(returncode=1, stdout="", stderr="error: retained review response differs from the current PR context")
            return original(command, **kwargs)
        def review(_prompt):
            if len(self.launches) <= 54:
                change = len(self.launches)
                variant = change % 4
                if variant == 0:
                    self.node = {**self.node, "pull": {**self.node["pull"], "title": f"change {change}"}}
                elif variant == 1:
                    self.node = {**self.node, "pull": {**self.node["pull"], "body": f"change {change}"}}
                elif variant == 2:
                    self.node = {**self.node, "author_pr_comments": [{"id": change, "body": f"change {change}"}]}
                else:
                    self.node = {**self.node, "linked_issues": [{"number": change, "body": f"change {change}"}]}
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = subprocess.run(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            if done.returncode == 0:
                review_receipt.record(done.stdout)
            return "Review attempt finished."
        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None, prepare_submission_input=lambda *args, **kwargs: None,
                                               gate_path=str(gate), receipt_path=str(self.root / "receipt")))
        self.reply = review
        with patch.object(subprocess, "run", side_effect=github), patch.object(review_watch, "ReviewWatch", side_effect=watch):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(self.launches), len(self.posts)), (55, 1))
        with api.db() as conn:
            history = review_evidence.list_ordinary(conn, row["id"])
            self.assertEqual(len(history["items"]), 55)
            self.assertEqual(sum(item["state"] == "superseded" for item in history["items"]), 54)
            self.assertTrue(all(item["inputs"][0]["available"] for item in history["items"]))

    def test_ordinary_live_probes_restart_54_times_without_search_requests(self):
        self.node = packet(1)
        self.node["linked_issues"] = [{"number": 7, "updated_at": "same", "body": "https://github.com/o/r/pull/12"}]
        observed = []
        hint = SimpleNamespace(changed_issue_numbers=lambda: [7], acknowledge_reflected=lambda *_: True)
        def monitor(command, **kwargs):
            flag = "--provisional-packet" if "--provisional-packet" in command else "search"
            observed.append(flag)
            if flag == "--provisional-packet":
                value = json.loads(Path(command[command.index(flag) + 1]).read_text())
                self.assertEqual(value["force_issues"], [7])
            return self.github(command, **kwargs)
        def review(_prompt):
            if len(self.launches) > 54:
                review_receipt.complete_response(ASSESSMENT, HEAD)
                done = self.github(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
                review_receipt.record(done.stdout)
            return "Review attempt finished."
        self.reply = review
        class Watch:
            def __init__(watch):
                watch.gate_path = str(self.root / f"gate-{uuid4().hex}")
                Path(watch.gate_path).touch()
                watch.receipt_path = str(self.root / "receipt")
            def __enter__(watch): return watch
            def __exit__(watch, *_args): pass
            def prepare_submission_input(watch, *_args, **_kwargs): pass
            def set_input_probe(watch, probe, **_kwargs): watch.probe = probe
            def run(watch, command, **kwargs):
                done = self.launch(command, **kwargs)
                if len(self.launches) <= 54:
                    change = len(self.launches)
                    variant = change % 5
                    if variant == 0:
                        self.node = {**self.node, "pull": {**self.node["pull"], "title": f"title {change}"}}
                    elif variant == 1:
                        self.node = {**self.node, "pull": {**self.node["pull"], "body": f"body {change}"}}
                    elif variant == 2:
                        self.node = {**self.node, "author_pr_comments": [{"id": change, "body": f"comment {change}"}]}
                    elif variant == 3:
                        self.node = {**self.node, "linked_issues": [{"number": 7, "updated_at": "same",
                            "body": f"https://github.com/o/r/pull/12 issue {change}"}]}
                    else:
                        self.node = {**self.node, "review_threads": [{"root_comment_id": change, "body": f"thread {change}"}]}
                    token = continuation._input_hint.set(hint)
                    try:
                        fresh = watch.probe(10, monitor)
                    finally:
                        continuation._input_hint.reset(token)
                    self.assertIsNotNone(fresh)
                    Path(watch.gate_path).write_text("cancelled\n")
                    raise continuation.InputsChanged(fresh, gate_revoked=True, stdout=done.stdout)
                return done
        with patch.object(review_watch, "ReviewWatch", side_effect=lambda *_: Watch()):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(self.launches), len(self.posts)), (55, 1))
        self.assertEqual(observed, ["--provisional-packet"] * 54)

    def test_ordinary_unchanged_live_probe_does_not_restart(self):
        self.node = packet(1)
        observed = []
        def monitor(command, **kwargs):
            self.assertIn("--provisional-packet", command)
            value = json.loads(Path(command[command.index("--provisional-packet") + 1]).read_text())
            observed.append(value["force_issues"])
            return self.github(command, **kwargs)
        def review(_prompt):
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = self.github(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            review_receipt.record(done.stdout)
            return "Completed the ordinary governed review."
        self.reply = review
        class Watch:
            gate_path = str(self.root / "gate")
            receipt_path = str(self.root / "receipt")
            def __enter__(watch): return watch
            def __exit__(watch, *_args): pass
            def prepare_submission_input(watch, *_args, **_kwargs): pass
            def set_input_probe(watch, probe, **_kwargs): watch.probe = probe
            def run(watch, command, **kwargs):
                self.assertIsNone(watch.probe(10, monitor))
                return self.launch(command, **kwargs)
        with patch.object(review_watch, "ReviewWatch", return_value=Watch()):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((observed, len(self.launches), len(self.posts)), ([[]], 1, 1))

    def test_small_review_interrupts_a_live_provider_and_retains_its_partial_stream(self):
        self.node = packet(1)
        marker, posts, launches = self.root / "first-start", self.root / "fake-post", self.root / "launches"
        provider = self.root / "claude-fixture"
        provider.write_text(f'''#!{sys.executable}
import json, os, sys, time
from pathlib import Path
root=Path({str(self.root)!r})
with (root/"launches").open("a") as f:f.write("launch\\n")
if not (root/"first-start").exists():
    (root/"first-start").write_text("ready")
    print(json.dumps({{"type":"system","subtype":"init","fixture":"first start"}}),flush=True)
    time.sleep(10)
    sys.exit(1)
settings=json.loads(sys.argv[sys.argv.index("--settings")+1])
os.environ.update(settings["env"])
from agent_interface import review_receipt
review_receipt.complete_response({ASSESSMENT!r},{HEAD!r})
review_receipt.begin_submission("fixture",{HEAD!r})
(root/"fake-post").write_text("one simulated review")
Path(settings["env"]["AGENT_INTERFACE_REVIEW_RECEIPT"]).write_text(json.dumps(
    {{"review_id":91,"head_sha":{HEAD!r},"action":"reviewed_clean"}}))
print(json.dumps({{"type":"result","subtype":"success","is_error":False,"result":"done"}}),flush=True)
''')
        provider.chmod(0o755)
        changed = False
        def head(watch, _timeout):
            nonlocal changed
            if marker.exists() and not changed:
                self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed while provider runs"}}
                watch.context_moved = changed = True
            return None
        def facts(*args):
            if posts.exists() and not self.posts:
                self.posts.append((["--reviewed-clean"], "simulated"))
            return self.facts(*args)
        paths = [Path.cwd() / "caller" / name for name in ("agent_interface", "github_interface", "github_datastore")]
        with patch.dict(os.environ, {"CLAUDE_CLI": str(provider), "PYTHONPATH": os.pathsep.join(map(str, paths))}), \
                patch.object(review_watch, "ReviewWatch", REAL_WATCH), \
                patch.object(REAL_WATCH, "changed_head", autospec=True, side_effect=head), \
                patch.multiple(review_watch, POLL_SECONDS=.03, PROGRESS_SECONDS=.01, STOP_GRACE_SECONDS=.03), \
                patch.object(api, "review_facts", side_effect=facts):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual(len(launches.read_text().splitlines()), 2)
        self.assertEqual(len(self.posts), 1)
        with api.db() as conn:
            root = conn.execute("select root from ordinary_review_links where call_id=? and state='superseded'", (row["id"],)).fetchone()[0]
            history = review_evidence.read(conn, root, 0)
            self.assertEqual(history["coverage"], "incomplete")
            self.assertTrue(any("first start" in item["input"].get("text", "") for item in history["inputs"]))

    def test_small_managed_codex_review_restarts_when_the_inputs_change(self):
        self.node = packet(1)
        (self.root / "gate").touch()
        launches = []
        def ask(*args):
            launches.append(args[3])
            if len(launches) == 1:
                self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed during Codex review"}}
            if "Required evidence IDs for a terminal verdict:" in args[3]:
                return verdict(args[3])
            return json.dumps({"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})
        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                prepare_submission_input=lambda *args, **kwargs: None,
                gate_path=str(gate), receipt_path=str(self.root / "receipt")))
        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(self.posts)), (2, 1))
        with api.db() as conn:
            history = review_evidence.list_ordinary(conn, row["id"])
            self.assertEqual([item["state"] for item in history["items"]], ["superseded", "active"])

    def test_small_managed_codex_unchanged_review_stays_single_pass(self):
        self.node = packet(1)
        launches = []
        def ask(*args):
            launches.append(args[3])
            return json.dumps({"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})
        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(self.posts)), (1, 1))

    def test_structured_review_rechecks_inputs_after_position_remapping_before_post(self):
        self.node = packet(1)
        launches, remaps = [], []

        def ask(*args):
            launches.append(args[3])
            return json.dumps({"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})

        def remap(*_args):
            remaps.append(True)
            if len(remaps) == 1:
                self.node = {**self.node, "author_pr_comments": [{"id": 9, "body": "New review input"}]}

        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                prepare_submission_input=lambda *args, **kwargs: None,
                gate_path=str(gate), receipt_path=str(self.root / "receipt")))

        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(structured_review, "_validate_since_positions", side_effect=remap), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(remaps), len(self.posts)), (2, 2, 1))
        self.assertNotIn("New review input", launches[0])
        self.assertIn("New review input", launches[1])

    def test_structured_approval_rechecks_linked_issue_after_remapping(self):
        self.node = packet(1)
        launches, remaps = [], []

        def ask(*args):
            launches.append(args[3])
            return json.dumps({"action": "approve", "comments": [], "assessment": ASSESSMENT, "requests": []})

        def remap(*_args):
            remaps.append(True)
            if len(remaps) == 1:
                self.node = {**self.node, "linked_issues": [{"number": 11, "body": "New linked issue input"}]}

        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                prepare_submission_input=lambda *args, **kwargs: None,
                gate_path=str(gate), receipt_path=str(self.root / "receipt")))

        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(structured_review, "_validate_since_positions", side_effect=remap), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch):
            row, result = self.execute("pr_approve", units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "approved"), result)
        self.assertEqual((len(launches), len(remaps), len(self.posts)), (2, 2, 1))
        self.assertNotIn("New linked issue input", launches[0])
        self.assertIn("New linked issue input", launches[1])

    def test_remap_failure_restarts_when_review_inputs_changed(self):
        for count in (1, 9):
            with self.subTest(files=count):
                self.node = packet(count)
                self.posts.clear()
                case = self.root / f"remap-{count}"
                case.mkdir()
                launches, remaps = [], []

                def ask(*args):
                    launches.append(args[3])
                    return verdict(args[3]) if "Required evidence IDs for a terminal verdict:" in args[3] else json.dumps(
                        {"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})

                def remap(*_args):
                    remaps.append(True)
                    if len(remaps) == 1:
                        self.node = {**self.node, "author_pr_comments": [{"id": 9, "body": "Updated during remap"}]}
                        raise atoms.AgentPreflightError("positions changed during remap")

                def watch(*_args):
                    gate = self.root / f"gate-{uuid4().hex}"
                    gate.touch()
                    return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                        prepare_submission_input=lambda *args, **kwargs: None,
                        gate_path=str(gate), receipt_path=str(self.root / "receipt")))

                with patch.object(api, "DB", case / "calls.sqlite3"), patch.object(api, "RESPONSES", case / "responses"), \
                        patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                        patch.dict(structured_review.ASK, {"codex": ask}), \
                        patch.object(structured_review, "_validate_since_positions", side_effect=remap), \
                        patch.object(structured_review, "ReviewWatch", side_effect=watch):
                    api.init_db()
                    row, result = self.execute(units=32)
                self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
                self.assertEqual((len(remaps), len(self.posts)), (2, 1))
                self.assertTrue(any("Updated during remap" in prompt for prompt in launches))

    def test_capped_review_rechecks_inputs_after_remapping_before_followup(self):
        self.node = packet(1)
        launches, remaps, followup_after = [], [], []
        original = self.github

        def ask(*args):
            launches.append(args[3])
            return json.dumps({"action": "request_changes", "comments": [EARLY], "assessment": ASSESSMENT, "requests": []})

        def remap(*_args):
            remaps.append(True)
            if len(remaps) == 1:
                self.node = {**self.node, "author_pr_comments": [{"id": 9, "body": "Updated before followup"}]}

        def github(command, **kwargs):
            if command[1] == "--create-pr-linked-issue":
                followup_after.append(len(launches))
            return original(command, **kwargs)

        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                prepare_submission_input=lambda *args, **kwargs: None,
                gate_path=str(gate), receipt_path=str(self.root / "receipt")))

        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(structured_review, "_validate_since_positions", side_effect=remap), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch), \
                patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(capped=True, units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(remaps), len(self.posts), followup_after), (2, 2, 1, [2]))
        self.assertIn("Updated before followup", launches[1])

    def test_capped_review_rechecks_inputs_after_followup_before_review(self):
        self.node = packet(1)
        launches, following = [], []
        original = self.github

        def ask(*args):
            launches.append(args[3])
            return json.dumps({"action": "request_changes", "comments": [EARLY], "assessment": ASSESSMENT, "requests": []})

        def github(command, **kwargs):
            result = original(command, **kwargs)
            if command[1] == "--create-pr-linked-issue" and not following:
                following.append(True)
                self.node = {**self.node, "author_pr_comments": [{"id": 9, "body": "Updated after followup"}]}
            return result

        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                prepare_submission_input=lambda *args, **kwargs: None,
                gate_path=str(gate), receipt_path=str(self.root / "receipt")))

        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch), \
                patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(capped=True, units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(self.posts), len(self.followups)), (2, 1, 1))
        self.assertIn("Updated after followup", launches[1])

    def test_capped_review_does_not_restart_for_its_own_newly_indexed_issue(self):
        self.node = packet(1)
        launches = []
        original = self.github

        def ask(*args):
            launches.append(args[3])
            return json.dumps({"action": "request_changes", "comments": [EARLY], "assessment": ASSESSMENT, "requests": []})

        def github(command, **kwargs):
            result = original(command, **kwargs)
            if command[1] == "--create-pr-linked-issue":
                issue = json.loads(result.stdout)["issue"]
                self.node = {**self.node, "linked_issues": [{**issue, "score": 1.0}]}
            return result

        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(capped=True, units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(self.posts), len(self.followups)), (1, 1, 1))

    def test_capped_followup_with_lost_ack_is_reconciled_across_calls_without_duplicate(self):
        self.node = packet(1)
        original = self.github
        lost = False

        def ask(*_args):
            return json.dumps({"action": "request_changes", "comments": [EARLY], "assessment": ASSESSMENT, "requests": []})

        def github(command, **kwargs):
            nonlocal lost
            result = original(command, **kwargs)
            if command[1] == "--create-pr-linked-issue" and not lost:
                lost = True
                raise subprocess.TimeoutExpired(command, 10)
            return result

        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                prepare_submission_input=lambda *args, **kwargs: None,
                gate_path=str(gate), receipt_path=str(self.root / "receipt")))

        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch), \
                patch.object(subprocess, "run", side_effect=github):
            first, _ = self.execute(capped=True, units=6)
            self.assertEqual(first["status"], "failed")
            self.assertEqual((len(self.followups), len(self.posts)), (1, 0))
            different = {**self.followup_issues[13], "title": "A different follow-up"}
            self.node = {**self.node, "linked_issues": [different]}
            pending, _ = self.execute(capped=True, units=6)
            self.assertEqual(pending["status"], "failed")
            self.assertEqual((len(self.followups), len(self.posts)), (1, 0))
            self.node = {**self.node, "linked_issues": [self.followup_issues[13]]}
            second, result = self.execute(capped=True, units=6)
        self.assertEqual((second["status"], second["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(self.followups), len(self.posts)), (1, 1))

    def test_staged_capped_review_restarts_after_followup_when_inputs_move(self):
        self.node = packet(9)
        launches = []
        original = self.github
        moved = False

        def ask(*args):
            prompt = args[3]
            launches.append(prompt)
            source = supplied(prompt)
            findings = [EARLY] if "required_cross_unit_evidence" not in source and \
                       source["files"][0]["filename"] == EARLY["path"] else []
            return verdict(prompt, findings)

        def github(command, **kwargs):
            nonlocal moved
            result = original(command, **kwargs)
            if command[1] == "--create-pr-linked-issue" and not moved:
                moved = True
                self.node = {**self.node, "author_pr_comments": [{"id": 9, "body": "Changed after staged followup"}]}
            return result

        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                prepare_submission_input=lambda *args, **kwargs: None,
                gate_path=str(gate), receipt_path=str(self.root / "receipt")))

        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch), \
                patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(capped=True, units=32)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(self.followups), len(self.posts)), (1, 1))
        self.assertTrue(any("Changed after staged followup" in prompt for prompt in launches))

    def test_staged_capped_review_does_not_restart_for_its_own_indexed_issue(self):
        self.node = packet(9)
        launches = []
        original = self.github

        def ask(*args):
            prompt = args[3]
            launches.append(prompt)
            source = supplied(prompt)
            findings = [EARLY] if "required_cross_unit_evidence" not in source and \
                       source["files"][0]["filename"] == EARLY["path"] else []
            return verdict(prompt, findings)

        def github(command, **kwargs):
            result = original(command, **kwargs)
            if command[1] == "--create-pr-linked-issue":
                self.node = {**self.node, "linked_issues": [{**json.loads(result.stdout)["issue"], "score": 1.0}]}
            return result

        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(subprocess, "run", side_effect=github):
            row, result = self.execute(capped=True, units=32)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(self.followups), len(self.posts)), (3, 1, 1))

    def test_review_reuses_a_followup_edited_and_reviewed_after_creation(self):
        for count in (1, 9):
            with self.subTest(files=count):
                self.node = packet(count)
                self.posts.clear()
                self.followups.clear()
                self.followup_issues.clear()
                case = self.root / f"edited-followup-{count}"
                case.mkdir()
                launches = []
                original = self.github

                def ask(*args):
                    prompt = args[3]
                    launches.append(prompt)
                    if "Required evidence IDs for a terminal verdict:" in prompt:
                        source = supplied(prompt)
                        findings = [EARLY] if "required_cross_unit_evidence" not in source and \
                                   source["files"][0]["filename"] == EARLY["path"] else []
                        return verdict(prompt, findings)
                    return json.dumps({"action": "request_changes", "comments": [EARLY], "assessment": ASSESSMENT, "requests": []})

                def github(command, **kwargs):
                    result = original(command, **kwargs)
                    if command[1] == "--create-pr-linked-issue":
                        issue = {**self.followup_issues[13], "body": self.followup_issues[13]["body"] + "\nUser added context."}
                        self.followup_issues[13] = issue
                        self.node = {**self.node, "linked_issues": [issue]}
                    return result

                def watch(*_args):
                    gate = self.root / f"gate-{uuid4().hex}"
                    gate.touch()
                    return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None,
                        prepare_submission_input=lambda *args, **kwargs: None,
                        gate_path=str(gate), receipt_path=str(self.root / "receipt")))

                with patch.object(api, "DB", case / "calls.sqlite3"), patch.object(api, "RESPONSES", case / "responses"), \
                        patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                        patch.dict(structured_review.ASK, {"codex": ask}), \
                        patch.object(structured_review, "ReviewWatch", side_effect=watch), \
                        patch.object(subprocess, "run", side_effect=github):
                    api.init_db()
                    row, result = self.execute(capped=True, units=32)
                self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
                self.assertEqual((len(self.followups), len(self.posts)), (1, 1))
                self.assertTrue(any("User added context." in prompt for prompt in launches))

    def test_small_managed_codex_changed_review_does_not_publish_when_gate_is_uncertain(self):
        self.node = packet(1)
        (self.root / "gate").write_text("uncertain\n")
        launches = []
        def ask(*args):
            launches.append(args[3])
            self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed during Codex review"}}
            return json.dumps({"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})
        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}):
            row, _ = self.execute(units=6)
        self.assertEqual(row["status"], "failed")
        self.assertEqual((len(launches), len(self.posts)), (1, 0))

    def test_small_codex_review_restarts_after_a_proven_pre_post_refusal(self):
        self.node = packet(1)
        launches = []
        original = self.github
        def github(command, **kwargs):
            if command[1] == "--reviewed-clean" and len(launches) == 1:
                self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed at publication"}}
                return SimpleNamespace(returncode=1, stdout="", stderr="error: retained review response differs from the current PR context")
            return original(command, **kwargs)
        def ask(*args):
            launches.append(args[3])
            return json.dumps({"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})
        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None, prepare_submission_input=lambda *args, **kwargs: None,
                                               gate_path=str(gate), receipt_path=str(self.root / "receipt")))
        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), patch.object(subprocess, "run", side_effect=github), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(self.posts)), (2, 1))

    def test_small_codex_pre_post_refusal_does_not_retry_uncertain_publication(self):
        self.node = packet(1)
        launches = []
        original = self.github
        def github(command, **kwargs):
            if command[1] == "--reviewed-clean":
                self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed at publication"}}
                with api.db() as conn:
                    conn.execute("update calls set artifact=json_set(artifact,'$.github_failure',json(?)) where id=?",
                                 (json.dumps({"submission": "uncertain"}), review_receipt._call.get()[1]))
                return SimpleNamespace(returncode=1, stdout="", stderr="error: retained review response differs from the current PR context")
            return original(command, **kwargs)
        def ask(*args):
            launches.append(args[3])
            return json.dumps({"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})
        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None, prepare_submission_input=lambda *args, **kwargs: None,
                                               gate_path=str(gate), receipt_path=str(self.root / "receipt")))
        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), patch.object(subprocess, "run", side_effect=github), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch):
            row, _ = self.execute(units=6)
        self.assertEqual(row["status"], "failed")
        self.assertEqual((len(launches), len(self.posts)), (1, 0))

    def test_small_codex_review_stops_live_provider_and_retains_its_input(self):
        self.node = packet(1)
        marker = self.root / "codex-start"
        provider = self.root / "codex-fixture"
        provider.write_text(f'''#!{sys.executable}
import json, sys, time
from pathlib import Path
root=Path({str(self.root)!r})
with (root/"codex-launches").open("a") as f:f.write("launch\\n")
if not (root/"codex-start").exists():
    (root/"codex-start").write_text("ready")
    print(json.dumps({{"type":"thread.started","thread_id":"cce8aa12-e5df-4e6d-9aba-572609505d4b"}}),flush=True)
    time.sleep(10)
    sys.exit(1)
output=Path(sys.argv[sys.argv.index("--output-last-message")+1])
output.write_text(json.dumps({{"action":"reviewed_clean","comments":[],"assessment":{ASSESSMENT!r},"requests":[]}}))
print(json.dumps({{"type":"thread.started","thread_id":"cce8aa12-e5df-4e6d-9aba-572609505d4b"}}),flush=True)
print(json.dumps({{"type":"turn.completed"}}),flush=True)
''')
        provider.chmod(0o755)
        changed = False
        def head(watch, _timeout):
            nonlocal changed
            if marker.exists() and not changed:
                self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed during native Codex process"}}
                watch.context_moved = changed = True
            return None
        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(os.environ, {"CODEX_CLI": str(provider)}), \
                patch.object(structured_review, "ReviewWatch", REAL_WATCH), \
                patch.object(REAL_WATCH, "changed_head", autospec=True, side_effect=head), \
                patch.object(review_evidence, "read_clock", return_value=("test-boot", 0.0)), \
                patch.multiple(review_watch, POLL_SECONDS=.03, PROGRESS_SECONDS=.01, STOP_GRACE_SECONDS=.03):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len((self.root / "codex-launches").read_text().splitlines()), len(self.posts)), (2, 1))
        with api.db() as conn:
            root = conn.execute("select root from ordinary_review_links where call_id=? and state='superseded'", (row["id"],)).fetchone()[0]
            history = review_evidence.read(conn, root, 0)
            self.assertEqual(history["coverage"], "incomplete")
            self.assertTrue(any(item["input"].get("type") == "native_request" for item in history["inputs"]))
            self.assertTrue(any(item["input"].get("type") == "native_chunk" for item in history["inputs"]))
            changed_at = review_evidence.inventory(conn, root, 0)["superseded_at"]
            old_request = review_evidence.read_item(conn, root, 0, sequence=1)
            active = conn.execute("select root from ordinary_review_links where call_id=? and state='active'", (row["id"],)).fetchone()[0]
            self.assertEqual(review_evidence.coverage(conn, active, 0), "native_stream_recorded")
            request = review_evidence.read_item(conn, active, 0, sequence=1)
            self.assertEqual(request["type"], "request")
            self.assertIn("changed during native Codex process", request["prompt"])
            self.assertEqual(review_evidence.retire_ordinary(conn, now=changed_at + 1, clock=("test-boot", 1)), 1)
            limit = review_evidence.RETENTION_SECONDS
            review_evidence.expire(conn, now=changed_at + limit - 1, clock=("test-boot", limit - 1))
            self.assertEqual(review_evidence.read_item(conn, root, 0, sequence=1), old_request)
            self.assertEqual(review_evidence.read_item(conn, active, 0, sequence=1), request)
            review_evidence.expire(conn, now=changed_at + limit, clock=("test-boot", limit))
            self.assertFalse(review_evidence.inventory(conn, root, 0)["inputs"][1]["available"])
            self.assertEqual(review_evidence.read_item(conn, active, 0, sequence=1), request)
            review_evidence.expire(conn, now=changed_at + limit + 1, clock=("test-boot", limit + 1))
            retained = review_evidence.inventory(conn, active, 0)["inputs"][1]
            self.assertFalse(retained["available"])
            self.assertTrue(retained["sha256"])

    def test_other_managed_structured_providers_keep_single_pass_and_restart(self):
        models = ("grok-4.6-xhigh", "gemini-3.8-flash-high", "muse-spark-1.3-contributor-max")
        for identity in models:
            for behavior in ("pr_review", "pr_approve"):
                for moved in (False, True):
                    with self.subTest(model=identity, behavior=behavior, moved=moved):
                        self.node, self.posts = packet(1), []
                        launches = []
                        model = CATALOG.resolve(identity)
                        case = self.root / uuid4().hex
                        case.mkdir()
                        def ask(*args):
                            launches.append(args[3])
                            if moved and len(launches) == 1:
                                self.node = {**self.node, "pull": {**self.node["pull"], "body": "changed review input"}}
                            return json.dumps({"action": "approve" if behavior == "pr_approve" else "reviewed_clean",
                                               "comments": [], "assessment": ASSESSMENT, "requests": []})
                        def watch(*_args):
                            gate = self.root / f"gate-{uuid4().hex}"
                            gate.touch()
                            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None, prepare_submission_input=lambda *args, **kwargs: None,
                                                               gate_path=str(gate), receipt_path=str(self.root / "receipt")))
                        with patch.object(api, "DB", case / "calls.sqlite3"), patch.object(api, "RESPONSES", case / "responses"), \
                                patch.dict(globals(), {"MODEL": model}), patch.dict(structured_review.ASK, {model.provider: ask}), \
                                patch.object(structured_review, "ReviewWatch", side_effect=watch):
                            api.init_db()
                            row, result = self.execute(behavior=behavior, units=6)
                        self.assertEqual((row["status"], row["action"]),
                                         ("completed", "approved" if behavior == "pr_approve" else "reviewed_clean"), result)
                        self.assertEqual((len(launches), len(self.posts)), (2 if moved else 1, 1))

    def test_small_codex_review_restarts_for_fifty_four_sequential_changes(self):
        self.node = packet(1)
        launches = []
        def ask(*args):
            launches.append(args[3])
            if len(launches) <= 54:
                change = len(launches)
                if change % 2:
                    self.node = {**self.node, "author_pr_comments": [{"id": change, "body": f"change {change}"}]}
                else:
                    self.node = {**self.node, "pull": {**self.node["pull"], "body": f"change {change}"}}
            return json.dumps({"action": "reviewed_clean", "comments": [], "assessment": ASSESSMENT, "requests": []})
        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None, prepare_submission_input=lambda *args, **kwargs: None,
                                               gate_path=str(gate), receipt_path=str(self.root / "receipt")))
        with patch.dict(globals(), {"MODEL": CATALOG.resolve("gpt-6-astra-ultra")}), \
                patch.dict(structured_review.ASK, {"codex": ask}), \
                patch.object(structured_review, "ReviewWatch", side_effect=watch):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(launches), len(self.posts)), (55, 1))
        with api.db() as conn:
            history = review_evidence.list_ordinary(conn, row["id"])
            self.assertEqual(sum(item["state"] == "superseded" for item in history["items"]), 54)

    def test_changed_small_review_gets_fresh_time_after_expensive_prior_basis(self):
        self.node = packet(1)
        original = self.github
        def github(command, **kwargs):
            if command[1] in {"--reviewed-clean", "--approve-pr", "--request-changes"} and len(self.launches) <= 2:
                return SimpleNamespace(returncode=1, stdout="", stderr="error: retained review response differs from the current PR context")
            return original(command, **kwargs)
        def review(_prompt):
            if len(self.launches) <= 2:
                self.node = {**self.node, "pull": {**self.node["pull"], "body": f"change {len(self.launches)}"}}
                self.clock.now += 1380
            review_receipt.complete_response(ASSESSMENT, HEAD)
            done = subprocess.run(["github-interface", "--reviewed-clean", "#12", "--repository", "o/r"])
            if done.returncode == 0:
                review_receipt.record(done.stdout)
            return "Review attempt finished."
        def watch(*_args):
            gate = self.root / f"gate-{uuid4().hex}"
            gate.touch()
            return nullcontext(SimpleNamespace(run=self.launch, check_closed=lambda: None, prepare_submission_input=lambda *args, **kwargs: None,
                                               gate_path=str(gate), receipt_path=str(self.root / "receipt")))
        self.reply = review
        with patch.object(subprocess, "run", side_effect=github), patch.object(review_watch, "ReviewWatch", side_effect=watch):
            row, result = self.execute(units=6)
        self.assertEqual((row["status"], row["action"]), ("completed", "reviewed_clean"), result)
        self.assertEqual((len(self.launches), len(self.posts)), (3, 1))
