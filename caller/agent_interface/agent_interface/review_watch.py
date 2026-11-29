"""Stop obsolete PR analysis without interrupting a GitHub submission."""
from __future__ import annotations

import json
import hashlib
import os
import re
import signal
import sys
import subprocess
import tempfile
from pathlib import Path
from time import monotonic, sleep
from threading import current_thread, main_thread

from . import atoms, progress, review_budget, review_receipt, resource_ownership
from .review_gate import cancel_for_restart, cancel_when_idle, restart_may_be_safe, submission_active
from .provider_progress import MAX_LINE_BYTES, ProviderStream, READ_BYTES

PROGRESS_SECONDS = 1
POLL_SECONDS = 30
REVIEW_CONTEXT_POLL_SECONDS = 5
SIGNAL_POLL_SECONDS = 1
LIVE_INPUT_POLL_SECONDS = 15
HEAD_TIMEOUT_SECONDS = 10
STOP_GRACE_SECONDS = 2
# A provider CLI stuck in its own reconnect loop (codex retries a 429 for
# twenty minutes) hands off after a minute of nothing but stall signals,
# so Poise can move the run to the next slot on budget instead.
RATE_LIMIT_ABORT_SECONDS = 60
_RATE_LIMIT_WORDS = (
    b"rate limit",
    b"rate_limit",
    b"rate-limit",
)
# A bare mention ("mind the rate_limit window") is assistant prose, not a
# throttle event: provider diagnostics say what they are doing about it.
_THROTTLE_COMPANIONS = (
    b"retry",
    b"retries",
    b"reconnect",
    b"backoff",
    b"waiting",
    b"attempt",
    b"exceed",
    b"throttl",
    b"cooldown",
    b"429",
)
# A reconnect loop without quota evidence is a transport stall, not proof
# of a 429: codex prints the same "Reconnecting... n/m" lines for an idle
# WebSocket timeout. "reconnect" itself cannot be the retry evidence, or
# every mention of reconnecting would count.
_TRANSPORT_COMPANIONS = tuple(c for c in _THROTTLE_COMPANIONS if c != b"reconnect")
_RETRY_COUNTER = re.compile(rb"\d+\s*/\s*\d+")
_STATUS_429 = re.compile(rb"(?:status|http_status|status_code)\D{0,3}429\b")
_GITHUB_STATUS = re.compile(rb"github\s+\d{3}")


class ReviewSuperseded(RuntimeError):
    def __init__(self, head_sha: str, *, closed_target: dict | None = None, submission_attempted: bool = False):
        self.head_sha = atoms.expected_head(head_sha)
        self.closed_target = closed_target
        self.submission_attempted = submission_attempted
        reason = f"target {closed_target['state']}" if closed_target else "PR head or base changed"
        super().__init__(f"Review stopped early: {reason}; observed head {self.head_sha}")


def _provider_diagnostic(line: bytes, *, stderr: bool) -> bytes:
    try:
        event = json.loads(line)
    except ValueError:
        # stdout may be a truncated tool event; never match its raw suffix.
        if stderr and line.lower().startswith((b"error:", b"reconnecting...", b"provider retry:")):
            return line[:1024]
        return b""
    if not isinstance(event, dict):
        return b""
    retry = event.get("type") == "system" and event.get("subtype") == "api_retry"
    failed = event.get("type") in ("error", "turn.failed") or (
        event.get("type") == "result" and event.get("is_error") is True)
    if not (retry or failed):
        return b""
    diagnostics = ["Provider retry"] if retry else []
    for source in (event, event.get("error")):
        if isinstance(source, str):
            diagnostics.append(source[:500])
        elif isinstance(source, dict):
            for key in ("message", "code", "status", "status_code", "http_status"):
                value = source.get(key)
                if isinstance(value, str) or type(value) is int:
                    diagnostics.append(f"{key}: {str(value)[:500]}")
    errors = event.get("errors")
    if event.get("type") == "result" and isinstance(errors, list):
        diagnostics.extend(error[:500] for error in errors[:4] if isinstance(error, str))
    return "; ".join(diagnostics).encode("utf-8", "replace")


def _stall_kind(line: bytes) -> str | None:
    """Classify a provider diagnostic as quota or transport evidence.

    Returns "quota" for 429/rate-limit evidence, "transport" for a retry
    loop without quota evidence, and None for anything else — including
    assistant prose that merely mentions reconnecting.
    """
    lowered = line.lower()
    if _GITHUB_STATUS.search(lowered):
        # GitHub's own limit: switching models cannot fix it.
        return None
    if (_STATUS_429.search(lowered) or b"too many requests" in lowered
            or (any(word in lowered for word in _RATE_LIMIT_WORDS)
                and any(companion in lowered for companion in _THROTTLE_COMPANIONS))):
        return "quota"
    if ((b"reconnect" in lowered or b"exceeded retry limit" in lowered)
            and (_RETRY_COUNTER.search(lowered)
                 or any(companion in lowered for companion in _TRANSPORT_COMPANIONS))):
        return "transport"
    return None


