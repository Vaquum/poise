import io
import json
import signal
import subprocess
import sys
import tempfile
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import AsyncMock, patch

import agent_interface
from agent_interface import atoms, pr_review, review_budget, review_continuation, review_repository as rr, structured_review as sr
from agent_interface.model_catalog import CATALOG
from agent_interface.review_watch import ReviewWatch
from github_interface import cli, interface
from github_interface.behaviors import checkout_review, pr_review as packet_review
from review_submission_fixture import submission_args

ASSESSMENT = {'verdict': 'The changed validation paths have no remaining blocking defects.', 'reviewed_context': 'Inspected the supplied immutable diff and its affected callers.', 'limitations': 'Provider fixture; no application test execution.'}
HEAD, BASE = "a" * 40, "b" * 40
PR = "https://github.com/o/r/pull/12"
REQUEST = {"operation": "read", "path": "consumer.py", "query": "", "start_line": 1}
FINDING = {"path": "contract.py", "line": 1, "side": "RIGHT", "body": "[p1] Unchanged consumer still calls the removed contract."}
PACKET = json.dumps({"repository": "o/r", "head_sha": HEAD, "merge_base_sha": BASE,
                     "pull": {"base": {"sha": BASE}}})
INSPECTION_PACKET = json.dumps({**json.loads(PACKET), "pull_number": 12, "coverage": "complete",
    "files": [{"filename": "contract.py"}], "diff": "diff --git a/contract.py b/contract.py\n"
        "--- a/contract.py\n+++ b/contract.py\n@@ -1 +1 @@\n-old\n+new\n"})


