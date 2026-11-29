import sqlite3
import json
import io
import base64
import os
import zlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from hashlib import sha256
from unittest.mock import patch
from uuid import uuid4

import pytest

import agent_interface as api
from agent_interface import ordinary_review_evidence, review_evidence

ROOT, BASIS, NEXT = "a" * 32, "b" * 64, "c" * 64


@pytest.fixture
def database(tmp_path):
    with patch.object(api, "DB", tmp_path / "calls.sqlite3"), patch.object(api, "RESPONSES", tmp_path / "responses"), \
            patch.object(review_evidence, "read_clock", return_value=("test-boot", 0)):
        api.init_db()
        with sqlite3.connect(api.DB) as conn:
            review_evidence.initialize(conn)
        yield api.DB


def snapshot(body="original"):
    return {"packet": {"pull": {"body": body}, "diff": "the exact pinned diff"},
            "policy": "exact policy", "scope": "scope", "model": "model", "observations": []}


def record(conn, sequence=0, value=None, cap=None):
    return review_evidence.record(conn, ROOT, 0, sequence, basis=BASIS,
                                  value=value or snapshot(), capacity_bytes=cap)


@pytest.mark.parametrize("cause,baseline_missing,expected", [
    ("InputsChanged", False, "Review inputs changed and interrupted the provider"),
    ("InputsChanged", True, "Superseded review replay evidence is incomplete"),
    ("TimeoutExpired", False, "Superseded review replay evidence is incomplete"),
])
def test_gap_diagnostic_preserves_interrupted_stream_and_prior_error(database, cause, baseline_missing, expected):
    from agent_interface import review_continuation
    with sqlite3.connect(database) as conn:
        conn.execute("insert into calls(id,status,artifact,diagnostic) values(?, 'running', '{}', ?)",
                     (ROOT, json.dumps({"operation": "github-interface.review-context", "severity": "warning"})))
        record(conn, 0, {"type": "basis", **snapshot()})
        record(conn, 1, {"type": "request", "prompt": "original"})
        record(conn, 2, {"type": "native_request", "provider": "claude", "input": "exact"})
        record(conn, 3, {"type": "native_incomplete", "cause": cause})
        if baseline_missing:
            conn.execute("update review_evidence_epochs set baseline_missing=1 where root=? and epoch=0", (ROOT,))
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT, changed_fields=["pull.body"], now=100)
        current = {}
        review_continuation.record_evidence_gap(conn, ROOT, current, ROOT, 0, "incomplete")
        diagnostic = json.loads(conn.execute("select diagnostic from calls where id=?", (ROOT,)).fetchone()[0])
        assert diagnostic["operation"] == "caller.review-evidence" and expected in diagnostic["message"]
        assert current["review_evidence_gap"]["coverage"] == "incomplete"
        assert all(item["input"] is not None for item in review_evidence.read(conn, ROOT, 0)["inputs"])
        error = {"operation": "fatal", "severity": "error"}
        conn.execute("update calls set diagnostic=? where id=?", (json.dumps(error), ROOT))
        review_continuation.record_evidence_gap(conn, ROOT, current, ROOT, 0, "incomplete")
        assert json.loads(conn.execute("select diagnostic from calls where id=?", (ROOT,)).fetchone()[0]) == error
        error["operation"] = "github-interface.review-context"
        conn.execute("update calls set diagnostic=? where id=?", (json.dumps(error), ROOT))
        review_continuation.record_evidence_gap(conn, ROOT, current, ROOT, 0, "incomplete")
        assert json.loads(conn.execute("select diagnostic from calls where id=?", (ROOT,)).fetchone()[0]) == error


@pytest.mark.parametrize("case", ["valid", "stopped", "wrong_owner", "wrong_last_call", "wrong_root",
                                  "wrong_epoch", "wrong_basis", "wrong_generation", "unchanged", "wrong_phase",
                                  "past_epoch", "missing_chain", "wrong_grant_analysis", "wrong_current_basis",
                                  "wrong_actor", "wrong_repo", "wrong_pull", "wrong_behavior", "wrong_head",
                                  "wrong_context_repo", "wrong_context_pull", "wrong_analysis", "unmanaged"])
def test_deadline_renews_only_for_this_calls_committed_basis_change(database, case):
    from agent_interface.review_deadline import DeadlineRenewal

    call = "d" * 32
    grant = {"generation": 1, "root": ROOT, "epoch": 0, "through": 0, "from": BASIS, "to": NEXT,
             "current_basis": NEXT, "analysis_sha": "9" * 64}
    link = {"root_call": ROOT, "basis": NEXT, "generation": 4, "analysis_sha": "9" * 64}
    saved = {"owner": call, "last_call": call, "basis": NEXT, "generation": 4, "supersessions": 1}
    context = {"head_sha": "f" * 40, "repository": "o/r", "pull_number": 12, "analysis_sha": "9" * 64}
    artifact = {"phase": "reviewing", "review_context": context, "review_deadline": grant, "review_resume": link}
    code, actor, repo, pull, behavior, head, source = None, "reviewer", "o/r", "12", "pr_review", "f" * 40, "poise:behavior-chain"
    if case == "stopped": code = "stopping"
    elif case == "wrong_owner": saved["owner"] = "e" * 32
    elif case == "wrong_last_call": saved["last_call"] = "e" * 32
    elif case == "wrong_root": link["root_call"] = "e" * 32
    elif case == "wrong_epoch": grant["epoch"] = 1
    elif case == "past_epoch": saved["supersessions"] = 2
    elif case == "missing_chain": saved["supersessions"], grant["through"] = 2, 1
    elif case == "wrong_grant_analysis": grant["analysis_sha"] = "8" * 64
    elif case == "wrong_current_basis": grant["current_basis"] = "8" * 64
    elif case == "wrong_basis": saved["basis"] = "e" * 64
    elif case == "wrong_generation": link["generation"] = 3
    elif case == "unchanged": grant["to"] = BASIS
    elif case == "wrong_phase": artifact["phase"] = "resources_unknown"
    elif case == "wrong_actor": actor = "other"
    elif case == "wrong_repo": repo = "other/repo"
    elif case == "wrong_pull": pull = "13"
    elif case == "wrong_behavior": behavior = "pr_approve"
    elif case == "wrong_head": head = "e" * 40
    elif case == "wrong_context_repo": context["repository"] = "other/repo"
    elif case == "wrong_context_pull": context["pull_number"] = 13
    elif case == "wrong_analysis": link["analysis_sha"] = "8" * 64
    elif case == "unmanaged": source = "manual"
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
        conn.execute("insert into calls(id,status,actor,repo,pr_id,behavior,expected_head,artifact) values (?,?,?,?,?,?,?,?)",
                     (ROOT, "failed", "reviewer", "o/r", "12", "pr_review", "f" * 40,
                      json.dumps({"review_progress": saved})))
        conn.execute("insert into calls(id,status,error_code,behavior,source,expected_head,artifact,actor,repo,pr_id) "
                     "values (?,?,?,?,?,?,?,?,?,?)",
                     (call, "running", code, behavior, source, head, json.dumps(artifact), actor, repo, pull))
    renewal = DeadlineRenewal(database, call)
    assert renewal.consume() is (case == "valid")
    assert renewal.consume() is False


