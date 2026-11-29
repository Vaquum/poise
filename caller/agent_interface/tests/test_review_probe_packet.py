import json
import os
from pathlib import Path
from subprocess import CompletedProcess
import sqlite3

from agent_interface import atoms


def test_only_provisional_probe_receives_private_prior_inputs(tmp_path, monkeypatch):
    head = "a" * 40
    pr = "https://github.com/o/r/pull/1"
    original = {"repository": "o/r", "pull_number": 1, "head_sha": head,
                "linked_issues": [{"number": 7, "body": "retained"}]}
    seen = []
    monkeypatch.setattr(atoms.review_budget, "timeout", lambda *args, **kwargs: 30)

    def runner(args, **kwargs):
        for flag in ("--provisional-packet", "--verified-issues", "--publication-basis"):
            if flag not in args:
                continue
            path = Path(args[args.index(flag) + 1])
            assert os.stat(path).st_mode & 0o777 == 0o600
            expected = ({"packet": original, "force_issues": [7]} if flag != "--verified-issues"
                        else original["linked_issues"])
            assert json.loads(path.read_text()) == expected
            seen.append((flag, path))
        return CompletedProcess(args, 0, json.dumps(original), "")

    packet = json.dumps(original)
    assert json.loads(atoms.fresh_review_packet(str(tmp_path), pr, "reviewer", head, packet,
                                                 command_runner=runner, provisional=True, force_issues=[7])) == original
    assert len(seen) == 1 and seen[0][0] == "--provisional-packet" and not seen[0][1].exists()
    atoms.fresh_review_packet(str(tmp_path), pr, "reviewer", head, packet, command_runner=runner)
    assert len(seen) == 2 and seen[1][0] == "--verified-issues" and not seen[1][1].exists()
    atoms.fresh_review_packet(str(tmp_path), pr, "reviewer", head, packet, command_runner=runner,
                              publication_precheck=True, force_issues=[7])
    assert len(seen) == 3 and seen[2][0] == "--publication-basis" and not seen[2][1].exists()


def test_publication_fallback_is_retained_for_the_running_call_without_raw_stderr(tmp_path, monkeypatch):
    head, call = "a" * 40, "b" * 32
    original = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": []}
    database = tmp_path / "calls.sqlite"
    with sqlite3.connect(database) as conn:
        conn.execute("create table calls(id text, status text, behavior text, artifact text)")
        conn.execute("insert into calls values(?, 'running', 'pr_review', '{}')", (call,))
    monkeypatch.setenv("AGENT_INTERFACE_RECEIPT_DB", str(database))
    monkeypatch.setenv("AGENT_INTERFACE_RECEIPT_CALL", call)
    monkeypatch.setattr(atoms.review_budget, "timeout", lambda *args, **kwargs: 30)
    def runner(args, **kwargs):
        return CompletedProcess(args, 0, json.dumps(original),
                                "private content\npublication_precheck_degraded: RuntimeError\n")
    result = atoms.fresh_review_packet(str(tmp_path), "https://github.com/o/r/pull/1", "reviewer", head,
                                       json.dumps(original), command_runner=runner, publication_precheck=True)
    assert json.loads(result) == original
    with sqlite3.connect(database) as conn:
        evidence = json.loads(conn.execute("select artifact from calls where id=?", (call,)).fetchone()[0])
    saved = evidence["review_publication_precheck_last_failure"]
    assert saved["message"] == "provisional_read_failed: RuntimeError"
    assert "private content" not in json.dumps(saved)


def test_excess_issue_hints_skip_precheck_and_leave_evidence(monkeypatch):
    from agent_interface import progress, review_continuation
    from unittest.mock import Mock
    hint = Mock()
    hint.unavailable = False
    hint.changed_issue_numbers.return_value = list(range(1, 102))
    token = review_continuation._input_hint.set(hint)
    failures = []
    monkeypatch.setattr(progress, "publication_precheck_failure", failures.append)
    try:
        assert atoms.publication_issue_hints({"linked_issues": []}) is None
    finally:
        review_continuation._input_hint.reset(token)
    assert failures == ["too_many_issue_hints"]


def test_publication_check_keeps_full_verification_for_own_followup_and_resume(monkeypatch):
    from agent_interface import review_continuation
    head = "a" * 40
    packet = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": [],
              "diff_deferred": True}
    calls = []
    monkeypatch.setattr(atoms, "fresh_review_packet", lambda *args, **kwargs: calls.append(kwargs) or "fresh")
    monkeypatch.setattr(atoms, "packet", lambda *args, **kwargs: calls.append(kwargs) or "fresh")
    original = json.dumps(packet)
    atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1", "reviewer", head,
                                    original, own_followup={"number": 4})
    assert calls.pop() == {}
    atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1", "reviewer", head,
                                    original, staged=True, own_followup={"number": 4})
    options = calls.pop()
    assert options["verified_issues"] == [] and "publication_basis" not in options
    token = review_continuation._request.set(("slot", "previous-call", None))
    try:
        atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1", "reviewer", head, original)
        assert calls.pop() == {}
    finally:
        review_continuation._request.reset(token)
