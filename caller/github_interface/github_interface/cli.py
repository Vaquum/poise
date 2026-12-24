import argparse
import asyncio
import json
import os
import sys
from importlib import import_module
from pathlib import Path
from typing import Any

import httpx

from .client import GitHubRequestError
from .interface import close_old_pr_if_ready, issue_work, repository_webhook, review_clearance
from .behaviors.merge_if_ready import MergeAdmissionError
from .behaviors.issue_work import failure_diagnostic as issue_work_failure_diagnostic

from .interface import chain_seed, checkout_review, review_context, approve_pr, assign_issue, checkout_pr_head, checkout_repo, comment_issue, commit_work, create_issue, create_pr_linked_issue, current_pr, edit_issue_comment, head_sha, issue_comments, list_failing_ci, list_test_files, local_checkout_path, grey_ci_candidates, rerun_grey_ci_if_ready, merge_candidates, merge_if_ready, merge_pr, pull_action_state, update_branch_if_behind, mergeable, post_pr_comment, prune_mirrors, pr_readiness, pr_review, read_failing_ci_log, read_file, read_issue, request_change, request_changes, requested_changes_addressed, requested_review_ready, reviewed_clean, review_activity_since, resolve_conversation, resolve_nonblocking_conversations_if_ready, resolve_pr_conversations, sub_issues, view_repos, write_file

TOP_HELP = """usage: github-interface BEHAVIOR ...

behaviors:
  --repository-webhook OWNER/REPO --mode inspect|create|recover|redeliver|delete --url URL --token-user USER [--config-file FILE] [--hook-id ID] [--delivery-id ID]
  --pr-review PR [--p p2] [--since-head SHA] [--manifest-only] --expected-head SHA --token-user USER [--repository OWNER/REPO]
  --approve-pr PR --expected-head SHA --token-user USER
  --head-sha PR --token-user USER [--repository OWNER/REPO]
  --review-clearance --mode snapshot|begin|complete [--results-json JSON]
  --list-failing-ci PR [--repository OWNER/REPO]
  --read-failing-ci-log LOG_ID
  --checkout-pr-head PR
  --commit-work PR --message MESSAGE
  --issue-work ISSUE --mode prepare|validate|publish|complete|inspect|retire --branch BRANCH --token-user USER [--repository OWNER/REPO]
  --list-test-files
  --read-file PATH
  --write-file PATH --content CONTENT
  --request-change PR --file FILE --line LINE --body BODY --expected-head SHA --token-user USER
  --request-changes PR (--comments FILE | --comments-json JSON) --expected-head SHA --token-user USER [--repository OWNER/REPO]
  --reviewed-clean PR --expected-head SHA --token-user USER
  --requested-changes-addressed PR --username USER --token-user USER
  --requested-changes-addressed --requests-json JSON --username USER --token-user USER
  --requested-review-ready PR --username USER --token-user USER
  --review-activity-since PR --username USER --since TIMESTAMP --token-user USER [--author-replies] [--repository OWNER/REPO]
  --review-activity-since --requests-json JSON --username USER --token-user USER [--author-replies]
  --resolve-conversation CONVERSATION_ID
  --resolve-pr-conversations PR
  --resolve-nonblocking-conversations-if-ready PR --username USER --expected-head SHA --token-user USER
  --create-issue --title TITLE --body BODY
  --create-pr-linked-issue PR --title TITLE --body BODY --token-user USER [--repository OWNER/REPO]
  --post-pr-comment PR --body BODY
  --mergeable PR
  --mergeable --requests-json JSON --token-user USER
  --grey-ci-candidates --requests-json JSON --token-user USER
  --close-old-pr-if-ready PR --cutoff-ms TIMESTAMP --author USER --token-user USER [--repository OWNER/REPO]
  --rerun-grey-ci-if-ready PR --run-id ID --run-attempt N --expected-head SHA --author USER --token-user USER
  --merge-candidates --requests-json JSON --token-user USER
  --merge-if-ready PR --expected-head SHA --author USER --token-user USER
  --merge-pr PR --expected-head SHA --token-user USER [--repository OWNER/REPO]
  --pull-action-state PR --token-user USER [--repository OWNER/REPO]
  --update-branch-if-behind PR --expected-head SHA --author USER --token-user USER
  --current-pr [--token-user USER]
  --pr-readiness PR --username USER --expected-head SHA [--token-user USER] [--repository OWNER/REPO]
  --local-checkout-path ORG REPO
  --prune-mirrors ROOT --cap-bytes N --now-ms N [--fresh-ms N] [--dry-run]
  --view-repos ORG
  --read-issue ISSUE [--repository OWNER/REPO]
  --issue-comments ISSUE [--repository OWNER/REPO]
  --chain-seed ISSUE --branch BRANCH --token-user USER [--repository OWNER/REPO]
  --sub-issues ISSUE [--repository OWNER/REPO]
  --assign-issue ISSUE --user USER [--user USER ...]
  --comment-issue ISSUE --body BODY [--repository OWNER/REPO]
  --edit-issue-comment ISSUE --body BODY [--comment-id ID]
  --checkout-repo OWNER/REPO --path DIR
  --checkout-review PR --path DIR --base-sha SHA --merge-base-sha SHA --expected-head SHA --token-user USER [--repository OWNER/REPO] [--since-head SHA] [--diff-files-json JSON]
  --review-context --requests-json JSON

accounts:
  Every behavior takes --token-user USER, the GitHub account it acts as.
  Without it, agent behaviors act as GITHUB_INTERFACE_AGENT_USER and reads
  done as you (--view-repos, --current-pr, --pr-readiness) as
  GITHUB_INTERFACE_USER. gh's active account is never used.

help:
  github-interface BEHAVIOR --help"""