def test_active_inputs_never_expire_and_72_hours_starts_at_supersession(database):
    with sqlite3.connect(database) as conn:
        checksum = record(conn)
        review_evidence.expire(conn, now=1_000_000)
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=1_000_000)
        review_evidence.expire(conn, now=1_000_000 + 72 * 3600 - 1, clock=("test-boot", 72 * 3600))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()
        review_evidence.expire(conn, now=1_000_000 + 72 * 3600, clock=("test-boot", 72 * 3600))
        result = review_evidence.read(conn, ROOT, 0)
        assert result["inputs"][0] == {"sequence": 0, "input_sha256": checksum, "input": None}
        assert result["changed_fields"] == ["pull.body"]


@pytest.mark.parametrize("unsafe", ["running", "unsettled", "resource_pending", "publication", "receipt", "wrong_generation"])
def test_idle_retirement_requires_proof_of_no_write_and_released_resources(database, unsafe):
    progress = {"basis": BASIS, "supersessions": 0, "phase": "paused", "owner": None,
                "last_call": ROOT, "generation": 1}
    artifact = {"phase": "reviewing", "review_progress": progress,
                "review_resume": {"root_call": ROOT, "basis": BASIS, "generation": 1}}
    ownership = {"version": 1, "roots": [], "errors": []}
    status, settled, review_id = "failed", 1, None
    if unsafe == "running":
        status = "running"
    elif unsafe == "unsettled":
        settled = None
    elif unsafe == "resource_pending":
        ownership["errors"] = [{"reason": "still running"}]
    elif unsafe == "publication":
        progress["publisher"] = ROOT
    elif unsafe == "receipt":
        review_id = "123"
    elif unsafe == "wrong_generation":
        artifact["review_resume"]["generation"] = 2
    with sqlite3.connect(database) as conn:
        record(conn)
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,action,outcome,review_id,artifact,resource_ownership,resources_settled_at) "
                     "values (?,?,?,?,?,?,?,?,?,?,?,?)", (ROOT, status, "reviewer", "pr_review", "o/r", "12", "not_started",
                     "incomplete", review_id, json.dumps(artifact), json.dumps(ownership), settled))
        assert review_evidence.retire_idle(conn, now=100, clock=("boot", 10)) == 0
        review_evidence.expire(conn, now=100 + 2 * review_evidence.RETENTION_SECONDS,
                               clock=("boot", 10 + 2 * review_evidence.RETENTION_SECONDS))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()


def test_maintenance_retires_and_expires_a_settled_idle_review(database):
    artifact = {"phase": "reviewing", "review_resume": {"root_call": ROOT, "basis": BASIS, "generation": 1},
                "review_progress": {"basis": BASIS, "supersessions": 0, "phase": "held", "owner": None,
                                    "last_call": ROOT, "generation": 1}}
    ownership = {"version": 1, "roots": [], "errors": []}
    with sqlite3.connect(database) as conn:
        record(conn)
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,action,outcome,artifact,resource_ownership,resources_settled_at) "
                     "values (?,?,?,?,?,?,?,?,?,?,?)", (ROOT, "failed", "reviewer", "pr_review", "o/r", "12", "not_started",
                     "incomplete", json.dumps(artifact), json.dumps(ownership), 1))

    def maintenance(now, elapsed):
        output = io.StringIO()
        with patch("sys.argv", ["agent-interface", "--reclaim-review-evidence"]), \
                patch.object(api, "time", return_value=now), \
                patch.object(review_evidence, "read_clock", return_value=("boot", elapsed)), redirect_stdout(output):
            api._main()
        return json.loads(output.getvalue())

    first = maintenance(100, 10)
    assert first["retired"] == 1
    assert first["open_gap"] == {"root": ROOT, "epoch": 0, "coverage": "incomplete"}
    assert maintenance(100 + review_evidence.RETENTION_SECONDS - 1, 10 + review_evidence.RETENTION_SECONDS)["records"] == 0
    assert maintenance(100 + review_evidence.RETENTION_SECONDS, 10 + review_evidence.RETENTION_SECONDS)["records"] == 1
    with sqlite3.connect(database) as conn:
        evidence = review_evidence.inventory(conn, ROOT, 0)
        assert evidence["inputs"][0]["available"] is False
        assert len(evidence["inputs"][0]["sha256"]) == 64


