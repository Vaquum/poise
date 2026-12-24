from __future__ import annotations

from . import progress, review_budget, review_receipt
from .process_diagnostic import command_failure, diagnostic_envelope, diagnostic_from_stderr, diagnostic_message
from .provider_progress import claude_error, claude_result

import json
import os
import re
import shlex
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlparse

from .claude_acl import env as claude_env
from .claude_acl import settings, tools_arg
from .model_catalog import CATALOG

STRUCTURED_POLICY = (
    "Review the supplied immutable PR packet and return the required JSON verdict. "
    "Do not call tools or run commands. Caller will submit the verdict through github-interface. "
    "Use request_changes with all blocking inline findings, reviewed_clean for a clean initial "
    "review, or approve for a follow-up when all requested changes are addressed and there "
    "are no new blocking issues. The action enum limits the verdicts allowed for this run. "
    "When the rules below say to call a command, express that decision in the JSON instead."
)

DEFAULT_P = 2
MAX_GOVERNED_PROMPT_BYTES = 3_000_000
SHA_RE = re.compile(r"[0-9a-f]{40}")
USERNAME_RE = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?")
SOURCE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}")
CORRELATION_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")


class AgentPreflightError(RuntimeError):
    def __init__(self, message: str, code: str | None = None, diagnostic: dict | None = None):
        super().__init__(message)
        self.code = code
        self.diagnostic = diagnostic


class ReviewVerdictError(AgentPreflightError):
    """A structured verdict failed its correction before any submission."""


class PacketQuotaError(AgentPreflightError):
    """A read-only packet command proved that a primary GitHub quota was exhausted."""

    def __init__(self, message: str, reset_at_ms: int):
        super().__init__(message, "rate_limit")
        self.reset_at_ms = reset_at_ms


# A provider that refused the work or an account it cannot use: running the
# same input again cannot succeed until a person acts.
CONTENT_REFUSAL = "safeguards flagged this message"
PROVIDER_BLOCKS = (
    "MUSE GUARD: Muse provider access is latched off locally",
    "Grok Build usage balance exhausted",
    CONTENT_REFUSAL,
)


def provider_blocked(message: str) -> bool:
    return any(block in message for block in PROVIDER_BLOCKS)


def credential_rejected(message: str) -> bool:
    if re.search(r"github|\bgh:", message, re.I):
        return False
    return bool(re.search(
        r"not\s+(?:signed|logged)\s+in|missing\s+credentials|invalid_grant|refresh_token_(?:reused|expired|revoked)"
        r"|\b401\s+unauthorized\b|authentication[_ ](?:failed|error)"
        r"|(?:refresh\s+token|credentials?)[^.\n]{0,160}(?:already\s+used|reused|revoked|expired|invalid|rejected)"
        r"|(?:invalid|expired|revoked)\s+(?:refresh\s+)?(?:token|credentials?)", message, re.I))


# Bounded, redacted provider cause. Never persist raw event streams or tool
# output: prefer the provider's own error line, redact credential shapes, and
# truncate. Mirrors the github-interface redactor's patterns without its env.
_CAUSE_LIMIT = 500


def redact_cause(text: str) -> str:
    redacted = re.sub(r"(?im)\b(?:proxy-authorization|authorization|set-cookie|cookie)\s*[:=][^\r\n]*",
                      "[redacted header]", text)
    redacted = re.sub(r"(?i)\b(?:basic|bearer|token)\s+[^\s,;\"']+", "[redacted credential]", redacted)
    redacted = re.sub(r"(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)", "[redacted]", redacted)
    redacted = re.sub(r"(?i)(https?://)[^\s/@]+@", r"\1[redacted]@", redacted)
    return re.sub(r"(?i)([?&](?:token|key|secret|password|auth|signature)=)[^\s&#]+", r"\1[redacted]", redacted)


def bounded_cause(text: str, limit: int = _CAUSE_LIMIT) -> str:
    cleaned = redact_cause(" ".join(str(text or "").split()))
    return cleaned[:limit] if len(cleaned) <= limit else cleaned[:limit] + "…"


