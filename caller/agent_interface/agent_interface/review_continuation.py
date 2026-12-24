"""Opt-in, receipt-owned continuation of structured review and finalization."""
from __future__ import annotations

import json
import math
import os
import re
import stat
import subprocess
import zlib
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from datetime import datetime
from functools import partial
from hashlib import sha256
from pathlib import Path
from time import monotonic, time
from uuid import uuid4

from . import caller_store, progress, resource_ownership, review_budget, review_evidence, review_receipt, review_repository, review_stages
from .atoms import CONTENT_REFUSAL
from .process_diagnostic import diagnostic_envelope

MAX_UNITS = 256
MAX_STORAGE_BYTES = 32_000_000
MAX_STALLED_ATTEMPTS = 2
FINALIZATION_RESERVE_SECONDS = 120
OBLIGATION_TIME_MS = 2 * review_budget.REVIEW_TIMEOUT_SECONDS * 1000
OBLIGATION_ATTEMPTS = 2 * (MAX_UNITS + 1) * 13
CHANGED_BEFORE_SUBMISSION = "material review basis changed before submission; inspect the current review inputs"
# Older versions saved the two aborts of a stuck provider without their code.
PROVIDER_OUTAGE = re.compile(r"(?:authentication_failed|review_provider_(?:blocked|error|exit)): "
                             r"|Provider (?:rate-limited|kept reconnecting)")
_request: ContextVar[tuple[str, str | None, int | None] | None] = ContextVar("review_continuation_request", default=None)
_input_hint: ContextVar[object | None] = ContextVar("review_input_hint", default=None)
_ordinary: ContextVar[tuple[str, str | None, int | None] | None] = ContextVar("ordinary_review_request", default=None)


class Continuation(review_budget.ReviewLimitError):
    def __init__(self, reason: str, result: dict, *, submission_failure: bool = False):
        held = result["outcome"] == "held"
        diagnostic = diagnostic_envelope(operation="github-interface.review-submission" if submission_failure else "provider.review",
                                         phase=progress.phase() or "analysis", outcome="held" if held else "exit", message=reason[:500],
                                         submission="uncertain" if result["publication_started"] else "none") if held or submission_failure else None
        super().__init__(reason, "review_continuation_held" if held else "review_continuation_required", diagnostic)
        self.result = {**result, "reason": reason}


class InputsChanged(Exception):
    def __init__(self, packet: str, *, gate_revoked: bool = False, stdout: str = "", stderr: str = ""):
        self.packet = packet
        self.gate_revoked = gate_revoked
        self.stdout = stdout
        self.stderr = stderr


@contextmanager
def request(slot: str | None, resume: str | None, units_per_call: int | None = None):
    if (resume or units_per_call is not None) and not slot:
        raise ValueError("review continuation arguments require --review-slot")
    if slot is not None and not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", slot):
        raise ValueError("review slot must be a bounded stable reviewer slot identity")
    if resume is not None and not re.fullmatch(r"[0-9a-f]{32}:[0-9]+", resume):
        raise ValueError("resume review must name ROOT_CALL_ID:GENERATION")
    if units_per_call is not None and not 1 <= units_per_call <= 32:
        raise ValueError("review unit limit must be between 1 and 32")
    token = _request.set((slot, resume, units_per_call) if slot is not None else None)
    hint_token = _input_hint.set(None)
    ordinary_token = _ordinary.set(None)
    try:
        yield
    finally:
        hint = _input_hint.get()
        if hint is not None and hasattr(hint, "close"):
            hint.close()
        _ordinary.reset(ordinary_token)
        _input_hint.reset(hint_token)
        _request.reset(token)


def enabled() -> bool:
    return _request.get() is not None


def select_automatically() -> bool:
    request = _request.get()
    return request is not None and request[1] is None and request[2] is not None


def ordinary_review() -> None:
    _ordinary.set(_request.get())
    _request.set(None)


def reselect_ordinary() -> bool:
    request = _ordinary.get()
    if request is None:
        return False
    _request.set(request)
    return True


def ordinary_restart_allowed(repository: str, number: str, actor: str, head: str, behavior: str) -> bool:
    """Require the original running, unsubmitted Call before ordinary replay."""
    bound = review_receipt._call.get()
    if bound is None or _ordinary.get() is None:
        return False
    database, call_id = bound
    with caller_store.connect(database) as conn:
        row = conn.execute("select status,error_code,actor,repo,pr_id,expected_head,behavior,"
                           "review_id,receipts,review_comments,head_sha,artifact from calls where id=?", (call_id,)).fetchone()
    if not row:
        return False
    status, code, owner, repo, pull, expected, kind, review_id, receipts, comments, observed, raw = row
    artifact = json.loads(raw or "{}")
    context = artifact.get("review_context") or {}
    failure = artifact.get("github_failure") or {}
    return (status == "running" and code is None and str(owner).lower() == actor.lower()
            and str(repo).lower() == repository.lower() and str(pull) == str(number) and expected == head
            and kind == behavior and all(value is None for value in (review_id, receipts, comments, observed))
            and artifact.get("phase") == "reviewing" and context.get("head_sha") == head
            and str(context.get("repository", "")).lower() == repository.lower()
            and str(context.get("pull_number")) == str(number) and failure.get("submission") in (None, "none"))


def prime_input_hint(pwd: str, pr: str) -> None:
    path = os.environ.get("AGENT_INTERFACE_REVIEW_HINT_DB")
    events = os.environ.get("AGENT_INTERFACE_REVIEW_EVENTS_DB")
    if not (path or events) or _input_hint.get() is not None:
        return
    from . import atoms, review_input_hint
    repository, number = atoms.repo_name(pr, pwd), int(atoms.pr_number(pr))
    if events:
        from .review_webhook_hint import ReviewHints
        _input_hint.set(ReviewHints(Path(events), repository, number, Path(path) if path else None))
    else:
        _input_hint.set(review_input_hint.MirrorHint(Path(path), repository, number))


def digest(value) -> str:
    return sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def matches_followup(issue: dict, effect: dict) -> bool:
    return (digest(issue.get("body")) == effect["body_sha"] and issue.get("title") == effect["title"]
            and str((issue.get("user") or {}).get("login", "")).lower() == effect["actor"].lower()
            and type(issue.get("number")) is int and issue["number"] > 0)


def analysis_basis(packet: dict, policy: str) -> str:
    # Do not hash volatile GitHub counters/timestamps on the pull object.
    requested, bound = _request.get(), review_receipt._call.get()
    if requested and requested[1] and bound:
        with caller_store.connect(bound[0]) as conn:
            original = _artifact(conn, requested[1].split(":")[0])
        finalization = original.get("review_progress", {}).get("finalization", {})
        effect = finalization.get("followup")
        if effect:
            # Only our exact original issue may be removed from the live basis.
            # A missing search result never proves its creation failed.
            issues = packet.get("linked_issues", [])
            matches = [issue for issue in issues if matches_followup(issue, effect)]
            if len(matches) == 1:
                packet = {**packet, "linked_issues": [issue for issue in issues if issue is not matches[0]]}
    pull = packet["pull"]
    material = {key: value for key, value in packet.items() if key != "pull"}
    return digest({"packet": material, "base": pull["base"]["sha"], "title": pull["title"],
                   "body": pull.get("body") or "", "policy": policy})


def changed_fields(old: dict, fresh: dict, *, identity_changed: bool = False) -> list[str]:
    """Record which material inputs moved, without storing their contents."""
    changed = [key for key in sorted(set(old) | set(fresh))
               if key != "pull" and old.get(key) != fresh.get(key)]
    if old["pull"]["base"]["sha"] != fresh["pull"]["base"]["sha"]:
        changed.append("pull.base.sha")
    for key in ("title", "body"):
        if old["pull"].get(key) != fresh["pull"].get(key):
            changed.append("pull." + key)
    if not changed and identity_changed:
        changed.append("analysis identity changed; packet fields unchanged")
    return changed


def _artifact(conn, call_id: str) -> dict:
    row = conn.execute("select artifact from calls where id=?", (call_id,)).fetchone()
    if row is None:
        raise RuntimeError("review continuation lacks its original native receipt")
    return json.loads(row[0] or "{}")


def _write(conn, call_id: str, artifact: dict) -> None:
    encoded = json.dumps(artifact)
    if len(encoded.encode()) > 128 * 1024:
        raise RuntimeError("review continuation exceeds its receipt bound")
    conn.execute("update calls set artifact=? where id=?", (encoded, call_id))


def replaced_head_checkpoint(conn, root: str, original: dict, identity: tuple, slot: str, head: str) -> bool:
    """Prove an old head's claimant stopped without publication or resources."""
    try:
        saved = original["review_progress"]
        previous = conn.execute("select actor,behavior,repo,pr_id,model,source,status,action,outcome,error_code,expected_head,head_sha, "
                                "review_id,receipts,review_comments,artifact,resource_ownership,resources_settled_at "
                                "from calls where id=?", (saved["last_call"],)).fetchone()
        if not previous:
            return False
        (actor, behavior, repo, number, model, source, status, action, outcome, code, expected, observed,
         review_id, receipts, comments, raw, ownership, settled) = previous
        artifact = json.loads(raw or "{}")
        link = artifact.get("review_resume") or {}
        return ((actor, behavior, repo, number, model, source) == identity
                and status == "superseded" and action is None and outcome == "superseded"
                and code is None
                and expected == head and isinstance(observed, str) and re.fullmatch(r"[0-9a-f]{40}", observed)
                and observed != head and all(value is None for value in (review_id, receipts, comments))
                and artifact.get("phase") == "reviewing" and artifact.get("review_response") is None
                and (artifact.get("github_failure") or {}).get("submission") != "uncertain"
                and (artifact.get("review_context") or {}).get("head_sha") == head
                and link.get("root_call") == root and link.get("basis") == saved.get("basis")
                and link.get("generation") == saved.get("generation") and link.get("slot") == slot
                and saved.get("phase") == "analyzing" and saved.get("owner") in {None, saved["last_call"]}
                and not saved.get("publisher") and not saved.get("finalization")
                and resource_ownership.publication_released(settled, ownership, artifact))
    except (ValueError, TypeError, KeyError, AttributeError):
        return False


def provider_outage(reason: str | None) -> bool:
    """Whether the provider cut a review off without judging its content."""
    return reason is not None and PROVIDER_OUTAGE.match(reason) is not None and CONTENT_REFUSAL not in reason


def saved_review(artifact: dict) -> dict | None:
    """Read a saved review. Older versions held one that an outage had cut off."""
    saved = artifact.get("review_progress")
    if saved and saved["phase"] == "held" and provider_outage(saved.get("reason")):
        saved["phase"] = "paused"
    return saved