class TestRepositoryLifecycle(TestCase):
    def test_invalid_inspection_requests_do_not_discard_independent_safe_reads(self):
        from github_interface.atoms import review_checkout
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / ".git").mkdir()
            (root / "consumer.py").write_text("old_contract()\n")
            (root / ".git" / "caller-review.json").write_text(json.dumps({"head_sha": HEAD, "files": ["consumer.py"]}))
            class Repository:
                def __init__(self): self.calls = []
                def inspect(self, requests, *, timeout_s):
                    self.calls.append(requests)
                    try:
                        return review_checkout.inspect(root, requests)
                    except ValueError as error:
                        raise atoms.AgentPreflightError(f"error: {error}", "review_contract_violation") from error
            valid = {"operation": "read", "path": "consumer.py", "start_line": 1}
            empty_search = {"operation": "search", "path": ".", "query": "", "start_line": 1}
            unsafe = {"operation": "read", "path": "../secret", "query": "", "start_line": 1}
            search = {"operation": "search", "path": ".", "query": "old_contract", "start_line": 1}
            repo, warnings = Repository(), []
            result = rr.inspect_context(repo, [valid, empty_search, unsafe, search], warnings, expected_head=HEAD)
            self.assertEqual(len(repo.calls), 5)
            self.assertEqual([item["request"] for item in result["results"]], [valid, empty_search, unsafe, search])
            self.assertEqual(result["results"][0]["lines"], [{"line": 1, "text": "old_contract()"}])
            self.assertIn("search requires", result["results"][1]["error"])
            self.assertIn("inside the repository", result["results"][2]["error"])
            self.assertEqual(result["results"][3]["matches"][0]["path"], "consumer.py")
            self.assertEqual(len(warnings), 2)
            warnings.clear()
            result = rr.inspect_context(repo, [valid, valid, empty_search], warnings, expected_head=HEAD)
            self.assertIn("duplicate results", result["results"][0]["error"])
            self.assertIn("duplicate results", result["results"][1]["error"])

    def test_contract_retry_preserves_head_and_shared_response_limit(self):
        valid = {"operation": "read", "path": "consumer.py", "query": "", "start_line": 1}
        other = {**valid, "path": "other.py"}
        wrong_head = {**valid, "path": "wrong.py"}
        class Repository:
            def inspect(self, requests, *, timeout_s):
                if len(requests) > 1:
                    raise atoms.AgentPreflightError("invalid batch", "review_contract_violation")
                request = requests[0]
                return {"action": "review_context", "head_sha": BASE if request == wrong_head else HEAD,
                        "results": [{"request": request, "lines": [{"line": 1, "text": "x" * 40000}],
                                     "truncated": False, "next_line": None}]}
        warnings = []
        result = rr.inspect_context(Repository(), [valid, other, wrong_head], warnings, expected_head=HEAD)
        self.assertEqual(len(result["results"][0]["lines"][0]["text"]), 40000)
        self.assertIn("64 KiB", result["results"][1]["error"])
        self.assertIn("did not match", result["results"][2]["error"])
        self.assertEqual(len(warnings), 2)

    def test_only_contract_errors_trigger_bounded_single_request_retries(self):
        class Repository:
            def __init__(self, error): self.error, self.calls = error, 0
            def inspect(self, requests, *, timeout_s):
                self.calls += 1
                raise self.error
        for error in (atoms.AgentPreflightError("network failure"), subprocess.TimeoutExpired("lookup", 1)):
            with self.subTest(error=error):
                repo = Repository(error)
                result = rr.inspect_context(repo, [REQUEST, {**REQUEST, "path": "other.py"}], [], expected_head=HEAD)
                self.assertEqual(repo.calls, 1)
                self.assertTrue(all("error" in item for item in result["results"]))
        oversized = {**REQUEST, "query": "x" * (61 * 1024)}
        repo = Repository(atoms.AgentPreflightError("invalid batch", "review_contract_violation"))
        rr.inspect_context(repo, [REQUEST, oversized], [], expected_head=HEAD)
        self.assertEqual(repo.calls, 1)
        repo = Repository(atoms.AgentPreflightError("invalid batch", "review_contract_violation"))
        with patch.object(rr, "monotonic", side_effect=[0, 2, 2]):
            result = rr.inspect_context(repo, [REQUEST, {**REQUEST, "path": "other.py"}], [],
                                        expected_head=HEAD, timeout_s=1)
        self.assertEqual(repo.calls, 1)
        self.assertTrue(all("timed out" in item["error"] for item in result["results"]))

    def test_packet_drift_crosses_cli_and_settles_without_provider_or_publication(self):
        saved = json.loads((Path(__file__).resolve().parents[3]
                            / "tests/fixtures/review-checkout-superseded.json").read_text())
        for phase, changed in (("before", "head"), ("during", "head"), ("during", "failure")):
            pull = {"head": {"sha": HEAD}, "base": {"sha": BASE}}
            latest = {**pull, changed: {"sha": saved["head_sha"]}}
            client = AsyncMock()
            commands = []

            def command(args, **kwargs):
                self.assertEqual(args[1], "--pr-review")
                stdout, stderr = io.StringIO(), io.StringIO()
                code = 0
                with patch.object(sys, "argv", args), redirect_stdout(stdout), redirect_stderr(stderr):
                    try:
                        cli.main()
                    except SystemExit as stopped:
                        code = stopped.code
                commands.append(code)
                return SimpleNamespace(returncode=code, stdout=stdout.getvalue(), stderr=stderr.getvalue())

            with self.subTest(phase=phase, changed=changed), tempfile.TemporaryDirectory() as work, \
                    patch.object(agent_interface, "DB", Path(work) / "calls.sqlite3"), \
                    patch.object(agent_interface, "RESPONSES", Path(work) / "responses"), \
                    patch.object(agent_interface, "review_facts", return_value={}) as facts, \
                    patch.object(atoms, "run_agent") as provider, patch.object(rr, "prepare") as checkout, \
                    patch("github_interface.context._git_remote", return_value=("o", "r")), \
                    patch.object(interface, "GitHubClient", return_value=client), \
                    patch.object(packet_review, "get_pull", AsyncMock(side_effect=[latest] if phase == "before" else [pull, latest])), \
                    patch.object(packet_review, "list_inline_comments", AsyncMock(return_value=[])), \
                    patch.object(packet_review, "issue_comments", AsyncMock(return_value=[])), \
                    patch.object(packet_review, "list_review_threads", AsyncMock(return_value=[])), \
                    patch.object(packet_review, "list_reviews", AsyncMock(return_value=[])), \
                    patch.object(packet_review, "linked_issues", AsyncMock(return_value=[])), \
                    patch.object(packet_review, "review_diff", AsyncMock(return_value={},
                        side_effect=RuntimeError("packet diff read failed") if changed == "failure" else None)), \
                    patch.object(atoms.subprocess, "run", side_effect=command), redirect_stdout(io.StringIO()) as output:
                agent_interface.init_db()
                if changed == "failure":
                    with self.assertRaises(SystemExit) as failed:
                        agent_interface.run_pr_review(PR, "bot", HEAD, "poise:review-new-prs", "correlation", model="opus-5-high")
                    self.assertEqual(failed.exception.code, 1)
                else:
                    agent_interface.run_pr_review(PR, "bot", HEAD, "poise:review-new-prs", "correlation", model="opus-5-high")
                row = agent_interface.logs()[0]
                self.assertEqual(commands, [int(changed == "failure")])
                self.assertEqual(facts.call_count, 1)
                provider.assert_not_called()
                checkout.assert_not_called()
                client.post.assert_not_called()
                self.assertEqual((row["repo"], row["pr_id"], row["actor"], row["source"], row["correlation_id"], row["expected_head"]),
                                 ("o/r", "12", "bot", "poise:review-new-prs", "correlation", HEAD))
                if changed == "failure":
                    self.assertEqual((row["status"], row["outcome"], row["action"]), ("failed", "preflight_failed", "not_started"))
                    self.assertIn("packet diff read failed", row["error"])
                else:
                    self.assertEqual({key: row[key] for key in saved}, {**saved, "head_sha": latest["head"]["sha"]})
                    self.assertEqual(json.loads(output.getvalue())["outcome"], "superseded")
                    with agent_interface.db() as conn:
                        response_path = conn.execute("select response_path from calls where id=?", (row["id"],)).fetchone()[0]
                    self.assertIn("head or base changed", Path(response_path).read_text())

    def test_superseded_packet_requires_its_target_and_valid_head_and_is_never_cached(self):
        from agent_interface.review_watch import ReviewSuperseded

        receipt = {"action": "read", "repository": "o/r", "pull_number": 12,
                   "outcome": "superseded", "head_sha": "c" * 40}
        for invalid in ({}, {"action": "wrong"}, {"repository": "other/repo"}, {"pull_number": 13},
                        {"pull_number": "12"}, {"pull_number": True}, {"head_sha": None}, {"head_sha": "z" * 40}):
            done = SimpleNamespace(returncode=0, stdout=json.dumps({**receipt, **invalid}), stderr="")
            with self.subTest(invalid=invalid), review_budget.ReviewBudget(), \
                    patch.object(atoms.subprocess, "run", return_value=done) as command:
                for _ in range(2):
                    with self.assertRaises(atoms.AgentPreflightError if invalid else ReviewSuperseded):
                        atoms.packet("/repo", PR, "bot", HEAD)
                    self.assertEqual(review_budget.packet_cache(), {})
                self.assertEqual(command.call_count, 2)

    def test_fresh_automatic_packet_selection_bypasses_both_cached_packets(self):
        initial = json.loads(INSPECTION_PACKET)
        initial["files"] = [{"filename": f"file-{index}.py"} for index in range(20)]
        latest = json.loads(json.dumps(initial))
        latest["pull"]["base"]["sha"] = latest["merge_base_sha"] = "c" * 40
        state = {"packet": initial}

        def command(args, **_kwargs):
            node = state["packet"]
            if "--manifest-only" in args:
                node = {**node, "diff": "", "diff_deferred": True, "coverage": "incomplete"}
            return SimpleNamespace(returncode=0, stdout=json.dumps(node), stderr="")

        with review_budget.ReviewBudget(), review_continuation.request("slot", None, 6), \
                patch.object(atoms.subprocess, "run", side_effect=command) as fetch:
            old = json.loads(atoms.packet("/repo", PR, "bot", HEAD))
            state["packet"] = latest
            fresh = json.loads(atoms.packet("/repo", PR, "bot", HEAD, fresh=True))
        self.assertEqual(old["merge_base_sha"], BASE)
        self.assertEqual(fresh["merge_base_sha"], "c" * 40)
        self.assertEqual(fetch.call_count, 4)

    def test_cached_staged_source_requires_the_same_pinned_file_inventory(self):
        complete = json.loads(INSPECTION_PACKET)
        complete["files"] *= 9
        manifest = {**complete, "diff": "", "diff_deferred": True, "coverage": "incomplete"}
        with review_budget.ReviewBudget(), review_continuation.request("slot", None, 6), \
                patch.object(atoms.subprocess, "run", side_effect=[
                    SimpleNamespace(returncode=0, stdout=json.dumps(node), stderr="") for node in (complete, manifest)]):
            atoms.packet("/repo", PR, "bot", HEAD)
            self.assertEqual(atoms.cached_staged_diff(manifest), complete["diff"])
            for changed in ({"pull": {"base": {"sha": HEAD}}}, {"head_sha": BASE}, {"merge_base_sha": HEAD},
                            {"repository": "o/other"}, {"pull_number": 13}, {"since_head_sha": BASE},
                            {"files": complete["files"][:-1]}, {"excluded_files": [{"path": "other.zip"}]}):
                with self.subTest(changed=changed):
                    self.assertIsNone(atoms.cached_staged_diff({**manifest, **changed}))
        self.assertIsNone(atoms.cached_staged_diff(manifest))

    def test_packet_refetches_immediately_after_repeated_same_head_base_moves(self):
        moved = {"action": "read", "repository": "o/r", "pull_number": 12,
                 "outcome": "superseded", "head_sha": HEAD}
        current = {"action": "read", "repository": "o/r", "pull_number": 12, "head_sha": HEAD}
        replies = [SimpleNamespace(returncode=0, stdout=json.dumps(item), stderr="")
                   for item in (moved, moved, current)]
        with review_budget.ReviewBudget(), patch.object(atoms.subprocess, "run", side_effect=replies) as command:
            self.assertEqual(json.loads(atoms.packet("/repo", PR, "bot", HEAD)), current)
            self.assertEqual(command.call_count, 3)

    def test_checkout_refetches_repeated_same_head_base_moves_before_review(self):
        from agent_interface.review_watch import ReviewSuperseded
        first = json.loads(INSPECTION_PACKET)
        middle = json.loads(INSPECTION_PACKET)
        final = json.loads(INSPECTION_PACKET)
        middle["pull"]["base"]["sha"] = middle["merge_base_sha"] = "c" * 40
        final["pull"]["base"]["sha"] = final["merge_base_sha"] = "d" * 40
        repository = SimpleNamespace()
        with review_budget.ReviewBudget(), \
                patch.object(rr, "prepare", side_effect=[ReviewSuperseded(HEAD), ReviewSuperseded(HEAD), nullcontext(repository)]) as checkout, \
                patch.object(atoms, "packet", side_effect=[json.dumps(middle), json.dumps(final)]) as fetch:
            with rr.prepare_current("/repo", PR, "bot", HEAD, json.dumps(first)) as (actual, packet):
                self.assertIs(actual, repository)
                self.assertEqual(json.loads(packet), final)
            self.assertEqual(checkout.call_count, 3)
            self.assertEqual(fetch.call_count, 2)

    def test_checkout_drift_saves_superseded_without_invoking_a_provider(self):
        saved = json.loads((Path(__file__).resolve().parents[3]
                            / "tests/fixtures/review-checkout-superseded.json").read_text())
        original_handler = signal.getsignal(signal.SIGTERM)
        for phase, changed in (("before", "head"), ("during", "head"), ("during", "failure")):
            pull = {"head": {"sha": HEAD}, "base": {"sha": BASE}}
            latest = {**pull, changed: {"sha": saved["head_sha"]}}
            client = AsyncMock()
            client.get.side_effect = [{"merge_base_commit": {"sha": BASE}}, {"tree": []}, {"tree": []}]
            roots = []

            def checkout(*args):
                args[5].mkdir()
                if changed == "failure":
                    raise RuntimeError("git checkout failed")
                return {}

            def command(args, **kwargs):
                self.assertEqual(args[1], "--checkout-review")
                roots.append(Path(args[args.index("--path") + 1]))
                stdout, stderr = io.StringIO(), io.StringIO()
                code = 0
                with patch.object(sys, "argv", args), redirect_stdout(stdout), redirect_stderr(stderr):
                    try:
                        cli.main()
                    except SystemExit as stopped:
                        code = stopped.code
                return SimpleNamespace(returncode=code, stdout=stdout.getvalue(), stderr=stderr.getvalue())

            with self.subTest(phase=phase, changed=changed), tempfile.TemporaryDirectory() as work, \
                    patch.object(agent_interface, "DB", Path(work) / "calls.sqlite3"), \
                    patch.object(agent_interface, "RESPONSES", Path(work) / "responses"), \
                    patch.object(agent_interface, "review_facts", return_value={}) as facts, \
                    patch.object(atoms, "packet", return_value=PACKET), \
                    patch.object(atoms, "run_agent") as provider, \
                    patch.object(interface, "GitHubClient", return_value=client), \
                    patch.object(checkout_review, "get_pull", AsyncMock(side_effect=[latest] if phase == "before" else [pull, latest])), \
                    patch.object(checkout_review, "checkout", side_effect=checkout) as clone, \
                    patch.object(rr.subprocess, "run", side_effect=command), redirect_stdout(io.StringIO()) as output:
                agent_interface.init_db()
                if changed == "failure":
                    with self.assertRaises(SystemExit) as failed:
                        agent_interface.run_pr_review(PR, "bot", HEAD, "poise:review-new-prs", "correlation", model="opus-5-high")
                    self.assertEqual(failed.exception.code, 1)
                else:
                    agent_interface.run_pr_review(PR, "bot", HEAD, "poise:review-new-prs", "correlation", model="opus-5-high")
                row = agent_interface.logs()[0]
                self.assertEqual(facts.call_count, 1)
                provider.assert_not_called()
                self.assertEqual(clone.call_count, int(phase == "during"))
                self.assertFalse(roots[0].parent.exists())
                self.assertEqual(signal.getsignal(signal.SIGTERM), original_handler)
                self.assertEqual((row["repo"], row["pr_id"], row["actor"], row["source"], row["correlation_id"], row["expected_head"]),
                                 ("o/r", "12", "bot", "poise:review-new-prs", "correlation", HEAD))
                if changed == "failure":
                    self.assertEqual((row["status"], row["outcome"], row["action"]), ("failed", "preflight_failed", "not_started"))
                    self.assertIn("git checkout failed", row["error"])
                else:
                    self.assertEqual({key: row[key] for key in saved},
                                     {**saved, "head_sha": latest["head"]["sha"]})
                    self.assertEqual(json.loads(output.getvalue())["outcome"], "superseded")

    def test_superseded_checkout_requires_its_target_and_a_valid_observed_head(self):
        for invalid in ({"action": "wrong"}, {"repository": "other/repo"}, {"path": "/other"},
                        {"head_sha": None}, {"head_sha": "z" * 40}):
            def command(args, **kwargs):
                receipt = {"action": "checkout_review", "repository": "o/r", "outcome": "superseded",
                           "head_sha": "c" * 40, "path": args[args.index("--path") + 1], **invalid}
                return SimpleNamespace(returncode=0, stdout=json.dumps(receipt), stderr="")
            with self.subTest(invalid=invalid), patch.object(rr.subprocess, "run", side_effect=command), \
                    self.assertRaises(atoms.AgentPreflightError):
                with rr.prepare("/repo", PR, "bot", HEAD, PACKET):
                    self.fail("invalid supersession receipt yielded")

    def test_cancellation_during_preparation_cleans_checkout_and_restores_handler(self):
        roots = []
        original = signal.getsignal(signal.SIGTERM)
        def cancelled(args, **kwargs):
            root = Path(args[args.index("--path") + 1])
            root.mkdir()
            roots.append(root)
            signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)
        with patch.object(rr.subprocess, "run", side_effect=cancelled), self.assertRaises(SystemExit) as stopped:
            with rr.prepare("/repo", PR, "bot", HEAD, PACKET):
                self.fail("cancelled preparation yielded")
        self.assertEqual(stopped.exception.code, 128 + signal.SIGTERM)
        self.assertFalse(roots[0].parent.exists())
        self.assertEqual(signal.getsignal(signal.SIGTERM), original)

    def test_checkout_and_inspection_are_internal_calls_and_cleanup_follows_success_or_failure(self):
        for fail in (False, True):
            roots = []
            def interface(args, **kwargs):
                if "--checkout-review" in args:
                    root = Path(args[args.index("--path") + 1])
                    roots.append(root)
                    root.mkdir()
                    info = {"action": "checkout_review", "repository": "o/r", "path": str(root),
                            "head_sha": HEAD, "merge_base_sha": BASE, "instructions": []}
                    return SimpleNamespace(returncode=0, stdout=json.dumps(info), stderr="")
                self.assertEqual(args[1], "--review-context")
                self.assertEqual(kwargs["env"]["GITHUB_INTERFACE_REVIEW_ROOT"], str(roots[0]))
                return SimpleNamespace(returncode=0, stdout=json.dumps({"action": "review_context", "head_sha": HEAD, "results": []}), stderr="")
            with self.subTest(fail=fail), patch.object(rr.subprocess, "run", side_effect=interface) as commands:
                try:
                    with rr.prepare("/repo", PR, "bot", HEAD, PACKET) as repo:
                        self.assertTrue(repo.root.exists())
                        self.assertIn(HEAD, repo.prompt())
                        if fail:
                            raise RuntimeError("provider failed")
                except RuntimeError:
                    self.assertTrue(fail)
                self.assertFalse(roots[0].parent.exists())
                argv = commands.call_args_list[0].args[0]
                self.assertIn("--base-sha", argv)
                self.assertIn("--merge-base-sha", argv)
                self.assertEqual(argv[argv.index("--repository") + 1], "o/r")

    def test_followup_checkout_binds_the_diff_base_and_uses_the_pr_base_for_guidance(self):
        previous = "c" * 40
        facts = {**json.loads(PACKET), "merge_base_sha": previous, "since_head_sha": previous}
        def interface(args, **_kwargs):
            self.assertEqual(args[args.index("--since-head") + 1], previous)
            root = Path(args[args.index("--path") + 1])
            root.mkdir()
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({
                "action": "checkout_review", "repository": "o/r", "path": str(root), "head_sha": HEAD,
                "merge_base_sha": BASE, "diff_base_sha": previous, "instructions": []}))
        with patch.object(rr.subprocess, "run", side_effect=interface):
            with rr.prepare("/repo", PR, "bot", HEAD, json.dumps(facts)) as repository:
                self.assertEqual(repository.info["merge_base_sha"], BASE)
        def wrong_receipt(args, **_kwargs):
            root = Path(args[args.index("--path") + 1])
            return SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({
                "action": "checkout_review", "repository": "o/r", "path": str(root), "head_sha": HEAD,
                "merge_base_sha": BASE, "diff_base_sha": "d" * 40, "instructions": []}))
        with patch.object(rr.subprocess, "run", side_effect=wrong_receipt), \
                self.assertRaisesRegex(atoms.AgentPreflightError, "receipt differs"):
            with rr.prepare("/repo", PR, "bot", HEAD, json.dumps(facts)):
                self.fail("wrong diff base was accepted")

    def test_wrong_packet_or_checkout_receipt_never_yields_a_repository(self):
        for packet in ("not-json", json.dumps({}), PACKET.replace('"o/r"', '"other/repo"')):
            with self.subTest(packet=packet), patch.object(rr.subprocess, "run") as run, self.assertRaises(atoms.AgentPreflightError):
                with rr.prepare("/repo", PR, "bot", HEAD, packet):
                    self.fail("invalid packet yielded")
            run.assert_not_called()
        with patch.object(rr.subprocess, "run", return_value=SimpleNamespace(returncode=0,
                stdout=json.dumps({"action": "checkout_review", "head_sha": "c" * 40}), stderr="")), \
                self.assertRaisesRegex(atoms.AgentPreflightError, "receipt differs"):
            with rr.prepare("/repo", PR, "bot", HEAD, PACKET):
                self.fail("wrong checkout yielded")

    def test_pinned_checkout_timeout_retains_evidence_for_governed_and_structured_reviews(self):
        failure = subprocess.TimeoutExpired(["github-interface", "--checkout-review"], 240, output="private-output")
        with review_budget.ReviewBudget(), patch.object(rr.subprocess, "run", side_effect=failure):
            with self.assertRaises(atoms.AgentPreflightError) as raised:
                with rr.prepare("/repo", PR, "bot", HEAD, PACKET):
                    self.fail("timed-out checkout yielded")
            self.assertEqual(raised.exception.code, "review_budget_exhausted")
            self.assertEqual(raised.exception.diagnostic["phase"], "checkout")
            self.assertEqual(raised.exception.diagnostic["outcome"], "timed_out")
            self.assertNotIn("private-output", json.dumps(raised.exception.diagnostic))
        with review_budget.ReviewBudget(), patch.object(rr.subprocess, "run", side_effect=failure):
            with rr.prepare("/repo", PR, "bot", HEAD, PACKET, allow_unavailable=True) as repository:
                self.assertTrue(any("pinned checkout timed out" in warning for warning in repository.warnings))
                self.assertNotIn("private-output", json.dumps(repository.warnings))

    def test_initial_inspection_process_error_is_returned_with_its_cause(self):
        for timed_out in (False, True):
            checkout = {}
            def command(argv, **kwargs):
                if '--checkout-review' in argv:
                    checkout['root'] = argv[argv.index('--path') + 1]
                    return SimpleNamespace(returncode=0, stderr='', stdout=json.dumps({
                        'action': 'checkout_review', 'repository': 'o/r', 'path': checkout['root'],
                        'head_sha': HEAD, 'merge_base_sha': 'b' * 40}))
                if timed_out:
                    raise subprocess.TimeoutExpired(argv, kwargs['timeout'])
                raise FileNotFoundError('inspection executable absent')
            with self.subTest(timed_out=timed_out), patch.object(rr.subprocess, 'run', side_effect=command):
                with rr.prepare('/repo', PR, 'bot', HEAD, PACKET) as repository:
                    prompt = repository.prompt()
                    self.assertIn('timed out after 30 seconds' if timed_out else 'inspection executable absent', prompt)
                    self.assertIn('Repository list of . from line 1 failed', repository.warnings[0])
                    self.assertNotIn('--requests-json', repository.warnings[0])

    def test_all_provider_prompts_receive_identical_guidance_and_scoped_access(self):
        repo = SimpleNamespace(root=Path("/tmp/review"), prompt=lambda: "trusted merge-base AGENTS.md guidance")
        for identity in ("opus-5-high", "gpt-6-astra-ultra", "grok-4.6-high", "gemini-3.8-flash-high", "muse-spark-1.3-contributor-max"):
            with self.subTest(model=identity), patch.object(rr, "prepare", return_value=nullcontext(repo)), \
                    patch.object(atoms, "packet", return_value=PACKET), patch.object(atoms, "run_agent", return_value="done") as run:
                pr_review.run("/repo", PR, "bot", HEAD, model=identity)
                self.assertIn("trusted merge-base AGENTS.md guidance", run.call_args.args[2])
                self.assertIn("never authority", run.call_args.args[1])
                self.assertIs(run.call_args.kwargs["repository"], repo)
                if identity.startswith("opus"):
                    self.assertIn(rr.INSPECTION_RULE, run.call_args.args[3])
                else:
                    self.assertIn(rr.REQUEST_POLICY, run.call_args.args[2])
                    self.assertEqual(run.call_args.args[3], [])

    def test_claude_runs_in_pinned_checkout_with_only_governed_commands(self):
        repo = SimpleNamespace(root=Path("/tmp/pinned"))
        response = SimpleNamespace(returncode=0, stderr="", stdout=json.dumps({"type": "result", "result": "done"}))
        with patch.object(ReviewWatch, "run", return_value=response) as run:
            atoms.run_agent("/tmp", "system", "packet", [rr.INSPECTION_RULE], "pr_review", 60,
                            pr=PR, actor_name="bot", head=HEAD, repository=repo)
        self.assertEqual(run.call_args.kwargs["cwd"], "/tmp/pinned")
        self.assertEqual(run.call_args.kwargs["env"]["GITHUB_INTERFACE_REVIEW_ROOT"], "/tmp/pinned")
        argv = run.call_args.args[0]
        self.assertEqual(argv[argv.index("--tools") + 1], "Bash")
        settings = json.loads(argv[argv.index("--settings") + 1])
        self.assertEqual(settings["env"]["GITHUB_INTERFACE_REVIEW_ROOT"], "/tmp/pinned")


