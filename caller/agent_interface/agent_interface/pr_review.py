from __future__ import annotations

import shlex

from . import atoms, review_cap as followup
from . import review_continuation, review_repository

SYSTEM = (
    "You get one pass at this review. Be thorough, report only defects you can "
    "substantiate from the diff, and treat finding nothing as a valid result."
)
POLICY = (
    "Review the supplied immutable PR packet. Gather every blocking inline finding, "
    "then finish with exactly one terminal call: request-changes once with one JSON "
    "array, or reviewed-clean once when there is no blocking finding. "
    "Every terminal command includes --assessment-json with an object containing verdict "
    "(your substantive assessment, 20-4000 characters), reviewed_context (what you inspected, "
    "20-4000 characters), and limitations (including unverified tests, 4-4000 characters). "
    "When the packet lists verification_candidates, the assessment also accepts a verified_fixes array of root comment IDs. "
    "A fixed clean sentence or acknowledgement is insufficient."
)
SEVERITY = (
    "p0: breaks a common path — data loss, crash, security hole, auth bypass, etc.",
    "p1: wrong on an edge or inverse case, a swallowed error, a race, missing backoff, etc.",
    "p2: a real defect worth blocking on, with smaller blast radius, etc.",
    "p3: a real but normally non-blocking defect.",
)
VERIFY_FIXES = (
    "Include a verification_candidates root ID in assessment.verified_fixes only after independently verifying its fix against the supplied head. "
    "In a staged review verify only findings covered by the current group or actual pinned inspection. "
    "An author reply, an outdated location, or absence from your findings is not proof of a fix. "
    "Use an empty array if none were verified. Do not post a reply to record the verification."
)
RULES = (
    "Review for correctness, not style: logic, edge and inverse cases, swallowed errors, masking defaults, races, missing backoff, security holes, and tests that do not exercise what they claim.",
    "Ignore formatting, style, naming conventions, and import order.",
    "For every changed contract, find consumers of the old shape and flag diff-scoped omissions.",
    "After finding one issue, sweep the whole diff for the same bug class.",
    "Confirm every defect against the cited diff line before commenting.",
    "Do not block on unverified assumptions about dependency internals; require evidence in the supplied packet or pinned repository inspection.",
    "State the defect and impact in one sentence; do not propose or write the fix.",
    "Put one inline comment per {levels} finding into the single atomic review; for non-{levels}, do nothing.",
    "If only positive things remain, call reviewed-clean exactly once.",
    "Avoid duplicate findings. If the supplied head reintroduces a resolved defect, report the new regression and its current evidence.",
    VERIFY_FIXES,
    "If an existing current, unresolved thread still describes a confirmed blocking defect on this head, include its original body and exact path, current line, and side in the request-changes comments array, including in a structured JSON verdict.",
    "github-interface deduplicates existing findings; when no new inline comments remain, it submits one summary-only change-request review reaffirming the current unresolved blocker.",
    "A request-changes comments array must contain at least one finding; pass the existing blocking finding instead of an empty array.",
)


pr_number = atoms.pr_number
repo_name = atoms.repo_name


def allowed(pr: str, actor: str, expected_head: str) -> list[str]:
    ref = shlex.quote(atoms.pr_ref(pr))
    fixed = atoms.fixed_mutation_args(actor, expected_head)
    repository = atoms.mutation_repository_args(pr)
    fixed = f"{fixed} {repository}" if repository else fixed
    return [
        f"Bash(github-interface --request-changes {ref} --comments-json * --assessment-json * {fixed})",
        f"Bash(github-interface --reviewed-clean {ref} --assessment-json * {fixed})",
    ]


def run(
    pwd: str,
    pr: str,
    actor: str,
    expected_head: str,
    note: str = "",
    timeout_s: int = 3600,
    p: str | None = None,
    model: str | None = None,
    review_scope: str = "",
    capped: bool = False,
    review_round: int | None = None,
    review_cap: int | None = None,
) -> str:
    while True:
        try:
            return _run_once(pwd, pr, actor, expected_head, note, timeout_s, p, model, review_scope,
                             capped, review_round, review_cap)
        except review_continuation.InputsChanged as changed:
            if not changed.gate_revoked or not review_continuation.reselect_ordinary():
                raise
            atoms.review_budget.renew_material_basis()
            cache = atoms.review_budget.packet_cache()
            if cache is not None:
                cache.clear()


def _run_once(
    pwd: str,
    pr: str,
    actor: str,
    expected_head: str,
    note: str = "",
    timeout_s: int = 3600,
    p: str | None = None,
    model: str | None = None,
    review_scope: str = "",
    capped: bool = False,
    review_round: int | None = None,
    review_cap: int | None = None,
) -> str:
    spec = atoms.CATALOG.review_model("pr_review", model)
    review_continuation.prime_input_hint(pwd, pr)
    packet = atoms.packet(pwd, pr, actor, expected_head, p)
    governed = spec.provider == "claude" and review_round is None and not review_continuation.enabled()
    tools = allowed(pr, actor, expected_head) if governed else []
    with review_repository.prepare_current(pwd, pr, actor, expected_head, packet, allow_unavailable=not governed) as (repository, packet):
        if spec.provider == "claude":
            tools.append(review_repository.INSPECTION_RULE)
        policy = POLICY if governed else atoms.STRUCTURED_POLICY + " " + review_repository.REQUEST_POLICY
        round_note = followup.round_policy(review_round, review_cap, capped)
        policy = " ".join(part for part in (policy, round_note) if part)
        text = atoms.prompt(policy, SEVERITY, RULES, packet, tools, note, p) + repository.prompt()
        return atoms.run_agent(
            pwd, SYSTEM + " " + review_repository.POLICY, text, tools, "pr_review", timeout_s,
            model=spec.identity, pr=pr, actor_name=actor, head=expected_head, repository=repository,
            packet=packet, note=note, review_scope=review_scope, capped=capped,
            review_round=review_round, review_cap=review_cap,
        )
