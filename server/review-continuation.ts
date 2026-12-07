import type { LogEntry } from './agent-log-parse'

export const DEFAULT_PR_REVIEW_CAP = 3

export function reviewRoundArgs(completed: number, cap: number): string[] {
  const round = Math.min(completed + 1, cap)
  return ['--review-round', String(round), '--review-cap', String(cap), ...(round === cap ? ['--review-cap-reached'] : [])]
}

export interface ReviewCheckpoint {
  root_call: string
  basis: string
  generation: number
  unit: number
  required_units: number
  attempts: number
  spent_ms: number
  allowance_ms: number
  last_progress_at: number
  progress_call: string
}

const callId = /^[a-f0-9]{32}$/
const digest = /^[a-f0-9]{64}$/

export interface HeldReviewInputProbe {
  root: string, last_call: string, generation: number, actor: string, behavior: 'pr_review' | 'pr_approve',
  repository: string, number: string, head: string, model: string, slot: string, source: string, basis: string,
  changed: boolean, old_input_sha: string, input_sha: string, basis_available: boolean
}

/** A compact per-Call snapshot. The mutable root and the retained source
 * evidence remain Caller-owned. */
export function parseReviewCheckpoint(artifact: Record<string, unknown> | null | undefined): ReviewCheckpoint | null {
  if (artifact?.review_checkpoint === undefined) return null
  const value = artifact.review_checkpoint as ReviewCheckpoint | null
  const link = artifact.review_resume as Pick<ReviewCheckpoint, 'root_call' | 'basis' | 'generation'> | undefined
  if (!value || !link || Object.keys(value).length !== 10 || typeof value.root_call !== 'string' || !callId.test(value.root_call)
    || typeof value.progress_call !== 'string' || !callId.test(value.progress_call)
    || typeof value.basis !== 'string' || !digest.test(value.basis)
    || ![value.generation, value.required_units, value.attempts, value.allowance_ms, value.last_progress_at]
      .every(number => Number.isSafeInteger(number) && number > 0)
    || ![value.unit, value.spent_ms].every(number => Number.isSafeInteger(number) && number >= 0)
    || value.unit > value.required_units || value.required_units > 257
    || value.root_call !== link.root_call || value.basis !== link.basis || value.generation !== link.generation) {
    throw new Error('review checkpoint conflicts with its Caller claim')
  }
  return value
}

type LegacyReviewResult = Pick<LogEntry, 'id' | 'source' | 'behavior' | 'status' | 'error'
  | 'error_code' | 'expected_head' | 'head_sha' | 'artifact' | 'diagnostic'>
  & { action: string | null, outcome: string | null, review_id?: unknown, review_comments?: unknown, receipts?: unknown }

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function legacyReviewBeforePublication(call: LegacyReviewResult): boolean {
  return (call.behavior === 'pr_review' && call.source === 'poise:review-new-prs'
      || call.behavior === 'pr_approve' && call.source === 'poise:approve-prs')
    && call.status === 'failed' && call.action === 'not_started' && (call.outcome === 'incomplete' || call.outcome === 'preflight_failed')
    && call.head_sha == null && call.review_id == null && call.review_comments == null && call.receipts == null
    && call.artifact?.phase === 'reviewing' && call.artifact.github_failure == null && call.artifact.review_reconciliation == null
}

function savedLegacyFinalization(call: LegacyReviewResult, phase: 'finalizing' | 'held'): ReviewCheckpoint | null {
  if (!legacyReviewBeforePublication(call)) return null
  const checkpoint = parseReviewCheckpoint(call.artifact)
  const link = record(call.artifact?.review_resume)
  const progress = record(call.artifact?.review_progress)
  const finalization = record(progress?.finalization)
  const verdict = record(call.artifact?.review_response)
  if (checkpoint?.root_call !== call.id || progress?.phase !== phase || progress.last_call !== call.id
    || progress.generation !== checkpoint.generation || progress.basis !== checkpoint.basis
    || progress.publisher || !finalization || (finalization.step !== 'remap' && finalization.step !== 'ready')
    || finalization.call !== call.id || typeof link?.slot !== 'string' || finalization.slot !== link.slot
    || finalization.followup || !verdict || verdict.head_sha !== call.expected_head) return null
  return checkpoint
}

/** Older Caller versions saved a ready approval but emitted an untyped packet
 * exception. The original slot and verdict are still verified by Caller. */
