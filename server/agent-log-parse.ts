// Pure Caller-log decoding: row validation, quarantine and snapshot shaping.
//
// No I/O, no process spawning, no ledger: the parse worker thread runs
// this module, and the main thread imports it for small reads. Both paths
// share one implementation, so off-thread decoding cannot drift.

import { parseProgress, type ModelProgress } from '../src/agent-progress'
import { parseProcessDiagnostic, type ProcessDiagnostic } from './process-diagnostic'
import { parseResourceOwnership, resourceReleaseContradicted, resourceReleaseProven, type ResourceOwnershipReceipt } from './behavior-resource-receipt'
import { parseExecutionResourceGuard } from './behavior-resources'
import { legacyQuotaHoldNoWrite, parseReviewCheckpoint, reviewContinuationCode, reviewContinuationNoWrite } from './review-continuation'

export interface LogEntry {
  id: string
  pr_id: string | null
  repo: string | null
  actor: string | null
  model: string
  behavior: string | null   // agent-interface behavior name (pr-review, mergeable, etc.)
  session_id: string | null
  prompt: string
  started_at: string
  started_at_precise?: string | null
  completed_at?: string | null
  time_elapsed: string
  status: string
  progress?: ModelProgress | null
  outcome: 'clean' | 'changes_requested' | 'approved' | 'incomplete' | 'superseded' | 'preflight_failed' | 'commented' | 'published' | 'no_changes' | 'prerequisite_wait' | 'repair_queue_blocked' | 'target_closed' | 'native_action' | null
  head_sha: string | null
  expected_head: string | null
  source: string | null
  correlation_id: string | null
  action: 'reviewed_clean' | 'requested_changes' | 'approved' | 'not_started' | 'commented' | 'published' | 'no_changes' | 'native_action' | null
  response: string | null // upstream 8-char availability marker; read by full `id`
  error: string
  review_policy?: string | null
  recovery_model?: string | null
  diagnostic?: ProcessDiagnostic | null
  error_code?: string | null
  // The GitHub review this run submitted (Caller's receipt); tells a
  // reviewer's review apart from a sibling's on the same pull request.
  review_id?: number | null
  // The inline comments a change request posted; null when unknown or not one.
  review_comments?: number | null
  // Issue review only: null until the run starts posting; from then on the
  // comments it knows it posted. A failed run with receipts must never be
  // relaunched on its own — it may already have commented.
  receipts?: IssueCommentReceipt[] | null
  artifact?: Record<string, unknown> | null
  resources_settled_at?: string | null
  resource_ownership?: ResourceOwnershipReceipt | null
  resource_guard?: import('./behavior-resources').ExecutionResourceGuard | null
  issue_revision?: string | null
  // `external` for a Chat turn Poise recorded through `--record-turn`: no
  // Caller process ran, so `--stop` refuses it and Poise routes it to its
  // own runtime.
  runner?: 'external' | null
}

export interface IssueCommentReceipt {
  issue: string
  comment_id: number
  url: string | null
  author: string
}

export type FailedSourceEvidence = { status: 'unavailable', candidate: string, run: string, reason: string }
  | { status: 'available', candidate: string, run: string, base: string, bytes: number, sha256: string, expires_at: number }

/** Source bytes and arbitrary text must never enter the exported Caller artifact. */
export function parseFailedSource(value: unknown): FailedSourceEvidence | null {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid failed source receipt')
  const entry = value as Record<string, unknown>
  if (typeof entry.candidate !== 'string' || !/^[a-f0-9]{64}$/.test(entry.candidate)
    || typeof entry.run !== 'string' || !/^[a-f0-9]{32}$/.test(entry.run)) throw new Error('invalid failed source capture identity')
  if (entry.status === 'unavailable' && Object.keys(entry).length === 4
    && entry.reason === 'capture could not be bound or safely retained within the source limit') {
    return { status: entry.status, candidate: entry.candidate, run: entry.run, reason: entry.reason }
  }
  if (entry.status !== 'available' || Object.keys(entry).length !== 7
    || typeof entry.base !== 'string' || !/^[a-f0-9]{40}$/.test(entry.base)
    || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)
    || typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > 2 * 1024 * 1024
    || typeof entry.expires_at !== 'number' || !Number.isSafeInteger(entry.expires_at) || entry.expires_at < 1 || entry.expires_at > 8_640_000_000_000) {
    throw new Error('invalid failed source availability receipt')
  }
  return { status: entry.status, candidate: entry.candidate, run: entry.run, base: entry.base,
    sha256: entry.sha256, bytes: entry.bytes, expires_at: entry.expires_at }
}

