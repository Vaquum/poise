"""Bounded, best-effort observations; never a source of review authority."""
from __future__ import annotations

from contextvars import ContextVar
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
from threading import Event, Lock, Thread
from time import time, monotonic

from .review_budget import usage as _budget_usage

HEARTBEAT_SECONDS = 5
HISTORY_LIMIT = 20
REASONING_LIMIT = 64 * 1024
MINUTE_SECONDS = 60
REASONING_WARNING = "Provider reasoning could not be saved; activity updates continue."
_current: ContextVar[Progress | None] = ContextVar("review_progress", default=None)
EVIDENCE_WARNING = "Superseded review replay evidence is incomplete or unverified."
CONTEXT_WARNING = "Review continuing with limited repository context."


def _warning_list(current) -> list[str]:
    if not hasattr(current, "_warnings"):
        current._warnings = [current.state["warning"]] if current.state.get("warning") else []
    return current._warnings


def _render_warnings(current) -> None:
    warnings = _warning_list(current)
    ordered = [item for item in (EVIDENCE_WARNING, CONTEXT_WARNING) if item in warnings]
    ordered.extend(item for item in warnings if item not in ordered)
    selected = []
    for message in ordered:
        if len(" | ".join([*selected, message])) <= 160:
            selected.append(message)
    if len(selected) < len(ordered):
        notice = "Additional warnings."
        while selected and len(" | ".join([*selected, notice])) > 160:
            selected.pop()
        selected.append(notice)
    current.state["warning"] = " | ".join(selected) or None


def _add_warning(current, message: str) -> None:
    warnings = _warning_list(current)
    if message not in warnings:
        warnings.append(message)
    _render_warnings(current)


def _remove_warning(current, message: str | None) -> None:
    warnings = _warning_list(current)
    if message in warnings:
        warnings.remove(message)
    _render_warnings(current)


def stamp(value: float | None = None) -> str:
    return datetime.fromtimestamp(time() if value is None else value, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def stage(phase: str, message: str, *, timeout: float | None = None) -> None:
    current = _current.get()
    if current:
        current.stage(phase, message, timeout=timeout)


def provider_event(phase: str | None = None, message: str | None = None, reasoning: str | None = None) -> None:
    current = _current.get()
    if current:
        with current.lock:
            current.state["last_provider_event_at"] = stamp()
            if phase == "reasoning":
                current.reasoning_events += 1
                current.state["last_reasoning_at"] = stamp()
            if reasoning:
                current.reasoning_text = (current.reasoning_text + reasoning)[-REASONING_LIMIT:]
                current.observed_reasoning_chars += len(reasoning)
            if phase:
                current._stage(phase, message or phase)


def warning() -> None:
    current = _current.get()
    if current:
        with current.lock:
            message = "Some provider progress events could not be read."
            if message not in _warning_list(current):
                _add_warning(current, message)
                current._event(message)


def review_evidence_warning() -> None:
    current = _current.get()
    if current:
        with current.lock:
            message = EVIDENCE_WARNING
            _add_warning(current, message)
            current._event(message)


def review_input_monitor_warning(reason: str) -> None:
    _review_input_monitor_change(reason, True)


def review_input_monitor_failure(reason: str, diagnostic: dict | None) -> None:
    """Retain the last bounded process failure even after monitoring recovers."""
    review_input_monitor_warning(reason)
    current = _current.get()
    if not current or not isinstance(diagnostic, dict):
        return
    from . import caller_store
    from .process_diagnostic import diagnostic_from_stderr
    try:
        parsed = diagnostic_from_stderr("caller_diagnostic: " + json.dumps(diagnostic), "review_input_monitor")
        if parsed is None:
            return
        with caller_store.connect(current.database, timeout=0.1) as connection:
            connection.execute("update calls set artifact=json_set(coalesce(artifact,'{}'),"
                               "'$.review_input_monitor_last_failure',json(?)) where id=? and status='running'",
                               (json.dumps(parsed), current.call_id))
    except (OSError, sqlite3.Error, TypeError, ValueError) as error:
        print(f"[agent-interface] Review input monitor failure could not be recorded ({type(error).__name__}).", file=sys.stderr)


def publication_precheck_failure(reason: str, cause: str | None = None) -> None:
    """Retain a bounded failure even when the guard runs in a child process."""
    if reason not in {"provisional_read_failed", "issue_hints_unavailable", "too_many_issue_hints"}:
        raise ValueError("unknown publication precheck failure")
    current = _current.get()
    database = current.database if current else os.environ.get("AGENT_INTERFACE_RECEIPT_DB")
    call_id = current.call_id if current else os.environ.get("AGENT_INTERFACE_RECEIPT_CALL")
    if not database or not call_id:
        print(f"[agent-interface] Publication input precheck degraded: {reason}.", file=sys.stderr)
        return
    if not current and not re.fullmatch(r"[a-f0-9]{32}", call_id):
        print("[agent-interface] Publication input precheck failure has no valid Call binding.", file=sys.stderr)
        return
    from . import caller_store
    from .process_diagnostic import diagnostic_envelope
    if cause is not None and not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}", cause):
        raise ValueError("invalid publication precheck cause")
    evidence = diagnostic_envelope(operation="caller.review-publication-precheck", phase="submitting",
                                   outcome="degraded", message=f"{reason}: {cause}" if cause else reason,
                                   event_time=stamp(), call_id=call_id)
    try:
        connection = caller_store.connect(database, timeout=0.1)
        try:
            with connection:
                updated = connection.execute("update calls set artifact=json_set(coalesce(artifact,'{}'),"
                                             "'$.review_publication_precheck_last_failure',json(?)) "
                                             "where id=? and status='running' and behavior in ('pr_review','pr_approve')",
                                             (json.dumps(evidence), call_id)).rowcount
            if updated != 1:
                print("[agent-interface] Publication precheck failure has no running review Call.", file=sys.stderr)
        finally:
            connection.close()
    except (OSError, sqlite3.Error, TypeError, ValueError, RuntimeError) as error:
        print(f"[agent-interface] Publication precheck failure could not be recorded ({type(error).__name__}).", file=sys.stderr)