export function legacyPacketFinalization(call: LogEntry): ReviewCheckpoint | null {
  if (call.error_code != null || call.outcome !== 'preflight_failed'
    || call.diagnostic?.operation !== 'agent_interface.atoms.packet' || call.diagnostic.phase !== 'preparing_packet') return null
  return savedLegacyFinalization(call, 'finalizing')
}

/** Old packet quota holds can be retired on a different live head. The
 * original result only proves the old run never reached publication. */
export function legacyQuotaHoldNoWrite(call: LegacyReviewResult): boolean {
  if (call.error_code !== 'review_continuation_held' || call.outcome !== 'incomplete' || !legacyReviewBeforePublication(call)
    || call.diagnostic?.operation !== 'provider.review' || call.diagnostic.phase !== 'preparing_packet'
    || call.diagnostic.outcome !== 'held' || call.diagnostic.context.submission === 'uncertain') return false
  const rest = /^error: GitHub 403 rate-limit: \{[^\n]*['"]x-ratelimit-resource['"]:\s*['"]core['"][^\n]*['"]x-ratelimit-remaining['"]:\s*['"]0['"]/.test(call.error)
  const graphql = /^error: \[\{['"]type['"]:\s*['"]RATE_LIMIT['"][^\n]*['"]code['"]:\s*['"]graphql_rate_limit['"]/.test(call.error)
  if (!rest && !graphql) return false
  if (call.artifact?.review_response != null) return savedLegacyFinalization(call, 'held') !== null
  const progress = record(call.artifact?.review_progress)
  return !progress?.finalization && !progress?.publisher
}

export function reviewContinuationCode(code: string | null | undefined): boolean {
  return code === 'review_continuation_required' || code === 'review_continuation_held'
}

export function reviewContinuationNoWrite(call: { behavior: unknown, status: unknown, action: unknown, outcome: unknown,
  head_sha: unknown, review_id?: unknown, review_comments?: unknown, receipts?: unknown, artifact?: Record<string, unknown> | null }): boolean {
  return (call.behavior === 'pr_review' || call.behavior === 'pr_approve') && call.status === 'failed'
    && call.action === 'not_started' && (call.outcome === 'incomplete' || call.outcome === 'preflight_failed')
    && call.head_sha == null && call.review_id == null && call.review_comments == null && call.receipts == null
    && call.artifact?.phase === 'reviewing' && call.artifact.review_response == null
}

/** A checkpoint written before a worker died is usable only after Caller
 * proves the failed Call never reached the submission reservation. */
export function yieldedReview(call: LogEntry): ReviewCheckpoint | null {
  if (!reviewContinuationNoWrite(call)
    || (call.error_code !== 'review_continuation_required' && call.error_code !== 'interrupted')) return null
  const checkpoint = parseReviewCheckpoint(call.artifact)
  if (call.error_code === 'interrupted' && checkpoint?.progress_call !== call.id) return null
  return checkpoint
}

/** A checkpoint whose analysis finished but whose finalization was interrupted
 * by a transient failure. Unlike yieldedReview, the retained response is
 * required: resuming reuses the analysis instead of repeating it. The Caller
 * verdict already rules out uncertain writes (those hold instead), and calls
 * without a retained response keep the analysis path, so the two shapes are
 * disjoint. */
export function yieldedFinalization(call: LogEntry): ReviewCheckpoint | null {
  if (call.error_code !== 'review_continuation_required') return null
  if (call.behavior !== 'pr_review' && call.behavior !== 'pr_approve') return null
  if (call.status !== 'failed') return null
  const response = call.artifact?.review_response
  if (!response || typeof response !== 'object' || Array.isArray(response)) return null
  return parseReviewCheckpoint(call.artifact)
}

export function reviewFinalizationQuotaReset(artifact: Record<string, unknown> | null | undefined, now = Date.now()): number | null {
  const reset = artifact?.review_finalization_quota_reset_at
  return typeof reset === 'number' && Number.isSafeInteger(reset)
    && reset > 0 && reset <= now + 86_400_000 ? reset : null
}

export function resumeReviewArgument(checkpoint: ReviewCheckpoint): string {
  return `${checkpoint.root_call}:${checkpoint.generation}`
}

export function reviewContinuationArgs(slot: string, checkpoint?: ReviewCheckpoint): string[] {
  return ['--review-slot', slot, '--review-units-per-call', '6',
    ...(checkpoint ? ['--resume-review', resumeReviewArgument(checkpoint)] : [])]
}