def main() -> None:
    argv = sys.argv[1:]
    if argv in (["-h"], ["--help"]):
        print(TOP_HELP)
        return
    if not argv or argv[0] not in {"--pr-review", "--approve-pr", "--head-sha", "--list-failing-ci", "--read-failing-ci-log", "--checkout-pr-head", "--commit-work", "--issue-work", "--list-test-files", "--read-file", "--write-file", "--request-change", "--request-changes", "--reviewed-clean", "--requested-changes-addressed", "--requested-review-ready", "--review-activity-since", "--resolve-conversation", "--resolve-pr-conversations", "--resolve-nonblocking-conversations-if-ready", "--create-issue", "--create-pr-linked-issue", "--post-pr-comment", "--mergeable", "--merge-if-ready", "--merge-pr", "--pull-action-state", "--update-branch-if-behind", "--merge-candidates", "--grey-ci-candidates", "--rerun-grey-ci-if-ready", "--close-old-pr-if-ready", "--current-pr", "--pr-readiness", "--local-checkout-path", "--view-repos", "--read-issue", "--assign-issue", "--comment-issue", "--edit-issue-comment", "--issue-comments", "--sub-issues", "--checkout-repo", "--checkout-review", "--review-context", "--prune-mirrors", "--chain-seed", "--review-clearance", "--repository-webhook"}:
        print("error: first argument must be a behavior switch\n", file=sys.stderr)
        print(TOP_HELP, file=sys.stderr)
        raise SystemExit(2)
    if len(argv) > 1 and argv[1] in ("-h", "--help"):
        _parser(argv[0]).print_help()
        return
    batch = argv[0] in {"--requested-changes-addressed", "--review-activity-since", "--mergeable"} and "--requests-json" in argv
    if batch and len(argv) > 1 and not argv[1].startswith("-"):
        raise SystemExit("error: --requests-json cannot be combined with a pull request argument")
    if not batch and argv[0] not in {"--create-issue", "--current-pr", "--local-checkout-path", "--view-repos", "--list-test-files", "--review-context", "--merge-candidates", "--grey-ci-candidates", "--review-clearance"} and len(argv) < 2:
        _parser(argv[0]).print_help()
        return

    if batch or argv[0] in {"--create-issue", "--current-pr", "--local-checkout-path", "--view-repos", "--list-test-files", "--review-context", "--merge-candidates", "--grey-ci-candidates", "--review-clearance"}:
        args = _parser(argv[0]).parse_args(argv[1:])
        payload: dict[str, Any] = vars(args)
    else:
        args = _parser(argv[0]).parse_args(argv[2:])
        key = "root" if argv[0] == "--prune-mirrors" else "path" if argv[0] in {"--read-file", "--write-file"} else "issue" if argv[0] in {"--issue-work", "--read-issue", "--assign-issue", "--comment-issue", "--edit-issue-comment", "--issue-comments", "--sub-issues", "--chain-seed"} else "repository" if argv[0] in {"--checkout-repo", "--repository-webhook"} else "log_id" if argv[0] == "--read-failing-ci-log" else "conversation" if argv[0] == "--resolve-conversation" else "pr"
        payload = {key: argv[1], **vars(args)}

    if batch or argv[0] in {"--merge-candidates", "--grey-ci-candidates"}:
        try:
            payload["requests"] = json.loads(payload.pop("requests_json"))
        except json.JSONDecodeError as error:
            raise SystemExit(f"error: requests-json is invalid JSON: {error}") from error

    for option in ("assessment_json", "review_response_json"):
        if payload.get(option):
            try:
                payload[option.removesuffix("_json")] = json.loads(payload.pop(option))
            except json.JSONDecodeError as error:
                raise SystemExit(f"error: {option} is invalid JSON: {error}") from error
    if payload.get("comments_json"):
        try:
            payload["comments"] = json.loads(payload.pop("comments_json"))
        except json.JSONDecodeError as error:
            raise SystemExit(f"error: comments-json is invalid JSON: {error}") from error
    elif payload.get("comments"):
        payload["comments"] = _read_json(payload["comments"])

    behavior = {
        "--pr-review": pr_review,
        "--approve-pr": approve_pr,
        "--head-sha": head_sha,
        "--list-failing-ci": list_failing_ci,
        "--read-failing-ci-log": read_failing_ci_log,
        "--checkout-pr-head": checkout_pr_head,
        "--commit-work": commit_work,
        "--issue-work": issue_work,
        "--list-test-files": list_test_files,
        "--read-file": read_file,
        "--write-file": write_file,
        "--request-change": request_change,
        "--request-changes": request_changes,
        "--reviewed-clean": reviewed_clean,
        "--requested-changes-addressed": requested_changes_addressed,
        "--requested-review-ready": requested_review_ready,
        "--review-activity-since": review_activity_since,
        "--resolve-conversation": resolve_conversation,
        "--resolve-pr-conversations": resolve_pr_conversations,
        "--resolve-nonblocking-conversations-if-ready": resolve_nonblocking_conversations_if_ready,
        "--create-issue": create_issue,
        "--create-pr-linked-issue": create_pr_linked_issue,
        "--post-pr-comment": post_pr_comment,
        "--mergeable": mergeable,
        "--merge-if-ready": merge_if_ready,
        "--merge-pr": merge_pr,
        "--pull-action-state": pull_action_state,
        "--update-branch-if-behind": update_branch_if_behind,
        "--merge-candidates": merge_candidates,
        "--grey-ci-candidates": grey_ci_candidates,
        "--rerun-grey-ci-if-ready": rerun_grey_ci_if_ready,
        "--close-old-pr-if-ready": close_old_pr_if_ready,
        "--current-pr": current_pr,
        "--pr-readiness": pr_readiness,
        "--local-checkout-path": local_checkout_path,
        "--prune-mirrors": prune_mirrors,
        "--view-repos": view_repos,
        "--read-issue": read_issue,
        "--assign-issue": assign_issue,
        "--comment-issue": comment_issue,
        "--edit-issue-comment": edit_issue_comment,
        "--issue-comments": issue_comments,
        "--sub-issues": sub_issues,
        "--checkout-repo": checkout_repo,
        "--checkout-review": checkout_review,
        "--review-context": review_context,
        "--chain-seed": chain_seed,
        "--review-clearance": review_clearance,
        "--repository-webhook": repository_webhook,
    }[argv[0]]
    try:
        result = asyncio.run(behavior(payload))
    except (RuntimeError, ValueError, httpx.TransportError) as error:
        request = ((error.method, error.path, error.status, error.read_only) if isinstance(error, GitHubRequestError)
                   else (*error.poise_request[:2], None, error.poise_request[2])
                   if isinstance(error, httpx.TransportError) and hasattr(error, "poise_request") else None)
        managed_review = (argv[0] in {"--approve-pr", "--request-changes", "--reviewed-clean"}
                          and (os.environ.get("AGENT_INTERFACE_RECEIPT_DB") or os.environ.get("AGENT_INTERFACE_RECEIPT_CALL")))
        if isinstance(error, httpx.TransportError) and not (request and managed_review):
            raise
        evidence = None
        if request and managed_review:
            from agent_interface.review_receipt import record_github_failure
            evidence = record_github_failure(*request)
        diagnostic = getattr(error, "diagnostic", None)
        if argv[0] == "--merge-if-ready" and not diagnostic:
            diagnostic = MergeAdmissionError(error).diagnostic
        if argv[0] == "--issue-work" and not diagnostic:
            diagnostic = issue_work_failure_diagnostic(error, payload["mode"])
        message = f"httpx.{type(error).__name__}" if isinstance(error, httpx.TransportError) else str(error)
        if evidence and (evidence["status"] is None or evidence["status"] >= 500):
            prefix = message if evidence["status"] is None else f"GitHub {evidence['status']}"
            message = (f"{prefix}: {evidence['method']} {evidence['operation']} failed; "
                       f"review submission {evidence['submission']}")
        print("caller_diagnostic: " + json.dumps(diagnostic) if diagnostic else f"error: {message}", file=sys.stderr)
        raise SystemExit(1) from error
    print(json.dumps(result, separators=(",", ":")) if argv[0] == "--pr-review" else json.dumps(result, indent=2))