def test_maintenance_shares_its_retirement_bound_between_completed_and_idle_reviews(database):
    head = "f" * 40
    ownership = json.dumps({"version": 1, "roots": [], "errors": []})
    with sqlite3.connect(database) as conn:
        for index in range(140):
            root = f"{index:032x}"
            review_evidence.record(conn, root, 0, 0, basis=BASIS, value=snapshot())
            if index < 70:
                artifact = {"phase": "review_submitted", "review_response": {"head_sha": head, "repository": "o/r",
                            "pull_number": 12, "reviewer": "reviewer", "invocation_id": root},
                            "review_progress": {"basis": BASIS, "supersessions": 0, "phase": "publishing", "complete": True,
                            "last_call": root, "owner": root, "publisher": root, "finalization": {"call": root}}}
                row = (root, "completed", "reviewed_clean", "clean", head, "91", artifact)
            else:
                artifact = {"phase": "reviewing", "review_resume": {"root_call": root, "basis": BASIS, "generation": 1},
                            "review_progress": {"basis": BASIS, "supersessions": 0, "phase": "held", "owner": None,
                                                "last_call": root, "generation": 1}}
                row = (root, "failed", "not_started", "incomplete", None, None, artifact)
            root, status, action, outcome, observed, review_id, artifact = row
            conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,expected_head,head_sha,review_id,action,outcome,"
                         "artifact,resource_ownership,resources_settled_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                         (root, status, "reviewer", "pr_review", "o/r", "12", head, observed, review_id,
                          action, outcome, json.dumps(artifact), ownership, 1))

    def maintenance():
        output = io.StringIO()
        with patch("sys.argv", ["agent-interface", "--reclaim-review-evidence"]), \
                patch.object(api, "time", return_value=100), \
                patch.object(review_evidence, "read_clock", return_value=("boot", 10)), redirect_stdout(output):
            api._main()
        return json.loads(output.getvalue())

    assert maintenance()["retired"] == 64
    with sqlite3.connect(database) as conn:
        assert conn.execute("select count(*) from review_evidence_epochs where retired_at is not null and retirement_kind='idle'").fetchone() == (32,)
        assert conn.execute("select count(*) from review_evidence_epochs where retired_at is not null and retirement_kind is null").fetchone() == (32,)
    assert maintenance()["retired"] == 64
    assert maintenance()["retired"] == 12


@pytest.mark.parametrize("case", ["proven", "same_head", "uncertain", "receipt", "unsettled"])
def test_superseded_head_evidence_retires_only_with_no_write_proof(database, case):
    expected, observed = "d" * 40, "e" * 40
    artifact = {"phase": "reviewing", "review_context": {"head_sha": expected},
                "review_resume": {"root_call": ROOT, "basis": BASIS, "generation": 1},
                "review_progress": {"basis": BASIS, "supersessions": 0, "phase": "analyzing", "owner": ROOT,
                                    "last_call": ROOT, "generation": 1}}
    if case == "same_head":
        observed = expected
    if case == "uncertain":
        artifact["github_failure"] = {"submission": "uncertain"}
    review_id = "123" if case == "receipt" else None
    settled = None if case == "unsettled" else 1
    ownership = {"version": 1, "roots": [], "errors": []}
    with sqlite3.connect(database) as conn:
        record(conn)
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,expected_head,head_sha,action,outcome,review_id,artifact,resource_ownership,resources_settled_at) "
                     "values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (ROOT, "superseded", "reviewer", "pr_review", "o/r", "12", expected,
                     observed, None, "superseded", review_id, json.dumps(artifact), json.dumps(ownership), settled))
        assert review_evidence.retire_idle(conn, now=100, clock=("boot", 10)) == (1 if case == "proven" else 0)
        review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                               clock=("boot", 10 + review_evidence.RETENTION_SECONDS))
        retained = review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"]
        assert retained == (None if case == "proven" else snapshot())


def test_exact_inputs_are_idempotent_and_conflicting_writes_are_rejected(database):
    with sqlite3.connect(database) as conn:
        assert record(conn) == record(conn)
        with pytest.raises(RuntimeError, match="conflicts"):
            record(conn, value=snapshot("changed"))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()


def test_interrupted_native_stream_is_reported_after_call_stops(database):
    with sqlite3.connect(database) as conn:
        record(conn, value={"type": "request", "prompt": "model input"})
        conn.execute("insert into calls(id,status,artifact) values (?,?,?)",
                     (ROOT, "running", json.dumps({"review_progress": {"last_call": ROOT}})))
        assert review_evidence.pending_gap(conn) is None
        conn.execute("update calls set status='failed' where id=?", (ROOT,))
        assert review_evidence.pending_gap(conn) == {"root": ROOT, "epoch": 0, "coverage": "incomplete"}
        for sequence, value in enumerate(({"type": "native_request", "provider": "codex"},
                                          {"type": "native_result"}, {"type": "response"}), start=1):
            record(conn, sequence=sequence, value=value)
        assert review_evidence.pending_gap(conn) is None


def test_interrupted_stream_is_not_hidden_by_newer_complete_reviews(database):
    with sqlite3.connect(database) as conn:
        record(conn, value={"type": "request"})
        conn.execute("insert into calls(id,status,artifact) values (?,?,?)",
                     (ROOT, "failed", json.dumps({"review_progress": {"last_call": ROOT}})))
        for index in range(70):
            root = f"{index:032x}"
            conn.execute("insert into calls(id,status,artifact) values (?,?,?)",
                         (root, "failed", json.dumps({"review_progress": {"last_call": root}})))
            for sequence, value in enumerate(({"type": "request"}, {"type": "native_request", "provider": "codex"},
                                              {"type": "native_result"}, {"type": "response"})):
                review_evidence.record(conn, root, 0, sequence, basis=BASIS, value=value)
        assert review_evidence.pending_gap(conn) == {"root": ROOT, "epoch": 0, "coverage": "incomplete"}