export interface ResolutionProgress {
  confirmed: { id: string, isResolved: true }[]
  pending: string | null
}

/** Partial mutation evidence is separate from a completed-batch response. */
export function parseResolutionProgress(value: unknown): ResolutionProgress {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid native resolution progress')
  const progress = value as Record<string, unknown>
  const threadId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_+=/-]{1,256}$/.test(id)
  if (Object.keys(progress).length !== 2 || !Object.hasOwn(progress, 'confirmed') || !Object.hasOwn(progress, 'pending')
    || !Array.isArray(progress.confirmed) || progress.confirmed.some(item => !item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).length !== 2 || !threadId(item.id) || item.isResolved !== true)
    || progress.pending !== null && !threadId(progress.pending)
    || new Set(progress.confirmed.map(item => item.id)).size !== progress.confirmed.length
    || progress.confirmed.some(item => item.id === progress.pending)) throw new Error('invalid native resolution progress')
  return { confirmed: progress.confirmed.map(item => ({ id: item.id, isResolved: true })), pending: progress.pending as string | null }
}

// An issue review runs against the issue, not a pull-request head, so its
// rows carry no expected or terminal head.
export const ISSUE_REVIEW_BEHAVIOR = 'issue_review'

function parseReceipts(value: unknown): IssueCommentReceipt[] | null {
  if (value === null || value === undefined) return null
  // Anything else that is present means posting began; keep what can be read.
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const receipt = item as Record<string, unknown> | null
    return receipt && typeof receipt.issue === 'string' && Number.isSafeInteger(receipt.comment_id)
      && (receipt.url === null || receipt.url === undefined || typeof receipt.url === 'string')
      && typeof receipt.author === 'string'
      ? [{ issue: receipt.issue, comment_id: Number(receipt.comment_id), url: (receipt.url as string | undefined) ?? null, author: receipt.author }]
      : []
  })
}

export interface QuarantinedAgentLog {
  // A readable lifecycle hint can retain running capacity; it never proves
  // the rejected result's action or outcome.
  status?: string | null
  source?: string | null
  startedAt?: string | null
  /** When it ended, from the record's intact end column: metrics only, never proof of its result. */
  completedAt?: string | null
  historyRowId?: string // Stable across feeds, unlike the page-local index.
  index: number
  error: string
  id: string | null
  correlationId: string | null
  repo: string | null
  prId: string | null
  behavior: string | null
  sessionId: string | null
  /** Validated cleanup for the original Call, independent of its rejected continuation. */
  resourceRelease?: Readonly<{ actor: string, expectedHead: string, settledAt: string }>
}

class ReviewContinuationEvidenceError extends Error {
  constructor(index: number, readonly resourceRelease: QuarantinedAgentLog['resourceRelease']) {
    super(`agent-interface log row ${index} lacks its authoritative review continuation evidence`)
  }
}

export interface AgentLogSnapshot {
  entries: LogEntry[]
  quarantined: QuarantinedAgentLog[]
}

export type AgentLogIdentity = Partial<Pick<QuarantinedAgentLog,
  'id' | 'correlationId' | 'repo' | 'prId' | 'behavior' | 'sessionId'>>

const LOG_CALL_ID = /^[0-9a-f]{32}$/
const LOG_STATUS = /^(?:pending|queued|running|in_progress|completed|superseded|invalid|failed|error|cancelled|canceled|timed_out|timeout)$/
const LOG_PR_ID = /^[1-9][0-9]*$/
const LOG_REPO = /^[^/\s]+(?:\/[^/\s]+)?$/
const LOG_CORRELATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const HISTORY_READ_ERRORS = new Set(['SQLITE_CORRUPT', 'SQLITE_IOERR_SHORT_READ', 'INVALID_UTF8', 'INVALID_RECORD', 'MISSING_ROW'])

