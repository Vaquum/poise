import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from agent_interface import atoms, bash_guard, claude_acl
from agent_interface.review_gate import submission_gate


def test_input_guard_keeps_unchanged_review_and_fails_closed_when_check_fails(tmp_path):
    head = "a" * 40
    packet = {"repository": "o/r", "pull_number": 12, "head_sha": head,
              "pull": {"title": "title", "body": "body", "base": {"sha": "b" * 40}}}
    gate_path = tmp_path / "gate"
    gate_path.touch()
    Path(str(gate_path) + ".basis").write_text(json.dumps({"packet": packet, "pwd": str(tmp_path),
        "pr": "https://github.com/o/r/pull/12", "actor": "bit-mis", "head": head}))
    with patch.dict(os.environ, {"AGENT_INTERFACE_REVIEW_INPUT_GUARD": "1"}), \
            submission_gate(str(gate_path)) as gate:
        with patch.object(atoms, "fresh_review_packet", return_value=json.dumps(packet)):
            assert bash_guard.guard_submission_inputs(gate, str(gate_path))
        with patch.object(atoms, "fresh_review_packet", side_effect=RuntimeError("unavailable")):
            try:
                bash_guard.guard_submission_inputs(gate, str(gate_path))
            except RuntimeError as error:
                assert str(error) == "unavailable"
            else:
                raise AssertionError("an unavailable input check allowed submission")
    assert gate_path.read_text() == ""
    assert not Path(str(gate_path) + ".changed").exists()


def test_publication_guard_fences_54_changed_inputs_using_the_integrated_check(tmp_path):
    head = "a" * 40
    packet = {"repository": "o/r", "pull_number": 12, "head_sha": head,
              "linked_issues": [{"number": 7, "body": "old"}],
              "pull": {"title": "title", "body": "body", "base": {"sha": "b" * 40}}}
    calls = []
    def fresh(*_args, **kwargs):
        calls.append((kwargs.get("publication_precheck"), kwargs.get("force_issues")))
        return json.dumps({**packet, "pull": {**packet["pull"], "body": f"change {len(calls)}"},
                           "_caller_publication_precheck": True})
    with patch.dict(os.environ, {"AGENT_INTERFACE_REVIEW_INPUT_GUARD": "1"}), \
            patch.object(atoms, "fresh_review_packet", side_effect=fresh):
        for index in range(54):
            path = tmp_path / f"gate-{index}"
            path.touch()
            Path(str(path) + ".basis").write_text(json.dumps({"packet": packet, "pwd": str(tmp_path),
                "pr": "https://github.com/o/r/pull/12", "actor": "bit-mis", "head": head}))
            with submission_gate(str(path)) as gate:
                assert bash_guard.guard_submission_inputs(gate, str(path)) is False
            assert path.read_text() == "cancelled\n"
            assert json.loads(Path(str(path) + ".changed").read_text())["pull"]["body"] == f"change {index + 1}"
    assert calls == [(True, [7])] * 54


class TestBashGuard(TestCase):
    def test_markdown_is_passed_as_literal_argv(self) -> None:
        head = "a" * 40
        body = '[{"body":"`name` and $(literal)"}]'
        command = (
            "github-interface --request-changes #68 --comments-json "
            f"'{body}' --expected-head {head} --token-user bit-mis"
        )
        pattern = (
            "github-interface --request-changes #68 --comments-json * "
            f"--expected-head {head} --token-user bit-mis"
        )

        with (
            patch.dict(os.environ, {"AGENT_INTERFACE_BASH_ALLOW": json.dumps([pattern])}),
            patch.object(sys, "argv", ["bash_guard.py", command]),
            patch.object(
                bash_guard.subprocess,
                "run",
                return_value=SimpleNamespace(returncode=0),
            ) as run,
        ):
            with self.assertRaises(SystemExit) as stopped:
                bash_guard.main()

        self.assertEqual(stopped.exception.code, 0)
        self.assertEqual(run.call_args.args[0][4], body)


class TestClaudeShellPrefix(TestCase):
    RULES = ["Bash(github-interface --review-context --requests-json *)"]

    def test_input_guard_is_forwarded_only_when_requested(self):
        active = json.loads(claude_acl.settings(self.RULES, review_input_guard=True))
        ordinary = json.loads(claude_acl.settings(self.RULES))
        self.assertEqual(active["env"]["AGENT_INTERFACE_REVIEW_INPUT_GUARD"], "1")
        self.assertNotIn("AGENT_INTERFACE_REVIEW_INPUT_GUARD", ordinary.get("env", {}))

    def test_uses_an_executable_guard_without_changing_it(self) -> None:
        # A read-only install: chmod by anyone but the owner fails.
        refused = PermissionError(1, "Operation not permitted")
        with (
            patch.object(claude_acl.os, "access", return_value=True),
            patch.object(claude_acl.Path, "chmod", side_effect=refused) as chmod,
        ):
            env = claude_acl.env(self.RULES)

        chmod.assert_not_called()
        self.assertTrue(env["CLAUDE_CODE_SHELL_PREFIX"].endswith("bash_guard.py"))
        self.assertEqual(json.loads(env["AGENT_INTERFACE_BASH_ALLOW"]), [self.RULES[0][5:-1]])

    def test_makes_a_guard_that_lost_its_executable_bit_executable(self) -> None:
        with (
            patch.object(claude_acl.os, "access", return_value=False),
            patch.object(claude_acl.Path, "stat", return_value=SimpleNamespace(st_mode=0o100644)),
            patch.object(claude_acl.Path, "chmod") as chmod,
        ):
            claude_acl.env(self.RULES)

        chmod.assert_called_once_with(0o100755)

    def test_sets_no_guard_without_bash_rules(self) -> None:
        with patch.object(claude_acl.Path, "chmod") as chmod:
            env = claude_acl.env(["Read"])

        chmod.assert_not_called()
        self.assertNotIn("CLAUDE_CODE_SHELL_PREFIX", env)