def test_local_evidence_reader_scopes_items_and_preserves_expired_hashes(database):
    artifact = {"id": uuid4().hex, "sha256": sha256(b'"source"').hexdigest(), "bytes": len(b'"source"')}
    with sqlite3.connect(database) as conn:
        checksum = record(conn)
        review_evidence.put_artifact(conn, ROOT, 0, artifact, b'"source"')
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)

    def read(*selection):
        output = io.StringIO()
        with patch("sys.argv", ["agent-interface", "--read-review-evidence", "--root", ROOT, "--epoch", "0", *selection]), \
                redirect_stdout(output):
            api._main()
        return json.loads(output.getvalue())

    listed = read()
    assert listed["changed_fields"] == ["pull.body"]
    assert listed["inputs"][0]["sha256"] == checksum
    assert listed["inputs"][0]["available"] is True
    assert read("--sequence", "0") == snapshot()
    assert read("--artifact", artifact["id"]) == "source"
    with pytest.raises(ValueError, match="not found"):
        read("--artifact", "f" * 32)
    with sqlite3.connect(database) as conn:
        review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                               clock=("test-boot", review_evidence.RETENTION_SECONDS))
    listed = read()
    assert listed["inputs"][0]["sha256"] == checksum
    assert listed["inputs"][0]["available"] is False
    with pytest.raises(ValueError, match="expired"):
        read("--sequence", "0")


def test_capacity_refusal_keeps_prior_evidence(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        with pytest.raises(review_evidence.CapacityError):
            record(conn, sequence=1, value=snapshot("new"), cap=1)
        assert len(review_evidence.read(conn, ROOT, 0)["inputs"]) == 1


def test_evidence_and_basis_transition_rollback_together(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        conn.execute("create table active_basis (basis text not null)")
        conn.execute("insert into active_basis values (?)", (BASIS,))
    with sqlite3.connect(database) as conn:
        conn.execute("begin immediate")
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
        conn.execute("update active_basis set basis=?", (NEXT,))
        conn.rollback()
    with sqlite3.connect(database) as conn:
        assert conn.execute("select basis from active_basis").fetchone() == (BASIS,)
        assert review_evidence.read(conn, ROOT, 0)["superseded_at"] is None
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()


def test_concurrent_writers_do_not_confuse_input_sequences(database):
    def write(sequence):
        with sqlite3.connect(database, timeout=30) as conn:
            conn.execute("begin immediate")
            return record(conn, sequence=sequence, value=snapshot(str(sequence)))
    with ThreadPoolExecutor(max_workers=4) as pool:
        hashes = list(pool.map(write, range(8)))
    with sqlite3.connect(database) as conn:
        rows = review_evidence.read(conn, ROOT, 0)["inputs"]
    assert [row["input_sha256"] for row in rows] == hashes
    assert [row["input"] for row in rows] == [snapshot(str(index)) for index in range(8)]


def test_missing_legacy_input_is_explicit(database):
    with sqlite3.connect(database) as conn:
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["prior inputs unavailable"], now=100)
        result = review_evidence.read(conn, ROOT, 0)
        assert result["inputs"] == []
        assert result["changed_fields"] == ["prior inputs unavailable"]


def test_superseded_artifacts_expire_but_active_artifacts_remain(database):
    raw = json.dumps(snapshot(), ensure_ascii=False, separators=(",", ":")).encode()
    old = {"id": uuid4().hex, "sha256": sha256(raw).hexdigest(), "bytes": len(raw)}
    current = {"id": uuid4().hex, "sha256": old["sha256"], "bytes": len(raw)}
    with sqlite3.connect(database) as conn:
        review_evidence.open_epoch(conn, ROOT, 0, BASIS)
        review_evidence.put_artifact(conn, ROOT, 0, old, raw)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
        review_evidence.open_epoch(conn, ROOT, 1, NEXT)
        review_evidence.put_artifact(conn, ROOT, 1, current, raw)
        review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS - 1,
                               clock=("test-boot", review_evidence.RETENTION_SECONDS))
        assert review_evidence.get_artifact(conn, ROOT, old) == (snapshot(), True)
        review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                               clock=("test-boot", review_evidence.RETENTION_SECONDS))
        with pytest.raises(RuntimeError, match="expired"):
            review_evidence.get_artifact(conn, ROOT, old)
        assert review_evidence.get_artifact(conn, ROOT, current) == (snapshot(), True)
        assert conn.execute("select sha256,bytes,payload from review_evidence_artifacts where id=?", (old["id"],)).fetchone() == (old["sha256"], old["bytes"], None)


def test_artifact_decompression_is_bounded_by_its_original_receipt(database):
    reference = {"id": uuid4().hex, "sha256": "d" * 64, "bytes": 10}
    with sqlite3.connect(database) as conn:
        conn.execute("insert into review_evidence_artifacts values (?,?,?,?,?,?)",
                     (reference["id"], ROOT, 0, reference["sha256"], reference["bytes"], zlib.compress(b"x" * 1_000_000)))
        with pytest.raises(RuntimeError, match="length differs"):
            review_evidence.get_artifact(conn, ROOT, reference)


@pytest.mark.parametrize("kinds,expected", [
    ([], "unavailable"),
    (["request", "native_request"], "incomplete"),
    (["request", "native_result", "native_request", "response"], "incomplete"),
    (["request", "response"], "incomplete"),
    (["request", "native_request", "native_result", "native_request", "native_result", "response"], "native_stream_recorded"),
])
def test_evidence_coverage_requires_ordered_native_responses(database, kinds, expected):
    with sqlite3.connect(database) as conn:
        for sequence, kind in enumerate(kinds):
            review_evidence.record(conn, ROOT, 0, sequence, basis=BASIS, value={"type": kind, "provider": "codex"})
        assert review_evidence.coverage(conn, ROOT, 0) == expected