function quarantineLogEntry(value: unknown, index: number, error: unknown): QuarantinedAgentLog {
  const row = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  const text = (key: string, pattern?: RegExp, lowercase = false): string | null => {
    const raw = row[key]
    if (typeof raw !== 'string' || !raw) return null
    const result = lowercase ? raw.toLowerCase() : raw
    return !pattern || pattern.test(result) ? result : null
  }
  const started = row.started_at_precise ?? row.started_at
  const historyRowId = text('history_rowid', /^[1-9][0-9]{0,18}$/)
  return {
    index,
    ...(historyRowId ? { historyRowId } : {}),
    status: text('status', LOG_STATUS, true),
    source: text('source', /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/),
    startedAt: typeof started === 'string' && Number.isFinite(Date.parse(started)) ? started : null,
    completedAt: typeof row.completed_at === 'string' && Number.isFinite(Date.parse(row.completed_at)) ? row.completed_at : null,
    error: error instanceof Error ? error.message : String(error),
    id: text('id', LOG_CALL_ID, true),
    correlationId: text('correlation_id', LOG_CORRELATION_ID),
    repo: text('repo', LOG_REPO),
    prId: text('pr_id', LOG_PR_ID),
    behavior: text('behavior'),
    sessionId: text('session_id'),
    ...(error instanceof ReviewContinuationEvidenceError && error.resourceRelease
      ? { resourceRelease: error.resourceRelease } : {}),
  }
}

function sameLogIdentity(row: QuarantinedAgentLog, identity: AgentLogIdentity): boolean {
  return !!((row.id && identity.id && row.id.toLowerCase() === identity.id.toLowerCase())
    || (row.correlationId && identity.correlationId && row.correlationId === identity.correlationId))
}

/** Unreadable identity is uncertainty, never proof that a call is absent. */
export function quarantinedLogMayMatch(row: QuarantinedAgentLog, identity: AgentLogIdentity): boolean {
  // A duplicate call/correlation identity must remain suspect even when the
  // malformed row contradicts other provenance on an otherwise valid call.
  if (sameLogIdentity(row, identity)) return true
  for (const key of ['id', 'correlationId', 'repo', 'prId', 'behavior', 'sessionId'] as const) {
    const actual = row[key]
    const expected = identity[key]
    if (!actual || !expected) continue
    if (key === 'repo') {
      // Historical rows can name only the repository; its owner is unknown.
      const qualified = actual.includes('/') && expected.includes('/')
      const actualRepo = qualified ? actual : actual.split('/').at(-1)!
      const expectedRepo = qualified ? expected : expected.split('/').at(-1)!
      if (actualRepo.toLowerCase() !== expectedRepo.toLowerCase()) return false
    } else if (key === 'id') {
      if (actual.toLowerCase() !== expected.toLowerCase()) return false
    } else if (actual !== expected) return false
  }
  return true
}