def pr_number(pr: str) -> str:
    raw = str(pr).strip().rstrip("/")
    if "/pull/" in raw:
        raw = raw.rsplit("/pull/", 1)[1].split("/", 1)[0]
    raw = raw.lstrip("#")
    if not raw.isdigit() or int(raw) < 1:
        raise ValueError("pr must be a number, #number, or GitHub PR URL")
    return raw


def pr_ref(pr: str) -> str:
    return f"#{pr_number(pr)}"


def repo_name(pr: str, pwd: str | None = None) -> str:
    path = urlparse(str(pr)).path.strip("/").split("/")
    if len(path) >= 4 and path[2] == "pull":
        return f"{path[0]}/{path[1]}"
    if pwd:
        remote = subprocess.run(
            ["git", "remote", "get-url", "origin"],
            cwd=pwd,
            text=True,
            capture_output=True,
        )
        if remote.returncode == 0:
            raw = remote.stdout.strip().removesuffix(".git")
            remote_path = (
                raw.rsplit(":", 1)[-1]
                if "@" in raw and ":" in raw
                else urlparse(raw).path.strip("/")
            )
            parts = remote_path.split("/")
            if len(parts) >= 2 and parts[-2] and parts[-1]:
                return f"{parts[-2]}/{parts[-1]}"
    raise ValueError("repository cannot be determined from PR URL or working directory")


def explicit_repository(pr: str) -> list[str]:
    """Pin URL-based reviews independently of the working directory's Git remote."""
    path = urlparse(str(pr)).path.strip("/").split("/")
    return ["--repository", f"{path[0]}/{path[1]}"] if len(path) >= 4 and path[2] == "pull" else []


def actor(value: str) -> str:
    actor_name = str(value).strip()
    if not USERNAME_RE.fullmatch(actor_name):
        raise ValueError("actor must be a GitHub username")
    return actor_name


def expected_head(value: str) -> str:
    head = str(value).strip().lower()
    if not SHA_RE.fullmatch(head):
        raise ValueError("expected-head must be a 40-character commit SHA")
    return head


def source(value: str) -> str:
    source_name = str(value).strip()
    if not SOURCE_RE.fullmatch(source_name):
        raise ValueError("source must be a stable 1-128 character identifier")
    return source_name


def correlation_id(value: str) -> str:
    correlation = str(value).strip()
    if not CORRELATION_RE.fullmatch(correlation):
        raise ValueError("correlation-id must be a stable 1-128 character identifier")
    return correlation


def last_reviewed_head(pwd: str, pr: str, actor_name: str) -> str | None:
    """The last head with controller-proven complete source coverage, if any."""
    limit = review_budget.timeout(120)
    progress.stage("locating_last_review", "Locating the last reviewed head", timeout=limit)
    args = [
        os.getenv("GITHUB_INTERFACE_CLI", "github-interface"),
        "--review-activity-since",
        pr_ref(pr),
        "--username",
        actor(actor_name),
        "--since",
        "1970-01-01T00:00:00Z",
        "--token-user",
        actor(actor_name),
    ]
    args.extend(explicit_repository(pr))
    try:
        done = subprocess.run(args, cwd=pwd, text=True, capture_output=True, timeout=limit)
    except (OSError, subprocess.TimeoutExpired) as error:
        diagnostic = command_failure(error, "review_history", pwd, limit)
        raise AgentPreflightError(str(error), diagnostic=diagnostic) from error
    if done.returncode:
        error = (done.stderr or done.stdout).strip() or f"github-interface exited {done.returncode}"
        diagnostic = diagnostic_from_stderr(done.stderr, "review_history")
        raise AgentPreflightError(diagnostic_message(diagnostic) if diagnostic else error, None, diagnostic)
    try:
        reply = json.loads(done.stdout)
    except ValueError as error:
        raise AgentPreflightError(f"review activity is not JSON: {error}") from error
    commit = reply.get("reviewer_latest_complete_commit") if isinstance(reply, dict) else None
    if commit in (None, ""):
        return None
    try:
        return expected_head(commit)
    except ValueError as error:
        raise AgentPreflightError(f"review activity returned an invalid last reviewed head: {commit!r}",
                                  "review_contract_violation") from error


