import { canCloseMergedReviewHold, chainBasis, ciRefreshBasis, reviewCanPassRepairHold, type BehaviorChain, type ChainBehavior, type ChainInvocation, type CiRefreshProof, type MergeReviewDecision } from './behavior-chain-store'
import { resumeLink, validReviewResponse, type ReviewResponse } from './review-response'
import { DEFAULT_PR_REVIEW_CAP, parseReviewCheckpoint, reviewContinuationNoWrite, reviewFinalizationQuotaReset, type HeldReviewInputProbe, type ReviewCheckpoint } from './review-continuation'
import { nativeResourcesPending, resourceReleaseProven } from './behavior-resource-receipt'
import { matchingNativeActionReceipt } from './behavior-chain-action'
import type { ProcessDiagnostic } from './process-diagnostic'

export const CHAIN_OBSERVATION_MAX_AGE_MS = 120_000
export const APPROVAL_CONVERSATION_REFUSAL = 'approval_blocked_unresolved_conversations'
export const APPROVAL_CONVERSATION_WAIT = 'Awaiting GitHub review conversation closure: '
// The readiness blockers an open conversation can explain. Any other also fails
// the native resolver's gate, and that deferral is re-admitted without backoff.
const CONVERSATION_BLOCKERS = new Set(['merge_state_not_clean', 'required_reviews_not_approved'])

export interface ChainReviewer { slot: string, model: string, recovery: string }
export interface ChainObservation extends Record<string, unknown> {
  checkedAt: number
  githubWebhookSequence?: number
  issue: { open: boolean, revision: string, eligible: boolean, commentIds: number[], updatedAt?: number, intakeLabel?: string }
  issueReviewers: ChainReviewer[]
  prReviewers: ChainReviewer[]
  implementer: ChainReviewer
  repairer: ChainReviewer
  approver: ChainReviewer
  reviewCap?: number
  heldReviewInputs?: HeldReviewInputProbe[]
  reviewsOutsideChain?: number
  publication: { pull_number: number | null, head_sha: string | null, head_invocation: string | null, state: string | null, merged: boolean, merge_sha: string | null }
  reviewPublication?: { callId: string, planSha?: string, complete: boolean, issueRevision: string,
    receipts: Array<{ issue: string, comment_id: number, author: string, url: string | null }> }
  existingPulls: string[]
  externalMerge?: { pull_number: number, merge_sha: string }
  workPublication?: { callId: string, repliesComplete: boolean, resumable?: boolean, planSha?: string }
  greyRecovery?: { invocationId: string, receipt: Record<string, unknown> }
  ciDependency?: { invocationId: string, base: string, recovered: boolean }
  ciRecovery?: { invocationId: string, removal: string, integration: string, recovered: boolean, reason: string }
  testDependency?: { invocationId: string, verified: boolean, recovered: boolean, reason?: string,
    recheck?: string,
    recovery?: { base: string, run: Record<string, unknown> } & (
      { merge: string, triage?: never } | { merge?: never, triage: string }
    ) }
  prerequisites?: { wait: string | null, base: string | null, evidence: Record<string, unknown>[] }
  conflictBase?: string
  ciBaseUpdate?: { from: string, head: string, base: string, tree: string }
  ciRefresh?: CiRefreshProof
  ciRefreshPassed?: string
  fullSuite?: Record<string, unknown>
  remediation?: Record<string, unknown>
  pull: null | {
    number: number, head: string, headSince: number, state: string, draft: boolean, merged: boolean, mergeSha: string | null,
    queueEntry: string | null, queueRemoval: null | { id: string, reason: string | null, at: number, actor: string | null, reviewClearanceOnly?: boolean },
    queueEntryDetails?: { id: string, state: string, base: string | null, head: string | null } | null,
    changesRequested: boolean, unresolved: number, unresolvedOutdated?: number, approved: boolean, ready: boolean,
    approvalBlocked?: boolean,
    reviewIds: number[], reviewRevision: string,
    reviewContext?: string, mergedAt?: number | null,
    reviewReceipts: Array<{ id: number, head: string, state: string, invocation: string | null, response?: unknown, submittedAt?: number }>,
    greyRuns: Array<{ id: number, attempt: number }>,
    pending: boolean, failing: string[], conflict: boolean, behind: boolean,
    checksState?: string | null, readinessBlockers?: string[],
  }
}
export type ChainDecision =
  | { kind: 'wait', reason: string }
  | { kind: 'hold', reason: string }
  | { kind: 'complete', mergeSha: string }
  | { kind: 'close-review-hold', label: string, reason: string }
  | { kind: 'supersede', evidence: Record<string, unknown> }
  | { kind: 'invoke', behavior: ChainBehavior, basis: string, actor: string, reviewer: ChainReviewer | null, reason: string,
    checkpoint?: ReviewCheckpoint }
export interface MergeReviewEvidence { before: ChainObservation | null, firstMerged: ChainObservation | null, admission?: ChainInvocation }

export function heldCiRepair(chain: BehaviorChain) {
  const hold = chain.ciHold
  if (!chain.held || !hold || chain.mergeSha || chain.supersession) return null
  const original = chain.invocations.find(invocation => invocation.id === hold.invocationId)
  const refresh = hold.queue ? null : [...chain.invocations].reverse().find(invocation =>
    invocation.behavior === 'refresh-pr-ci' && invocation.basis === ciRefreshBasis(hold)) ?? null
  const evidence = original?.evidence, artifact = evidence?.artifact as Record<string, unknown> | undefined
  if (original?.id !== hold.invocationId || original.state !== 'settled' || original.callId !== hold.callId
    || evidence?.status !== 'failed' || evidence.error_code !== 'atomic_work_blocked' || evidence.action !== 'not_started'
    || artifact?.phase !== 'executing' || artifact.plan_sha || evidence.publicationResume
    || evidence.receipts != null || evidence.review_id != null || evidence.head_sha != null
    || !resourceReleaseProven(evidence, true) || typeof evidence.completedAt !== 'number') return null
  return { hold, original, refresh, evidence, artifact, completedAt: evidence.completedAt }
}

export function ciRefreshRequest(invocation: ChainInvocation): CiRefreshProof {
  const argv = invocation.request.argv
  const index = argv.indexOf('--shared-ci-recovery-json')
  if (index < 0) throw new Error('CI refresh is missing its admitted recovery proof')
  return JSON.parse(argv[index + 1]) as CiRefreshProof
}

function settled(chain: BehaviorChain, behavior: ChainBehavior, basis: string, slot: string | null): ChainInvocation[] {
  return chain.invocations.filter((invocation) => invocation.behavior === behavior && invocation.basis === basis
    && invocation.slot === slot && invocation.state === 'settled')
}

function succeeded(invocation: ChainInvocation): boolean {
  return invocation.evidence?.status === 'completed'
}

/** Attribution comes from the pinned original Call, never the failure message. */
export function approvalConversationRefusal(chain: BehaviorChain, invocation: ChainInvocation) {
  const evidence = invocation.evidence
  if (invocation.behavior !== 'approve-pr' || evidence?.error_code !== APPROVAL_CONVERSATION_REFUSAL) return null
  const artifact = evidence?.artifact as Record<string, unknown> | null
  const context = artifact?.review_context as Record<string, unknown> | null
  const diagnostic = evidence?.diagnostic as ProcessDiagnostic | undefined
  const argv = invocation.request.argv
  const pin = argv.indexOf('--expected-head')
  const head = argv[pin + 1]
  const prefix = `https://github.com/${chain.repository}/pull/`
  const number = argv[1]?.startsWith(prefix) ? Number(argv[1].slice(prefix.length)) : NaN
  const completedAt = evidence?.completedAt, releasedAt = Date.parse(String(evidence?.resources_settled_at))
  if (invocation.state !== 'settled' || invocation.actor !== chain.reviewer
    || !invocation.callId || !/^[a-f0-9]{32}$/.test(invocation.callId) || invocation.request.command !== 'agent-interface'
    || argv[0] !== '--pr-approve' || pin < 2 || pin !== argv.lastIndexOf('--expected-head') || !/^[a-f0-9]{40}$/.test(head)
    || !Number.isSafeInteger(number) || number < 1 || argv[1] !== prefix + number
    || evidence.status !== 'failed'
    || evidence.action !== 'not_started' || evidence.outcome !== 'preflight_failed' || artifact?.phase !== 'reviewing'
    || [evidence.review_id, evidence.head_sha, evidence.receipts, evidence.publicationReceipt, evidence.publicationResume,
      artifact.action, artifact.review_id, artifact.head_sha, artifact.submitted_at, artifact.receipts].some(value => value != null)
    || context != null && (context.repository !== chain.repository || context.pull_number !== number || context.head_sha !== head)
    || diagnostic != null && (diagnostic.context?.submission !== 'blocked' || diagnostic.context.call_id !== invocation.callId
      || diagnostic.context.correlation_id !== invocation.id || diagnostic.context.expected_head !== head
      || diagnostic.context.repository !== chain.repository || diagnostic.context.pr !== String(number)
      || diagnostic.context.reviewer !== invocation.actor || diagnostic.context.behavior !== 'pr_approve')
    || typeof evidence.error !== 'string' || !evidence.error.trim()
    || typeof completedAt !== 'number' || !Number.isFinite(completedAt) || completedAt < invocation.admittedAt
    || !resourceReleaseProven(evidence, true)) return null
  return { number, head, at: Math.max(completedAt, releasedAt), reason: evidence.error }
}