def test_unverified_provider_stream_is_not_claimed_complete(database):
    with sqlite3.connect(database) as conn:
        for sequence, kind in enumerate(("request", "native_request", "native_result", "response")):
            review_evidence.record(conn, ROOT, 0, sequence, basis=BASIS, value={"type": kind, "provider": "claude"})
        assert review_evidence.coverage(conn, ROOT, 0) == "native_stream_unverified"


def test_expiration_is_bounded_and_resumes_without_touching_active_inputs(database):
    with sqlite3.connect(database) as conn:
        for sequence in range(7):
            review_evidence.record(conn, ROOT, 0, sequence, basis=BASIS, value={"sequence": sequence})
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
        review_evidence.record(conn, ROOT, 1, 0, basis=NEXT, value={"active": True})
        counts = []
        while True:
            result = review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS, limit=2,
                                            clock=("test-boot", review_evidence.RETENTION_SECONDS))
            counts.append(result["records"])
            if not result["more"]:
                break
        assert counts == [2, 2, 2, 1]
        assert all(row["input"] is None for row in review_evidence.read(conn, ROOT, 0)["inputs"])
        assert review_evidence.read(conn, ROOT, 1)["inputs"][0]["input"] == {"active": True}


def test_retention_command_dry_run_and_commit_preserve_summaries(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
    for dry in (True, False):
        output = io.StringIO()
        argv = ["agent-interface", "--reclaim-review-evidence", *(["--dry-run"] if dry else [])]
        with patch("sys.argv", argv), patch.object(api, "time", return_value=100 + review_evidence.RETENTION_SECONDS), \
                patch.object(review_evidence, "read_clock", return_value=("test-boot", review_evidence.RETENTION_SECONDS)), \
                redirect_stdout(output):
            api._main()
        assert json.loads(output.getvalue())["records"] == 1
        with sqlite3.connect(database) as conn:
            result = review_evidence.read(conn, ROOT, 0)
            assert (result["inputs"][0]["input"] is None) == (not dry)
            assert result["changed_fields"] == ["pull.body"]


def test_expired_payload_is_erased_after_a_pinned_reader_releases(database):
    value = {"prompt": base64.b64encode(os.urandom(120_000)).decode()}
    _raw, _checksum, compressed = review_evidence.prepare(value)
    needle = compressed[10_000:10_100]
    with sqlite3.connect(database) as conn:
        record(conn, value=value)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
    with sqlite3.connect(database) as conn:
        conn.execute("pragma wal_checkpoint(TRUNCATE)")
    assert needle in database.read_bytes()
    reader = sqlite3.connect(database)
    try:
        reader.execute("begin")
        reader.execute("select payload from review_evidence_inputs").fetchone()
        def cleanup():
            output = io.StringIO()
            with patch("sys.argv", ["agent-interface", "--reclaim-review-evidence"]), \
                    patch.object(api, "time", return_value=100 + review_evidence.RETENTION_SECONDS), \
                    patch.object(review_evidence, "read_clock", return_value=("test-boot", review_evidence.RETENTION_SECONDS)), \
                    redirect_stdout(output):
                api._main()
            return json.loads(output.getvalue())
        assert cleanup()["erase_pending"] is True
        assert needle in database.read_bytes()
    finally:
        reader.close()
    assert cleanup()["erase_pending"] is False
    assert needle not in database.read_bytes()


def test_new_expiration_during_checkpoint_keeps_erasure_pending(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
        review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                               clock=("test-boot", review_evidence.RETENTION_SECONDS))
    actual_connect = api.caller_store.connect

    class InterleavedConnection:
        def __init__(self, conn):
            self.conn = conn

        def execute(self, statement, *args):
            result = self.conn.execute(statement, *args)
            if statement == "pragma wal_checkpoint(TRUNCATE)":
                with sqlite3.connect(database) as other:
                    other.execute("update review_evidence_clock set erase_pending=1,erase_generation=erase_generation+1")
            return result

        def __enter__(self):
            self.conn.__enter__()
            return self

        def __exit__(self, *args):
            return self.conn.__exit__(*args)

        def close(self):
            self.conn.close()

    with patch.object(api.caller_store, "connect", side_effect=lambda *args, **kwargs: InterleavedConnection(actual_connect(*args, **kwargs))):
        assert review_evidence.finish_erasure(database) is True
    assert review_evidence.finish_erasure(database) is False


def test_cleanup_interruption_keeps_the_physical_erasure_marker(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
    args = ["agent-interface", "--reclaim-review-evidence"]
    with patch("sys.argv", args), patch.object(api, "time", return_value=100 + review_evidence.RETENTION_SECONDS), \
            patch.object(review_evidence, "read_clock", return_value=("test-boot", review_evidence.RETENTION_SECONDS)), \
            patch.object(review_evidence, "finish_erasure", side_effect=RuntimeError("interrupted")):
        with pytest.raises(RuntimeError, match="interrupted"):
            api._main()
    with sqlite3.connect(database) as conn:
        assert conn.execute("select erase_pending from review_evidence_clock").fetchone() == (1,)
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] is None
    assert review_evidence.finish_erasure(database) is False


def test_wall_clock_jump_cannot_expire_input_before_72_elapsed_hours(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100, clock=("boot-a", 10))
        review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS, clock=("boot-a", 20))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()
        review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                               clock=("boot-a", 10 + review_evidence.RETENTION_SECONDS))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] is None


def test_unknown_or_recent_boot_does_not_claim_72_hours_of_elapsed_time(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100, clock=("boot-a", 10))
        missing = review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS, clock=(None, None))
        waiting = review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS, clock=("boot-b", 10))
        assert missing["clock_unavailable"] is True
        assert waiting["clock_waiting"] is True
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()
        review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                               clock=("boot-b", 10 + review_evidence.RETENTION_SECONDS))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] is None