def packet(
    pwd: str,
    pr: str,
    actor_name: str,
    head: str,
    p: str | None = None,
    since_head: str | None = None,
    *,
    reserve: float = 0,
    manifest: bool | None = None,
    fresh: bool = False,
    timeout_s: float | None = None,
    report_progress: bool = True,
    command_runner=None,
    provisional_packet: dict | None = None,
    force_issues: list[int] | None = None,
    verified_issues: list[dict] | dict | None = None,
    publication_basis: dict | None = None,
) -> str:
    from . import review_continuation, review_stages
    if sum(value is not None for value in (provisional_packet, verified_issues, publication_basis)) > 1:
        raise ValueError("cannot combine review input modes")
    if manifest is None and review_continuation.enabled():
        from .ordinary_review_evidence import select_finalization_resume
        select_finalization_resume()
    if manifest is None and review_continuation.select_automatically():
        complete = None
        try:
            ordinary = packet(pwd, pr, actor_name, head, p, since_head, reserve=reserve, manifest=False, fresh=fresh,
                              timeout_s=timeout_s, report_progress=report_progress, command_runner=command_runner,
                              provisional_packet=provisional_packet, force_issues=force_issues, verified_issues=verified_issues,
                              publication_basis=publication_basis)
        except AgentPreflightError as error:
            if error.code != "review_packet_too_large":
                raise
        else:
            value = json.loads(ordinary)
            if review_receipt.coverage_disposition(value) == "complete" and isinstance(value.get("diff"), str):
                if len(value["files"]) <= review_stages.STAGE_MAX_FILES \
                        and len(value["diff"].encode()) <= review_stages.STAGE_MAX_DIFF_BYTES:
                    review_continuation.ordinary_review()
                    return ordinary
                complete = value
        deferred = packet(pwd, pr, actor_name, head, p, reserve=reserve, manifest=True, fresh=fresh,
                          timeout_s=timeout_s, report_progress=report_progress, command_runner=command_runner,
                          provisional_packet=provisional_packet, force_issues=force_issues, verified_issues=verified_issues,
                          publication_basis=publication_basis)
        cache = review_budget.packet_cache()
        if complete is not None and cache is not None:
            key = _staged_source_key(complete)
            if key is not None:
                cache[key] = complete["diff"]
        return deferred
    manifest = review_continuation.enabled() if manifest is None else manifest
    cache = None if fresh or provisional_packet is not None or verified_issues is not None or publication_basis is not None else review_budget.packet_cache()
    key = (pwd, pr, actor_name, head, p, since_head, manifest)
    if cache is not None and key in cache:
        return cache[key]
    while True:
        limit = review_budget.timeout(600, reserve=reserve)
        if timeout_s is not None:
            limit = min(limit, timeout_s)
        if report_progress:
            progress.stage("preparing_packet", "Preparing PR packet", timeout=limit)
        args = [
            os.getenv("GITHUB_INTERFACE_CLI", "github-interface"),
            "--pr-review",
            pr_ref(pr),
            "--expected-head",
            expected_head(head),
            "--token-user",
            actor(actor_name),
        ]
        args.extend(explicit_repository(pr))
        if p:
            args.extend(["--p", _priority(p)])
        if since_head:
            args.extend(["--since-head", since_head])
        if manifest:
            args.append("--manifest-only")
        try:
            if provisional_packet is None and verified_issues is None and publication_basis is None:
                done = (command_runner or subprocess.run)(args, cwd=pwd, text=True, capture_output=True, timeout=limit)
            else:
                # Keep the retained inputs out of command arguments and remove
                # the mode-0600 file as soon as the bounded read settles.
                with tempfile.TemporaryDirectory(prefix="review-issue-probe-") as directory:
                    path = Path(directory) / "issues.json"
                    value = ({"packet": provisional_packet if provisional_packet is not None else publication_basis,
                              "force_issues": force_issues or []}
                             if provisional_packet is not None or publication_basis is not None else verified_issues)
                    path.write_text(json.dumps(value))
                    path.chmod(0o600)
                    flag = ("--provisional-packet" if provisional_packet is not None else
                            "--publication-basis" if publication_basis is not None else "--verified-issues")
                    done = (command_runner or subprocess.run)([*args, flag, str(path)],
                        cwd=pwd, text=True, capture_output=True, timeout=limit)
        except (OSError, subprocess.TimeoutExpired) as error:
            diagnostic = command_failure(error, "packet_acquisition", pwd, limit)
            try:
                review_budget.timeout(1, reserve=reserve)
            except review_budget.ReviewLimitError as exhausted:
                exhausted.diagnostic = diagnostic
                raise
            raise AgentPreflightError(str(error), diagnostic=diagnostic) from error
        if publication_basis is not None:
            for line in (done.stderr or "").splitlines():
                match = re.fullmatch(r"publication_precheck_degraded: ([A-Za-z][A-Za-z0-9_]{0,79})", line)
                if match:
                    progress.publication_precheck_failure("provisional_read_failed", match[1])
                    break
        if done.returncode:
            error = (done.stderr or done.stdout).strip() or f"github-interface exited {done.returncode}"
            quota = review_receipt.confirmed_packet_quota(error)
            if quota is not None:
                raise PacketQuotaError(*quota)
            code = ("review_packet_too_large" if error.startswith("error: review_packet_too_large:")
                    else "review_since_head_unknown" if error.startswith("error: review_since_head_unknown:")
                    else None)
            diagnostic = diagnostic_from_stderr(done.stderr, "packet_acquisition")
            raise AgentPreflightError(diagnostic_message(diagnostic) if diagnostic else error, code, diagnostic)
        try:
            reply = json.loads(done.stdout)
            if not isinstance(reply, dict):
                raise ValueError("PR packet is not an object")
            if reply.get("outcome") == "superseded":
                if (reply.get("action") != "read" or reply.get("repository") != repo_name(pr, pwd)
                        or type(reply.get("pull_number")) is not int
                        or reply["pull_number"] != int(pr_number(pr))):
                    raise ValueError("superseded packet differs from the review target")
                observed_head = expected_head(reply.get("head_sha"))
                if observed_head == expected_head(head):
                    continue
                from .review_watch import ReviewSuperseded
                raise ReviewSuperseded(observed_head)
        except ValueError as error:
            raise AgentPreflightError(f"cannot read PR packet: {error}") from error
        break
    if cache is not None:
        cache[key] = done.stdout
    return done.stdout