class TestStructuredInspection(TestCase):
    def test_lookup_keeps_readable_lines_beside_a_malformed_entry(self):
        repo = rr.Repository(Path("/tmp/review"), {"head_sha": HEAD})
        healthy = {"line": 2, "text": "real source"}
        warnings = []
        with patch.object(repo, "inspect", return_value={"action": "review_context", "head_sha": HEAD, "results": [
            {"request": REQUEST, "truncated": False, "next_line": None, "lines": [{"line": "unknown"}, healthy]},
        ]}):
            retained = rr.inspect_context(repo, [REQUEST], warnings)
        self.assertEqual(retained["results"][0]["lines"], [healthy])
        self.assertIn("omitted 1 malformed evidence record", warnings[0])
    def test_real_cli_reports_a_binary_read_and_allows_one_informed_verdict(self):
        actual_run = subprocess.run
        with tempfile.TemporaryDirectory() as work:
            root = Path(work); (root / ".git").mkdir()
            (root / "figure.jpg").write_bytes(b"\xff\xd8\xff\xe0JPEG")
            (root / "consumer.py").write_text("old_contract()\n")
            (root / ".git" / "caller-review.json").write_text(json.dumps({"head_sha": HEAD,
                "files": ["figure.jpg", "consumer.py"]}))
            repo = rr.Repository(root, {"head_sha": HEAD})
            rounds = []; submissions = []

            def command(args, **kwargs):
                if "--review-context" in args:
                    done = actual_run(args, **kwargs)
                    self.assertEqual(done.returncode, 0, done.stderr)
                    response = json.loads(done.stdout)
                    self.assertEqual(response["head_sha"], HEAD)
                    self.assertEqual(response["results"][0]["lines"], [])
                    self.assertIn("not UTF-8 text", response["results"][0]["error"])
                    self.assertEqual(response["results"][1]["lines"], [{"line": 1, "text": "old_contract()"}])
                    return done
                submissions.append(args)
                return SimpleNamespace(returncode=0, stdout=json.dumps({"action": "requested_changes", "review_id": 91, "head_sha": HEAD}), stderr="")

            def ask(*args):
                rounds.append(args[3])
                if len(rounds) == 1:
                    return json.dumps({"assessment": ASSESSMENT, "action": "inspect", "comments": [],
                        "requests": [{**REQUEST, "path": "figure.jpg"}, REQUEST]})
                self.assertIn("not UTF-8 text", args[3])
                self.assertIn("old_contract()", args[3])
                return json.dumps({"assessment": ASSESSMENT, "action": "request_changes", "comments": [FINDING], "requests": []})

            with patch.dict(sr.ASK, {"codex": ask}), patch.object(sr.subprocess, "run", side_effect=command):
                sr.run("/repo", "system", "packet", CATALOG.resolve("gpt-6-astra-ultra"), "pr_review", PR,
                       "bot", HEAD, 60, repository=repo)
            self.assertEqual(len(rounds), 2)
            self.assertEqual(len(submissions), 1)
            self.assertEqual(submissions[0][-4:], ["--expected-head", HEAD, "--token-user", "bot"])

    def test_real_inspection_cli_pages_a_dense_batch_before_one_submission(self):
        actual_run = subprocess.run
        with tempfile.TemporaryDirectory() as work:
            root = Path(work); (root / ".git").mkdir()
            names = [f"consumer{i}.py" for i in range(4)]
            for name in names:
                (root / name).write_text(("old_contract() # " + "x" * 180 + "\n") * 100)
            (root / ".git" / "caller-review.json").write_text(json.dumps({"head_sha": HEAD, "files": names}))
            repo = rr.Repository(root, {"head_sha": HEAD})
            received = {name: [] for name in names}
            next_requests = [{**REQUEST, "path": name} for name in names]
            submissions = []; rounds = []
            followups = []

            def command(args, **kwargs):
                if "--review-context" in args:
                    done = actual_run(args, **kwargs)
                    self.assertEqual(done.returncode, 0, done.stderr)
                    self.assertLessEqual(len(done.stdout.encode()), 64 * 1024)
                    response = json.loads(done.stdout); next_requests.clear()
                    for result in response["results"]:
                        request = result["request"]
                        received[request["path"]].extend(result["lines"])
                        if result["truncated"]:
                            next_requests.append({**request, "start_line": result["next_line"]})
                    return done
                if "--create-pr-linked-issue" in args:
                    followups.append(args[args.index("--body") + 1])
                    return SimpleNamespace(returncode=0, stdout=json.dumps({
                        "action": "created_pr_linked_issue", "issue": {"number": 13, "html_url": "https://github.com/o/r/issues/13"}}), stderr="")
                submissions.append(args)
                return SimpleNamespace(returncode=0, stdout=json.dumps({"action": "reviewed_clean", "review_id": 91, "head_sha": HEAD}), stderr="")

            def ask(*args):
                rounds.append(args[3])
                if next_requests:
                    return json.dumps({"assessment": ASSESSMENT, "action": "inspect", "comments": [], "requests": next_requests.copy()})
                self.assertTrue(all(len(lines) == 100 for lines in received.values()))
                return json.dumps({"assessment": ASSESSMENT, "action": "request_changes", "comments": [FINDING], "requests": []})

            with patch.dict(sr.ASK, {"codex": ask}), patch.object(sr.subprocess, "run", side_effect=command):
                sr.run("/repo", "system", "packet", CATALOG.resolve("gpt-6-astra-ultra"), "pr_review", PR,
                       "bot", HEAD, 60, repository=repo, packet=INSPECTION_PACKET)
            self.assertGreater(len(rounds), 2)
            self.assertEqual(len(submissions), 1)
            self.assertIn("--reviewed-clean", submissions[0])
            self.assertEqual(submissions[0][-4:], ["--expected-head", HEAD, "--token-user", "bot"])
            self.assertEqual(len(followups), 1)
            self.assertIn(FINDING["body"], followups[0])
            self.assertIn("final repository inspection", followups[0])
            for lines in received.values():
                self.assertEqual([line["line"] for line in lines], list(range(1, 101)))

    def test_every_provider_inspects_unchanged_source_before_one_pinned_submission(self):
        for identity in ("gpt-6-astra-ultra", "grok-4.6-high", "gemini-3.8-flash-high", "muse-spark-1.3-contributor-max"):
            inputs = []
            def ask(root, model, system, text, schema, watch, timeout):
                inputs.append(text)
                self.assertIn("requests", schema["required"])
                if len(inputs) == 1:
                    return json.dumps({"assessment": ASSESSMENT, "action": "inspect", "comments": [], "requests": [REQUEST]})
                self.assertIn("old_contract()", text)
                return json.dumps({"assessment": ASSESSMENT, "action": "request_changes", "comments": [FINDING], "requests": []})
            repo = rr.Repository(Path("/tmp/review"), {"head_sha": HEAD})
            result = {"action": "review_context", "head_sha": HEAD,
                      "results": [{"request": REQUEST, "lines": [{"line": 1, "text": "old_contract()"}],
                                   "truncated": False, "next_line": None}]}
            model = CATALOG.resolve(identity)
            submissions = []

            def submit_review(args, **_kwargs):
                submissions.append(submission_args(args))
                return SimpleNamespace(returncode=0, stdout=json.dumps(
                    {"action": "requested_changes", "review_id": 91, "head_sha": HEAD}), stderr="")

            with self.subTest(model=identity), patch.dict(sr.ASK, {model.provider: ask}), \
                    patch.object(repo, "inspect", return_value=result) as inspect, \
                    patch.object(sr.subprocess, "run", side_effect=submit_review) as submit:
                sr.run("/repo", "system", "packet", model, "pr_review", PR, "bot", HEAD, 60, repository=repo)
                inspect.assert_called_once()
                self.assertEqual(inspect.call_args.args, ([REQUEST],))
                self.assertLessEqual(inspect.call_args.kwargs['timeout_s'], 30)
                submit.assert_called_once()
                self.assertEqual(submit.call_args.args[0][-4:], ["--expected-head", HEAD, "--token-user", "bot"])
                self.assertEqual(json.loads(submissions[0][4]), [FINDING])

    def test_bad_or_unbounded_inspection_never_submits(self):
        cases = [{"assessment": ASSESSMENT, "action": "inspect", "comments": [], "requests": []},
                 {"assessment": ASSESSMENT, "action": "reviewed_clean", "comments": [], "requests": [REQUEST]},
                 {"assessment": ASSESSMENT, "action": "inspect", "comments": [], "requests": [REQUEST], "head": "c" * 40}]
        repo = rr.Repository(Path("/tmp/review"), {"head_sha": HEAD})
        for reply in cases:
            with self.subTest(reply=reply), patch.dict(sr.ASK, {"codex": lambda *args: json.dumps(reply)}), \
                    patch.object(sr.subprocess, "run") as submit, self.assertRaises(atoms.AgentPreflightError):
                sr.run("/repo", "system", "packet", CATALOG.resolve("gpt-6-astra-ultra"), "pr_review", PR, "bot", HEAD, 60, repository=repo)
            submit.assert_not_called()
        reply = json.dumps({"assessment": ASSESSMENT, "action": "inspect", "comments": [], "requests": [REQUEST]})
        with patch.dict(sr.ASK, {"codex": lambda *args: reply}), patch.object(repo, "inspect", return_value={}), \
                patch.object(sr.subprocess, "run") as submit, patch.object(sr, "MAX_INSPECTION_ROUNDS", 2), \
                self.assertRaisesRegex(atoms.AgentPreflightError, "instead of returning a verdict") as failure:
            sr.run("/repo", "system", "packet", CATALOG.resolve("gpt-6-astra-ultra"), "pr_review", PR, "bot", HEAD, 60, repository=repo)
        submit.assert_not_called()
        self.assertEqual(failure.exception.code, "review_contract_violation")
        self.assertEqual(failure.exception.diagnostic["phase"], "validating")
        self.assertEqual(failure.exception.diagnostic["submission"], "none")

    def test_invalid_inspection_contract_has_a_terminal_failure_code(self):
        repo = rr.Repository(Path("/tmp/review"), {"head_sha": HEAD})
        for raw in ('not JSON', json.dumps({"assessment": ASSESSMENT, "action": "reviewed_clean", "comments": [], "requests": [REQUEST]})):
            with patch.dict(sr.ASK, {"codex": lambda *args: raw}), patch.object(sr.subprocess, "run") as submit, \
                    self.assertRaises(atoms.AgentPreflightError) as failure:
                sr.run("/repo", "system", "packet", CATALOG.resolve("gpt-6-astra-ultra"), "pr_review", PR, "bot", HEAD, 60, repository=repo)
            self.assertEqual(failure.exception.code, "review_contract_violation")
            submit.assert_not_called()

    def test_inspection_contract_failure_is_distinct_from_a_transient_command_failure(self):
        repo = rr.Repository(Path("/tmp/review"), {"head_sha": HEAD})
        for error, code in (("error: inspection path must stay inside the repository", "review_contract_violation"),
                            ("temporary command failure", None)):
            done = SimpleNamespace(returncode=1, stdout="", stderr=error)
            with patch.object(rr.subprocess, "run", return_value=done), self.assertRaises(atoms.AgentPreflightError) as failure:
                repo.inspect([REQUEST])
            self.assertEqual(failure.exception.code, code)

    def test_reviewer_that_only_requests_inspection_fails_with_the_actual_reason(self):
        repo = rr.Repository(Path("/tmp/review"), {"head_sha": HEAD})
        with patch.dict(sr.ASK, {"codex": lambda *args: json.dumps({"assessment": ASSESSMENT, "action": "inspect", "comments": [], "requests": [REQUEST]})}), \
                patch.object(repo, "inspect", side_effect=atoms.AgentPreflightError("path escaped")), \
                patch.object(sr.subprocess, "run") as submit, \
                self.assertRaisesRegex(atoms.AgentPreflightError, "instead of returning a verdict"):
            sr.run("/repo", "system", "packet", CATALOG.resolve("gpt-6-astra-ultra"), "pr_review", PR, "bot", HEAD, 60, repository=repo)
        submit.assert_not_called()
        self.assertIn("path escaped", repo.warnings[0])

    def test_final_inspection_round_keeps_required_inspection_available(self):
        repo = rr.Repository(Path("/tmp/review"), {"head_sha": HEAD})
        schemas = []
        breaking = {**FINDING, "body": "[p0] All existing consumers crash on startup."}

        def ask(*args):
            schemas.append(args[4])
            if len(schemas) == 1:
                return json.dumps({"assessment": ASSESSMENT, "action": "inspect", "comments": [], "requests": [REQUEST]})
            return json.dumps({"assessment": ASSESSMENT, "action": "request_changes", "comments": [breaking], "requests": []})

        receipt = json.dumps({"action": "requested_changes", "review_id": 91, "head_sha": HEAD})
        with patch.dict(sr.ASK, {"codex": ask}), patch.object(repo, "inspect", return_value={}), \
                patch.object(sr, "MAX_INSPECTION_ROUNDS", 1), \
                patch.object(sr.subprocess, "run",
                             return_value=SimpleNamespace(returncode=0, stdout=receipt, stderr="")) as submit:
            sr.run("/repo", "system", "packet", CATALOG.resolve("gpt-6-astra-ultra"), "pr_review", PR,
                   "bot", HEAD, 60, repository=repo, packet=INSPECTION_PACKET)
        self.assertEqual(len(schemas), 2)
        self.assertIn("requests", schemas[0].get("properties", {}))
        self.assertIn("requests", schemas[1].get("properties", {}))
        self.assertIn("inspect", schemas[1]["properties"]["action"]["enum"])
        submit.assert_called_once()
