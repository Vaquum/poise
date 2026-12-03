import json
import os
from pathlib import Path
from subprocess import CompletedProcess
import sqlite3
import pytest

from agent_interface import atoms


@pytest.mark.parametrize("since", [None, "2026-11-29T04:30:00Z"])
def test_prior_packet_options_keep_the_review_input_window(tmp_path, monkeypatch, since):
    head = "a" * 40
    pr = "https://github.com/o/r/pull/1"
    original = {"repository": "o/r", "pull_number": 1, "head_sha": head,
                "linked_issues": [{"number": 7, "body": "retained"}]}
    if since is not None:
        original["pull"] = {"_caller_issue_since": since}
    seen = []
    monkeypatch.setattr(atoms.review_budget, "timeout", lambda *args, **kwargs: 30)

    def runner(args, **kwargs):
        for flag in ("--provisional-packet", "--verified-issues", "--publication-basis"):
            if flag not in args:
                continue
            path = Path(args[args.index(flag) + 1])
            assert os.stat(path).st_mode & 0o777 == 0o600
            expected = ({"packet": original, "force_issues": [7]} if flag != "--verified-issues"
                        else {"issues": original["linked_issues"], "since": since} if since is not None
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


def test_missing_mirror_keeps_live_publication_check(monkeypatch, tmp_path):
    head = "a" * 40
    original = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": [],
                "pull": {"title": "same", "body": "", "base": {"sha": "b" * 40}}}
    linked = {"number": 4, "body": "https://github.com/o/r/pull/1"}
    monkeypatch.setenv("AGENT_INTERFACE_REVIEW_HINT_DB", str(tmp_path / "missing.sqlite"))

    def fresh(*_args, **kwargs):
        assert kwargs == {"publication_precheck": True, "force_issues": []}
        return json.dumps({**original, "linked_issues": [linked], "_caller_publication_precheck": True})

    monkeypatch.setattr(atoms, "fresh_review_packet", fresh)
    current = atoms.publication_review_packet(str(tmp_path), "https://github.com/o/r/pull/1",
                                               "reviewer", head, json.dumps(original))
    assert json.loads(current) == {**original, "linked_issues": [linked]}


def test_own_followup_only_uses_full_verification_after_normalization(monkeypatch):
    head = "a" * 40
    packet = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": [],
              "pull": {"title": "title", "body": "body", "base": {"sha": "b" * 40}}}
    followup = {"number": 4, "body": "our follow-up"}
    candidate = {**packet, "linked_issues": [followup], "_caller_publication_precheck": True}
    calls = []
    def fresh(*_args, **kwargs):
        calls.append(kwargs)
        return json.dumps(candidate if kwargs.get("publication_precheck") else {**packet, "linked_issues": [followup]})
    monkeypatch.setattr(atoms, "fresh_review_packet", fresh)
    result = atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1", "reviewer", head,
                                             json.dumps(packet), own_followup=followup)
    assert json.loads(result)["linked_issues"] == [followup]
    assert calls == [{"publication_precheck": True, "force_issues": []}, {}]


def test_resumed_followup_only_uses_full_verification_after_normalization(tmp_path, monkeypatch):
    from agent_interface import review_continuation, review_receipt
    head, root = "a" * 40, "c" * 32
    packet = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": [],
              "pull": {"title": "title", "body": "body", "base": {"sha": "b" * 40}}}
    issue = {"number": 4, "body": "our follow-up", "title": "title", "user": {"login": "reviewer"}}
    effect = {"body_sha": review_continuation.digest(issue["body"]), "title": "title", "actor": "reviewer"}
    database = tmp_path / "calls.sqlite"
    with sqlite3.connect(database) as conn:
        conn.execute("create table calls(id text, artifact text)")
        conn.execute("insert into calls values(?,?)", (root, json.dumps({"review_progress": {"finalization": {"followup": effect}}})))
    candidate = {**packet, "linked_issues": [issue], "_caller_publication_precheck": True}
    calls = []
    def fresh(*_args, **kwargs):
        calls.append(kwargs)
        return json.dumps(candidate if kwargs.get("publication_precheck") else {**packet, "linked_issues": [issue]})
    monkeypatch.setattr(atoms, "fresh_review_packet", fresh)
    request = review_continuation._request.set(("slot", root + ":1", None))
    binding = review_receipt._call.set((database, "d" * 32))
    try:
        result = atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1", "reviewer", head, json.dumps(packet))
    finally:
        review_continuation._request.reset(request)
        review_receipt._call.reset(binding)
    assert json.loads(result)["linked_issues"] == [issue]
    assert calls == [{"publication_precheck": True, "force_issues": []}, {}]