function exhaustedReason(invocation: ChainInvocation) {
  return `${invocation.behavior} failed before publication three times: ${String(invocation.evidence?.error || 'native failure')}`
}

export function exhaustedApprovalConversationHold(chain: BehaviorChain, observation: ChainObservation, now: number): string | null {
  if (!chain.held || chain.mergeSha || chain.supersession || chain.ciHold || chain.testHold
    || chain.invocations.some(invocation => invocation.state !== 'settled')) return null
  const last = chain.invocations.at(-1)
  const pull = observation.pull
  if (!last || last.behavior !== 'approve-pr' || chain.held !== exhaustedReason(last)
    || !pull || pull.state !== 'open' || pull.merged || pull.draft || typeof pull.approvalBlocked !== 'boolean'
    || observation.publication.pull_number !== pull.number || observation.publication.head_sha !== pull.head
    || observation.existingPulls.length || !Number.isFinite(observation.checkedAt)
    || observation.checkedAt > now || now - observation.checkedAt > CHAIN_OBSERVATION_MAX_AGE_MS) return null
  const attempts = settled(chain, last.behavior, last.basis, last.slot).filter(invocation =>
    invocation.admissionSequence > chain.resumedAfterSequence && invocation.evidence?.status !== 'deferred')
  const original = approvalConversationRefusal(chain, last)
  if (!original || attempts.at(-1) !== last) return null
  if (attempts.length !== 3 || attempts.some(invocation => {
    const refusal = approvalConversationRefusal(chain, invocation)
    return !refusal || refusal.number !== pull.number || refusal.head !== original.head || observation.checkedAt <= refusal.at
  })) return null
  return last.callId
}

/** This proof comes from Caller's bounded artifact verification, never prose. */
export function implementationTestDependency(invocation: ChainInvocation) {
  const evidence = invocation.evidence
  const artifact = evidence?.artifact as Record<string, unknown> | undefined
  const prepared = artifact?.prepared as Record<string, unknown> | undefined
  const proof = artifact?.test_dependency as { verified: boolean, base: string, run: number | string, runAttempt: number,
    baselineRun: number | string, baselineAttempt: number, remediation: string, source?: string,
    capture?: { call: string, nonce: string, repository: string, base: string }, candidate?: string, baselineCapture?: string,
    relay?: { original: { payload: string, signature: string }, baseline: { payload: string, signature: string } },
    failures: Array<{ file: string, test: string, cause: string }> } | undefined
  const relay = proof?.source === 'relay'
  const validRuns = relay ? [proof.run, proof.baselineRun].every(id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id))
    && proof.capture?.call === invocation.callId && chainBasis(proof.capture) === chainBasis(artifact?.test_capture)
    && proof.capture?.base === proof.base && /^[a-f0-9]{64}$/.test(proof.capture.nonce)
    && [proof.candidate, proof.baselineCapture].every(digest => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
    && proof.candidate !== proof.baselineCapture
    && [proof.relay?.original, proof.relay?.baseline].every(receipt => typeof receipt?.payload === 'string' && typeof receipt.signature === 'string')
    : proof && [proof.run, proof.baselineRun].every(id => Number.isSafeInteger(id) && Number(id) > 0)
  if (invocation.behavior !== 'implement-issue' || evidence?.status !== 'failed' || evidence.action !== 'not_started'
    || evidence.outcome !== 'preflight_failed' || evidence.error_code !== 'atomic_work_blocked' || artifact?.phase !== 'executing'
    || [artifact.plan_sha, artifact.publication_head, artifact.replies_started, artifact.publication, artifact.result,
      artifact.receipts, evidence.receipts, evidence.review_id, evidence.head_sha, evidence.publicationPlan,
      evidence.publicationResume, evidence.publicationReceipt, evidence.nativeActionReceipt].some(value => value != null)
    || !proof || proof.verified !== true || !/^[a-f0-9]{40}$/.test(proof.base) || prepared?.checkout_head !== proof.base
    || !validRuns || ![proof.runAttempt, proof.baselineAttempt].every(id => Number.isSafeInteger(id) && id > 0)
    || proof.run === proof.baselineRun || typeof proof.remediation !== 'string'
    || !Array.isArray(proof.failures) || !proof.failures.length || proof.failures.some(failure =>
      !failure || typeof failure.file !== 'string' || !failure.file || typeof failure.test !== 'string' || !failure.test
      || typeof failure.cause !== 'string' || !failure.cause.trim())) return null
  return proof
}

/** Only Caller's original, compact no-write queue evidence can carry this hold. */
export function queueCiBlocker(invocation: ChainInvocation) {
  const evidence = invocation.evidence
  const artifact = evidence?.artifact as Record<string, unknown> | undefined
  const ci = artifact?.ci_blocker as Record<string, unknown> | undefined
  const queue = ci?.queue as NonNullable<BehaviorChain['ciHold']>['queue']
  if (invocation.behavior !== 'repair-pr' || evidence?.status !== 'failed' || evidence.action !== 'not_started'
    || evidence.error_code !== 'atomic_work_blocked' || artifact?.phase !== 'executing'
    || [artifact.plan_sha, artifact.publication_head, artifact.publication, artifact.result, artifact.replies_started,
      evidence.receipts, evidence.review_id, evidence.head_sha, evidence.publicationResume].some(value => value != null)
    || ci?.action !== 'list_failing_ci' || ci.head_sha !== invocation.request.context?.head
    || !Array.isArray(ci.failing) || ci.failing.length || !queue
    || queue.removal !== invocation.request.context?.queueRemoval || !queue.removal
    || ![ci.head_sha, queue.integration, queue.base].every(value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value))
    || !Array.isArray(queue.failures) || !queue.failures.length || queue.failures.some(failure => !failure
      || typeof failure.name !== 'string' || !failure.name || typeof failure.url !== 'string' || !failure.url
      || ![failure.check, failure.job, failure.run, failure.workflow, failure.attempt].every(id => Number.isSafeInteger(id) && id > 0))) return undefined
  return queue
}

export function recoveredQueueRepair(chain: BehaviorChain, observation: ChainObservation) {
  const pull = observation.pull, recovery = observation.ciRecovery
  return chain.invocations.find(invocation => {
    const queue = queueCiBlocker(invocation)
    return queue && invocation.state === 'settled' && resourceReleaseProven(invocation.evidence ?? {}, true)
      && recovery?.invocationId === invocation.id && recovery.recovered && recovery.removal === queue.removal
      && recovery.integration === queue.integration && pull?.queueRemoval?.id === queue.removal
      && pull.queueRemoval.reason === 'failed_checks' && invocation.request.context?.head === pull.head
  })
}