def test_missing_original_clock_gets_a_new_conservative_72_hour_window(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100, clock=(None, None))
        first = review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS, clock=("boot-b", 10))
        assert first["clock_unavailable"] is True
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()
        review_evidence.expire(conn, now=100 + 2 * review_evidence.RETENTION_SECONDS,
                               clock=("boot-b", 10 + review_evidence.RETENTION_SECONDS))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] is None


def test_different_clock_namespace_does_not_treat_old_host_uptime_as_elapsed_time(database):
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100, clock=("sandbox-a", 10))
        first = review_evidence.expire(conn, now=100 + review_evidence.RETENTION_SECONDS,
                                       clock=("workspace-b", 10 * review_evidence.RETENTION_SECONDS))
        assert first["clock_waiting"] is True
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()


def test_elapsed_retention_accumulates_across_repeated_workspace_restarts(database):
    day = 24 * 3600
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100, clock=("boot-a", 10))
        review_evidence.expire(conn, now=100 + day, clock=("boot-a", 10 + day))
        review_evidence.expire(conn, now=100 + day, clock=("boot-b", 10))
        review_evidence.expire(conn, now=100 + 2 * day, clock=("boot-b", 10 + day))
        review_evidence.expire(conn, now=100 + 2 * day, clock=("boot-c", 10))
        review_evidence.expire(conn, now=100 + 3 * day, clock=("boot-c", 10 + day))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] is None


def test_completed_review_evidence_expires_only_after_receipt_and_resource_settlement(database):
    artifact = {"phase": "review_submitted", "review_response": {"head_sha": "f" * 40, "repository": "o/r",
                "pull_number": 12, "reviewer": "reviewer", "invocation_id": ROOT},
                "review_progress": {"basis": BASIS, "supersessions": 0, "phase": "publishing", "complete": True,
                                    "last_call": ROOT, "owner": ROOT, "publisher": ROOT, "finalization": {"call": ROOT}}}
    ownership = json.dumps({"version": 1, "roots": [], "errors": []})
    with sqlite3.connect(database) as conn:
        record(conn)
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,expected_head,head_sha,review_id,action,"
                     "artifact,resource_ownership,resources_settled_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                     (ROOT, "completed", "reviewer", "pr_review", "o/r", "12", "f" * 40, "f" * 40,
                      "91", "reviewed_clean", json.dumps(artifact), ownership, None))
        assert review_evidence.retire_completed(conn, now=200, clock=("test-boot", 20)) == 0
        conn.execute("update calls set resources_settled_at=1 where id=?", (ROOT,))
        assert review_evidence.retire_completed(conn, now=200, clock=("test-boot", 20)) == 1
        review_evidence.expire(conn, now=200 + review_evidence.RETENTION_SECONDS - 1,
                               clock=("test-boot", 20 + review_evidence.RETENTION_SECONDS))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()
        review_evidence.expire(conn, now=200 + review_evidence.RETENTION_SECONDS,
                               clock=("test-boot", 20 + review_evidence.RETENTION_SECONDS))
        result = review_evidence.read(conn, ROOT, 0)
        assert result["inputs"][0]["input"] is None
        assert result["inputs"][0]["input_sha256"]


def test_completed_resumed_new_head_retires_only_with_matching_transition(database):
    final = "d" * 32
    progress = {"basis": BASIS, "supersessions": 1, "generation": 4, "phase": "publishing", "complete": True,
                "last_call": final, "owner": final, "publisher": final, "finalization": {"call": final}}
    last = {"phase": "review_submitted", "review_context": {"head_sha": "f" * 40},
            "review_resume": {"root_call": ROOT, "generation": 4, "basis": BASIS},
            "review_response": {"head_sha": "f" * 40, "repository": "o/r", "pull_number": 12,
                                "reviewer": "reviewer", "invocation_id": final}}
    ownership = json.dumps({"version": 1, "roots": [], "errors": []})
    with sqlite3.connect(database) as conn:
        review_evidence.record(conn, ROOT, 1, 0, basis=BASIS, value=snapshot())
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,expected_head,artifact) values (?,?,?,?,?,?,?,?)",
                     (ROOT, "failed", "reviewer", "pr_review", "o/r", "12", "e" * 40, json.dumps({"review_progress": progress})))
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,expected_head,head_sha,review_id,action,"
                     "artifact,resource_ownership,resources_settled_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                     (final, "completed", "reviewer", "pr_review", "o/r", "12", "f" * 40, "f" * 40,
                      "91", "reviewed_clean", json.dumps(last), ownership, 1))
        last["review_resume"]["basis"] = "c" * 64
        conn.execute("update calls set artifact=? where id=?", (json.dumps(last), final))
        unproven = []
        assert review_evidence.retire_completed(conn, now=200, clock=("test-boot", 20), unproven=unproven) == 0
        assert unproven == [{"root": ROOT, "epoch": 1}]
        last["review_resume"]["basis"] = BASIS
        conn.execute("update calls set artifact=? where id=?", (json.dumps(last), final))
        assert review_evidence.retire_completed(conn, now=201, clock=("test-boot", 21)) == 1


@pytest.mark.parametrize("failure", ["running", "missing_receipt", "wrong_head", "missing_response",
                                      "unsettled", "bad_ownership", "wrong_publisher", "uncertain_phase"])