function validateLogEntry(value: unknown, index: number): LogEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`agent-interface log row ${index} is not an object`)
  }
  const row = value as Record<string, unknown>
  if ('history_read_error' in row) {
    const reason = typeof row.history_read_error === 'string' && HISTORY_READ_ERRORS.has(row.history_read_error)
      ? row.history_read_error : 'unknown read error'
    throw new Error(`Caller History row ${index} is unreadable (${reason})`)
  }
  // An absent field and an explicit null both mean "this row does not have
  // one". Only `null` was accepted, so a row written before agent-interface
  // added a field — `expected_head`, `source`, `correlation_id`, `action` —
  // omits the key entirely, `row[field]` is undefined, and validation threw.
  // Previously one such row rejected the whole batch: with 1044 rows in the
  // log and the oldest dating to May, Swarm served a 502 and rendered nothing.
  // Absent is null; genuinely unreadable rows now retain a quarantine identity.
  const optionalString = (field: string): string | null => {
    const item = row[field]
    if (item === null || item === undefined) return null
    if (typeof item !== 'string') {
      throw new Error(`agent-interface log row ${index} has invalid ${field}`)
    }
    return item
  }
  const requiredString = (field: string): string => {
    const item = row[field]
    if (typeof item !== 'string') {
      throw new Error(`agent-interface log row ${index} has invalid ${field}`)
    }
    return item
  }
  const id = requiredString('id').toLowerCase()
  const prId = optionalString('pr_id')
  const repo = optionalString('repo')
  const actor = optionalString('actor')
  const behavior = optionalString('behavior')
  const sessionId = optionalString('session_id')
  const startedAt = requiredString('started_at')
  const startedAtPrecise = optionalString('started_at_precise')
  const completedAt = optionalString('completed_at')
  const status = requiredString('status')
  const outcome = optionalString('outcome')
  const headSha = optionalString('head_sha')
  const expectedHead = optionalString('expected_head')
  const source = optionalString('source')
  const correlationId = optionalString('correlation_id')
  const action = optionalString('action')
  const error = optionalString('error') || ''
  const errorCode = optionalString('error_code')
  const diagnostic = parseProcessDiagnostic(row.diagnostic)
  const resourcesSettledAt = optionalString('resources_settled_at')
  const resourceOwnership = row.resource_ownership == null ? null : parseResourceOwnership(row.resource_ownership)
  const resourceGuard = parseExecutionResourceGuard(row.resource_guard)
  if (['resource_memory_exceeded', 'resource_disk_exceeded', 'resource_measurement_unavailable'].includes(errorCode ?? '')
    && !resourceGuard?.failure) throw new Error(`agent-interface log row ${index} lacks its execution guard failure`)
  if (resourceGuard && (source !== 'poise:behavior-chain' || resourceOwnership?.version !== 2
    || resourceGuard.failure && (errorCode !== resourceGuard.failure.code || error !== resourceGuard.failure.message))) {
    throw new Error(`agent-interface log row ${index} has contradictory execution guard evidence`)
  }
  if (resourceOwnership?.version === 2 && (resourceOwnership.namespace?.callId !== row.id
    || resourceOwnership.namespace?.correlation !== correlationId)) {
    throw new Error(`agent-interface log row ${index} has resource ownership from another invocation`)
  }
  const preflightFailed = status === 'failed'
    && action === 'not_started'
    && outcome === 'preflight_failed'
    && headSha === null
  const issueReview = behavior === ISSUE_REVIEW_BEHAVIOR
  const atomicWork = behavior === 'implement_issue' || behavior === 'repair_pr'
  const nativeAction = source === 'poise:behavior-chain' && ['native_action', 'native_publication'].includes(behavior ?? '')
  if (nativeAction && (row.model !== 'native-action' || resourceOwnership?.version !== 2)) {
    throw new Error(`agent-interface log row ${index} lacks its native action resource boundary`)
  }
  const artifact = row.artifact === null || row.artifact === undefined ? null : row.artifact
  const managedReview = behavior === 'pr_review' || behavior === 'pr_approve' || (source === 'poise:behavior-chain' && issueReview)
  if (artifact !== null && ((!atomicWork && !managedReview && !nativeAction) || typeof artifact !== 'object' || Array.isArray(artifact)
    || Buffer.byteLength(JSON.stringify(artifact)) > 128 * 1024)) throw new Error(`agent-interface log row ${index} has an invalid atomic artifact`)
  const reviewArtifact = artifact as Record<string, unknown> | null
  const checkpoint = parseReviewCheckpoint(reviewArtifact)
  // An interrupted finalization carries a retained response, so it can never
  // prove the no-write shape. Its checkpoint-bound response is the resumption
  // evidence instead; this mirrors yieldedFinalization so the parser admits
  // exactly the rows the runtime resumes.
  const finalizationResponse = reviewArtifact?.review_response
  const finalizationContinuation = errorCode === 'review_continuation_required' && checkpoint !== null
    && (behavior === 'pr_review' || behavior === 'pr_approve') && status === 'failed'
    && !!finalizationResponse && typeof finalizationResponse === 'object' && !Array.isArray(finalizationResponse)
  const reviewContinuation = reviewContinuationCode(errorCode) && (reviewContinuationNoWrite({ behavior, status, action, outcome,
    head_sha: headSha, review_id: row.review_id, review_comments: row.review_comments, receipts: row.receipts, artifact: reviewArtifact })
    || finalizationContinuation || legacyQuotaHoldNoWrite({ id, source, behavior, status, action, outcome, error, diagnostic, error_code: errorCode, expected_head: expectedHead,
      head_sha: headSha, review_id: row.review_id, review_comments: row.review_comments, receipts: row.receipts, artifact: reviewArtifact }))
  if (reviewContinuationCode(errorCode) && (!reviewContinuation || errorCode === 'review_continuation_required' && !checkpoint)) {
    const managedLegacyReview = behavior === 'pr_review' && source === 'poise:review-new-prs'
      || behavior === 'pr_approve' && source === 'poise:approve-prs'
    const release = managedLegacyReview && status === 'failed' && actor && expectedHead && resourcesSettledAt
      && resourceOwnership?.version === 2
      && resourceReleaseProven({ resources_settled_at: resourcesSettledAt, resource_ownership: resourceOwnership, artifact }, true)
      ? Object.freeze({ actor, expectedHead, settledAt: resourcesSettledAt }) : undefined
    throw new ReviewContinuationEvidenceError(index, release)
  }
  const incompleteReview = (behavior === 'pr_review' || behavior === 'pr_approve') && headSha === expectedHead
    && (status === 'failed' && action === null && errorCode === 'review_incomplete'
      || status === 'completed' && (action === 'requested_changes' || action === 'reviewed_clean')
        && headSha !== null && Number.isSafeInteger(row.review_id) && Number(row.review_id) > 0
        && (reviewArtifact?.review_response as Record<string, unknown> | undefined)?.coverage === 'incomplete')
  if (artifact !== null && typeof artifact === 'object' && 'failed_source' in artifact) {
    if (behavior !== 'implement_issue' || source !== 'poise:behavior-chain') throw new Error('failed source lacks its managed implementation')
    parseFailedSource(artifact.failed_source)
  }
  if (nativeAction && artifact !== null) {
    const value = artifact as Record<string, unknown>
    if (!['preparing_native_action', 'performing_native_action', 'received_native_action'].includes(String(value.phase))
      || typeof value.request_sha !== 'string' || !/^[0-9a-f]{64}$/.test(value.request_sha)
      || Object.keys(value).some(key => !['phase', 'request_sha', 'response_sha', 'resolution_progress'].includes(key))
      || value.response_sha !== undefined && (value.phase !== 'received_native_action'
        || typeof value.response_sha !== 'string' || !/^[0-9a-f]{64}$/.test(value.response_sha))) {
      throw new Error(`agent-interface log row ${index} has an invalid native action receipt`)
    }
    if (value.resolution_progress !== undefined) {
      const progress = parseResolutionProgress(value.resolution_progress)
      if (behavior !== 'native_action' || value.phase === 'preparing_native_action'
        || value.phase === 'received_native_action' && progress.pending !== null) {
        throw new Error(`agent-interface log row ${index} has contradictory native resolution progress`)
      }
    }
  }
  if (resourceReleaseContradicted({ resources_settled_at: resourcesSettledAt, artifact, resource_ownership: resourceOwnership })) {
    throw new Error(`agent-interface log row ${index} has contradictory resource-release evidence`)
  }
  // A native correlation fence is not a review superseded by another head.
  // Only its exact no-provider/no-publication shape can release ownership.
  const closedFence = source === 'poise:behavior-chain' && (atomicWork || managedReview)
    && resourceOwnership === null
    && status === 'superseded' && outcome === 'target_closed' && action === 'not_started' && errorCode === 'target_closed'
    && !error && headSha === null && !!completedAt && Number.isFinite(Date.parse(completedAt))
    && !!resourcesSettledAt && Number.isFinite(Date.parse(resourcesSettledAt)) && Date.parse(resourcesSettledAt) >= Date.parse(completedAt)
    && row.runner == null && row.review_id == null && row.review_comments == null && row.receipts == null && row.response == null
    && artifact !== null && typeof artifact === 'object' && !Array.isArray(artifact)
    && (artifact as Record<string, unknown>).phase === 'admission_fenced' && Object.keys(artifact).length === 1
  // A retired first implementation ran before the seed closed but never
  // crossed publication. Unlike the admission fence it owns real resources,
  // so normal release checks still apply; contradiction is rejected above.
  const retiredArtifact = artifact !== null && typeof artifact === 'object' && !Array.isArray(artifact)
    ? artifact as Record<string, unknown> : null
  const retiredFence = source === 'poise:behavior-chain' && behavior === 'implement_issue'
    && resourceOwnership !== null
    && status === 'superseded' && outcome === 'target_closed' && action === 'not_started' && errorCode === 'target_closed'
    && !error && headSha === null && expectedHead === null && !!completedAt && Number.isFinite(Date.parse(completedAt))
    && !!resourcesSettledAt && Number.isFinite(Date.parse(resourcesSettledAt)) && Date.parse(resourcesSettledAt) >= Date.parse(completedAt)
    && row.runner == null && row.review_id == null && row.review_comments == null && row.receipts == null
    && retiredArtifact !== null && ['preparing', 'prepared', 'executing'].includes(String(retiredArtifact.phase))
    && (retiredArtifact.retirement as Record<string, unknown> | undefined)?.cause === 'target_closed'
    && retiredArtifact.plan_sha == null && retiredArtifact.publication_head == null
    && retiredArtifact.publication == null && retiredArtifact.result == null
    && retiredArtifact.replies_started == null && retiredArtifact.resource_error == null
  const closedIssueReview = issueReview && source?.startsWith('poise:') && errorCode === 'review_target_closed'
    && headSha === null && expectedHead === null && row.review_id == null && row.review_comments == null && row.receipts == null
    && (artifact === null ? source !== 'poise:behavior-chain' : (artifact as Record<string, unknown>).phase === 'reviewing'
      && !(artifact as Record<string, unknown>).plan_sha)
  const repairQueueBlocked = outcome === 'repair_queue_blocked' && behavior === 'repair_pr' && action === 'not_started'
    && status === 'completed' && headSha === null && row.review_id == null && row.receipts == null
  if (!LOG_CALL_ID.test(id)
    || (prId !== null && !LOG_PR_ID.test(prId))
    || (repo !== null && !LOG_REPO.test(repo))
    || (actor !== null
      && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?$/.test(actor))
    || !Number.isFinite(Date.parse(startedAt))
    || (startedAtPrecise !== null && !Number.isFinite(Date.parse(startedAtPrecise)))
    || (completedAt !== null && !Number.isFinite(Date.parse(completedAt)))
    || !['clean', 'changes_requested', 'approved', 'incomplete', 'superseded', 'preflight_failed', 'commented', 'published', 'no_changes', 'prerequisite_wait', 'repair_queue_blocked', 'target_closed', 'native_action', null].includes(outcome)
    || (outcome === 'incomplete' && !incompleteReview && !reviewContinuation)
    || (outcome === 'target_closed' && !closedFence && !retiredFence)
    || (headSha !== null && !/^[0-9a-f]{40}$/.test(headSha))
    || (expectedHead !== null && !/^[0-9a-f]{40}$/.test(expectedHead))
    || !['reviewed_clean', 'requested_changes', 'approved', 'not_started', 'commented', 'published', 'no_changes', 'native_action', null].includes(action)
    || (action === 'native_action' || outcome === 'native_action') && (!nativeAction || action !== 'native_action'
      || outcome !== 'native_action' || status !== 'completed' || !(artifact as Record<string, unknown> | null)?.response_sha)
    || ((action === 'published' || action === 'no_changes' || outcome === 'published' || outcome === 'no_changes') && !atomicWork)
    || (outcome === 'prerequisite_wait' && (behavior !== 'implement_issue' || action !== 'not_started' || status !== 'completed'))
    || (outcome === 'repair_queue_blocked' && !repairQueueBlocked)
    || ((action === 'commented' || outcome === 'commented') && !issueReview)
    || ((action === 'not_started' || outcome === 'preflight_failed') && !preflightFailed && !closedFence && !retiredFence
      && !reviewContinuation && outcome !== 'prerequisite_wait' && !repairQueueBlocked)
    || (source !== null && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(source))
    || (correlationId !== null && !LOG_CORRELATION_ID.test(correlationId))) {
    throw new Error(`agent-interface log row ${index} violates the schema`)
  }
  const runner = optionalString('runner')
  if (runner !== null && runner !== 'external') {
    throw new Error(`agent-interface log row ${index} has invalid runner`)
  }
  // A Chat turn is a Caller row without a Caller process: it is exempt from
  // the review provenance rules only when it is exactly the well-formed
  // externally recorded shape (runner, behavior and source all agree).
  const externalChatTurn = runner === 'external' && behavior === 'chat' && source === 'poise:chat'
  if (externalChatTurn) {
    if (!sessionId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId)) {
      throw new Error(`agent-interface log row ${index} is a chat turn without a session`)
    }
    if (status === 'failed' && !error) {
      throw new Error(`agent-interface log row ${index} has no terminal error`)
    }
  } else if (runner === 'external') {
    throw new Error(`agent-interface log row ${index} is externally recorded but not a chat turn`)
  }
  if (source?.startsWith('poise:') && !externalChatTurn) {
    if (!actor || (!expectedHead && !issueReview && behavior !== 'implement_issue') || !correlationId || !behavior
      || !repo || !/^[^/\s]+\/[^/\s]+$/.test(repo) || !prId) {
      throw new Error(`agent-interface log row ${index} has incomplete Poise provenance`)
    }
    if (status === 'completed' && (!completedAt || !action || !outcome || (!headSha && !issueReview && !repairQueueBlocked
      && !(atomicWork && (outcome === 'no_changes' || outcome === 'prerequisite_wait'))))) {
      throw new Error(`agent-interface log row ${index} has incomplete terminal outcome`)
    }
    if (status === 'failed' && !error) {
      throw new Error(`agent-interface log row ${index} has no terminal error`)
    }
    if (status === 'superseded' && !closedFence && !retiredFence
      && (!completedAt || outcome !== 'superseded' || !headSha && !closedIssueReview || action !== null)) {
      throw new Error(`agent-interface log row ${index} has incomplete superseded outcome`)
    }
  }
  return {
    id,
    pr_id: prId,
    repo,
    actor,
    model: requiredString('model'),
    behavior,
    session_id: sessionId,
    prompt: requiredString('prompt'),
    started_at: startedAt,
    started_at_precise: startedAtPrecise,
    completed_at: completedAt,
    time_elapsed: requiredString('time_elapsed'),
    status,
    progress: parseProgress(row.progress),
    outcome: outcome as LogEntry['outcome'],
    head_sha: headSha,
    expected_head: expectedHead,
    source,
    correlation_id: correlationId,
    action: action as LogEntry['action'],
    response: optionalString('response'),
    error,
    error_code: errorCode,
    diagnostic,
    review_policy: optionalString('review_policy'),
    recovery_model: optionalString('recovery_model'),
    review_id: Number.isSafeInteger(row.review_id) && Number(row.review_id) > 0 ? Number(row.review_id) : null,
    review_comments: Number.isSafeInteger(row.review_comments) && Number(row.review_comments) >= 0 ? Number(row.review_comments) : null,
    receipts: parseReceipts(row.receipts),
    ...(artifact === null ? {} : { artifact: artifact as Record<string, unknown> }),
    ...(resourcesSettledAt === null ? {} : { resources_settled_at: resourcesSettledAt }),
    ...(resourceOwnership === null ? {} : { resource_ownership: resourceOwnership }),
    ...(resourceGuard === null ? {} : { resource_guard: resourceGuard }),
    ...(row.issue_revision === null || row.issue_revision === undefined ? {} : { issue_revision: optionalString('issue_revision') }),
    runner: runner as LogEntry['runner'],
  }
}