export function chainCiDependency(chain: BehaviorChain, removal?: string | null) {
  const invocation = [...chain.invocations].reverse().find(item => item.behavior === 'repair-pr' && item.state === 'settled'
    && (succeeded(item) && (item.evidence?.artifact as Record<string, unknown> | null)?.ci_dependency
      || queueCiBlocker(item) && resourceReleaseProven(item.evidence ?? {}, true)
        && (item.evidence?.artifact as { ci_blocker?: Record<string, unknown> } | undefined)?.ci_blocker?.ci_dependency))
  if (!invocation) return null
  const artifact = invocation.evidence!.artifact as Record<string, unknown>
  const value = artifact.ci_dependency ?? (artifact.ci_blocker as Record<string, unknown> | undefined)?.ci_dependency
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('repair CI dependency is invalid')
  const dependency = value as { head: string, integration: string, base: string, removal: string, remediation: string,
    allShared: boolean, failures: Array<{ check: number, name: string, run: number, workflow: number }> }
  if (![dependency.head, dependency.integration, dependency.base].every(sha => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha))
    || dependency.head !== invocation.request.context?.head || dependency.removal !== invocation.request.context.queueRemoval
    || typeof dependency.remediation !== 'string' || !Array.isArray(dependency.failures) || !dependency.failures.length
    || dependency.failures.some(item => !item || typeof item.name !== 'string'
      || ![item.check, item.run, item.workflow].every(id => Number.isSafeInteger(id) && id > 0))
    || dependency.allShared !== true && invocation.evidence?.action !== 'published') throw new Error('repair CI dependency lacks its verified integration evidence')
  if (removal && removal !== dependency.removal) return null
  const queue = queueCiBlocker(invocation)
  if (queue && (dependency.integration !== queue.integration || dependency.base !== queue.base || dependency.allShared !== true
    || dependency.failures.length !== queue.failures.length || queue.failures.some(failure => !dependency.failures.some(item =>
      item.check === failure.check && item.run === failure.run && item.workflow === failure.workflow && item.name === failure.name)))) return null
  return { invocation, dependency }
}

export function chainReviewResponse(chain: BehaviorChain, invocation: ChainInvocation, observation: ChainObservation,
  now: number, { allowPartialComment = false } = {}): ReviewResponse | null {
  return reviewResponse(chain, invocation, observation, now, 2, allowPartialComment)
}

function reviewResponse(chain: BehaviorChain, invocation: ChainInvocation, observation: ChainObservation,
  now: number, contract: 1 | 2, allowPartialComment = false): ReviewResponse | null {
  const pull = observation.pull
  const evidence = invocation.evidence
  const artifact = evidence?.artifact as Record<string, unknown> | null
  const response = artifact?.review_response
  const recoveryIndex = invocation.request.argv.indexOf('--recovery-model')
  const resumedFrom = resumeLink(artifact)
  const review = pull?.reviewReceipts.find((item) => item.id === evidence?.review_id
    && (item.invocation === invocation.callId || (resumedFrom !== undefined && item.invocation === resumedFrom.callId))
    && item.head === pull.head && item.state === ({ reviewed_clean: 'COMMENTED', approved: 'APPROVED', requested_changes: 'CHANGES_REQUESTED' } as Record<string, string>)[String(evidence?.action)])
  if (!pull || !evidence || !review || !invocation.callId || !invocation.model || !pull.reviewContext
    || !validReviewResponse(response, { repository: chain.repository, number: pull.number, head: pull.head,
      actor: invocation.actor, callId: invocation.callId, model: invocation.model, context: pull.reviewContext, contract,
      incompleteFindings: evidence.outcome === 'incomplete'
        && (evidence.action === 'requested_changes' || allowPartialComment && evidence.action === 'reviewed_clean'),
      legacyNegative: evidence.action === 'requested_changes' && evidence.outcome === 'changes_requested',
      recoveryModel: recoveryIndex >= 0 ? invocation.request.argv[recoveryIndex + 1] : null,
      startedAt: invocation.admittedAt, completedAt: Number(evidence.completedAt), resumedFrom }, now)
    || chainBasis(response) !== chainBasis(review.response) || typeof review.submittedAt !== 'number' || !Number.isFinite(review.submittedAt)
    || response.completed_at > review.submittedAt + 999 || review.submittedAt > now) return null
  if (pull.merged && (typeof pull.mergedAt !== 'number' || !Number.isFinite(pull.mergedAt) || response.completed_at > pull.mergedAt || review.submittedAt > pull.mergedAt)) return null
  return response
}

function mergeReviewDecision(chain: BehaviorChain, observation: ChainObservation, now: number,
  version: 1 | 2): MergeReviewDecision | null {
  const pull = observation.pull
  if (!pull?.reviewContext || !observation.prReviewers.length) return null
  const basis = chainBasis(['pr', pull.head, pull.reviewContext])
  const identity = (invocation: ChainInvocation | undefined) => {
    if (!invocation || invocation.actor !== chain.reviewer || invocation.state !== 'settled'
      || invocation.evidence?.status !== 'completed' || invocation.evidence.head_sha !== pull.head
      || typeof invocation.evidence.review_id !== 'number' || !pull.reviewIds.includes(invocation.evidence.review_id)) return null
    const response = reviewResponse(chain, invocation, observation, now, version)
    return response && invocation.callId ? { invocation: invocation.id, call: invocation.callId,
      review: invocation.evidence.review_id, response: chainBasis(response) } : null
  }
  const panel: MergeReviewDecision['panel'] = []
  for (const reviewer of observation.prReviewers) {
    const invocation = settled(chain, 'review-pr', basis, reviewer.slot).reverse().find(succeeded)
    const proof = identity(invocation)
    if (!proof || !invocation?.model || (version === 1 && invocation.model !== reviewer.model)) return null
    panel.push({ slot: reviewer.slot, model: invocation.model, ...proof })
  }
  const final = [...chain.invocations].reverse().find(invocation => ['review-pr', 'approve-pr'].includes(invocation.behavior)
    && ['reviewed_clean', 'approved'].includes(String(invocation.evidence?.action)) && identity(invocation))
  const proof = identity(final)
  return proof ? { version, acceptedAt: now, repository: chain.repository, number: pull.number, head: pull.head,
    context: pull.reviewContext, panel, final: proof } : null
}

/** Saved with the immutable native merge request, before any merge effect. */
export function chainMergeReviewDecision(chain: BehaviorChain, observation: ChainObservation, now: number): MergeReviewDecision | null {
  return mergeReviewDecision(chain, observation, now, 2)
}

/** The original native admission re-established under its own contract. Read
 * projections use the same predicate so retained favorable evidence counts. */
export function retainedMergeReview(chain: BehaviorChain, observation: ChainObservation, before: ChainObservation,
  admission: ChainInvocation): boolean {
  const pull = observation.pull!, argv = admission.request.argv
  const argument = (flag: string) => argv.filter(value => value === flag).length === 1 ? argv[argv.indexOf(flag) + 1] : undefined
  if (admission.actor !== chain.reviewer || admission.model !== null || admission.slot !== null
    || admission.request.command !== 'github-interface' || argv[0] !== '--merge-if-ready' || argv[1] !== String(pull.number)
    || argument('--expected-head') !== pull.head || argument('--author') !== chain.author || argument('--token-user') !== chain.reviewer
    || !Number.isFinite(admission.admittedAt) || admission.admittedAt > pull.mergedAt! || before.checkedAt > admission.admittedAt) return false
  const saved = admission.reviewDecision
  if (saved !== undefined && (!saved || saved.version !== 2 || !Number.isFinite(saved.acceptedAt)
    || saved.acceptedAt < before.checkedAt || saved.acceptedAt > admission.admittedAt)) return false
  // Only the original native admission grants the pre-coverage contract. An
  // absent field or an old clock on an ordinary review grants no authority.
  const original = { ...chain, invocations: chain.invocations.filter(invocation => invocation.admissionSequence < admission.admissionSequence) }
  const decision = mergeReviewDecision(original, { ...observation, prReviewers: before.prReviewers },
    saved?.acceptedAt ?? admission.admittedAt, saved ? 2 : 1)
  if (!decision || saved && chainBasis(saved) !== chainBasis(decision)) return false
  const final = original.invocations.find(invocation => invocation.id === decision.final.invocation)!
  try {
    const pinned: unknown = JSON.parse(argument('--review-response-json') ?? '')
    return chainBasis(pinned) === chainBasis({ ...(final.evidence!.artifact as { review_response: ReviewResponse }).review_response,
      review_id: decision.final.review })
  } catch { return false }
}

