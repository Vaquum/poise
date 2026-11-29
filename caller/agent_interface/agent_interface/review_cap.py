"""Defer nonbreaking findings at the end of a bounded review."""
from __future__ import annotations

import json
import os
import subprocess
from hashlib import sha256
from urllib.parse import quote

from . import progress, review_budget, review_receipt
from .atoms import bounded_cause
from .process_diagnostic import diagnostic_envelope


def _ordinary_followup_key(repository: str, number: int, actor: str, title: str, body: str,
                           invocation: str | None = None) -> tuple[str, str]:
    clean = body.strip()
    content = clean + (f"\n\n<!-- poise-invocation {invocation} -->" if invocation else "")
    expected = content + f"\n\nRelated PR: https://github.com/{repository}/pull/{number}"
    identity = json.dumps([repository.lower(), number, actor.lower(), title, clean], ensure_ascii=False, separators=(",", ":"))
    return sha256(identity.encode()).hexdigest(), sha256(expected.encode()).hexdigest()


def _ordinary_followup_matches(issue: dict, *, actor: str, title: str, body_sha: str, number: int | None = None) -> bool:
    return (isinstance(issue, dict) and type(issue.get("number")) is int and issue["number"] > 0
            and (number is None or issue["number"] == number) and issue.get("title") == title
            and isinstance(issue.get("body"), str) and sha256(issue["body"].encode()).hexdigest() == body_sha
            and isinstance(issue.get("user"), dict) and str(issue["user"].get("login", "")).lower() == actor.lower())


def ordinary_followup(pwd: str, repository: str, number: int, actor: str, title: str, body: str,
                      packet: str, *, claim: bool = True, invocation: str | None = None,
                      known_issue: int | None = None, current_issue: dict | None = None) -> tuple[str, dict | None]:
    """Claim or reconcile one exact follow-up without relying on Search indexing."""
    from . import caller_store
    bound = review_receipt._call.get()
    if bound is None:
        return "unmanaged", None
    database, call = bound
    key, body_sha = _ordinary_followup_key(repository, number, actor, title, body, invocation)
    source = json.loads(packet)
    with caller_store.connect(database) as conn:
        conn.execute("begin immediate")
        row = conn.execute("select status,actor,repo,pr_id,artifact,behavior,expected_head,error_code from calls where id=?", (call,)).fetchone()
        artifact = json.loads(row[4] or "{}") if row else {}
        context = artifact.get("review_context") or {}
        if (not row or row[0] != "running" or str(row[1]).lower() != actor.lower()
                or str(row[2]).lower() != repository.lower() or str(row[3]) != str(number)
                or row[5] not in {"pr_review", "pr_approve"} or row[7] is not None
                or source.get("head_sha") != row[6] or context.get("head_sha") != row[6]
                or str(context.get("repository", "")).lower() != repository.lower()
                or str(context.get("pull_number")) != str(number)
                or artifact.get("phase") not in {"reviewing", "filing_followup"}):
            raise RuntimeError("follow-up receipt lacks its original running review")
        conn.execute("create table if not exists ordinary_review_followups "
                     "(effect text primary key, call_id text not null, body_sha text not null, "
                     "issue_number integer, verified_body_sha text)")
        prior = conn.execute("select issue_number,body_sha,call_id from ordinary_review_followups where effect=?", (key,)).fetchone()
        if prior is None:
            if not claim:
                return "unseen", None
            if artifact.get("phase") != "reviewing":
                raise RuntimeError("follow-up claim cannot start after a write")
            conn.execute("insert into ordinary_review_followups values (?,?,?,null,null)", (key, call, body_sha))
            return key, None
        body_sha = prior[1]
    if prior[0] is None and (type(known_issue) is not int or known_issue < 1):
        issues = json.loads(packet).get("linked_issues", [])
        matches = [issue for issue in issues if _ordinary_followup_matches(issue, actor=actor, title=title, body_sha=body_sha)]
        if len(matches) != 1:
            raise review_receipt.SubmissionError("original follow-up creation is uncertain; reconcile its receipt before another write")
        confirm_ordinary_followup(repository, number, actor, title, body, matches[0], invocation=invocation)
        return key, matches[0]
    issue_number = prior[0] if prior[0] is not None else known_issue
    args = [os.getenv("GITHUB_INTERFACE_CLI", "github-interface"), "--read-issue", f"#{issue_number}",
            "--repository", repository, "--token-user", actor]
    try:
        done = subprocess.run(args, cwd=pwd, text=True, capture_output=True, timeout=review_budget.timeout(60))
        reply = json.loads(done.stdout) if done.returncode == 0 else None
        issue = reply.get("issue") if (isinstance(reply, dict) and reply.get("action") == "read_issue"
                                      and str(reply.get("repository", "")).lower() == repository.lower()
                                      and reply.get("issue_number") == issue_number) else None
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        raise review_receipt.SubmissionError("cannot reconcile the original follow-up issue") from error
    if not _ordinary_followup_matches(issue, actor=actor, title=title, body_sha=body_sha, number=issue_number):
        reviewed = (isinstance(issue, dict) and isinstance(current_issue, dict)
                    and current_issue in source.get("linked_issues", [])
                    and issue.get("number") == current_issue.get("number") == issue_number
                    and isinstance(issue.get("user"), dict)
                    and str(issue["user"].get("login", "")).lower() == actor.lower()
                    and isinstance(issue.get("body"), str)
                    and all(current_issue.get(field) == value for field, value in issue.items()
                            if field not in {"score", "closed_by"}))
        if not reviewed:
            raise review_receipt.SubmissionError("the original follow-up issue cannot be verified; do not create another")
        with caller_store.connect(database) as conn:
            conn.execute("begin immediate")
            if prior[0] is None:
                # An edited receipt can be adopted only when the owned staged
                # checkpoint proves this exact issue was originally created.
                from . import review_continuation
                try:
                    latest = conn.execute("select status,artifact,error_code,expected_head from calls where id=?", (call,)).fetchone()
                    if not latest or latest[0] != "running" or latest[2] is not None or latest[3] != source.get("head_sha"):
                        raise RuntimeError("review is no longer current")
                    current = json.loads(latest[1] or "{}")
                    link = current.get("review_resume") or {}
                    review_continuation.authority(conn, call, current)
                    root = json.loads(conn.execute("select artifact from calls where id=?", (link["root_call"],)).fetchone()[0])
                    finalization = root["review_progress"]["finalization"]
                    saved = finalization["followup"]
                    valid = (finalization["call"] == invocation == prior[2]
                             and saved["issue"]["number"] == issue_number
                             and saved["receipt_sha"] == body_sha
                             and saved["title"] == title and saved["actor"].lower() == actor.lower())
                except (KeyError, TypeError, ValueError, RuntimeError):
                    valid = False
                if not valid:
                    raise review_receipt.SubmissionError("edited follow-up lacks its original checkpoint receipt")
                changed = conn.execute("update ordinary_review_followups set issue_number=?,verified_body_sha=? "
                                       "where effect=? and issue_number is null and body_sha=? and call_id=?",
                                       (issue_number, sha256(issue["body"].encode()).hexdigest(), key, body_sha, prior[2])).rowcount
                if changed != 1:
                    raise review_receipt.SubmissionError("follow-up receipt lost its original claim")
            else:
                conn.execute("update ordinary_review_followups set verified_body_sha=? where effect=? and issue_number=?",
                             (sha256(issue["body"].encode()).hexdigest(), key, issue_number))
        return key, issue
    if prior[0] is None:
        confirm_ordinary_followup(repository, number, actor, title, body, issue, invocation=invocation)
    return key, issue