class RateLimitAbort:
    """Kill a provider run stalled in its own retry loop.

    The first stall signal starts a minute's grace for the provider's own
    retry; any output line without a signal resets it. Past the minute
    with nothing but signals (or silence), the run is killed so Poise can
    move the review to the next slot instead of waiting out the budget.
    The handoff keeps the observed cause: quota evidence says rate-limited,
    a bare reconnect loop says reconnecting. Only selected error/retry event
    fields and native stderr diagnostics can start the clock or supply evidence.
    """

    def __init__(self) -> None:
        self.out_offset = 0
        self.err_offset = 0
        self.pending_out = b""
        self.pending_err = b""
        self.since: float | None = None
        self.quota = False
        self.signal = b""

    def scan(self, stdout, stderr) -> None:
        for stream, offsets in ((stdout, ("out_offset", "pending_out")), (stderr, ("err_offset", "pending_err"))):
            try:
                chunk = os.pread(stream.fileno(), READ_BYTES, getattr(self, offsets[0]))
            except OSError:
                continue
            setattr(self, offsets[0], getattr(self, offsets[0]) + len(chunk))
            data = getattr(self, offsets[1]) + chunk
            *lines, rest = data.split(b"\n")
            # An unfinished line can straddle reads. Keep it whole (up to the
            # shared line cap) so a long structured event still parses once
            # its newline arrives; diagnostics themselves stay bounded.
            setattr(self, offsets[1], rest[-MAX_LINE_BYTES:])
            for line in lines:
                self.feed(line, stderr=stream is stderr)

    def note(self, chunk: bytes, *, stderr: bool = False) -> None:
        for line in chunk.split(b"\n"):
            self.feed(line, stderr=stderr)

    def feed(self, line: bytes, *, stderr: bool = False) -> None:
        if not line.strip():
            return
        diagnostic = _provider_diagnostic(line.strip(), stderr=stderr)
        kind = _stall_kind(diagnostic)
        if kind is None:
            self.since = None
            self.quota = False
            self.signal = b""
        else:
            if self.since is None:
                self.since = monotonic()
            if kind == "quota":
                self.quota = True
            self.signal = diagnostic[:200]

    def check(self, provider: str | None, process: subprocess.Popen) -> None:
        # Only complete lines judge: a pending fragment may hold half a
        # marker, and feeding it early would both lose the signal and reset
        # the clock. scan() carries fragments across reads instead.
        if self.since is None or monotonic() - self.since < RATE_LIMIT_ABORT_SECONDS:
            return
        _stop_process_group(process)
        excerpt = self.signal.decode("utf-8", "replace") if self.signal else ""
        if self.quota:
            complaint = f"Provider rate-limited this run for over a minute ({provider or 'unknown'})"
        else:
            complaint = f"Provider kept reconnecting for over a minute ({provider or 'unknown'})"
        raise review_budget.ReviewLimitError(
            f"{complaint}; handing off so the next model can run instead{(': ' + excerpt) if excerpt else ''}",
            "review_provider_error")