function conclusivelyMissingMergeReview(chain: BehaviorChain, observation: ChainObservation, before: ChainObservation | null): boolean {
  if (!canCloseMergedReviewHold(chain) || chain.invocations.some(invocation => invocation.behavior === 'merge-pr')) return false
  if (observation.existingPulls.some(url => url.toLowerCase() !== `https://github.com/${chain.repository}/pull/${observation.pull!.number}`.toLowerCase())) return false
  const reviews = chain.invocations.filter(invocation => ['review-pr', 'approve-pr'].includes(invocation.behavior))
  if (observation.pull!.reviewReceipts.some(receipt => receipt.invocation !== null
    && !reviews.some(invocation => invocation.callId === receipt.invocation
      || resumeLink(invocation.evidence?.artifact as Record<string, unknown> | undefined)?.callId === receipt.invocation))) return false
  return reviews.every(invocation => {
    if (before?.pull && invocation.actor === chain.reviewer && invocation.evidence?.status === 'completed'
      && chainReviewResponse(chain, invocation, { ...observation, prReviewers: before.prReviewers }, observation.checkedAt)) return true
    const evidence = invocation.evidence ?? {}, artifact = evidence.artifact as Record<string, unknown> | undefined
    return ['failed', 'deferred'].includes(String(evidence.status)) && evidence.action === 'not_started'
      && [evidence.review_id, evidence.head_sha, evidence.receipts, evidence.publicationResume, evidence.publicationReceipt,
        artifact?.review_response, artifact?.publication].every(value => value == null)
      && (artifact?.phase == null || ['reviewing', 'admission_fenced'].includes(String(artifact.phase)))
      && !observation.pull!.reviewReceipts.some(receipt => receipt.invocation === invocation.callId)
  })
}

/** Review evidence only: repository readiness includes this required check. */
export function chainReviewClearance(chain: BehaviorChain, observation: ChainObservation, now: number): string | null {
  const pull = observation.pull
  if (!pull || !pull.reviewContext || observation.publication.pull_number !== pull.number
    || observation.publication.head_sha !== pull.head || !observation.prReviewers.length) return 'native ownership or review panel is incomplete'
  const basis = chainBasis(['pr', pull.head, pull.reviewContext])
  for (const reviewer of observation.prReviewers) {
    const review = [...chain.invocations].reverse().find(invocation => invocation.behavior === 'review-pr'
      && invocation.slot === reviewer.slot && invocation.basis === basis)
    if (!review || review.state !== 'settled' || review.evidence?.status !== 'completed'
      || review.actor !== chain.reviewer
      || !chainReviewResponse(chain, review, observation, now, { allowPartialComment: true })) return `review slot ${reviewer.slot} lacks its current-head/context receipt`
  }
  const current = chain.invocations.filter(invocation => ['review-pr', 'approve-pr'].includes(invocation.behavior)
    && (invocation.basis === basis || invocation.request.argv[invocation.request.argv.indexOf('--expected-head') + 1] === pull.head))
  if (current.some(invocation => invocation.state !== 'settled')) return 'a native review is still running'
  if (current.some(invocation => {
    const response = (invocation.evidence?.artifact as { review_response?: { context_sha?: string } } | undefined)?.review_response
    return invocation.evidence?.review_id != null && (!response?.context_sha || response.context_sha === pull.reviewContext)
      && !chainReviewResponse(chain, invocation, observation, now, { allowPartialComment: true })
  })) return 'a current native submission lacks its retained review receipt'
  const negative = current.filter(invocation => invocation.evidence?.action === 'requested_changes'
    && chainReviewResponse(chain, invocation, observation, now))
  if (!negative.length) return null
  // An ordinary GitHub approval cannot discharge a native change request.
  // Preserve the existing same-head repair followed by independent verification.
  const approval = [...current].reverse().find(invocation => invocation.behavior === 'approve-pr'
    && invocation.evidence?.status === 'completed' && invocation.evidence.action === 'approved'
    && invocation.actor === chain.reviewer && chainReviewResponse(chain, invocation, observation, now)
    && negative.every(request => Number(request.evidence?.completedAt) < invocation.admittedAt))
  const repair = approval && chain.invocations.some(invocation => invocation.behavior === 'repair-pr'
    && invocation.state === 'settled' && invocation.evidence?.status === 'completed'
    && invocation.request.context?.head === pull.head
    && negative.every(request => Number(request.evidence?.completedAt) < invocation.admittedAt)
    && Number(invocation.evidence.completedAt) <= approval.admittedAt)
  return repair ? null : 'native changes requested; a retained independent repair verification is required'
}

export function completedChainReviewRounds(chain: BehaviorChain, currentPanelBasis?: string, outsideChain = 0): number {
  const reviews = chain.invocations.filter(invocation => succeeded(invocation) && invocation.evidence?.review_id != null)
  const panels = new Set(reviews.filter(invocation => invocation.behavior === 'review-pr' && invocation.basis !== currentPanelBasis)
    .map(invocation => invocation.basis))
  return outsideChain + panels.size + reviews.filter(invocation => invocation.behavior === 'approve-pr'
    && ['requested_changes', 'reviewed_clean'].includes(String(invocation.evidence?.action))).length
}

function providerFailedBeforeWrite(invocation: ChainInvocation): boolean {
  const evidence = invocation.evidence
  if (evidence?.status !== 'failed' || evidence.action !== 'not_started' || evidence.review_id != null
    || evidence.receipts != null || evidence.head_sha || !resourceReleaseProven(evidence, true)) return false
  const diagnostic = evidence.diagnostic as ProcessDiagnostic | undefined
  if (diagnostic?.context?.submission !== 'none') return false
  return diagnostic.operation === 'provider.review'
    && ['authentication_failed', 'review_provider_error', 'review_provider_exit', 'review_recovery_failed'].includes(String(evidence.error_code))
    || evidence.error_code === 'launch_preflight_failed' && diagnostic?.operation === 'provider.cli_update'
    || evidence.error_code === 'atomic_work_failed' && diagnostic?.operation === 'provider.atomic_work'
}