def _staged_source_key(packet: dict) -> tuple | None:
    # Discussion can change across packet reads without changing the source.
    repository, number, since = packet.get("repository"), packet.get("pull_number"), packet.get("since_head_sha")
    if not isinstance(repository, str) or type(number) is not int or (since is not None and not isinstance(since, str)):
        return None
    try:
        commits = tuple(expected_head(sha) for sha in
                        (packet["pull"]["base"]["sha"], packet["merge_base_sha"], packet["head_sha"]))
        return ("staged_source", repository, number, commits, since,
                json.dumps([packet["files"], packet.get("excluded_files", [])], sort_keys=True))
    except (KeyError, TypeError, ValueError):
        return None


def cached_staged_diff(manifest: dict) -> str | None:
    if manifest.get("diff_deferred") is True:
        return (review_budget.packet_cache() or {}).get(_staged_source_key(manifest))
    return None


def fixed_mutation_args(actor_name: str, head: str) -> str:
    return (
        f"--expected-head {expected_head(head)} "
        f"--token-user {actor(actor_name)}"
    )


def mutation_repository_args(pr: str) -> str:
    return " ".join(shlex.quote(part) for part in explicit_repository(pr))


def prompt(
    policy: str,
    severity: tuple[str, ...],
    rules: tuple[str, ...],
    body: str,
    tools: list[str],
    note: str = "",
    p: str | None = None,
) -> str:
    level = int(_priority(p or f"p{DEFAULT_P}").removeprefix("p"))
    levels = "/".join(f"p{number}" for number in range(level + 1))
    legend = "\n".join(f"- {line}" for line in severity[: level + 1])
    ruleblock = "\n".join(f"- {line.format(levels=levels)}" for line in rules)
    memories = f"Memories from the past:\n{note}\n\n" if note.strip() else ""
    return (
        f"{memories}{policy}\n\nSeverity:\n{legend}\n\nRules:\n{ruleblock}"
        f"\n\nPR packet:\n{body}\n\nAllowed:\n" + "\n".join(tools)
    )