def confirm_ordinary_followup(repository: str, number: int, actor: str, title: str, body: str, issue: dict,
                              *, invocation: str | None = None) -> None:
    from . import caller_store
    bound = review_receipt._call.get()
    if bound is None:
        return
    database, _call = bound
    key, _body_sha = _ordinary_followup_key(repository, number, actor, title, body, invocation)
    with caller_store.connect(database) as conn:
        conn.execute("begin immediate")
        original = conn.execute("select body_sha from ordinary_review_followups where effect=?", (key,)).fetchone()
        if original is None or not _ordinary_followup_matches(issue, actor=actor, title=title, body_sha=original[0]):
            raise review_receipt.SubmissionError("follow-up issue receipt does not match its original request")
        changed = conn.execute("update ordinary_review_followups set issue_number=?,verified_body_sha=body_sha "
                               "where effect=? and issue_number is null", (issue["number"], key)).rowcount
        if changed != 1:
            previous = conn.execute("select issue_number from ordinary_review_followups where effect=?", (key,)).fetchone()
            if previous is None or previous[0] != issue["number"]:
                raise RuntimeError("follow-up receipt lost its original claim")


FINAL_FINDINGS_POLICY = (
    "Only breaking changes introduced by this PR block it. Prefix each confirmed breaking finding with [p0]. "
    "Return all other confirmed findings with [p1], [p2] or [p3] even below the normal severity threshold; "
    "Classify reaffirmed threads too: use the current severity prefix and copy the original finding text after it. "
    "Caller preserves existing thread wording and files nonbreaking findings in a linked ticket. "
    "When there are only nonbreaking findings, return them for the ticket so Caller can move the PR to approval."
)


def round_policy(round_number: int | None, cap: int | None, final: bool) -> str:
    if round_number is None or cap is None:
        return ""
    text = f"PR review round {round_number} of {cap}. Poise allows {cap} review rounds for this PR."
    if final:
        text += " This is the final PR review round. " + FINAL_FINDINGS_POLICY
    return text


def marker(pr_number: str, head: str) -> str:
    return f"<!-- poise:review-cap #{pr_number}@{head.lower()} -->"