/** Apply one consumer's scope to a shared snapshot without rereading the CLI. */
export function scopedAgentLogs(snapshot: AgentLogSnapshot, identity?: AgentLogIdentity): LogEntry[] {
  const exact = identity?.id
    ? snapshot.entries.find((row) => row.id === identity.id!.toLowerCase())
    : undefined
  const scoped = identity ? snapshot.entries.filter((entry) => {
    const values: AgentLogIdentity = {
      id: entry.id, correlationId: entry.correlation_id, repo: entry.repo,
      prId: entry.pr_id, behavior: entry.behavior, sessionId: entry.session_id,
    }
    return Object.entries(identity).every(([field, expected]) => {
      if (!expected) return true
      const actual = values[field as keyof AgentLogIdentity]
      if (!actual) return false
      return field === 'id' || field === 'repo'
        ? actual.toLowerCase() === expected.toLowerCase()
        : actual === expected
    })
  }) : []
  const rejected = snapshot.quarantined.find((row) => {
    if (!identity) return true
    if (exact) {
      // A verified exact-ID result does not infer absence from the rest of
      // the feed. Conflicting duplicates still invalidate that result.
      return sameLogIdentity(row, identity)
        || sameLogIdentity(row, { id: exact.id, correlationId: exact.correlation_id })
    }
    if (scoped.some((entry) => sameLogIdentity(row, { id: entry.id, correlationId: entry.correlation_id }))) return true
    return quarantinedLogMayMatch(row, identity)
  })
  if (rejected) throw new Error(rejected.error)
  return snapshot.entries
}