def review_input_monitor_recovered(reason: str) -> None:
    _review_input_monitor_change(reason, False)


def _review_input_monitor_change(reason: str, active: bool) -> None:
    current = _current.get()
    if not current:
        return
    from . import caller_store
    from .process_diagnostic import diagnostic_envelope

    with current.lock:
        faults = getattr(current, "_input_monitor_faults", set())
        if (reason in faults) == active:
            return
        previous = getattr(current, "_input_monitor_warning", None)
        if active:
            faults.add(reason)
        else:
            faults.remove(reason)
        current._input_monitor_faults = faults
        message = f"Review input monitoring is degraded: {'; '.join(sorted(faults))}." if faults else None
        current._input_monitor_warning = message
        _remove_warning(current, previous)
        if message:
            _add_warning(current, message)
        event = {"at": stamp(), "reason": reason, "state": "degraded" if active else "recovered"}
        history = getattr(current, "_input_monitor_history", [])
        history.append(event)
        del history[:-HISTORY_LIMIT]
        current._input_monitor_history = history
        current._event(f"Review input monitoring {'degraded' if active else 'recovered'}: {reason}.")
        state = {"active_reasons": sorted(faults), "history": list(history)}
    evidence = (diagnostic_envelope(operation="caller.review-input-monitor", phase="reviewing", outcome="degraded",
                                    severity="warning", message=message, event_time=stamp(), call_id=current.call_id)
                if message else None)
    try:
        connection = caller_store.connect(current.database, timeout=0.1)
        try:
            with connection:
                connection.execute("update calls set artifact=json_set(coalesce(artifact,'{}'),"
                                   "'$.review_input_monitor_warning',?,'$.review_input_monitor',json(?)), "
                                   "diagnostic=case when diagnostic is null or "
                                   "(json_extract(diagnostic,'$.operation')='caller.review-input-monitor' "
                                   "and coalesce(json_extract(diagnostic,'$.severity'),'')<>'error') then ? else diagnostic end "
                                   "where id=? and status='running'", (message, json.dumps(state),
                                                                        json.dumps(evidence) if evidence else None, current.call_id))
        finally:
            connection.close()
    except (OSError, sqlite3.Error) as error:
        print(f"[agent-interface] Review input monitor warning could not be recorded ({type(error).__name__}).", file=sys.stderr)


def review_context_warning(warnings: list[str]) -> None:
    current = _current.get()
    if not current:
        return
    from . import caller_store
    from .process_diagnostic import diagnostic_envelope

    message = CONTEXT_WARNING
    with current.lock:
        _add_warning(current, message)
        current._event(warnings[-1])
    evidence = diagnostic_envelope(operation="github-interface.review-context", phase="inspection",
                                   outcome="incomplete_context", severity="warning", message=message,
                                   stderr="\n".join(warnings), event_time=stamp(), call_id=current.call_id)
    try:
        connection = caller_store.connect(current.database, timeout=0.1)
        try:
            with connection:
                connection.execute("""update calls set
                    artifact=json_set(coalesce(artifact, '{}'), '$.review_context_warnings', json(?)),
                    diagnostic=case when json_extract(diagnostic, '$.severity') = 'error'
                                    or json_extract(diagnostic, '$.operation') = 'caller.review-evidence'
                                    then diagnostic else ? end
                    where id=? and status='running'""",
                    (json.dumps(warnings), json.dumps(evidence), current.call_id))
        finally:
            connection.close()
    except (OSError, sqlite3.Error) as error:
        print(f"[agent-interface] Review lookup warning could not be recorded ({type(error).__name__}).", file=sys.stderr)


def phase() -> str | None:
    current = _current.get()
    if current:
        with current.lock:
            return current.state["phase"]
    return None