def fund_changed_basis(saved: dict) -> None:
    """Retain lifetime charges while funding one verified new analysis basis."""
    saved["allowance_ms"] = saved["spent_ms"] + OBLIGATION_TIME_MS
    saved["attempt_limit"] = saved["attempts"] + OBLIGATION_ATTEMPTS
    saved["basis_retained_bytes"] = 0


def native_file_inputs(command: list[str], root: Path) -> list[dict]:
    """Capture the controller-created prompt and schema files before launch."""
    root = Path(root).resolve(strict=True)
    files = []
    for flag in ("--prompt-file", "--output-schema", "--json-schema"):
        positions = [index for index, item in enumerate(command) if item == flag]
        if len(positions) > 1 or positions and positions[0] + 1 >= len(command):
            raise ValueError("provider input file arguments are ambiguous")
        if not positions:
            continue
        value = command[positions[0] + 1]
        if flag == "--json-schema" and value.lstrip().startswith("{"):
            continue
        path = Path(value)
        if path.parent.resolve(strict=True) != root or path.name not in {"prompt.txt", "verdict.schema.json", "receipt.schema.json"}:
            raise ValueError("provider input file escaped its owned review directory")
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            before = os.fstat(descriptor)
            if not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid() or before.st_size > review_evidence.MAX_RECORD_BYTES:
                raise ValueError("provider input file is not a bounded owned file")
            with os.fdopen(descriptor, "rb", closefd=False) as source:
                raw = source.read(review_evidence.MAX_RECORD_BYTES + 1)
            after = os.fstat(descriptor)
            if len(raw) != before.st_size or (before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns):
                raise ValueError("provider input file changed while it was captured")
            files.append({"flag": flag, "name": path.name, "sha256": sha256(raw).hexdigest(), "content": raw.decode("utf-8")})
        finally:
            os.close(descriptor)
    return files


def current_analysis_identity(identity: dict, packet: dict, *, priority: str | None, round_number: int, cap: int) -> str:
    """Rebuild the same policy identity as a fresh managed review admission."""
    from . import atoms, pr_approve, pr_review, review_cap
    from .model_catalog import CATALOG

    if not 1 <= round_number <= cap:
        raise ValueError("current review round configuration is invalid")
    module = pr_review if identity["behavior"] == "pr_review" else pr_approve
    spec = CATALOG.review_model(identity["behavior"], identity["model"])
    tools = [review_repository.INSPECTION_RULE] if spec.provider == "claude" else []
    capped = round_number == cap
    policy = atoms.STRUCTURED_POLICY + " " + review_repository.REQUEST_POLICY
    round_policy = review_cap.round_policy(round_number, cap, capped)
    policy = " ".join(part for part in (policy, round_policy) if part)
    raw = json.dumps(packet)
    text = atoms.prompt(policy, module.SEVERITY, module.RULES, raw, tools, identity["note"], priority)
    system = module.SYSTEM + " " + review_repository.POLICY
    material = atoms.analysis_policy(system, text, raw) + "\n" + json.dumps([capped, round_number, cap])
    return analysis_basis(packet, material + "\n" + identity["scope"])


def probe_held(database, root: str, generation: int, fetch, *, note_sha: str | None = None,
               scope_sha: str | None = None, current_analysis=None) -> dict:
    """Compare a released hold with its actual current review packet."""
    def snapshot():
        with caller_store.connect(database) as conn:
            row = conn.execute("select actor,behavior,repo,pr_id,model,source,artifact from calls where id=?", (root,)).fetchone()
            if not row:
                raise ValueError("held review root is missing")
            actor, behavior, repo, number, model, source, raw = row
            saved = json.loads(raw or "{}").get("review_progress", {})
            reason = saved.get("reason", "")
            budget = (reason.startswith("cumulative review time allowance exhausted") and analysis_remaining_ms(saved) <= 0
                      or reason.startswith("cumulative review execution attempts exhausted")
                      and saved.get("attempts", 0) >= saved.get("attempt_limit", OBLIGATION_ATTEMPTS)
                      or reason == "cumulative retained review storage allowance exhausted")
            # Whatever stopped a standalone review, a fresh launch on the same
            # inputs is refused. A behavior chain rechecks only budget holds.
            standalone = source in {"poise:review-new-prs", "poise:approve-prs"}
            if saved.get("phase") != "held" or saved.get("owner") is not None or saved.get("generation") != generation \
                    or not (budget or standalone) or saved.get("finalization") or saved.get("publisher"):
                raise ValueError("review is not a released budget hold")
            last = saved.get("last_call")
            item = conn.execute("select actor,behavior,repo,pr_id,model,source,status,action,outcome,head_sha,review_id,receipts,"
                                "review_comments,error_code,artifact,resource_ownership,resources_settled_at,prompt,expected_head from calls where id=?",
                                (last,)).fetchone()
            if not item:
                raise ValueError("held review Call is missing")
            (last_actor, last_behavior, last_repo, last_number, last_model, last_source, status, action, outcome, head,
             review_id, receipts, comments, code, last_raw, ownership, settled, note, expected_head) = item
            last_artifact = json.loads(last_raw or "{}")
            link, context = last_artifact.get("review_resume") or {}, last_artifact.get("review_context") or {}
            slot = link.get("slot")
            valid = ((actor, behavior, repo, number, model, source) == (last_actor, last_behavior, last_repo, last_number, last_model, last_source)
                     and behavior in {"pr_review", "pr_approve"} and status == "failed" and action == "not_started"
                     and outcome in {"incomplete", "preflight_failed"} and (standalone or code == "review_continuation_held")
                     and all(value is None for value in (head, review_id, receipts, comments))
                     and last_artifact.get("phase") == "reviewing" and last_artifact.get("review_response") is None
                     and link.get("root_call") == root and link.get("generation") == generation and link.get("basis") == saved.get("basis")
                     and isinstance(slot, str) and context.get("model") == model
                     and context.get("repository") == repo and str(context.get("pull_number")) == str(number)
                     and context.get("head_sha") == expected_head
                     and re.fullmatch(r"[0-9a-f]{40}", str(context.get("head_sha", "")))
                     and re.fullmatch(r"[0-9a-f]{64}", str(context.get("analysis_sha", "")))
                     and saved.get("basis") == digest({"analysis": context["analysis_sha"], "actor": actor,
                                                       "behavior": behavior, "model": model, "slot": slot,
                                                       "policy": review_budget.REVIEW_POLICY})
                     and resource_ownership.publication_released(settled, ownership, last_artifact))
            if not valid:
                raise ValueError("held review lacks matching no-write and resource-release proof")
            exists = conn.execute("select 1 from sqlite_master where type='table' and name='review_evidence_inputs'").fetchone()
            try:
                old = review_evidence.basis_packet(conn, root, saved.get("supersessions", 0)) if exists else None
            except (ValueError, RuntimeError, TypeError):
                old = None
            epoch_row = conn.execute("select baseline_missing from review_evidence_epochs where root=? and epoch=?",
                                     (root, saved.get("supersessions", 0))).fetchone() if exists else None
            if old is None and current_analysis is None:
                raise ValueError("held review's original input packet is unavailable")
            if old is not None and (old.get("repository"), str(old.get("pull_number")), old.get("head_sha")) != (repo, str(number), context["head_sha"]):
                raise ValueError("held review packet differs from its admitted target")
            return {"root": root, "last_call": last, "generation": generation, "actor": actor, "behavior": behavior,
                    "repository": repo, "number": str(number), "head": context["head_sha"], "model": model, "slot": slot,
                    "source": source, "basis": saved["basis"], "packet": old,
                    "basis_available": old is not None and not (epoch_row and epoch_row[0]),
                    "analysis_sha": context["analysis_sha"], "note": note or "", "scope": last_artifact.get("review_scope") or "",
                    "note_sha": sha256((note or "").encode()).hexdigest(),
                    "scope_sha": sha256((last_artifact.get("review_scope") or "").encode()).hexdigest()}

    before = snapshot()
    if any(value is not None and not re.fullmatch(r"[0-9a-f]{64}", value) for value in (note_sha, scope_sha)):
        raise ValueError("current review configuration hash is invalid")
    fresh = fetch(before)
    if not isinstance(fresh, dict) or (fresh.get("repository"), str(fresh.get("pull_number")), fresh.get("head_sha")) != \
            (before["repository"], before["number"], before["head"]):
        raise ValueError("current review packet differs from the held target")
    old_analysis = before["analysis_sha"] if current_analysis else analysis_basis(before["packet"], "")
    new_analysis = current_analysis(before, fresh) if current_analysis else analysis_basis(fresh, "")
    if not isinstance(new_analysis, str) or not re.fullmatch(r"[0-9a-f]{64}", new_analysis):
        raise ValueError("current review analysis identity is invalid")
    old_digest = digest({"analysis": old_analysis, "note": before["note_sha"], "scope": before["scope_sha"]})
    fresh_digest = digest({"analysis": new_analysis, "note": note_sha or before["note_sha"], "scope": scope_sha or before["scope_sha"]})
    if snapshot() != before:
        raise ValueError("held review changed during input observation")
    return {key: before[key] for key in ("root", "last_call", "generation", "actor", "behavior", "repository", "number", "head", "model", "slot", "source", "basis")} | {
        "changed": old_digest != fresh_digest, "old_input_sha": old_digest, "input_sha": fresh_digest,
        "basis_available": before["basis_available"]}


def record_evidence_gap(conn, call_id: str, current: dict, root: str, epoch: int, coverage: str, *,
                        message: str = "Superseded review replay evidence is incomplete or unverified.") -> None:
    if coverage == "native_stream_recorded":
        return
    if coverage == "incomplete":
        baseline = conn.execute("select baseline_missing from review_evidence_epochs where root=? and epoch=?",
                                (root, epoch)).fetchone()
        row = conn.execute("select sequence from review_evidence_inputs where root=? and epoch=? "
                           "order by sequence desc limit 1", (root, epoch)).fetchone()
        if row is not None and baseline is not None and baseline[0] == 0:
            try:
                event = review_evidence.read_item(conn, root, epoch, sequence=row[0])
            except (ValueError, RuntimeError, TypeError):
                event = None
            if isinstance(event, dict) and event.get("type") == "native_incomplete" and event.get("cause") == "InputsChanged":
                message = "Review inputs changed and interrupted the provider; the recorded provider stream is incomplete."
    current["review_evidence_gap"] = {"root_call": root, "epoch": epoch, "coverage": coverage}
    diagnostic = diagnostic_envelope(operation="caller.review-evidence", phase="analysis", outcome="incomplete_evidence",
                                     severity="warning", message=message, call_id=call_id)
    conn.execute("update calls set diagnostic=case when diagnostic is null or "
                 "(json_valid(diagnostic) and json_extract(diagnostic,'$.operation')='github-interface.review-context' "
                 "and coalesce(json_extract(diagnostic,'$.severity'),'')<>'error') "
                 "then ? else diagnostic end where id=?",
                 (json.dumps(diagnostic), call_id))