def _parser(behavior: str) -> argparse.ArgumentParser:
    parser = _arguments(behavior)
    module = import_module(f"github_interface.behaviors.{behavior.removeprefix('--').replace('-', '_')}")
    required = getattr(module, "REQUIRE_TOKEN_USER", False)
    if required:
        account = "GitHub account to act as"
    elif getattr(module, "NO_AUTH", False):
        account = "not used: this behavior does not call GitHub"
    else:
        account = f"GitHub account to act as (default: ${module.IDENTITY})"
    parser.add_argument("--token-user", required=required, metavar="USER", help=account)
    return parser


def _arguments(behavior: str) -> argparse.ArgumentParser:
    if behavior == "--repository-webhook":
        parser = argparse.ArgumentParser(prog="github-interface --repository-webhook OWNER/REPO")
        parser.add_argument("--mode", required=True, choices=("inspect", "create", "recover", "redeliver", "delete"))
        parser.add_argument("--url", required=True)
        parser.add_argument("--hook-id", type=int)
        parser.add_argument("--repository-id", type=int)
        parser.add_argument("--delivery-id", type=int)
        parser.add_argument("--config-file")
        return parser
    if behavior == "--review-clearance":
        parser = argparse.ArgumentParser(prog="github-interface --review-clearance")
        parser.add_argument("--mode", required=True, choices=("snapshot", "begin", "complete"))
        parser.add_argument("--results-json")
        return parser
    if behavior == "--issue-work":
        parser = argparse.ArgumentParser(prog="github-interface --issue-work ISSUE")
        parser.add_argument("--mode", required=True, choices=("prepare", "validate", "publish", "inspect", "complete", "retire"))
        parser.add_argument("--coverage-json")
        parser.add_argument("--branch", required=True)
        parser.add_argument("--path")
        parser.add_argument("--pull-number", type=int)
        parser.add_argument("--expected-head")
        parser.add_argument("--starting-head")
        parser.add_argument("--invocation-id")
        parser.add_argument("--merge-base", action="store_true")
        parser.add_argument("--message")
        parser.add_argument("--title")
        parser.add_argument("--body")
        parser.add_argument("--replies-json")
        _add_repository(parser)
        return parser
    if behavior == "--pr-review":
        parser = argparse.ArgumentParser(prog="github-interface --pr-review PR")
        parser.add_argument("--p", default="p2", metavar="p2")
        parser.add_argument("--manifest-only", action="store_true")
        parser.add_argument("--provisional-packet", default=None, help=argparse.SUPPRESS)
        parser.add_argument("--verified-issues", default=None, help=argparse.SUPPRESS)
        parser.add_argument("--publication-basis", default=None, help=argparse.SUPPRESS)
        parser.add_argument("--since-head", default=None, metavar="SHA",
                            help="diff since this previously reviewed head instead of the merge base")
        _add_expected_head(parser)
        _add_repository(parser, suppress_default=True)
        return parser

    if behavior in {"--create-issue", "--create-pr-linked-issue"}:
        prog = "github-interface --create-issue" if behavior == "--create-issue" else "github-interface --create-pr-linked-issue PR"
        parser = argparse.ArgumentParser(prog=prog)
        parser.add_argument("--title", required=True)
        parser.add_argument("--body", required=True)
        if behavior == "--create-pr-linked-issue":
            _add_repository(parser, suppress_default=True)
        return parser

    if behavior == "--request-changes":
        parser = argparse.ArgumentParser(prog="github-interface --request-changes PR")
        parser.add_argument("--assessment-json", default=argparse.SUPPRESS)
        source = parser.add_mutually_exclusive_group(required=True)
        source.add_argument("--comments", help="file containing a JSON array of inline review comments")
        source.add_argument("--comments-json", help="inline JSON array of review comments")
        _add_expected_head(parser)
        _add_repository(parser, suppress_default=True)
        return parser

    if behavior == "--request-change":
        parser = argparse.ArgumentParser(prog="github-interface --request-change PR")
        parser.add_argument("--file", required=True)
        parser.add_argument("--line", required=True, type=int)
        parser.add_argument("--side", choices=("LEFT", "RIGHT"), default="RIGHT")
        parser.add_argument("--body", required=True)
        _add_expected_head(parser)
        return parser

    if behavior == "--commit-work":
        parser = argparse.ArgumentParser(prog="github-interface --commit-work PR")
        parser.add_argument("--message", required=True)
        return parser

    if behavior == "--prune-mirrors":
        parser = argparse.ArgumentParser(prog="github-interface --prune-mirrors ROOT")
        parser.add_argument("--cap-bytes", required=True, type=int)
        parser.add_argument("--now-ms", required=True, type=int)
        parser.add_argument("--fresh-ms", default=300_000, type=int)
        parser.add_argument("--dry-run", action="store_true")
        return parser

    if behavior == "--list-test-files":
        return argparse.ArgumentParser(prog="github-interface --list-test-files")

    if behavior == "--read-file":
        return argparse.ArgumentParser(prog="github-interface --read-file PATH")

    if behavior == "--write-file":
        parser = argparse.ArgumentParser(prog="github-interface --write-file PATH")
        parser.add_argument("--content", required=True)
        return parser

    if behavior in {"--requested-changes-addressed", "--requested-review-ready", "--review-activity-since"}:
        parser = argparse.ArgumentParser(prog=f"github-interface {behavior} PR")
        parser.add_argument("--username", required=True)
        if behavior in {"--requested-changes-addressed", "--review-activity-since"}:
            parser.add_argument("--requests-json", help="batch requests; replaces the PR argument")
        if behavior == "--review-activity-since":
            # One PR names its watermark here; each batch request carries its own.
            parser.add_argument("--since", required=False)
            parser.add_argument("--author-replies", action="store_true", default=argparse.SUPPRESS,
                                help="also report when the author last wrote on the pull request")
            _add_repository(parser, suppress_default=True)
        return parser

    if behavior in {"--approve-pr", "--reviewed-clean"}:
        parser = argparse.ArgumentParser(prog=f"github-interface {behavior} PR")
        parser.add_argument("--assessment-json", required=behavior == "--reviewed-clean", default=argparse.SUPPRESS)
        if behavior == "--reviewed-clean":
            parser.add_argument("--partial-note", action="store_true", default=argparse.SUPPRESS)
        _add_expected_head(parser)
        _add_repository(parser)
        return parser

    if behavior in {"--merge-candidates", "--grey-ci-candidates"}:
        parser = argparse.ArgumentParser(prog=f"github-interface {behavior}")
        parser.add_argument("--requests-json", required=True)
        return parser

    if behavior == "--close-old-pr-if-ready":
        parser = argparse.ArgumentParser(prog="github-interface --close-old-pr-if-ready PR")
        parser.add_argument("--cutoff-ms", type=float, required=True)
        parser.add_argument("--author", required=True)
        _add_repository(parser)
        return parser

    if behavior == "--rerun-grey-ci-if-ready":
        parser = argparse.ArgumentParser(prog="github-interface --rerun-grey-ci-if-ready PR")
        parser.add_argument("--inspect", action="store_true", default=argparse.SUPPRESS,
                            help="read a later attempt as the receipt for an uncertain rerun; never write")
        parser.add_argument("--run-id", type=int, required=True)
        parser.add_argument("--run-attempt", type=int, required=True)
        parser.add_argument("--author", required=True)
        _add_expected_head(parser)
        return parser

    if behavior in {"--merge-if-ready", "--update-branch-if-behind"}:
        parser = argparse.ArgumentParser(prog=f"github-interface {behavior} PR")
        if behavior == "--merge-if-ready":
            parser.add_argument("--review-response-json", default=argparse.SUPPRESS)
        else:
            parser.add_argument("--shared-ci-recovery-json", default=argparse.SUPPRESS)
        parser.add_argument("--author", required=True)
        _add_expected_head(parser)
        return parser

    if behavior == "--merge-pr":
        parser = argparse.ArgumentParser(prog="github-interface --merge-pr PR")
        _add_expected_head(parser)
        _add_repository(parser)
        return parser

    if behavior == "--pull-action-state":
        parser = argparse.ArgumentParser(prog="github-interface --pull-action-state PR")
        parser.add_argument("--queue-evidence", action="store_true", default=argparse.SUPPRESS)
        _add_repository(parser)
        return parser

    if behavior == "--head-sha":
        parser = argparse.ArgumentParser(prog="github-interface --head-sha PR")
        parser.add_argument("--review-context-hint", action="store_true", default=argparse.SUPPRESS)
        parser.add_argument("--review-watch", action="store_true", default=argparse.SUPPRESS)
        parser.add_argument("--etag", default=argparse.SUPPRESS)
        _add_repository(parser)
        return parser

    if behavior == "--mergeable":
        parser = argparse.ArgumentParser(prog="github-interface --mergeable PR")
        parser.add_argument("--requests-json", default=argparse.SUPPRESS, help="batch requests; replaces the PR argument")
        parser.add_argument("--no-check-contexts", action="store_true",
                            help="skip check names; the rollup aggregate still decides")
        return parser

    if behavior == "--list-failing-ci":
        parser = argparse.ArgumentParser(prog="github-interface --list-failing-ci PR")
        parser.add_argument("--ref", default=argparse.SUPPRESS,
                            help="include checks, workflow identities and parents for an exact commit SHA or the current base")
        parser.add_argument("--base-update-from", default=argparse.SUPPRESS,
                            help="verify that the current head is a clean merge of this failed head and the PR base")
        parser.add_argument("--held-ci-json", default=argparse.SUPPRESS,
                            help="verify shared CI recovery against the original held check inventory")
        parser.add_argument("--include-runs", action="store_true", default=argparse.SUPPRESS)
        _add_repository(parser)
        return parser

    if behavior == "--current-pr":
        return argparse.ArgumentParser(prog="github-interface --current-pr")

    if behavior == "--pr-readiness":
        parser = argparse.ArgumentParser(prog="github-interface --pr-readiness PR")
        parser.add_argument("--username", required=True)
        _add_expected_head(parser)
        _add_repository(parser)
        return parser

    if behavior == "--resolve-nonblocking-conversations-if-ready":
        parser = argparse.ArgumentParser(
            prog="github-interface --resolve-nonblocking-conversations-if-ready PR"
        )
        parser.add_argument("--username", required=True)
        _add_expected_head(parser)
        return parser

    if behavior == "--resolve-conversation":
        return argparse.ArgumentParser(prog="github-interface --resolve-conversation CONVERSATION_ID")

    if behavior == "--read-failing-ci-log":
        parser = argparse.ArgumentParser(prog="github-interface --read-failing-ci-log LOG_ID")
        _add_repository(parser)
        return parser

    if behavior == "--post-pr-comment":
        parser = argparse.ArgumentParser(prog="github-interface --post-pr-comment PR")
        parser.add_argument("--body", required=True)
        return parser

    if behavior == "--local-checkout-path":
        parser = argparse.ArgumentParser(prog="github-interface --local-checkout-path ORG REPO")
        parser.add_argument("org")
        parser.add_argument("repo")
        return parser

    if behavior == "--view-repos":
        parser = argparse.ArgumentParser(prog="github-interface --view-repos ORG")
        parser.add_argument("org")
        return parser

    if behavior == "--chain-seed":
        parser = argparse.ArgumentParser(prog="github-interface --chain-seed ISSUE")
        parser.add_argument("--branch", required=True)
        parser.add_argument("--verify-conflict", action="store_true", help="Verify a conflict on the owned PR against the current base")
        parser.add_argument("--test-dependency-json", help="Verify retained pre-publication exact-base test evidence")
        _add_repository(parser)
        return parser

    if behavior in {"--read-issue", "--assign-issue", "--issue-comments", "--sub-issues"}:
        parser = argparse.ArgumentParser(prog=f"github-interface {behavior} ISSUE")
        if behavior == "--read-issue":
            parser.add_argument("--delivery-base", help="Verify a linked closing PR's merge commit on this base SHA")
        if behavior == "--assign-issue":
            parser.add_argument("--user", dest="users", action="append", required=True)
        else:
            _add_repository(parser)
        return parser

    if behavior in {"--comment-issue", "--edit-issue-comment"}:
        parser = argparse.ArgumentParser(prog=f"github-interface {behavior} ISSUE")
        parser.add_argument("--body", required=True)
        if behavior == "--edit-issue-comment":
            parser.add_argument("--comment-id")
        else:
            _add_repository(parser)
        return parser

    if behavior == "--review-context":
        parser = argparse.ArgumentParser(prog="github-interface --review-context")
        parser.add_argument("--requests-json", required=True)
        return parser

    if behavior == "--checkout-review":
        parser = argparse.ArgumentParser(prog="github-interface --checkout-review PR")
        parser.add_argument("--diff-files-json")
        parser.add_argument("--since-head")
        parser.add_argument("--path", required=True)
        parser.add_argument("--base-sha", required=True)
        parser.add_argument("--merge-base-sha", required=True)
        _add_expected_head(parser)
        _add_repository(parser)
        return parser

    if behavior == "--checkout-repo":
        parser = argparse.ArgumentParser(prog="github-interface --checkout-repo OWNER/REPO")
        parser.add_argument("--path", required=True)
        return parser

    name = behavior.removeprefix("--").replace("_", "-")
    parser = argparse.ArgumentParser(prog=f"github-interface --{name} PR")
    return parser


def _read_json(path: str) -> Any:
    with Path(path).expanduser().open() as file:
        return json.load(file)


def _add_expected_head(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--expected-head", required=True, metavar="SHA")


def _add_repository(parser: argparse.ArgumentParser, *, suppress_default: bool = False) -> None:
    # Without it the repository comes from the working directory.
    parser.add_argument("--repository", metavar="OWNER/REPO", default=argparse.SUPPRESS if suppress_default else None)