def analysis_policy(system: str, text: str, packet: str) -> str:
    """Material review input for the continuation basis, without the packet
    body or the appended pinned-repository suffix. The suffix starts after
    the packet; a note that repeats its heading must not truncate the basis."""
    marker = "\n\nPinned review repository:"
    at = text.find(packet) if packet else -1
    cut = text.find(marker, at + len(packet) if at >= 0 else 0)
    base = text[:cut] if cut >= 0 else text
    return system + "\n" + (base.replace(packet, "<pinned packet>", 1) if packet else base)


def issue_verification_basis(packet: dict) -> list[dict] | dict | None:
    issues = packet.get("linked_issues")
    since = (packet.get("pull") or {}).get("_caller_issue_since")
    return {"issues": issues, "since": since} if since is not None else issues


def fresh_review_packet(pwd: str, pr: str, actor_name: str, head: str, original: str, timeout=None, command_runner=None,
                        *, provisional=False, force_issues=None, publication_precheck=False) -> str:
    previous = json.loads(original)
    if provisional and publication_precheck:
        raise ValueError("cannot combine provisional and publication checks")
    options = dict(fresh=True, timeout_s=timeout, report_progress=False, command_runner=command_runner)
    if provisional or publication_precheck:
        issues = previous.get("linked_issues")
        if not isinstance(issues, list):
            raise AgentPreflightError("review input check lacks linked-issue evidence")
        options["provisional_packet" if provisional else "publication_basis"] = previous
        options["force_issues"] = force_issues
    elif isinstance(previous.get("linked_issues"), list):
        options["verified_issues"] = issue_verification_basis(previous)
    try:
        fresh = packet(pwd, pr, actor_name, head, previous.get("p"), previous.get("since_head_sha"),
                       manifest=False, **options)
    except AgentPreflightError as error:
        if error.code != "review_packet_too_large":
            raise
        fresh = packet(pwd, pr, actor_name, head, previous.get("p"), previous.get("since_head_sha"),
                       manifest=True, **options)
    value = json.loads(fresh)
    if (value.get("repository"), value.get("pull_number"), value.get("head_sha")) != \
            (repo_name(pr, pwd), int(pr_number(pr)), head):
        raise AgentPreflightError("review input check returned a different target")
    return fresh


def publication_issue_hints(packet: dict) -> list[int] | None:
    """Bound direct reads while preserving mirrored issue-change signals."""
    from . import review_continuation, review_input_hint
    issues = packet.get("linked_issues")
    if not isinstance(issues, list):
        return []
    prior = {item.get("number"): item for item in issues if isinstance(item, dict) and type(item.get("number")) is int}
    forced = set(prior) if len(prior) <= 5 else set()
    hint = review_continuation._input_hint.get()
    try:
        if hint is not None:
            hint.changed()
            if hint.unavailable:
                progress.publication_precheck_failure("issue_hints_unavailable")
            else:
                forced.update(hint.changed_issue_numbers())
        else:
            path = os.environ.get("AGENT_INTERFACE_REVIEW_HINT_DB")
            if path:
                observed = review_input_hint.snapshot(Path(path), packet.get("repository", ""), packet.get("pull_number"), components=True)
                mirrored = observed.get("issues") if isinstance(observed, dict) else None
                if not isinstance(mirrored, dict):
                    progress.publication_precheck_failure("issue_hints_unavailable")
                    return sorted(forced)
                for number in set(map(str, prior)) | set(mirrored):
                    if not isinstance(number, str) or not number.isdigit() or int(number) < 1:
                        continue
                    entry, old = mirrored.get(number), prior.get(int(number))
                    proof = entry.get("proof") if isinstance(entry, dict) else None
                    if old is None or entry is None or not isinstance(proof, dict) or not proof \
                            or any(old.get(key) != value for key, value in proof.items()):
                        forced.add(int(number))
    except (OSError, ValueError, TypeError, RuntimeError):
        progress.publication_precheck_failure("issue_hints_unavailable")
        return sorted(forced)
    if len(forced) > 100:
        progress.publication_precheck_failure("too_many_issue_hints")
        return None
    return sorted(forced)


