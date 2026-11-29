"""Transactional records of provider-visible review inputs."""
from __future__ import annotations

import json
import math
import re
import shutil
import sqlite3
import sys
import time
import zlib
from functools import lru_cache
from hashlib import sha256

RETENTION_SECONDS = 72 * 60 * 60
MIN_FREE_BYTES = 512_000_000
MAX_RECORD_BYTES = 32_000_000


class CapacityError(RuntimeError):
    pass


@lru_cache(maxsize=1)
def boot_identity() -> str | None:
    try:
        if sys.platform.startswith("linux"):
            with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as source:
                value = source.read(256).strip()
        elif sys.platform == "darwin":
            import ctypes
            class Timeval(ctypes.Structure):
                _fields_ = [("seconds", ctypes.c_long), ("microseconds", ctypes.c_int)]
            boot = Timeval()
            size = ctypes.c_size_t(ctypes.sizeof(boot))
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.sysctlbyname(b"kern.boottime", ctypes.byref(boot), ctypes.byref(size), None, 0) != 0:
                raise OSError(ctypes.get_errno(), "kern.boottime unavailable")
            value = f"{boot.seconds}:{boot.microseconds}"
        else:
            return None
        return sha256(value.encode()).hexdigest() if value else None
    except (OSError, UnicodeError, AttributeError):
        return None


def read_clock() -> tuple[str | None, float | None]:
    boot = boot_identity()
    return (boot, time.monotonic()) if boot else (None, None)


def advance_clock(conn, clock: tuple[str | None, float | None] | None = None, *, dry_run: bool = False) -> float | None:
    boot, elapsed = read_clock() if clock is None else clock
    if not isinstance(boot, str) or not boot or type(elapsed) not in (float, int) or not math.isfinite(elapsed) or elapsed < 0:
        return None
    row = conn.execute("select boot,monotonic_at,elapsed from review_evidence_clock where singleton=1").fetchone()
    if row is None:
        if conn.execute("select 1 from review_evidence_epochs where logical_at is not null limit 1").fetchone():
            raise RuntimeError("review evidence retention clock is missing")
        logical = 0.0
        if not dry_run:
            conn.execute("insert into review_evidence_clock(singleton,boot,monotonic_at,elapsed) values (1,?,?,?)", (boot, elapsed, logical))
        return logical
    previous_boot, previous_at, logical = row
    if not isinstance(previous_boot, str) or type(previous_at) not in (int, float) or type(logical) not in (int, float) \
            or not math.isfinite(previous_at) or not math.isfinite(logical) or previous_at < 0 or logical < 0:
        raise RuntimeError("review evidence retention clock is invalid")
    if previous_boot == boot:
        if elapsed < previous_at:
            return None
        logical += elapsed - previous_at
    if not dry_run:
        conn.execute("update review_evidence_clock set boot=?,monotonic_at=?,elapsed=? where singleton=1", (boot, elapsed, logical))
    return logical