function propose(chain: BehaviorChain, behavior: ChainBehavior, basis: string, actor: string,
  reviewer: ChainReviewer | null, reason: string, now: number, observation?: ChainObservation): ChainDecision {
  const history = settled(chain, behavior, basis, reviewer?.slot ?? null)
  const recent = [...history].reverse()
  const successful = recent.find(succeeded)
  if (successful) return { kind: 'wait', reason: `${behavior} finished; waiting for its verified artifact or changed input` }
  const latestReview = (behavior === 'review-pr' || behavior === 'approve-pr') && reviewer
    ? recent.find(item => providerFailedBeforeWrite(item)
      || (item.actor === actor && (item.outcome === 'review_continuation_required' || item.evidence?.error_code === 'review_continuation_held')))
    : undefined
  if (latestReview?.evidence?.error_code === 'review_continuation_held' && resourceReleaseProven(latestReview.evidence, true)) {
    const artifact = latestReview.evidence.artifact as Record<string, unknown> | null | undefined
    const link = artifact?.review_resume as Record<string, unknown> | null | undefined
    const changed = observation?.heldReviewInputs?.find(proof => proof.changed && proof.last_call === latestReview.callId
      && proof.root === link?.root_call && proof.generation === link?.generation && proof.basis === link?.basis
      && proof.actor === actor && proof.slot === reviewer?.slot && proof.model === latestReview.model && proof.model === reviewer?.model
      && proof.behavior === (behavior === 'review-pr' ? 'pr_review' : 'pr_approve') && proof.source === 'poise:behavior-chain'
      && proof.repository === chain.repository && proof.number === String(observation.pull?.number) && proof.head === observation.pull?.head
      && proof.old_input_sha !== proof.input_sha && /^[a-f0-9]{64}$/.test(proof.old_input_sha) && /^[a-f0-9]{64}$/.test(proof.input_sha))
    if (changed && reviewContinuationNoWrite({ behavior: changed.behavior, status: latestReview.evidence.status,
      action: latestReview.evidence.action, outcome: latestReview.evidence.outcome, head_sha: latestReview.evidence.head_sha,
      review_id: latestReview.evidence.review_id, receipts: latestReview.evidence.receipts, artifact })) {
      return { kind: 'invoke', behavior, basis, actor, reviewer, reason: 'review inputs changed after the released budget hold' }
    }
    return { kind: 'wait', reason: `${latestReview.evidence.error}; inspect review Call ${latestReview.callId} before changing the review input` }
  }
  if (behavior === 'repair-pr' && chain.repairRecovery) {
    const recovery = chain.repairRecovery
    const admitted = chain.invocations.find(invocation => invocation.id === recovery.admission)
    if (admitted && !succeeded(admitted)) return { kind: 'hold', reason: 'the single repair after report diagnosis failed; inspect its Call before explicitly resuming' }
    if (!recovery.admission) {
      if (basis !== recovery.basis || reviewer?.slot !== recovery.slot || actor !== chain.author) return { kind: 'hold',
        reason: 'repair report diagnosis no longer matches the pinned source repair' }
      return { kind: 'invoke', behavior, basis, actor, reviewer, reason: 'apply the retained report diagnosis through the original repair owner' }
    }
  }
  if (behavior === 'implement-issue' && chain.testRecovery) {
    const original = chain.invocations.find(item => item.id === chain.testRecovery!.hold.invocationId)
    if (chain.testRecovery.admission) return { kind: 'hold', reason: 'the single implementation after verified test recovery was admitted; another attempt requires Resume' }
    if (!original || original.basis !== basis || original.slot !== reviewer?.slot || original.actor !== actor) return { kind: 'hold', reason: 'verified test recovery no longer matches the original implementation source' }
    return { kind: 'invoke', behavior, basis, actor, reviewer, reason }
  }
  const attempts = history.filter((invocation) => invocation.evidence?.status !== 'deferred'
    && !providerFailedBeforeWrite(invocation)
    && invocation.admissionSequence > chain.resumedAfterSequence && !approvalConversationRefusal(chain, invocation))
  if (attempts.length) {
    const last = attempts.at(-1)!
    if (last.evidence?.action !== 'not_started' && last.evidence?.outcome !== 'superseded'
      || last.evidence?.status === 'failed' && last.evidence.error_code === APPROVAL_CONVERSATION_REFUSAL) {
      return { kind: 'hold', reason: `${behavior} has an uncertain effect; reconcile its native receipt before retrying` }
    }
    if (attempts.length >= 3) return { kind: 'hold', reason: exhaustedReason(last) }
    const completedAt = Number(last.evidence?.completedAt)
    if (!Number.isFinite(completedAt) || now < completedAt + 60_000 * 2 ** (attempts.length - 1)) return { kind: 'wait', reason: `${behavior} is in native failure backoff` }
  }
  if (latestReview?.outcome === 'review_continuation_required' && resourceReleaseProven(latestReview.evidence ?? {}, true)
    && reviewer && latestReview.model) {
    const artifact = latestReview.evidence?.artifact as Record<string, unknown> | null
    const checkpoint = parseReviewCheckpoint(artifact)
    if (!checkpoint) throw new Error('settled review continuation lacks its saved checkpoint')
    const quotaReset = reviewFinalizationQuotaReset(artifact, now)
    if (quotaReset !== null && now < quotaReset) {
      return { kind: 'wait', reason: 'GitHub REST quota is exhausted; the completed review will retry publication after reset' }
    }
    const index = latestReview.request.argv.indexOf('--recovery-model')
    const recovery = index >= 0 ? latestReview.request.argv[index + 1] : latestReview.model
    return { kind: 'invoke', behavior, basis, actor, reviewer: { ...reviewer, model: latestReview.model, recovery }, reason, checkpoint }
  }
  return { kind: 'invoke', behavior, basis, actor, reviewer, reason }
}

function proposeApproval(chain: BehaviorChain, observation: ChainObservation, basis: string, reason: string, now: number): ChainDecision {
  const decision = propose(chain, 'approve-pr', basis, chain.reviewer, observation.approver, reason, now, observation)
  if (decision.kind !== 'invoke') return decision
  const pull = observation.pull!
  for (let index = chain.invocations.length - 1; index >= 0; index--) {
    const refusal = approvalConversationRefusal(chain, chain.invocations[index])
    if (refusal?.number !== pull.number) continue
    if (observation.checkedAt > refusal.at && pull.approvalBlocked === false
      && observation.publication.pull_number === pull.number && observation.publication.head_sha === pull.head) break
    return { kind: 'wait', reason: APPROVAL_CONVERSATION_WAIT + refusal.reason }
  }
  return decision
}

function reviewComplete(chain: BehaviorChain, behavior: 'review-issue' | 'review-pr', basis: string, reviewer: ChainReviewer,
  observation: ChainObservation): 'complete' | 'missing-artifact' | 'needed' {
  const invocation = settled(chain, behavior, basis, reviewer.slot).reverse().find(succeeded)
  if (!invocation) return 'needed'
  const evidence = invocation.evidence!
  if (behavior === 'review-pr') return !!chainReviewResponse(chain, invocation, observation, observation.checkedAt, { allowPartialComment: true })
    && typeof evidence.review_id === 'number' && Number(evidence.review_id) > 0
    && observation.pull?.reviewIds.includes(evidence.review_id) && evidence.head_sha === observation.pull?.head
    && ['reviewed_clean', 'requested_changes'].includes(String(evidence.action)) ? 'complete' : 'missing-artifact'
  if (evidence.action !== 'commented' || evidence.issue_revision !== observation.issue.revision || !Array.isArray(evidence.receipts)) return 'missing-artifact'
  return evidence.receipts.some((receipt: unknown) => {
    if (!receipt || typeof receipt !== 'object') return false
    const value = receipt as Record<string, unknown>
    return typeof value.issue === 'string' && value.issue.toLowerCase() === `${chain.repository}#${chain.issue}`.toLowerCase()
      && typeof value.author === 'string' && value.author.toLowerCase() === chain.reviewer.toLowerCase()
      && typeof value.comment_id === 'number' && observation.issue.commentIds.includes(value.comment_id)
  }) ? 'complete' : 'missing-artifact'
}

/** A queue blocker is evidence from the original repair, with no new write or enqueue attribution. */
export function repairQueueBlocker(chain: BehaviorChain, invocation: ChainInvocation) {
  const { evidence, callId, request } = invocation
  const artifact = evidence?.artifact as Record<string, unknown> | undefined
  const blocker = artifact?.queue_blocker as Record<string, unknown> | undefined
  const prepared = artifact?.prepared as Record<string, unknown> | undefined
  const head = request.context?.head
  const expected = request.argv.indexOf('--expected-head')
  const pull = request.argv.indexOf('--pull-number')
  const checkedAt = typeof blocker?.checked_at === 'string' ? Date.parse(blocker.checked_at) : NaN
  const completedAt = evidence?.completedAt
  if (invocation.behavior !== 'repair-pr' || request.command !== 'agent-interface' || request.argv[0] !== '--atomic-work'
    || invocation.model === null || invocation.actor !== chain.author || !callId || !/^[a-f0-9]{32}$/.test(callId)
    || !evidence || !['completed', 'deferred'].includes(String(evidence.status)) || evidence.action !== 'not_started'
    || evidence.outcome !== 'repair_queue_blocked' || evidence.error || evidence.error_code
    || artifact?.phase !== 'repair_queue_blocked' || typeof artifact.plan_sha !== 'string' || !/^[a-f0-9]{64}$/.test(artifact.plan_sha)
    || [evidence.head_sha, evidence.receipts, evidence.review_id, evidence.publicationResume, evidence.publicationReceipt,
      artifact.publication, artifact.result, artifact.receipts].some(value => value != null)
    || !resourceReleaseProven(evidence, true) || !head || !/^[a-f0-9]{40}$/.test(head) || expected < 0 || request.argv[expected + 1] !== head
    || pull < 0 || !blocker || blocker.call_id !== callId || blocker.repository !== chain.repository || blocker.head !== head
    || blocker.ref !== `refs/heads/${chain.branch}` || !Number.isSafeInteger(blocker.pull_number) || Number(blocker.pull_number) < 1
    || request.argv[pull + 1] !== String(blocker.pull_number) || prepared?.head_sha !== head || prepared.checkout_head !== head
    || prepared.repository !== chain.repository || prepared.branch !== chain.branch || prepared.pull_number !== blocker.pull_number
    || !Number.isFinite(checkedAt) || checkedAt < invocation.admittedAt || typeof completedAt !== 'number' || checkedAt > completedAt) return null
  if (blocker.kind === 'already_queued') {
    if (typeof blocker.entry_id !== 'string' || !blocker.entry_id || blocker.attempted_head != null || blocker.rejection_code != null
      || artifact.publication_head != null || artifact.replies_started != null) return null
  } else if (blocker.kind !== 'push_rejected' || blocker.rejection_code !== 'GH006' || blocker.entry_id != null
    || typeof blocker.attempted_head !== 'string' || !/^[a-f0-9]{40}$/.test(blocker.attempted_head)
    || blocker.attempted_head === head || artifact.publication_head !== blocker.attempted_head || artifact.replies_started !== false) return null
  return { head, checkedAt, number: Number(blocker.pull_number) }
}