class ReviewWatch:
    def __init__(self, pwd: str, pr: str, actor: str, head: str):
        self.pwd = pwd
        self.number = int(atoms.pr_number(pr))
        self.repo = atoms.repo_name(pr, pwd)
        self.actor = atoms.actor(actor)
        self.head = atoms.expected_head(head)
        self.closed_target: dict | None = None
        self.input_probe = None
        self.next_live_input_check = None
        self.input_hint = None
        self.context_sha = None
        self.context_moved = False
        self.head_etag = None
        self.head_conditional_supported = None
        self.submission_basis = None

    def __enter__(self):
        self.directory = resource_ownership.temporary_directory(prefix="agent-interface-review-watch-")
        work = self.directory.__enter__()
        try:
            self.gate_path = str(Path(work) / "submission.lock")
            Path(self.gate_path).touch(mode=0o600)
            self.receipt_path = str(Path(work) / "receipt.json")
        except BaseException:
            self.directory.__exit__(*sys.exc_info())
            raise
        return self

    def __exit__(self, *exc):
        self.directory.__exit__(*exc)

    def changed_head(self, timeout: float) -> str | None:
        try:
            command = [os.getenv("GITHUB_INTERFACE_CLI", "github-interface"), "--head-sha",
                       f"#{self.number}", "--repository", self.repo, "--token-user", self.actor]
            if self.context_sha is not None:
                command.append("--review-context-hint")
                command.append("--review-watch")
                if self.head_etag:
                    command.extend(["--etag", self.head_etag])
            done = subprocess.run(
                command,
                cwd=self.pwd, text=True, capture_output=True, timeout=timeout,
            )
            if done.returncode:
                if self.context_sha is not None:
                    self.head_conditional_supported = False
                    progress.review_input_monitor_warning("GitHub head check unavailable")
                return None
            fact = json.loads(done.stdout)
            if (not isinstance(fact, dict) or fact.get("action") != "head_sha"
                    or fact.get("repository") != self.repo
                    or type(fact.get("pull_number")) is not int
                    or fact["pull_number"] != self.number):
                if self.context_sha is not None:
                    self.head_conditional_supported = False
                    progress.review_input_monitor_warning("GitHub head check unavailable")
                return None
            if fact.get("outcome") == "unchanged":
                if self.head_etag is None or fact.get("etag") != self.head_etag:
                    self.head_conditional_supported = False
                    progress.review_input_monitor_warning("GitHub head check unavailable")
                    return None
                self.head_conditional_supported = True
                progress.review_input_monitor_recovered("GitHub head check unavailable")
                return None
            head = fact.get("head_sha")
            if (not isinstance(head, str) or not atoms.SHA_RE.fullmatch(head)
                    or fact.get("state") not in ("OPEN", "CLOSED", "MERGED")):
                if self.context_sha is not None:
                    self.head_conditional_supported = False
                    progress.review_input_monitor_warning("GitHub head check unavailable")
                return None
            if self.context_sha is not None:
                etag = fact.get("etag")
                if isinstance(etag, str) and 0 < len(etag) <= 512 and "\r" not in etag and "\n" not in etag:
                    self.head_etag, self.head_conditional_supported = etag, True
                    progress.review_input_monitor_recovered("conditional GitHub polling unavailable")
                else:
                    self.head_etag, self.head_conditional_supported = None, False
                    progress.review_input_monitor_warning("conditional GitHub polling unavailable")
                progress.review_input_monitor_recovered("GitHub head check unavailable")
            if fact["state"] in {"CLOSED", "MERGED"}:
                self.closed_target = fact
                return head
            context = fact.get("review_context_sha")
            self.context_moved = bool(self.context_sha and isinstance(context, str)
                                      and re.fullmatch(r"[0-9a-f]{64}", context) and context != self.context_sha)
            return head if head != self.head else None
        except (OSError, ValueError, subprocess.TimeoutExpired):
            # An unavailable/malformed check proves nothing. Keep the review;
            # the existing expected-head guard still protects its terminal call.
            if self.context_sha is not None:
                self.head_conditional_supported = False
                progress.review_input_monitor_warning("GitHub head check unavailable")
            return None

    def check_closed(self) -> None:
        if self.closed_target is not None:
            review_receipt.record_file(self.receipt_path)
            state = Path(self.gate_path).read_text()
            raise ReviewSuperseded(
                self.closed_target["head_sha"], closed_target=self.closed_target,
                submission_attempted=("submitted" in state or "uncertain" in state
                                      or submission_active(self.gate_path)),
            )

    def set_input_probe(self, probe, *, context_sha=None, on_change=None) -> None:
        self.input_probe = probe
        self.input_probe_on_change = on_change
        self.context_sha = context_sha
        self.context_moved = False
        if context_sha is not None and self.next_live_input_check is None:
            self.next_live_input_check = monotonic() + LIVE_INPUT_POLL_SECONDS

    def set_input_hint(self, hint) -> None:
        self.input_hint = hint
        if hint is None:
            progress.review_input_monitor_warning("discussion mirror unavailable")
        else:
            progress.review_input_monitor_recovered("discussion mirror unavailable")

    def prepare_submission_input(self, packet: str, *, pwd: str, pr: str, actor: str, head: str) -> None:
        """Bind the guarded Claude submission to the exact retained input."""
        from .review_continuation import analysis_basis
        value = json.loads(packet)
        if (value.get("repository"), value.get("pull_number"), value.get("head_sha")) != (self.repo, self.number, self.head):
            raise ValueError("submission input differs from the watched PR")
        self.submission_basis = analysis_basis(value, "")
        path = self.gate_path + ".basis"
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as handle:
            json.dump({"packet": value, "pwd": pwd, "pr": pr, "actor": actor, "head": head}, handle)

    def submission_inputs_changed(self) -> str | None:
        if self.submission_basis is None:
            return None
        path = Path(self.gate_path + ".changed")
        if not path.exists():
            return None
        from .review_continuation import analysis_basis
        value = json.loads(path.read_text())
        if (value.get("repository"), value.get("pull_number"), value.get("head_sha")) != (self.repo, self.number, self.head) \
                or analysis_basis(value, "") == self.submission_basis or Path(self.gate_path).read_text() != "cancelled\n":
            raise RuntimeError("submission input change lacks its original fenced proof")
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    def rotate_gate(self) -> None:
        """Keep a revoked gate revoked for any surviving old descendants."""
        if Path(self.gate_path).read_text() != "cancelled\n":
            raise RuntimeError("review submission gate cannot be renewed")
        descriptor, path = tempfile.mkstemp(prefix="submission-", suffix=".lock", dir=str(Path(self.gate_path).parent))
        os.close(descriptor)
        self.gate_path = path

    def run(self, args, *, input: str, cwd: str, timeout: float, env: dict, provider: str | None = None) -> subprocess.CompletedProcess:
        self.check_closed()
        deadline = monotonic() + timeout
        def head_interval():
            return min(POLL_SECONDS, REVIEW_CONTEXT_POLL_SECONDS) if self.context_sha is not None \
                and self.head_conditional_supported is not False else POLL_SECONDS
        next_head_check = monotonic() + head_interval()
        next_hint_check = monotonic() + min(SIGNAL_POLL_SECONDS, POLL_SECONDS)
        next_probe_check = monotonic()
        last_probed_hint = None
        pending_probe = None
        events = ProviderStream(provider)
        limited = RateLimitAbort()
        progress.stage("waiting_provider", "Waiting for provider", timeout=timeout)
        # Files avoid pipe backpressure while the supervisor checks GitHub.
        with tempfile.TemporaryFile(mode="w+t") as stdin, \
                tempfile.TemporaryFile(mode="w+t") as stdout, \
                tempfile.TemporaryFile(mode="w+t") as stderr:
            stdin.write(input)
            stdin.seek(0)
            process = subprocess.Popen(
                args, stdin=stdin, stdout=stdout, stderr=stderr, cwd=cwd,
                env=env, text=True, start_new_session=True,
            )
            completed = False
            previous_sigterm = None
            if current_thread() is main_thread():
                previous_sigterm = signal.signal(signal.SIGTERM, _interrupted)
            try:
                while True:
                    events.read(stdout)
                    limited.scan(stdout, stderr)
                    review_receipt.record_file(self.receipt_path)
                    changed_input = self.submission_inputs_changed()
                    if changed_input is not None:
                        from .review_continuation import InputsChanged
                        if process.returncode is None:
                            _stop_process_group(process)
                        else:
                            # wait() may already have reaped a fast provider.
                            # Never signal a possibly reused process group.
                            try:
                                os.killpg(process.pid, 0)
                            except ProcessLookupError:
                                pass
                            except OSError as error:
                                completed = True
                                raise review_budget.ReviewLimitError(
                                    "Review provider process group could not be checked; needs reconciliation",
                                    "review_recovery_failed") from error
                            else:
                                completed = True
                                raise review_budget.ReviewLimitError(
                                    "Review provider exited with a live process group; needs reconciliation",
                                    "review_recovery_failed")
                        events.read(stdout, final=True)
                        review_receipt.record_file(self.receipt_path)
                        stdout.seek(0)
                        stderr.seek(0)
                        completed = True
                        raise InputsChanged(changed_input, gate_revoked=True, stdout=stdout.read(), stderr=stderr.read())
                    if provider:
                        try:
                            if submission_active(self.gate_path):
                                progress.stage("submitting", "GitHub command in progress", timeout=max(0, deadline - monotonic()))
                        except OSError:
                            progress.warning()
                    if process.poll() is not None:
                        events.read(stdout, final=True)
                        review_receipt.record_file(self.receipt_path)
                        stdout.seek(0)
                        stderr.seek(0)
                        completed = True
                        # Revoke future submissions before recovery can start.
                        # An active submission is ambiguous and must be held.
                        if process.returncode and not cancel_when_idle(self.gate_path):
                            raise review_budget.ReviewLimitError(
                                "Provider exited during a GitHub submission; needs reconciliation",
                                "review_recovery_failed")
                        return subprocess.CompletedProcess(args, process.returncode, stdout.read(), stderr.read())
                    if pending_probe is not None and pending_probe.finished.is_set():
                        fresh = pending_probe.result()
                        pending_probe = None
                        if fresh is not None and cancel_for_restart(self.gate_path):
                            from .review_continuation import InputsChanged
                            if self.input_probe_on_change is not None:
                                try:
                                    self.input_probe_on_change(fresh)
                                    progress.review_input_monitor_recovered("mirror acknowledgment unavailable")
                                except (OSError, ValueError, KeyError, TypeError, AttributeError):
                                    progress.review_input_monitor_warning("mirror acknowledgment unavailable")
                            _stop_process_group(process)
                            events.read(stdout, final=True)
                            review_receipt.record_file(self.receipt_path)
                            stdout.seek(0)
                            stderr.seek(0)
                            completed = True
                            raise InputsChanged(fresh, gate_revoked=True, stdout=stdout.read(), stderr=stderr.read())
                    if self.closed_target is not None and cancel_when_idle(self.gate_path, allow_submitted=True):
                        self.check_closed()
                    # Completion wins over the abort: a run that just exited
                    # reports its own result, never a handoff.
                    limited.check(provider, process)
                    remaining = deadline - monotonic()
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(args, timeout)
                    try:
                        wait = min(PROGRESS_SECONDS, max(0.001, next_head_check - monotonic()), remaining)
                        if self.input_hint is not None:
                            wait = min(wait, max(0.001, next_hint_check - monotonic()))
                        if self.next_live_input_check is not None:
                            wait = min(wait, max(0.001, self.next_live_input_check - monotonic()))
                        process.wait(timeout=wait)
                    except subprocess.TimeoutExpired:
                        remaining = deadline - monotonic()
                        if remaining <= 0:
                            continue
                        now = monotonic()
                        head_due = now >= next_head_check
                        hint_due = self.input_hint is not None and now >= next_hint_check
                        live_due = self.next_live_input_check is not None and now >= self.next_live_input_check
                        if live_due:
                            self.next_live_input_check = now + LIVE_INPUT_POLL_SECONDS
                        if not (head_due or hint_due or live_due):
                            continue
                        changed = self.changed_head(min(HEAD_TIMEOUT_SECONDS, remaining)) if head_due else None
                        if head_due:
                            next_head_check = deadline if self.closed_target is not None else monotonic() + head_interval()
                        # Completion wins a race with a slow head lookup.
                        if process.poll() is not None:
                            continue
                        if changed and cancel_when_idle(self.gate_path, allow_submitted=self.closed_target is not None):
                            self.check_closed()
                            raise ReviewSuperseded(changed)
                        hint_changed = self.input_hint.changed() if hint_due else False
                        hint_version = None
                        if hint_changed:
                            hint_version = hashlib.sha256(json.dumps(self.input_hint.observed, sort_keys=True,
                                                                   separators=(",", ":")).encode()).digest()
                        if hint_due:
                            next_hint_check = monotonic() + min(SIGNAL_POLL_SECONDS, POLL_SECONDS)
                        if hint_due and (self.input_hint.unavailable or self.input_hint.stale):
                            progress.review_input_monitor_warning("mirror unavailable or stale")
                        elif hint_due:
                            progress.review_input_monitor_recovered("mirror unavailable or stale")
                        signal_due = (self.context_sha is None or self.context_moved or hint_changed) and (
                            monotonic() >= next_probe_check or (hint_version is not None and hint_version != last_probed_hint))
                        if self.input_probe is not None and pending_probe is None \
                                and (live_due or signal_due) \
                                and restart_may_be_safe(self.gate_path):
                            from .review_input_probe import InputProbe
                            pending_probe = InputProbe(self.input_probe, max(0.001, deadline - monotonic()))
                            next_probe_check = monotonic() + (head_interval() if self.context_moved else POLL_SECONDS)
                            if self.next_live_input_check is not None:
                                self.next_live_input_check = monotonic() + LIVE_INPUT_POLL_SECONDS
                            if hint_version is not None:
                                last_probed_hint = hint_version
            finally:
                try:
                    try:
                        if pending_probe is not None:
                            pending_probe.cancel()
                    finally:
                        if not completed:
                            _stop_process_group(process)
                finally:
                    if previous_sigterm is not None:
                        signal.signal(signal.SIGTERM, previous_sigterm)


def _interrupted(signum, _frame):
    raise SystemExit(128 + signum)


def _stop_process_group(process: subprocess.Popen) -> None:
    try:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        # Keep the leader unreaped until the final group signal, so its PID
        # cannot be reused for an unrelated process group during the grace.
        sleep(STOP_GRACE_SECONDS)
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS can report EPERM for a group containing only the unreaped
            # leader. Accept that only when the leader has actually exited.
            process.wait(timeout=0)
        process.wait()