// Decode one whole-log read. Caller prints oldest-first; the snapshot is
// newest-first so callers never carry the convention. Unfrozen: freezing
// happens on the main thread, since a worker's freeze does not survive the
// trip back.
export function parseAgentLogStdout(stdout: string, source: string): AgentLogSnapshot {
  const trimmed = stdout.trim()
  if (!trimmed) throw new Error(`${source} returned empty output`)
  let list: unknown
  try { list = JSON.parse(trimmed) }
  catch (error) {
    throw new Error(`${source} returned invalid JSON`, { cause: error })
  }
  if (!Array.isArray(list)) throw new Error(`${source} returned non-array JSON`)
  return parseAgentLogList(list)
}

export function parseAgentLogList(list: unknown[]): AgentLogSnapshot {
  const entries: LogEntry[] = []
  const quarantined: QuarantinedAgentLog[] = []
  list.forEach((value, index) => {
    const parsed = parseAgentLogRow(value, index)
    if ('entry' in parsed) entries.push(parsed.entry)
    else quarantined.push(parsed.quarantined)
  })
  return { entries: entries.reverse(), quarantined }
}

/** One whole-history row, parsed as parseAgentLogList parses the row at
 *  `index`: a valid entry, or its quarantine record. Only a quarantine record
 *  depends on the index. */