def authority(conn, call_id: str, artifact: dict, *, publishing: bool = False) -> str | None:
    """Use the same transaction as response retention / the native POST fence."""
    link = artifact.get("review_resume")
    if link is None:
        return None
    original = _artifact(conn, link["root_call"])
    saved = original["review_progress"]
    if saved["owner"] != call_id or saved["generation"] != link["generation"] \
            or saved["phase"] != "finalizing" or not saved.get("complete") \
            or saved["basis"] != link["basis"] or saved.get("publisher") \
            or artifact["review_context"]["analysis_sha"] != link["analysis_sha"] \
            or digest(artifact.get("verification_candidates", {})) != link["verification_sha"]:
        raise RuntimeError("review continuation has no complete, exclusively reserved finalization")
    finalization = saved.get("finalization", {})
    if link.get("publication_call", call_id) != finalization.get("call", call_id):
        raise RuntimeError("review continuation differs from its original publication identity")
    response_sha = finalization.get("response_sha")
    if response_sha and digest(artifact.get("review_response")) != response_sha:
        raise RuntimeError("retained review response differs from its original finalization")
    if publishing:
        if finalization and finalization["step"] != "submitting":
            raise RuntimeError("review finalization has not reserved its original submission")
        if finalization.get("followup") and not finalization["followup"].get("issue"):
            raise RuntimeError("original follow-up creation must be reconciled before review submission")
        saved.update(phase="publishing", publisher=finalization.get("call", call_id))
        _write(conn, link["root_call"], original)
    # Saved reviews from before partial-source support only reached this
    # point with complete source coverage.
    return saved.get("coverage", "complete")


def reconciled(call_id: str, receipt: dict) -> bool:
    bound = review_receipt._call.get()
    if not enabled() or bound is None or bound[1] != call_id:
        return False
    with caller_store.connect(bound[0]) as conn:
        current = _artifact(conn, call_id)
        link = current.get("review_resume")
        if not link or current.get("review_reconciliation") != receipt:
            return False
        saved = _artifact(conn, link["root_call"])["review_progress"]
        return (saved["owner"] == call_id and saved["generation"] == link["generation"]
                and saved.get("publisher") == receipt["review_response"]["invocation_id"]
                and digest(receipt["review_response"]) == saved["finalization"]["response_sha"])