def test_unproven_completion_keeps_active_evidence(database, failure):
    response = {"head_sha": "f" * 40, "repository": "o/r", "pull_number": 12,
                "reviewer": "reviewer", "invocation_id": ROOT}
    progress = {"basis": BASIS, "supersessions": 0, "phase": "publishing", "complete": True,
                "last_call": ROOT, "owner": ROOT, "publisher": ROOT, "finalization": {"call": ROOT}}
    artifact = {"phase": "review_submitted", "review_response": response, "review_progress": progress}
    status, review_id, head, settled = "completed", "91", "f" * 40, 1
    ownership = json.dumps({"version": 1, "roots": [], "errors": []})
    if failure == "running": status = "running"
    elif failure == "missing_receipt": review_id = None
    elif failure == "wrong_head": head = "e" * 40
    elif failure == "missing_response": artifact.pop("review_response")
    elif failure == "unsettled": settled = None
    elif failure == "bad_ownership": ownership = "{}"
    elif failure == "wrong_publisher": progress["publisher"] = "b" * 32
    elif failure == "uncertain_phase": artifact["phase"] = "submitting_review"
    with sqlite3.connect(database) as conn:
        record(conn)
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,expected_head,head_sha,review_id,action,"
                     "artifact,resource_ownership,resources_settled_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                     (ROOT, status, "reviewer", "pr_review", "o/r", "12", "f" * 40, head,
                      review_id, "reviewed_clean", json.dumps(artifact), ownership, settled))
        assert review_evidence.retire_completed(conn, now=200, clock=("test-boot", 20)) == 0
        review_evidence.expire(conn, now=200 + 2 * review_evidence.RETENTION_SECONDS,
                               clock=("test-boot", 20 + 2 * review_evidence.RETENTION_SECONDS))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()


@pytest.mark.parametrize("failure", ["running", "missing_receipt", "wrong_head", "missing_response",
                                      "unsettled", "bad_ownership", "wrong_link", "uncertain_phase", "wrong_reviewer"])
def test_unproven_ordinary_completion_keeps_active_evidence(database, failure):
    call = "d" * 32
    response = {"head_sha": "f" * 40, "repository": "o/r", "pull_number": 12,
                "reviewer": "reviewer", "invocation_id": call}
    artifact = {"phase": "review_submitted", "review_response": response,
                "review_context": {"head_sha": "f" * 40, "repository": "o/r", "pull_number": 12},
                "ordinary_evidence": {"root": ROOT, "basis": BASIS, "state": "active"}}
    status, review_id, head, settled = "completed", "91", "f" * 40, 1
    ownership = json.dumps({"version": 1, "roots": [], "errors": []})
    if failure == "running": status = "running"
    elif failure == "missing_receipt": review_id = None
    elif failure == "wrong_head": head = "e" * 40
    elif failure == "missing_response": artifact.pop("review_response")
    elif failure == "unsettled": settled = None
    elif failure == "bad_ownership": ownership = "{}"
    elif failure == "wrong_link": artifact["ordinary_evidence"]["root"] = "b" * 32
    elif failure == "uncertain_phase": artifact["phase"] = "submitting_review"
    elif failure == "wrong_reviewer": response["reviewer"] = "other"
    with sqlite3.connect(database) as conn:
        record(conn)
        conn.execute("create table ordinary_review_links(root text primary key,call_id text not null,state text not null)")
        conn.execute("insert into ordinary_review_links values (?,?,?)", (ROOT, call, "active"))
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,expected_head,head_sha,review_id,action,"
                     "artifact,resource_ownership,resources_settled_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                     (call, status, "reviewer", "pr_review", "o/r", "12", "f" * 40, head,
                      review_id, "reviewed_clean", json.dumps(artifact), ownership, settled))
        assert review_evidence.retire_ordinary(conn, now=200, clock=("test-boot", 20)) == 0
        review_evidence.expire(conn, now=200 + 2 * review_evidence.RETENTION_SECONDS,
                               clock=("test-boot", 20 + 2 * review_evidence.RETENTION_SECONDS))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == snapshot()


@pytest.mark.parametrize("case", ["proven", "action", "uncertain", "wrong_head", "unsettled",
                                  "resource_pending", "receipt", "running", "invalid_expected"])
def test_ordinary_no_write_retirement_requires_settled_proof(database, case):
    call = "d" * 32
    context = {"head_sha": "f" * 40, "repository": "o/r", "pull_number": 12}
    artifact = {"phase": "reviewing", "review_context": context,
                "ordinary_evidence": {"root": ROOT, "basis": BASIS, "state": "active"}}
    status, expected, observed, review_id, action, settled = "failed", "f" * 40, None, None, "not_started", 1
    ownership = {"version": 1, "roots": [], "errors": []}
    if case == "action": action = "approved"
    elif case == "uncertain": artifact["github_failure"] = {"submission": "uncertain"}
    elif case == "wrong_head": context["head_sha"] = "e" * 40
    elif case == "unsettled": settled = None
    elif case == "resource_pending": ownership["errors"] = [{"reason": "still running"}]
    elif case == "receipt": review_id = "91"
    elif case == "running": status = "running"
    elif case == "invalid_expected": expected = context["head_sha"] = None
    with sqlite3.connect(database) as conn:
        record(conn)
        conn.execute("create table ordinary_review_links(root text primary key,call_id text not null,state text not null)")
        conn.execute("insert into ordinary_review_links values (?,?,?)", (ROOT, call, "active"))
        conn.execute("insert into calls(id,status,actor,behavior,repo,pr_id,expected_head,head_sha,review_id,action,"
                     "artifact,resource_ownership,resources_settled_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                     (call, status, "reviewer", "pr_review", "o/r", "12", expected, observed,
                      review_id, action, json.dumps(artifact), json.dumps(ownership), settled))
        assert review_evidence.retire_ordinary(conn, now=100, clock=("test-boot", 10)) == (1 if case == "proven" else 0)
        review_evidence.expire(conn, now=100 + 2 * review_evidence.RETENTION_SECONDS,
                               clock=("test-boot", 10 + 2 * review_evidence.RETENTION_SECONDS))
        assert review_evidence.read(conn, ROOT, 0)["inputs"][0]["input"] == (None if case == "proven" else snapshot())