/** Queue participation is separate from attribution of its enqueue mutation. */
export function chainQueueSettlement(chain: BehaviorChain, pull: NonNullable<ChainObservation['pull']>) {
  for (let index = chain.invocations.length - 1; index >= 0; index--) {
    const invocation = chain.invocations[index]
    const blocker = invocation.state === 'settled' && repairQueueBlocker(chain, invocation)
    if (blocker) {
      if (blocker.number !== pull.number || blocker.head !== pull.head) return null
      const removal = pull.queueRemoval
      return { removal: removal && removal.id !== invocation.request.context?.queueRemoval
        && removal.at >= Math.floor(blocker.checkedAt / 1000) * 1000 ? removal : null }
    }
    if (invocation.behavior === 'merge-pr' && (invocation.evidence?.status === 'completed'
      || (invocation.evidence?.status === 'deferred' && invocation.evidence.outcome === 'in_queue'))
      && ['enqueued', 'in_queue'].includes(String(invocation.evidence?.outcome))) {
      if (invocation.evidence?.head_sha !== pull.head) return null
      const removal = pull.queueRemoval
      return { removal: removal && removal.at >= invocation.admittedAt ? removal : null }
    }
  }
  return null
}

/** Closure fences effects, not adoption of original artifacts or receipts. */
export function closedChainTarget(chain: BehaviorChain, observation: ChainObservation | null, behavior: ChainBehavior): string | null {
  if (chain.supersession) return 'the repair is verified superseded'
  if (chain.mergeSha) return 'the pull request is confirmed merged'
  if (behavior === 'retire-pr') return null
  if (observation?.pull && (observation.pull.merged || observation.pull.state !== 'open')) return 'the pull request is closed'
  if (observation && !observation.issue.open && ['review-issue', 'implement-issue', 'repair-pr', 'refresh-pr-ci'].includes(behavior)) return 'the seed issue is closed'
  return null
}

export function automaticClosureHold(reason: string | null): boolean {
  return reason !== null && (reason === 'seed issue closed without a confirmed merged pull request'
    || reason === 'pull request closed without a confirmed merge'
    || /^No new (?:review-issue|implement-issue|repair-pr): the seed issue is closed$/.test(reason)
    || reason === 'Original outcome requires read-only reconciliation because the seed issue is closed')
}

/** No timers, processes, GitHub writes or Chat sessions. The scheduler commits
 * this decision's admission before handing one invocation to native Caller. */
function nextPrReview(chain: BehaviorChain, observation: ChainObservation, pull: NonNullable<ChainObservation['pull']>, now: number): ChainDecision | null {
  const reviewedHeadBasis = chainBasis(['pr', pull.head, pull.reviewContext])
  for (const reviewer of observation.prReviewers) {
    const reviewed = reviewComplete(chain, 'review-pr', reviewedHeadBasis, reviewer, observation)
    if (reviewed === 'missing-artifact') return { kind: 'hold', reason: `PR review ${reviewer.slot} lacks its exact-head submission receipt` }
    if (reviewed === 'needed') {
      const cap = observation.reviewCap ?? DEFAULT_PR_REVIEW_CAP
      if (completedChainReviewRounds(chain, reviewedHeadBasis, observation.reviewsOutsideChain) >= cap) {
        return { kind: 'wait', reason: `All ${cap} PR review rounds are complete; the current head needs a maintainer review` }
      }
      return propose(chain, 'review-pr', reviewedHeadBasis, chain.reviewer, reviewer, 'review the actual current pull-request head', now, observation)
    }
  }
  return null
}

function finalReviewFinished(chain: BehaviorChain, observation: ChainObservation, now: number): boolean {
  return completedChainReviewRounds(chain, undefined, observation.reviewsOutsideChain) >= (observation.reviewCap ?? DEFAULT_PR_REVIEW_CAP)
    || chain.invocations.some(invocation => invocation.behavior === 'review-pr' && invocation.evidence?.action === 'reviewed_clean'
      && chainReviewResponse(chain, invocation, observation, now)?.assessment.limitations
        .includes('Repository inspection reached its round limit.'))
}