class Session:
    def __init__(self, packet: str, model: str):
        from . import RESPONSES
        bound, requested = review_receipt._call.get(), _request.get()
        if bound is None or requested is None:
            raise RuntimeError("review continuation requires a bound native invocation and slot")
        self.database, self.call = bound
        self.responses = RESPONSES
        slot, resume, self.units_per_call = requested
        self.root = resume.split(":")[0] if resume else self.call
        self.saved = {}
        self.finalization = None
        self.evidence_gap = None
        transitioned = False
        expected = int(resume.split(":")[1]) if resume else 0
        self.generation = expected
        self.meter = monotonic()
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            current = _artifact(conn, self.call)
            row = conn.execute(f"select actor,behavior,status,{resource_ownership.MANAGED_CALLS},source,expected_head,repo,pr_id from calls where id=?",
                               (self.call,)).fetchone()
            if row[2] != "running" or not row[3] or row[1] not in {"pr_review", "pr_approve"}:
                raise RuntimeError("review continuation requires a running managed PR review")
            context = current["review_context"]
            if (context["head_sha"], context["repository"], str(context["pull_number"])) != (row[5], row[6], str(row[7])):
                raise RuntimeError("review continuation differs from its admitted target")
            basis = digest({"analysis": current["review_context"]["analysis_sha"], "actor": row[0],
                            "behavior": row[1], "model": model, "slot": slot, "policy": review_budget.REVIEW_POLICY})
            if not resume:
                existing = conn.execute("select id,artifact from calls where repo=? and pr_id=? and actor=? and behavior=? "
                    "and json_extract(artifact,'$.review_progress.source_replaced_by') is null "
                    "and json_extract(artifact,'$.review_progress.head_replaced_by') is null "
                    "and (json_extract(artifact,'$.review_progress.basis')=? or "
                    "(json_extract(artifact,'$.review_progress.finalization.slot')=? "
                    "and json_extract(artifact,'$.review_context.head_sha')=? "
                    "and json_extract(artifact,'$.review_context.context_sha')=?) or "
                    "(source=? and model=? and json_extract(artifact,'$.review_resume.slot')=? "
                    "and json_extract(artifact,'$.review_context.head_sha')=? "
                    "and json_extract(artifact,'$.review_progress.phase')='held' "
                    "and (json_extract(artifact,'$.review_progress.reason') like 'cumulative review time allowance exhausted%' "
                    "or json_extract(artifact,'$.review_progress.reason') like 'cumulative review execution attempts exhausted%' "
                    "or json_extract(artifact,'$.review_progress.reason')='cumulative retained review storage allowance exhausted'))) "
                    "order by json_extract(artifact,'$.review_progress.finalization.slot') is not null desc, started_at desc limit 1",
                    (json.loads(packet)["repository"], str(json.loads(packet)["pull_number"]), row[0], row[1], basis,
                     slot, current["review_context"]["head_sha"], current["review_context"]["context_sha"],
                     row[4], model, slot, current["review_context"]["head_sha"])).fetchone()
                if existing:
                    previous = json.loads(existing[1])
                    identity = (row[0], row[1], row[6], row[7], model, row[4])
                    if replaced_head_checkpoint(conn, existing[0], previous, identity, slot, context["head_sha"]):
                        previous["review_progress"]["head_replaced_by"] = self.call
                        _write(conn, existing[0], previous)
                        current["prior_superseded_review"] = existing[0]
                        _write(conn, self.call, current)
                        existing = None
                if existing:
                    self.root = existing[0]
                    self.saved = saved_review(json.loads(existing[1]))
                    self.generation = self.saved["generation"]
                    # A standalone PR can return to the exact packet it had
                    # before an edit. Keep the original budget and ownership.
                    paused = self.saved["phase"] == "paused" or (
                        self.saved["phase"] == "held" and self.saved.get("reason") == CHANGED_BEFORE_SUBMISSION)
                    waiting_for_source = self.saved["phase"] == "awaiting_source"
                    held_budget = self.saved["phase"] == "held" and self.saved["basis"] != basis and (
                        self.saved.get("reason", "").startswith("cumulative review time allowance exhausted")
                        or self.saved.get("reason", "").startswith("cumulative review execution attempts exhausted")
                        or self.saved.get("reason") == "cumulative retained review storage allowance exhausted")
                    reason = self.saved.get("reason", "")
                    unchanged_budget = (self.saved["phase"] == "held" and self.saved["basis"] == basis
                        and self.saved["owner"] is None and not self.saved.get("finalization") and not self.saved.get("publisher")
                        and (reason.startswith("cumulative review time allowance exhausted") and analysis_remaining_ms(self.saved) <= 0
                             or reason.startswith("cumulative review execution attempts exhausted")
                             and self.saved["attempts"] >= self.saved.get("attempt_limit", OBLIGATION_ATTEMPTS)
                             or reason == "cumulative retained review storage allowance exhausted"))
                    if unchanged_budget:
                        previous = conn.execute("select actor,behavior,repo,pr_id,model,source,status,action,outcome,head_sha,review_id,receipts,"
                                                "review_comments,error_code,artifact,resource_ownership,resources_settled_at,expected_head from calls where id=?",
                                                (self.saved.get("last_call"),)).fetchone()
                        if previous:
                            (prev_actor, prev_behavior, prev_repo, prev_number, prev_model, prev_source, status, action, outcome, head,
                             review_id, receipts, comments, code, prev_raw, ownership, settled, prev_expected) = previous
                            prev_artifact = json.loads(prev_raw or "{}")
                            prev_link = prev_artifact.get("review_resume") or {}
                            safe = ((prev_actor, prev_behavior, prev_repo, prev_number, prev_model, prev_source)
                                    == (row[0], row[1], row[6], row[7], model, row[4])
                                    and status == "failed" and action == "not_started" and outcome in {"incomplete", "preflight_failed"}
                                    and code == "review_continuation_held" and all(value is None for value in (head, review_id, receipts, comments))
                                    and prev_artifact.get("phase") == "reviewing" and prev_artifact.get("review_response") is None
                                    and prev_expected == context["head_sha"]
                                    and (prev_artifact.get("review_context") or {}).get("analysis_sha") == context["analysis_sha"]
                                    and prev_link.get("root_call") == self.root and prev_link.get("generation") == self.generation
                                    and prev_link.get("basis") == basis and prev_link.get("slot") == slot
                                    and resource_ownership.publication_released(settled, ownership, prev_artifact))
                            if safe:
                                self.generation += 1
                                self.saved.update(generation=self.generation, last_call=self.call)
                                original = _artifact(conn, self.root)
                                original["review_progress"] = self.saved
                                _write(conn, self.root, original)
                                current["review_resume"] = {"root_call": self.root, "generation": self.generation, "basis": basis,
                                    "slot": slot, "analysis_sha": context["analysis_sha"],
                                    "verification_sha": digest(current.get("verification_candidates", {}))}
                                _write(conn, self.call, current)
                                conn.commit()
                                self.stop(reason)
                    if not (((paused and row[4] in {"poise:review-new-prs", "poise:approve-prs"} or waiting_for_source)
                             and self.saved["basis"] == basis or held_budget)
                            and self.saved["owner"] is None and not self.saved.get("finalization")
                            and not self.saved.get("publisher")):
                        self.stop(f"saved review already exists; resume {self.root}:{self.generation}")
                    expected = self.generation
                    resume = f"{self.root}:{expected}"
            original = _artifact(conn, self.root)
            saved = saved_review(original)
            if saved:
                self.saved = saved
            if resume:
                refreshed_basis = False
                if not saved:
                    self.stop("review continuation checkpoint is missing")
                original_source = conn.execute("select source from calls where id=?", (self.root,)).fetchone()[0]
                if original_source != row[4]:
                    self.stop("review continuation belongs to a different launch source")
                if saved["phase"] in {"finalizing", "publishing"} and not saved.get("finalization"):
                    self.stop(f"review finalization belongs to Call {saved.get('publisher') or saved['owner']}; reconcile that Call")
                self.finalization = saved.get("finalization")
                reconciling = self.finalization and self.finalization["step"] == "submitting"
                waiting_for_source = saved["phase"] == "awaiting_source" and not saved.get("source_replaced_by")
                if saved["generation"] != expected and not (waiting_for_source and expected == saved.get("source_resume_generation")):
                    self.stop("review continuation generation changed; refresh the saved receipt")
                expected = saved["generation"]
                previous = conn.execute("select status,resources_settled_at,resource_ownership,artifact,review_id,receipts,head_sha from calls where id=?",
                                        (saved["last_call"],)).fetchone()
                if not previous or previous[0] == "running" or not resource_ownership.publication_released(
                        previous[1], previous[2], json.loads(previous[3] or "{}")):
                    self.stop("previous review claimant has not released its resources")
                if waiting_for_source:
                    no_write = conn.execute("select 1 from calls where id=? and status='failed' and action='not_started' "
                        "and outcome='preflight_failed' and error_code=? and review_id is null and receipts is null "
                        "and head_sha is null and json_extract(artifact,'$.phase')='reviewing' "
                        "and json_extract(artifact,'$.review_response') is null",
                        (saved["last_call"], review_repository.SOURCE_UNAVAILABLE)).fetchone()
                    if not no_write or saved.get("manifest") or self.finalization or saved.get("publisher"):
                        self.stop("previous review did not prove a source failure before publication")
                    saved.pop("source_resume_generation", None)
                    if requested[1] is None:
                        # A fresh admission must yield its first checkpoint on
                        # its own Call. Carry forward the source-read charges.
                        retired = {**saved, "source_replaced_by": self.call}
                        _write(conn, self.root, {**original, "review_progress": retired})
                        self.root, original, expected = self.call, current, 0
                elif saved["phase"] == "awaiting_source":
                    self.stop("review source acquisition was replaced by a later Call")
                if saved["basis"] != basis and not reconciling:
                    previous_artifact = json.loads(previous[3] or "{}")
                    previous_identity = conn.execute("select actor,behavior,repo,pr_id,model from calls where id=?", (saved["last_call"],)).fetchone()
                    old_response = previous_artifact.get("review_response")
                    unsubmitted_finalization = (self.finalization is not None
                        and self.finalization.get("step") in {"remap", "ready"}
                        and not self.finalization.get("followup")
                        and old_response is not None
                        and self.finalization.get("response_sha") == digest(old_response))
                    old_context = previous_artifact.get("review_context") or {}
                    old_analysis = old_context.get("analysis_sha")
                    refreshed_basis = (isinstance(old_analysis, str) and bool(re.fullmatch(r"[0-9a-f]{64}", old_analysis))
                        and old_analysis != context.get("analysis_sha"))
                    reason = saved.get("reason", "")
                    budget_hold = saved["phase"] == "held" and saved.get("owner") is None and refreshed_basis and (
                        reason.startswith("cumulative review time allowance exhausted") and analysis_remaining_ms(saved) <= 0
                        or reason.startswith("cumulative review execution attempts exhausted")
                        and saved["attempts"] >= saved.get("attempt_limit", OBLIGATION_ATTEMPTS)
                        or reason == "cumulative retained review storage allowance exhausted")
                    safe = (waiting_for_source or saved["phase"] in {"paused", "finalizing"} or saved["phase"] == "held"
                            and (saved.get("reason") == CHANGED_BEFORE_SUBMISSION or budget_hold)) \
                        and (self.finalization is None and old_response is None or unsubmitted_finalization) \
                        and not saved.get("publisher") \
                        and previous_identity == (row[0], row[1], row[6], row[7], model) \
                        and previous_artifact.get("phase") == "reviewing" \
                        and all(value is None for value in previous[4:]) \
                        and previous_artifact.get("review_resume", {}).get("slot") == slot
                    if not safe:
                        self.stop("material review basis changed; saved analysis and repair verifications are invalid")
                    transitioned = True
                    review_evidence.initialize(conn)
                    old_epoch = saved.get("supersessions", 0)
                    review_evidence.revive_idle(conn, self.root, old_epoch, saved["basis"])
                    try:
                        old_packet = review_evidence.basis_packet(conn, self.root, old_epoch)
                        fields = changed_fields(old_packet, json.loads(packet), identity_changed=refreshed_basis) if old_packet else ["prior inputs unavailable"]
                    except (ValueError, RuntimeError, KeyError, TypeError):
                        old_packet = None
                        fields = ["prior inputs unavailable"]
                    evidence_status = review_evidence.supersede(conn, self.root, old_epoch, basis=saved["basis"],
                                              next_basis=basis, changed_fields=fields, now=time())
                    if old_packet is None and evidence_status == "native_stream_recorded":
                        evidence_status = "incomplete"
                        conn.execute("update review_evidence_epochs set coverage=? where root=? and epoch=?",
                                     (evidence_status, self.root, old_epoch))
                    saved["superseded_evidence"] = {"epoch": old_epoch, "coverage": evidence_status}
                    if evidence_status != "native_stream_recorded":
                        self.evidence_gap = (old_epoch, evidence_status)
                    saved["superseded_basis"] = saved["basis"]
                    saved["supersessions"] = saved.get("supersessions", 0) + 1
                    saved["superseded_fields"] = fields
                    if self.finalization:
                        saved["superseded_finalization"] = saved.pop("finalization")
                        self.finalization = None
                    for key in ("checkpoint", "manifest", "coverage", "unit", "required_units", "last_progress_at", "progress_call", "reason"):
                        saved.pop(key, None)
                    saved.update(basis=basis, phase="analyzing", complete=False)
                elif saved["phase"] != "held":
                    review_evidence.initialize(conn)
                    epoch = saved.get("supersessions", 0)
                    if review_evidence.revive_idle(conn, self.root, epoch, saved["basis"]):
                        for key in ("checkpoint", "manifest", "coverage", "unit", "required_units", "last_progress_at", "progress_call", "reason"):
                            saved.pop(key, None)
                        saved.update(phase="analyzing", complete=False)
                        self.evidence_gap = (epoch, "incomplete")
                if saved["phase"] == "held" and not (requested[1] is None and saved.get("reason") == CHANGED_BEFORE_SUBMISSION):
                    self.stop(saved["reason"])
                if self.finalization:
                    publisher = _artifact(conn, self.finalization["call"])
                    identity = conn.execute("select actor,behavior from calls where id=?", (self.finalization["call"],)).fetchone()
                    if identity != row[:2] or self.finalization["slot"] != slot:
                        self.stop("material review basis changed; original finalization identity differs")
                    response = publisher.get("review_response")
                    if not self.finalization.get("response_sha") or digest(response) != self.finalization["response_sha"]:
                        self.stop("retained review response differs from its original finalization")
                    context = current["review_context"]
                    if any(response.get(key) != context.get(key) for key in
                           ("repository", "pull_number", "head_sha", "context_sha", "model")):
                        self.stop("material review basis changed; original finalization cannot publish")
                self.settled_ms = saved["spent_ms"]
                used = review_budget.usage()
                saved["spent_ms"] += math.ceil((used["used_seconds"] if used else 0) * 1000)
                if refreshed_basis:
                    fund_changed_basis(saved)
            else:
                if saved is not None:
                    self.stop("review continuation already exists on this Call")
                self.settled_ms = 0
                used = review_budget.usage()
                saved = {"basis": basis, "generation": 0, "phase": "analyzing", "owner": None,
                         "allowance_ms": OBLIGATION_TIME_MS,
                         "spent_ms": math.ceil((used["used_seconds"] if used else 0) * 1000),
                         "retained_bytes": 0, "basis_retained_bytes": 0, "attempts": 0, "complete": False}
            cut_off = provider_outage(saved.get("reason"))
            if cut_off:
                del saved["reason"]
            saved.update(owner=self.call, last_call=self.call, generation=expected + 1,
                         phase="publishing" if self.finalization and self.finalization["step"] == "submitting"
                         else "finalizing" if self.finalization else "analyzing")
            self.saved = saved
            self.generation = saved["generation"]
            original["review_progress"] = saved
            _write(conn, self.root, original)
            current = _artifact(conn, self.call)
            if self.evidence_gap:
                record_evidence_gap(conn, self.call, current, self.root, *self.evidence_gap)
            if self.finalization:
                current["review_response"] = response
                if self.finalization["step"] == "submitting":
                    current["phase"] = "submitting_review"
                elif self.finalization.get("followup"):
                    current["phase"] = "filing_followup"
            if self.finalization:
                from . import utc_stamp
                publisher_row = conn.execute("select started_at from calls where id=?", (self.finalization["call"],)).fetchone()
                try:
                    publisher_started_at = utc_stamp(publisher_row[0]) if publisher_row else None
                except (TypeError, ValueError, OSError, OverflowError):
                    publisher_started_at = None
                if publisher_started_at is None:
                    self.stop("original finalization lacks its publication start")
                publication = {"publication_call": self.finalization["call"],
                               "publisher_started_at": publisher_started_at}
            else:
                publication = {}
            # The link names the basis the resumed computation ran against. A
            # reconciling resume tolerates live packet drift, so the live basis
            # would disagree with the checkpoint copied from saved progress.
            current["review_resume"] = {"root_call": self.root, "generation": self.generation, "basis": saved["basis"],
                                       "slot": slot,
                                       "analysis_sha": current["review_context"]["analysis_sha"],
                                       "verification_sha": digest(current.get("verification_candidates", {})),
                                       **publication}
            self.retain_progress(conn, saved, current)
        if self.evidence_gap:
            progress.review_evidence_warning()
        self.meter = monotonic()
        self.live_packet = packet
        self.packet = packet
        if saved.get("checkpoint"):
            self.state = self.read(saved["checkpoint"])
            if cut_off:
                # An outage is not an attempt at the group it cut off.
                self.state["stalled"] = max(0, self.state["stalled"] - 1)
            self.manifest = self.read(saved["manifest"])
            self.packet = self.read(self.manifest["packet"])
            # A resumed analysis still covers changes since its original
            # packet, including edits that happened between invocations.
            since = json.loads(self.packet)["pull"].get("_caller_issue_since")
            if since is not None:
                live = json.loads(packet)
                live["pull"]["_caller_issue_since"] = since
                self.live_packet = json.dumps(live, ensure_ascii=False, separators=(",", ":"))
        else:
            self.state = {"unit": 0, "results": [], "inspection": [], "pending": [],
                          "provisional": [], "verified": {}, "stalled": 0}
            self.manifest = None
        if saved["phase"] == "analyzing":
            self.require_basis(packet, prior_missing=bool(resume) and not transitioned and self.root != self.call)
        if self.finalization:
            if self.state["unit"] != len(self.manifest["units"]) + 1 \
                    or len(self.state["results"]) != self.state["unit"]:
                self.stop("retained finalization lacks complete source and integration evidence")
            for reference in self.state["results"]:
                self.result(reference)

    def retain_finalization(self, verdict: dict, head: str, step: str) -> None:
        review_receipt.retain_verdict(verdict, head)
        reference = self.put(verdict)
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            current = _artifact(conn, self.call)
            finalization = saved.get("finalization", {"call": self.call, "slot": _request.get()[0]})
            finalization.update(verdict=reference, step=step, response_sha=digest(current["review_response"]))
            saved["finalization"] = self.finalization = finalization
            _write(conn, self.root, original)

    def begin_review(self, action: str) -> None:
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            saved["finalization"].update(step="submitting", action=action)
            self.finalization = saved["finalization"]
            _write(conn, self.root, original)

    def submission_failure(self, reason: str, *, no_write: bool) -> None:
        """Resume the retained verdict or reconcile its possible publication."""
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            current = _artifact(conn, self.call)
            evidence = current.get("github_failure")
            if (not isinstance(evidence, dict) or evidence.get("call_id") != self.call
                    or evidence.get("submission") != ("none" if no_write else "uncertain")
                    or current.get("phase") != ("reviewing" if no_write else "submitting_review")
                    or not saved.get("finalization") or saved["finalization"].get("step") != "submitting"
                    or saved["finalization"].get("followup")):
                self.stop("review submission evidence changed before recovery")
            saved["spent_ms"] += math.ceil((monotonic() - self.meter) * 1000)
            attempts = 1
            if no_write:
                saved["finalization"]["step"] = "ready"
                attempts = saved["finalization"].get("pre_submission_recoveries", 0) + 1
                saved["finalization"]["pre_submission_recoveries"] = attempts
            self.finalization = saved["finalization"]
            resumable = attempts == 1 and saved["allowance_ms"] > saved["spent_ms"]
            saved.update(phase=("finalizing" if no_write else "publishing") if resumable else "held", reason=reason)
            _write(conn, self.root, original)
            self.retain_progress(conn, saved, original if self.root == self.call else current)
        self.stop(reason, resumable=resumable, submission_failure=True)

    def finalization_failure(self, error: BaseException) -> None:
        from .atoms import PacketQuotaError
        diagnostic = getattr(error, "diagnostic", None) or {}
        transient = getattr(error, "code", None) == "review_budget_exhausted" \
            or diagnostic.get("outcome") == "timed_out"
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            saved["spent_ms"] += math.ceil((monotonic() - self.meter) * 1000)
            finalization = saved.get("finalization") or {}
            quota = isinstance(error, PacketQuotaError) and finalization.get("step") in {"remap", "ready"} \
                and not finalization.get("followup") and not saved.get("publisher")
            resumable = (transient or quota) and bool(finalization) \
                and saved["allowance_ms"] > saved["spent_ms"]
            saved.update(phase="finalizing" if resumable else "held", reason=str(error))
            if resumable and quota:
                current = original if self.call == self.root else _artifact(conn, self.call)
                current["review_finalization_quota_reset_at"] = error.reset_at_ms
                if self.call != self.root:
                    _write(conn, self.call, current)
            _write(conn, self.root, original)
        self.stop(str(error), resumable=resumable)

    def remap(self, function) -> None:
        def execute(grant):
            with review_budget.ReviewBudget(grant, cap=grant):
                function()
        self.funded(execute, review_budget.timeout(600))

    def followup_issue(self) -> dict | None:
        effect = self.finalization.get("followup")
        if not effect:
            return None
        if effect.get("issue"):
            return effect["issue"]
        matches = [issue for issue in json.loads(self.live_packet).get("linked_issues", []) if matches_followup(issue, effect)]
        if len(matches) != 1:
            self.stop("original follow-up creation is uncertain; reconcile that Call before another write")
        return self.confirm_followup(matches[0])

    def begin_followup(self, title: str, body: str, actor: str) -> str:
        body = body.rstrip() + f"\n\n<!-- poise-invocation {self.finalization['call']} -->"
        node = json.loads(self.packet)
        original_body = body.strip() + f"\n\nRelated PR: https://github.com/{node['repository']}/pull/{node['pull_number']}"
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            if saved["finalization"].get("followup"):
                self.stop("original follow-up creation already attempted; reconcile that Call")
            saved["finalization"]["followup"] = {"title": title, "body_sha": digest(original_body), "actor": actor}
            self.finalization = saved["finalization"]
            _write(conn, self.root, original)
            current = _artifact(conn, self.call)
            current["phase"] = "filing_followup"
            _write(conn, self.call, current)
        return body

    def confirm_followup(self, issue: dict) -> dict:
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            saved["finalization"]["followup"]["issue"] = {
                "number": issue["number"], "html_url": issue.get("html_url") or issue.get("url")}
            if isinstance(issue.get("body"), str):
                saved["finalization"]["followup"]["receipt_sha"] = sha256(issue["body"].encode()).hexdigest()
            self.finalization = saved["finalization"]
            _write(conn, self.root, original)
        return issue

    def adopt_followup(self, issue: dict, actor: str) -> None:
        """Bind a previously confirmed issue to this finalization without another write."""
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            finalization = saved["finalization"]
            finalization["followup"] = {"title": issue["title"], "body_sha": digest(issue["body"]), "actor": actor,
                                        "receipt_sha": sha256(issue["body"].encode()).hexdigest(),
                                        "issue": {"number": issue["number"],
                                                  "html_url": issue.get("html_url") or issue.get("url")}}
            self.finalization = finalization
            _write(conn, self.root, original)
            current = _artifact(conn, self.call)
            current["phase"] = "filing_followup"
            _write(conn, self.call, current)

    def reconcile_review(self, pwd: str, pr: str, actor: str) -> str:
        from .atoms import explicit_repository, pr_ref
        response = self.read(self.finalization["verdict"])
        with caller_store.connect(self.database) as conn:
            retained = _artifact(conn, self.finalization["call"])["review_response"]
        args = [os.getenv("GITHUB_INTERFACE_CLI", "github-interface"), "--pull-action-state", pr_ref(pr),
                "--queue-evidence", "--token-user", actor, *explicit_repository(pr)]
        done = self.funded(lambda grant: subprocess.run(args, cwd=pwd, text=True, capture_output=True, timeout=grant),
                           review_budget.timeout(60, reserve=review_budget.FINAL_CHECK_SECONDS),
                           reserve=review_budget.FINAL_CHECK_SECONDS)
        if done.returncode:
            self.stop("cannot reconcile the original review publication: " + (done.stderr or done.stdout)[:500])
        state = json.loads(done.stdout)
        expected = {"request_changes": "CHANGES_REQUESTED", "reviewed_clean": "COMMENTED", "approve": "APPROVED"}[self.finalization["action"]]
        matches = [item for item in state["my_reviews"] if item.get("invocation_id") == retained["invocation_id"]]
        if state.get("repository") != retained["repository"] or state.get("pull_number") != retained["pull_number"] \
                or state.get("head_sha") != retained["head_sha"] or state.get("review_context") != retained["context_sha"] \
                or len(matches) != 1:
            self.stop("original review publication is uncertain; reconcile that Call before another write")
        item = matches[0]
        submitted = datetime.fromisoformat(item["submitted_at"].replace("Z", "+00:00"))
        if item.get("review_response") != retained or item.get("state") != expected \
                or item.get("commit_id") != retained["head_sha"] or type(item.get("id")) is not int or item["id"] <= 0 \
                or submitted.tzinfo is None or not retained["completed_at"] <= submitted.timestamp() * 1000 + 999 \
                <= time() * 1000 + 999:
            self.stop("original review publication differs from its retained verdict")
        receipt = {"action": {"CHANGES_REQUESTED": "requested_changes", "COMMENTED": "reviewed_clean", "APPROVED": "approved_pr"}[expected],
                   "review_id": item["id"], "head_sha": retained["head_sha"], "review_response": retained,
                   "submitted_at": item["submitted_at"]}
        review_receipt.record(json.dumps(receipt))
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            self.owned(conn)
            current = _artifact(conn, self.call)
            current["review_reconciliation"] = receipt
            _write(conn, self.call, current)
        return json.dumps(response, ensure_ascii=False) + "\n" + json.dumps(receipt)

    def stop(self, reason: str, *, resumable: bool = False, submission_failure: bool = False) -> None:
        raise Continuation(reason, {"outcome": "continuation_required" if resumable else "held",
                                    "root_call": self.root, "generation": self.saved.get("generation", self.generation),
                                    "unit": getattr(self, "state", {}).get("unit"),
                                    "remaining_ms": max(0, self.saved.get("allowance_ms", 0) - self.saved.get("spent_ms", 0)),
                                    "attempts": self.saved.get("attempts", 0),
                                    "publication_started": bool(self.finalization and
                                        (self.finalization.get("followup") or self.finalization["step"] == "submitting"))},
                           submission_failure=submission_failure)

    def owned(self, conn) -> tuple[dict, dict]:
        original = _artifact(conn, self.root)
        saved = original["review_progress"]
        self.saved = saved
        row = conn.execute("select status,error_code from calls where id=?", (self.call,)).fetchone()
        if saved["owner"] != self.call or saved["generation"] != self.generation \
                or saved["phase"] not in {"analyzing", "finalizing", "publishing"} or not row or row[0] != "running" \
                or row[1] in {"stopping", "stopped"}:
            self.stop("stale review claimant cannot advance or finalize saved analysis")
        return original, saved

    def read(self, reference: dict):
        if not isinstance(reference, dict) or set(reference) != {"id", "sha256", "bytes"} \
                or not isinstance(reference["id"], str) or not re.fullmatch(r"[0-9a-f]{32}", reference["id"]) \
                or not isinstance(reference["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", reference["sha256"]) \
                or type(reference["bytes"]) is not int or not 0 < reference["bytes"] <= MAX_STORAGE_BYTES:
            self.stop("review evidence reference is malformed")
        try:
            with caller_store.connect(self.database) as conn:
                exists = conn.execute("select 1 from sqlite_master where type='table' and name='review_evidence_artifacts'").fetchone()
                value, found = review_evidence.get_artifact(conn, self.root, reference) if exists else (None, False)
            if found:
                return value
        except (OSError, ValueError, RuntimeError) as error:
            self.stop(f"retained review evidence is missing or malformed: {error}")
        path = caller_store.response(self.responses / f"{reference['id']}.txt", self.responses)
        try:
            with path.open("rb") as handle:
                raw = handle.read(reference["bytes"] + 1)
            if len(raw) != reference["bytes"] or sha256(raw).hexdigest() != reference["sha256"]:
                self.stop("retained review evidence digest or length differs")
            return json.loads(raw)
        except (OSError, ValueError) as error:
            self.stop(f"retained review evidence is missing or malformed: {error}")

    def put(self, value) -> dict:
        raw = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
        reference = {"id": uuid4().hex, "sha256": sha256(raw).hexdigest(), "bytes": len(raw)}
        if reference["bytes"] > MAX_STORAGE_BYTES:
            self.stop("cumulative retained review storage allowance exhausted")
        compressed = zlib.compress(raw)
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            active = saved.get("basis_retained_bytes", saved["retained_bytes"])
            if active + reference["bytes"] > MAX_STORAGE_BYTES:
                self.stop("cumulative retained review storage allowance exhausted")
            try:
                review_evidence.admit_storage(caller_store.directory(self.database.parent), len(raw))
            except (review_evidence.CapacityError, OSError) as error:
                self.stop(f"review evidence storage admission failed: {error}")
            saved["retained_bytes"] += reference["bytes"]
            saved["basis_retained_bytes"] = active + reference["bytes"]
            review_evidence.initialize(conn)
            epoch = saved.get("supersessions", 0)
            review_evidence.open_epoch(conn, self.root, epoch, saved["basis"])
            review_evidence.put_artifact(conn, self.root, epoch, reference, raw, compressed=compressed)
            _write(conn, self.root, original)
        return reference

    def record_provider_event(self, value: dict) -> None:
        try:
            packed = review_evidence.prepare(value)
        except review_evidence.CapacityError as error:
            self.stop(str(error))
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            try:
                review_evidence.admit_storage(caller_store.directory(self.database.parent), len(packed[0]))
            except (review_evidence.CapacityError, OSError) as error:
                self.stop(f"review evidence storage admission failed: {error}")
            review_evidence.initialize(conn)
            sequence = saved.get("evidence_sequence", 0) + 1
            review_evidence.record(conn, self.root, saved.get("supersessions", 0), sequence,
                                   basis=saved["basis"], value=value, packed=packed)
            saved["evidence_sequence"] = sequence
            _write(conn, self.root, original)

    def retain_basis(self, packet: str, *, prior_missing: bool = False) -> None:
        """Retain the exact pre-staging packet once per material basis."""
        with caller_store.connect(self.database) as conn:
            exists = conn.execute("select 1 from sqlite_master where type='table' and name='review_evidence_inputs'").fetchone()
            if exists and conn.execute("select 1 from review_evidence_inputs where root=? and epoch=? and kind='basis' and payload is not null",
                                       (self.root, self.saved.get("supersessions", 0))).fetchone():
                return
        try:
            packed = review_evidence.prepare({"type": "basis", "packet": json.loads(packet)})
        except review_evidence.CapacityError as error:
            self.stop(str(error))
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            review_evidence.initialize(conn)
            epoch = saved.get("supersessions", 0)
            if conn.execute("select 1 from review_evidence_inputs where root=? and epoch=? and kind='basis' and payload is not null", (self.root, epoch)).fetchone():
                return
            try:
                review_evidence.admit_storage(caller_store.directory(self.database.parent), len(packed[0]))
            except (review_evidence.CapacityError, OSError) as error:
                self.stop(f"review evidence storage admission failed: {error}")
            sequence = saved.get("evidence_sequence", 0) + 1
            review_evidence.record(conn, self.root, epoch, sequence, basis=saved["basis"], value={"type": "basis"}, packed=packed)
            if prior_missing:
                conn.execute("update review_evidence_epochs set baseline_missing=1 where root=? and epoch=?", (self.root, epoch))
            saved["evidence_sequence"] = sequence
            _write(conn, self.root, original)
            if prior_missing:
                current = _artifact(conn, self.call)
                record_evidence_gap(conn, self.call, current, self.root, epoch, "incomplete")
                _write(conn, self.call, current)
        if prior_missing:
            progress.review_evidence_warning()

    def require_basis(self, packet: str, *, prior_missing: bool = False) -> None:
        try:
            self.retain_basis(packet, prior_missing=prior_missing)
        except Continuation as error:
            self.pause(str(error), terminal=True)

    def retain_progress(self, conn, saved: dict, current: dict) -> None:
        current["review_resume"]["generation"] = self.generation
        if saved.get("last_progress_at") is not None:
            current["review_checkpoint"] = {"root_call": self.root, **{key: saved[key] for key in (
                "basis", "generation", "unit", "required_units", "attempts", "spent_ms", "allowance_ms", "last_progress_at", "progress_call",
            )}}
        _write(conn, self.call, current)

    def checkpoint(self, *, advanced: bool = False) -> None:
        reference = self.put(self.state)
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            saved.update(checkpoint=reference, generation=self.generation + 1, unit=self.state["unit"],
                         required_units=len(self.manifest["units"]) + 1)
            if advanced:
                saved["last_progress_at"] = max(saved.get("last_progress_at", 0), int(time() * 1000))
                saved["progress_call"] = self.call
            self.generation += 1
            _write(conn, self.root, original)
            self.retain_progress(conn, saved, _artifact(conn, self.call))

    def initialize(self, repository) -> None:
        if self.manifest is not None:
            return
        packet = self.funded(lambda grant: repository.diff_packet(self.packet, MAX_STORAGE_BYTES // 3, timeout_s=grant / 2),
                             review_budget.timeout(review_budget.REVIEW_TIMEOUT_SECONDS,
                                                   reserve=FINALIZATION_RESERVE_SECONDS))
        from .atoms import cached_staged_diff
        packet, missing = review_stages.available_source(packet)
        node = json.loads(packet)
        if node.get("coverage") == "incomplete":
            manifest = json.loads(self.packet)
            diff = cached_staged_diff(manifest)
            if diff is not None:
                recovered = {**manifest, "diff": diff, "diff_deferred": False, "coverage": "complete"}
                candidate = json.dumps(recovered)
                _, unread = review_stages.available_source(candidate)
                if not unread:
                    packet, node, missing = candidate, recovered, []
        warnings = self.state.setdefault("warnings", getattr(repository, "warnings", []))
        for reason in missing:
            review_repository.warn(warnings, reason)
        review_repository.require_source(node, warnings)
        self.packet = packet
        self.manifest = {"packet": self.put(packet), "units": [self.put(unit) for unit in
            review_stages.required_stages(packet, max_units=MAX_UNITS)]}
        reference = self.put(self.manifest)
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            saved["manifest"] = reference
            saved["coverage"] = review_receipt.coverage_disposition(node)
            _write(conn, self.root, original)
        self.checkpoint(advanced=True)

    def restart(self, packet: str, model: str, policy: str, review_scope: str, *, reserved: bool = False) -> None:
        """Discard obsolete analysis before any publication, retaining its budget."""
        context, fixes = review_receipt.response_context(packet, model, review_scope, policy=policy)
        changed_basis = False
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            current = _artifact(conn, self.call)
            row = conn.execute("select actor,behavior,review_id,receipts,head_sha from calls where id=?", (self.call,)).fetchone()
            finalization = saved.get("finalization")
            response = current.get("review_response")
            effect = (finalization or {}).get("followup") or {}
            issue = effect.get("issue") or {}
            table = conn.execute("select 1 from sqlite_master where type='table' and name='ordinary_review_followups'").fetchone()
            confirmed_followup = (reserved and finalization and finalization.get("step") == "ready"
                and current.get("phase") == "filing_followup" and response is not None
                and finalization.get("response_sha") == digest(response)
                and isinstance(row[0], str) and str(effect.get("actor", "")).lower() == row[0].lower()
                and type(issue.get("number")) is int and isinstance(effect.get("receipt_sha"), str) and table
                and conn.execute("select 1 from ordinary_review_followups where issue_number=? "
                                 "and (body_sha=? or verified_body_sha=?)",
                                 (issue["number"], effect["receipt_sha"], effect["receipt_sha"])).fetchone() is not None)
            unsubmitted = (reserved and finalization and finalization.get("step") in {"remap", "ready", "submitting"}
                and not finalization.get("followup") and response is not None
                and finalization.get("response_sha") == digest(response))
            if (current.get("phase") != "reviewing" and not confirmed_followup) or saved.get("publisher") \
                    or any(value is not None for value in row[2:]) \
                    or not (finalization is None and response is None or unsubmitted or confirmed_followup):
                self.stop("review publication must be reconciled before restarting")
            slot = _request.get()[0]
            basis = digest({"analysis": context["analysis_sha"], "actor": row[0],
                            "behavior": row[1], "model": model, "slot": slot, "policy": review_budget.REVIEW_POLICY})
            old_analysis = (current.get("review_context") or {}).get("analysis_sha")
            fields = changed_fields(json.loads(self.live_packet), json.loads(packet),
                                    identity_changed=old_analysis != context.get("analysis_sha"))
            review_evidence.initialize(conn)
            old_epoch = saved.get("supersessions", 0)
            evidence_status = review_evidence.supersede(conn, self.root, old_epoch, basis=saved["basis"],
                                      next_basis=basis, changed_fields=fields, now=time())
            saved["superseded_evidence"] = {"epoch": old_epoch, "coverage": evidence_status}
            saved["spent_ms"] += math.ceil((monotonic() - self.meter) * 1000)
            if isinstance(old_analysis, str) and re.fullmatch(r"[0-9a-f]{64}", old_analysis) \
                    and old_analysis != context.get("analysis_sha"):
                changed_basis = True
                fund_changed_basis(saved)
            saved["superseded_basis"] = saved["basis"]
            saved["supersessions"] = saved.get("supersessions", 0) + 1
            saved["superseded_fields"] = fields
            if finalization:
                saved["superseded_finalization"] = saved.pop("finalization")
                self.finalization = None
            for key in ("checkpoint", "manifest", "coverage", "unit", "required_units", "last_progress_at", "progress_call"):
                saved.pop(key, None)
            self.generation += 1
            saved.update(basis=basis, generation=self.generation, phase="analyzing", complete=False)
            _write(conn, self.root, original)
            current = _artifact(conn, self.call)
            if evidence_status != "native_stream_recorded":
                record_evidence_gap(conn, self.call, current, self.root, old_epoch, evidence_status)
            previous = current.get("review_deadline")
            if isinstance(old_analysis, str) and re.fullmatch(r"[0-9a-f]{64}", old_analysis) \
                    and old_analysis != context.get("analysis_sha"):
                generation = (previous or {"generation": 0}).get("generation")
                if type(generation) is not int or generation < 0:
                    raise RuntimeError("review deadline generation is invalid")
                current["review_deadline"] = {"generation": generation + 1, "root": self.root,
                                              "epoch": old_epoch, "through": old_epoch,
                                              "from": saved["superseded_basis"], "to": basis,
                                              "current_basis": basis, "analysis_sha": context["analysis_sha"]}
            elif previous:
                if (previous.get("root") != self.root or previous.get("through") != old_epoch - 1
                        or previous.get("current_basis") != saved["superseded_basis"]
                        or previous.get("analysis_sha") != old_analysis or old_analysis != context.get("analysis_sha")):
                    raise RuntimeError("pending review deadline proof does not match the unchanged basis")
                current["review_deadline"] = {**previous, "through": old_epoch, "current_basis": basis}
            current.pop("review_checkpoint", None)
            current.pop("review_response", None)
            if confirmed_followup:
                current["phase"] = "reviewing"
            current["review_context"] = context
            current["verification_candidates"] = fixes
            current["review_scope"] = review_scope or None
            current["review_resume"].update(generation=self.generation, basis=basis,
                analysis_sha=current["review_context"]["analysis_sha"],
                verification_sha=digest(current.get("verification_candidates", {})))
            _write(conn, self.call, current)
        if evidence_status != "native_stream_recorded":
            progress.review_evidence_warning()
        if changed_basis:
            review_budget.renew_material_basis()
        self.meter = monotonic()
        self.live_packet = self.packet = packet
        self.state = {"unit": 0, "results": [], "inspection": [], "pending": [],
                      "provisional": [], "verified": {}, "stalled": 0}
        self.manifest = None
        self.require_basis(packet)

    def funded(self, function, seconds: float, *, reserve: float = 0):
        from .atoms import PacketQuotaError
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            saved["spent_ms"] += math.ceil((monotonic() - self.meter) * 1000)
            remaining_ms = saved["allowance_ms"] - saved["spent_ms"] - math.ceil(reserve * 1000) \
                if saved["complete"] else analysis_remaining_ms(saved)
            if remaining_ms <= 0:
                self.stop("cumulative review time allowance exhausted")
            if saved["attempts"] >= saved.get("attempt_limit", OBLIGATION_ATTEMPTS):
                self.stop("cumulative review execution attempts exhausted")
            grant = min(seconds, remaining_ms / 1000)
            reserved = min(remaining_ms, math.ceil(grant * 1000))
            saved["spent_ms"] += reserved
            saved["attempts"] += 1
            _write(conn, self.root, original)
            self.retain_progress(conn, saved, _artifact(conn, self.call))
        settled, self.settled_ms = self.settled_ms, saved["spent_ms"]
        started = monotonic()
        quota_error = outage = None
        try:
            result = function(grant)
        except PacketQuotaError as error:
            if not self.finalization or self.finalization.get("followup") \
                    or self.finalization["step"] not in {"remap", "ready"}:
                self.meter = monotonic()
                raise
            quota_error = error
        except BaseException as error:
            if not provider_outage(f"{getattr(error, 'code', None)}: {error}"):
                # A failed/killed attempt keeps its whole precharged allowance.
                self.meter = monotonic()
                raise
            outage = error
        elapsed = monotonic() - started
        self.meter = monotonic()
        used = min(reserved, math.ceil(elapsed * 1000))
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            # An outage costs the review only the time its provider ran.
            saved["spent_ms"] = settled + used if outage else saved["spent_ms"] - (reserved - used)
            self.settled_ms = saved["spent_ms"]
            _write(conn, self.root, original)
            self.retain_progress(conn, saved, _artifact(conn, self.call))
        if elapsed > grant:
            raise review_budget.ReviewLimitError("review execution exceeded its cumulative allowance", "review_budget_exhausted")
        if quota_error or outage:
            raise quota_error or outage
        return result

    def pause(self, reason: str, *, terminal: bool = False) -> None:
        with caller_store.connect(self.database) as conn:
            conn.execute("begin immediate")
            original, saved = self.owned(conn)
            saved["spent_ms"] += math.ceil((monotonic() - self.meter) * 1000)
            exhausted = analysis_remaining_ms(saved) <= 0
            held = terminal or exhausted or self.state["stalled"] >= MAX_STALLED_ATTEMPTS
            if exhausted:
                reason = "cumulative review time allowance exhausted; " + reason
            elif self.state["stalled"] >= MAX_STALLED_ATTEMPTS:
                reason = "same immutable review unit made no validated advancement in two attempts; " + reason
            saved.update(phase="held" if held else "paused", owner=None, reason=reason)
            _write(conn, self.root, original)
            self.retain_progress(conn, saved, _artifact(conn, self.call))
        self.stop(reason, resumable=not held)

    def verified(self, roots: list[int]) -> dict:
        packet = json.loads(self.packet)
        candidates = set(packet.get("verification_candidates", []))
        fixes = {str(thread["root_comment_id"]): {"id": thread["id"], "revision": thread["repair_answer"]["revision"]}
                 for thread in packet.get("review_threads", []) if thread.get("root_comment_id") in candidates}
        if any(str(root) not in fixes for root in roots):
            raise ValueError("verified repair differs from its original answer revision")
        return {str(root): fixes[str(root)] for root in roots}

    def result(self, reference: dict) -> dict:
        value = self.read(reference)
        verdict = value["verdict"]
        if value["verified_fixes"] != self.verified(review_receipt.verified_fix_ids(verdict["assessment"])):
            raise ValueError("saved verification differs from its original repair revision")
        return verdict


def analysis_remaining_ms(saved: dict) -> int:
    return saved["allowance_ms"] - saved["spent_ms"] - FINALIZATION_RESERVE_SECONDS * 1000


class Unit:
    def __init__(self, session: Session, identities: list[str], packet: str):
        self.session, self.identities = session, identities
        source = json.loads(packet)
        self.head = json.loads(session.packet)["head_sha"]
        self.locations = review_stages.diff_line_sets(source["diff"], [entry["filename"] for entry in source["files"]])

    def evidence(self) -> list[str]:
        return self.identities + [ref["sha256"] for ref in self.session.state["inspection"]]

    def remaining(self) -> float:
        return analysis_remaining_ms(self.session.saved) / 1000

    def context(self) -> str:
        return "\n\nValidated inspection checkpoints (review input):\n" + json.dumps(
            {"inspection": [self.session.read(ref) for ref in self.session.state["inspection"]],
             "warnings": self.session.state.get("warnings", []),
             "findings": self.session.state["provisional"], "verified_fixes": self.session.state["verified"]})

    def findings(self, verdict: dict) -> None:
        from .structured_review import _reaffirming_thread
        threads = json.loads(self.session.packet).get("review_threads", [])
        for finding in verdict["comments"]:
            if finding["line"] not in self.locations.get(finding["path"], {}).get(finding["side"].lower(), set()) \
                    and _reaffirming_thread(finding, threads, in_since_diff=False) is None:
                raise ValueError("continuation finding lacks a required diff location")

    def inspected(self, step: dict, result: dict) -> None:
        state = self.session.state
        results = result["results"]
        self.findings(step)
        evidence = {"step": step, "result": result}
        # Provider prose and identical reads cannot reset the no-progress bound.
        known = [self.session.read(ref)["result"] for ref in state["inspection"]]
        changed = False
        if any(not response.get("error") for response in results) and result not in known:
            state["inspection"].append(self.session.put(evidence))
            state["stalled"] = 0
            changed = True
        for finding in step["comments"]:
            if finding not in state["provisional"]:
                state["provisional"].append(finding)
                changed = True
        verified = self.session.verified(review_receipt.verified_fix_ids(step["assessment"]))
        if any(state["verified"].get(key) != value for key, value in verified.items()):
            state["verified"].update(verified)
            changed = True
        self.session.checkpoint(advanced=changed)

    def terminal(self, verdict: dict, evidence) -> dict:
        if not isinstance(evidence, list) or any(not isinstance(item, str) for item in evidence) \
                or len(evidence) != len(set(evidence)) or set(evidence) != set(self.evidence()):
            raise ValueError("terminal review must account for every required unit and inspected evidence ID")
        self.findings(verdict)
        for finding in self.session.state["provisional"]:
            if finding not in verdict["comments"]:
                verdict["comments"].append(finding)
        roots = {int(root) for root in self.session.state["verified"]} | set(review_receipt.verified_fix_ids(verdict["assessment"]))
        if roots:
            verdict["assessment"]["verified_fixes"] = sorted(roots)
        if verdict["comments"]:
            verdict["action"] = "request_changes"
        return verdict


def analyze(pwd, system, text, model, behavior, pr, actor, head, seconds, repository, packet, root, watch, ask, warnings,
            *, policy="", review_scope="", session=None):
    from . import atoms, structured_review
    from .atoms import AgentPreflightError
    session = session or Session(packet, model.identity)
    def probe(timeout, command_runner):
        from .review_watch import ReviewSuperseded
        try:
            current = json.loads(session.live_packet)
            if not isinstance(current.get("linked_issues"), list):
                raise ValueError("review input check lacks linked-issue evidence")
            hint = _input_hint.get()
            fresh = atoms.packet(pwd, pr, actor, head, current.get("p"), current.get("since_head_sha"),
                                 manifest=current.get("diff_deferred") is True, fresh=True,
                                 reserve=structured_review.VERIFICATION_RESERVE_SECONDS, timeout_s=timeout,
                                 report_progress=False, command_runner=command_runner,
                                 provisional_packet=current, force_issues=hint.changed_issue_numbers() if hint else [])
            value = json.loads(fresh)
            if (value.get("repository"), value.get("pull_number"), value.get("head_sha")) != \
                    (current.get("repository"), current.get("pull_number"), head):
                raise ValueError("review input check returned a different target")
            moved = analysis_basis(value, "") != analysis_basis(current, "")
            if hint is not None and hasattr(hint, "verified"):
                hint.verified()
            progress.review_input_monitor_recovered("GitHub input check unavailable")
            return fresh if moved else None
        except (AgentPreflightError, review_budget.ReviewLimitError) as error:
            progress.review_input_monitor_failure("GitHub input check unavailable", error.diagnostic)
            return None
        except (ReviewSuperseded, ValueError, OSError, KeyError, TypeError, AttributeError):
            progress.review_input_monitor_warning("GitHub input check unavailable")
            return None
    with ExitStack() as checkouts:
        while True:
            try:
                if hasattr(watch, "set_input_probe"):
                    current, _ = review_receipt.response_context(session.live_packet, model.identity, review_scope, policy=policy)
                    def acknowledge(fresh):
                        hint = _input_hint.get()
                        if hint is not None:
                            hint.acknowledge_reflected(json.loads(session.live_packet), json.loads(fresh))
                    watch.set_input_probe(probe, context_sha=current["context_sha"], on_change=acknowledge)
                    if hasattr(watch, "set_input_hint"):
                        watch.set_input_hint(_input_hint.get())
                active_ask = partial(ask.func, repository=repository) if model.provider == "claude" else ask
                return _analyze_once(pwd, system, text, model, behavior, pr, actor, head, seconds,
                                     repository, packet, root, watch, active_ask, warnings, session)
            except InputsChanged as changed:
                watch.check_closed()
                if changed.gate_revoked:
                    watch.rotate_gate()
                text, repository, packet = refresh(pwd, pr, actor, head, text, repository, packet, changed.packet,
                                                   checkouts, warnings, session, model.identity, policy, review_scope)
                # A new basis must not resume analysis of the superseded one.
                # Codex otherwise reuses its native conversation across units.
                if model.provider == "codex":
                    (root / "codex-session.json").unlink(missing_ok=True)


def refresh(pwd, pr, actor, head, text, repository, packet, fresh_packet, checkouts, warnings,
            session, model, policy, review_scope, *, reserved=False, force_checkout=False):
    old, fresh = json.loads(packet), json.loads(fresh_packet)
    if (fresh.get("repository"), fresh.get("pull_number"), fresh.get("head_sha")) != \
            (old.get("repository"), old.get("pull_number"), head):
        raise ValueError("refreshed review packet differs from the pinned target")
    if force_checkout or (old["pull"]["base"]["sha"], old["merge_base_sha"]) != \
            (fresh["pull"]["base"]["sha"], fresh["merge_base_sha"]):
        warnings.clear()
        new_repository, fresh_packet = checkouts.enter_context(review_repository.prepare_current(
            pwd, pr, actor, head, fresh_packet, allow_unavailable=True))
        fresh = json.loads(fresh_packet)
        if (fresh.get("repository"), fresh.get("pull_number"), fresh.get("head_sha")) != \
                (old.get("repository"), old.get("pull_number"), head):
            raise ValueError("refreshed review packet differs from the pinned target")
        warnings.extend(new_repository.warnings)
        new_repository.warnings = warnings
        suffix = text.find("\n\nPinned review repository:", text.find(packet) + len(packet))
        if suffix >= 0:
            text = text[:suffix] + new_repository.prompt()
        repository = new_repository
    text = text.replace(packet, fresh_packet, 1)
    session.restart(fresh_packet, model, policy, review_scope, reserved=reserved)
    progress.stage("reviewing", "Review inputs changed; reviewing the latest inputs")
    return text, repository, fresh_packet


def _analyze_once(pwd, system, text, model, behavior, pr, actor, head, seconds, repository, packet, root, watch, ask, warnings, session):
    from . import atoms, structured_review
    from .atoms import AgentPreflightError
    warnings[:] = list(dict.fromkeys([*session.state.get("warnings", []), *warnings]))
    session.state["warnings"] = warnings
    try:
        if session.finalization:
            return session.read(session.finalization["verdict"]), session.packet, session
        session.initialize(repository)
        units = session.manifest["units"]
        first_unit = session.state["unit"]
        deadline = monotonic() + min(seconds, structured_review.PROVIDER_ANALYSIS_SECONDS.get(model.provider, seconds))
        while session.state["unit"] <= len(units):
            index = session.state["unit"]
            integration = index == len(units)
            completed = [session.result(ref) for ref in session.state["results"]]
            if integration:
                summaries = []
                for reference, verdict in zip(units, completed, strict=True):
                    source = json.loads(session.read(reference))
                    lines = source["diff"].splitlines()
                    summaries.append({"evidence_id": reference["sha256"], "files": source["files"],
                                      "boundary_diff": lines[:16] + lines[-16:], "verdict": verdict})
                stage_packet = json.dumps({**json.loads(session.packet), "required_cross_unit_evidence": summaries,
                    "review_scope": "Verify cross-unit contracts and both sides of every subdivision boundary. "
                                    "Inspect pinned source for any missing context before a final verdict."})
                identities = [ref["sha256"] for ref in units]
            else:
                stage_packet = session.read(units[index])
                identities = [units[index]["sha256"]]
            unit = Unit(session, identities, session.packet)
            stage_text = text.replace(packet, stage_packet, 1)
            stage_text += "\n\nCompleted unit findings (retain them):\n" + json.dumps([v["comments"] for v in completed])
            if integration and len((system + stage_text + unit.context()).encode("utf-8")) > structured_review.MAX_GOVERNED_PROMPT_BYTES:
                # The completed units already cover the full diff. Keep every
                # verdict and boundary while leaving room for integration and
                # pinned-source inspection when the full diff will not fit.
                compact = json.loads(stage_packet)
                compact["diff"] = ""
                compact["review_scope"] += (
                    " The full diff was reviewed in the completed units and is omitted here due to the prompt limit; "
                    "inspect pinned source when the supplied unit evidence is insufficient."
                )
                stage_text = text.replace(packet, json.dumps(compact), 1)
                stage_text += "\n\nCompleted unit findings (retain them):\n" + json.dumps([v["comments"] for v in completed])
            session.state["stalled"] += 1
            session.checkpoint()

            def funded_ask(work, spec, policy, prompt, schema, observer, timeout):
                def invoke(grant):
                    session.record_provider_event({"type": "request", "model": spec.identity, "system": policy,
                                                   "prompt": prompt, "schema": schema})
                    class EvidenceWatch:
                        def __getattr__(self, name):
                            return getattr(observer, name)

                        def run(self, command, *, input, cwd, timeout, env, provider=None):
                            try:
                                files = native_file_inputs(command, work)
                            except (OSError, UnicodeError, ValueError) as error:
                                session.stop(f"provider input evidence could not be captured: {error}")
                            session.record_provider_event({"type": "native_request", "provider": provider,
                                                           "command": command, "input": input, "files": files})
                            try:
                                done = observer.run(command, input=input, cwd=cwd, timeout=timeout, env=env, provider=provider)
                            except BaseException as error:
                                if isinstance(error, InputsChanged):
                                    for stream, content in (("stdout", error.stdout), ("stderr", error.stderr)):
                                        for index in range(0, len(content), 4_000_000):
                                            session.record_provider_event({"type": "native_chunk", "stream": stream,
                                                "index": index // 4_000_000, "text": content[index:index + 4_000_000]})
                                session.record_provider_event({"type": "native_incomplete", "cause": type(error).__name__})
                                raise
                            if len(done.stdout) <= 4_000_000:
                                session.record_provider_event({"type": "native_result", "returncode": done.returncode,
                                                               "stdout": done.stdout})
                            else:
                                chunks = (len(done.stdout) + 3_999_999) // 4_000_000
                                for index in range(chunks):
                                    session.record_provider_event({"type": "native_chunk", "index": index,
                                                                   "text": done.stdout[index * 4_000_000:(index + 1) * 4_000_000]})
                                session.record_provider_event({"type": "native_result", "returncode": done.returncode, "chunks": chunks})
                            return done

                    response = ask(work, spec, policy, prompt, schema, EvidenceWatch(), grant)
                    session.record_provider_event({"type": "response", "output": response})
                    return response
                return session.funded(invoke, timeout)

            class Inspection:
                def inspect(self, requests, *, timeout_s):
                    return session.funded(lambda grant: repository.inspect(requests, timeout_s=grant), timeout_s)

            _raw, verdict, _used = structured_review._review_once(root, funded_ask, model, system, stage_text,
                watch, seconds, deadline, Inspection(), behavior, bool(json.loads(packet).get("verification_candidates")),
                groups_remaining=len(units) + 1 - index, total_groups=len(units) + 1,
                expected_group_seconds=session.state.get("mean_seconds", 60),
                checkpoint=unit, warnings=warnings)
            candidates = set(json.loads(packet).get("verification_candidates", []))
            if set(review_receipt.verified_fix_ids(verdict["assessment"])) - candidates:
                raise ValueError("verified repair differs from its original answer revision")
            session.state["results"].append(session.put({"verdict": verdict,
                "verified_fixes": session.verified(review_receipt.verified_fix_ids(verdict["assessment"]))}))
            session.state["mean_seconds"] = (session.state.get("mean_seconds", 0) * index + _used) / (index + 1)
            session.state.update(unit=index + 1, inspection=[], pending=[], provisional=[], verified={}, stalled=0)
            session.checkpoint(advanced=True)
            if session.units_per_call is not None and session.state["unit"] <= len(units) \
                    and session.state["unit"] - first_unit >= session.units_per_call:
                session.pause("completed the scheduled review units; continue the saved checkpoint")
        verdicts = [session.result(ref) for ref in session.state["results"]]
        verdict = verdicts[-1]
        findings, fixes = [], set()
        for value in verdicts:
            for finding in value["comments"]:
                if finding not in findings:
                    findings.append(finding)
            fixes.update(review_receipt.verified_fix_ids(value["assessment"]))
        verdict["comments"] = findings
        verdict["action"] = "request_changes" if findings else "reviewed_clean" if behavior == "pr_review" else "approve"
        if fixes:
            verdict["assessment"]["verified_fixes"] = sorted(fixes)
        with caller_store.connect(session.database) as conn:
            conn.execute("begin immediate")
            original, saved = session.owned(conn)
            saved["spent_ms"] += math.ceil((monotonic() - session.meter) * 1000)
            if analysis_remaining_ms(saved) <= 0:
                session.stop("cumulative review time allowance exhausted before finalization")
            saved.update(phase="finalizing", complete=True)
            _write(conn, session.root, original)
            session.retain_progress(conn, saved, _artifact(conn, session.call))
        session.meter = monotonic()
        return verdict, session.packet, session
    except Continuation as error:
        if error.result["outcome"] == "held":
            with caller_store.connect(session.database) as conn:
                saved = _artifact(conn, session.root)["review_progress"]
            if saved["owner"] == session.call and saved["phase"] == "analyzing":
                session.pause(str(error), terminal=True)
        raise
    except (review_budget.ReviewLimitError, AgentPreflightError) as error:
        reason = f"{error.code}: {error}"
        outage = provider_outage(reason)
        if isinstance(error, review_budget.ReviewLimitError) and not outage:
            session.pause(str(error), terminal=error.code not in {"review_budget_exhausted", "review_inspection_timeout"})
        with caller_store.connect(session.database) as conn:
            conn.execute("begin immediate")
            original, saved = session.owned(conn)
            phase = "awaiting_source" if error.code == review_repository.SOURCE_UNAVAILABLE else "paused" if outage else "held"
            if phase == "awaiting_source":
                resume = _request.get()[1]
                saved["source_resume_generation"] = int(resume.split(":")[1]) if resume else None
            saved.update(phase=phase, owner=None, reason=reason)
            _write(conn, session.root, original)
        raise
    except (ValueError, OSError) as error:
        session.pause(f"review checkpoint validation failed: {error}", terminal=True)