def publication_review_packet(pwd: str, pr: str, actor_name: str, head: str, original: str,
                              *, staged: bool = False, own_followup: dict | None = None, reserve: int = 0) -> str:
    """Only return an early packet when the publication comparison rejects it."""
    from . import review_continuation
    previous = json.loads(original)
    hints = publication_issue_hints(previous)
    def fetch(early: bool) -> str:
        if not staged:
            return (fresh_review_packet(pwd, pr, actor_name, head, original,
                                        publication_precheck=True, force_issues=hints)
                    if early else fresh_review_packet(pwd, pr, actor_name, head, original))
        options = ({"publication_basis": previous, "force_issues": hints} if early
                   else {"verified_issues": issue_verification_basis(previous)})
        return packet(pwd, pr, actor_name, head, previous.get("p"), previous.get("since_head_sha"),
                      reserve=reserve, manifest=previous.get("diff_deferred") is True, fresh=True, **options)
    def verified() -> str:
        result = fetch(False)
        if "_caller_publication_precheck" in json.loads(result):
            raise AgentPreflightError("independent publication check remained provisional")
        return result
    early = hints is not None
    fresh = fetch(early)
    value = json.loads(fresh)
    missing = object()
    marker = value.pop("_caller_publication_precheck", missing)
    if not early:
        if marker is not missing:
            raise AgentPreflightError("invalid publication precheck marker")
        return fresh
    if marker is missing:
        # An older github-interface does not distinguish early candidates
        # from complete verification. Never treat its response as authority.
        return verified()
    if type(marker) is not bool:
        raise AgentPreflightError("invalid publication precheck marker")
    candidate = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if not marker:
        return candidate
    from .structured_review import _without_own_followup
    checked = _without_own_followup(candidate, original, own_followup)
    if review_continuation.analysis_basis(checked, "") == review_continuation.analysis_basis(previous, ""):
        return verified()
    return candidate