def test_ordinary_interrupted_stream_is_not_hidden_by_newer_complete_reviews(database):
    call = "d" * 32
    with sqlite3.connect(database) as conn:
        conn.execute("create table ordinary_review_links(root text primary key,call_id text not null,state text not null)")
        review_evidence.record(conn, ROOT, 0, 0, basis=BASIS, value={"type": "request"})
        conn.execute("insert into calls(id,status,artifact) values (?,?,?)", (call, "failed", "{}"))
        conn.execute("insert into ordinary_review_links values (?,?,?)", (ROOT, call, "active"))
        for index in range(70):
            root, other = f"{index:032x}", f"{index + 1000:032x}"
            conn.execute("insert into calls(id,status,artifact) values (?,?,?)", (other, "completed", "{}"))
            conn.execute("insert into ordinary_review_links values (?,?,?)", (root, other, "active"))
            for sequence, value in enumerate(({"type": "request"}, {"type": "native_request", "provider": "codex"},
                                              {"type": "native_result"}, {"type": "response"})):
                review_evidence.record(conn, root, 0, sequence, basis=BASIS, value=value)
        assert review_evidence.pending_gap(conn) == {"root": ROOT, "epoch": 0, "coverage": "incomplete"}


@pytest.mark.parametrize("case", ["valid", "stopped", "wrong_call", "wrong_from", "wrong_to", "wrong_link_state",
                                  "not_superseded", "wrong_head", "wrong_behavior", "zero_generation", "same_basis", "wrong_phase"])
def test_deadline_renews_only_once_for_a_committed_ordinary_basis_change(database, case):
    call = "d" * 32
    budget = {"generation": 1, "root": ROOT, "from": BASIS, "to": NEXT}
    context = {"head_sha": "f" * 40}
    artifact = {"phase": "reviewing", "review_context": context, "ordinary_budget": budget}
    code, behavior, link_call, link_state = None, "pr_review", call, "superseded"
    if case == "stopped": code = "stopping"
    elif case == "wrong_call": link_call = "e" * 32
    elif case == "wrong_from": budget["from"] = "e" * 64
    elif case == "wrong_to": budget["to"] = "e" * 64
    elif case == "wrong_link_state": link_state = "active"
    elif case == "wrong_head": context["head_sha"] = "e" * 40
    elif case == "wrong_behavior": behavior = "issue_review"
    elif case == "zero_generation": budget["generation"] = 0
    elif case == "same_basis": budget["to"] = BASIS
    elif case == "wrong_phase": artifact["phase"] = "resources_unknown"
    with sqlite3.connect(database) as conn:
        record(conn)
        if case != "not_superseded":
            review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                      changed_fields=["pull.body"], now=100)
        conn.execute("create table ordinary_review_links(root text primary key,call_id text not null,state text not null,generation integer)")
        conn.execute("insert into ordinary_review_links values (?,?,?,?)", (ROOT, link_call, link_state, 1))
        conn.execute("insert into calls(id,status,error_code,behavior,source,expected_head,artifact) values (?,?,?,?,?,?,?)",
                     (call, "running", code, behavior, "poise:behavior-chain", "f" * 40, json.dumps(artifact)))
    renewal = ordinary_review_evidence.DeadlineRenewal(database, call)
    assert renewal.consume() is (case == "valid")
    assert renewal.consume() is False
    if case == "valid":
        budget["generation"] = 2
        with sqlite3.connect(database) as conn:
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), call))
        assert renewal.consume() is False
        other, later = "e" * 32, "f" * 64
        with sqlite3.connect(database) as conn:
            review_evidence.record(conn, other, 0, 0, basis=NEXT, value=snapshot("next"))
            review_evidence.supersede(conn, other, 0, basis=NEXT, next_basis=later,
                                      changed_fields=["pull.body"], now=200)
            conn.execute("insert into ordinary_review_links values (?,?,?,?)", (other, call, "superseded", 2))
            budget.update(root=other, **{"from": NEXT, "to": later})
            conn.execute("update calls set artifact=? where id=?", (json.dumps(artifact), call))
        assert renewal.consume() is True
        assert renewal.consume() is False


@pytest.mark.parametrize("case", ["valid", "stopped", "wrong_owner", "wrong_last_call", "wrong_root",
                                  "wrong_epoch", "wrong_basis", "wrong_generation", "unchanged", "wrong_phase"])
def test_ordinary_deadline_does_not_consume_continuation_changes(database, case):
    call = "d" * 32
    budget = {"kind": "continuation", "generation": 1, "root": ROOT, "epoch": 0, "from": BASIS, "to": NEXT}
    link = {"root_call": ROOT, "basis": NEXT, "generation": 4}
    saved = {"owner": call, "last_call": call, "basis": NEXT, "generation": 4, "supersessions": 1}
    artifact = {"phase": "reviewing", "review_context": {"head_sha": "f" * 40},
                "ordinary_budget": budget, "review_resume": link}
    code = None
    if case == "stopped": code = "stopping"
    elif case == "wrong_owner": saved["owner"] = "e" * 32
    elif case == "wrong_last_call": saved["last_call"] = "e" * 32
    elif case == "wrong_root": link["root_call"] = "e" * 32
    elif case == "wrong_epoch": budget["epoch"] = 1
    elif case == "wrong_basis": saved["basis"] = "e" * 64
    elif case == "wrong_generation": link["generation"] = 3
    elif case == "unchanged": budget["to"] = BASIS
    elif case == "wrong_phase": artifact["phase"] = "resources_unknown"
    with sqlite3.connect(database) as conn:
        record(conn)
        review_evidence.supersede(conn, ROOT, 0, basis=BASIS, next_basis=NEXT,
                                  changed_fields=["pull.body"], now=100)
        conn.execute("insert into calls(id,status,artifact) values (?,?,?)",
                     (ROOT, "failed", json.dumps({"review_progress": saved})))
        conn.execute("insert into calls(id,status,error_code,behavior,source,expected_head,artifact) values (?,?,?,?,?,?,?)",
                     (call, "running", code, "pr_review", "poise:behavior-chain", "f" * 40, json.dumps(artifact)))
    renewal = ordinary_review_evidence.DeadlineRenewal(database, call)
    assert renewal.consume() is False
    assert renewal.consume() is False