@pytest.mark.parametrize("mode", ["resumed", "own_followup"])
@pytest.mark.parametrize("staged", [False, True])
def test_54_normalized_changes_return_early_without_search(tmp_path, monkeypatch, mode, staged):
    from agent_interface import review_continuation, review_receipt
    head, root = "a" * 40, "c" * 32
    original = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": [],
                "pull": {"title": "title", "body": "body", "base": {"sha": "b" * 40}}}
    issue = {"number": 4, "body": "our follow-up", "title": "title", "user": {"login": "reviewer"}}
    database = tmp_path / "calls.sqlite"
    with sqlite3.connect(database) as conn:
        conn.execute("create table calls(id text, artifact text)")
        effect = {"body_sha": review_continuation.digest(issue["body"]), "title": "title", "actor": "reviewer"}
        conn.execute("insert into calls values(?,?)", (root, json.dumps({"review_progress": {"finalization": {"followup": effect}}})))
    counts = {"early": 0, "full": 0}
    def fetch(*_args, **kwargs):
        early = kwargs.get("publication_precheck") or kwargs.get("publication_basis") is not None
        counts["early" if early else "full"] += 1
        candidate = {**original, "linked_issues": [issue],
                     "pull": {**original["pull"], "body": f"new evidence {counts['early']}"},
                     "_caller_publication_precheck": True}
        return json.dumps(candidate)
    monkeypatch.setattr(atoms, "fresh_review_packet", fetch)
    monkeypatch.setattr(atoms, "packet", fetch)
    request = review_continuation._request.set(("slot", root + ":1", None) if mode == "resumed" else None)
    binding = review_receipt._call.set((database, "d" * 32))
    try:
        for index in range(54):
            result = json.loads(atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1",
                "reviewer", head, json.dumps(original), staged=staged, own_followup=issue if mode == "own_followup" else None))
            assert result["pull"]["body"] == f"new evidence {index + 1}"
            assert "_caller_publication_precheck" not in result
    finally:
        review_continuation._request.reset(request)
        review_receipt._call.reset(binding)
    assert counts == {"early": 54, "full": 0}


def test_markerless_old_backend_requires_independent_verification(monkeypatch):
    head = "a" * 40
    packet = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": [],
              "pull": {"title": "title", "body": "body", "base": {"sha": "b" * 40}}}
    calls = []
    def fetch(*_args, **kwargs):
        calls.append(kwargs)
        return json.dumps({**packet, "pull": {**packet["pull"], "body": "unverified"}} if kwargs else packet)
    monkeypatch.setattr(atoms, "fresh_review_packet", fetch)
    assert json.loads(atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1", "reviewer",
                                                       head, json.dumps(packet))) == packet
    assert calls == [{"publication_precheck": True, "force_issues": []}, {}]


def test_verified_marker_does_not_duplicate_full_verification(monkeypatch):
    head = "a" * 40
    packet = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": [],
              "pull": {"title": "title", "body": "body", "base": {"sha": "b" * 40}}}
    calls = []
    def fetch(*_args, **kwargs):
        calls.append(kwargs)
        return json.dumps({**packet, "_caller_publication_precheck": False})
    monkeypatch.setattr(atoms, "fresh_review_packet", fetch)
    assert json.loads(atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1", "reviewer",
                                                       head, json.dumps(packet))) == packet
    assert calls == [{"publication_precheck": True, "force_issues": []}]


def test_independent_check_cannot_return_a_provisional_packet(monkeypatch):
    head = "a" * 40
    packet = {"repository": "o/r", "pull_number": 1, "head_sha": head, "linked_issues": [],
              "pull": {"title": "title", "body": "body", "base": {"sha": "b" * 40}}}
    monkeypatch.setattr(atoms, "fresh_review_packet", lambda *_args, **_kwargs:
                        json.dumps({**packet, "_caller_publication_precheck": True}))
    with pytest.raises(atoms.AgentPreflightError, match="remained provisional"):
        atoms.publication_review_packet("/tmp", "https://github.com/o/r/pull/1", "reviewer", head, json.dumps(packet))