def run_agent(
    pwd: str,
    system: str,
    text: str,
    tools: list[str],
    behavior: str,
    timeout_s: int = 3600,
    *,
    model: str | None = None,
    pr: str = "",
    actor_name: str = "",
    head: str = "",
    repository=None,
    packet: str = "",
    note: str = "",
    capped: bool = False,
    review_round: int | None = None,
    review_cap: int | None = None,
    review_scope: str = "",
) -> str:
    spec = CATALOG.review_model(behavior, model)
    from . import review_continuation
    if review_continuation.enabled() and repository is None:
        raise AgentPreflightError("review continuation requires a pinned repository")
    policy = analysis_policy(system, text, packet)
    if review_continuation.enabled():
        policy += "\n" + json.dumps([capped, review_round, review_cap])
    review_receipt.prepare_response(packet, spec.identity, review_scope, policy=policy)
    if spec.provider == "claude" and review_round is None and not review_continuation.enabled():
        from .review_repository import require_source
        if packet:
            require_source(json.loads(packet), getattr(repository, "warnings", []))
        prompt_bytes = len(text.encode("utf-8"))
        if prompt_bytes > MAX_GOVERNED_PROMPT_BYTES:
            raise AgentPreflightError(
                "PR packet is too large for a reliable atomic review: "
                f"{prompt_bytes} bytes exceeds {MAX_GOVERNED_PROMPT_BYTES} after data exclusions; "
                "reduce the remaining review input",
                "review_packet_too_large",
                diagnostic_envelope(operation="provider.input_admission", phase="before_provider_launch",
                                    outcome="resource_failure",
                                    context={"actual_input_bytes": prompt_bytes,
                                             "input_limit_bytes": MAX_GOVERNED_PROMPT_BYTES, "provider_started": False}),
            )
    else:
        # Structured providers stage a large packet into file groups first;
        # the runner admits each stage against the same limit.
        from .structured_review import run
        return run(pwd, system, text, spec, behavior, pr, actor_name, head, timeout_s, repository=repository,
                   packet=packet, capped=capped, review_round=review_round, review_cap=review_cap,
                   continuation_policy=policy, review_scope=review_scope)
    from .review_watch import ReviewWatch
    with ReviewWatch(pwd, pr, actor_name, head) as watch:
        input_guard = bool(packet and review_continuation._ordinary.get() and review_receipt._call.get())
        command = [
                os.getenv("CLAUDE_CLI", "claude"),
                "--print",
                "--output-format", "stream-json", "--verbose", "--include-partial-messages",
                "--thinking-display", "summarized",
                "--model",
                spec.selector,
                "--effort",
                spec.effort,
                "--permission-mode",
                "dontAsk",
                "--setting-sources",
                "",
                "--tools",
                tools_arg(tools),
                "--no-session-persistence",
                "--allowedTools",
                *tools,
                "--settings",
                settings(tools, review_gate=watch.gate_path, output_tokens=review_budget.OUTPUT_TOKENS,
                         review_receipt=watch.receipt_path, review_root=str(repository.root) if repository else None,
                         review_input_guard=input_guard),
                "--system-prompt",
                system,
            ]
        evidence = None
        if packet and review_continuation._ordinary.get() and review_receipt._call.get():
            from .ordinary_review_evidence import OrdinaryEvidence
            evidence = OrdinaryEvidence(packet, system, text, spec.identity, command)
            watch.prepare_submission_input(packet, pwd=pwd, pr=pr, actor=actor_name, head=head)
        identity = (repo_name(pr, pwd), pr_number(pr), actor_name, head, behavior)
        if evidence is not None and hasattr(watch, "set_input_probe"):
            def probe(timeout, command_runner):
                try:
                    previous = json.loads(packet)
                    hint = review_continuation._input_hint.get()
                    fresh = fresh_review_packet(pwd, pr, actor_name, head, packet, timeout, command_runner,
                                                provisional=True,
                                                force_issues=hint.changed_issue_numbers() if hint else [])
                    moved = review_continuation.analysis_basis(json.loads(fresh), "") != review_continuation.analysis_basis(previous, "")
                    if hint is not None and hasattr(hint, "verified"):
                        hint.verified()
                    progress.review_input_monitor_recovered("GitHub input check unavailable")
                    if moved:
                        return fresh
                except (AgentPreflightError, review_budget.ReviewLimitError) as error:
                    progress.review_input_monitor_failure("GitHub input check unavailable", error.diagnostic)
                except (OSError, ValueError, KeyError, TypeError):
                    progress.review_input_monitor_warning("GitHub input check unavailable")
                return None
            context, _ = review_receipt.response_context(packet, spec.identity, review_scope, policy=policy)
            def acknowledge(fresh):
                hint = review_continuation._input_hint.get()
                if hint is not None:
                    hint.acknowledge_reflected(json.loads(packet), json.loads(fresh))
            watch.set_input_probe(probe, context_sha=context["context_sha"], on_change=acknowledge)
            if hasattr(watch, "set_input_hint"):
                watch.set_input_hint(review_continuation._input_hint.get())
        try:
            done = watch.run(
                command,
                input=text,
                cwd=str(repository.root) if repository else pwd,
                timeout=review_budget.timeout(timeout_s, reserve=review_budget.FINAL_CHECK_SECONDS),
                env={**claude_env(tools), **({"GITHUB_INTERFACE_REVIEW_ROOT": str(repository.root)} if repository else {})},
                provider="claude",
            )
        except review_continuation.InputsChanged as changed:
            if evidence is None or not changed.gate_revoked:
                raise
            evidence.finish(output=changed.stdout, stderr=changed.stderr, cause=type(changed).__name__)
            evidence.supersede(changed.packet, repository=identity[0], number=identity[1], actor=identity[2],
                               head=identity[3], behavior=identity[4])
            raise
        except BaseException as error:
            if evidence is not None:
                try:
                    evidence.finish(cause=type(error).__name__)
                except Exception as evidence_error:
                    evidence.flag_incomplete()
                    raise error from evidence_error
            raise
        if evidence is not None:
            try:
                evidence.finish(output=done.stdout, returncode=done.returncode)
            except Exception:
                if review_receipt.get() is None:
                    raise
                evidence.flag_incomplete()
        # Recheck before returning an unsubmitted ordinary review result.
        if done.returncode == 0 and packet and review_receipt.get() is None and review_continuation._ordinary.get():
            from .review_gate import cancel_for_restart, restart_may_be_safe
            try:
                if review_continuation.ordinary_restart_allowed(*identity) and restart_may_be_safe(watch.gate_path):
                    previous = json.loads(packet)
                    fresh = fresh_review_packet(pwd, pr, actor_name, head, packet)
                    moved = review_continuation.analysis_basis(json.loads(fresh), "") != \
                            review_continuation.analysis_basis(previous, "")
                    progress.review_input_monitor_recovered("ordinary review input check unavailable")
                    if moved and cancel_for_restart(watch.gate_path) \
                            and review_continuation.ordinary_restart_allowed(*identity):
                        if evidence is None:
                            raise RuntimeError("ordinary restart lacks its original evidence")
                        evidence.supersede(fresh, repository=identity[0], number=identity[1], actor=identity[2],
                                           head=identity[3], behavior=identity[4])
                        raise review_continuation.InputsChanged(fresh, gate_revoked=True)
            except (AgentPreflightError, review_budget.ReviewLimitError) as error:
                progress.review_input_monitor_failure("ordinary review input check unavailable", error.diagnostic)
            except (OSError, ValueError, KeyError, TypeError):
                progress.review_input_monitor_warning("ordinary review input check unavailable")
    result = claude_result(done.stdout)
    if done.returncode:
        error = (result or done.stderr or claude_error(done.stdout)).strip() or f"agent exited {done.returncode}"
        if "safeguards flagged this message" in error:
            raise AgentPreflightError(error, "review_provider_blocked")
        if "Prompt is too long" in error:
            raise AgentPreflightError(error, "review_packet_too_large")
        if "output token maximum" in error or "context window limit" in error:
            raise review_budget.ReviewLimitError(error)
        raise RuntimeError(error)
    details = review_receipt.refused()
    if review_receipt.get() is None and details is not None:
        # github-interface refused the submission as duplicate-only without
        # posting: type it like the structured runner, so a repeat-only
        # refusal recovers instead of failing the round unattributed.
        cause = bounded_cause(json.dumps(details["skipped"]) or "no review submitted")
        raise review_budget.ReviewLimitError(
            f"review submission was a no-op: {cause}", "review_contract_violation",
            diagnostic_envelope(operation="provider.review", phase="submitting", outcome="exit",
                                stderr=cause, provider=spec.provider, submission="noop",
                                refusal="repeat_only" if details["repeat_only"] else "duplicate"))
    if packet and review_receipt.coverage_disposition(json.loads(packet)) != "complete" \
            and review_receipt.get() is None and review_receipt.failure() is None:
        raise review_budget.ReviewLimitError(
            "Review incomplete: required source coverage is not complete; clearance refused",
            "review_incomplete")
    return result


def _priority(value: str) -> str:
    text = str(value).strip().lower()
    if not re.fullmatch(r"p[0-9]+", text):
        raise ValueError("p must look like p2")
    return text