def find_capped_issue(packet: str, pr_number: str, head: str, comments: list[dict] | None = None) -> dict | None:
    """Reuse a follow-up only when it already records these findings."""
    needle = marker(pr_number, head)
    try:
        issues = json.loads(packet).get("linked_issues") or []
    except ValueError:
        return None
    if not isinstance(issues, list):
        return None
    for issue in issues:
        body = str(issue.get("body") or "") if isinstance(issue, dict) else ""
        if needle in body and all(f"`{comment['path']}:{comment['line']}`" in body
                                  and comment["body"].strip().casefold() in body.casefold()
                                  for comment in comments or []):
            return issue
    return None


def issue_reference(issue: dict) -> str:
    number = issue.get("number")
    url = issue.get("html_url") or issue.get("url")
    if isinstance(number, int) and url:
        return f"issue #{number} ({url})"
    return "the existing follow-up issue"


def render_title(repo: str, pr_number: str, review_round: int | None) -> str:
    stage = f"round {review_round}" if review_round is not None else "final inspection"
    return f"Review follow-up for {repo}#{pr_number} ({stage})"


def render_body(
    repo: str,
    pr_number: str,
    head: str,
    base: str,
    review_round: int | None,
    review_cap: int | None,
    comments: list[dict],
) -> str:
    stage = f"review round {review_round} of {review_cap}" if review_round is not None else "the final repository inspection"
    lines = [
        marker(pr_number, head),
        "",
        f"Nonbreaking findings from {stage} were deferred here.",
        "",
        f"## Findings (on `{head[:7]}`)",
        "",
    ]
    for index, comment in enumerate(comments, 1):
        path = str(comment.get("path") or "")
        line = comment.get("line")
        side = comment.get("side") if comment.get("side") in ("LEFT", "RIGHT") else "RIGHT"
        # A removed-side finding names old-file lines: pin it to the base blob,
        # where that file and those lines exist, not to the reviewed head.
        # The path is URL-encoded (slashes kept): a raw `#` or space would
        # break the link or swallow the line anchor.
        pin = base.lower() if side == "LEFT" else head.lower()
        permalink = f"https://github.com/{repo}/blob/{pin}/{quote(path)}#L{line}"
        lines.append(f"### {index}. `{path}:{line}` ({side}, [permalink]({permalink}))")
        lines.append("")
        lines.append(str(comment.get("body") or "").strip())
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def file_followup_issue(
    pwd: str,
    pr_ref: str,
    actor_name: str,
    title: str,
    body: str,
    *,
    reserve: float = 0,
    checkpoint=None,
    repository: str | None = None,
) -> dict:
    """File the capped round's follow-up issue; fail loudly, never half-publish.

    A rejected filing raises a contract violation: nothing is approved, so the
    findings stay visible as an unresolved round instead of merging silently.
    An uncertain filing (exit 0 without a receipt, a timeout, a transient
    GitHub error) raises a submission error: Poise reconciles before anything
    retries, and the retry reuses the issue via its marker.
    """
    limit = review_budget.timeout(600, reserve=reserve)
    if checkpoint is not None:
        body = checkpoint.begin_followup(title, body, actor_name)
    progress.stage("filing_followup", "Filing the capped round's follow-up issue", timeout=limit)
    args = [
        os.getenv("GITHUB_INTERFACE_CLI", "github-interface"),
        "--create-pr-linked-issue",
        pr_ref,
        "--title",
        title,
        "--body",
        body,
        "--token-user",
        actor_name,
    ]
    if repository is not None:
        args.extend(["--repository", repository])
    try:
        def execute(grant):
            return subprocess.run(args, cwd=pwd, text=True, capture_output=True, timeout=grant)
        done = checkpoint.funded(execute, limit, reserve=reserve) if checkpoint is not None else execute(limit)
    except subprocess.TimeoutExpired as error:
        raise review_receipt.SubmissionError(
            "follow-up issue filing timed out; publication uncertain, reconcile before retry") from error
    if done.returncode:
        transient = review_receipt.record_failure(done.stderr or done.stdout)
        if transient is not None:
            raise review_receipt.SubmissionError(transient)
        cause = bounded_cause((done.stderr or done.stdout).strip() or f"github-interface exited {done.returncode}")
        raise review_budget.ReviewLimitError(
            f"follow-up issue filing rejected: {cause}; nothing was approved",
            "review_contract_violation",
            diagnostic_envelope(operation="provider.review", phase="filing_followup", outcome="exit",
                                stderr=cause, submission="rejected"))
    try:
        reply = json.loads(done.stdout)
    except ValueError:
        reply = None
    if not isinstance(reply, dict) or reply.get("action") != "created_pr_linked_issue" \
            or not isinstance(reply.get("issue"), dict) or not isinstance(reply["issue"].get("number"), int):
        raise review_receipt.SubmissionError(
            "follow-up issue filing returned no receipt; publication uncertain, reconcile before retry")
    return checkpoint.confirm_followup(reply["issue"]) if checkpoint is not None else reply["issue"]