def admit_storage(path, size: int) -> None:
    """Leave space for unrelated workspace work and SQLite's write journal."""
    usage = shutil.disk_usage(path)
    reserve = max(MIN_FREE_BYTES, usage.total // 20)
    required = 2 * size + 131_072
    if usage.free - required < reserve:
        raise CapacityError(f"review evidence disk capacity is low: {usage.free} bytes free, "
                            f"{reserve} bytes reserved for workspace operation")


def initialize(conn) -> None:
    conn.execute("create table if not exists review_evidence_epochs "
                 "(root text not null, epoch integer not null, basis text not null, "
                 "next_basis text, changed_fields text, superseded_at real, coverage text, boot text, monotonic_at real, "
                 "retired_at real, retirement_kind text, retirement_checked real, clock_recovered integer not null default 0, logical_at real, "
                 "baseline_missing integer not null default 0, "
                 "primary key(root,epoch))")
    conn.execute("create table if not exists review_evidence_inputs "
                 "(root text not null, epoch integer not null, sequence integer not null, "
                 "input_sha256 text not null, bytes integer not null, payload blob, kind text not null, "
                 "provider text, "
                 "primary key(root,epoch,sequence))")
    conn.execute("create table if not exists review_evidence_artifacts "
                 "(id text primary key, root text not null, epoch integer not null, "
                 "sha256 text not null, bytes integer not null, payload blob)")
    conn.execute("create table if not exists review_evidence_clock "
                 "(singleton integer primary key check(singleton=1), boot text not null, monotonic_at real not null, "
                 "elapsed real not null, erase_pending integer not null default 0, erase_generation integer not null default 0)")
    conn.execute("create index if not exists review_evidence_expiry on review_evidence_epochs(superseded_at)")
    conn.execute("create index if not exists review_artifact_epoch on review_evidence_artifacts(root,epoch)")


def open_epoch(conn, root: str, epoch: int, basis: str) -> None:
    current = conn.execute("select basis,superseded_at,retired_at from review_evidence_epochs where root=? and epoch=?",
                           (root, epoch)).fetchone()
    if current is None:
        conn.execute("insert into review_evidence_epochs(root,epoch,basis) values (?,?,?)", (root, epoch, basis))
    elif current != (basis, None, None):
        raise RuntimeError("review evidence epoch is no longer active")


def prepare(value) -> tuple[bytes, str, bytes]:
    raw = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    if len(raw) > MAX_RECORD_BYTES:
        raise CapacityError("review evidence record exceeds its storage limit")
    return raw, sha256(raw).hexdigest(), zlib.compress(raw)


def record(conn, root: str, epoch: int, sequence: int, *, basis: str, value,
           capacity_bytes: int | None = None, packed: tuple[bytes, str, bytes] | None = None) -> str:
    """Insert before provider use, inside the caller's owning transaction."""
    raw, checksum, compressed = packed if packed is not None else prepare(value)
    open_epoch(conn, root, epoch, basis)
    previous = conn.execute("select input_sha256 from review_evidence_inputs where root=? and epoch=? and sequence=?",
                            (root, epoch, sequence)).fetchone()
    if previous is not None:
        if previous[0] != checksum:
            raise RuntimeError("review evidence conflicts with its original input")
        return checksum
    if capacity_bytes is not None:
        used = conn.execute("select coalesce(sum(length(payload)),0) from review_evidence_inputs").fetchone()[0]
        if used + len(compressed) > capacity_bytes:
            raise CapacityError("review evidence capacity is exhausted")
    kind = value.get("type") if isinstance(value, dict) else None
    if kind not in {"basis", "request", "response", "native_request", "native_chunk", "native_result", "native_incomplete"}:
        kind = "other"
    provider = value.get("provider") if kind == "native_request" and isinstance(value, dict) else None
    if provider not in {"codex", "claude", "grok"}:
        provider = None
    conn.execute("insert into review_evidence_inputs values (?,?,?,?,?,?,?,?)", (root, epoch, sequence, checksum, len(raw), compressed, kind, provider))
    return checksum


def coverage(conn, root: str, epoch: int) -> str:
    events = conn.execute("select kind,provider from review_evidence_inputs where root=? and epoch=? order by sequence",
                          (root, epoch)).fetchall()
    events = [event for event in events if event[0] != "basis"]
    missing = conn.execute("select baseline_missing from review_evidence_epochs where root=? and epoch=?", (root, epoch)).fetchone()
    if missing and missing[0]:
        return "incomplete"
    if not events:
        return "unavailable"
    open_request = pending = False
    native = completed = 0
    unverified = False
    for kind, provider in events:
        if kind == "request" and not open_request:
            open_request, native = True, 0
        elif kind == "native_request" and open_request and not pending:
            pending = True
            unverified |= provider != "codex"
        elif kind == "native_result" and open_request and pending:
            pending = False
            native += 1
        elif kind == "native_chunk" and open_request and pending:
            continue
        elif kind == "response" and open_request and not pending and native:
            open_request = False
            completed += 1
        else:
            return "incomplete"
    if not completed or open_request or pending:
        return "incomplete"
    return "native_stream_unverified" if unverified else "native_stream_recorded"


def pending_gap(conn) -> dict | None:
    """Expose interrupted or unverified provider evidence after its Call ends."""
    rows = conn.execute("select e.root,e.epoch from review_evidence_epochs e join calls r on r.id=e.root "
                        "join calls l on l.id=json_extract(case when json_valid(r.artifact) then r.artifact else '{}' end, "
                        "'$.review_progress.last_call') where e.superseded_at is null and "
                        "(e.retired_at is null or e.retirement_kind='idle') "
                        "and l.status in ('failed','completed','stopped','interrupted','superseded') "
                        "and exists(select 1 from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind!='basis') "
                        "and ((select kind from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                        "order by sequence desc limit 1) != 'response' "
                        "or exists(select 1 from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                        "and (i.kind='native_incomplete' or i.kind='native_request' and i.provider is not 'codex')) "
                        "or (select count(*) from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind='request') "
                        "!= (select count(*) from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind='response') "
                        "or (select count(*) from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind='native_request') "
                        "!= (select count(*) from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind='native_result')) "
                        "order by e.rowid desc limit 64").fetchall()
    for root, epoch in rows:
        status = coverage(conn, root, epoch)
        if status != "native_stream_recorded":
            return {"root": root, "epoch": epoch, "coverage": status}
    ordinary = conn.execute("select 1 from sqlite_master where type='table' and name='ordinary_review_links'").fetchone()
    if ordinary:
        rows = conn.execute("select e.root,e.epoch from review_evidence_epochs e "
                            "join ordinary_review_links l on l.root=e.root join calls c on c.id=l.call_id "
                            "where e.superseded_at is null and (e.retired_at is null or e.retirement_kind='ordinary_failed') "
                            "and l.state='active' "
                            "and c.status in ('failed','completed','stopped','interrupted','superseded') "
                            "and exists(select 1 from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                            "and i.kind!='basis' and i.payload is not null) "
                            "and ((select kind from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                            "order by sequence desc limit 1) != 'response' "
                            "or exists(select 1 from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                            "and (i.kind='native_incomplete' or i.kind='native_request' and i.provider is not 'codex')) "
                            "or (select count(*) from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind='request') "
                            "!= (select count(*) from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind='response') "
                            "or (select count(*) from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind='native_request') "
                            "!= (select count(*) from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch and i.kind='native_result')) "
                            "order by e.rowid desc limit 64").fetchall()
        for root, epoch in rows:
            status = coverage(conn, root, epoch)
            if status != "native_stream_recorded":
                return {"root": root, "epoch": epoch, "coverage": status}
    return None