export function decideBehaviorChain(chain: BehaviorChain, observation: ChainObservation, now: number,
  mergeEvidence?: MergeReviewEvidence): ChainDecision {
  const pending = chain.invocations.find((invocation) => invocation.state !== 'settled')
  if (pending) return { kind: 'wait', reason: `${pending.behavior} is ${pending.state}; its native outcome must settle first` }
  if (chain.supersession) return { kind: 'wait', reason: 'repair is verified superseded' }
  const pull = observation.pull
  if (!Number.isFinite(observation.checkedAt) || now - observation.checkedAt > CHAIN_OBSERVATION_MAX_AGE_MS || observation.checkedAt > now) return { kind: 'wait', reason: 'behavior observations need refreshing' }
  if (pull?.merged && pull.mergeSha && /^[0-9a-f]{40}$/i.test(pull.mergeSha)) {
    if (chain.invocations.some(invocation => nativeResourcesPending({ ...invocation }))) {
      return { kind: 'wait', reason: 'original native resource release must settle before review reconciliation' }
    }
    const mergeBasis = mergeEvidence ? mergeEvidence.before : !chain.mergeSha ? chain.observation as ChainObservation | null : null
    const first = mergeEvidence ? mergeEvidence.firstMerged : !chain.mergeSha ? observation : null
    const missing = (reason = 'qualifying pre-merge review response is missing'): ChainDecision => !observation.issue.open && observation.issue.eligible && observation.issue.intakeLabel
      && conclusivelyMissingMergeReview(chain, observation, mergeBasis)
      ? { kind: 'close-review-hold', label: observation.issue.intakeLabel, reason: 'confirmed external merge has conclusively missing pre-merge review evidence' }
      : { kind: 'hold', reason: `confirmed merge retains an open review obligation: ${reason}` }
    if (typeof pull.mergedAt !== 'number' || !Number.isFinite(pull.mergedAt)
      || !first?.pull?.merged || first.pull.number !== pull.number || first.pull.head !== pull.head
      || first.pull.mergeSha !== pull.mergeSha || first.pull.mergedAt !== pull.mergedAt
      || pull.reviewContext !== first.pull.reviewContext
      || mergeBasis && (!mergeBasis.pull || mergeBasis.pull.merged !== false || !Number.isFinite(mergeBasis.checkedAt)
        || mergeBasis.checkedAt > pull.mergedAt || mergeBasis.pull.number !== pull.number || mergeBasis.pull.head !== pull.head
        || mergeBasis.pull.reviewContext && first.pull.reviewContext !== mergeBasis.pull.reviewContext)) {
      return { kind: 'hold', reason: 'confirmed merge retains an open review obligation: original pre-merge review basis is missing or contradictory' }
    }
    if (!mergeBasis?.pull?.reviewContext || !Array.isArray(mergeBasis.prReviewers) || !mergeBasis.prReviewers.length) {
      return missing('original pre-merge review basis is missing or contradictory')
    }
    const original = { ...observation, prReviewers: mergeBasis.prReviewers, pull: { ...pull, reviewContext: mergeBasis.pull.reviewContext } }
    const admission = mergeEvidence?.admission ?? [...chain.invocations].reverse().find(invocation => invocation.behavior === 'merge-pr')
    if (admission && admission.reviewDecision !== undefined) {
      return retainedMergeReview(chain, original, mergeBasis, admission) ? { kind: 'complete', mergeSha: pull.mergeSha }
        : { kind: 'hold', reason: 'confirmed merge retains an open review obligation: retained merge review decision conflicts with its original evidence' }
    }
    const basis = chainBasis(['pr', pull.head, original.pull.reviewContext])
    if (original.prReviewers.some((reviewer) => {
      const invocation = settled(chain, 'review-pr', basis, reviewer.slot).reverse().find(succeeded)
      return invocation?.actor !== chain.reviewer
        || reviewComplete(chain, 'review-pr', basis, reviewer, original) !== 'complete'
    })) {
      if (admission && retainedMergeReview(chain, original, mergeBasis, admission)) return { kind: 'complete', mergeSha: pull.mergeSha }
      return missing()
    }
    return { kind: 'complete', mergeSha: pull.mergeSha }
  }
  const retired = chain.invocations.at(-1)
  const retiredProof = retired?.behavior === 'retire-pr' ? matchingNativeActionReceipt(chain, retired) : null
  if (retired?.behavior === 'retire-pr' && retiredProof && ['closed', 'already_closed'].includes(String(retiredProof.result.outcome))) {
    if (chain.invocations.some(invocation => nativeResourcesPending({ ...invocation })
      || invocation.model !== null && invocation.callId !== null && !resourceReleaseProven(invocation.evidence ?? {}, true))) return { kind: 'wait', reason: 'original native resource release must settle before supersession' }
    if (chain.held && !automaticClosureHold(chain.held)) return { kind: 'wait', reason: chain.held }
    return { kind: 'supersede', evidence: retiredProof.result.coverage as Record<string, unknown> }
  }
  // An unconfirmed retirement falls through to fresh evidence below: the
  // duplicate head may have moved since the attempt. Re-invocation is
  // basis-guarded there so identical evidence holds instead of looping.
  const remediation = observation.remediation
  const remediationDuplicate = remediation?.duplicate as { number?: unknown, head?: unknown } | undefined
  const coverage = !observation.issue.open && observation.fullSuite ? observation.fullSuite
    : remediation?.verified === true && pull && !pull.merged && !observation.existingPulls.length
      && remediationDuplicate?.number === pull.number && remediationDuplicate.head === pull.head
      && observation.publication.head_sha === pull.head && observation.publication.pull_number === pull.number ? remediation : null
  if (coverage) {
    if (chain.held && !automaticClosureHold(chain.held)) return { kind: 'wait', reason: chain.held }
    if (observation.existingPulls.length) return { kind: 'hold', reason: `full-suite recovery needs a decision for linked work: ${observation.existingPulls.join(', ')}` }
    const duplicate = coverage.duplicate as { number?: unknown, head?: unknown } | null
    if (coverage.verified !== true || !pull || pull.merged || duplicate?.number !== pull.number || duplicate.head !== pull.head
      || observation.publication.head_sha !== pull.head || observation.publication.pull_number !== pull.number) {
      return { kind: 'hold', reason: `full-suite recovery needs a decision: ${String(coverage.reason || 'latest duplicate head is not fully covered')}` }
    }
    if (chain.invocations.some(invocation => nativeResourcesPending({ ...invocation })
      || invocation.model !== null && invocation.callId !== null && !resourceReleaseProven(invocation.evidence ?? {}, true))) return { kind: 'wait', reason: 'original native resource release must settle before retirement' }
    if (retired?.behavior === 'retire-pr' && retired.basis === chainBasis(['retire', coverage])) {
      return { kind: 'hold', reason: `redundant PR retirement needs a decision: ${String(retiredProof?.result.reason || 'the original close response did not confirm retirement')}` }
    }
    return { kind: 'invoke', behavior: 'retire-pr', basis: chainBasis(['retire', coverage]), actor: chain.author,
      reviewer: null, reason: 'close the verified redundant repair after original invocation settlement' }
  }
  if (chain.held) {
    const held = heldCiRepair(chain), proof = observation.ciRefresh, publication = observation.publication
    const queue = pull && chainQueueSettlement(chain, pull)
    if (held && !held.hold.queue && !held.refresh && proof && pull?.state === 'open' && !pull.draft && !pull.conflict
      && pull.queueEntry === null && !pull.pending && pull.failing.length && observation.issue.open && !observation.existingPulls.length
      && (!queue || queue.removal)
      && publication.state === 'open' && publication.pull_number === pull.number && publication.head_sha === pull.head
      && pull.head === held.hold.head && proof.head === pull.head
      && observation.checkedAt >= held.completedAt && observation.checkedAt >= Date.parse(String(held.evidence.resources_settled_at))
      && ![held.artifact.publication_head, held.artifact.publication, held.artifact.result, held.artifact.replies_started,
        held.evidence.publicationPlan, held.evidence.publicationReceipt].some(value => value != null)) {
      return { kind: 'invoke', behavior: 'refresh-pr-ci', actor: chain.author, reviewer: null, basis: ciRefreshBasis(held.hold),
        reason: 'refresh the held PR after independently verified shared CI recovery' }
    }
    if (pull && reviewCanPassRepairHold(chain, 'review-pr', observation)) {
      const review = nextPrReview(chain, observation, pull, now)
      if (review) return review
      if (finalReviewFinished(chain, observation, now) && !pull.approved && !pull.changesRequested && !pull.unresolved && !pull.behind) {
        return proposeApproval(chain, observation, chainBasis(['approve', pull.head, pull.reviewRevision, null]),
          'review the current candidate and submit the native approval verdict', now)
      }
    }
    return { kind: 'wait', reason: chain.held }
  }
  if (!observation.issue.open && !pull) return { kind: 'hold', reason: 'seed issue closed without a confirmed merged pull request' }
  if (pull && pull.state !== 'open') return { kind: 'hold', reason: 'pull request closed without a confirmed merge' }
  if (pull?.draft) return { kind: 'wait', reason: 'pull request is a draft' }
  if (observation.existingPulls.length) return { kind: 'hold', reason: `seed issue already belongs to existing work: ${observation.existingPulls.join(', ')}` }
  if (!pull && !observation.issue.eligible) return { kind: 'wait', reason: 'seed issue no longer matches intake settings' }
  const issueBasis = chainBasis(['issue', observation.issue.revision])
  for (const reviewer of observation.issueReviewers) {
    const reviewed = reviewComplete(chain, 'review-issue', issueBasis, reviewer, observation)
    if (reviewed === 'missing-artifact') return { kind: 'hold', reason: `issue review ${reviewer.slot} lacks its posted GitHub comment` }
    if (reviewed === 'needed') return propose(chain, 'review-issue', issueBasis, chain.reviewer, reviewer, 'review the current seed issue', now)
  }
  if (!pull) {
    const partial = [...chain.invocations].reverse().find((invocation) => invocation.callId === observation.publication.head_invocation)
    if (partial && observation.publication.head_sha && partial.evidence?.artifact) return propose(chain, 'publish-issue',
      chainBasis(['publish', observation.publication.head_sha, partial.callId]), chain.author, null,
      'complete publication from the original durable receipt and confirmed pushed branch', now)
    if (observation.publication.head_sha) return { kind: 'hold', reason: 'seed branch exists without this chain’s native publication receipt' }
    const noChange = settled(chain, 'implement-issue', issueBasis, observation.implementer.slot).find((invocation) => invocation.evidence?.outcome === 'no_changes')
    if (noChange) return { kind: 'hold', reason: 'implementation returned no changes and produced no pull request' }
    if (observation.prerequisites?.wait !== null) return { kind: 'wait',
      reason: observation.prerequisites?.wait || 'GitHub prerequisite evidence is missing' }
    return propose(chain, 'implement-issue', issueBasis, chain.author, observation.implementer,
      'all required issue review invocations posted their comments', now)
  }
  if (pull.queueEntry) {
    const entry = pull.queueEntryDetails?.id === pull.queueEntry ? pull.queueEntryDetails : null
    if (!entry) return { kind: 'wait', reason: `native merge queue owns entry ${pull.queueEntry}` }
    return { kind: 'wait', reason: `native merge queue owns entry ${pull.queueEntry}; queue ${entry.state}${entry.state === 'UNMERGEABLE' ? '; cause unknown' : ''}` }
  }
  const dismissed = pull.reviewReceipts.find((review) => review.head === pull.head && review.state === 'DISMISSED'
    && chain.invocations.some((invocation) => invocation.behavior === 'approve-pr' && invocation.callId === review.invocation))
  if (dismissed) return { kind: 'hold', reason: `approval ${dismissed.id} was dismissed on the current head; a decision is required` }
  const repairBasis = chainBasis(['repair', pull.head, pull.failing, pull.conflict, pull.behind, pull.changesRequested, pull.unresolved, pull.reviewRevision, observation.issue.revision])
  const queue = chainQueueSettlement(chain, pull)
  if (queue && !queue.removal) return { kind: 'wait', reason: 'queue entry disappeared; awaiting GitHub removal evidence' }
  if (queue?.removal && !['failed_checks', 'merge_conflict', 'merged'].includes(queue.removal.reason || '')) {
    return { kind: 'hold', reason: `queue removal requires a decision: ${queue.removal.reason || 'unknown reason'} (${queue.removal.id})` }
  }
  const dependency = chainCiDependency(chain, pull.queueRemoval?.id)
  const queueRecovery = recoveredQueueRepair(chain, observation)
  let queueVerification = queueRecovery
    ? chainBasis(['queue-recovery', pull.head, pull.queueRemoval?.id, queueRecovery.id, pull.reviewContext]) : null
  if (dependency && !queueRecovery && !pull.failing.length && !pull.conflict && !pull.behind && !pull.changesRequested
    && !(pull.unresolved && !pull.approved)) {
    const recovery = observation.ciDependency
    if (recovery?.invocationId !== dependency.invocation.id || !recovery.recovered) return { kind: 'wait',
      reason: `shared baseline CI dependency: ${dependency.dependency.remediation}; candidate ${dependency.dependency.head}; integration ${dependency.dependency.integration}; base ${dependency.dependency.base}; ${dependency.dependency.failures.map(item => `${item.name} (run ${item.run}, check ${item.check})`).join(', ')}; awaiting verified base recovery` }
    queueVerification = chainBasis(['baseline-recovery', pull.head, dependency.invocation.id, recovery.base, pull.reviewContext])
  }
  if (queue) {
    const removal = queue.removal
    if (!removal) return { kind: 'wait', reason: 'queue entry disappeared; awaiting GitHub removal evidence' }
    if (removal.reason === 'merged') return { kind: 'wait', reason: 'GitHub queue reports a merge; awaiting confirmed merge evidence' }
    const repair = [...chain.invocations].reverse().find((invocation) => invocation.behavior === 'repair-pr' && succeeded(invocation)
      && invocation.request.context?.head === pull.head && invocation.request.context.queueRemoval === removal.id) ?? queueRecovery
    if (!removal.reviewClearanceOnly && (!repair || ((pull.changesRequested || pull.failing.length || pull.conflict || pull.behind)
      && repair.request.context?.reviewRevision !== pull.reviewRevision))) return propose(chain, 'repair-pr',
      chainBasis(['queue', pull.head, removal.id, pull.reviewRevision]), chain.author, observation.repairer,
      `diagnose and repair GitHub queue rejection ${removal.id}: ${removal.reason}; PR-head green checks do not prove integration success`, now)
    if (!removal.reviewClearanceOnly) queueVerification ??= chainBasis(['queue-verification', pull.head, removal.id, repair!.id])
  }
  if (pull.conflict) return propose(chain, 'repair-pr', repairBasis, chain.author, observation.repairer,
    'repair the confirmed branch conflict before reviewing the current head', now)
  const review = nextPrReview(chain, observation, pull, now)
  if (review) return review
  if (finalReviewFinished(chain, observation, now)
    && !pull.approved && !pull.changesRequested && !pull.unresolved && !pull.behind && !queueVerification) {
    const repair = [...chain.invocations].reverse().find(invocation => invocation.behavior === 'repair-pr' && succeeded(invocation))
    return proposeApproval(chain, observation, chainBasis(['approve', pull.head, pull.reviewRevision, repair?.id ?? null]),
      'review the current candidate and submit the native approval verdict', now)
  }
  const grey = pull.greyRuns[0]
  if (grey) return propose(chain, 'rerun-grey-ci', chainBasis(['grey', pull.head, grey.id, grey.attempt]), chain.reviewer, null,
    `recover completed grey workflow ${grey.id} attempt ${grey.attempt} through the existing native guard`, now)
  const answered = chain.invocations.some((invocation) => invocation.behavior === 'repair-pr' && succeeded(invocation)
    && invocation.request.context?.head === pull.head && invocation.request.context.reviewRevision === pull.reviewRevision)
  const publishedRepair = chain.invocations.some((invocation) => invocation.behavior === 'repair-pr' && succeeded(invocation)
    && invocation.evidence?.action === 'published' && invocation.evidence.head_sha === pull.head
    && invocation.callId === observation.publication.head_invocation
    && invocation.request.argv.includes('--expected-issue-revision')
    && invocation.request.argv[invocation.request.argv.indexOf('--expected-issue-revision') + 1] === observation.issue.revision)
  if (pull.failing.length || pull.conflict || pull.behind || pull.changesRequested || (pull.unresolved && !pull.approved)) {
    if ((answered || publishedRepair && !pull.changesRequested) && !pull.failing.length && !pull.conflict && !pull.behind) return proposeApproval(chain, observation,
      queueVerification ?? chainBasis(['verify-repair', pull.head, pull.reviewRevision]),
      'verify the repair and its actual replies; unchanged code is not itself proof that the findings are addressed', now)
    return propose(chain, 'repair-pr', repairBasis, chain.author, observation.repairer, 'address actual reviews, failing CI and branch conflicts', now)
  }
  if (pull.pending) {
    if (now - pull.headSince >= 30 * 60_000) return propose(chain, 'repair-pr', chainBasis(['stuck-ci', pull.head]), chain.author,
      observation.repairer, 'diagnose the actual checks pending over 30 minutes; do not invent a failure or cancel legitimate work', now)
    return { kind: 'wait', reason: 'exact-head CI is still running' }
  }
  if (queueVerification) {
    const approval = settled(chain, 'approve-pr', queueVerification, observation.approver.slot).find((invocation) => succeeded(invocation)
      && invocation.evidence?.action === 'approved' && invocation.evidence.head_sha === pull.head
      && typeof invocation.evidence.review_id === 'number' && pull.reviewIds.includes(invocation.evidence.review_id)
      && chainReviewResponse(chain, invocation, observation, now))
    if (!approval) return proposeApproval(chain, observation, queueVerification,
      'independently verify the queue-rejection diagnosis before a fresh native integration attempt', now)
  }
  if (!pull.approved) {
    const repair = [...chain.invocations].reverse().find((invocation) => invocation.behavior === 'repair-pr' && succeeded(invocation))
    return proposeApproval(chain, observation, chainBasis(['approve', pull.head, pull.reviewRevision, repair?.id ?? null]),
      'review the current candidate and submit the native approval verdict', now)
  }
  // GitHub's merge rule also counts outdated conversations, which readiness does not
  // block on, so they are resolved only when one could be what keeps readiness red.
  const threads = pull.unresolved || (!pull.ready && pull.readinessBlockers?.every((blocker) => CONVERSATION_BLOCKERS.has(blocker)) ? pull.unresolvedOutdated ?? 0 : 0)
  if (threads) return propose(chain, 'resolve-threads', chainBasis(['resolve', pull.head, threads]), chain.reviewer, null,
    'resolve only conversations the native current-head approval gate permits', now)
  if (!pull.ready) return { kind: 'wait', reason: 'native repository readiness gates are not satisfied' }
  if (!chain.invocations.some((invocation) => succeeded(invocation) && ['reviewed_clean', 'approved'].includes(String(invocation.evidence?.action))
    && chainReviewResponse(chain, invocation, observation, now))) return { kind: 'hold', reason: 'merge requires a retained substantive final-context review response' }
  return propose(chain, 'merge-pr', chainBasis(['merge', pull.head, queueVerification]), chain.reviewer, null,
    'merge or enqueue through native head-pinned repository gates', now)
}