def terminal(status: str) -> str | None:
    current = _current.get()
    if not current:
        return None
    current.flush()
    # Commit terminal observations in the same UPDATE as the actual outcome.
    # Until then the heartbeat continues to describe the last observed stage.
    with current.lock:
        now = stamp()
        snapshot = {**current.state, "phase": status, "phase_started_at": now,
                    "heartbeat_at": now, "deadline_at": None, "budget": _budget_usage(),
                    "events": [*current.state["events"], {"at": now, "message": f"Run {status}"}][-HISTORY_LIMIT:]}
        current.finished = True
        return json.dumps(snapshot, separators=(",", ":"))


def decode(raw: str | None) -> dict | None:
    try:
        value = json.loads(raw) if raw else None
        return value if isinstance(value, dict) else None
    except (TypeError, ValueError):
        return None


class Progress:
    def __init__(self, database: Path, call_id: str, phase: str = "preflight", message: str = "Checking PR state"):
        self.database, self.call_id = database, call_id
        self.lock = Lock()
        self.write_lock = Lock()
        self.stop = Event()
        self.finished = False
        self.warned = False
        self.reasoning_events = 0
        self.minute_at = monotonic()
        self.reasoning_text = ""
        self.observed_reasoning_chars = 0
        self.reasoning_path = database.parent / "reasoning" / f"{call_id}.txt"
        now = stamp()
        self.state = {
            "version": 1, "phase": phase, "phase_started_at": now,
            "heartbeat_at": now, "last_provider_event_at": None,
            "deadline_at": None, "warning": None,
            "last_reasoning_at": None, "reasoning_chars": 0, "reasoning_available": False,
            "events": [{"at": now, "message": message}],
        }

    def __enter__(self):
        self.token = _current.set(self)
        self.flush()
        self.thread = Thread(target=self._heartbeat, name="review-progress", daemon=True)
        self.thread.start()
        return self

    def __exit__(self, exc_type, error, _):
        try:
            if error is not None:
                from . import retain_native_failure
                retain_native_failure(self.call_id, error, phase=self.state["phase"], diagnostic=getattr(error, "diagnostic", None))
        finally:
            self.stop.set()
            self.thread.join(timeout=1)
            if not self.finished:
                self.stage("interrupted" if exc_type else "finished", "Worker interrupted" if exc_type else "Worker finished")
                self.flush()
            _current.reset(self.token)

    def _event(self, message: str) -> None:
        self.state["events"].append({"at": stamp(), "message": message[:160]})
        del self.state["events"][:-HISTORY_LIMIT]

    def _stage(self, phase: str, message: str) -> None:
        if self.state["phase"] != phase:
            self.state["phase"] = phase
            self.state["phase_started_at"] = stamp()
        if self.state["events"][-1]["message"] != message:
            self._event(message)

    def stage(self, phase: str, message: str, *, timeout: float | None = None) -> None:
        with self.lock:
            self._stage(phase, message)
            self.state["deadline_at"] = stamp(time() + timeout) if timeout is not None else None

    def _heartbeat(self) -> None:
        while not self.stop.wait(HEARTBEAT_SECONDS):
            self.flush()

    def flush(self) -> None:
        # A busy/broken observer must not delay or fail a GitHub operation.
        # If writes fail, the saved heartbeat ages visibly in Poise.
        try:
            with self.write_lock:
                with self.lock:
                    now = monotonic()
                    if now - self.minute_at >= MINUTE_SECONDS and not self.finished:
                        message = (f"Past minute: new reasoning activity ({self.reasoning_events} events)"
                                   if self.reasoning_events else "Past minute: no new reasoning activity")
                        self._event(message)
                        self.minute_at = now
                        self.reasoning_events = 0
                    if self.observed_reasoning_chars != self.state["reasoning_chars"]:
                        try:
                            self.reasoning_path.parent.mkdir(parents=True, exist_ok=True)
                            temporary = self.reasoning_path.with_suffix(".tmp")
                            temporary.write_text(self.reasoning_text, encoding="utf-8")
                            temporary.replace(self.reasoning_path)
                        except (OSError, UnicodeError):
                            _add_warning(self, REASONING_WARNING)
                        else:
                            self.state["reasoning_chars"] = self.observed_reasoning_chars
                            self.state["reasoning_available"] = True
                            _remove_warning(self, REASONING_WARNING)
                    snapshot = {**self.state, "heartbeat_at": stamp()}
                    encoded = json.dumps(snapshot, separators=(",", ":"))
                from . import caller_store
                connection = caller_store.connect(self.database, timeout=0.1)
                try:
                    with connection:
                        connection.execute("update calls set progress=? where id=? and ended_at is null", (encoded, self.call_id))
                finally:
                    connection.close()
        except (OSError, sqlite3.Error):
            if not self.warned:
                print("[agent-interface] Progress recording unavailable; review execution continues.", file=sys.stderr)
                self.warned = True