def supersede(conn, root: str, epoch: int, *, basis: str, next_basis: str,
              changed_fields: list[str], now: float, clock: tuple[str | None, float | None] | None = None) -> str:
    """Commit in the same transaction as the actual review-basis transition."""
    fields = json.dumps(changed_fields, ensure_ascii=False, separators=(",", ":"))
    boot, elapsed = read_clock() if clock is None else clock
    if not isinstance(boot, str) or not boot or type(elapsed) not in (float, int) or not math.isfinite(elapsed) or elapsed < 0:
        boot, elapsed = None, None
    logical = advance_clock(conn, (boot, elapsed))
    current = conn.execute("select basis,next_basis,changed_fields,superseded_at,coverage,retired_at from review_evidence_epochs "
                           "where root=? and epoch=?", (root, epoch)).fetchone()
    status = coverage(conn, root, epoch)
    if current is None:
        # Older Calls did not record inputs. Keep that absence explicit.
        conn.execute("insert into review_evidence_epochs(root,epoch,basis,next_basis,changed_fields,superseded_at,coverage,boot,monotonic_at,retired_at,retirement_checked,clock_recovered,logical_at) values (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                     (root, epoch, basis, next_basis, fields, now, status, boot, elapsed, None, None, 0, logical))
    elif current == (basis, None, None, None, None, None):
        conn.execute("update review_evidence_epochs set next_basis=?,changed_fields=?,superseded_at=?,coverage=?,boot=?,monotonic_at=?,logical_at=? "
                     "where root=? and epoch=?", (next_basis, fields, now, status, boot, elapsed, logical, root, epoch))
    elif current != (basis, next_basis, fields, now, status, None):
        raise RuntimeError("review evidence conflicts with its original transition")
    return status


def read(conn, root: str, epoch: int) -> dict | None:
    current = conn.execute("select basis,next_basis,changed_fields,superseded_at,coverage,retired_at,clock_recovered from review_evidence_epochs "
                           "where root=? and epoch=?", (root, epoch)).fetchone()
    if current is None:
        return None
    basis, next_basis, fields, when, status, retired_at, clock_recovered = current
    records = []
    for sequence, checksum, size, payload in conn.execute("select sequence,input_sha256,bytes,payload from review_evidence_inputs "
                                                     "where root=? and epoch=? order by sequence", (root, epoch)):
        raw = unpack(payload, size, checksum) if payload is not None else None
        records.append({"sequence": sequence, "input_sha256": checksum,
                        "input": json.loads(raw) if raw is not None else None})
    return {"basis": basis, "next_basis": next_basis,
            "changed_fields": json.loads(fields) if fields is not None else None,
            "superseded_at": when, "retired_at": retired_at, "coverage": status,
            "clock_recovered": bool(clock_recovered), "inputs": records}


def inventory(conn, root: str, epoch: int) -> dict | None:
    """List retained hashes without exporting provider input or source contents."""
    row = conn.execute("select basis,next_basis,changed_fields,superseded_at,retired_at,coverage,baseline_missing from review_evidence_epochs "
                       "where root=? and epoch=?", (root, epoch)).fetchone()
    if row is None:
        return None
    basis, next_basis, fields, superseded, retired, status, baseline_missing = row
    inputs = [{"sequence": sequence, "sha256": checksum, "bytes": size, "available": bool(available)}
              for sequence, checksum, size, available in conn.execute(
                  "select sequence,input_sha256,bytes,payload is not null from review_evidence_inputs "
                  "where root=? and epoch=? order by sequence", (root, epoch))]
    artifacts = [{"id": ident, "sha256": checksum, "bytes": size, "available": bool(available)}
                 for ident, checksum, size, available in conn.execute(
                     "select id,sha256,bytes,payload is not null from review_evidence_artifacts "
                     "where root=? and epoch=? order by id", (root, epoch))]
    return {"root": root, "epoch": epoch, "basis": basis, "next_basis": next_basis,
            "changed_fields": json.loads(fields) if fields is not None else None,
            "superseded_at": superseded, "retired_at": retired, "coverage": status if status is not None else coverage(conn, root, epoch),
            "baseline_missing": bool(baseline_missing),
            "inputs": inputs, "artifacts": artifacts}


def list_ordinary(conn, call_id: str, *, after: int = 0, limit: int = 64) -> dict:
    """Find ordinary review evidence by its original native Call."""
    if not re.fullmatch(r"[0-9a-f]{32}", call_id) or type(after) is not int or after < 0 \
            or type(limit) is not int or not 1 <= limit <= 64:
        raise ValueError("invalid ordinary review evidence selection")
    if not conn.execute("select 1 from calls where id=?", (call_id,)).fetchone():
        raise ValueError("native Call not found")
    if not conn.execute("select 1 from sqlite_master where type='table' and name='ordinary_review_links'").fetchone():
        return {"items": [], "next": None}
    rows = conn.execute("select rowid,root,state from ordinary_review_links where call_id=? and rowid>? "
                        "order by rowid limit ?", (call_id, after, limit + 1)).fetchall()
    items = []
    for _, root, state in rows[:limit]:
        found = inventory(conn, root, 0)
        if found is None:
            raise RuntimeError("ordinary review evidence index lacks its original epoch")
        items.append({"state": state, **found})
    return {"items": items, "next": rows[limit - 1][0] if len(rows) > limit else None}


def read_item(conn, root: str, epoch: int, *, sequence: int | None = None, artifact: str | None = None):
    if (sequence is None) == (artifact is None):
        raise ValueError("select exactly one review evidence input or artifact")
    if sequence is not None:
        row = conn.execute("select input_sha256,bytes,payload from review_evidence_inputs "
                           "where root=? and epoch=? and sequence=?", (root, epoch, sequence)).fetchone()
    else:
        row = conn.execute("select sha256,bytes,payload from review_evidence_artifacts "
                           "where root=? and epoch=? and id=?", (root, epoch, artifact)).fetchone()
    if row is None:
        raise ValueError("review evidence item not found")
    checksum, size, payload = row
    if payload is None:
        raise ValueError("review evidence item has expired")
    return json.loads(unpack(payload, size, checksum))


def basis_packet(conn, root: str, epoch: int) -> dict | None:
    row = conn.execute("select input_sha256,bytes,payload from review_evidence_inputs "
                       "where root=? and epoch=? and kind='basis' and payload is not null order by sequence limit 1", (root, epoch)).fetchone()
    if row is None or row[2] is None:
        return None
    value = json.loads(unpack(row[2], row[1], row[0]))
    packet = value.get("packet") if isinstance(value, dict) else None
    return packet if isinstance(packet, dict) else None


def put_artifact(conn, root: str, epoch: int, reference: dict, raw: bytes, *, compressed: bytes | None = None) -> None:
    if len(raw) != reference["bytes"] or sha256(raw).hexdigest() != reference["sha256"]:
        raise ValueError("review artifact differs from its reference")
    conn.execute("insert into review_evidence_artifacts values (?,?,?,?,?,?)",
                 (reference["id"], root, epoch, reference["sha256"], reference["bytes"],
                  compressed if compressed is not None else zlib.compress(raw)))


def unpack(payload: bytes, size: int, checksum: str) -> bytes:
    if type(size) is not int or not 0 < size <= MAX_RECORD_BYTES:
        raise RuntimeError("review evidence reference has an invalid length")
    try:
        decompressor = zlib.decompressobj()
        raw = decompressor.decompress(payload, size + 1)
        if not decompressor.eof or decompressor.unused_data:
            raise RuntimeError("review evidence digest or length differs")
    except zlib.error as error:
        raise RuntimeError("review evidence is malformed") from error
    if len(raw) != size or sha256(raw).hexdigest() != checksum:
        raise RuntimeError("review evidence digest or length differs")
    return raw


def get_artifact(conn, root: str, reference: dict):
    row = conn.execute("select root,sha256,bytes,payload from review_evidence_artifacts where id=?",
                       (reference["id"],)).fetchone()
    if row is None:
        return None, False
    owner, checksum, size, payload = row
    if owner != root or checksum != reference["sha256"] or size != reference["bytes"] or payload is None:
        raise RuntimeError("review artifact differs from its original receipt or has expired")
    return json.loads(unpack(payload, size, checksum)), True


def retire_idle(conn, *, now: float, clock: tuple[str | None, float | None] | None = None,
                dry_run: bool = False, unproven: list | None = None, limit: int = 64) -> int:
    """Start retention for settled no-write Calls whose review is not active."""
    from . import resource_ownership

    if type(limit) is not int or not 1 <= limit <= 64:
        raise ValueError("invalid review evidence retirement bound")
    boot, elapsed = read_clock() if clock is None else clock
    if not isinstance(boot, str) or not boot or type(elapsed) not in (float, int) or not math.isfinite(elapsed) or elapsed < 0:
        boot, elapsed = None, None
    logical = advance_clock(conn, (boot, elapsed), dry_run=dry_run)
    rows = conn.execute("select e.root,e.epoch,e.basis,r.actor,r.behavior,r.repo,r.pr_id,r.artifact, "
                        "l.id,l.actor,l.behavior,l.repo,l.pr_id,l.status,l.action,l.outcome,l.head_sha,l.expected_head,l.review_id, "
                        "l.receipts,l.review_comments,l.artifact,l.resource_ownership,l.resources_settled_at "
                        "from review_evidence_epochs e join calls r on r.id=e.root join calls l on "
                        "l.id=json_extract(case when json_valid(r.artifact) then r.artifact else '{}' end, "
                        "'$.review_progress.last_call') where e.superseded_at is null and e.retired_at is null "
                        "and l.status in ('failed','stopped','interrupted','superseded') and l.resources_settled_at is not null "
                        "order by coalesce(e.retirement_checked,0),e.rowid limit ?", (limit,)).fetchall()
    retired = 0
    for row in rows:
        (root, epoch, basis, actor, behavior, repo, number, original_raw, call, last_actor, last_behavior,
         last_repo, last_number, status, action, outcome, head, expected, review_id, receipts, comments, last_raw,
         ownership, settled) = row
        if not dry_run:
            conn.execute("update review_evidence_epochs set retirement_checked=? where root=? and epoch=?", (now, root, epoch))
        try:
            saved = json.loads(original_raw or "{}").get("review_progress", {})
            last = json.loads(last_raw or "{}")
            link = last.get("review_resume") or {}
            failed_without_write = (status in {"failed", "stopped", "interrupted"} and action == "not_started"
                                    and outcome in {"continuation_required", "incomplete", "preflight_failed"} and head is None)
            newer_head_without_write = (status == "superseded" and action is None and outcome == "superseded"
                                       and isinstance(expected, str) and re.fullmatch(r"[0-9a-f]{40}", expected)
                                       and isinstance(head, str) and re.fullmatch(r"[0-9a-f]{40}", head)
                                       and head != expected and (last.get("review_context") or {}).get("head_sha") == expected)
            safe = (behavior in {"pr_review", "pr_approve"} and (actor, behavior, repo, number) ==
                    (last_actor, last_behavior, last_repo, last_number)
                    and (failed_without_write or newer_head_without_write)
                    and all(value is None for value in (review_id, receipts, comments))
                    and last.get("phase") == "reviewing" and last.get("review_response") is None
                    and (last.get("github_failure") or {}).get("submission") != "uncertain"
                    and saved.get("basis") == basis and saved.get("supersessions", 0) == epoch
                    and saved.get("phase") in {"paused", "held", "analyzing", "awaiting_source"}
                    and saved.get("owner") in {None, call} and not saved.get("publisher") and not saved.get("finalization")
                    and link.get("root_call") == root and link.get("basis") == basis
                    and link.get("generation") == saved.get("generation") and saved.get("last_call") == call
                    and resource_ownership.publication_released(settled, ownership, last))
        except (ValueError, TypeError, KeyError, AttributeError):
            safe = False
        if not safe:
            if unproven is not None:
                unproven.append({"root": root, "epoch": epoch})
            continue
        if not dry_run:
            conn.execute("update review_evidence_epochs set retired_at=?,retirement_kind='idle',coverage=?,boot=?,monotonic_at=?,logical_at=? "
                         "where root=? and epoch=? and superseded_at is null and retired_at is null",
                         (now, coverage(conn, root, epoch), boot, elapsed, logical, root, epoch))
        retired += 1
    return retired


def revive_idle(conn, root: str, epoch: int, basis: str) -> bool:
    """Reopen a claimed idle basis; return whether any saved content expired."""
    row = conn.execute("select basis,superseded_at,retired_at,retirement_kind from review_evidence_epochs "
                       "where root=? and epoch=?", (root, epoch)).fetchone()
    if row is None or row[2] is None:
        return False
    if row != (basis, None, row[2], "idle"):
        raise RuntimeError("review evidence epoch is no longer active")
    expired = bool(conn.execute("select 1 from review_evidence_inputs where root=? and epoch=? and payload is null "
                                "union all select 1 from review_evidence_artifacts where root=? and epoch=? and payload is null limit 1",
                                (root, epoch, root, epoch)).fetchone())
    conn.execute("update review_evidence_epochs set retired_at=null,retirement_kind=null,coverage=null,boot=null, "
                 "monotonic_at=null,logical_at=null,baseline_missing=max(baseline_missing,?) where root=? and epoch=?",
                 (int(expired), root, epoch))
    return expired


def retire_completed(conn, *, now: float, clock: tuple[str | None, float | None] | None = None,
                     dry_run: bool = False, unproven: list | None = None, limit: int = 64) -> int:
    """Start retention only for a receipted review whose resources settled."""
    from . import resource_ownership

    if type(limit) is not int or not 1 <= limit <= 64:
        raise ValueError("invalid review evidence retirement bound")
    boot, elapsed = read_clock() if clock is None else clock
    if not isinstance(boot, str) or not boot or type(elapsed) not in (float, int) or not math.isfinite(elapsed) or elapsed < 0:
        boot, elapsed = None, None
    logical = advance_clock(conn, (boot, elapsed), dry_run=dry_run)
    rows = conn.execute("select e.root,e.epoch,e.basis,r.actor,r.behavior,r.repo,r.pr_id,r.expected_head,r.artifact, "
                        "l.id,l.actor,l.behavior,l.repo,l.pr_id,l.expected_head,l.head_sha,l.review_id,l.action, "
                        "l.artifact,l.resource_ownership,l.resources_settled_at "
                        "from review_evidence_epochs e join calls r on r.id=e.root join calls l on "
                        "l.id=json_extract(case when json_valid(r.artifact) then r.artifact else '{}' end, "
                        "'$.review_progress.last_call') where e.superseded_at is null and e.retired_at is null "
                        "and l.status='completed' and l.resources_settled_at is not null "
                        "order by coalesce(e.retirement_checked,0),e.rowid limit ?", (limit,)).fetchall()
    retired = 0
    for row in rows:
        (root, epoch, basis, actor, behavior, repo, number, head, original_raw, call_id, last_actor, last_behavior,
         last_repo, last_number, last_expected, last_head, review_id, action, last_raw, ownership, settled) = row
        if not dry_run:
            conn.execute("update review_evidence_epochs set retirement_checked=? where root=? and epoch=?", (now, root, epoch))
        try:
            original = json.loads(original_raw or "{}")
            last = json.loads(last_raw or "{}")
            saved = original.get("review_progress", {})
            response = last.get("review_response")
            finalization = saved.get("finalization") or {}
            link, context = last.get("review_resume") or {}, last.get("review_context") or {}
            moved_head = (head != last_expected and context.get("head_sha") == last_expected
                          and link.get("root_call") == root and link.get("basis") == basis
                          and link.get("generation") == saved.get("generation") and saved.get("supersessions", 0) > 0)
            proven = (behavior in {"pr_review", "pr_approve"} and (actor, behavior, repo, number)
                      == (last_actor, last_behavior, last_repo, last_number)
                      and (head == last_expected or moved_head)
                      and isinstance(last_expected, str) and re.fullmatch(r"[0-9a-f]{40}", last_expected) and last_expected == last_head
                      and isinstance(review_id, str) and review_id.isdigit() and int(review_id) > 0
                      and action in {"reviewed_clean", "requested_changes", "approved"}
                      and last.get("phase") == "review_submitted" and isinstance(response, dict)
                      and response.get("head_sha") == last_expected and response.get("repository") == repo
                      and str(response.get("pull_number")) == str(number) and response.get("reviewer") == actor
                      and response.get("invocation_id") == saved.get("publisher") and saved.get("basis") == basis
                      and saved.get("supersessions", 0) == epoch and saved.get("phase") == "publishing"
                      and saved.get("complete") is True and saved.get("owner") == call_id
                      and saved.get("publisher") == finalization.get("call") and saved.get("publisher") is not None
                      and resource_ownership.publication_released(settled, ownership, last))
        except (ValueError, TypeError, KeyError, AttributeError):
            proven = False
        if not proven:
            if unproven is not None:
                unproven.append({"root": root, "epoch": epoch})
            continue
        if not dry_run:
            conn.execute("update review_evidence_epochs set retired_at=?,coverage=?,boot=?,monotonic_at=?,logical_at=? "
                         "where root=? and epoch=? and superseded_at is null and retired_at is null",
                         (now, coverage(conn, root, epoch), boot, elapsed, logical, root, epoch))
        retired += 1
    return retired


def retire_ordinary(conn, *, now: float, clock: tuple[str | None, float | None] | None = None,
                    dry_run: bool = False, unproven: list | None = None, limit: int = 16) -> int:
    """Retire ordinary evidence only after its original Call is settled."""
    from . import resource_ownership
    if type(limit) is not int or not 1 <= limit <= 64:
        raise ValueError("invalid ordinary evidence retirement bound")
    if not conn.execute("select 1 from sqlite_master where type='table' and name='ordinary_review_links'").fetchone():
        return 0
    boot, elapsed = read_clock() if clock is None else clock
    if not isinstance(boot, str) or not boot or type(elapsed) not in (float, int) or not math.isfinite(elapsed) or elapsed < 0:
        boot, elapsed = None, None
    logical = advance_clock(conn, (boot, elapsed), dry_run=dry_run)
    rows = conn.execute("select e.root,e.epoch,e.basis,c.id,c.status,c.actor,c.behavior,c.repo,c.pr_id,c.expected_head,"
                        "c.head_sha,c.review_id,c.receipts,c.review_comments,c.action,c.artifact,c.resource_ownership,c.resources_settled_at "
                        "from review_evidence_epochs e join ordinary_review_links l on l.root=e.root "
                        "join calls c on c.id=l.call_id where e.superseded_at is null and e.retired_at is null "
                        "and l.state='active' and c.status in ('failed','completed','stopped','interrupted','superseded') "
                        "and c.resources_settled_at is not null order by coalesce(e.retirement_checked,0),e.rowid limit ?", (limit,)).fetchall()
    retired = 0
    for row in rows:
        (root, epoch, basis, call, status, actor, behavior, repo, number, expected, observed, review_id,
         receipts, comments, action, raw, ownership, settled) = row
        if not dry_run:
            conn.execute("update review_evidence_epochs set retirement_checked=? where root=? and epoch=?", (now, root, epoch))
        try:
            artifact = json.loads(raw or "{}")
            link, context = artifact.get("ordinary_evidence") or {}, artifact.get("review_context") or {}
            response, failure = artifact.get("review_response") or {}, artifact.get("github_failure") or {}
            matching = (behavior in {"pr_review", "pr_approve"} and link.get("root") == root
                        and link.get("basis") == basis and link.get("state") == "active" and epoch == 0
                        and isinstance(expected, str) and re.fullmatch(r"[0-9a-f]{40}", expected)
                        and context.get("head_sha") == expected and context.get("repository") == repo
                        and str(context.get("pull_number")) == str(number)
                        and resource_ownership.publication_released(settled, ownership, artifact))
            no_write = (status in {"failed", "stopped", "interrupted"} and artifact.get("phase") == "reviewing"
                        and action in (None, "not_started")
                        and failure.get("submission") in (None, "none")
                        and all(value is None for value in (observed, review_id, receipts, comments)))
            completed = (status == "completed" and artifact.get("phase") == "review_submitted"
                         and action in {"reviewed_clean", "requested_changes", "approved"}
                         and isinstance(review_id, str) and review_id.isdigit() and int(review_id) > 0
                         and expected == observed and response.get("invocation_id") == call
                         and response.get("reviewer") == actor and response.get("head_sha") == expected
                         and response.get("repository") == repo and str(response.get("pull_number")) == str(number))
            proven = matching and (no_write or completed)
        except (ValueError, TypeError, KeyError, AttributeError):
            proven = False
        if not proven:
            if unproven is not None: unproven.append({"root": root, "epoch": epoch})
            continue
        if not dry_run:
            conn.execute("update review_evidence_epochs set retired_at=?,retirement_kind=?,coverage=?,boot=?,"
                         "monotonic_at=?,logical_at=? where root=? and epoch=? and superseded_at is null and retired_at is null",
                         (now, "ordinary_failed" if no_write else "ordinary_completed", coverage(conn, root, epoch),
                          boot, elapsed, logical, root, epoch))
        retired += 1
    return retired


def expire(conn, *, now: float, limit: int = 64, max_bytes: int = 4_000_000, dry_run: bool = False,
           clock: tuple[str | None, float | None] | None = None) -> dict:
    """Expire a bounded batch without touching an active review basis."""
    if type(limit) is not int or not 1 <= limit <= 64 or type(max_bytes) is not int or max_bytes < 1:
        raise ValueError("invalid review evidence expiration bound")
    cutoff = now - RETENTION_SECONDS
    logical = advance_clock(conn, clock, dry_run=dry_run)
    pending = conn.execute("select 1 from review_evidence_epochs e where coalesce(e.superseded_at,e.retired_at) is not null "
                           "and (exists(select 1 from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                           "and i.payload is not null) or exists(select 1 from review_evidence_artifacts a where "
                           "a.root=e.root and a.epoch=e.epoch and a.payload is not null)) limit 1").fetchone()
    if not pending:
        return {"records": 0, "bytes": 0, "more": False, "clock_unavailable": False, "clock_waiting": False}
    if logical is None:
        return {"records": 0, "bytes": 0, "more": False, "clock_unavailable": True, "clock_waiting": False}
    unknown = conn.execute("select 1 from review_evidence_epochs e where coalesce(e.superseded_at,e.retired_at) is not null "
                           "and e.logical_at is null "
                           "and (exists(select 1 from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                           "and i.payload is not null) or exists(select 1 from review_evidence_artifacts a where "
                           "a.root=e.root and a.epoch=e.epoch and a.payload is not null)) limit 1").fetchone()
    if unknown and not dry_run:
        conn.execute("update review_evidence_epochs set logical_at=?,clock_recovered=1 where rowid in "
                     "(select e.rowid from review_evidence_epochs e where coalesce(e.superseded_at,e.retired_at) is not null "
                     "and e.logical_at is null "
                     "and (exists(select 1 from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                     "and i.payload is not null) or exists(select 1 from review_evidence_artifacts a where "
                     "a.root=e.root and a.epoch=e.epoch and a.payload is not null)) limit 64)",
                     (logical,))
    waiting = conn.execute("select 1 from review_evidence_epochs e where coalesce(e.superseded_at,e.retired_at) is not null "
                           "and coalesce(e.superseded_at,e.retired_at)<=? and e.logical_at is not null "
                           "and ? - e.logical_at<? "
                           "and (exists(select 1 from review_evidence_inputs i where i.root=e.root and i.epoch=e.epoch "
                           "and i.payload is not null) or exists(select 1 from review_evidence_artifacts a where "
                           "a.root=e.root and a.epoch=e.epoch and a.payload is not null)) limit 1",
                           (cutoff, logical, RETENTION_SECONDS)).fetchone()
    removed = total = 0
    more = False
    for table in ("review_evidence_inputs", "review_evidence_artifacts"):
        rows = conn.execute(f"select t.rowid,length(t.payload) from {table} t join review_evidence_epochs e "
                            "on e.root=t.root and e.epoch=t.epoch "
                            "where t.payload is not null and coalesce(e.superseded_at,e.retired_at) is not null "
                            "and coalesce(e.superseded_at,e.retired_at)<=? "
                            "and e.logical_at is not null and ? - e.logical_at>=? "
                            "order by coalesce(e.superseded_at,e.retired_at),t.rowid limit ?",
                            (cutoff, logical, RETENTION_SECONDS, limit + 1)).fetchall()
        selected = []
        for rowid, size in rows:
            if removed >= limit or removed and total + size > max_bytes:
                more = True
                break
            selected.append(rowid)
            removed += 1
            total += size
        if selected and not dry_run:
            placeholders = ",".join("?" for _ in selected)
            conn.execute(f"update {table} set payload=null where rowid in ({placeholders})", selected)
    if removed and not dry_run:
        conn.execute("update review_evidence_clock set erase_pending=1,erase_generation=erase_generation+1 where singleton=1")
    return {"records": removed, "bytes": total, "more": more,
            "clock_unavailable": bool(unknown), "clock_waiting": bool(waiting)}


def finish_erasure(database) -> bool:
    """Checkpoint erased pages without waiting on an unrelated reader."""
    from . import caller_store

    conn = caller_store.connect(database, timeout=0)
    try:
        conn.execute("pragma busy_timeout=0")
        row = conn.execute("select erase_pending,erase_generation from review_evidence_clock where singleton=1").fetchone()
        if row is None or not row[0]:
            return False
        generation = row[1]
        mode = conn.execute("pragma journal_mode").fetchone()[0]
        if str(mode).lower() == "wal":
            busy, frames, copied = conn.execute("pragma wal_checkpoint(PASSIVE)").fetchone()
            if busy or frames < 0 or copied != frames:
                return True
            busy, _, _ = conn.execute("pragma wal_checkpoint(TRUNCATE)").fetchone()
            if busy:
                return True
        with conn:
            conn.execute("update review_evidence_clock set erase_pending=0 where singleton=1 and erase_generation=?", (generation,))
        return bool(conn.execute("select erase_pending from review_evidence_clock where singleton=1").fetchone()[0])
    except sqlite3.OperationalError as error:
        if "locked" in str(error).lower() or "busy" in str(error).lower():
            return True
        raise
    finally:
        conn.close()