export function parseAgentLogRow(value: unknown, index: number): { entry: LogEntry } | { quarantined: QuarantinedAgentLog } {
  try { return { entry: validateLogEntry(value, index) } }
  catch (error) { return { quarantined: quarantineLogEntry(value, index, error) } }
}

// Decode one bounded history page. Strict envelope: a bare row array is a
// whole-log read, never a page, so it fails loud instead of silently ending
// the walk early. Total counts all matching rows without loading them.
export function parseAgentLogPage(stdout: string, source: string): AgentLogSnapshot & { nextCursor: string | null, total: number } {
  const trimmed = stdout.trim()
  if (!trimmed) throw new Error(`${source} returned empty output`)
  let page: unknown
  try { page = JSON.parse(trimmed) }
  catch (error) {
    throw new Error(`${source} returned invalid JSON`, { cause: error })
  }
  const envelope = page !== null && typeof page === 'object' && !Array.isArray(page)
    ? page as Record<string, unknown>
    : null
  const rows = envelope?.rows
  const nextCursor = envelope?.nextCursor ?? null
  const total = envelope?.total
  if (!envelope || !Array.isArray(rows) || !(nextCursor === null || typeof nextCursor === 'string')
    || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
    throw new Error(`${source} returned an invalid page`)
  }
  return { ...parseAgentLogList(rows), nextCursor, total }
}

// Co-waiters alias one snapshot; freezing makes misuse fail loud.
export function freezeAgentLogSnapshot(snapshot: AgentLogSnapshot): AgentLogSnapshot {
  for (const row of snapshot.entries) Object.freeze(row)
  for (const row of snapshot.quarantined) {
    if (row.resourceRelease) Object.freeze(row.resourceRelease)
    Object.freeze(row)
  }
  Object.freeze(snapshot.entries)
  Object.freeze(snapshot.quarantined)
  return Object.freeze(snapshot)
}
