import { webhookEnvironment } from './github-webhook-env'
import { closedPullWebhookPending, heldClosedPullWebhookIds, latestPullWebhookSequence, webhookDeliverySequence } from './github-webhook-store'
import { reserveApprovalDiscovery } from './quota-risk'
import { diagnosticIdentity, withNoticeDiagnosticIdentity } from './logging-context'
import { diagnostic, diagnosticFailure, loggingWorkspace } from './logging'
import { callerDiagnostic } from '../gateway/src/diagnostics/sources'
import { parseAgentLogList } from './agent-log-parse'
import { parseProcessDiagnostic } from './process-diagnostic'
import { captureBehaviorAdmission, captureBehaviorOutcome, behaviorLedgerHeartbeat } from './behavior-ledger'
import type { LedgerReference } from './behavior-ledger-contract'
import { behaviorChainForPull, behaviorChainJournal, behaviorChainOwner, behaviorChainOwnsRepository } from './behavior-chain-journal'
import { readBehaviorResourceAdmission, type BehaviorResourceBudget, type BehaviorResourceReservation } from './behavior-resources'
import { advanceBehaviorCutover, behaviorAdmissionDraining, behaviorCutoverBlockers } from './behavior-cutover'
import { BehaviorChainRuntime } from './behavior-chain-runtime'
import { nativeChainOperations } from './behavior-chain-native'
import { implementationReportAdmission, recoverReportedRepair, repairReportImplementationFence, repairReportReviewScope, reportRepairExhaustion, reportLegacyReviewTimeout, repairReportRepositories, waitForImplementationRechecks } from './behavior-chain-report'
import { resourceReleaseProven } from './behavior-resource-receipt'
import { invalidateNativeCleanup, nativeCleanupSupport, nativeReviewContinuationSupported, requireNativeCleanup } from './native-cleanup-support'
import { callReviewResponse } from './review-response'
import { reviewClearanceConfigured, runReviewClearance } from './review-clearance'
import { CHANGED_BEFORE_SUBMISSION, DEFAULT_PR_REVIEW_CAP, legacyPacketFinalization, legacyQuotaHoldNoWrite, refusedAfterOutage, reviewRoundArgs, reviewContinuationArgs, reviewContinuationCode, reviewContinuationNoWrite, reviewFinalizationQuotaReset, SAVED_REVIEW_REFUSAL, stoppedReviewCall, yieldedFinalization, yieldedReview, type ReviewCheckpoint } from './review-continuation'
import { requestHeldReviewInput } from './held-review-probe'
import { chainBasis, type ChainBehavior } from './behavior-chain-store'
import { addReviewBasis } from './behavior-chain-review-basis'
import { prepareModelClis } from './provider-clis'
import { BehaviorDeadline } from './behavior-deadline'
import { startDirectBehaviorRun, finishDirectBehaviorRun, discardDirectBehaviorRun, reapAbandonedDirectBehaviorRuns } from './behavior-metrics'
import { CLI_UPDATE_TIMEOUT_MS } from '../scripts/provider-cli-updates.mjs'
import { releaseBackgroundPaused, releaseReplacementPending, releaseSwitchPending, trackReleaseBackground } from './release-background'
import { CallerReceiptStoreError } from './service/caller-calls'
// Server-side behavior runtime. Lives with the Poise HTTP server
// so the toggle keeps working when the browser tab is closed,
// reloaded, or backgrounded — none of which the original
// browser-side runtime survived.
//
// Mirrors the browser's wall-clock-aligned ticker (see src/config.ts
// `startRefreshTicker`) but in Node. On every tick, each enabled
// behavior runs its check; the seen ledger lives in SQLite so claims are
// atomic across overlapping ticks and multiple server processes.
//
// Behavior preferences are global; each ready account has its own datastore scope.
// Repository-qualified targets preserve the existing durable launch ledger;
// snapshots and process locks are isolated by organization.

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { mkdir } from 'node:fs/promises'
import { MessageChannel } from 'node:worker_threads'
import { isDeepStrictEqual } from 'node:util'
import { ISSUE_REVIEW_BEHAVIOR, fetchAgentLogSnapshot, quarantinedLogMayMatch, type LogEntry } from './agent'
import { claudeAuth, ClaudeAuthReadinessError } from './claude-auth'
import { REVIEW_POLICY, needsClaude, randomDrawStillValid, reviewChoice, reviewPanel, type ReviewPanel, type ReviewPlace } from './review-model'
import { type Catalog, type ReviewerSlot, MODEL_SLOTS, REVIEWER_SLOTS, isPlaceModel, loadCatalog, loadedCatalog, resolveSlots, resolvePlace, seededRandom } from './models'
import {
  db,
  claimPrOperationOwned,
  claimSeenOwned,
  claimSeenOwnedAs,
  clearSeenExceptLaunched,
  clearUnreadableBehaviorLaunchOwned,
  completeBehaviorLaunchOwned,
  completeFailedBehaviorReplay,
  completeIssueReviewLaunchOwned,
  countBehaviorDeadLetters,
  countReviewRounds,
  hasExpiredPreLaunchClaim,
  completeSeenOwned,
  getFailedBehaviorLaunch,
  getMeta as databaseGetMeta,
  hasSeen,
  latestApprovalBasisLaunch,
  latestCompletedChangeRequestLaunch,
  linkBehaviorLaunchCallOwned,
  listBehaviorLaunchClaims as databaseListBehaviorLaunchClaims,
  listBehaviorDeadLetters as databaseListBehaviorDeadLetters,
  listBehaviorIncidents as databaseListBehaviorIncidents,
  listSeenTargets,
  listSnapshotOnlySeen,
  markBehaviorLaunchIntentOwned,
  recordBehaviorDeadLetter as databaseRecordBehaviorDeadLetter,
  quarantineBehaviorLaunchOwned,
  retireBehaviorDeadLetter,
  retireBehaviorDeadLettersForClosedPrs,
  reconcileBehaviorDeadLetters,
  releaseBehaviorReplay,
  replayReservationActive,
  reserveBehaviorReplay,
  retireBehaviorDeadLettersForTarget,
  recordSeen,
  releaseQuarantinedReviewSlotOwned,
  releaseSeen,
  releaseSeenOwned,
  releaseFailedBehaviorLaunch,
  releasePrOperationOwned,
  renewSeenOwned,
  renewPrOperationOwned,
  setBehaviorLaunchErrorOwned,
  setMeta as databaseSetMeta,
  writeObservation,
  type BehaviorAgentLaunch,
  type BehaviorLaunchClaim,
  type CompletedApprovalBasisLaunch,
  type DeadLetterReconcileResult,
} from './db'
import { cachedStatement, prefixRange } from './statements'
import { HttpError } from './http'
import { eventLoopDelayStats, type EventLoopDelayStats } from './event-loop-delay'
import { behaviorErrorMessage, behaviorIncidentDiagnostics, REVIEW_BUDGET_STOPPED } from './behavior-diagnostics'
import { classifyBehaviorDiagnostic, diagnosticClassification, isRepoAccessDenied, isTimeoutCause, rateLimitRetryAtMs, type DiagnosticClassification, type DiagnosticOptions } from '../src/behavior-failure-cause'
import { recoverLegacyDatastore } from './legacy-datastore-recovery'
import { DATASTORE_MAX_AGE_SECONDS, datastoreFreshnessByOrganization, initialDatastoreFreshness, openStaleMirrors, recordStaleMirrorBlock, runDatastoreHealth, staleDatastoreFailure, staleMirrorMessage, type DatastoreFreshness, type StaleDatastoreError } from './datastore-health'
import { resolveReviewCheckout, reviewPrRef } from './review-checkout'
import { claudeSubscriptionEnvironment, isAbortError, processFailureEvidence, runFile, runningCallerLaunches, spawnDetached } from './process'
import { CheckSemaphore, DEFAULT_CHECK_SLOT_CAP, checkSlotsBusyError, type CheckSlotStats } from './check-semaphore'
import { ProcessLockError, withProcessLock } from './process-lock'
import { agentInterfaceRoot } from '../scripts/caller.mjs'
import { agentAccount, getSettings, getBehaviorChainSettings, getModelSettings, requireAgentAccount, BEHAVIOR_CHAIN_INTEGRITY_HOLD_KEY } from './settings'
import { prAccounts, prAccountsMatch, prReviewer } from './pr-accounts'
import { getOrganizations, organizationAccounts, readyOrganizations, organizationArgs, type Organization } from './organizations'
import { organizationDatastorePath, readDatastoreView } from './datastore-reader'
import { behaviorHeld, providerFailure, providerRecovered, providerSignInRejected, providerSignInVerified } from './alerts/producers'
import { retireClearedBehaviorAlerts } from './alerts/notices'
import { consumeProviderRecovery, providerRecoveryAvailable, providerSignInFailure, recordCodexReviewSuccess, recordProviderRecovery } from './accounts/logins'
import { getWorkerCapacity, type WorkerCapacity } from './worker-capacity'

const DATASTORE = 'github-datastore'
const GH_INTERFACE = 'github-interface'
const AGENT_INTERFACE = 'agent-interface'
const LEGACY_REVIEW_SNAPSHOT_TARGET = '__snapshot_v2__'
const REVIEW_SNAPSHOT_TARGET = '__snapshot_v3__'
/** Sync age past this fails the datastore freshness gate. */
export { DATASTORE_MAX_AGE_SECONDS } from './datastore-health'
const SHA_PATTERN = /^[0-9a-f]{40}$/
const GITHUB_USERNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?$/

// The account is captured for an entire asynchronous operation: datastore reads,
// runtime state, process locks and callbacks must agree on the same owner.
const behaviorOrganization = new AsyncLocalStorage<Organization | null>()

// One shared open-PR listing per organization per tick: every PR behavior
// reads the same health + view pair instead of listing the same PRs five
// times. Dropped when the tick ends, so the 120 s freshness contract holds.
const sharedPrListing = new AsyncLocalStorage<{ promise: Promise<DatastorePr[]> | null, author: string }>()

function currentOrganization(): Organization | null {
  const scoped = behaviorOrganization.getStore()
  if (scoped !== undefined) return scoped
  const organizations = getOrganizations()
  return organizations.find((org) => !org.managed) ?? organizations[0] ?? null
}

function reviewInputHintEnvironment(): NodeJS.ProcessEnv {
  const org = currentOrganization()
  return { ...webhookEnvironment(), ...(org ? { AGENT_INTERFACE_REVIEW_HINT_DB: organizationDatastorePath(org) } : {}) }
}

export function withBehaviorOrganization<T>(orgLogin: string | undefined, operation: () => T): T {
  const org = orgLogin === undefined
    ? currentOrganization()
    : getOrganizations().find((candidate) => candidate.login.toLowerCase() === orgLogin.toLowerCase())
  if (orgLogin !== undefined && !org) throw new HttpError(404, 'GitHub account is not configured')
  return behaviorOrganization.run(org ?? null, operation)
}

function organizationOwns(repoOrTarget: string): boolean {
  const org = currentOrganization()
  return !org || repoOrTarget.split('/')[0].toLowerCase() === org.login.toLowerCase()
}

function isGlobalPreference(key: string): boolean {
  if (/^behavior_(?:implement_issues|repair_prs)_paused_(?:until|by)$/.test(key)) return true
  return /^behavior_(?:review_new_prs|approve_prs|resolve_unblocking|merge_prs|rerun_grey_ci|close_old_prs|review_new_issues|implement_issues|repair_prs)_(?:enabled|setting|reviewers|review_cap|scratchpad|days)$/.test(key)
    || /^behavior_review_new_issues_(?:repos|authors|slot_since)$/.test(key)
    || /^behavior_(?:review_new_prs|approve_prs|resolve_unblocking|merge_prs|rerun_grey_ci|close_old_prs)_skip_repos$/.test(key)
}

function scopedMetaKey(key: string): string {
  const org = currentOrganization()
  return org?.managed && key.startsWith('behavior_') && !isGlobalPreference(key)
    ? `org:${org.login.toLowerCase()}:${key}` : key
}

function globalPreference(key: string): string | null {
  const existing = databaseGetMeta(key)
  if (existing !== null) return existing
  const organizations = organizationAccounts()
  // Legacy preferences, including unset defaults, remain authoritative. A
  // managed-only installation adopts its old preferences once, independently
  // of which account happens to make the first settings request.
  if (organizations.some((org) => !org.managed)) return null
  const values = organizations.map((org) => databaseGetMeta(`org:${org.login.toLowerCase()}:${key}`))
    .filter((value): value is string => value !== null)
  if (values.length === 0) return null
  let value = values[0]
  if (key === 'behavior_review_new_issues_repos') {
    const repositories = new Map<string, IssueRepository>()
    for (const raw of values) {
      try {
        const entries = JSON.parse(raw)
        if (!Array.isArray(entries)) continue
        for (const entry of entries) {
          if (!entry || !isValidRepository(entry.repo) || typeof entry.since !== 'string' || !Number.isFinite(Date.parse(entry.since))) continue
          const previous = repositories.get(entry.repo.toLowerCase())
          if (!previous || Date.parse(entry.since) < Date.parse(previous.since)) repositories.set(entry.repo.toLowerCase(), entry)
        }
      } catch { /* Ignore corrupt account preferences. */ }
    }
    value = JSON.stringify([...repositories.values()].sort((a, b) => a.repo.localeCompare(b.repo)))
  }
  cachedStatement(db, 'INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)').run(key, value)
  return databaseGetMeta(key)
}

function getMeta(key: string): string | null {
  return isGlobalPreference(key) ? globalPreference(key) : databaseGetMeta(scopedMetaKey(key))
}

function setMeta(key: string, value: string): void {
  databaseSetMeta(scopedMetaKey(key), value)
}

function operationKey(key: BehaviorKey): string {
  return `${currentOrganization()?.login.toLowerCase() ?? 'legacy'}:${key}`
}

function snapshotTarget(): string {
  const org = currentOrganization()
  return org?.managed ? `${REVIEW_SNAPSHOT_TARGET}:org:${org.login.toLowerCase()}` : REVIEW_SNAPSHOT_TARGET
}

function datastoreArgs(args: string[]): string[] {
  const org = currentOrganization()
  return org ? organizationArgs(org, args) : args
}

function listBehaviorLaunchClaims(key: string): BehaviorLaunchClaim[] {
  return databaseListBehaviorLaunchClaims(key).filter((claim) => organizationOwns(claim.launchRepo ?? claim.target))
}

function listBehaviorDeadLetters(limit = 50) {
  return databaseListBehaviorDeadLetters(limit, currentOrganization()?.login)
}

function listBehaviorIncidents(limit = 50) {
  return databaseListBehaviorIncidents(limit, currentOrganization()?.login)
}

// Closure suppresses late failure evidence only until an exact open read
// restores an active incident. Match the original reviewer/request target.
function closedTargetIncidentRetired(behavior: string, target: string, correlationId: string): string | null {
  const row = cachedStatement(db, `
    SELECT dead.id FROM behavior_dead_letters AS dead
    WHERE dead.behavior = ? AND dead.target = ? AND dead.retired_at IS NOT NULL
      AND dead.resolution = 'superseded' AND json_valid(dead.resolution_evidence)
      AND json_extract(dead.resolution_evidence, '$.open') = 0
      AND json_extract(dead.resolution_evidence, '$.replacedBy') IS NULL
      AND dead.correlation_id = ?
      AND NOT EXISTS (SELECT 1 FROM behavior_dead_letters AS active
        WHERE active.behavior = dead.behavior AND active.target = dead.target AND active.retired_at IS NULL)
    ORDER BY dead.retired_at DESC LIMIT 1
  `).get(behavior, target, correlationId) as { id: string } | undefined
  return row?.id ?? null
}

// A dead letter is an incident in the Behaviors view, grouped by pull request
// or issue. A new cause alerts even while an earlier incident still stands.
function recordBehaviorDeadLetter(claim: BehaviorLaunchClaim, error: string, callId?: string | null): string {
  const retired = closedTargetIncidentRetired(claim.key, claim.target, claim.launchCorrelationId)
  if (retired) return retired
  const target = claim.launchRepo && claim.launchPr ? `${claim.launchRepo}#${claim.launchPr}` : claim.target
  const alreadyHeld = databaseListBehaviorIncidents(500)
    .some((incident) => incident.behavior === claim.key && incident.target === target)
  const id = databaseRecordBehaviorDeadLetter(claim, error, callId)
  behaviorHeld(claim.key, target, alreadyHeld, behaviorErrorMessage(error, Infinity))
  return id
}

// Same cwd hack agent.ts uses — agent-interface infers the repo from
// cwd's last two path parts when no git remote is found.
const GH_INTERFACE_CWD_ROOT = join(tmpdir(), 'poise-gh-interface')
function agentInterfaceCwd(): string {
  return agentInterfaceRoot()
}

function behaviorProcessLockPath(behavior: BehaviorKey): string {
  const configuredDb = process.env.POISE_DB
  const directory = configuredDb && configuredDb !== ':memory:'
    ? dirname(resolve(configuredDb))
    : join(homedir(), '.poise')
  const org = currentOrganization()
  const prefix = org?.managed ? `${org.login.toLowerCase()}-` : ''
  return join(directory, `.poise-${prefix}${behavior}-runtime-lock.sqlite3`)
}

const BEHAVIOR_LOCK_BUSY_MESSAGE = 'behavior operation is already running in another process'

class BehaviorProcessLockContentionError extends HttpError {
  readonly code = 'BEHAVIOR_PROCESS_LOCK_BUSY'

  constructor() {
    super(503, BEHAVIOR_LOCK_BUSY_MESSAGE)
    this.name = 'BehaviorProcessLockContentionError'
  }
}

async function withBehaviorProcessLock<T>(
  behavior: BehaviorKey,
  operation: () => Promise<T>,
): Promise<T> {
  return await withProcessLock({
    path: behaviorProcessLockPath(behavior),
    timeoutMessage: BEHAVIOR_LOCK_BUSY_MESSAGE,
    errorFactory: (message) => message === BEHAVIOR_LOCK_BUSY_MESSAGE
      ? new BehaviorProcessLockContentionError()
      : new HttpError(503, message),
    // A superseded tick abandons its wait instead of waking into a stale
    // critical section; runBehaviorCycle already skips failure recording
    // once the lifecycle is aborted.
    signal: behaviorSignal(),
  }, operation)
}

import { BEHAVIOR_KEYS, type BehaviorKey } from '../src/behavior-types'
export { BEHAVIOR_KEYS, type BehaviorKey } from '../src/behavior-types'

let behaviorAbortController: AbortController | null = null
const behaviorOperationSignal = new AsyncLocalStorage<AbortSignal>()
const behaviorOperationDeadline = new WeakMap<AbortSignal, BehaviorDeadline>()

function behaviorSignal(): AbortSignal | undefined {
  return behaviorOperationSignal.getStore() ?? behaviorAbortController?.signal
}

function behaviorAborted(): boolean {
  return behaviorSignal()?.aborted === true
}

// Shutdown or disable, as opposed to an expired operation deadline: only the
// lifecycle abort discards work the sweep already prepared.
function behaviorLifecycleAborted(): boolean {
  return behaviorAbortController?.signal.aborted === true
}

// Claiming and launching run under the lifecycle signal: an expired operation
// deadline must not discard prepared work, while shutdown or disable still
// stops everything.
function underLifecycleSignal<T>(operation: () => Promise<T>): Promise<T> {
  const lifecycle = behaviorAbortController?.signal
  return lifecycle ? behaviorOperationSignal.run(lifecycle, operation) : operation()
}

function prOperationEvaluationLeaseMs(): number {
  const signal = behaviorSignal()
  const deadline = signal && behaviorOperationDeadline.get(signal)
  // A peer can pause the shared work clock after this launch finishes its CLI
  // check. Cover the remaining whole cycle, plus the existing cleanup grace.
  return deadline
    ? deadline.remainingMs + PR_OPERATION_EVALUATION_LEASE_MS - BEHAVIOR_OPERATION_TIMEOUT_MS
    : PR_OPERATION_EVALUATION_LEASE_MS
}

async function prepareBehaviorModelClis(catalog: Catalog, identities: string[], claimId?: string,
  review?: TripBehavior): Promise<NodeJS.ProcessEnv | null> {
  const signal = behaviorSignal()
  const deadline = signal && behaviorOperationDeadline.get(signal)
  const prepare = async () => {
    // Keep the PR mutation reservation through the bounded preparation wait.
    // Failure/shutdown releases it through the existing owned-claim cleanup.
    if (claimId && !renewPrOperationOwned(claimId, prOperationEvaluationLeaseMs())) {
      throw new Error('PR operation ownership was lost before provider preparation')
    }
    let env
    try {
      env = await waitForBehavior(prepareModelClis(catalog, identities, !!review))
    } catch (error) {
      if (!review || !(error instanceof Error) || error.name !== 'ProviderCliUnavailable') throw error
      tripReviewer(review, identities[0], 'provider', undefined, error.message)
      return null
    }
    if (claimId && !renewPrOperationOwned(claimId, prOperationEvaluationLeaseMs())) {
      throw new Error('PR operation ownership was lost during provider preparation')
    }
    return env
  }
  return deadline ? deadline.prepare(prepare) : prepare()
}

async function waitForBehavior<T>(operation: T | PromiseLike<T>): Promise<T> {
  const pending = Promise.resolve(operation)
  const signal = behaviorSignal()
  if (!signal) return pending
  if (signal.aborted) throw signal.reason
  return await new Promise<T>((resolveOperation, rejectOperation) => {
    const onAbort = () => rejectOperation(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    void pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolveOperation(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        rejectOperation(error)
      },
    )
  })
}

// ── Persistence ─────────────────────────────────────────────────────────
// Enabled flags and dedupe claims survive server restarts via cache.db.
// The completed snapshot marker survives restarts so work opened during
// downtime remains eligible. Only a new/cleared ledger takes an anti-flood
// snapshot.

const META_PREFIX = 'behavior_'

function enabledKey(k: BehaviorKey): string { return META_PREFIX + k.replace(/-/g, '_') + '_enabled' }
function settingKey(k: BehaviorKey): string { return META_PREFIX + k.replace(/-/g, '_') + '_setting' }

/** Whether a behavior is switched on, here: in an account's scope, only while
 *  that account is ready. `ready` passes accounts the caller already read. */
export function isEnabled(key: BehaviorKey, ready?: readonly Organization[]): boolean {
  const org = behaviorOrganization.getStore()
  if (org && !(ready ?? readyOrganizations()).some((candidate) => candidate.login.toLowerCase() === org.login.toLowerCase()
    && candidate.datastorePath === org.datastorePath)) return false
  const saved = getMeta(enabledKey(key))
  return saved === '1' || (saved === null && (key === 'implement-issues' || key === 'repair-prs'))
}

function pausedUntilKey(k: BehaviorKey): string { return META_PREFIX + k.replace(/-/g, '_') + '_paused_until' }
function pausedByKey(k: BehaviorKey): string { return META_PREFIX + k.replace(/-/g, '_') + '_paused_by' }

export type PausedBy = 'person' | 'api'

// The stored pause, while it still holds: an ISO time in the future. An
// expired or unreadable value counts as no pause, so expiry needs no
// write and survives a restart by the wall clock alone.
export function getPausedUntil(key: BehaviorKey): string | null {
  const raw = getMeta(pausedUntilKey(key))
  if (!raw) return null
  const at = Date.parse(raw)
  if (!Number.isFinite(at) || at <= Date.now()) return null
  return new Date(at).toISOString()
}

export function getPausedBy(key: BehaviorKey): PausedBy | null {
  if (!getPausedUntil(key)) return null
  return getMeta(pausedByKey(key)) === 'person' ? 'person' : 'api'
}

// A pause holds back new launches only. It keeps `enabled` as saved,
// clears no claims, seen state or backoff, and lets agents already
// launched run to completion. Replays and explicit runs check neither
// this nor `enabled`: they are the person's own actions.
export function isPaused(key: BehaviorKey): boolean {
  return getPausedUntil(key) !== null
}

export function isRunnable(key: BehaviorKey): boolean {
  return !releaseReplacementPending() && !behaviorAdmissionDraining() && isEnabled(key) && !isPaused(key)
}

function setPersistedEnabled(key: BehaviorKey, enabled: boolean) {
  setMeta(enabledKey(key), enabled ? '1' : '0')
}

export const BEHAVIOR_RETRY_BASE_MS = 60_000
export const BEHAVIOR_RETRY_MAX_MS = 60 * 60_000
// Load timeouts retry on a short clock: the machine may be busy, but the work
// itself is unchanged. Hard failures keep the hour-long backoff.
export const BEHAVIOR_RETRY_TRANSIENT_MAX_MS = 3 * 60_000

type BehaviorFailureKind = 'operation' | 'worker'

interface PersistedBehaviorFailure {
  kind: BehaviorFailureKind
  consecutiveFailures: number
  /** When this run of failures began; a streak recorded before it was kept reads as its last failure. */
  firstFailureAtMs?: number
  lastFailureAtMs: number
  nextRetryAtMs: number
  // What failed last, so the view can say why rather than only how often.
  error?: string
  diagnostic?: DiagnosticClassification
  callId?: string
  correlationId?: string
}

function failureKey(key: BehaviorKey, target?: string): string {
  return `${META_PREFIX}${key.replace(/-/g, '_')}_failure${target ? `:${target}` : ''}`
}

function readBehaviorFailure(key: BehaviorKey, target?: string): PersistedBehaviorFailure | null {
  const raw = getMeta(failureKey(key, target))
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<PersistedBehaviorFailure>
    if ((value.kind !== 'operation' && value.kind !== 'worker')
      || !Number.isSafeInteger(value.consecutiveFailures)
      || Number(value.consecutiveFailures) < 1
      || !Number.isFinite(value.lastFailureAtMs)
      || Number(value.lastFailureAtMs) < 0
      || Number(value.lastFailureAtMs) > 8.64e15
      || !Number.isFinite(value.nextRetryAtMs)
      || Number(value.nextRetryAtMs) < 0
      || Number(value.nextRetryAtMs) > 8.64e15) return null
    const first = Number(value.firstFailureAtMs)
    return {
      kind: value.kind,
      consecutiveFailures: Math.min(Number(value.consecutiveFailures), 31),
      ...(Number.isFinite(first) && first >= 0 && first <= Number(value.lastFailureAtMs) ? { firstFailureAtMs: first } : {}),
      lastFailureAtMs: Number(value.lastFailureAtMs),
      nextRetryAtMs: Number(value.nextRetryAtMs),
      ...(typeof value.error === 'string' && value.error ? { error: value.error.slice(0, 300) } : {}),
      ...(value.diagnostic && ['error', 'warning', 'info'].includes(value.diagnostic.severity)
        && typeof value.diagnostic.code === 'string' ? { diagnostic: diagnosticClassification(value.diagnostic.code) } : {}),
      ...(typeof value.correlationId === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value.correlationId) ? { correlationId: value.correlationId } : {}),
      ...(typeof value.callId === 'string' && /^[a-f0-9]{32}$/.test(value.callId) ? { callId: value.callId } : {}),
    }
  } catch {
    return null
  }
}

export interface BehaviorFailureState {
  kind: 'operation' | 'worker'
  consecutiveFailures: number
  lastFailureAt: string
  nextRetryAt: string
  error?: string
  diagnostic?: DiagnosticClassification
  callId?: string
  correlationId?: string
}

/** Persisted failure for one behavior target, read-only for the per-PR status projection. */
export function getBehaviorFailureState(key: BehaviorKey, target: string): BehaviorFailureState | null {
  const failure = readBehaviorFailure(key, target)
  if (!failure) return null
  return {
    kind: failure.kind,
    consecutiveFailures: failure.consecutiveFailures,
    lastFailureAt: new Date(failure.lastFailureAtMs).toISOString(),
    nextRetryAt: new Date(failure.nextRetryAtMs).toISOString(),
    ...(failure.error ? { error: failure.error } : {}),
    ...(failure.diagnostic ? { diagnostic: failure.diagnostic } : {}),
    ...(failure.callId ? { callId: failure.callId } : {}),
    ...(failure.correlationId ? { correlationId: failure.correlationId } : {}),
  }
}

function recordBehaviorFailure(key: BehaviorKey, kind: 'worker', cause: unknown, target: string, options?: DiagnosticOptions & { callId?: string }): void
function recordBehaviorFailure(key: BehaviorKey, kind: 'operation', cause?: unknown, target?: string, options?: DiagnosticOptions & { callId?: string, hold?: boolean, noBackoff?: boolean, actingAccount?: string, retryAtMs?: number }): void
function recordBehaviorFailure(key: BehaviorKey, kind: BehaviorFailureKind, cause?: unknown, target?: string, options: DiagnosticOptions & { callId?: string, hold?: boolean, noBackoff?: boolean, actingAccount?: string, retryAtMs?: number } = {}): void {
  if (!isEnabled(key)) return
  const stale = staleDatastoreFailure(cause)
  if (stale) recordStaleMirrorBlock(stale, key)
  const error = cause === undefined ? undefined : behaviorErrorMessage(cause)
  if (kind === 'operation' && target !== undefined && options.hold !== false && error !== undefined
    && isSkippableBehavior(key)) {
    const repo = repoOfFailureTarget(target)
    if (repo && isRepoAccessDenied(error)) {
      // The acting account cannot read this repository at all: one held state
      // for the repository replaces this sweep's per-target failure, and the
      // PR behaviors skip the repository until the hourly recheck succeeds.
      // Callers that fan one error out to a whole batch pass hold: false:
      // their error is unattributable to any one repository.
      setMeta(failureKey(key, target), '')
      recordRepoAccessHold(repo, error, options.actingAccount ?? diagnosticIdentity(cause)?.account ?? agentAccount())
      return
    }
  }
  const previous = readBehaviorFailure(key, target)
  // A shed launch is a deferral, not a failure: the reason stays visible,
  // but the count owes no growth and the retry owes no delay.
  const consecutiveFailures = options.noBackoff ? (previous?.consecutiveFailures ?? 1)
    : Math.min((previous?.consecutiveFailures ?? 0) + 1, 31)
  const transient = kind === 'operation' && isTimeoutCause(error ?? '')
  const delayMs = Math.min(
    BEHAVIOR_RETRY_BASE_MS * (2 ** Math.min(consecutiveFailures - 1, 20)),
    transient ? BEHAVIOR_RETRY_TRANSIENT_MAX_MS : BEHAVIOR_RETRY_MAX_MS,
  )
  const now = Date.now()
  const diagnostic = stale ? diagnosticClassification('datastore_stale') : classifyBehaviorDiagnostic(error ?? '', { held: kind === 'worker', ...options })
  // A rate limit states its own reset: resume then, not on a backoff that
  // fires inside the blocked window or parks the check for an hour while
  // quota sits available. The reset only moves the retry inside today's
  // 1-minute to 1-hour range, never outside it.
  const statedRetryAtMs = rateLimitRetryAtMs(behaviorFailureEvidence(cause), now)
  const nextRetryAtMs = options.retryAtMs ?? (options.noBackoff ? now
    : statedRetryAtMs === null ? now + delayMs
      : Math.min(Math.max(statedRetryAtMs, now + BEHAVIOR_RETRY_BASE_MS), now + BEHAVIOR_RETRY_MAX_MS))
  setMeta(failureKey(key, target), JSON.stringify({
    kind,
    consecutiveFailures,
    firstFailureAtMs: previous ? previous.firstFailureAtMs ?? previous.lastFailureAtMs : now,
    lastFailureAtMs: now,
    nextRetryAtMs,
    ...(error ? { error } : {}),
    diagnostic,
    ...(options.callId ? { callId: options.callId } : {}),
    ...(stale ? { correlationId: stale.episode.id }
      : diagnosticIdentity(cause)?.correlationId ? { correlationId: diagnosticIdentity(cause)!.correlationId } : {}),
  } satisfies PersistedBehaviorFailure))
}

// Classification is presentation metadata. Rehydrating old truncated summaries
// must not count a new failure or change the scheduler's existing retry clock.
function refreshFailureDiagnostic(behavior: BehaviorKey, target: string, call: LogEntry): void {
  const previous = readBehaviorFailure(behavior, target)
  if (!previous || previous.kind !== 'worker') return
  if (previous.callId && previous.callId !== call.id) return
  const error = behaviorErrorMessage(call.error || 'agent call failed')
  const held = call.behavior === ISSUE_REVIEW_BEHAVIOR ? !issueFailureCanRetry(target, call)
    : call.action !== 'not_started' || call.outcome !== 'preflight_failed' || !!call.head_sha
      || call.review_id != null || call.receipts != null
  const diagnostic = classifyBehaviorDiagnostic(error, { errorCode: call.error_code, held })
  if (previous.error !== error || previous.diagnostic?.code !== diagnostic.code
    || previous.diagnostic?.severity !== diagnostic.severity || previous.callId !== call.id) {
    setMeta(failureKey(behavior, target), JSON.stringify({ ...previous, error, diagnostic, callId: call.id }))
  }
}

function clearBehaviorFailure(key: BehaviorKey, target?: string, actor?: string): void {
  setMeta(failureKey(key, target), '')
  // A cleared PR check proved the acting account can reach the repository, so
  // an access hold for it is over. Only PR behaviors record holds.
  if (target !== undefined && isSkippableBehavior(key)) {
    const repo = repoOfFailureTarget(target)
    if (repo) clearRepoAccessHold(repo, actor ?? diagnosticIdentity()?.account ?? agentAccount())
  }
}

// Clearing without proof — quarantine, retirement — retires only the
// failure row. A repository hold is released solely by proven access.
function clearBehaviorFailureKeepHold(key: BehaviorKey, target: string): void {
  setMeta(failureKey(key, target), '')
}

// ── Repository access holds ──────────────────────────────────────────
// When an acting account cannot read a repository at all (GitHub 404 or
// NOT_FOUND for it), every PR behavior would fail on it every sweep,
// spending calls and burying real failures. Instead the first such failure
// records one held state per repository, the PR behaviors skip the
// repository until access comes back, and one recheck an hour later either
// clears the hold or renews it. A successful check against the repository
// clears it sooner.
const REPO_ACCESS_HOLD_PREFIX = `${META_PREFIX}repo_hold:`
const REPO_ACCESS_HOLD_RECHECK_MS = 60 * 60_000

interface RepoAccessHold {
  repo: string
  actor?: string
  error: string
  heldAtMs: number
  nextRecheckAtMs: number
}

function repoHoldKey(repo: string, actor = agentAccount()): string {
  return `${REPO_ACCESS_HOLD_PREFIX}${actor.toLowerCase()}:${repo.toLowerCase()}`
}

// The repository a per-PR failure target names, or null for behavior-wide,
// reviewer and scan targets. Requires a PR number so `reviewer:…` and
// `:scan` targets never attribute their errors to a repository.
function repoOfFailureTarget(target: string): string | null {
  const match = /^([^/#\s]+\/[^/#\s]+)#\d+/.exec(target)
  return match ? match[1]! : null
}

function readRepoAccessHold(repo: string, actor = agentAccount()): RepoAccessHold | null {
  const key = repoHoldKey(repo, actor)
  const legacyKey = `${REPO_ACCESS_HOLD_PREFIX}${repo.toLowerCase()}`
  const legacy = actor.toLowerCase() === agentAccount().toLowerCase() ? getMeta(legacyKey) : null
  const raw = getMeta(key) || legacy
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<RepoAccessHold>
    if (typeof value.repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(value.repo)
      || typeof value.error !== 'string' || !value.error
      || !Number.isFinite(value.heldAtMs) || Number(value.heldAtMs) < 0
      || Number(value.heldAtMs) > 8.64e15
      || !Number.isFinite(value.nextRecheckAtMs) || Number(value.nextRecheckAtMs) < 0
      || Number(value.nextRecheckAtMs) > 8.64e15) return null
    if (value.actor && value.actor.toLowerCase() !== actor.toLowerCase()) return null
    if (legacy && !getMeta(key)) { setMeta(key, raw); setMeta(legacyKey, '') }
    const hold = { repo: value.repo, actor, error: value.error.slice(0, 300),
      heldAtMs: Number(value.heldAtMs), nextRecheckAtMs: Number(value.nextRecheckAtMs) }
    // An expired hold is no hold: the next sweep rechecks, and the recheck
    // renews or clears. Purge the row so stale holds never display.
    if (Date.now() >= hold.nextRecheckAtMs) {
      setMeta(repoHoldKey(repo, actor), '')
      return null
    }
    return hold
  } catch {
    return null
  }
}

// Records the hold unless one is already active. A failure observed while
// the hold stands (a race in the recording sweep, a path that ran anyway)
// must not extend it, or the hourly recheck would never come due.
function recordRepoAccessHold(repo: string, error: string, actor = agentAccount()): void {
  if (readRepoAccessHold(repo, actor)) return
  const now = Date.now()
  setMeta(repoHoldKey(repo, actor), JSON.stringify({
    repo, actor, error: error.slice(0, 300), heldAtMs: now, nextRecheckAtMs: now + REPO_ACCESS_HOLD_RECHECK_MS,
  } satisfies RepoAccessHold))
}

function clearRepoAccessHold(repo: string, actor = agentAccount()): void {
  setMeta(repoHoldKey(repo, actor), '')
}

function listRepoAccessHolds(): RepoAccessHold[] {
  const prefix = scopedMetaKey(REPO_ACCESS_HOLD_PREFIX)
  const rows = cachedStatement(db,
    "SELECT key FROM meta WHERE key >= ? AND key < ? AND value <> ''",
  ).all(...prefixRange(prefix)) as Array<{ key: string }>
  const holds: RepoAccessHold[] = []
  for (const row of rows) {
    const identity = row.key.slice(prefix.length)
    const separator = identity.indexOf(':')
    const hold = separator < 0 ? readRepoAccessHold(identity)
      : readRepoAccessHold(identity.slice(separator + 1), identity.slice(0, separator))
    if (hold && !holds.some((entry) => entry.repo === hold.repo && entry.actor === hold.actor)) holds.push(hold)
  }
  return holds.sort((a, b) => a.repo.localeCompare(b.repo))
}

// A lost lock race is not a failure: another process owns this behavior's
// tick, so this attempt defers explicitly and the next tick retries on its
// normal cadence, with no failure record and no retry backoff.
export interface BehaviorDeferral {
  code: string
  message: string
  cause?: string
  at: string
}

function deferralKey(key: BehaviorKey): string {
  return `${META_PREFIX}${key.replace(/-/g, '_')}_deferral`
}

export function readBehaviorDeferral(key: BehaviorKey): BehaviorDeferral | null {
  const raw = getMeta(deferralKey(key))
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<BehaviorDeferral>
    if (typeof value.code !== 'string' || !value.code
      || typeof value.message !== 'string' || !value.message
      || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))) return null
    return {
      code: value.code.slice(0, 64),
      message: value.message.slice(0, 300),
      ...(typeof value.cause === 'string' && value.cause ? { cause: value.cause.slice(0, 300) } : {}),
      at: value.at,
    }
  } catch {
    return null
  }
}

function recordBehaviorDeferral(key: BehaviorKey, cause: unknown): void {
  const error = cause instanceof Error ? cause : new Error(String(cause))
  const code = (cause as { code?: unknown })?.code
  const original = error.cause instanceof Error ? error.cause.message : String(error.cause ?? '')
  setMeta(deferralKey(key), JSON.stringify({
    code: typeof code === 'string' && code ? code : 'BEHAVIOR_DEFERRED',
    message: error.message,
    ...(original ? { cause: original } : {}),
    at: new Date().toISOString(),
  } satisfies BehaviorDeferral))
  console.log(`[behaviors] ${key} deferred: ${error.message}${original ? ` (${original})` : ''}`)
}

function clearBehaviorDeferral(key: BehaviorKey): void {
  setMeta(deferralKey(key), '')
}

// Retry delays belong to one PR/issue and reviewer. Legacy behavior-wide
// summaries are retired on the next cycle; they never block reconciliation.
function behaviorRetryDue(key: BehaviorKey, target: string): boolean {
  const failure = readBehaviorFailure(key, target)
  return failure === null || Date.now() >= failure.nextRetryAtMs
}

function behaviorFailureTargets(key: BehaviorKey): string[] {
  const prefix = `${scopedMetaKey(failureKey(key))}:`
  const rows = cachedStatement(db,
    "SELECT key FROM meta WHERE key >= ? AND key < ? AND value <> ''",
  ).all(...prefixRange(prefix)) as Array<{ key: string }>
  return rows.map((row) => row.key.slice(prefix.length))
}

// Per-behavior setting (the priority ceiling for review-new-prs:
// "p0" / "p1" / "p2" / "p3" / "p4"). Default "p2" so a freshly-enabled
// behavior catches p0..p2 unless the user narrows or widens it.
export type BehaviorSetting = 'p0' | 'p1' | 'p2' | 'p3' | 'p4'
const VALID_SETTINGS: BehaviorSetting[] = ['p0', 'p1', 'p2', 'p3', 'p4']
const DEFAULT_SETTING: BehaviorSetting = 'p2'

export function getSetting(key: BehaviorKey): BehaviorSetting {
  const v = getMeta(settingKey(key))
  return (VALID_SETTINGS as string[]).includes(v || '')
    ? (v as BehaviorSetting)
    : DEFAULT_SETTING
}

function setPersistedSetting(key: BehaviorKey, setting: BehaviorSetting) {
  setMeta(settingKey(key), setting)
}

export function isValidSetting(v: unknown): v is BehaviorSetting {
  return typeof v === 'string' && (VALID_SETTINGS as string[]).includes(v)
}

// How many of the slots from a review place's slot on review each new pull
// request or issue — at the same time, each as its own launch. One by
// default; a wider panel is a deliberate choice in Behaviors.
export type ReviewerCount = 1 | 2 | 3
const DEFAULT_REVIEWERS: ReviewerCount = 1
export type PanelBehavior = 'review-new-prs' | 'review-new-issues'
export const PANEL_BEHAVIORS: readonly PanelBehavior[] = ['review-new-prs', 'review-new-issues']

function reviewersKey(key: PanelBehavior): string {
  return `${META_PREFIX}${key.replace(/-/g, '_')}_reviewers`
}

export function isPanelBehavior(key: string): key is PanelBehavior {
  return (PANEL_BEHAVIORS as readonly string[]).includes(key)
}

export function getReviewers(key: PanelBehavior = 'review-new-prs'): ReviewerCount {
  const value = Number(getMeta(reviewersKey(key)) || '')
  return value === 2 || value === 3 ? value : DEFAULT_REVIEWERS
}

export function isValidReviewers(v: unknown): v is ReviewerCount {
  return v === 1 || v === 2 || v === 3
}

export function setReviewers(count: ReviewerCount, key: PanelBehavior = 'review-new-prs'): void {
  if (key === 'review-new-issues') setIssueSlotSince(getReviewers(key), count)
  setMeta(reviewersKey(key), String(count))
}

// The existing PR review round setting. Null selects the workspace default.
export const REVIEW_CAP_MIN = 2
export const REVIEW_CAP_MAX = 10
const REVIEW_CAP_KEY = `${META_PREFIX}approve_prs_review_cap`

export function getReviewCap(): number | null {
  const value = Number(getMeta(REVIEW_CAP_KEY) || '')
  return Number.isInteger(value) && value >= REVIEW_CAP_MIN && value <= REVIEW_CAP_MAX ? value : null
}

export function isValidReviewCap(v: unknown): v is number | null {
  return v === null
    || (typeof v === 'number' && Number.isInteger(v) && v >= REVIEW_CAP_MIN && v <= REVIEW_CAP_MAX)
}

export function setReviewCap(cap: number | null): void {
  setMeta(REVIEW_CAP_KEY, cap === null ? '' : String(cap))
}

// The round number the next approve-prs launch for this pull request is:
// completed change-request rounds so far, plus one for the run itself. Read
// from the durable launch ledger, so it survives restarts.
export function reviewRoundNumber(repo: string, number: number): number {
  return Math.min(countReviewRounds(repo, number) + 1, getReviewCap() ?? DEFAULT_PR_REVIEW_CAP)
}

// The primary reviewer keeps the pull request's own claim key, so ledgers
// written before panels stay valid; the others claim a suffixed key each.
export function reviewSlotTarget(key: string, slot: ReviewerSlot): string {
  return slot === 'primary' ? key : `${key}:${slot}`
}

function reviewSlotOfTarget(target: string): ReviewerSlot {
  for (const slot of ['secondary', 'tertiary'] as const) {
    if (target.endsWith(`:${slot}`)) return slot
  }
  return 'primary'
}

// ── Reviewer trips ────────────────────────────────────────────────────────
// A reviewer failure about the provider, not the review: the account is out
// of balance or not signed in, the provider rate-limits the run, fails it,
// or never delivers a verdict before the budget runs out. Tripping the
// reviewer stops every further launch of it — no dead letter per target —
// and the next slot's model takes its runs, or waits when none is healthy.
// The trip retries on the usual backoff and clears when the reviewer
// succeeds again. Anything else — a fumbled verdict, a stopped run, a local
// latch — stays on the ordinary per-target path.
export type ReviewAccountFailureKind = 'balance' | 'signin'

export function reviewAccountFailure(call: LogEntry): ReviewAccountFailureKind | null {
  const error = String(call.error || '')
  // A bare 402 also matches pull/issue numbers and line numbers in wrapped
  // exceptions, so only the HTTP status reading trips: Caller's
  // "API error (status 402 Payment Required)" and `"http_status": 402`.
  if (/balance\s+exhausted/i.test(error)
    || /status\s+402\b/i.test(error)
    || /\b402\s+payment\b/i.test(error)
    || /http_status\D{0,8}402\b/i.test(error)) return 'balance'
  if (call.error_code === 'authentication_failed'
    || !/github|\bgh:/i.test(error) && (/not\s+signed\s+in/i.test(error) || /missing\s+credentials/i.test(error))) return 'signin'
  return null
}

export type ReviewerTripKind = ReviewAccountFailureKind | 'rate_limit' | 'provider' | 'budget'

// Deterministic input exhaustion, not a provider outage: the review input
// itself exceeds the prompt or inspection budget on this head. Retrying with
// another model cannot fix it, and tripping the provider globally would stall
// unrelated PRs. These hold their target with the Caller's precise reason.
export function isDeterministicReviewExhaustion(call: LogEntry): boolean {
  if (call.error_code !== 'review_budget_exhausted') return false
  const error = String(call.error || '')
  return /repository inspection exceeds the review prompt limit/i.test(error)
    || /repository inspection limit reached/i.test(error)
}

// A time limit reached before the provider started is a preparation failure,
// not a provider failure: the model never ran, so tripping it would penalize
// a healthy reviewer and relaunch the same expensive preparation under
// another model. These hold their target with the Caller's precise reason.
function isPreparationBudgetExhaustion(call: LogEntry): boolean {
  if (call.error_code !== 'review_budget_exhausted') return false
  const operation = call.diagnostic?.operation
  const phase = call.diagnostic?.phase
  return operation === 'issue.checkout' || phase === 'checking_out'
    || operation === 'issue.prepare' || phase === 'preparing_issue'
    || (typeof phase === 'string' && ['preparing_workspace', 'preparing_checkout', 'preparing_review_evidence',
      'preparing_provider', 'acquiring_checkout'].includes(phase))
}

// A staged group's deadline stays on its revision, even when it limits local
// inspection. It still counts toward that target's retry stop.
function isFileGroupBudgetExhaustion(call: LogEntry): boolean {
  return call.error_code === 'review_budget_exhausted'
    && (call.diagnostic?.operation === 'provider.review' || call.diagnostic?.operation === 'github-interface')
    && call.diagnostic.phase === 'file_group' && call.diagnostic.outcome === 'timed_out'
    && call.diagnostic.context.submission === 'none'
}

// A local inspection that hit the overall or provider-analysis ceiling stays
// on its revision with its limiting phase. It still counts toward that
// target's retry stop. Receipts without typed no-submission proof keep the
// existing safe handling.
function isLocalInspectionBudgetExhaustion(call: LogEntry): boolean {
  return call.error_code === 'review_budget_exhausted'
    && call.diagnostic?.operation === 'github-interface'
    && (call.diagnostic.phase === 'overall' || call.diagnostic.phase === 'provider_analysis')
    && call.diagnostic.outcome === 'timed_out'
    && call.diagnostic.context.submission === 'none'
}

// Any provider failure before a verdict trips, not just account failures: a
// rate limit, a provider CLI that died, or a budget that ran out with
// nothing posted. Callers gate on postedNothing, so a run that submitted
// still holds exactly as before.
export function reviewerTripKind(call: LogEntry): ReviewerTripKind | null {
  if (reviewContinuationCode(call.error_code) || yieldedReview(call)) return null
  // Local inspection can time out after a successful provider request. Its
  // diagnostic takes precedence over provider-like text in older errors.
  if (call.diagnostic?.operation === 'github-interface' && call.diagnostic.phase === 'inspection'
    && call.diagnostic.outcome === 'timed_out') return null
  if (isLocalInspectionBudgetExhaustion(call)) return null
  const account = reviewAccountFailure(call)
  if (account) return account
  const error = String(call.error || '')
  // A bare 429 matches line counts like a bare 402 does, so only HTTP-status
  // readings and rate-limit words trip — plus Caller's own early handoff,
  // which says rate-limited outright. A bare retry loop ("exceeded retry
  // limit" without quota evidence) is a transport stall, not a 429: it
  // trips as a provider failure via the error code below instead.
  // GitHub's own limits ("GitHub 429:", "GitHub 403 rate-limit:") never
  // trip the model: switching slots cannot fix GitHub, and every slot
  // would trip in turn.
  const githubLimit = /github\s+\d{3}/i.test(error)
  if (!githubLimit
    && (/status\s+429\b/i.test(error) || /\b429\s+too\s+many\b/i.test(error)
    || /http_status\D{0,8}429\b/i.test(error) || /too\s+many\s+requests/i.test(error)
    || /rate[\s_-]*limit/i.test(error))) return 'rate_limit'
  // A provider CLI that died outright trips like one that errored: before a
  // verdict, the next slot is strictly more useful than the same dead run.
  if (call.error_code === 'review_provider_error' || call.error_code === 'review_provider_exit'
    || call.error_code === 'review_recovery_failed' && call.diagnostic?.operation === 'provider.review'
      && call.diagnostic.context.submission === 'none'
    || call.error_code === 'launch_preflight_failed' && call.diagnostic?.operation === 'provider.cli_update'
    || call.error_code === 'atomic_work_failed' && call.diagnostic?.operation === 'provider.atomic_work') return 'provider'
  if (call.error_code === 'review_budget_exhausted' && !isDeterministicReviewExhaustion(call)
    && !isPreparationBudgetExhaustion(call) && !isFileGroupBudgetExhaustion(call)) return 'budget'
  return null
}

// Who a trip trips: Caller's recovery report names the run's primary in
// `model` and the failed recovery in `recovery_model`, so the trip follows
// the model that actually refused the work.
function tripIdentity(call: LogEntry): string | null {
  if (call.diagnostic?.operation === 'provider.cli_update' && call.diagnostic.context.provider) {
    return [call.model, call.recovery_model].find(identity => loadedCatalog()?.models.some(model =>
      model.identity === identity && model.provider === call.diagnostic?.context.provider)) ?? call.model ?? null
  }
  if (call.error_code === 'review_recovery_failed') return call.recovery_model || null
  if (call.error_code === 'authentication_failed' && call.recovery_model) return call.recovery_model
  return call.model || null
}

// A submitted review remains attached to its original Call.
function postedNothing(call: LogEntry): boolean {
  return !call.head_sha && call.review_id == null && call.receipts == null
}

const REVIEWER_TRIP_TARGET_PREFIX = 'reviewer:'

function reviewerTripTarget(identity: string): string {
  return `${REVIEWER_TRIP_TARGET_PREFIX}${identity}`
}

type TripBehavior = PanelBehavior | 'approve-prs'
const TRIP_BEHAVIORS: readonly TripBehavior[] = [...PANEL_BEHAVIORS, 'approve-prs']

function observeProviderRejection(call: LogEntry): void {
  const preparation = call.diagnostic
  if (preparation?.operation === 'provider.cli_update' && typeof preparation.context.provider === 'string') {
    const provider = preparation.context.provider
    providerFailure(provider, preparation.stderr || `${provider} CLI has no verified launcher`)
  }
  if (call.status !== 'failed' || call.error_code !== 'authentication_failed' || call.diagnostic?.operation !== 'provider.review') return
  const identity = tripIdentity(call)
  if (!identity) return
  const provider = loadedCatalog()?.models.find(model => model.identity === identity)?.provider
  // Caller only writes authentication_failed for Codex. Preserve that evidence
  // after a restart with an empty catalog cache.
  if (provider !== undefined && provider !== 'codex') return
  providerSignInRejected('codex', { callId: call.id, model: identity, rejectedAt: Date.parse(call.completed_at ?? ''),
    startedAt: Date.parse(agentCallStartedAt(call)),
    phase: `${call.behavior} / ${call.diagnostic.phase}`, work: `${call.repo}#${call.pr_id}`, cause: call.error })
}

function tripReviewer(behavior: TripBehavior, identity: string, kind: ReviewerTripKind, callId?: string, detail?: string): void {
  if (kind === 'signin' && callId && readBehaviorFailure(behavior, reviewerTripTarget(identity))?.callId === callId) return
  const message = detail ?? (kind === 'balance'
    ? `${identity} cannot review: its account is out of balance (402). Top up its credit; Poise retries automatically.`
    : kind === 'signin'
      ? `${identity} cannot review: it is not signed in. Sign it in from Settings → Accounts; Poise retries automatically.`
      : kind === 'rate_limit'
        ? `${identity} cannot review: its provider is rate-limiting it (429). Poise retries automatically.`
        : kind === 'provider'
          ? `${identity} cannot review: its provider failed before the verdict. Poise retries automatically.`
          : `${identity} cannot review: it timed out before a verdict. Poise retries automatically.`)
  const provider = loadedCatalog()?.models.find(model => model.identity === identity)?.provider
  if (kind !== 'budget' && (kind !== 'signin' || provider !== 'codex' && provider !== 'claude')) providerFailure(provider ?? identity, message)
  recordBehaviorFailure(behavior, 'operation', message, reviewerTripTarget(identity),
    { callId, ...(kind === 'signin' ? { errorCode: 'authentication_failed' } : {}) })
}

function authTripRecovery(identity: string, trips: Array<PersistedBehaviorFailure | null>): boolean {
  return trips.some(Boolean) && trips.every(trip => !trip || trip.diagnostic?.code === 'authentication')
    && loadedCatalog()?.models.find(model => model.identity === identity)?.provider === 'codex'
    && providerRecoveryAvailable('codex')
}

// A trip one behavior recorded gates the others too, until its backoff
// comes due and one probe launch tests whether the reviewer works again.
function reviewerTripped(identity: string): boolean {
  const trips = TRIP_BEHAVIORS.map(behavior => readBehaviorFailure(behavior, reviewerTripTarget(identity)))
  return trips.some(trip => trip && Date.now() < trip.nextRetryAtMs) && !authTripRecovery(identity, trips)
}

/** What a failed run's reviewer needs before it can review again; null once it can. */
export function pausedReviewerCause(call: LogEntry): string | null {
  const identity = reviewerTripKind(call) ? tripIdentity(call) : null
  if (!identity) return null
  const trips = TRIP_BEHAVIORS.map(behavior => readBehaviorFailure(behavior, reviewerTripTarget(identity)))
  return authTripRecovery(identity, trips) ? null : trips.find(trip => trip?.error)?.error ?? null
}

// Claims this launch as the backoff window's probe: reserves every due trip's
// retry window without recording a failure, so waiting targets in the same
// tick resolve the substitute instead of launching a wave of probes. The
// probe's success clears the trip; its failure re-trips with a longer
// backoff. True for a reviewer with no trip at all. Two racing ticks may
// each claim one probe; anything more is serialized out.
function claimReviewerTripProbe(identity: string): boolean {
  return db.transaction(() => {
    const trips = TRIP_BEHAVIORS.map((behavior) => ({ behavior, trip: readBehaviorFailure(behavior, reviewerTripTarget(identity)) }))
    const recovering = authTripRecovery(identity, trips.map(({ trip }) => trip))
    if (trips.some(({ trip }) => trip && Date.now() < trip.nextRetryAtMs) && !recovering) return false
    if (recovering && !consumeProviderRecovery('codex')) return false
    for (const { behavior, trip } of trips) {
      if (!trip) continue
      const delayMs = Math.min(
        BEHAVIOR_RETRY_BASE_MS * (2 ** Math.min(trip.consecutiveFailures, 20)),
        isTimeoutCause(trip.error ?? '') ? BEHAVIOR_RETRY_TRANSIENT_MAX_MS : BEHAVIOR_RETRY_MAX_MS,
      )
      setMeta(failureKey(behavior, reviewerTripTarget(identity)), JSON.stringify({ ...trip, nextRetryAtMs: Date.now() + delayMs }))
    }
    return true
  }).immediate()
}

function clearReviewerTrip(identity: string): void {
  for (const behavior of TRIP_BEHAVIORS) clearBehaviorFailure(behavior, reviewerTripTarget(identity))
}

function reviewerSucceeded(call: LogEntry): void {
  const identity = call.recovery_model || call.model
  providerRecovered(loadedCatalog()?.models.find(model => model.identity === identity)?.provider ?? identity)
  const catalog = loadedCatalog()
  if (catalog?.models.find(model => model.identity === identity)?.provider === 'codex') {
    const startedAt = Date.parse(agentCallStartedAt(call))
    const completedAt = Date.parse(call.completed_at ?? '')
    recordCodexReviewSuccess(startedAt, completedAt)
    const failure = providerSignInFailure('codex')
    if (failure) {
      // Record completion, not request start: a second Connect during the
      // successful request must still read as older than its verification.
      // A Call started before the latest rejection must not verify even
      // when it completes afterward without post-rejection sign-in.
      if (!Number.isFinite(startedAt) || !Number.isFinite(completedAt) || startedAt <= failure.rejectedAt || completedAt <= failure.rejectedAt) return
      recordProviderRecovery('codex', failure.callId, completedAt, startedAt)
      providerSignInVerified('codex')
      // A successful review after the bounded probe releases sibling auth
      // trips for this provider. Quota and other causes keep their clocks.
      for (const behavior of TRIP_BEHAVIORS) for (const target of behaviorFailureTargets(behavior)) {
        if (!target.startsWith(REVIEWER_TRIP_TARGET_PREFIX)) continue
        const model = target.slice(REVIEWER_TRIP_TARGET_PREFIX.length)
        if (catalog.models.find(entry => entry.identity === model)?.provider === 'codex'
          && readBehaviorFailure(behavior, target)?.diagnostic?.code === 'authentication') clearBehaviorFailure(behavior, target)
      }
    }
  }
  clearReviewerTrip(identity)
}

// Only move to a different provider when Caller proved no review was posted.
function tripReviewerForCall(behavior: TripBehavior, call: LogEntry): boolean {
  observeProviderRejection(call)
  const kind = reviewerTripKind(call)
  const identity = kind ? tripIdentity(call) : null
  if (!kind || !identity || !postedNothing(call)) return false
  // Caller verifies against live GitHub before failing a bounded run, and
  // says so when it cannot: an uncertain submission holds on every slot
  // instead of risking a duplicate verdict.
  if (call.review_comments != null || /could not prove a safe recovery/.test(call.error || '')) return false
  tripReviewer(behavior, identity, kind, call.id)
  if (call.recovery_model === identity && call.model && call.model !== identity) {
    tripReviewer(behavior, call.model, 'budget', call.id, `${call.model} already attempted this review. Poise tries another model.`)
  }
  return true
}

// Trips the reviewer when a failed call is a provider failure before a
// verdict, and releases the target so the next slot runs on the next tick —
// true when the claim was released and reconciliation moves on.
function releaseTrippedCall(behavior: TripBehavior, claim: BehaviorLaunchClaim, call: LogEntry): boolean {
  if (!tripReviewerForCall(behavior, call)) return false
  releaseOwnedClaim(behavior, claim.target, claim.claimId)
  return true
}

// The reviewers that launch now: the admitted slots as targets, each running
// the next untripped model — the substitute verdict lands on the waiting
// slot instead of stranding its ledger aggregate.
async function launchReviewPanel(count: number, place: 'pr_review' | 'issue_review' = 'pr_review', seedKey?: string,
  replaceSignedOut = count === 1 && place === 'pr_review'): Promise<ReviewPanel> {
  const full = await reviewPanel(REVIEWER_SLOTS.length, place, seedKey === undefined ? Math.random : seededRandom(seedKey))
  const targets = full.reviewers.slice(0, count)
  // An unstarted panel member keeps its assigned slot when peers can run.
  const models = full.reviewers.filter(({ model }) => replaceSignedOut
    ? reviewModelAvailable(full.catalog, model) : !reviewerTripped(model)).slice(0, count)
  const reviewers = targets.slice(0, models.length).map((target, index) => ({
    slot: target.slot, model: models[index].model, recovery: liveReviewRecovery(full.catalog, place, models[index].model, models[index].recovery),
  }))
  return { ...full, reviewers }
}

// One target's panel seed: the same target draws the same Random panel on
// every call, so a target configured for N reviewers keeps exactly those N
// across ticks while different targets spread across the slots.
function panelSeedKey(repo: string, number: number, place: 'pr_review' | 'issue_review'): string {
  return `${repo}#${number}:${place}:panel`
}

// A trip for a reviewer neither place configures anymore says nothing: retire
// it so the diagnostics do not outlive the roster edit. Unreadable rosters
// keep every trip; the tick itself reports the outage.
async function retireStaleReviewerTrips(): Promise<void> {
  const tripped = new Set<string>()
  for (const behavior of TRIP_BEHAVIORS) {
    for (const target of behaviorFailureTargets(behavior)) {
      if (target.startsWith(REVIEWER_TRIP_TARGET_PREFIX)) tripped.add(target.slice(REVIEWER_TRIP_TARGET_PREFIX.length))
    }
  }
  if (tripped.size === 0) return
  const configured = new Set<string>()
  for (const place of ['pr_review', 'issue_review'] as const) {
    try {
      // Complete sets; the fixed seed keeps the hygiene read deterministic.
      for (const { model } of (await reviewPanel(REVIEWER_SLOTS.length, place, seededRandom(`stale-trips:${place}`))).reviewers) configured.add(model)
    } catch {
      return
    }
  }
  try {
    const approval = await reviewChoice('pr_approve')
    const catalog = approval.catalog
    // Every slot model, not just the approval's current one: a fallback
    // running on a later slot trips that model, and a review tick must not
    // retire the trip while the backoff still holds it.
    for (const slot of MODEL_SLOTS) configured.add(resolveSlots(catalog, getModelSettings().slots)[slot])
    for (const place of ['issue_implement', 'pr_repair'] as const) {
      // A Random place may run any slot model; keep every trip a chain run
      // could still be holding instead of retiring the undrawn ones.
      if ((getModelSettings().places?.[place]?.slot ?? 'primary') === 'random') {
        const slots = resolveSlots(catalog, getModelSettings().slots)
        for (const slot of MODEL_SLOTS) if (isPlaceModel(catalog, place, slots[slot])) configured.add(slots[slot])
      } else configured.add(resolvePlace(catalog, place, getModelSettings()).model)
    }
  } catch {
    return
  }
  for (const identity of tripped) {
    if (!configured.has(identity)) clearReviewerTrip(identity)
  }
}

// The approval slot that launches now: the PR approval place's slot unless
// tripped, else the next slot the place can run; null when every runnable
// slot is tripped. A Random place draws from every runnable slot instead of
// from its draw onward, so a tripped draw moves to an untried model. When no
// slot runs there at all, the catalog seed still approves. A peek: the probe
// claim happens beside the spawn, like a panel.
function reviewModelAvailable(catalog: Catalog, identity: string): boolean {
  return !reviewerTripped(identity) && (!needsClaude(catalog, identity) || claudeAuth.snapshot().status === 'authenticated')
}

function liveReviewRecovery(catalog: Catalog, place: ReviewPlace, model: string, preferred: string): string {
  const slots = resolveSlots(catalog, getModelSettings().slots)
  return [preferred, ...MODEL_SLOTS.map(slot => slots[slot])].find(identity => identity !== model
    && isPlaceModel(catalog, place, identity) && reviewModelAvailable(catalog, identity)) ?? model
}

async function approvalSlot(): Promise<{ slot: ReviewerSlot, model: string, recovery: string, catalog: Catalog } | null> {
  const choice = await reviewChoice('pr_approve')
  const slots = resolveSlots(choice.catalog, getModelSettings().slots)
  const candidates = [choice, ...MODEL_SLOTS.map(slot => ({ slot, model: slots[slot] }))]
  const selected = candidates.find(({ model }) => isPlaceModel(choice.catalog, 'pr_approve', model) && reviewModelAvailable(choice.catalog, model))
  if (!selected) return null
  return { ...selected, catalog: choice.catalog, recovery: liveReviewRecovery(choice.catalog, 'pr_approve', selected.model, choice.recovery) }
}

// ── Per-behavior memory (scratchpad) ────────────────────────────────────
// Free-text the user types in the Behaviors view that gets appended to
// the agent's prompt on every fire of that behavior — a durable,
// behavior-scoped instruction ("always check the changelog", "this repo
// uses pnpm", …). Stored in the meta table under
// behavior_<key>_scratchpad and delivered via agent-interface's `--note`
// flag (see fireReview / fireApprove). Only the agent-backed behaviors
// (review-new-prs, approve-prs) have a prompt to inject into;
// resolve-unblocking calls github-interface directly with no agent, so
// it has no scratchpad.

function scratchpadKey(k: BehaviorKey): string { return META_PREFIX + k.replace(/-/g, '_') + '_scratchpad' }

// Upper bound so a runaway note can't bloat the prompt or blow past the
// OS argv limit when passed as --note. Generous for instructions;
// trimmed silently rather than rejected so the UI stays forgiving.
const MAX_SCRATCHPAD = 8000

export function getScratchpad(key: BehaviorKey): string {
  return getMeta(scratchpadKey(key)) || ''
}

export function setScratchpad(key: BehaviorKey, text: string): void {
  setMeta(scratchpadKey(key), String(text ?? '').slice(0, MAX_SCRATCHPAD))
}

// Build the `--note <text>` argv fragment for a spawn, or [] when the
// behavior has no memory set. The installed agent-interface advertises
// `--note TEXT` for both --pr-review and --pr-approve and carries it into
// the behavior prompt.
function noteArgs(key: BehaviorKey): string[] {
  const note = getScratchpad(key).trim()
  // Caller reads a flag value that starts with "--" as the next flag, so a
  // note opening with a Markdown rule stopped every launch before it ran.
  return note ? ['--note', note.startsWith('-') ? ` ${note}` : note] : []
}

// ── Repository skips ────────────────────────────────────────────────────
// Review New PRs, Approve PRs and Resolve Unblocking each keep a list of
// repositories they never act in, shared by every ready account like the other
// preferences. A skipped repository's pull requests are dropped before any
// claim, GitHub read or launch, and checked once more just before a launch, so
// a repository skipped while a scan is under way is left alone too.
//
// Review New PRs' anti-flood baseline is deliberately not filtered: it records
// which of your pull requests were already open when the automation began,
// wherever they are, and changing a skip list never retakes it. Unskipping a
// repository makes its open pull requests eligible on the next tick exactly as
// new ones are — those opened since the baseline are reviewed, the backlog the
// baseline recorded never is.

export type SkippableBehavior = 'review-new-prs' | 'approve-prs' | 'resolve-unblocking' | 'merge-prs' | 'rerun-grey-ci' | 'close-old-prs'
export const SKIPPABLE_BEHAVIORS: readonly SkippableBehavior[] = ['review-new-prs', 'approve-prs', 'resolve-unblocking', 'merge-prs', 'rerun-grey-ci', 'close-old-prs']
// "Select all" across large accounts produces long lists; this bound keeps a
// list inside the API's request body limit.
export const MAX_SKIPPED_REPOSITORIES = 5000
const SKIPPABLE_LABELS: Record<SkippableBehavior, string> = {
  'review-new-prs': 'Review New Pull Requests',
  'approve-prs': 'Approve Pull Requests',
  'resolve-unblocking': 'Resolve Unblocking Conversations',
  'merge-prs': 'Merge Pull Requests',
  'rerun-grey-ci': 'Rerun Grey CI',
  'close-old-prs': 'Close Old Pull Requests',
}

export function isSkippableBehavior(key: string): key is SkippableBehavior {
  return (SKIPPABLE_BEHAVIORS as readonly string[]).includes(key)
}

function skipReposKey(key: SkippableBehavior): string {
  return `${META_PREFIX}${key.replace(/-/g, '_')}_skip_repos`
}

export function isValidRepositoryList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_SKIPPED_REPOSITORIES && value.every(isValidRepository)
}

// Only storeRepositoryList writes a list. Anything else found there is refused
// rather than read as empty: a lapsed opt-out would let automations act where
// they were told not to.
function storedRepositoryList(metaKey: string, label: string): string[] {
  const raw = getMeta(metaKey)
  if (raw === null) return []
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    throw new Error(`${metaKey} holds an unreadable ${label} list`, { cause: error })
  }
  if (!isValidRepositoryList(value)) throw new Error(`${metaKey} holds a malformed ${label} list`)
  return value
}

// GitHub repository names are case-insensitive: one entry per repository.
function storeRepositoryList(metaKey: string, repos: readonly string[]): string[] {
  const seen = new Set<string>()
  const next = repos.filter((repo) => {
    const lower = repo.toLowerCase()
    if (seen.has(lower)) return false
    seen.add(lower)
    return true
  }).sort((a, b) => a.localeCompare(b))
  setMeta(metaKey, JSON.stringify(next))
  return next
}

export function getRepositorySkips(key: SkippableBehavior): string[] {
  return storedRepositoryList(skipReposKey(key), 'Skip repositories')
}

export function setRepositorySkips(key: SkippableBehavior, repos: readonly string[]): string[] {
  return storeRepositoryList(skipReposKey(key), repos)
}

// Approve PRs: where an approval waits for the author when the review before
// it filed findings as a follow-up issue (#2077). Empty until chosen.
const AWAIT_AUTHOR_REPOS_KEY = `${META_PREFIX}approve_prs_await_author_repos`

export function getAwaitAuthorRepositories(): string[] {
  return storedRepositoryList(AWAIT_AUTHOR_REPOS_KEY, 'Wait for the author')
}

export function setAwaitAuthorRepositories(repos: readonly string[]): string[] {
  return storeRepositoryList(AWAIT_AUTHOR_REPOS_KEY, repos)
}

function awaitsAuthor(repo: string): boolean {
  return getAwaitAuthorRepositories().some((entry) => entry.toLowerCase() === repo.toLowerCase())
}

// Of the change requests that authors answered, 95% were answered within two
// hours (60 days of production, December 2026).
export const AUTHOR_ANSWER_WAIT_MS = 2 * 60 * 60_000

export interface AuthorWait {
  /** The follow-up issue, as Caller names it: `issue #18 (url)`. */
  filed: string
  reviewedAt: number
  until: number
}

/** The wait a clean review starts when it filed findings on this head, while
 * its repository asks for one and the time is not up. The newest such review
 * counts, whichever reviewer of a panel wrote it. */
export function authorWait(entries: readonly LogEntry[], repo: string, number: number, head: string, now = Date.now()): AuthorWait | null {
  if (!awaitsAuthor(repo)) return null
  let newest: AuthorWait | null = null
  for (const call of entries) {
    const filed = call.artifact?.deferred_findings
    if (typeof filed !== 'string' || call.behavior !== 'pr_review' || call.status !== 'completed' || call.action !== 'reviewed_clean'
      || call.repo?.toLowerCase() !== repo.toLowerCase() || call.pr_id !== String(number) || call.head_sha?.toLowerCase() !== head.toLowerCase()) continue
    // GitHub's own time for the review, like the time of the author's reply.
    const reviewedAt = Date.parse(String(call.artifact?.submitted_at ?? call.completed_at))
    if (Number.isFinite(reviewedAt) && reviewedAt > (newest?.reviewedAt ?? 0)) newest = { filed, reviewedAt, until: reviewedAt + AUTHOR_ANSWER_WAIT_MS }
  }
  return newest && now < newest.until ? newest : null
}

/** The wait at which the approval sweep last stopped, while its repository asks
 *  for one and nothing happened on the pull request since. Only the sweep reads
 *  the author's replies, so its record decides: the review log alone keeps a
 *  wait the author has ended. */
export function approvalAuthorWait(pr: DatastorePr, now = Date.now()): AuthorWait | null {
  if (!awaitsAuthor(pr.repo)) return null
  const check = lastCheck('approve-prs', pr)
  const wait = check?.authorWait as AuthorWait | undefined
  return wait && now < wait.until && Date.parse(String(check?.updated_at)) >= Date.parse(pr.updated_at) ? wait : null
}

export interface PullRequestFacts {
  repo: string
  number: number
  status: string
  draft: boolean
  author: string
  updated_at: string
  /** Opened time as the datastore reports it; null when the row predates it. */
  created_at: string | null
  syncError?: string
}

// Whose pull requests a PR behavior acts on and where it is skipped, read once
// per scan.
export interface PullRequestPolicy {
  behavior: SkippableBehavior
  me: string
  agentAccount?: string
  skipped: ReadonlySet<string>
}

export function pullRequestPolicy(behavior: SkippableBehavior): PullRequestPolicy {
  return {
    behavior,
    me: getMeta('me') || '',
    agentAccount: agentAccount(),
    skipped: new Set(getRepositorySkips(behavior).map((repo) => repo.toLowerCase())),
  }
}

// Open, not a draft and yours: what every PR behavior and the baseline require.
export function ownPullRequestRefusal(me: string, ref: string, pr: Pick<PullRequestFacts, 'author' | 'status' | 'draft' | 'syncError'> | null, agent = agentAccount()): string | null {
  if (pr?.syncError) return `${ref} is waiting for its GitHub snapshot to refresh: ${pr.syncError}`
  if (pr?.status !== 'open') return `${ref} is not an open pull request`
  if (pr.draft) return `${ref} is a draft`
  if (!me) return `${ref} cannot be matched to your GitHub account: none is set in Settings → General`
  if (!agent) return `${ref} needs an agent account in Settings → General`
  if (agent.toLowerCase() === me.toLowerCase()) return `${ref} needs different GitHub user and agent accounts`
  if (![me.toLowerCase(), agent.toLowerCase()].includes(pr.author.toLowerCase())) return `${ref} is authored by ${pr.author}, outside your configured GitHub account pair`
  return null
}

// The one check a pull request passes before a PR behavior acts on it, applied
// by the scheduler and by a replay from Swarm alike. It names what failed;
// `pr` is null when the datastore does not have the pull request.
export function pullRequestRefusal(policy: PullRequestPolicy, repo: string, number: number, pr: Pick<PullRequestFacts, 'author' | 'status' | 'draft' | 'syncError'> | null): string | null {
  return ownPullRequestRefusal(policy.me, `${repo}#${number}`, pr, policy.agentAccount)
    ?? (policy.skipped.has(repo.toLowerCase()) ? `${repo} is in the Skip repositories list of ${SKIPPABLE_LABELS[policy.behavior]}` : null)
    ?? (pr ? repoHoldRefusal(repo, prReviewer(pr.author)) : null)
}

// A repository the agent account cannot read holds every PR behavior until
// access comes back, rechecked hourly. An expired hold reads as no hold.
function repoHoldRefusal(repo: string, actor = agentAccount()): string | null {
  const hold = readRepoAccessHold(repo, actor)
  return hold ? `${actor.toLowerCase() === agentAccount().toLowerCase() ? 'agent account' : actor} has no access to ${hold.repo}; PR behaviors are held for this repository` : null
}

/** Repository-access hold refusal for one repo, read-only for the per-PR status projection. */
export function getRepoHoldRefusal(repo: string): string | null {
  return repoHoldRefusal(repo)
}

// Last-fired info is intentionally NOT persisted here — agent-interface
// already records every pr_review / pr_approve run in its calls log,
// and that's the single source of truth. The /api/behaviors GET
// derives `lastTriggered` from `agent-interface --logs` directly. See
// the comment in cache-plugin.ts where the derivation happens.

// ── Dedupe ledger ──────────────────────────────────────────────────────
// Lives in SQLite (db.behavior_seen) instead of process memory so the
// claim is atomic across whatever runs the runtime: multiple vite dev
// servers, accidental tick re-entry inside one process, or even a
// datastore query that hands the same PR back twice. INSERT OR IGNORE
// on a (key,target) primary key makes "claim if new" a single atomic
// statement — exactly one caller wins, the rest skip.

interface ActiveClaim {
  behavior: 'review-new-prs' | 'approve-prs' | 'review-new-issues'
  target: string
  launched: boolean
  releaseCheckSlot?: () => void
}

const activeClaims = new Map<string, ActiveClaim>()

// The shared heavy-work budget. The server wires the Chat runtime's pool
// here at startup; until then (and in tests) launches draw from a default
// pool with the same cap.
let behaviorCheckSlots = new CheckSemaphore(() => DEFAULT_CHECK_SLOT_CAP)

/** A shed launch retries this soon after a slot frees, instead of waiting
 *  for the next minute tick. */
export const CHECK_SLOT_RETRY_DELAY_MS = 1_000
let checkSlotRetryPending = false
let checkSlotRetryTimer: ReturnType<typeof setTimeout> | null = null
let releaseCheckSlotListener = behaviorCheckSlots.onRelease(onCheckSlotReleased)

function onCheckSlotReleased(): void {
  if (!checkSlotRetryPending || checkSlotRetryTimer || !tickerStarted) return
  if (!behaviorCheckSlots.available('behavior')) return
  // One armed timer covers the burst; a sweep that sheds again re-arms it.
  checkSlotRetryPending = false
  checkSlotRetryTimer = setTimeout(() => {
    checkSlotRetryTimer = null
    // The release that armed this timer ran inside some organization's
    // sweep: leave that context behind so the retry fans out to every
    // organization like a tick instead of re-scanning only that one.
    behaviorOrganization.exit(() => {
      behaviorOperationSignal.exit(() => {
        if (!tickerStarted || releaseBackgroundPaused()) return
        void runEnabledBehaviorsOnce({ skipBusy: true, stagger: true, slotRetry: true }).then(
          () => undefined,
          (error) => console.error('[behaviors] check-slot retry sweep failed:', error),
        )
      })
    })
  }, CHECK_SLOT_RETRY_DELAY_MS)
}

// A launch shed for a full budget defers without backoff and retries when
// a slot frees; the busy reason stays visible in health meanwhile.
function recordCheckSlotBusy(key: BehaviorKey, display: string, checkTarget: string): void {
  const busy = checkSlotsBusyError(behaviorCheckSlots.stats().cap)
  console.log(`[behaviors] ${key} deferred for ${display}: ${busy.message}`)
  recordBehaviorFailure(key, 'operation', busy, checkTarget, { noBackoff: true })
  checkSlotRetryPending = true
}

export function setBehaviorCheckSlots(slots: CheckSemaphore): void {
  releaseCheckSlotListener()
  behaviorCheckSlots = slots
  releaseCheckSlotListener = slots.onRelease(onCheckSlotReleased)
}

export function getBehaviorCheckSlots(): CheckSemaphore {
  return behaviorCheckSlots
}

const LEGACY_PR_WAITER = 'behavior_pr_review_waiter:'
const LEGACY_PR_WAITER_AGE_MS = 2 * 60_000

function legacyPrWaiter(behavior: 'review-new-prs' | 'approve-prs', target: string): string {
  return `${LEGACY_PR_WAITER}${scopedMetaKey(`${behavior}:${target}`)}`
}

function waitForLegacyReviewSlot(behavior: 'review-new-prs' | 'approve-prs', target: string): string {
  const key = legacyPrWaiter(behavior, target)
  cachedStatement(db, 'INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, String(Date.now() + LEGACY_PR_WAITER_AGE_MS))
  return key
}

function tryLegacyReviewSlot(behavior: 'review-new-prs' | 'approve-prs', target: string): (() => void) | null {
  if (!process.env.POISE_NATIVE_CONTROL) return behaviorCheckSlots.tryAcquire('behavior')
  const booking: { release?: () => void } = {}
  try {
    return db.transaction(() => {
      const key = waitForLegacyReviewSlot(behavior, target)
      const range = prefixRange(LEGACY_PR_WAITER)
      cachedStatement(db, 'DELETE FROM meta WHERE key >= ? AND key < ? AND CAST(value AS INTEGER) < ?').run(...range, Date.now())
      const { count } = cachedStatement(db, `SELECT count(*) AS count FROM meta WHERE key >= ? AND key < ?
        AND rowid < (SELECT rowid FROM meta WHERE key = ?)`).get(...range, key) as { count: number }
      if (count >= behaviorCheckSlots.availableSlots('behavior')) return null
      const release = behaviorCheckSlots.tryAcquire('behavior')
      if (!release) return null
      booking.release = release
      cachedStatement(db, 'DELETE FROM meta WHERE key = ?').run(key)
      return release
    })()
  } catch (error) { booking.release?.(); throw error }
}

function trackClaim(
  behavior: ActiveClaim['behavior'],
  target: string,
  claimId: string,
): void {
  activeClaims.set(claimId, { behavior, target, launched: false })
}

function markClaimLaunched(claimId: string): void {
  const claim = activeClaims.get(claimId)
  if (claim) claim.launched = true
}

// Drop any check slot the active claim still owns.
function dropActiveClaim(claimId: string): void {
  const claim = activeClaims.get(claimId)
  if (!claim) return
  activeClaims.delete(claimId)
  claim.releaseCheckSlot?.()
}

function attachCheckSlotToClaim(claimId: string, release: () => void): void {
  const claim = activeClaims.get(claimId)
  if (!claim) {
    release()
    throw new Error(`check slot acquired for unknown claim ${claimId}`)
  }
  claim.releaseCheckSlot?.()
  claim.releaseCheckSlot = release
}

function restoreReviewCheckSlots(): void {
  for (const behavior of ['review-new-prs', 'approve-prs'] as const) {
    for (const claim of databaseListBehaviorLaunchClaims(behavior)) {
      if (!claim.launchReviewSlot || activeClaims.has(claim.claimId)) continue
      trackClaim(behavior, claim.target, claim.claimId)
      markClaimLaunched(claim.claimId)
      attachCheckSlotToClaim(claim.claimId, behaviorCheckSlots.claim('behavior'))
    }
  }
}

function releaseOwnedClaim(behavior: ActiveClaim['behavior'], target: string, claimId: string): boolean {
  dropActiveClaim(claimId)
  return releaseSeenOwned(behavior, target, claimId)
}

function completeOwnedClaim(behavior: ActiveClaim['behavior'], target: string, claimId: string): boolean {
  dropActiveClaim(claimId)
  return completeSeenOwned(behavior, target, claimId)
}

export const BEHAVIOR_REGISTRATION_GRACE_MS = 5 * 60_000
const BEHAVIOR_CLAIM_RENEWAL_MS = 2 * 60 * 60_000
const PR_OPERATION_EVALUATION_LEASE_MS = 65_000
// One behavior tick's per-PR work stays inside the CLI budget: evidence
// batches of ten fit the 30 s CLI budget under load, and preparation and
// approval launches run in small pools instead of fanning out over every
// candidate at once. Worker entries and later pickups yield to the event
// loop; shared async preparation can still release continuations together.
export const PR_READ_BATCH_SIZE = 10
export const REVIEW_PREPARE_CONCURRENCY = 5
export const APPROVE_FIRE_CONCURRENCY = 3
// Organizations start their ticks apart so their CLI bursts don't serialize
// on the main thread at the same minute boundary. The total spread stays
// well under the minute: release switching needs a quiet interval with no
// background work every minute, and short post-batch sweeps leave most of
// it empty.
export const BEHAVIOR_ORG_STAGGER_MS = 5_000
const PR_OPERATION_WAIT_MS = 10_000
const PR_OPERATION_RETRY_MS = 50
const RUNNING_AGENT_STATUSES = new Set(['pending', 'queued', 'running', 'in_progress'])
const FAILED_AGENT_STATUSES = new Set([
  'failed',
  'error',
  'cancelled',
  'canceled',
  'timed_out',
  'timeout',
])
const SUPERSEDED_AGENT_ERROR = 'pull-request head changed during behavior execution'

function upstreamBehavior(behavior: ActiveClaim['behavior']): BehaviorAgentLaunch {
  return behavior === 'review-new-prs' ? 'pr_review' : behavior === 'review-new-issues' ? 'issue_review' : 'pr_approve'
}

async function claimEligiblePrOperation(behavior: ActiveClaim['behavior'], target: string): Promise<string | null> {
  const deadline = Date.now() + PR_OPERATION_WAIT_MS
  while (!behaviorAborted() && isEnabled(behavior)) {
    const operationId = claimPrOperationOwned(target, prOperationEvaluationLeaseMs())
    if (operationId) return operationId
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    await waitForBehavior(new Promise<void>((resolveDelay) => {
      setTimeout(resolveDelay, Math.min(PR_OPERATION_RETRY_MS, remaining))
    }))
  }
  return null
}

function hasActiveAgentLaunchForPr(repo: string, pr: number): boolean {
  return (['review-new-prs', 'approve-prs'] as const).some((behavior) =>
    listBehaviorLaunchClaims(behavior).some((claim) =>
      claim.launchRepo === repo && claim.launchPr === pr))
}

function markLaunchIntent(
  behavior: ActiveClaim['behavior'],
  pr: DatastorePr,
  target: string,
  claimId: string,
  expectedHead: string,
  actor: string,
  slot: ReviewerSlot = 'primary',
  plannedSlots: ReviewerSlot[] = ['primary'],
  replacesFailedCallId?: string,
  reviewSlot?: string,
): boolean {
  const source = `poise:${behavior}` as const
  const startedAt = new Date().toISOString()
  const admitted = markBehaviorLaunchIntentOwned({
    key: behavior,
    target,
    claimId,
    launchBehavior: upstreamBehavior(behavior),
    repo: pr.repo,
    pr: pr.number,
    requestedAt: startedAt,
    expectedHead,
    actor,
    source,
    correlationId: claimId,
    replacesFailedCallId,
    reviewSlot,
  })
  if (!admitted) {
    // Best-effort reason: the claim above already fences live replay
    // reservations atomically, so a tick during replay preparation skips
    // instead of starting a duplicate worker.
    if (replayReservationActive(pr.repo, pr.number, upstreamBehavior(behavior))) {
      console.log(`[behaviors] ${behavior} skipped for ${pr.repo}#${pr.number} — a replay is in progress`)
    }
    return false
  }
  captureBehaviorAdmission({
    admissionKey: behavior === 'review-new-prs'
      ? scopedMetaKey(`${META_PREFIX}review_new_prs_panel:${pr.repo}#${pr.number}`)
      : behavior === 'approve-prs' && slot !== 'primary'
        // A fallback attempt opens its own firing, so the aggregate follows
        // the slot that ran instead of the failed slot before it.
        ? JSON.stringify([currentOrganization()?.login ?? null, behavior, target, slot])
        : JSON.stringify([currentOrganization()?.login ?? null, behavior, target]),
    nativeId: claimId, behavior, source, owner: currentOrganization()?.login ?? null,
    actor, repository: pr.repo, number: pr.number, head: expectedHead, slot, plannedSlots, startedAt,
  })
  return true
}

// One commit for the claim's reason and both leases: each commit waits for
// the disk on the server's thread (0.3–0.9 s on production).
function retainClaimSafely(claim: BehaviorLaunchClaim, error: string): void {
  db.transaction(() => {
    if (!claim.launchQuarantine) setBehaviorLaunchErrorOwned(claim.key, claim.target, claim.claimId, error)
    renewSeenOwned(
      claim.key,
      claim.target,
      claim.claimId,
      BEHAVIOR_CLAIM_RENEWAL_MS,
    )
    renewPrOperationOwned(claim.claimId, BEHAVIOR_CLAIM_RENEWAL_MS)
  })()
}

function completeClaimSafely(claim: BehaviorLaunchClaim, error: string | null = null): boolean {
  setBehaviorLaunchErrorOwned(claim.key, claim.target, claim.claimId, error)
  const completed = completeSeenOwned(claim.key, claim.target, claim.claimId)
  if (completed) dropActiveClaim(claim.claimId)
  return completed
}

function deadLetterClaim(claim: BehaviorLaunchClaim, error: string, observe = true): boolean {
  if (closedTargetIncidentRetired(claim.key, claim.target, claim.launchCorrelationId)) {
    retainClaimSafely(claim, error)
    return false
  }
  recordBehaviorDeadLetter(claim, error)
  const completed = completeClaimSafely(claim, error)
  if (completed && observe) captureBehaviorOutcome({ nativeId: claim.launchCorrelationId,
    state: 'held', activity: 'unknown', stateSource: 'native', callId: claim.launchCallId ?? undefined })
  return completed
}

// A replacement approval request settles the obsolete firing it replaced.
// The dead letter already retired as superseded with the replacement link;
// the ledger firing follows so it cannot stay held past its input. Activity
// stays unknown: the replacement proves the input is obsolete, never what
// the obsolete run published.
function settleSupersededApprovalFirings(results: DeadLetterReconcileResult[]): void {
  for (const result of results) {
    if (result.behavior !== 'approve-prs' || result.disposition !== 'superseded' || !result.replacement) continue
    const nativeId = result.correlationId
    const replacementId = result.replacement.correlationId
    if (!nativeId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(nativeId)) continue
    if (!replacementId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(replacementId)) continue
    const refs: LedgerReference[] = [{ kind: 'correlation', identity: replacementId, availability: 'available' }]
    const replacementCallId = result.replacement.callId
    if (replacementCallId && /^[0-9a-f]{32}$/.test(replacementCallId)) {
      refs.push({ kind: 'caller', identity: replacementCallId, availability: 'available' })
    }
    captureBehaviorOutcome({ nativeId, state: 'superseded', activity: 'unknown', stateSource: 'native',
      outcome: 'superseded', refs })
  }
}

// A closed pull request ends its failed review and approval firings as
// obsolete input, never as completed work. The dead-letter pass already
// retired the incident; the firing follows so it cannot stay held past its
// input. Activity stays unknown: closure proves the request is obsolete,
// never what the failed run published. The retained launch keeps fencing
// its input and no launch field is written, so an obsolete firing confers
// no completion privilege and clears no hold. The outcome is
// review_target_closed with a completion stamp so the ledger's closed-target
// path settles the panel: a generic superseded outcome would convert back
// to pending for a single-reviewer review-new-prs firing.
function settleOneClosedTargetFiring(
  behavior: string, target: string,
  nativeId: string | null, callId: string | null, completedAt: string,
): boolean {
  if (!nativeId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(nativeId)) return false
  if (!callId || !/^[0-9a-f]{32}$/.test(callId)) return false
  if (!Number.isFinite(Date.parse(completedAt))) return false
  // Guarded by the original launch contract: only the retained failed
  // launch this incident was recorded against settles its firing, and a
  // quarantined launch stays held for its own evidence to resolve.
  const failed = getFailedBehaviorLaunch(behavior, target)
  if (!failed || failed.launchCallId !== callId || failed.launchCorrelationId !== nativeId
    || failed.launchQuarantine
    || !failed.launchBehavior || !failed.launchRepo || !Number.isSafeInteger(failed.launchPr)
    || !failed.launchActor || !failed.launchSource || !failed.launchExpectedHead) return false
  return captureBehaviorOutcome({ nativeId, callId, state: 'superseded', activity: 'unknown', stateSource: 'native',
    outcome: 'review_target_closed', completedAt,
    refs: [{ kind: 'caller', identity: callId, availability: 'available' }] })
}

function settleClosedTargetFirings(results: DeadLetterReconcileResult[]): void {
  const completedAt = new Date().toISOString()
  for (const result of results) {
    if ((result.behavior !== 'review-new-prs' && result.behavior !== 'approve-prs')
      || result.disposition !== 'superseded' || result.replacement || result.open !== false) continue
    settleOneClosedTargetFiring(result.behavior, result.target,
      result.correlationId, result.callId, completedAt)
  }
}

/** Closed firings the ledger took, by launch: the retirement stamp they settled with. */
const settledClosedFirings = new Map<string, string>()

// Firings whose closed-PR incidents retired before this settlement existed:
// the reconcile pass excludes retired rows, so those firings never reach
// the fresh path above. Failed launches drive the scan — at most one row
// per behavior target — so every pass examines each without a LIMIT that
// could starve a backlog, and only rows still holding a matching failed
// launch are read. A reopened PR skips. The incident's retirement stamp is
// the stable completion time: every sweep passes here, and once the ledger
// took an outcome, repeating it would only cost writes.
function settleClosedTargetHistoricalFirings(closed: ReadonlySet<string>): void {
  // Read from each closed pull request's own launches (idx_behavior_seen_target)
  // to their superseded dead letters (idx_behavior_dead_letters_superseded);
  // CROSS JOIN keeps that order, which SQLite would otherwise reverse.
  // Dead letters are kept forever, and reading all of them for every closed
  // pull request took 80-160 ms on production.
  const select = cachedStatement(db, `
    SELECT seen.key AS behavior, seen.target AS target,
      seen.launch_repo AS repo, seen.launch_pr AS pr,
      seen.launch_correlation_id AS correlation_id, seen.launch_call_id AS call_id,
      dead.resolution_evidence AS resolution_evidence, dead.retired_at AS retired_at
    FROM behavior_seen AS seen
    CROSS JOIN behavior_dead_letters AS dead
      ON dead.behavior = seen.key AND dead.target = seen.target
      AND dead.correlation_id = seen.launch_correlation_id
      AND dead.call_id = seen.launch_call_id
    WHERE seen.launch_repo = ? AND seen.launch_pr = ?
      AND seen.key IN ('review-new-prs', 'approve-prs')
      AND seen.claim_id = ''
      AND seen.launch_error IS NOT NULL
      AND seen.launch_outcome IS NULL
      AND dead.retired_at IS NOT NULL
      AND dead.resolution = 'superseded'
      AND dead.resolution_evidence LIKE '%"open":false%'
    ORDER BY dead.retired_at ASC, dead.id ASC
  `)
  const rows = [...closed].flatMap((ref) => {
    const match = /^(.+)#(\d+)$/.exec(ref)
    return match ? select.all(match[1], Number(match[2])) : []
  }) as Array<{
    behavior: string, target: string, repo: string | null, pr: number | null,
    correlation_id: string, call_id: string,
    resolution_evidence: string, retired_at: string,
  }>
  // A launch held again after its incident retired has several, oldest first:
  // the last one stands.
  const lastClosure = new Map<string, typeof rows[number]>()
  for (const row of rows) {
    let evidence: { open?: unknown, replacedBy?: unknown } | null = null
    try {
      evidence = JSON.parse(row.resolution_evidence) as { open?: unknown, replacedBy?: unknown }
    } catch {
      continue
    }
    if (evidence?.open !== false || evidence?.replacedBy) continue
    if (row.repo === null || row.pr === null || !closed.has(`${row.repo}#${row.pr}`)) continue
    lastClosure.set(row.correlation_id, row)
  }
  for (const [nativeId, row] of lastClosure) {
    if (settledClosedFirings.get(nativeId) === row.retired_at) continue
    if (settleOneClosedTargetFiring(row.behavior, row.target, nativeId, row.call_id, row.retired_at)) {
      settledClosedFirings.set(nativeId, row.retired_at)
    }
  }
}

function recordQuarantineIncident(claim: BehaviorLaunchClaim, error: string, callId: string | null): void {
  if (claim.launchQuarantine === 'invalid_result') return
  const updated = cachedStatement(db, `
    UPDATE behavior_dead_letters SET error = ?, call_id = COALESCE(call_id, ?)
    WHERE behavior = ? AND target = ? AND correlation_id = ? AND retired_at IS NULL
  `).run(error.slice(-4_000), callId, claim.key, claim.target, claim.launchCorrelationId)
  if (!updated.changes) recordBehaviorDeadLetter(claim, error, callId)
}

function retireQuarantineIncident(claim: BehaviorLaunchClaim): void {
  cachedStatement(db, `
    UPDATE behavior_dead_letters SET retired_at = ?
    WHERE behavior = ? AND target = ? AND correlation_id = ? AND retired_at IS NULL
  `).run(new Date().toISOString(), claim.key, claim.target, claim.launchCorrelationId)
}

function terminalAgentStatus(status?: string | null): boolean {
  const value = status?.toLowerCase() || ''
  return ['completed', 'superseded', 'invalid'].includes(value) || FAILED_AGENT_STATUSES.has(value)
}

// Unreadable evidence cannot later become proof that nothing ran. A result
// attributable to this launch is held for a person once it contradicts the
// launch contract; rewriting or rotating Caller logs cannot clear that fact.
function quarantineClaim(
  claim: BehaviorLaunchClaim,
  kind: NonNullable<BehaviorLaunchClaim['launchQuarantine']>,
  error: string,
  callId: string | null = claim.launchCallId,
  mayRun = true,
): void {
  const changed = db.transaction(() => {
    if (!quarantineBehaviorLaunchOwned(claim.key, claim.target, claim.claimId, kind, error, mayRun)) return false
    if (kind === 'invalid_result' && !claim.launchCallId && callId) {
      linkBehaviorLaunchCallOwned(claim.key, claim.target, claim.claimId, callId)
    }
    recordQuarantineIncident(claim, error, callId)
    // Uncertainty, not success: a quarantine must not release a hold.
    clearBehaviorFailureKeepHold(claim.key as BehaviorKey, claim.target)
    return true
  })()
  if (changed) captureBehaviorOutcome({ nativeId: claim.launchCorrelationId,
    state: kind === 'invalid_result' ? 'held' : 'unknown', activity: 'unknown', stateSource: 'native', callId: callId ?? undefined })
  retainClaimSafely({ ...claim, launchQuarantine: kind }, error)
}

function quarantineBlocksLogCorrection(behavior: string, target: string): boolean {
  return !!cachedStatement(db, `
    SELECT 1 FROM behavior_seen
    WHERE key = ? AND target = ? AND (launch_quarantine = 'invalid_result'
      OR (launch_quarantine = 'unreadable' AND claim_id <> ''))
  `).get(behavior, target)
}

// Approval keys change with commits and author responses. A durable hold
// belongs to the PR, even if an earlier runtime closed its owned claim.
function invalidPrResultHoldDetail(repo: string, pr: number): {
  callId: string | null, head: string, error: string | null,
} | null {
  const row = cachedStatement(db, `
    SELECT launch_call_id AS callId, launch_expected_head AS head, launch_error AS error
    FROM behavior_seen
    WHERE key IN ('review-new-prs', 'approve-prs') AND (
      (launch_repo = ? AND launch_pr = ? AND launch_quarantine = 'invalid_result')
      OR (target = ? AND launch_requested_at IS NULL AND launch_quarantine IS NOT NULL)
    )
    LIMIT 1
  `).get(repo, pr, `${repo}#${pr}`) as { callId: string | null, head: string, error: string | null } | undefined
  return row ?? null
}

// Invalid terminal results keep ownership and coverage without using a
// worker slot. Unreadable evidence can still hide a running worker.
function runningIssueReviewCount(): number {
  return listBehaviorLaunchClaims(ISSUES_KEY).filter((claim) => !claim.launchQuarantine || claim.launchQuarantineMayRun).length
    + failedBehaviorLaunches(ISSUES_KEY).filter((claim) => claim.launchQuarantine && claim.launchQuarantineMayRun).length
}

type AgentLogSnapshot = Awaited<ReturnType<typeof fetchAgentLogSnapshot>>

class BehaviorLogFeedError extends Error {}

/** One call's evidence, the same in the whole history as in the call's own
 *  read. The whole history leaves out progress events (server/agent.ts), so
 *  they are no part of the comparison. */
function sameCallEvidence(history: AgentLogSnapshot['entries'][number] | undefined, call: AgentLogSnapshot['entries'][number]): boolean {
  if (!history) return false
  const { progress: _history, ...recorded } = history
  const { progress: _call, ...read } = call
  return isDeepStrictEqual(recorded, read)
}

async function readBehaviorLogSnapshot(fresh = false): Promise<AgentLogSnapshot> {
  try {
    return await fetchAgentLogSnapshot({ signal: behaviorSignal(), fresh })
  } catch (cause) {
    throw new BehaviorLogFeedError(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}
type AgentLogIdentity = Parameters<typeof quarantinedLogMayMatch>[1]

// A malformed duplicate makes even a valid row with that identity uncertain.
// An unidentifiable row prevents absence proofs, but does not invalidate a
// separately validated, authoritative result.
function logQuarantine(snapshot: AgentLogSnapshot, identity: AgentLogIdentity, authoritative = false) {
  return snapshot.quarantined.find((row) =>
    (identity.id && row.id === identity.id)
    || (identity.correlationId && row.correlationId === identity.correlationId)
    || (!authoritative && quarantinedLogMayMatch(row, identity)))
}

// Contradictory duplicates can connect multiple call IDs through one
// correlation. A terminal result never proves those other workers stopped.
function quarantineEvidence(snapshot: AgentLogSnapshot, claim: BehaviorLaunchClaim, observed?: LogEntry) {
  const rows = [
    ...snapshot.entries.map((row) => ({ id: row.id, correlationId: row.correlation_id, status: row.status, error: null as string | null })),
    ...snapshot.quarantined,
  ]
  const ids = new Set([claim.launchCallId, observed?.id].filter((id): id is string => !!id))
  const correlations = new Set([claim.launchCorrelationId])
  let changed = true
  while (changed) {
    changed = false
    for (const row of rows) {
      if (!(row.id && ids.has(row.id)) && !(row.correlationId && correlations.has(row.correlationId))) continue
      if (row.id && !ids.has(row.id)) { ids.add(row.id); changed = true }
      if (row.correlationId && !correlations.has(row.correlationId)) { correlations.add(row.correlationId); changed = true }
    }
  }
  const matching = rows.filter((row) => (row.id && ids.has(row.id)) || (row.correlationId && correlations.has(row.correlationId)))
  return {
    terminal: matching.find((row) => row.error !== null && terminalAgentStatus(row.status)),
    mayRun: matching.length === 0 || matching.some((row) => !terminalAgentStatus(row.status)),
    hasLiveEvidence: matching.some((row) => !terminalAgentStatus(row.status)),
  }
}

function claimLogIdentity(claim: BehaviorLaunchClaim): AgentLogIdentity {
  return { id: claim.launchCallId, correlationId: claim.launchCorrelationId,
    repo: claim.launchRepo, prId: String(claim.launchPr), behavior: claim.launchBehavior }
}

function reconcileQuarantinedReviewSlot(claim: BehaviorLaunchClaim, snapshot: AgentLogSnapshot): void {
  const requestedAt = Date.parse(claim.launchRequestedAt)
  if (!claim.launchReviewSlot || !Number.isFinite(requestedAt)
    || claim.launchCorrelationId !== claim.claimId || claim.launchSource !== `poise:${claim.key}`) return
  const identity = claimLogIdentity(claim)
  const matching = snapshot.quarantined.filter((row) => quarantinedLogMayMatch(row, identity))
  if (matching.length !== 1) return
  const [row] = matching
  const release = row.resourceRelease
  const startedAt = Date.parse(row.startedAt ?? '')
  if (!release || !row.id || (claim.launchCallId && row.id !== claim.launchCallId)
    || row.correlationId !== claim.launchCorrelationId || row.repo !== claim.launchRepo
    || row.prId !== String(claim.launchPr) || row.behavior !== claim.launchBehavior || row.source !== claim.launchSource
    || release.actor.toLowerCase() !== claim.launchActor.toLowerCase() || release.expectedHead !== claim.launchExpectedHead
    || !Number.isFinite(startedAt) || startedAt < requestedAt
    || Date.parse(release.settledAt) < startedAt
    || snapshot.entries.some((call) => call.id === row.id || call.correlation_id === row.correlationId)) return

  if (releaseQuarantinedReviewSlotOwned(claim, row.id)) {
    const active = activeClaims.get(claim.claimId)
    active?.releaseCheckSlot?.()
    if (active) active.releaseCheckSlot = undefined
  }
}

// A row at least as new as the launch records that launch's failure. An older
// one is an earlier attempt's and says nothing about this launch.
function launchFailureRecorded(claim: BehaviorLaunchClaim): boolean {
  const failure = readBehaviorFailure(claim.key as BehaviorKey, claim.target)
  return failure !== null && failure.lastFailureAtMs >= Date.parse(claim.launchRequestedAt)
}

// A closed failed claim has no owner token. Its call, correlation, and
// launch watermark jointly prevent a late read from changing a newer launch.
function quarantineFailedClaim(
  claim: BehaviorLaunchClaim,
  kind: NonNullable<BehaviorLaunchClaim['launchQuarantine']>,
  error: string,
  mayRun = false,
): void {
  if (kind === 'unreadable' && claim.launchError === REVIEW_BUDGET_STOPPED) error = REVIEW_BUDGET_STOPPED
  const changed = db.transaction(() => {
    const changed = cachedStatement(db, `
      UPDATE behavior_seen
      SET launch_quarantine_may_run = CASE WHEN launch_quarantine IS NULL THEN ? ELSE MAX(launch_quarantine_may_run, ?) END,
          launch_quarantine = CASE WHEN launch_quarantine = 'invalid_result' THEN launch_quarantine ELSE ? END,
          launch_error = CASE WHEN launch_quarantine = 'invalid_result' THEN launch_error ELSE ? END
      WHERE key = ? AND target = ? AND claim_id = '' AND launch_outcome IS NULL
        AND launch_call_id = ? AND launch_correlation_id = ? AND launch_requested_at = ?
    `).run(Number(mayRun), Number(mayRun), kind, error, claim.key, claim.target, claim.launchCallId, claim.launchCorrelationId, claim.launchRequestedAt)
    if (changed.changes) {
      recordQuarantineIncident(claim, error, claim.launchCallId)
      // Uncertainty, not success: a quarantine must not release a hold.
      // An unreadable log says nothing new about a recorded failure: its row stays as it was.
      if (kind !== 'unreadable' || !launchFailureRecorded(claim)) clearBehaviorFailureKeepHold(claim.key as BehaviorKey, claim.target)
    }
    return changed.changes !== 0
  })()
  if (changed) captureBehaviorOutcome({ nativeId: claim.launchCorrelationId,
    state: kind === 'invalid_result' ? 'held' : 'unknown', activity: 'unknown', stateSource: 'native',
    callId: claim.launchCallId ?? undefined })
}

function quarantineFailedLog(snapshot: AgentLogSnapshot, claim: BehaviorLaunchClaim, observed?: LogEntry): boolean {
  const quarantine = logQuarantine(snapshot, claimLogIdentity(claim), observed !== undefined)
  if (!quarantine) return false
  const attributable = quarantine.correlationId === claim.launchCorrelationId
    || (!!quarantine.id && quarantine.id === claim.launchCallId)
  quarantineFailedClaim(claim, attributable ? 'invalid_result' : 'unreadable',
    `agent log row quarantined: ${quarantine.error}`, quarantineEvidence(snapshot, claim, observed).hasLiveEvidence)
  return true
}

// Exact readable evidence restores normal reconciliation; absence and
// conflicting identities do not. The linked call remains in the launch ledger.
function unambiguousAgentCall(snapshot: AgentLogSnapshot, call: LogEntry): boolean {
  return !logQuarantine(snapshot, { id: call.id, correlationId: call.correlation_id }, true)
    && snapshot.entries.filter((row) => row.id === call.id || row.correlation_id === call.correlation_id).length === 1
}

function restoreReadableClaim(claim: BehaviorLaunchClaim, call: LogEntry, snapshot: AgentLogSnapshot): boolean {
  if (!unambiguousAgentCall(snapshot, call)) return false
  return db.transaction(() => {
    if (!clearUnreadableBehaviorLaunchOwned(claim.key, claim.target, claim.claimId, call.id)) return false
    retireQuarantineIncident(claim)
    return true
  })()
}

// A previously failed launch may also encounter a transient feed outage.
// Restore only its exact terminal failure, leaving ordinary no-action policy
// to decide whether it can retry. Running rows cannot revive closed ownership.
function restoreReadableFailedClaim(claim: BehaviorLaunchClaim, call: LogEntry | undefined, snapshot: AgentLogSnapshot): void {
  if (closedTargetIncidentRetired(claim.key, claim.target, claim.launchCorrelationId)) return
  if (claim.launchQuarantine !== 'unreadable' || !call
    || !FAILED_AGENT_STATUSES.has(call.status.toLowerCase())
    || call.error_code === 'invalid_agent_result'
    || !unambiguousAgentCall(snapshot, call)
    || call.id !== claim.launchCallId
    || call.behavior !== claim.launchBehavior
    || call.repo !== claim.launchRepo
    || String(call.pr_id || '') !== String(claim.launchPr)
    || String(call.actor || '').toLowerCase() !== claim.launchActor.toLowerCase()
    || call.source !== claim.launchSource
    || call.correlation_id !== claim.launchCorrelationId
    || (call.expected_head || '') !== claim.launchExpectedHead
    || !Number.isFinite(Date.parse(claim.launchRequestedAt))
    || !Number.isFinite(Date.parse(agentCallStartedAt(call)))
    || Date.parse(agentCallStartedAt(call)) < Date.parse(claim.launchRequestedAt)) return
  const message = claim.launchError === REVIEW_BUDGET_STOPPED ? REVIEW_BUDGET_STOPPED
    : call.error || `agent call terminated with status ${call.status.toLowerCase()}`
  db.transaction(() => {
    const changed = cachedStatement(db, `
      UPDATE behavior_seen SET launch_quarantine = NULL, launch_error = ?, launch_quarantine_may_run = 1
      WHERE key = ? AND target = ? AND claim_id = '' AND launch_quarantine = 'unreadable'
        AND launch_call_id = ? AND launch_correlation_id = ? AND launch_requested_at = ?
        AND launch_outcome IS NULL
    `).run(message, claim.key, claim.target, claim.launchCallId, claim.launchCorrelationId, claim.launchRequestedAt)
    if (!changed.changes) return
    recordQuarantineIncident(claim, message, call.id)
    const retryFailure = claim.key === ISSUES_KEY
      ? call.error_code !== 'stopped' && (call.receipts != null || !HELD_ISSUE_REVIEW_ERRORS.has(call.error_code || ''))
      : (!boundedReviewFailure(call) || budgetExhaustedProvenNoAction(call)) && call.error_code !== 'review_packet_too_large'
    if (message !== REVIEW_BUDGET_STOPPED && retryFailure && !launchFailureRecorded(claim)) recordBehaviorFailure(claim.key as BehaviorKey, 'worker', message, claim.target,
      claim.key === ISSUES_KEY ? { errorCode: call.error_code, held: !issueFailureCanRetry(claim.target, call), callId: call.id } : {})
  })()
}

// A published change request from a capacity-bounded packet: genuine
// findings with required source still uncovered. Launch records settle it
// as a change request; the ledger keeps the `incomplete` disposition.
function partialReviewFindings(call: LogEntry): boolean {
  return call.action === 'requested_changes' && call.outcome === 'incomplete'
    && (call.artifact?.review_response as Record<string, unknown> | undefined)?.coverage === 'incomplete'
}

function partialReviewComment(call: LogEntry): boolean {
  return ['pr_review', 'pr_approve'].includes(call.behavior || '')
    && call.action === 'reviewed_clean' && call.outcome === 'incomplete'
    && (call.artifact?.review_response as Record<string, unknown> | undefined)?.coverage === 'incomplete'
}

function clearCompletedUnreadableHold(claim: BehaviorLaunchClaim, call: LogEntry, snapshot: AgentLogSnapshot): boolean {
  if (claim.launchQuarantine === 'invalid_result') return false
  const actions = claim.launchBehavior === 'issue_review'
    ? new Map([['commented', 'commented']])
    : claim.launchBehavior === 'pr_review'
      ? new Map([['reviewed_clean', 'clean'], ['requested_changes', 'changes_requested']])
      : new Map([['approved', 'approved'], ['requested_changes', 'changes_requested']])
  if (!unambiguousAgentCall(snapshot, call)
    || call.id !== claim.launchCallId
    || call.behavior !== claim.launchBehavior
    || call.repo !== claim.launchRepo
    || String(call.pr_id || '') !== String(claim.launchPr)
    || String(call.actor || '').toLowerCase() !== claim.launchActor.toLowerCase()
    || call.source !== claim.launchSource
    || call.correlation_id !== claim.launchCorrelationId
    || (call.expected_head || '') !== claim.launchExpectedHead
    || !Number.isFinite(Date.parse(claim.launchRequestedAt))
    || !Number.isFinite(Date.parse(agentCallStartedAt(call)))
    || Date.parse(agentCallStartedAt(call)) < Date.parse(claim.launchRequestedAt)
    || call.status.toLowerCase() !== 'completed'
    || (actions.get(call.action || '') !== (partialReviewFindings(call) ? 'changes_requested' : call.outcome)
      && !partialReviewComment(call))
    || !Number.isFinite(Date.parse(call.completed_at || ''))
    || (claim.launchBehavior !== 'issue_review' && call.head_sha !== claim.launchExpectedHead)) {
    quarantineFailedClaim(claim, 'invalid_result',
      'completed agent evidence is ambiguous or contradicts the persisted launch contract',
      quarantineEvidence(snapshot, claim, call).hasLiveEvidence)
    return false
  }
  if (call.outcome === 'published' || call.outcome === 'no_changes' || call.outcome === 'target_closed'
    || call.outcome === 'native_action' || call.outcome === 'repair_queue_blocked') {
    throw new Error('native chain outcomes cannot settle a legacy review claim')
  }
  // A recovered completion settles the launch record itself, not just the
  // incident and the firing: without the outcome, action, completion time
  // and head, the approval basis and round accounting would still see no
  // completed work. The retired incident keeps the original failure text.
  const settled = cachedStatement(db, `
    UPDATE behavior_seen SET launch_quarantine = NULL, launch_error = NULL,
      launch_outcome = ?, launch_action = ?, launch_completed_at = ?, launch_head_sha = ?
    WHERE key = ? AND target = ? AND claim_id = '' AND launch_outcome IS NULL AND launch_error IS NOT NULL
      AND launch_call_id = ? AND launch_correlation_id = ? AND launch_requested_at = ?
  `).run(partialReviewFindings(call) ? 'changes_requested' : call.outcome, call.action, call.completed_at, call.head_sha,
    claim.key, claim.target, claim.launchCallId, claim.launchCorrelationId, claim.launchRequestedAt)
  if (settled.changes !== 1) return false
  captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
    state: 'completed', activity: 'settled', stateSource: 'native', outcome: call.outcome,
    head: call.head_sha, completedAt: call.completed_at })
  return true
}

function failedBehaviorLaunches(behavior: string): BehaviorLaunchClaim[] {
  const rows = cachedStatement(db, `
    SELECT target FROM behavior_seen AS launch INDEXED BY idx_behavior_seen_failed_launches
    WHERE key = ? AND claim_id = '' AND launch_call_id IS NOT NULL
      AND launch_requested_at IS NOT NULL AND launch_error IS NOT NULL AND launch_outcome IS NULL
      AND (launch_quarantine IS NOT NULL OR EXISTS (
        SELECT 1 FROM behavior_dead_letters AS incident
        WHERE incident.behavior = launch.key AND incident.target = launch.target
          AND incident.correlation_id = launch.launch_correlation_id AND incident.retired_at IS NULL
          AND (incident.call_id IS NULL OR incident.call_id = launch.launch_call_id)
      ))
  `).all(behavior) as Array<{ target: string }>
  return rows.map(({ target }) => getFailedBehaviorLaunch(behavior, target))
    .filter((claim): claim is BehaviorLaunchClaim => claim !== null && organizationOwns(claim.launchRepo))
}

// Retained failed launches for one pull request, whether or not their
// incidents already retired: superseding an incident settles its firing,
// but the retained launch keeps fencing its input against blind relaunch.
function retainedFailedLaunchesForPr(behavior: string, repo: string, pr: number): BehaviorLaunchClaim[] {
  const rows = cachedStatement(db, `
    SELECT target FROM behavior_seen AS launch
    WHERE key = ? AND claim_id = '' AND launch_call_id IS NOT NULL
      AND launch_requested_at IS NOT NULL AND launch_error IS NOT NULL AND launch_outcome IS NULL
      AND launch_repo = ? AND launch_pr = ?
  `).all(behavior, repo, pr) as Array<{ target: string }>
  return rows.map(({ target }) => getFailedBehaviorLaunch(behavior, target))
    .filter((claim): claim is BehaviorLaunchClaim => claim !== null && organizationOwns(claim.launchRepo))
}

function quarantinedIssueReviews(): BehaviorLaunchClaim[] {
  const active = listBehaviorLaunchClaims(ISSUES_KEY).filter((claim) => claim.launchQuarantine)
  return [...active, ...failedBehaviorLaunches(ISSUES_KEY).filter((claim) => claim.launchQuarantine)]
}

function agentCallStartedAt(call: LogEntry): string {
  return String(call.started_at_precise || call.started_at || '')
}

async function reconcileBehaviorLaunchClaims(
  behavior: 'review-new-prs' | 'approve-prs',
  fresh = false,
): Promise<void> {
  const heldSlots: BehaviorLaunchClaim[] = []
  const quotaHolds: BehaviorLaunchClaim[] = []
  const claims = listBehaviorLaunchClaims(behavior).filter((claim) => {
    if (claim.launchQuarantine !== 'invalid_result') return true
    retainClaimSafely(claim, claim.launchError || 'invalid agent result remains held')
    if (claim.launchReviewSlot) heldSlots.push(claim)
    if (claim.launchError?.includes('lacks its authoritative review continuation evidence')) quotaHolds.push(claim)
    return false
  })
  const deadLetters = listBehaviorDeadLetters(500).filter(
    (letter) => letter.behavior === behavior && letter.callId !== null
      && !quarantineBlocksLogCorrection(letter.behavior, letter.target),
  )
  const failedClaims = failedBehaviorLaunches(behavior).filter((claim) => claim.launchQuarantine !== 'invalid_result')
  if (claims.length === 0 && heldSlots.length === 0 && quotaHolds.length === 0 && deadLetters.length === 0 && failedClaims.length === 0) return

  let snapshot: AgentLogSnapshot
  try {
    snapshot = await readBehaviorLogSnapshot(fresh)
  } catch (error) {
    const message = `agent log reconciliation unavailable: ${error instanceof Error ? error.message : String(error)}`
    for (const claim of claims) quarantineClaim(claim, 'unreadable', message)
    for (const failed of failedClaims) quarantineFailedClaim(failed, 'unreadable', message)
    throw error
  }
  for (const claim of heldSlots) reconcileQuarantinedReviewSlot(claim, snapshot)
  for (const claim of quotaHolds) {
    const call = snapshot.entries.find(row => row.id === claim.launchCallId)
    if (call && await recoverChangedQuotaHold(behavior, claim, call, snapshot)) {
      settleRecoveredReview(behavior, claim, call, true)
    }
  }
  if (claims.length === 0 && deadLetters.length === 0 && failedClaims.length === 0) return
  const logs = snapshot.entries
  for (const failed of failedClaims) {
    const call = logs.find((row) => row.id === failed.launchCallId)
    if (!quarantineFailedLog(snapshot, failed, call)) restoreReadableFailedClaim(failed, call, snapshot)
  }
  // Which sign-in a failed call counts against is decided by its model's
  // provider; a log row can name a model the catalog has since retired.
  const catalogForCalls: Catalog | null = await loadCatalog().catch(() => null)

  let recoveredDeadLetter = false
  const expectedActions = behavior === 'review-new-prs'
    ? new Map([['reviewed_clean', 'clean'], ['requested_changes', 'changes_requested']])
    : new Map([['approved', 'approved'], ['requested_changes', 'changes_requested']])
  const newestLetters = new Map<string, string>()
  for (const letter of deadLetters) {
    if (!newestLetters.has(letter.target)) newestLetters.set(letter.target, letter.id)
  }
  for (const letter of deadLetters) {
    const call = logs.find((row) => row.status.toLowerCase() === 'completed'
      && (row.id.toLowerCase() === letter.callId || (!!letter.correlationId && row.correlation_id === letter.correlationId)))
      ?? logs.find((row) => row.id.toLowerCase() === letter.callId)
    const failed = getFailedBehaviorLaunch(letter.behavior, letter.target)
    if (failed?.launchCallId === letter.callId && failed.launchCorrelationId === letter.correlationId
      && quarantineFailedLog(snapshot, failed, call)) continue
    if (call?.status.toLowerCase() === 'completed' && failed?.launchCallId === letter.callId
      && failed.launchCorrelationId === letter.correlationId
      && !clearCompletedUnreadableHold(failed, call, snapshot)) continue
    if (call && FAILED_AGENT_STATUSES.has(call.status.toLowerCase())
      && unambiguousAgentCall(snapshot, call)
      && !failed?.launchQuarantine
      && call.behavior === upstreamBehavior(behavior)
      && call.repo === letter.repo && String(call.pr_id || '') === String(letter.pr)
      && call.actor?.toLowerCase() === letter.actor?.toLowerCase()
      && call.source === letter.source && call.correlation_id === letter.correlationId
      && newestLetters.get(letter.target) === letter.id) {
      refreshFailureDiagnostic(behavior, letter.target, call)
    }
    const completedAt = String(call?.completed_at || '')
    const action = String(call?.action || '')
    const outcome = call && partialReviewFindings(call) ? 'changes_requested' : String(call?.outcome || '')
    if (call?.status.toLowerCase() === 'completed'
      && !logQuarantine(snapshot, { id: call.id, correlationId: call.correlation_id }, true)
      && call.behavior === upstreamBehavior(behavior)
      && call.repo === letter.repo
      && String(call.pr_id || '') === String(letter.pr)
      && String(call.actor || '').toLowerCase() === String(letter.actor || '').toLowerCase()
      && call.source === letter.source
      && call.correlation_id === letter.correlationId
      && (expectedActions.get(action) === outcome || partialReviewComment(call))
      && SHA_PATTERN.test(String(call.head_sha || '').toLowerCase())
      && Number.isFinite(Date.parse(completedAt))) {
      if (retireBehaviorDeadLetter(letter.id)) {
        if (call.actor) clearBehaviorFailure(behavior, letter.target, call.actor)
        else clearBehaviorFailureKeepHold(behavior, letter.target)
        recoveredDeadLetter = true
      }
    }
  }
  if (recoveredDeadLetter
    && !listBehaviorDeadLetters(500).some((letter) => letter.behavior === behavior)) {
    clearBehaviorFailure(behavior)
  }

  for (const claim of claims) {
    if (claim.launchBehavior !== upstreamBehavior(behavior)
      || !claim.launchRepo
      || !Number.isSafeInteger(claim.launchPr)
      || claim.launchPr <= 0
      || !SHA_PATTERN.test(claim.launchExpectedHead)
      || !GITHUB_USERNAME_PATTERN.test(claim.launchActor)
      || claim.launchSource !== `poise:${behavior}`
      || claim.launchCorrelationId !== claim.claimId
      || (claim.launchCallId !== null && !/^[0-9a-f]{32}$/.test(claim.launchCallId))) {
      deadLetterClaim(claim, 'launch correlation metadata is invalid; retained to prevent duplicate launch')
      continue
    }
    const requestedAtMs = Date.parse(claim.launchRequestedAt)
    if (!Number.isFinite(requestedAtMs)) {
      deadLetterClaim(claim, 'launch watermark is invalid; retained to prevent duplicate launch')
      continue
    }

    const candidates = logs.filter(
      (row) => row.correlation_id === claim.launchCorrelationId,
    )
    let call = claim.launchCallId
      ? candidates.find((row) => row.id.toLowerCase() === claim.launchCallId)
      : undefined
    const observed = call ?? (candidates.length === 1 ? candidates[0] : undefined)
    const quarantine = logQuarantine(snapshot, {
      ...claimLogIdentity(claim), id: claim.launchCallId ?? observed?.id ?? null,
    }, observed !== undefined)
    const ambiguousCompletion = claim.launchQuarantine === 'unreadable'
      ? logs.find((row) => row.status.toLowerCase() === 'completed'
        && (row.correlation_id === claim.launchCorrelationId || row.id === claim.launchCallId)
        && (!unambiguousAgentCall(snapshot, row)
          || (!!claim.launchCallId && row.id !== claim.launchCallId)
          || row.correlation_id !== claim.launchCorrelationId))
      : undefined
    if (ambiguousCompletion) {
      quarantineClaim(claim, 'invalid_result',
        'completed agent evidence conflicts with another record for the same launch',
        claim.launchCallId ?? ambiguousCompletion.id, quarantineEvidence(snapshot, claim, ambiguousCompletion).mayRun)
      continue
    }
    if (quarantine) {
      const evidence = quarantineEvidence(snapshot, claim, observed)
      quarantineClaim(claim, evidence.terminal ? 'invalid_result' : 'unreadable',
        `agent log row quarantined: ${evidence.terminal?.error || quarantine.error}`,
        claim.launchCallId ?? observed?.id ?? evidence.terminal?.id ?? null, evidence.mayRun)
      reconcileQuarantinedReviewSlot(claim, snapshot)
      continue
    }
    if (claim.launchQuarantine === 'unreadable' && !observed) {
      retainClaimSafely(claim, claim.launchError || 'agent evidence remains unreadable')
      continue
    }

    if (!call) {
      if (claim.launchReviewSlot && candidates.length === 0) {
        retainClaimSafely(claim, 'original managed review Call is missing; review capacity remains reserved')
        continue
      }
      if (claim.launchCallId) {
        const ageMs = Date.now() - requestedAtMs
        if (ageMs < BEHAVIOR_CLAIM_RENEWAL_MS) {
          retainClaimSafely(claim, 'awaiting linked agent call visibility')
        } else {
          deadLetterClaim(
            claim,
            'linked agent call remained missing for the full launch lease; retained to prevent duplicate launch',
          )
        }
        continue
      }
      if (candidates.length > 1) {
        deadLetterClaim(
          claim,
          `ambiguous correlation id matched ${candidates.length} agent calls; retained to prevent duplicate launch`,
        )
        continue
      }
      if (candidates.length === 0) {
        const ageMs = Date.now() - requestedAtMs
        if (ageMs < BEHAVIOR_REGISTRATION_GRACE_MS) {
          retainClaimSafely(claim, 'awaiting agent call registration')
        } else {
          const message = 'agent call did not register before the launch deadline'
          recordBehaviorDeadLetter(claim, message)
          if (releaseOwnedClaim(behavior, claim.target, claim.claimId)) {
            recordBehaviorFailure(behavior, 'worker', message, claim.target)
          }
        }
        continue
      }

      call = candidates[0]
      if (!linkBehaviorLaunchCallOwned(claim.key, claim.target, claim.claimId, call.id)) {
        continue
      }
      claim.launchCallId = call.id
    }

    const linkedStartedAtMs = Date.parse(agentCallStartedAt(call))
    if (call.behavior !== claim.launchBehavior
      || call.repo !== claim.launchRepo
      || String(call.pr_id || '') !== String(claim.launchPr)
      || String(call.actor || '').toLowerCase() !== claim.launchActor.toLowerCase()
      || call.source !== claim.launchSource
      || call.correlation_id !== claim.launchCorrelationId
      || call.expected_head !== claim.launchExpectedHead
      || !Number.isFinite(linkedStartedAtMs)
      || linkedStartedAtMs < requestedAtMs) {
      quarantineClaim(claim, terminalAgentStatus(call.status) ? 'invalid_result' : 'unreadable',
        'linked agent call does not match the persisted launch contract; retained to prevent duplicate launch', call.id,
        quarantineEvidence(snapshot, claim, call).mayRun)
      continue
    }

    const status = call.status.toLowerCase()
    if (claim.launchReviewSlot && status !== 'running' && !resourceReleaseProven({ ...call, completedAt: Date.parse(call.completed_at ?? '') }, true)) {
      retainClaimSafely(claim, 'review worker release is awaiting its original Caller resource receipt')
      continue
    }
    if (claim.launchReviewSlot && (yieldedReview(call) ?? yieldedFinalization(call)) && unambiguousAgentCall(snapshot, call)) {
      const link = call.artifact?.review_resume as { slot?: string } | undefined
      if (link?.slot !== claim.launchReviewSlot) {
        quarantineClaim(claim, 'invalid_result', 'review checkpoint belongs to a different launch slot', call.id, false)
        continue
      }
      const quotaReset = reviewFinalizationQuotaReset(call.artifact)
      const waitingForQuota = quotaReset !== null && quotaReset > Date.now()
      const released = db.transaction(() => {
        if (!releaseSeenOwned(behavior, claim.target, claim.claimId)) return false
        if (waitingForQuota) {
          recordBehaviorFailure(behavior, 'operation', call.error, claim.target,
            { errorCode: 'rate_limit', callId: call.id, actingAccount: claim.launchActor, retryAtMs: quotaReset })
        } else {
          waitForLegacyReviewSlot(behavior, claim.target)
        }
        return true
      })()
      if (released) {
        dropActiveClaim(claim.claimId)
        captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
          state: 'pending', activity: 'settled', stateSource: 'native', outcome: 'waiting', completedAt: call.completed_at })
        if (!waitingForQuota) {
          checkSlotRetryPending = true
          onCheckSlotReleased()
        }
      }
      continue
    }
    if (status === 'invalid' || call.error_code === 'invalid_agent_result') {
      quarantineClaim(claim, 'invalid_result', call.error || 'agent result is invalid', call.id,
        quarantineEvidence(snapshot, claim, call).mayRun)
      continue
    }
    if (claim.launchQuarantine === 'unreadable' && !unambiguousAgentCall(snapshot, call)) {
      retainClaimSafely(claim, claim.launchError || 'agent evidence remains ambiguous')
      continue
    }
    if (claim.launchQuarantine === 'unreadable' && status !== 'completed') {
      const recognized = RUNNING_AGENT_STATUSES.has(status) || FAILED_AGENT_STATUSES.has(status) || status === 'superseded'
      if (!recognized || !restoreReadableClaim(claim, call, snapshot)) {
        retainClaimSafely(claim, claim.launchError || 'agent evidence remains unreadable')
        continue
      }
    }
    const superseded = status === 'superseded'
      || String(call.outcome || '') === 'superseded'
      || call.error === SUPERSEDED_AGENT_ERROR
    if (superseded) {
      if (status === 'superseded' && call.outcome === 'superseded'
        && call.error_code === 'review_target_closed'
        && SHA_PATTERN.test(call.head_sha || '')
        && Number.isFinite(Date.parse(call.completed_at || ''))
        && unambiguousAgentCall(snapshot, call)) {
        // Caller proved target closure, not a no-publication outcome. Keep
        // the terminal launch and Caller receipt evidence; do not release
        // its seen marker or infer that a conflicting worker stopped.
        if (completeClaimSafely(claim, call.error || 'review target closed')) {
          captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
            state: 'superseded', activity: 'settled', stateSource: 'native',
            outcome: 'review_target_closed', head: call.head_sha, completedAt: call.completed_at })
          clearBehaviorFailureKeepHold(behavior, claim.target)
        }
        continue
      }
      if (call.review_id != null || call.receipts != null) {
        // A run that posted must never be silently released: a superseded
        // result always carries the observed current head, which proves
        // nothing, but a review id or issue receipts prove a publication
        // happened. Quarantine it so the round is flagged, not erased.
        const posted = call.review_id != null ? `review ${call.review_id}` : 'issue comments'
        quarantineClaim(claim, 'invalid_result',
          `superseded run posted ${posted}; retained to prevent round loss`, call.id,
          quarantineEvidence(snapshot, claim, call).mayRun)
        continue
      }
      if (releaseOwnedClaim(behavior, claim.target, claim.claimId)) {
        captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
          state: 'superseded', activity: status === 'superseded' ? 'settled' : 'unknown', stateSource: 'native',
          outcome: 'superseded', completedAt: call.completed_at })
        clearBehaviorFailure(behavior, claim.target, claim.launchActor)
      }
      console.log(
        `[behaviors] ${behavior} superseded for ${claim.launchRepo}#${claim.launchPr}; current head will be reconsidered`,
      )
      continue
    }
    if (FAILED_AGENT_STATUSES.has(status) && call.error_code === 'approval_dismissed_stale') {
      // The run posted an approval that GitHub dismissed as stale after the
      // target moved: no approval authority, but the current head needs a
      // fresh evaluation, not a hold. Release like a supersede.
      if (releaseOwnedClaim(behavior, claim.target, claim.claimId)) {
        captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
          state: 'superseded', activity: 'settled', stateSource: 'native',
          outcome: 'superseded', head: call.head_sha, completedAt: call.completed_at })
        clearBehaviorFailure(behavior, claim.target, claim.launchActor)
      }
      console.log(
        `[behaviors] ${behavior} approval dismissed as stale for ${claim.launchRepo}#${claim.launchPr}; current head will be reconsidered`,
      )
      continue
    }
    if (FAILED_AGENT_STATUSES.has(status)
      && closedTargetIncidentRetired(claim.key, claim.target, claim.launchCorrelationId)) {
      retainClaimSafely(claim, call.error || `agent call terminated with status ${status}`)
      continue
    }
    if (FAILED_AGENT_STATUSES.has(status) && boundedReviewFailure(call)) {
      if (budgetExhaustedProvenNoAction(call) && prReviewRetryState(snapshot, behavior, claim.launchRepo,
        claim.launchPr, claim.launchExpectedHead, claim.launchActor, call.model, claim.target).stopped) {
        tripReviewerForCall(behavior, call)
        deadLetterClaim(claim, REVIEW_BUDGET_STOPPED)
        continue
      }
      if (releaseTrippedCall(behavior, claim, call)) continue
      const message = call.error || 'Review needs attention'
      if (deadLetterClaim(claim, message) && budgetExhaustedProvenNoAction(call)) {
        recordBehaviorFailure(behavior, 'worker', message, claim.target,
          { errorCode: call.error_code, held: false, callId: call.id })
      }
      continue
    }
    const preflightFailed = FAILED_AGENT_STATUSES.has(status)
      && call.action === 'not_started'
      && call.outcome === 'preflight_failed'
      && !call.head_sha
    if (preflightFailed) {
      const message = call.error || 'agent preflight failed before any action'
      if (call.error_code === 'review_packet_too_large') {
        // This input cannot improve through retry. Retain the launch proof and
        // block this PR/head only; other targets continue normally.
        let held = false
        db.transaction(() => {
          held = deadLetterClaim(claim, message, false)
          if (held) {
            setMeta(packetBlockKey(behavior, claim.launchRepo, claim.launchPr), claim.launchExpectedHead)
          }
        })()
        if (held) captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
          state: 'held', activity: 'unknown', stateSource: 'native' })
      } else {
        if (releaseTrippedCall(behavior, claim, call)) continue
        recordBehaviorDeadLetter(claim, message, call.id)
        if (releaseOwnedClaim(behavior, claim.target, claim.claimId)) {
          recordBehaviorFailure(behavior, 'worker', message, claim.target, { errorCode: call.error_code, held: false, callId: call.id })
        }
      }
      continue
    }
    const terminal = status === 'completed' || FAILED_AGENT_STATUSES.has(status)
    if (!terminal && Date.now() - requestedAtMs >= BEHAVIOR_CLAIM_RENEWAL_MS) {
      const message = `behavior launch exceeded ${BEHAVIOR_CLAIM_RENEWAL_MS}ms running limit`
      if (deadLetterClaim(claim, message)) {
        recordBehaviorFailure(behavior, 'worker', message, claim.target)
        if (needsClaude(catalogForCalls, call.model)) claudeAuth.observeProcessFailure({ code: 1, signal: null, error: new Error(message) })
      }
      continue
    }
    if (status === 'completed') {
      const expectedActions = behavior === 'review-new-prs'
        ? new Map([['reviewed_clean', 'clean'], ['requested_changes', 'changes_requested']])
        : new Map([['approved', 'approved'], ['requested_changes', 'changes_requested']])
      const action = String(call.action || '')
      const partialFindings = partialReviewFindings(call)
      const outcome = partialFindings ? 'changes_requested' : String(call.outcome || '')
      const completedAt = String(call.completed_at || '')
      const headSha = String(call.head_sha || '').toLowerCase()
      if ((expectedActions.get(action) !== outcome && !partialReviewComment(call))
        || !Number.isFinite(Date.parse(completedAt))
        || headSha !== claim.launchExpectedHead) {
        const error = 'completed agent call is missing authoritative action/outcome/head metadata'
        quarantineClaim(claim, 'invalid_result', error, call.id, quarantineEvidence(snapshot, claim, call).mayRun)
        console.error(`[behaviors] ${error} for ${claim.launchRepo}#${claim.launchPr}`)
        continue
      }
      // A verified verdict proves the account works again, whatever behavior
      // launched it. A verdict recovered from an output limit proves the
      // recovery model, which Caller names in `recovery_model`.
      reviewerSucceeded(call)
      const completed = completeBehaviorLaunchOwned({
        key: claim.key,
        target: claim.target,
        claimId: claim.claimId,
        action: action as 'reviewed_clean' | 'requested_changes' | 'approved',
        outcome: outcome as 'clean' | 'changes_requested' | 'approved' | 'incomplete',
        completedAt,
        headSha,
      })
      if (completed) {
        captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
          state: 'completed', activity: 'settled', stateSource: 'native',
          outcome: (partialFindings ? 'incomplete' : outcome) as 'clean' | 'changes_requested' | 'approved' | 'incomplete', head: headSha, completedAt })
        if (claim.launchQuarantine === 'unreadable') retireQuarantineIncident(claim)
        dropActiveClaim(claim.claimId)
        clearBehaviorFailure(behavior, claim.target, claim.launchActor)
      } else {
        dropActiveClaim(claim.claimId)
        const current = listBehaviorLaunchClaims(behavior).find(
          (candidate) => candidate.target === claim.target
            && candidate.claimId === claim.claimId,
        )
        if (current) {
          const error = 'terminal agent outcome could not complete its owned launch claim'
          if (deadLetterClaim(current, error)) recordBehaviorFailure(behavior, 'worker', error, claim.target)
        }
      }
    } else if (FAILED_AGENT_STATUSES.has(status)) {
      const message = call.error || `agent call terminated with status ${status}`
      if (releaseTrippedCall(behavior, claim, call)) continue
      if (deadLetterClaim(claim, message)) {
        recordBehaviorFailure(behavior, 'worker', message, claim.target)
        // A run the user stopped from Swarm, or one a restart cut off, says nothing about the provider.
        if (call.error_code !== 'stopped' && call.error_code !== 'interrupted' && needsClaude(catalogForCalls, call.model)) {
          claudeAuth.observeProcessFailure(message)
        }
      }
    } else if (RUNNING_AGENT_STATUSES.has(status)) {
      setBehaviorLaunchErrorOwned(claim.key, claim.target, claim.claimId, null)
      renewSeenOwned(
        claim.key,
        claim.target,
        claim.claimId,
        BEHAVIOR_CLAIM_RENEWAL_MS,
      )
      renewPrOperationOwned(claim.claimId, BEHAVIOR_CLAIM_RENEWAL_MS)
    } else {
      const message = `unrecognized agent call status "${status || 'missing'}"`
      if (deadLetterClaim(claim, message)) {
        recordBehaviorFailure(behavior, 'worker', message, claim.target)
        if (needsClaude(catalogForCalls, call.model)) claudeAuth.observeProcessFailure(message)
      }
    }
  }
  await reportRetainedReviewTimeouts(behavior, snapshot)
}

// ── review-new-prs implementation ───────────────────────────────────────

export interface DatastorePr extends PullRequestFacts {
  url: string
  headRef: string | null
  headRepo: string | null
}

function datastoreFreshness(): DatastoreFreshness {
  return datastoreFreshnessByOrganization.get(operationKey('review-new-prs')) ?? initialDatastoreFreshness
}

/** A freshness observation older than this no longer describes the
 *  datastore: the sampler refreshes at most every behavior tick, so five
 *  missed samples mean it has stopped (behavior off or tick stuck). */
export const DATASTORE_OBSERVATION_STALE_MS = 5 * 60_000

export interface DatastoreFreshnessEntry {
  /** The organization's login, or null before any organization exists. */
  org: string | null
  status: 'unchecked' | 'healthy' | 'unavailable'
  checkedAt: string
  /** How old the observation itself is. */
  observationAgeMs: number
  /** Last successful sync the observation reported, when it named one. */
  lastSuccessAt: string | null
  /** Sync age recomputed at read time; null when never successfully observed. */
  ageSeconds: number | null
  error: string | null
}

/** One freshness observation per configured organization, with the sync age
 *  recomputed at read time instead of frozen at the check. An organization
 *  that never sampled reads unknown; none is hidden. Read-only: sampling
 *  stays with the behaviors that gate on it. */
export function datastoreFreshnessEntries(now = Date.now()): DatastoreFreshnessEntry[] {
  const organizations = getOrganizations()
  const entries = (organizations.length ? organizations.map((org) => org.login) : [null]).map((org) => {
    const key = `${org?.toLowerCase() ?? 'legacy'}:review-new-prs`
    const observed = datastoreFreshnessByOrganization.get(key) ?? initialDatastoreFreshness
    const checkedAtMs = Date.parse(observed.checkedAt)
    const lastSuccessMs = observed.lastSuccessAt === null ? NaN : Date.parse(observed.lastSuccessAt)
    return {
      org,
      status: observed.status,
      checkedAt: observed.checkedAt,
      observationAgeMs: Number.isFinite(checkedAtMs) ? Math.max(0, now - checkedAtMs) : Number.MAX_SAFE_INTEGER,
      lastSuccessAt: observed.lastSuccessAt,
      ageSeconds: Number.isFinite(lastSuccessMs) ? Math.max(0, Math.round((now - lastSuccessMs) / 1000)) : null,
      error: observed.error,
    }
  })
  return entries
}

function configuredReviewer(author?: string): string {
  return author === undefined ? requireAgentAccount() : prReviewer(author)
}

function reviewBatches(prs: DatastorePr[], size: number): { reviewer: string, batch: DatastorePr[] }[] {
  const groups = new Map<string, DatastorePr[]>()
  for (const pr of prs) {
    const reviewer = configuredReviewer(pr.author)
    const group = groups.get(reviewer) ?? []
    group.push(pr)
    groups.set(reviewer, group)
  }
  return [...groups].flatMap(([reviewer, group]) => {
    const batches = []
    for (let i = 0; i < group.length; i += size) batches.push({ reviewer, batch: group.slice(i, i + size) })
    return batches
  })
}

async function automatedReviewEnvironment(repo: string, number: number, reviewer: string, accounts = prAccounts()): Promise<NodeJS.ProcessEnv> {
  if (reviewer.toLowerCase() !== accounts.me.toLowerCase()) return {}
  const snapshot = await readBehaviorLogSnapshot()
  if (snapshot.quarantined.some((row) => quarantinedLogMayMatch(row, { repo, prId: String(number) }))) {
    throw new Error('Cannot establish ownership of automated reviews: Caller evidence is unreadable')
  }
  // A stale-dismissed approval failed its run, but its review is a verified
  // Poise publication: leaving it out would brand it manual and hold every
  // later approval on an agent-authored pull request.
  const ids = snapshot.entries.filter((row) => row.repo === repo && row.pr_id === String(number)
    && row.actor?.toLowerCase() === reviewer.toLowerCase()
    && ['poise:review-new-prs', 'poise:approve-prs', 'poise:manual-review', 'poise:replay'].includes(row.source || '')
    && ['pr_review', 'pr_approve'].includes(row.behavior || '')
    && (['completed', 'superseded'].includes(row.status)
      || (row.status === 'failed' && row.error_code === 'approval_dismissed_stale'))
    && unambiguousAgentCall(snapshot, row)
    && Number.isSafeInteger(row.review_id) && (row.review_id || 0) > 0).map((row) => row.review_id!)
  return { GITHUB_INTERFACE_AUTOMATED_REVIEWS: JSON.stringify(ids) }
}

async function requireOwnedHumanReviews(pr: DatastorePr, reviewer: string, activity: ReviewActivityResult): Promise<void> {
  const env = await automatedReviewEnvironment(pr.repo, pr.number, reviewer)
  if (!env.GITHUB_INTERFACE_AUTOMATED_REVIEWS) return
  const owned = new Set<number>(JSON.parse(env.GITHUB_INTERFACE_AUTOMATED_REVIEWS))
  if (activity.reviewerReviewIdsSince === null || activity.reviewerPendingReviews > 0
    || activity.reviewerReviewIdsSince.some((id) => !owned.has(id))) {
    throw new Error(`Manual or unclaimed reviews by ${reviewer} remain; automatic approval and resolution are held`)
  }
}

function parseJson(value: string, operation: string): unknown {
  if (!value.trim()) throw new Error(`${operation} returned empty output`)
  try {
    return JSON.parse(value)
  } catch (error) {
    throw new Error(`${operation} returned invalid JSON`, { cause: error })
  }
}

// A datastore view as `github-datastore view …` prints it. Views the
// in-process reader mirrors exactly (server/datastore-views.ts) are read on
// its thread, as gh.ts reads the Board's, instead of starting a Python
// process for each: every tick reads the open pull requests and each
// incident's target, for every organization. Any other view, and any reader
// failure, is the CLI's to answer, as before.
const datastoreReaderFailures = new Set<string>()
async function datastoreView(args: string[], maxOutputBytes: number): Promise<unknown> {
  const signal = behaviorSignal()
  const path = currentOrganization()?.datastorePath
  signal?.throwIfAborted()
  const inProcess = path ? readDatastoreView(path, args) : null
  if (inProcess) {
    try {
      const rows = await inProcess
      signal?.throwIfAborted()
      return rows
    } catch (error) {
      if (signal?.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (!datastoreReaderFailures.has(message)) {
        datastoreReaderFailures.add(message)
        console.error(`[behaviors] the in-process datastore read failed, so github-datastore answers it: ${message}`)
      }
    }
  }
  const { stdout } = await runFile(DATASTORE, datastoreArgs(args), { timeoutMs: 30_000, maxOutputBytes, signal })
  return parseJson(stdout, `github-datastore ${args.slice(0, 2).join(' ')}`)
}

function objectValue(value: unknown, operation: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${operation} returned a non-object`)
  }
  return value as Record<string, unknown>
}

function safeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`${field} must be a non-negative safe integer`)
  }
  return Number(value)
}

function rowSyncError(row: Record<string, unknown>): string | undefined {
  return row.sync_error === undefined ? undefined
    : typeof row.sync_error === 'string' && row.sync_error ? row.sync_error : 'Unreadable sync failure'
}

async function requireFreshDatastore(): Promise<void> {
  const checkedAt = new Date().toISOString()
  try {
    let stdout: string
    let unhealthyExit: unknown
    let stale: StaleDatastoreError | null = null
    try {
      const result = await runDatastoreHealth(
        currentOrganization(),
        { timeoutMs: 30_000, maxOutputBytes: 1 * 1024 * 1024, signal: behaviorSignal() },
      )
      stdout = result.stdout
      stale = result.stale
    } catch (error) {
      const failure = error as { code?: unknown, stdout?: unknown }
      if (failure.code !== 1 || typeof failure.stdout !== 'string' || !failure.stdout.trim()) throw error
      stdout = failure.stdout
      unhealthyExit = error
      stale = staleDatastoreFailure(error)
    }
    const data = objectValue(parseJson(stdout, 'github-datastore health'), 'github-datastore health')
    const org = currentOrganization()
    if (org?.datastorePath && data.database !== resolve(org.datastorePath)) {
      throw new Error('github-datastore health returned a different account database')
    }
    if (data.action === 'health' && data.status === 'stale' && data.healthy === false
      && safeInteger(data.max_age_seconds, 'datastore max_age_seconds') === DATASTORE_MAX_AGE_SECONDS
      && safeInteger(data.age_seconds, 'datastore age_seconds') > DATASTORE_MAX_AGE_SECONDS
      && typeof data.last_success_at === 'string' && Number.isFinite(Date.parse(data.last_success_at))) {
      // A stale-shaped reading with no episode is outdated: its sync
      // generation predates the recovered one. A clean probe proceeds (the
      // mirror is fresh); a faulted probe still surfaces its fault, only
      // without opening a stale episode for it.
      if (!stale) {
        if (unhealthyExit) throw unhealthyExit
        return
      }
      const message = stale ? staleMirrorMessage(stale.episode) : `Datastore stale: last successful sync ${data.last_success_at}; age ${data.age_seconds}s exceeds ${DATASTORE_MAX_AGE_SECONDS}s`
      const latest = stale?.episode.latest
      datastoreFreshnessByOrganization.set(operationKey('review-new-prs'), {
        status: 'unavailable', checkedAt, ageSeconds: latest ? latest.ageSeconds : Number(data.age_seconds),
        lastSuccessAt: latest ? latest.lastSuccessAt : String(data.last_success_at), error: message,
      })
      try { await recoverLegacyDatastore(org, behaviorSignal()) }
      catch (error) { console.error('[behaviors] legacy datastore sync recovery failed:', behaviorErrorMessage(error)) }
      throw stale ?? new Error(message)
    }
    if (stale) {
      const message = staleMirrorMessage(stale.episode)
      datastoreFreshnessByOrganization.set(operationKey('review-new-prs'), {
        status: 'unavailable', checkedAt, ageSeconds: stale.episode.latest.ageSeconds,
        lastSuccessAt: stale.episode.latest.lastSuccessAt, error: message,
      })
      throw stale
    }
    if (unhealthyExit) throw unhealthyExit
    if (data.action !== 'health'
      || data.status !== 'healthy'
      || data.healthy !== true
      || safeInteger(data.max_age_seconds, 'datastore max_age_seconds') !== DATASTORE_MAX_AGE_SECONDS) {
      throw new Error('github-datastore health returned a malformed or stale result')
    }
    const ageSeconds = safeInteger(data.age_seconds, 'datastore age_seconds')
    const lastSuccessAt = String(data.last_success_at || '')
    if (ageSeconds > DATASTORE_MAX_AGE_SECONDS || !Number.isFinite(Date.parse(lastSuccessAt))) {
      throw new Error('github-datastore health returned invalid freshness metadata')
    }
    const incomingSync = Date.parse(lastSuccessAt)
    const retained = datastoreFreshnessByOrganization.get(operationKey('review-new-prs'))
    const retainedSync = retained?.lastSuccessAt ? Date.parse(retained.lastSuccessAt) : NaN
    if (Number.isFinite(retainedSync) && (incomingSync < retainedSync
      || (incomingSync === retainedSync && ageSeconds < (retained?.ageSeconds ?? Number.NEGATIVE_INFINITY)))) {
      // A delayed healthy result from an older sync generation (or an
      // earlier probe of the same one) carries no news: keep the retained
      // newer evidence so readiness keeps deriving age from it.
      return
    }
    datastoreFreshnessByOrganization.set(operationKey('review-new-prs'), {
      status: 'healthy',
      checkedAt,
      ageSeconds,
      lastSuccessAt,
      error: null,
    })
  } catch (error) {
    const message = behaviorErrorMessage(error)
    const observed = datastoreFreshnessByOrganization.get(operationKey('review-new-prs'))
    datastoreFreshnessByOrganization.set(operationKey('review-new-prs'), {
      status: 'unavailable', checkedAt,
      ageSeconds: observed?.checkedAt === checkedAt ? observed.ageSeconds : null,
      lastSuccessAt: observed?.checkedAt === checkedAt ? observed.lastSuccessAt : null,
      error: message,
    })
    throw new Error(`github-datastore freshness gate failed: ${message}`, { cause: error })
  }
}

export function datastorePr(row: unknown, index: number): DatastorePr {
  const value = objectValue(row, `github-datastore PR row ${index}`)
  const repo = String(value.repo || '')
  const number = safeInteger(value.number, `github-datastore PR row ${index} number`)
  const url = String(value.url || '')
  const author = String(value.author || '')
  const draft = safeInteger(value.draft, `github-datastore PR row ${index} draft`)
  const status = String(value.status || '')
  const updatedAt = String(value.updated_at || '')
  const createdAt = typeof value.created_at === 'string' && Number.isFinite(Date.parse(value.created_at)) ? value.created_at : null
  const headRef = value.head_ref ?? null
  const headRepo = value.head_repo ?? null
  const syncError = rowSyncError(value)
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)
    || number < 1
    || draft > 1
    || !['open', 'closed', 'merged'].includes(status)
    || !author
    || !Number.isFinite(Date.parse(updatedAt))
    || url !== `https://github.com/${repo}/pull/${number}`
    || (headRef !== null && (typeof headRef !== 'string' || !headRef))
    || (headRepo !== null && (typeof headRepo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(headRepo)))) {
    throw new Error(`github-datastore PR row ${index} violates the candidate contract`)
  }
  return { repo, number, url, draft: draft === 1, author, status, updated_at: updatedAt,
    created_at: createdAt,
    ...(syncError ? { syncError } : {}),
    headRef: headRef as string | null, headRepo: headRepo as string | null }
}

async function listOpenPrsByAuthor(author: string): Promise<DatastorePr[]> {
  prAccounts()
  author = JSON.stringify([author.toLowerCase(), agentAccount().toLowerCase()])
  const shared = sharedPrListing.getStore()
  if (shared && (shared.promise === null || shared.author === author)) {
    shared.author = author
    // Each waiter keeps its own abort: a consumer whose deadline expires
    // stops waiting while the read continues for the rest. No refcount is
    // needed because the shared read carries its own 30 s CLI budget, which
    // always settles strictly inside every 55 s sweep deadline, so the read
    // can never still be pending when a waiter aborts.
    return waitForBehavior((shared.promise ??= readOpenPrsByAuthor(author)))
  }
  return readOpenPrsByAuthor(author)
}

// Pure datastore read: every open pull request row, without the freshness
// gate, dead-letter reconciliation, failure/queue retirement, or eligibility
// filtering the tick applies. Read-only callers (the per-PR status
// projection) use this so a GET never mutates execution state.
async function readOpenPrRows() {
  const parsed = await datastoreView(['view', 'pr', '--status', 'open', '--format', 'json'], 32 * 1024 * 1024)
  if (!Array.isArray(parsed)) throw new Error('github-datastore view pr returned a non-array')
  const seen = new Set<string>()
  const candidates = new Map<string, DatastorePr>()
  let identitiesComplete = true
  parsed.forEach((row, index) => {
    let target: string | undefined
    try {
      const value = objectValue(row, `github-datastore PR row ${index}`)
      const number = safeInteger(value.number, `github-datastore PR row ${index} number`)
      if (typeof value.repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(value.repo) || number < 1) {
        throw new Error(`github-datastore PR row ${index} has an invalid repository or PR number`)
      }
      target = `${value.repo}#${number}`
      if (seen.has(target)) {
        candidates.delete(target)
        throw new Error(`github-datastore returned duplicate PR ${target}`)
      }
      seen.add(target)
      const pr = datastorePr(value, index)
      if (pr.status !== 'open') throw new Error(`github-datastore open PR listing returned ${pr.status} for ${target}`)
      candidates.set(target, pr)
    } catch (error) {
      if (!target) identitiesComplete = false
      diagnosticFailure('github-datastore.view-pr', error, { target, index }, { level: 'warning' })
    }
  })
  return { prs: [...candidates.values()], seen, identitiesComplete }
}

export async function fetchOpenPrRows(): Promise<DatastorePr[]> {
  return (await readOpenPrRows()).prs
}

async function readOpenPrsByAuthor(_pair: string): Promise<DatastorePr[]> {
  await requireFreshDatastore()
  const { prs, seen, identitiesComplete } = await readOpenPrRows()
  // Absence proves closure only when every returned identity was readable.
  if (identitiesComplete) {
    const reconciled = reconcileBehaviorDeadLetters(seen, undefined, currentOrganization()?.login)
    settleSupersededApprovalFirings(reconciled)
    settleClosedTargetFirings(reconciled)
    retireClosedQueueAdmissions(seen)
  }
  return prs.filter((pr) => organizationOwns(pr.repo) && !ownPullRequestRefusal(getMeta('me') || '', `${pr.repo}#${pr.number}`, pr))
}

// The open pull requests a PR behavior may act on in this scan: yours, and
// outside its skipped repositories. The baseline reads listOpenPrsByAuthor.
async function listEligiblePrs(behavior: SkippableBehavior, author: string): Promise<DatastorePr[]> {
  const prs = await listOpenPrsByAuthor(author)
  const policy = pullRequestPolicy(behavior)
  return prs.filter((pr) => {
    try {
      return !behaviorAdmissionDraining() && !chainOwnsPr(pr) && !pullRequestRefusal(policy, pr.repo, pr.number, pr)
    } catch (error) {
      diagnosticFailure('application.behaviors.pr-eligibility', error, {
        repository: pr.repo, target: `${pr.repo}#${pr.number}`, behavior,
      }, { level: 'warning' })
      return false
    }
  })
}

function chainOwnsPr(pr: DatastorePr): boolean {
  if (behaviorChainOwnsRepository(pr.repo) && (!pr.headRef || !pr.headRepo)) throw new Error(`PR ${pr.repo}#${pr.number} lacks complete branch ownership evidence while behavior chains own work in its repository`)
  return behaviorChainForPull(pr.repo, pr.number, pr) !== null
}

// Read just before a launch: a skip saved, or your account changed, while the
// launch was being prepared stops it.
function stillEligible(behavior: SkippableBehavior, pr: DatastorePr, actor?: string): boolean {
  return !behaviorAdmissionDraining() && !chainOwnsPr(pr) && !pullRequestRefusal(pullRequestPolicy(behavior), pr.repo, pr.number, pr)
    && (actor === undefined || configuredReviewer(pr.author).toLowerCase() === actor.toLowerCase())
}

// A scan cut short by its deadline resumes beyond the blocked batch or
// candidate: the cursor advances before each batch read and each item, so a
// timed-out batch can't keep hiding the ones after it.
function orderByCursor(prs: DatastorePr[], cursorKey: string): DatastorePr[] {
  const cursor = getMeta(cursorKey)
  const start = (prs.findIndex((pr) => `${pr.repo}#${pr.number}` === cursor) + 1) % Math.max(prs.length, 1)
  return [...prs.slice(start), ...prs.slice(0, start)]
}

// One macrotask on the real loop: a MessageChannel turn, not a timer, so
// the wait still crosses the loop wherever the clock is faked.
function loopTurn(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel()
    port1.once('message', () => {
      port1.close()
      port2.close()
      resolve()
    })
    port2.postMessage(null)
  })
}

// A fixed pool: queued items check the sweep deadline when they start, not
// only when they are enqueued, so an ended sweep begins no new CLI work.
// Worker entries and later pickups yield to the loop so their synchronous
// prefixes do not all run in one drain. Shared async preparation can still
// release several continuations together; this is not a global fork bound.
// Exported for the fixture-backed startup and failure guards only.
export async function forEachPool<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  let firstFailure: { error: unknown } | undefined
  const worker = async (): Promise<void> => {
    for (;;) {
      if (behaviorAborted()) return
      const index = next++
      if (index >= items.length) return
      try { await task(items[index]!) }
      catch (error) { firstFailure ??= { error } }
      if (next < items.length && !behaviorAborted()) await loopTurn()
    }
  }
  const workers: Array<Promise<void>> = []
  const count = Math.min(limit, items.length)
  for (let started = 0; started < count; started++) {
    workers.push(worker())
    if (started + 1 < count) await loopTurn()
  }
  await Promise.all(workers)
  if (firstFailure) throw firstFailure.error
}

// One pull request as the datastore has it, whatever its state; null when it
// has no such pull request.
async function readPullRequest(repo: string, number: number): Promise<DatastorePr | null> {
  const parsed = await datastoreView(['view', 'pr', '--repo', repo, '--number', String(number), '--format', 'json'], 1 * 1024 * 1024)
  if (!Array.isArray(parsed)) throw new Error('github-datastore view pr returned a non-array')
  const rows = parsed.map(datastorePr)
  if (rows.length > 1 || rows.some((row) => row.repo !== repo || row.number !== number)) {
    throw new Error(`github-datastore view pr returned rows other than ${repo}#${number}`)
  }
  return rows[0] ?? null
}

const closedTargetReconciliations = new Map<string, Promise<void>>()

// Read-only lifecycle evidence is independent of launch admission. The tick
// coalesces this work per account and shares its existing deadline/cancellation.
function reconcileClosedTargetIncidents(): Promise<void> {
  const scope = currentOrganization()?.login.toLowerCase() ?? 'legacy'
  const pending = closedTargetReconciliations.get(scope)
  if (pending) return pending
  const behaviors: BehaviorKey[] = ['review-new-issues', 'review-new-prs', 'approve-prs', 'resolve-unblocking', 'merge-prs', 'rerun-grey-ci', 'close-old-prs']
  const rows = cachedStatement(db, `
    SELECT DISTINCT dead.behavior, dead.target, dead.repo, dead.pr, dead.error
    FROM behavior_dead_letters AS dead
    WHERE dead.repo IS NOT NULL AND dead.pr IS NOT NULL
      AND (dead.retired_at IS NULL OR (dead.resolution = 'superseded'
        AND json_valid(dead.resolution_evidence) AND json_extract(dead.resolution_evidence, '$.open') = 0
        AND json_extract(dead.resolution_evidence, '$.replacedBy') IS NULL
        AND EXISTS (SELECT 1 FROM behavior_seen AS seen
          WHERE seen.key = dead.behavior AND seen.target = dead.target
            AND seen.launch_correlation_id = dead.correlation_id
            AND seen.launch_outcome IS NULL AND seen.launch_requested_at IS NOT NULL)))
  `).all() as Array<{ behavior: string, target: string, repo: string, pr: number, error: string }>
  const targets = new Map<string, { repo: string, number: number, issue: boolean }>()
  const add = (behavior: string, repo: string, number: number) => {
    if (!behaviors.includes(behavior as BehaviorKey) || !organizationOwns(repo)) return
    const issue = behavior === ISSUES_KEY
    targets.set(`${issue}:${repo}#${number}`, { repo, number, issue })
  }
  for (const row of rows) add(row.behavior, row.repo, row.pr)
  // Read once for the pass: a closed target clears only its own failures,
  // so no target's list changes with another's.
  const failures = new Map(behaviors.map((behavior) => [behavior, behaviorFailureTargets(behavior)]))
  for (const [behavior, failed] of failures) {
    for (const target of failed) {
      const match = /^([^/#\s]+\/[^/#\s]+)#(\d+)/.exec(target)
      if (match) add(behavior, match[1]!, Number(match[2]))
    }
  }
  if (targets.size === 0 || behaviorAborted()) return Promise.resolve()
  const clock = new BehaviorDeadline(BEHAVIOR_OPERATION_TIMEOUT_MS, 0)
  const lifecycle = behaviorSignal()
  const signal = lifecycle ? AbortSignal.any([lifecycle, clock.controller.signal]) : clock.controller.signal
  const release = trackReleaseBackground('behavior')
  const pass = behaviorOperationSignal.run(signal, async () => {
    await requireFreshDatastore()
    let closedAny = false
    await forEachPool([...targets.values()], REVIEW_PREPARE_CONCURRENCY, async ({ repo, number, issue }) => {
      try {
        const target = issue ? await readIssue(repo, number) : await readPullRequest(repo, number)
        if (behaviorAborted() || !target) return
        const keys = behaviors.filter((key) => (key === ISSUES_KEY) === issue)
        const ref = `${repo}#${number}`
        if (target.status === 'closed' || target.status === 'merged') {
          const closed = new Set([ref])
          retireBehaviorDeadLettersForClosedPrs(closed, keys, currentOrganization()?.login)
          closedAny = true
          if (!issue) settleClosedTargetHistoricalFirings(closed)
          for (const key of keys) {
            for (const failureTarget of failures.get(key) ?? []) {
              if (failureTarget.match(/^[^#]+#\d+/)?.[0] !== ref
                || (key === 'resolve-unblocking' && getMeta(resolveRecoveryKey(failureTarget)))) continue
              clearBehaviorFailureKeepHold(key, failureTarget)
            }
          }
        } else if (target.status === 'open') {
          for (const row of rows.filter((row) => row.repo === repo && row.pr === number && keys.includes(row.behavior as BehaviorKey))) {
            const claim = listBehaviorLaunchClaims(row.behavior).find((claim) => claim.target === row.target)
              ?? getFailedBehaviorLaunch(row.behavior, row.target)
            if (!claim || !closedTargetIncidentRetired(claim.key, claim.target, claim.launchCorrelationId)) continue
            const error = claim.launchError || row.error
            const alreadyHeld = listBehaviorIncidents(500).some((incident) => incident.behavior === claim.key && incident.target === ref)
            databaseRecordBehaviorDeadLetter(claim, error)
            behaviorHeld(claim.key, ref, alreadyHeld, error)
          }
        }
      } catch (error) {
        if (!behaviorAborted()) console.error(`[behaviors] target reconciliation unavailable for ${repo}#${number}:`, error)
      }
    })
    // Once for the pass, not once per closed target: each call reads every
    // standing incident to resolve the alerts that no longer have one.
    if (closedAny) retireClearedBehaviorAlerts()
  }).catch((error: unknown) => {
    if (!signal.aborted && !staleDatastoreFailure(error)) console.error('[behaviors] closed-target reconciliation failed:', error)
  }).finally(() => {
    clock.close()
    release()
    if (closedTargetReconciliations.get(scope) === pass) closedTargetReconciliations.delete(scope)
  })
  closedTargetReconciliations.set(scope, pass)
  return pass
}

async function localCheckoutPath(owner: string, repo: string, number: number, head: string, actor: string, reportFailure = true): Promise<string> {
  return resolveReviewCheckout(owner, repo, number, actor, head, behaviorSignal(), reportFailure)
}

async function currentHeadSha(
  repo: string,
  number: number,
  actor: string,
  reportFailure = true,
): Promise<string> {
  const [owner, name] = repo.split('/', 2)
  if (!owner || !name || !Number.isSafeInteger(number) || number < 1) {
    throw new Error(`invalid GitHub PR identity: ${repo}#${number}`)
  }
  const cwd = join(GH_INTERFACE_CWD_ROOT, owner, name)
  await mkdir(cwd, { recursive: true })
  const { stdout } = await runFile(
    GH_INTERFACE,
    ['--head-sha', `#${number}`, '--token-user', actor],
    { cwd, timeoutMs: 30_000, maxOutputBytes: 1 * 1024 * 1024, signal: behaviorSignal(), reportFailure },
  )
  const data = objectValue(
    parseJson(stdout, 'github-interface --head-sha'),
    'github-interface --head-sha',
  )
  const headSha = String(data.head_sha || '').toLowerCase()
  if (data.action !== 'head_sha'
    || data.repository !== repo
    || data.pull_number !== number
    || !SHA_PATTERN.test(headSha)) {
    throw new Error('github-interface --head-sha returned malformed state')
  }
  return headSha
}

// SQLite substr and Python slices count Unicode code points while JS slice
// counts UTF-16 units; Array.from keeps supplementary characters whole.
function truncateCodePoints(value: string, limit: number): string {
  if (value.length <= limit) return value
  const chars = Array.from(value)
  return chars.length > limit ? chars.slice(0, limit).join('') : value
}

// Length of Python json.dumps(entry, allow_nan=False).encode() without
// running Python: JS separators gain one space each and non-ASCII becomes
// ASCII escapes, the only systematic differences for finite JSON.
function pythonJsonByteLength(value: unknown): number {
  const js = JSON.stringify(value) ?? 'null'
  let separators = 0
  let extra = 0
  let inString = false
  let escaped = false
  for (const char of js) {
    if (inString) {
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char === '"') { inString = false; continue }
      const code = char.codePointAt(0)!
      if (code > 127) extra += (code > 0xffff ? 12 : 6) - Buffer.byteLength(char)
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === ':' || char === ',') separators += 1
  }
  return Buffer.byteLength(js) + separators + extra
}

function settleClaimAfterExit(
  behavior: ActiveClaim['behavior'],
  target: string,
  claimId: string,
): (result: { code: number | null, signal: NodeJS.Signals | null, error?: Error }) => Promise<void> {
  const claim = behavior === 'review-new-prs' || behavior === 'approve-prs'
    ? listBehaviorLaunchClaims(behavior).find((row) => row.target === target && row.claimId === claimId) : undefined
  const org = currentOrganization()
  const settle = async ({ code, signal, error }: { code: number | null, signal: NodeJS.Signals | null, error?: Error }) => {
    if (claim?.launchReviewSlot) {
      retainClaimSafely(claim, 'review worker exited; awaiting its original Caller resource receipt')
      return
    }
    if (!error && signal === null && code === 0) {
      dropActiveClaim(claimId)
      setBehaviorLaunchErrorOwned(
        behavior,
        target,
        claimId,
        'worker exited successfully; awaiting durable agent result',
      )
      renewSeenOwned(behavior, target, claimId, BEHAVIOR_CLAIM_RENEWAL_MS)
      renewPrOperationOwned(claimId, BEHAVIOR_CLAIM_RENEWAL_MS)
      return
    }
    const outcome = error?.message || signal || `exit ${code ?? 'unknown'}`
    dropActiveClaim(claimId)
    setBehaviorLaunchErrorOwned(
      behavior,
      target,
      claimId,
      `worker exited ${outcome}; awaiting durable agent result`,
    )
    renewSeenOwned(behavior, target, claimId, BEHAVIOR_CLAIM_RENEWAL_MS)
    renewPrOperationOwned(claimId, BEHAVIOR_CLAIM_RENEWAL_MS)
    const message = `[behaviors] ${behavior} worker exited for ${target}; awaiting durable result (${outcome})`
    if ((behavior === 'review-new-prs' || behavior === 'approve-prs') && !error && signal === null && code === 1 && claim && !claim.launchQuarantine) {
      try {
        const { stdout } = await runFile(AGENT_INTERFACE, ['--logs', '--select', JSON.stringify({ latest: [],
          ids: claim.launchCallId ? [claim.launchCallId] : [], correlations: [claimId] })],
        { cwd: agentInterfaceCwd(), timeoutMs: 30_000, maxOutputBytes: 1 * 1024 * 1024 })
        const rows = parseJson(stdout, 'worker exit Caller evidence')
        if (!Array.isArray(rows)) throw new Error('worker exit Caller evidence is not an array')
        const snapshot = parseAgentLogList(rows)
        const call = snapshot.entries[0]
        if (rows.length === 1 && snapshot.quarantined.length === 0
          && (call.status === 'failed'
            || (call.status === 'superseded' && call.outcome === 'superseded' && call.action === null
              && call.review_id == null && !call.error && call.error_code == null))
          && call.behavior === upstreamBehavior(behavior) && call.behavior === claim.launchBehavior
          && call.repo === claim.launchRepo && call.pr_id === String(claim.launchPr)
          && call.actor?.toLowerCase() === claim.launchActor.toLowerCase()
          && call.source === claim.launchSource && call.source === `poise:${behavior}`
          && call.correlation_id === claimId && claim.launchCorrelationId === claimId
          && (!claim.launchCallId || call.id === claim.launchCallId)
          && call.expected_head === claim.launchExpectedHead
          && Date.parse(agentCallStartedAt(call)) >= Date.parse(claim.launchRequestedAt)
          && Date.parse(call.completed_at ?? '') >= Date.parse(agentCallStartedAt(call))) {
          const row = objectValue(rows[0], 'worker exit Caller evidence') as Record<string, unknown>
          if (call.status === 'superseded') {
            if (row.evidence_unavailable == null && row.diagnostic == null) return
            console.error(message)
            return
          }
          const timeout = behavior === 'review-new-prs' && call.error_code === 'review_budget_exhausted'
          const preflight503 = !call.error_code && /^(?:error: )?GitHub 503\b/.test(call.error)
            && call.action === 'not_started' && call.outcome === 'preflight_failed'
            && row.head_sha == null && row.review_id == null && row.review_comments == null && row.receipts == null
          const authRejected = call.error_code === 'authentication_failed'
            && call.action === 'not_started' && call.outcome === 'preflight_failed'
            && call.diagnostic?.operation === 'provider.review' && call.diagnostic.context.submission === 'none'
            && row.head_sha == null && row.review_id == null && row.review_comments == null && row.receipts == null
          let retryable503 = false
          if (preflight503) {
            // A single completion cannot prove remaining retry budget. Read
            // existing authority without releasing claims or consuming retries.
            const history = await fetchAgentLogSnapshot({ fresh: true })
            const current = listBehaviorLaunchClaims(behavior).find((entry) => entry.target === target && entry.claimId === claimId)
            const retry = prReviewRetryState(history, behavior, claim.launchRepo, claim.launchPr,
              claim.launchExpectedHead, claim.launchActor, call.model, target)
            retryable503 = isRunnable(behavior) && !!current && !current.launchQuarantine
              && (!current.launchCallId || current.launchCallId === call.id)
              && sameCallEvidence(history.entries.find((entry) => entry.id === call.id), call)
              && !logQuarantine(history, { repo: claim.launchRepo, prId: String(claim.launchPr), behavior: claim.launchBehavior })
              && !history.entries.some((entry) => entry.repo === claim.launchRepo && entry.pr_id === String(claim.launchPr)
                && entry.behavior === claim.launchBehavior && !unambiguousAgentCall(history, entry))
              && (!retry.stopped || !!retry.operatorRetryKey)
              && !invalidPrResultHoldDetail(claim.launchRepo, claim.launchPr)
              && !retainedFailedLaunchesForPr(behavior, claim.launchRepo, claim.launchPr)
                .some((entry) => entry.launchExpectedHead === claim.launchExpectedHead)
              && getMeta(packetBlockKey(behavior, claim.launchRepo, claim.launchPr)) !== claim.launchExpectedHead
              && !getMeta(repoHoldKey(claim.launchRepo, claim.launchActor))
              && !getMeta(`${REPO_ACCESS_HOLD_PREFIX}${claim.launchRepo.toLowerCase()}`)
          }
          if (!timeout && !retryable503 && !authRejected) { console.error(message); return }
          // Match periodic --diagnostics truncation and its 64 KiB envelope
          // fallback so delayed collection replays exactly.
          let error = typeof row.error === 'string' ? truncateCodePoints(row.error, 8192) : row.error
          let entryDiagnostic: unknown = row.diagnostic
          let evidence: unknown = row.evidence_unavailable
          if (entryDiagnostic != null && pythonJsonByteLength(entryDiagnostic) > 65536) {
            entryDiagnostic = null
            evidence = 'Stored process diagnostic is malformed, unsupported, non-finite or exceeds bounded decoding limits'
          }
          let truncatedRow: Record<string, unknown> = { ...row, error, diagnostic: entryDiagnostic,
            ...(evidence != null ? { evidence_unavailable: evidence } : {}) }
          const fields = ['id', 'model', 'status', 'pr_id', 'repo', 'actor', 'behavior', 'outcome',
            'head_sha', 'expected_head', 'source', 'correlation_id', 'action', 'error_code'] as const
          const candidate: Record<string, unknown> = { seq: 0 }
          for (const field of fields) {
            const value = row[field]
            candidate[field] = typeof value === 'string' ? truncateCodePoints(value, 512) : value
          }
          candidate.error = error
          const artifact = row.artifact as Record<string, unknown> | null | undefined
          candidate.resource_error = artifact == null ? null
            : typeof artifact === 'object' && !Array.isArray(artifact) && typeof artifact.resource_error === 'string'
              ? truncateCodePoints(artifact.resource_error, 512) : null
          const ownership = row.resource_ownership as { errors?: unknown } | null | undefined
          candidate.ownership_error = ownership == null ? null
            : typeof ownership === 'object' && !Array.isArray(ownership) && Array.isArray(ownership.errors)
              ? (ownership.errors.length > 0 ? 'ownership_failed' : null) : 'invalid_ownership'
          candidate.started_at_precise = row.started_at_precise
          candidate.completed_at = row.completed_at
          candidate.diagnostic = entryDiagnostic
          if (evidence != null) candidate.evidence_unavailable = evidence
          if (pythonJsonByteLength(candidate) > 64 * 1024) {
            error = typeof error === 'string' ? truncateCodePoints(error, 2048) : error
            entryDiagnostic = null
            evidence = 'Stored process diagnostic exceeds the bounded metadata envelope'
            truncatedRow = { ...row, error, diagnostic: null, evidence_unavailable: evidence }
          }
          const input = row.evidence_unavailable == null ? callerDiagnostic(truncatedRow, loggingWorkspace()) : null
          if (input && (input.level === 'error' || retryable503 && input.level === 'warning') && diagnostic(input)) return
        }
      } catch (cause) {
        console.error(message, cause)
        return
      }
    }
    console.error(message)
  }
  return async (result) => {
    try { await settle(result) } finally {
      if (claim?.launchRepo && claim.launchPr && (behavior === 'review-new-prs' || behavior === 'approve-prs')) {
        requestReviewExitSweep(behavior, org, `${claim.launchRepo}#${claim.launchPr}`)
      }
    }
  }
}

// The model a reviewer slot launches right now, or null when the panel no
// longer has that slot — the count was lowered while this tick was waiting.
async function slotModel(slot: ReviewerSlot, seedKey?: string): Promise<{ model: string, recovery: string, catalog: Catalog } | null> {
  const panel = await launchReviewPanel(getReviewers('review-new-prs'), 'pr_review', seedKey)
  const reviewer = panel.reviewers.find((entry) => entry.slot === slot)
  return reviewer ? { model: reviewer.model, recovery: reviewer.recovery, catalog: panel.catalog } : null
}

interface PreparedReviewTarget {
  accounts: ReturnType<typeof prAccounts>
  pr: DatastorePr
  num: string
  key: string
  slot: ReviewerSlot
  target: string
  checkTarget: string
  operationId: string
  owner: string
  repo: string
  reviewer: string
  actor: string
  model: string
  recovery: string
  catalog: Catalog
  modelCliEnv: NodeJS.ProcessEnv
  expectedHead: string
  changes: ChangesAddressedResult | null
  source: string
  reviewSlot?: string
  checkpoint?: ReviewCheckpoint
  operatorRetryKey?: string
}

// A completed, incomplete initial review is not a review of a later commit.
// Keep its exact receipt while admitting a new round only for a different head.
function incompleteInitialReview(target: string, pr: DatastorePr, actor: string): { callId: string, head: string, completedAt: string } | null {
  const row = cachedStatement(db, `
    SELECT launch_call_id AS callId, launch_head_sha AS head, launch_completed_at AS completedAt FROM behavior_seen
    WHERE key = 'review-new-prs' AND target = ? AND claim_id = ''
      AND launch_repo = ? AND launch_pr = ? AND lower(launch_actor) = lower(?)
      AND launch_behavior = 'pr_review' AND launch_source = 'poise:review-new-prs'
      AND launch_action = 'reviewed_clean' AND launch_outcome = 'incomplete'
      AND launch_error IS NULL AND launch_quarantine IS NULL
      AND launch_call_id IS NOT NULL AND launch_correlation_id IS NOT NULL
      AND launch_completed_at IS NOT NULL AND launch_head_sha = launch_expected_head
  `).get(target, pr.repo, pr.number, actor) as { callId: string, head: string, completedAt: string } | undefined
  return row && /^[0-9a-f]{32}$/.test(row.callId) && SHA_PATTERN.test(row.head)
    && Number.isFinite(Date.parse(row.completedAt)) ? row : null
}

// An unchanged incomplete PR is revisited when its datastore row changes,
// with a bounded fallback if a head update was missed by the datastore.
// Keep this in memory: it is only a read optimization, never admission proof.
const incompleteHeadChecks = new Map<string, { callId: string, updatedAt: string, checkedAt: number, cap: number }>()
const INCOMPLETE_HEAD_RECHECK_MS = 5 * 60_000

function rememberIncompleteHeadCheck(key: string, callId: string, updatedAt: string, cap: number): void {
  if (typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) return
  if (incompleteHeadChecks.size >= 4096) incompleteHeadChecks.delete(incompleteHeadChecks.keys().next().value!)
  incompleteHeadChecks.set(key, { callId, updatedAt, cap, checkedAt: Date.now() })
}

function incompleteReviewHeld(activity: ReviewActivityResult, head: string): boolean {
  return activity.state !== 'OPEN' || activity.draft || activity.headSha !== head
    || activity.activeChangeRequestAuthors.length > 0 || activity.reviewerPendingReviews > 0
    || activity.reviewerLatestState === 'APPROVED' && activity.reviewerLatestCommit === head
}

function continuationModel(catalog: Catalog | null, identity: string): boolean {
  return !!catalog?.models.some(model => model.identity === identity)
}

function legacyReviewSlot(catalog: Catalog, model: string, slot: string, target: string): string | undefined {
  if (continuationModel(catalog, model) && nativeReviewContinuationSupported()) {
    return legacyReviewSlotId(slot, target)
  }
}

function legacyReviewSlotId(slot: string, target: string): string {
  return `${slot}:${chainBasis(target)}`
}

function nativeReviewEnvironment(): NodeJS.ProcessEnv {
  return { POISE_NATIVE_NODE: process.execPath,
    POISE_NATIVE_PREPARE: resolve(agentInterfaceCwd(), '../../scripts/native-provider-prepare.mjs') }
}

function supersededReviewCheckpointKey(slot: string, call: LogEntry): string {
  return META_PREFIX + 'superseded_review_checkpoint:' + chainBasis([
    call.repo, call.pr_id, call.source, call.expected_head, call.actor?.toLowerCase(), call.model, slot,
  ])
}

function legacyReviewCheckpoint(snapshot: AgentLogSnapshot, history: LogEntry[], slot: string): ReviewCheckpoint | undefined {
  const call = history.find(entry => (entry.artifact?.review_resume as { slot?: string } | undefined)?.slot === slot)
  if (!call || !unambiguousAgentCall(snapshot, call) || !resourceReleaseProven({ ...call, completedAt: Date.parse(call.completed_at ?? '') }, true)) return undefined
  const rejectedAt = getMeta(supersededReviewCheckpointKey(slot, call))
  if (rejectedAt && Date.parse(agentCallStartedAt(call)) <= Date.parse(rejectedAt)) return undefined
  return yieldedReview(call) ?? yieldedFinalization(call) ?? legacyPacketFinalization(call) ?? undefined
}

// Slow idempotent preparation: eligibility probes, model resolution, sign-in
// gate, provider CLI updates and head reads. The checkout provisions in the
// launch phase, outside the sweep deadline. Runs without the behavior lock
// and takes no ownership; null means this target must not launch this tick.
// The PR-operation lease is released on every exit except a returned bundle,
// which carries it into the claim phase.
async function prepareReviewTarget(
  pr: DatastorePr,
  key: string,
  slot: ReviewerSlot,
): Promise<PreparedReviewTarget | null> {
  const accounts = prAccounts()
  const reviewer = configuredReviewer(pr.author)
  const target = reviewSlotTarget(key, slot)
  const checkTarget = `${target}:check`
  if (!isEnabled('review-new-prs') || behaviorAborted()) return null
  if (!behaviorRetryDue('review-new-prs', target) || !behaviorRetryDue('review-new-prs', checkTarget)) return null
  const incomplete = incompleteInitialReview(target, pr, reviewer)
  const checkKey = `${operationKey('review-new-prs')}:${target}`
  const checked = incompleteHeadChecks.get(checkKey)
  const cap = getReviewCap() ?? DEFAULT_PR_REVIEW_CAP
  const checkAge = checked ? Date.now() - checked.checkedAt : -1
  if (incomplete && checked?.callId === incomplete.callId && checked.updatedAt === pr.updated_at
    && checked.cap === cap && checkAge >= 0 && checkAge < INCOMPLETE_HEAD_RECHECK_MS) return null
  const operationId = await claimEligiblePrOperation('review-new-prs', target)
  if (!operationId) {
    console.log(`[behaviors] review-new-prs deferred for ${key}: PR operation busy`)
    return null
  }
  let prepared: PreparedReviewTarget | null = null
  const identity = { correlationId: operationId, behavior: 'review-new-prs', repository: pr.repo,
    target: `${pr.repo}#${pr.number}`, account: reviewer, phase: 'preparation' }
  try {
    return await withNoticeDiagnosticIdentity(identity, async () => {
      // An unchanged incomplete review is not a new round. Check before
      // preparing provider CLIs so a parked PR cannot consume a worker on
      // every scheduler sweep.
      if (incomplete) {
        const head = await currentHeadSha(pr.repo, pr.number, reviewer, false)
        if (head === incomplete.head || countReviewRounds(pr.repo, pr.number, head) >= cap
          || incompleteReviewHeld(await checkReviewActivity(pr.repo, pr.number, reviewer, incomplete.completedAt), head)) {
          rememberIncompleteHeadCheck(checkKey, incomplete.callId, pr.updated_at, cap)
          return null
        }
      }
      incompleteHeadChecks.delete(checkKey)
      if (await withNoticeDiagnosticIdentity({ ...identity, progress: { slot, primitive: 'head-sha', expectedHead: null } },
        () => packetBlocked('review-new-prs', pr.repo, pr.number, reviewer, undefined, false))) {
        if (!behaviorAborted()) clearBehaviorFailure('review-new-prs', checkTarget, reviewer)
        return null
      }
      // Recovery probe only: release a dead no-action launch so the claim
      // phase can reclaim this target. Its own writes are claim-guarded.
      await releaseFailedBehaviorIfNoAction('review-new-prs', pr, target, { slot })
      // A launch that is still held cannot be claimed: preparing it further only
      // spends GitHub reads. The claim phase keeps a budget stop's dead letter.
      const held = getFailedBehaviorLaunch('review-new-prs', target)
      if (held && held.launchError !== REVIEW_BUDGET_STOPPED) return null
      const m = pr.url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/)
      if (!m) throw new Error('not a github PR url: ' + pr.url)
      const [, owner, repo, num] = m
      const resolved = await waitForBehavior(slotModel(slot, panelSeedKey(pr.repo, pr.number, 'pr_review')))
      if (!resolved || !isEnabled('review-new-prs') || behaviorAborted()) return null
      const { model, recovery, catalog } = resolved
      const claude = needsClaude(catalog, model)
      const actor = reviewer
      const reviewSlot = legacyReviewSlot(catalog, model, slot, target)
      if (claude) await waitForBehavior(claudeAuth.requireReady())
      const modelCliEnv = reviewSlot ? nativeReviewEnvironment()
        : await prepareBehaviorModelClis(catalog, [model, recovery], operationId, 'review-new-prs')
      if (!modelCliEnv) return null
      // mkdir the cwd hack dir — agent-interface needs it to exist for
      // --pwd resolution behavior identical to triggerPrReview in agent.ts.
      await mkdir(join(GH_INTERFACE_CWD_ROOT, owner, repo), { recursive: true })
      if (!isEnabled('review-new-prs')) return null
      if (claude) await waitForBehavior(claudeAuth.requireReady())
      if (!isEnabled('review-new-prs') || behaviorAborted()) return null
      if (!renewPrOperationOwned(operationId, BEHAVIOR_CLAIM_RENEWAL_MS)) {
        captureBehaviorOutcome({ nativeId: operationId, state: 'failed', activity: 'settled', stateSource: 'native', outcome: 'preflight_failed' })
        throw new Error(`review PR operation ownership was lost for ${pr.repo}#${pr.number}`)
      }
      const expectedHead = await withNoticeDiagnosticIdentity({ ...identity, progress: { slot, primitive: 'head-sha', expectedHead: null } },
        () => currentHeadSha(pr.repo, pr.number, actor, false))
      if (incomplete) {
        const activity = await checkReviewActivity(pr.repo, pr.number, actor, incomplete.completedAt)
        if (incompleteReviewHeld(activity, expectedHead)) return null
      }
      if (countReviewRounds(pr.repo, pr.number, expectedHead) >= (getReviewCap() ?? DEFAULT_PR_REVIEW_CAP)) return null
      if (!isEnabled('review-new-prs') || behaviorAborted() || !prAccountsMatch(accounts) || !stillEligible('review-new-prs', pr, actor)) return null
      let changes: ChangesAddressedResult | null = null
      if (reviewer) {
        changes = await withNoticeDiagnosticIdentity({ ...identity, progress: { slot, primitive: 'requested-changes-addressed', expectedHead } },
          () => checkChangesAddressed(pr.repo, pr.number, reviewer, false))
        if (!isEnabled('review-new-prs') || behaviorAborted()) return null
      }
      prepared = {
        accounts, pr, num, key, slot, target, checkTarget, operationId,
        owner, repo, reviewer, actor, model, recovery, catalog,
        modelCliEnv, expectedHead, changes, reviewSlot, source: 'poise:review-new-prs',
      }
      return prepared
    })
  } catch (error) {
    const context = diagnosticIdentity(error)
    const primitive = context?.progress?.primitive
    if (typeof primitive !== 'string' || error instanceof BehaviorLogFeedError) throw error
    if (behaviorAborted() && error instanceof Error && error.name === 'AbortError') return null
    let retry: BehaviorFailureState | null = null
    try {
      if (!behaviorAborted()) {
        recordBehaviorFailure('review-new-prs', 'operation', error, checkTarget, { actingAccount: reviewer })
        retry = getBehaviorFailureState('review-new-prs', checkTarget)
      }
    } finally {
      diagnosticFailure(`github-interface.${primitive}`, error, { ...context, ...context?.progress, timeoutMs: 30_000, retry })
    }
    return null
  } finally {
    if (!prepared) releasePrOperationOwned(operationId)
  }
}

// Fire-and-forget spawn for an already claimed target. Runs without the
// behavior lock: the atomic claim plus launch intent is the ownership.
async function spawnReviewLaunch(prepared: PreparedReviewTarget, claimId: string, setting: BehaviorSetting, pwd: string): Promise<void> {
  const { pr, target: claimTarget } = prepared
  const cap = getReviewCap() ?? DEFAULT_PR_REVIEW_CAP
  const completed = countReviewRounds(pr.repo, pr.number, prepared.expectedHead)
  if (completed >= cap) {
    releaseOwnedClaim('review-new-prs', claimTarget, claimId)
    return
  }
  const args = [
    '--pr-review',
    reviewPrRef(pwd, prepared.owner, prepared.repo, Number(prepared.num)),
    '--model',
    prepared.model,
    '--recovery-model',
    prepared.recovery,
    '--actor',
    prepared.actor,
    '--expected-head',
    prepared.expectedHead,
    '--source',
    prepared.source,
    '--correlation-id',
    claimId,
    '--pwd',
    pwd,
    '--p',
    setting,
    ...noteArgs('review-new-prs'),
    ...reviewRoundArgs(completed, cap),
    ...(prepared.reviewSlot ? reviewContinuationArgs(prepared.reviewSlot, prepared.checkpoint) : []),
  ]
  await withNoticeDiagnosticIdentity({ correlationId: claimId, behavior: 'review-new-prs', repository: pr.repo, target: `${pr.repo}#${pr.number}`, account: prepared.actor }, async () => {
    if (!renewPrOperationOwned(claimId, BEHAVIOR_CLAIM_RENEWAL_MS)) {
      captureBehaviorOutcome({ nativeId: claimId, state: 'failed', activity: 'settled', stateSource: 'native',
        outcome: 'preflight_failed', completedAt: new Date().toISOString() })
      throw new Error(`review PR operation ownership was lost for ${pr.repo}#${pr.number}`)
    }
    try { await spawnDetached(AGENT_INTERFACE, args, {
      cwd: agentInterfaceCwd(),
      env: { ...claudeSubscriptionEnvironment(), ...prepared.modelCliEnv, ...reviewInputHintEnvironment() },
      onExit: settleClaimAfterExit('review-new-prs', claimTarget, claimId),
    }) } catch (error) {
      captureBehaviorOutcome({ nativeId: claimId, state: 'failed', activity: 'settled', stateSource: 'native', outcome: 'spawn_failed' })
      throw error
    }
    if (prepared.operatorRetryKey) setMeta(prepared.operatorRetryKey, '')
    markClaimLaunched(claimId)
  })
}

const INITIAL_REVIEW_BASELINE_KEY = 'behavior_review_new_prs_initial_baseline'

function prepareInitialReviewBaselines(): void {
  if (getMeta(enabledKey('review-new-prs')) !== '1') return
  db.transaction(() => {
    const completed = listSeenTargets('review-new-prs').some((target) =>
      target === REVIEW_SNAPSHOT_TARGET || target === LEGACY_REVIEW_SNAPSHOT_TARGET
      || target.startsWith(`${REVIEW_SNAPSHOT_TARGET}:org:`))
    if (completed) return
    // Reserve every initial account before any asynchronous snapshot can finish.
    // A partial first enable must still baseline its failed account on retry.
    for (const org of readyOrganizations()) {
      behaviorOrganization.run(org, () => setMeta(INITIAL_REVIEW_BASELINE_KEY, '1'))
    }
  }).immediate()
}

async function initializeReviewBaseline(): Promise<boolean> {
  if (hasSeen('review-new-prs', snapshotTarget())) return false
  if (getMeta(INITIAL_REVIEW_BASELINE_KEY) === '1') {
    await snapshotReviewNewPrs()
    return true
  }
  // Coverage expanded after automation was established: open PRs in the newly
  // covered account are eligible, rather than silently absorbed into a baseline.
  recordSeen('review-new-prs', snapshotTarget())
  return false
}

async function snapshotReviewNewPrs(): Promise<void> {
  // A missing marker is the sole readiness predicate. Clear it before work so
  // a concurrent tick (including one in another local server process) takes
  // the safe snapshot path instead of firing against a partial snapshot.
  releaseSeen('review-new-prs', snapshotTarget())
  const author = getMeta('me') || ''
  if (!author) return
  try {
    // Skipped repositories included: the baseline is what was already open
    // when the behavior began (see Repository skips).
    const prs = await listOpenPrsByAuthor(author)
    if (!isEnabled('review-new-prs')) return
    for (const p of prs) {
      if (behaviorAborted()) {
        throw behaviorSignal()?.reason ?? new Error('review snapshot aborted')
      }
      recordSeen('review-new-prs', `${p.repo}#${p.number}`)
    }
    // A real marker distinguishes an intentionally empty snapshot from
    // "snapshot has never completed". Without it, the first PR created in
    // an initially empty repository was silently absorbed by a later
    // snapshot instead of triggering the behavior.
    recordSeen('review-new-prs', snapshotTarget())
    setMeta(INITIAL_REVIEW_BASELINE_KEY, '')
  } catch (err) {
    releaseSeen('review-new-prs', snapshotTarget())
    if (!staleDatastoreFailure(err)) console.error('[behaviors] snapshot failed:', err)
    throw err
  }
}

function migrateReviewNewPrsLedger(): void {
  const version = getMeta('behavior_review_new_prs_keyver')
  if (version === '3') return

  // A completed v2 snapshot is authoritative for what was already known.
  // Copy its per-head targets to PR-level targets and retain the originals:
  // launch metadata on those rows is downstream approval evidence.
  if (version === '2') {
    const legacyTargets = listSeenTargets('review-new-prs').filter((target) => target === LEGACY_REVIEW_SNAPSHOT_TARGET || organizationOwns(target))
    if (legacyTargets.includes(LEGACY_REVIEW_SNAPSHOT_TARGET)) {
      for (const target of legacyTargets) {
        const separator = target.indexOf('@')
        if (separator > 0) recordSeen('review-new-prs', target.slice(0, separator))
      }
      recordSeen('review-new-prs', snapshotTarget())
    }
  }
  setMeta('behavior_review_new_prs_keyver', '3')
}

const FAILED_SNAPSHOT_RECOVERY_META = 'behavior_review_new_prs_failed_snapshot_recovery_v1'
const SNAPSHOT_RECOVERY_META = 'behavior_review_new_prs_snapshot_recovery_v2'

async function recoverSnapshotReviews(
  prs: DatastorePr[],
): Promise<void> {
  if (currentOrganization()?.managed || getMeta(SNAPSHOT_RECOVERY_META) === '1') return
  const previousRecoveryComplete = getMeta(FAILED_SNAPSHOT_RECOVERY_META) === '1'
  const open = new Set(prs.map((pr) => `${pr.repo}#${pr.number}`))
  const candidates = listSnapshotOnlySeen('review-new-prs')
    .filter((row) => row.target !== snapshotTarget() && open.has(row.target))
  if (candidates.length > 0) {
    const snapshot = await readBehaviorLogSnapshot()
    const logs = snapshot.entries
    let uncertain = false
    for (const candidate of candidates) {
      const separator = candidate.target.lastIndexOf('#')
      const repo = candidate.target.slice(0, separator)
      const prId = candidate.target.slice(separator + 1)
      const reviewer = configuredReviewer(prs.find((pr) => pr.repo === repo && String(pr.number) === prId)!.author)
      const matching = logs.filter((entry) =>
        entry.behavior === 'pr_review'
        && entry.repo === repo
        && entry.pr_id === prId
        && entry.actor?.toLowerCase() === reviewer.toLowerCase())
      if (logQuarantine(snapshot, { repo, prId, behavior: 'pr_review' })
        || matching.some((entry) => logQuarantine(snapshot, {
          id: entry.id, correlationId: entry.correlation_id,
        }, true))) {
        db.transaction(() => {
          const changed = cachedStatement(db, `
            UPDATE behavior_seen SET launch_quarantine = 'unreadable', launch_error = 'snapshot review evidence is unreadable'
            WHERE key = 'review-new-prs' AND target = ? AND seen_at = ?
              AND claim_id = '' AND launch_requested_at IS NULL AND launch_quarantine IS NULL
          `).run(candidate.target, candidate.seenAt)
          if (changed.changes) cachedStatement(db, `
            INSERT INTO behavior_dead_letters(id, behavior, target, repo, pr, actor, source, correlation_id, error, created_at)
            VALUES(?, 'review-new-prs', ?, ?, ?, ?, 'poise:snapshot-recovery', ?, 'snapshot review evidence is unreadable', ?)
          `).run(randomUUID(), candidate.target, repo, Number(prId), reviewer,
            `snapshot:${candidate.target}:${candidate.seenAt}`, new Date().toISOString())
        })()
        uncertain = true
        continue
      }
      const completed = matching.some((entry) => entry.status === 'completed')
      const previouslyUnreadable = cachedStatement(db, `
        SELECT 1 FROM behavior_seen WHERE key = 'review-new-prs' AND target = ? AND seen_at = ?
          AND claim_id = '' AND launch_requested_at IS NULL AND launch_quarantine IS NOT NULL
      `).get(candidate.target, candidate.seenAt)
      if (previouslyUnreadable) {
        if (!completed) { uncertain = true; continue }
        cachedStatement(db, `
          UPDATE behavior_seen SET launch_quarantine = NULL, launch_error = NULL
          WHERE key = 'review-new-prs' AND target = ? AND seen_at = ?
            AND claim_id = '' AND launch_requested_at IS NULL AND launch_quarantine = 'unreadable'
        `).run(candidate.target, candidate.seenAt)
        cachedStatement(db, `
          UPDATE behavior_dead_letters SET retired_at = ?
          WHERE behavior = 'review-new-prs' AND target = ? AND source = 'poise:snapshot-recovery'
            AND correlation_id = ? AND retired_at IS NULL
        `).run(new Date().toISOString(), candidate.target, `snapshot:${candidate.target}:${candidate.seenAt}`)
      }
      const failedBeforeSnapshot = matching.some((entry) =>
        entry.status === 'failed'
        && Date.parse(entry.started_at) <= Date.parse(candidate.seenAt))
      const matureRuntime = logs.some((entry) =>
        entry.behavior === 'pr_review'
        && entry.actor?.toLowerCase() === reviewer.toLowerCase()
        && Date.parse(entry.started_at) < Date.parse(candidate.seenAt))
      if (!completed && (failedBeforeSnapshot
        || (matching.length === 0 && previousRecoveryComplete && matureRuntime))) {
        releaseSeen('review-new-prs', candidate.target)
      }
    }
    if (uncertain) return
  }
  setMeta(SNAPSHOT_RECOVERY_META, '1')
}

async function retainPrSweepProgress(
  key: 'review-new-prs' | 'approve-prs',
  progress: Record<string, string | number | null> & { launched: number },
  attemptedClaims: Set<string>,
  lifecycleSignal: AbortSignal | undefined,
): Promise<void> {
  const context = diagnosticIdentity()
  if (!context) return
  context.progress = progress
  const reason = behaviorSignal()?.reason
  if (reason instanceof DOMException && reason.name === 'TimeoutError') {
    const claims = listBehaviorLaunchClaims(key).filter((claim) => attemptedClaims.has(claim.claimId))
    let snapshot: AgentLogSnapshot | null = null
    let ownershipError: string | null = null
    try {
      // The work deadline has expired, but Caller may have registered a
      // launch since the last read. Observe it without admitting more work.
      snapshot = await fetchAgentLogSnapshot({ fresh: true, signal: lifecycleSignal })
    } catch (error) { ownershipError = behaviorErrorMessage(error) }
    const launches = claims.map((claim) => {
      const call = snapshot?.entries.find((row) => row.correlation_id === claim.launchCorrelationId)
      const owned = snapshot && call && !claim.launchQuarantine && !claim.launchError
        && unambiguousAgentCall(snapshot, call)
        && claim.launchCorrelationId === claim.claimId
        && (!claim.launchCallId || claim.launchCallId === call.id)
        && claim.launchBehavior === upstreamBehavior(key) && call.behavior === claim.launchBehavior
        && call.repo === claim.launchRepo && String(call.pr_id) === String(claim.launchPr)
        && call.actor?.toLowerCase() === claim.launchActor.toLowerCase()
        && claim.launchSource === `poise:${key}` && call.source === claim.launchSource
        && call.expected_head === claim.launchExpectedHead
        && Number.isFinite(Date.parse(claim.launchRequestedAt))
        && Date.parse(agentCallStartedAt(call)) >= Date.parse(claim.launchRequestedAt)
        && RUNNING_AGENT_STATUSES.has(call.status.toLowerCase())
        && call.action == null && call.outcome == null && call.head_sha == null
        && call.review_id == null && call.receipts == null && call.review_comments == null
      return { target: claim.target, claimId: claim.claimId, correlationId: claim.launchCorrelationId,
        expectedHead: claim.launchExpectedHead, callId: call?.id ?? claim.launchCallId,
        status: call?.status ?? null, ownership: owned ? 'owned' : 'unresolved' }
    })
    const org = currentOrganization()
    const continuationAt = tickerStarted && tickTimer && isRunnable(key)
      && !releaseBackgroundPaused() && !releaseSwitchPending()
      && org && readyOrganizations().some((ready) => ready.login === org.login && ready.datastorePath === org.datastorePath)
      ? nextTickAtMs : null
    // Approve-prs also defers when prepared approvals remain before any launch
    // attempt, proven by an empty attempted-claims set; every attempted claim
    // must stay visible, so a released attempt cannot hide behind a survivor.
    const deferred = key === 'approve-prs'
      ? continuationAt !== null && snapshot !== null
        && launches.length === attemptedClaims.size && launches.length === progress.launched
        && (launches.length > 0 || Number(progress.launchesPending ?? 0) > 0)
        && launches.every((launch) => launch.ownership === 'owned')
      : continuationAt !== null && launches.length > 0
        && launches.length === progress.launched && launches.every((launch) => launch.ownership === 'owned')
    context.progress = { ...progress, cursor: getMeta(key === 'review-new-prs' ? 'behavior_review_new_prs_prepare_cursor' : 'behavior_approve_prs_cursor'), launches, ownershipError,
      continuationAt, disposition: deferred ? 'deferred' : 'unresolved' }
  }
}

async function tickReviewNewPrs(fresh = false, targets?: ReadonlySet<string>): Promise<void> {
  if (!isEnabled('review-new-prs')) return
  const author = getMeta('me') || ''
  if (!author) return
  const context = diagnosticIdentity()
  const progress = { eligiblePrs: null as number | null, checksPending: null as number | null,
    prepared: 0, launched: 0, publication: 'unverified' }
  const attemptedClaims = new Set<string>()
  const lifecycleSignal = behaviorAbortController?.signal
  const sweepSignal = behaviorSignal()
  if (context) context.progress = progress
  // Settle launch claims before any eligibility read in this tick. The
  // approve-prs tick runs concurrently and evaluates against settled
  // review state, so reconciliation keeps its historical tick-head
  // position even though claiming moved after preparation. Contention
  // here defers before any slow CLI work runs.
  await withBehaviorProcessLock('review-new-prs', async () => {
    await reconcileBehaviorLaunchClaims('review-new-prs', fresh)
  })
  // A pause holds new launches; the reconciliation above still settled
  // what already launched, and the ledger keeps new work for the resume.
  if (isPaused('review-new-prs')) return

  // keyver=3 restores one initial review per PR. Convert a complete v2 ledger
  // in place so a PR opened during downtime is not absorbed by a deploy-time
  // snapshot, while historical launch evidence remains available to approval.
  // Idempotent writes only; concurrent ticks converge on the same rows.
  migrateReviewNewPrsLedger()

  if (await initializeReviewBaseline()) return
  try {
    if (context && !sweepSignal?.aborted) context.phase = 'listing'
    const reviewerCount = getReviewers('review-new-prs')
    await retireStaleReviewerTrips()
    // Admission remembers the configured panel; only launches slide past
    // tripped reviewers, so a recovered reviewer still owns its waiting slot.
    // A fixed panel guards on its configured count, so a blocked reviewer
    // holds the scan before any external work; a Random panel guards on the
    // full set, since different targets draw different slots.
    const stored = getModelSettings().places?.['pr_review']?.slot ?? 'primary'
    const guard = stored === 'random'
      ? availableReviewSlots(await launchReviewPanel(REVIEWER_SLOTS.length, 'pr_review', 'guard:pr_review'))
      : availableReviewSlots(await launchReviewPanel(reviewerCount, 'pr_review'))
    if (guard.length === 0) return
    const prs = await listEligiblePrs('review-new-prs', author)
    progress.eligiblePrs = prs.length
    await recoverSnapshotReviews(prs)
    let failure: unknown
    const ordered = targets ? prs.filter((pr) => targets.has(`${pr.repo}#${pr.number}`))
      : orderByCursor(prs, 'behavior_review_new_prs_prepare_cursor')
    // Each PR draws its own seeded panel, so a Random target keeps exactly
    // its N reviewers across ticks while different PRs spread across slots.
    const panels = new Map<string, { intended: ReviewerSlot[], runnable: ReviewerSlot[] }>()
    for (const pr of ordered) {
      const key = `${pr.repo}#${pr.number}`
      const seedKey = panelSeedKey(pr.repo, pr.number, 'pr_review')
      const intended = (await reviewPanel(reviewerCount, 'pr_review', seededRandom(seedKey))).reviewers.map(({ slot }) => slot)
      const runnable = availableReviewSlots(await launchReviewPanel(reviewerCount, 'pr_review', seedKey))
      panels.set(key, { intended, runnable })
    }
    const candidates = ordered.flatMap((pr) => {
      const key = `${pr.repo}#${pr.number}`
      // Advisory only: the claim phase re-derives admission from fresh
      // reads. A fresh primary admits the current panel; already handled
      // PRs do not gain new reviewers when the configured panel grows.
      const primaryFresh = !hasSeen('review-new-prs', key) || !!getFailedBehaviorLaunch('review-new-prs', key)
      // Remember the original panel even if one provider cannot start yet.
      // Its admitted reviewers still run after a sibling finishes; increasing
      // the panel later must not add reviewers to historical PRs.
      const panelKey = `${META_PREFIX}review_new_prs_panel:${key}`
      const admitted = parseJsonMeta(panelKey)
      const { intended, runnable: slots } = panels.get(key)!
      const admittedSlots = new Set(
        (Array.isArray(admitted) ? admitted : primaryFresh ? intended : []) as ReviewerSlot[],
      )
      return slots.filter((slot) => {
        const target = reviewSlotTarget(key, slot)
        const incomplete = !!incompleteInitialReview(target, pr, configuredReviewer(pr.author))
        if (slot === 'primary') return primaryFresh || incomplete
        return (admittedSlots.has(slot) && (!hasSeen('review-new-prs', target) || incomplete)) || !!getFailedBehaviorLaunch('review-new-prs', target)
      }).map((slot) => [pr, key, slot] as const)
    })
    // Phase 1 — prepare every candidate without the behavior lock. Slow
    // idempotent work only; nothing here takes ownership. A small pool, not
    // one process per candidate at once, and the cursor rotates coverage so
    // the next sweep prepares the rest.
    const prepared: PreparedReviewTarget[] = []
    progress.checksPending = candidates.length
    if (context && !sweepSignal?.aborted) context.phase = 'preparation'
    await forEachPool(candidates, REVIEW_PREPARE_CONCURRENCY, async ([pr, key, slot]) => {
      const target = reviewSlotTarget(key, slot)
      const checkTarget = `${target}:check`
      const reviewer = configuredReviewer(pr.author)
      if (!targets) setMeta('behavior_review_new_prs_prepare_cursor', key)
      try {
        const bundle = await prepareReviewTarget(pr, key, slot)
        if (bundle) { prepared.push(bundle); progress.prepared++ }
        if (!behaviorAborted()) progress.checksPending! -= 1
      } catch (err) {
        if (behaviorAborted()) return
        if (!(err instanceof BehaviorLogFeedError)) console.error(`[behaviors] review-new-prs step failed for ${pr.repo}#${pr.number} (${slot}):`, err)
        if (err instanceof BehaviorLogFeedError) failure ??= err
        else recordBehaviorFailure('review-new-prs', 'operation', err, checkTarget, { actingAccount: reviewer })
      }
    }).catch(error => { failure ??= error })
    // An expired operation deadline must not discard prepared reviews: a slow
    // sweep still claims and launches what it managed to prepare, and the next
    // sweep prepares the rest.
    if (behaviorLifecycleAborted() || !isRunnable('review-new-prs')) {
      for (const bundle of prepared) releasePrOperationOwned(bundle.operationId)
      return
    }
    // Phase 2 — one short critical section per tick: re-evaluate every
    // prepared target from fresh reads, claim and record intent. Local
    // SQLite only. Losing the race defers the whole tick explicitly via
    // runBehaviorCycle; prepared leases are released first.
    const claimed: { prepared: PreparedReviewTarget, claimId: string, setting: BehaviorSetting }[] = []
    const releasePhase2Leases = () => {
      const released = new Set(claimed.map((entry) => entry.prepared))
      for (const entry of claimed) {
        releaseOwnedClaim('review-new-prs', entry.prepared.target, entry.claimId)
        releasePrOperationOwned(entry.prepared.operationId)
      }
      claimed.length = 0
      for (const bundle of prepared) {
        if (!released.has(bundle)) releasePrOperationOwned(bundle.operationId)
      }
    }
    try {
      if (context && !sweepSignal?.aborted) context.phase = 'claim'
      await underLifecycleSignal(() => withBehaviorProcessLock('review-new-prs', async () => {
        // Read the ceiling here, closest to the spawn: narrowing it in the
        // view must take effect on launches already being prepared.
        const setting = getSetting('review-new-prs')
        for (const bundle of prepared) {
          const { pr, key, slot, target, checkTarget, operationId } = bundle
          const releaseLeases = (claimId: string | null) => {
            if (claimId) releaseOwnedClaim('review-new-prs', target, claimId)
            releasePrOperationOwned(operationId)
          }
          // A throw after the atomic claim but before the push below must
          // release the claim, not just the operation lease. Cleared
          // wherever the claim transfers (claimed push, explicit release)
          // or is intentionally retained (terminal changes-skip).
          let ownedClaimId: string | null = null
          try {
            if (behaviorAborted()) { releasePhase2Leases(); return }
            if (!isRunnable('review-new-prs')) { releaseLeases(null); continue }
            if (!behaviorRetryDue('review-new-prs', target) || !behaviorRetryDue('review-new-prs', checkTarget)) { releaseLeases(null); continue }
            if (!prAccountsMatch(bundle.accounts) || !stillEligible('review-new-prs', pr, bundle.actor)) { releaseLeases(null); continue }
            const primaryFresh = !hasSeen('review-new-prs', key) || !!getFailedBehaviorLaunch('review-new-prs', key)
            const panelKey = `${META_PREFIX}review_new_prs_panel:${key}`
            const seedKey = panelSeedKey(pr.repo, pr.number, 'pr_review')
            let admitted = parseJsonMeta(panelKey)
            if (!Array.isArray(admitted)) {
              const fresh = await reviewPanel(getReviewers('review-new-prs'), 'pr_review', seededRandom(seedKey))
              admitted = primaryFresh ? fresh.reviewers.map(({ slot: admittedSlot }) => admittedSlot) : []
              if (primaryFresh) setMeta(panelKey, JSON.stringify(admitted))
            }
            const admittedSlots = new Set(admitted as ReviewerSlot[])
            const incomplete = incompleteInitialReview(target, pr, bundle.actor)
            const retryIncomplete = incomplete !== null && incomplete.head !== bundle.expectedHead
            const admittedNow = slot === 'primary'
              ? primaryFresh || retryIncomplete
              : (admittedSlots.has(slot) && (!hasSeen('review-new-prs', target) || retryIncomplete)) || !!getFailedBehaviorLaunch('review-new-prs', target)
            if (!admittedNow) { releaseLeases(null); continue }
            if (retryIncomplete && bundle.changes?.hasChangeRequest) { releaseLeases(null); continue }
            // The panel may have changed while this target was prepared;
            // the prepared CLI environment belongs to the prepared model.
            // Resolved per target: claiming a probe re-trips its reviewer,
            // so targets behind it in this tick see the substitute.
            const launchModels = new Map((await launchReviewPanel(getReviewers('review-new-prs'), 'pr_review', seedKey))
              .reviewers.map((entry) => [entry.slot, entry.model]))
            if (launchModels.get(slot) !== bundle.model) { releaseLeases(null); continue }
            const stopSnapshot = await readBehaviorLogSnapshot()
            const retry = prReviewRetryState(stopSnapshot, 'review-new-prs', pr.repo,
              pr.number, bundle.expectedHead, bundle.actor, bundle.model, target)
            if (retry.stopped && !retry.operatorRetryKey) {
              ensureBudgetStopHold('review-new-prs', pr.repo, pr.number, bundle.expectedHead,
                bundle.actor, bundle.model, target, stopSnapshot)
              releaseLeases(null); continue
            }
            // Another reviewer's outage freed this pull request. Caller still
            // refuses this one while its own stopped review matches the inputs.
            const stopped = bundle.reviewSlot
              ? stoppedReviewCall(retry.calls.filter(call => call.model === bundle.model), bundle.reviewSlot) : null
            if (stopped && await heldReviewInput(stopped, pr.repo, pr.number, bundle.actor, 'poise:review-new-prs',
              bundle.expectedHead, pr.updated_at) !== 'changed') {
              retainFailedReview('review-new-prs', pr.repo, pr.number, bundle.expectedHead, bundle.actor, target, stopped, stopped.error)
              releaseLeases(null); continue
            }
            bundle.operatorRetryKey = retry.operatorRetryKey ?? undefined
            bundle.checkpoint = legacyReviewCheckpoint(stopSnapshot, retry.calls.filter(call => call.model === bundle.model), legacyReviewSlotId(slot, target))
            if (bundle.checkpoint && !bundle.reviewSlot) {
              recordBehaviorFailure('review-new-prs', 'operation', `Review Call ${bundle.checkpoint.root_call} awaits Caller continuation support`, checkTarget, { noBackoff: true })
              releaseLeases(null); continue
            }
            // A retained launch cannot be claimed. It must not use up the
            // recovery probe another waiting pull request could launch with.
            if (getFailedBehaviorLaunch('review-new-prs', target)) { releaseLeases(null); continue }
            // A full shared budget stops here, before the probe and the
            // claim: the candidate retries on the next tick instead of
            // consuming a recovery probe for a launch that cannot run.
            if (!behaviorCheckSlots.available('behavior')) {
              if (process.env.POISE_NATIVE_CONTROL) waitForLegacyReviewSlot('review-new-prs', target)
              releaseLeases(null); continue
            }
            // At most one probe per backoff window: a sibling that already
            // claimed it makes this target wait for the verdict.
            if (!claimReviewerTripProbe(bundle.model)) { releaseLeases(null); continue }
            // Atomic claim: exactly one caller succeeds for any given key
            // across all concurrent runtimes. Losers skip silently.
            const claimId = retryIncomplete ? db.transaction(() => {
              // Preserve the prior result and its review-round accounting.
              // The predicate prevents overwriting another run's ownership.
              const moved = cachedStatement(db, `
                UPDATE behavior_seen SET target = ?
                WHERE key = 'review-new-prs' AND target = ? AND claim_id = ''
                  AND launch_call_id = ? AND launch_head_sha = ? AND launch_outcome = 'incomplete'
                  AND launch_error IS NULL AND launch_quarantine IS NULL
              `).run(`${target}@incomplete:${incomplete.callId}`, target, incomplete.callId, incomplete.head)
              if (moved.changes !== 1) return null
              const owned = claimSeenOwnedAs('review-new-prs', target, operationId)
              if (!owned) throw new Error('incomplete review changed during readmission')
              return owned
            })() : claimSeenOwnedAs('review-new-prs', target, operationId)
            if (!claimId) { releaseLeases(null); continue }
            ownedClaimId = claimId
            trackClaim('review-new-prs', target, claimId)
            // Guard against double-firing with approve-prs: if the agent account
            // has an outstanding CHANGES_REQUESTED on this PR, the follow-up
            // loop is approve-prs's job. This is an intentional terminal skip,
            // so its claim is retained. The address check ran during
            // preparation, so a request landing in the seconds since is
            // caught on the next tick.
            if (bundle.changes?.hasChangeRequest && bundle.actor.toLowerCase() !== (getMeta('me') || '').toLowerCase()) {
              completeOwnedClaim('review-new-prs', target, claimId)
              ownedClaimId = null
              releasePrOperationOwned(operationId)
              if (!behaviorAborted()) clearBehaviorFailure('review-new-prs', checkTarget, bundle.actor)
              console.log(`[behaviors] review-new-prs skipped for ${pr.repo}#${pr.number} — outstanding CHANGES_REQUESTED, approve-prs owns it`)
              continue
            }
            if (!markLaunchIntent(
              'review-new-prs',
              pr,
              target,
              claimId,
              bundle.expectedHead,
              bundle.actor,
              slot,
              // Fresh, not the bundle's advisory copy: the panel may have
              // changed while this target was prepared.
              [...admittedSlots],
              undefined,
              bundle.reviewSlot,
            )) { ownedClaimId = null; releaseLeases(claimId); continue }
            claimed.push({ prepared: bundle, claimId, setting })
            attemptedClaims.add(claimId)
            ownedClaimId = null
          } catch (err) {
            if (behaviorAborted()) {
              if (ownedClaimId) releaseOwnedClaim('review-new-prs', target, ownedClaimId)
              releasePhase2Leases()
              return
            }
            if (!(err instanceof BehaviorLogFeedError)) console.error(`[behaviors] review-new-prs step failed for ${pr.repo}#${pr.number} (${slot}):`, err)
            if (err instanceof BehaviorLogFeedError) failure ??= err
            else recordBehaviorFailure('review-new-prs', 'operation', err, checkTarget, { actingAccount: bundle.actor })
            releaseLeases(ownedClaimId)
          }
        }
      }))
    } catch (err) {
      releasePhase2Leases()
      throw err
    }
    // Phase 3a — re-verify every claimed head through the same bounded
    // pool as preparation: the preparation's head read is stale by now
    // whenever the pull request moved during the claim phase, and launching
    // anyway spawns a worker Caller's head check is already doomed to
    // refuse. A stale preparation ends here as a retained no-op before it
    // provisions or spawns, so a fast-moving pull request costs one head
    // read per tick instead of one preflight failure per backoff window.
    // The next tick prepares fresh on the new head; Caller's exact-head
    // checks still backstop the remaining race.
    const verified: { prepared: PreparedReviewTarget, claimId: string, setting: BehaviorSetting }[] = []
    if (context && !sweepSignal?.aborted) context.phase = 'head-verification'
    await underLifecycleSignal(() => forEachPool(claimed, REVIEW_PREPARE_CONCURRENCY, async ({ prepared: bundle, claimId, setting }) => {
      const { pr, slot, target } = bundle
      try {
        const currentHead = await withNoticeDiagnosticIdentity({ correlationId: claimId, behavior: 'review-new-prs',
          repository: pr.repo, target: `${pr.repo}#${pr.number}`, account: bundle.actor, phase: 'revalidation',
          progress: { slot, primitive: 'head-sha', expectedHead: bundle.expectedHead } },
        () => currentHeadSha(pr.repo, pr.number, bundle.actor, false))
        if (currentHead !== bundle.expectedHead) {
          releaseOwnedClaim('review-new-prs', target, claimId)
          releasePrOperationOwned(bundle.operationId)
          captureBehaviorOutcome({ nativeId: claimId, state: 'completed', activity: 'settled', stateSource: 'native',
            outcome: 'no_op', head: bundle.expectedHead, completedAt: new Date().toISOString() })
          console.log(`[behaviors] review-new-prs deferred for ${pr.repo}#${pr.number} — head moved during preparation`)
          return
        }
        verified.push({ prepared: bundle, claimId, setting })
      } catch (err) {
        let retry: BehaviorFailureState | null = null
        try {
          try {
            if (behaviorAborted()) return
            if (err instanceof BehaviorLogFeedError) failure ??= err
            else {
              recordBehaviorFailure('review-new-prs', 'operation', err, `${target}:check`, { actingAccount: bundle.actor })
              retry = getBehaviorFailureState('review-new-prs', `${target}:check`)
            }
          } finally {
            releaseOwnedClaim('review-new-prs', target, claimId)
            releasePrOperationOwned(bundle.operationId)
            if (!behaviorAborted()) captureBehaviorOutcome({ nativeId: claimId, state: 'failed', activity: 'settled', stateSource: 'native',
              outcome: 'preflight_failed', head: bundle.expectedHead, completedAt: new Date().toISOString() })
          }
        } finally {
          if (!(err instanceof BehaviorLogFeedError) && !(behaviorAborted() && err instanceof Error && err.name === 'AbortError')) {
            const context = diagnosticIdentity(err)
            if (context?.phase === 'revalidation' && context.progress?.primitive === 'head-sha') {
              diagnosticFailure('github-interface.head-sha', err, { ...context, ...context.progress, timeoutMs: 30_000, retry })
            } else console.error(`[behaviors] review-new-prs step failed for ${pr.repo}#${pr.number} (${slot}):`, err)
          }
        }
      }
    }))
    // Phase 3b — provision the checkout and spawn every verified target
    // without the behavior lock: the atomic claim plus launch intent is the
    // ownership. The checkout runs here, under the lifecycle signal, so a
    // cold clone can't consume the sweep deadline.
    if (context && !sweepSignal?.aborted) context.phase = 'launch'
    await underLifecycleSignal(() => Promise.all(verified.map(async ({ prepared: bundle, claimId, setting }) => {
      const { pr, slot, target, checkTarget } = bundle
      let checkoutReady = false
      try {
        // Shed load before provisioning a checkout: a launch past the
        // shared budget defers without backoff and retries when a slot frees.
        const checkSlot = tryLegacyReviewSlot('review-new-prs', target)
        if (!checkSlot) {
          releaseOwnedClaim('review-new-prs', target, claimId)
          releasePrOperationOwned(bundle.operationId)
          if (!behaviorAborted()) {
            recordCheckSlotBusy('review-new-prs', `${pr.repo}#${pr.number}`, checkTarget)
            // The phase-2 launch intent already admitted this claim: close
            // the ledger attempt so a later retry inherits no unknown activity.
            captureBehaviorOutcome({ nativeId: claimId, state: 'completed', activity: 'settled', stateSource: 'native',
              outcome: 'no_op', head: bundle.expectedHead, completedAt: new Date().toISOString() })
          }
          return
        }
        attachCheckSlotToClaim(claimId, checkSlot)
        if (!renewPrOperationOwned(claimId, PR_OPERATION_EVALUATION_LEASE_MS)) {
          throw new Error(`review PR operation ownership was lost for ${pr.repo}#${pr.number}`)
        }
        const pwd = await withNoticeDiagnosticIdentity({ correlationId: claimId, behavior: 'review-new-prs',
          repository: pr.repo, target: `${pr.repo}#${pr.number}`, account: bundle.actor, phase: 'checkout',
          expectedHead: bundle.expectedHead, progress: { slot, expectedHead: bundle.expectedHead } },
        () => localCheckoutPath(bundle.owner, bundle.repo, pr.number, bundle.expectedHead, bundle.actor, false))
        if (behaviorAborted() || !isRunnable('review-new-prs') || !prAccountsMatch(bundle.accounts) || !stillEligible('review-new-prs', pr, bundle.actor)) {
          releaseOwnedClaim('review-new-prs', target, claimId)
          releasePrOperationOwned(bundle.operationId)
          captureBehaviorOutcome({ nativeId: claimId, state: 'completed', activity: 'settled', stateSource: 'native',
            outcome: 'no_op', head: bundle.expectedHead, completedAt: new Date().toISOString() })
          return
        }
        if (!renewPrOperationOwned(claimId, PR_OPERATION_EVALUATION_LEASE_MS)) {
          throw new Error(`review PR operation ownership was lost for ${pr.repo}#${pr.number}`)
        }
        checkoutReady = true
        await spawnReviewLaunch(bundle, claimId, setting, pwd)
        progress.launched++
        if (!behaviorAborted()) clearBehaviorFailure('review-new-prs', checkTarget, bundle.actor)
        console.log(`[behaviors] review-new-prs fired for ${pr.repo}#${pr.number} (p=${setting}, ${slot})`)
      } catch (err) {
        // A superseded spawn releases its claim like any other launch
        // failure; the exit settler tolerates the missing claim.
        // Neither release may replace the failure below: child reporting
        // is suppressed, so a throw here would erase the checkout cause
        // the diagnostic attributes.
        try {
          releaseOwnedClaim('review-new-prs', target, claimId)
        } catch (releaseError) {
          console.error(`[behaviors] review-new-prs claim release failed for ${pr.repo}#${pr.number}:`, releaseError)
        }
        try {
          releasePrOperationOwned(bundle.operationId)
        } catch (releaseError) {
          console.error(`[behaviors] review-new-prs operation release failed for ${pr.repo}#${pr.number}:`, releaseError)
        }
        // A checkout failure leaves no worker behind its launch intent: the
        // claim above is released and the ledger records the preflight end.
        // One attributed Error and a next-tick retry on timeout; other
        // failures keep their backoff. Cancellation records nothing.
        if (!checkoutReady) {
          let retry: BehaviorFailureState | null = null
          try {
            try {
              if (behaviorAborted()) return
              if (err instanceof BehaviorLogFeedError) failure ??= err
              else {
                const timeout = isTimeoutCause(behaviorErrorMessage(err))
                recordBehaviorFailure('review-new-prs', 'operation', err, checkTarget,
                  { actingAccount: bundle.actor, ...(timeout ? { noBackoff: true } : {}) })
                retry = getBehaviorFailureState('review-new-prs', checkTarget)
              }
            } finally {
              if (!behaviorAborted()) captureBehaviorOutcome({ nativeId: claimId, state: 'failed', activity: 'settled',
                stateSource: 'native', outcome: 'preflight_failed', head: bundle.expectedHead,
                completedAt: new Date().toISOString() })
            }
          } finally {
            if (!(err instanceof BehaviorLogFeedError) && !isAbortError(err)) {
              const context = diagnosticIdentity(err)
              diagnosticFailure(processFailureEvidence(err)?.operation ?? 'application.behaviors', err,
                { ...context, ...context?.progress, timeoutMs: 30_000, retry })
            }
          }
          return
        }
        if (behaviorAborted()) return
        if (!(err instanceof BehaviorLogFeedError)) console.error(`[behaviors] review-new-prs step failed for ${pr.repo}#${pr.number} (${slot}):`, err)
        if (err instanceof BehaviorLogFeedError) failure ??= err
        else recordBehaviorFailure('review-new-prs', 'operation', err, checkTarget, { actingAccount: bundle.actor })
      }
    })))
    if (failure) throw failure
  } catch (err) {
    if (!behaviorAborted() && !(err instanceof BehaviorLogFeedError) && !staleDatastoreFailure(err)) console.error('[behaviors] tick failed:', err)
    throw err
  } finally {
    await retainPrSweepProgress('review-new-prs', progress, attemptedClaims, lifecycleSignal)
  }
}

// ── approve-prs implementation ──────────────────────────────────────────
//
// For each open PR by the configured user, re-evaluate either an addressed
// change request left by the configured review agent or a clean PR that
// explicitly requests that identity's initial approval.
// A dismissed review can re-arm inspection on a changed head when a completed
// change request by that reviewer supplies the prior independent review.
//
// Follow-ups dedupe by request timestamp + response count. A clean initial
// review becomes eligible on the next scheduler scan and dedupes by head SHA.

interface ChangesAddressedResult {
  hasChangeRequest: boolean
  reviewerLatestState: string | null
  latestRequestAt: string | null
  headSha: string
  commitsAfterRequest: number
  authorInlineRepliesAfterRequest: number
  authorPrCommentsAfterRequest: number
  resolvedRequestThreads: number
  responseCount: number
}

interface ReviewActivityResult {
  state: string
  draft: boolean
  headSha: string
  reviewContext: string | null
  reviewerRequested: boolean
  activeChangeRequestAuthors: string[]
  unresolvedConversationCount: number
  unresolvedLiveConversationCount: number
  unresolvedConversationAuthors: string[]
  unresolvedLiveConversationAuthors: string[]
  reviewerLatestState: string | null
  reviewerLatestCommit: string | null
  reviewerReviewsSince: number
  // The ids of those reviews, once github-interface reports them; null from
  // an older github-interface, when only the count is known.
  reviewerReviewIdsSince: number[] | null
  // The same reviews with the state and head each was submitted on, so a
  // replay can tell a published review on the current head from a
  // dismissed one or a sibling panel member's claimed receipt.
  reviewerReviewsSinceItems: Array<{ id: number, state: string, commit: string }> | null
  reviewerPendingReviews: number
  latestActivityAt: string | null
  /** When the author last wrote on the pull request; read only when asked for. */
  authorLatestReplyAt: string | null
}

async function checkReviewActivity(
  repo: string,
  number: number,
  reviewer: string,
  since: string,
): Promise<ReviewActivityResult> {
  const [owner, name] = repo.split('/', 2)
  if (!owner || !name) throw new Error(`invalid GitHub repository: ${repo}`)
  const cwd = join(GH_INTERFACE_CWD_ROOT, owner, name)
  await mkdir(cwd, { recursive: true })
  const { stdout } = await runFile(
    GH_INTERFACE,
    [
      '--review-activity-since',
      `#${number}`,
      '--username',
      reviewer,
      '--since',
      since,
      '--token-user',
      reviewer,
    ],
    { cwd, timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, signal: behaviorSignal() },
  )
  return parseReviewActivityResult(
    objectValue(
      parseJson(stdout, 'github-interface --review-activity-since'),
      'github-interface --review-activity-since',
    ),
    repo,
    number,
    reviewer,
  )
}

function parseReviewActivityResult(
  data: Record<string, unknown>,
  repo: string,
  number: number,
  reviewer: string,
): ReviewActivityResult {
  const unresolvedConversationCount = safeInteger(
    data.unresolved_conversation_count,
    'review-activity-since unresolved_conversation_count',
  )
  const unresolvedLiveConversationCount = safeInteger(
    data.unresolved_live_conversation_count,
    'review-activity-since unresolved_live_conversation_count',
  )
  if (data.action !== 'review_activity_since'
    || data.repository !== repo
    || data.pull_number !== number
    || String(data.username || '').toLowerCase() !== reviewer.toLowerCase()
    || typeof data.state !== 'string'
    || typeof data.draft !== 'boolean'
    || typeof data.reviewer_requested !== 'boolean'
    || !Array.isArray(data.active_change_request_authors)
    || data.active_change_request_authors.some((value) => typeof value !== 'string')
    || !Array.isArray(data.unresolved_conversation_authors)
    || data.unresolved_conversation_authors.some((value) => typeof value !== 'string')
    || !Array.isArray(data.unresolved_live_conversation_authors)
    || data.unresolved_live_conversation_authors.some(
      (value) => typeof value !== 'string',
    )) {
    throw new Error('github-interface --review-activity-since returned malformed state')
  }
  const headSha = String(data.head_sha || '').toLowerCase()
  if (!SHA_PATTERN.test(headSha)) {
    throw new Error('github-interface --review-activity-since returned invalid head SHA')
  }
  const latestActivityAt = data.latest_activity_at === null
    ? null
    : String(data.latest_activity_at || '')
  if (latestActivityAt !== null && !Number.isFinite(Date.parse(latestActivityAt))) {
    throw new Error('github-interface --review-activity-since returned invalid activity timestamp')
  }
  const authorLatestReplyAt = data.author_latest_reply_at == null ? null : String(data.author_latest_reply_at)
  if (authorLatestReplyAt !== null && !Number.isFinite(Date.parse(authorLatestReplyAt))) {
    throw new Error('github-interface --review-activity-since returned invalid author reply timestamp')
  }
  const reviewerLatestState = data.reviewer_latest_state === null
    ? null
    : String(data.reviewer_latest_state || '')
  if (reviewerLatestState !== null
    && !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(reviewerLatestState)) {
    throw new Error('github-interface --review-activity-since returned invalid latest review state')
  }
  const reviewerLatestCommit = data.reviewer_latest_commit === null
    ? null
    : String(data.reviewer_latest_commit || '').toLowerCase()
  if (reviewerLatestCommit !== null && !SHA_PATTERN.test(reviewerLatestCommit)) {
    throw new Error('github-interface --review-activity-since returned invalid latest review head')
  }
  const reviewerReviewsSince = safeInteger(
    data.reviewer_reviews_since,
    'review-activity-since reviewer_reviews_since',
  )
  const reviewerPendingReviews = safeInteger(
    data.reviewer_pending_reviews,
    'review-activity-since reviewer_pending_reviews',
  )
  let reviewerReviewIdsSince: number[] | null = null
  let reviewerReviewsSinceItems: ReviewActivityResult['reviewerReviewsSinceItems'] = null
  if (Array.isArray(data.reviewer_reviews_since_items)) {
    reviewerReviewsSinceItems = data.reviewer_reviews_since_items.map((item: any) => {
      if (!item || typeof item !== 'object' || !Number.isSafeInteger(item.id) || Number(item.id) <= 0) {
        throw new Error('github-interface --review-activity-since returned an invalid review id')
      }
      if (typeof item.state !== 'string'
        || !['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].includes(item.state)) {
        throw new Error('github-interface --review-activity-since returned an invalid review state')
      }
      if (typeof item.commit !== 'string' || !SHA_PATTERN.test(item.commit.toLowerCase())) {
        throw new Error('github-interface --review-activity-since returned an invalid review head')
      }
      return { id: Number(item.id), state: String(item.state), commit: String(item.commit).toLowerCase() }
    })
    reviewerReviewIdsSince = reviewerReviewsSinceItems.map((item) => item.id)
    if (reviewerReviewIdsSince.length !== reviewerReviewsSince) {
      throw new Error('github-interface --review-activity-since review ids do not match their count')
    }
  }
  return {
    state: data.state,
    draft: data.draft,
    headSha: headSha.toLowerCase(),
    reviewContext: typeof data.review_context === 'string' && /^[0-9a-f]{64}$/.test(data.review_context) ? data.review_context : null,
    reviewerRequested: data.reviewer_requested,
    activeChangeRequestAuthors: data.active_change_request_authors.map(String),
    unresolvedConversationCount,
    unresolvedLiveConversationCount,
    unresolvedConversationAuthors: data.unresolved_conversation_authors.map(String),
    unresolvedLiveConversationAuthors: data.unresolved_live_conversation_authors.map(String),
    reviewerLatestState,
    reviewerLatestCommit,
    reviewerReviewsSince,
    reviewerReviewIdsSince,
    reviewerReviewsSinceItems,
    reviewerPendingReviews,
    latestActivityAt,
    authorLatestReplyAt,
  }
}

function packetBlockKey(behavior: string, repo: string, number: number): string {
  return `packet_block:${behavior}:${repo}#${number}`
}

async function packetBlocked(
  behavior: ActiveClaim['behavior'], repo: string, number: number, reviewer: string, head?: string, reportFailure = true,
): Promise<boolean> {
  const key = packetBlockKey(behavior, repo, number)
  const blockedHead = getMeta(key)
  if (!blockedHead) return false
  const current = head ?? await currentHeadSha(repo, number, reviewer, reportFailure)
  if (current === blockedHead) return true
  // A changed head is new input. The old launch remains in the audit trail;
  // initial-review recovery still verifies its exact no-action provenance.
  setMeta(key, '')
  return false
}

// Held like the bounded failures: a run the user stopped from Swarm must not
// be relaunched on the same head by the next tick; a new head or a replay is
// a fresh decision.
function boundedReviewFailure(call: LogEntry): boolean {
  return call.error_code === 'review_continuation_held' || call.review_policy === REVIEW_POLICY
    && (['model_output_limit', 'review_budget_exhausted', 'review_recovery_failed', 'review_contract_violation', 'review_provider_blocked', 'stopped'].includes(call.error_code || '')
      || /^\w+ behavior must produce exactly one atomic /.test(call.error || ''))
}

// A budget-exhausted run that proved it posted nothing can retry on this head:
// Caller verifies against live GitHub before failing this way, and says so
// when it cannot. It retries on backoff until two matching automatic timeouts. An
// uncertain submission or deterministic input exhaustion holds immediately.
function budgetExhaustedProvenNoAction(call: LogEntry): boolean {
  return call.review_policy === REVIEW_POLICY
    && call.error_code === 'review_budget_exhausted'
    && !isDeterministicReviewExhaustion(call)
    && postedNothing(call)
    && call.review_comments == null
    && !/could not prove a safe recovery/.test(call.error || '')
}

// Caller receipts survive released slot/context claims and provider recovery.
// Count actual, unambiguous automatic calls, never trips or repeated reads.
const heldReviewProbeFailures = new Map<string, string>()

function isHeldReviewBudget(call: LogEntry): boolean {
  return call.error_code === 'review_continuation_held' && (call.error.startsWith('cumulative review time allowance exhausted')
    || call.error.startsWith('cumulative review execution attempts exhausted')
    || call.error === 'cumulative retained review storage allowance exhausted')
}

async function heldReviewInput(call: LogEntry, repo: string, number: number, actor: string, source: string, head: string,
  revision: string): Promise<'changed' | 'unchanged' | 'pending' | 'unavailable'> {
  const link = call.artifact?.review_resume as Record<string, unknown> | undefined
  if (typeof link?.root_call !== 'string' || typeof link.basis !== 'string' || typeof link.slot !== 'string'
    || !Number.isSafeInteger(link.generation) || !call.model || call.behavior !== 'pr_review' && call.behavior !== 'pr_approve') return 'unavailable'
  try {
    const result = requestHeldReviewInput({ root: link.root_call, generation: Number(link.generation), basis: link.basis,
      last_call: call.id, actor, behavior: call.behavior, repository: repo, number: String(number), head, model: call.model,
      slot: link.slot, source }, { priority: call.behavior === 'pr_review' ? getSetting('review-new-prs') : 'p2',
      note: noteArgs(call.behavior === 'pr_review' ? 'review-new-prs' : 'approve-prs')[1] ?? '', scope: '',
      cap: getReviewCap() ?? DEFAULT_PR_REVIEW_CAP,
      round: Math.min(countReviewRounds(repo, number, call.behavior === 'pr_review' ? head : undefined) + 1,
        getReviewCap() ?? DEFAULT_PR_REVIEW_CAP) }, () => { checkSlotRetryPending = true; onCheckSlotReleased() }, revision)
    if (result.status === 'pending') return 'pending'
    if (result.status === 'error') throw result.error
    heldReviewProbeFailures.delete(call.id)
    return result.proof.changed ? 'changed' : 'unchanged'
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (heldReviewProbeFailures.get(call.id) !== message) {
      if (heldReviewProbeFailures.size >= 256) heldReviewProbeFailures.delete(heldReviewProbeFailures.keys().next().value!)
      heldReviewProbeFailures.set(call.id, message)
      diagnosticFailure('caller.review-input-probe', error, { callId: call.id }, { level: 'warning' })
    }
    return 'unavailable'
  }
}

function prReviewRetryState(
  snapshot: AgentLogSnapshot, behavior: 'review-new-prs' | 'approve-prs', repo: string, number: number,
  head: string, actor: string, model: string, target: string,
) {
  const calls = snapshot.entries.filter((call) => call.repo === repo && String(call.pr_id) === String(number)
    && call.behavior === upstreamBehavior(behavior) && call.source === `poise:${behavior}`
    && call.expected_head === head && call.actor?.toLowerCase() === actor.toLowerCase()
    && !!call.correlation_id && Number.isFinite(Date.parse(agentCallStartedAt(call)))
    && FAILED_AGENT_STATUSES.has(call.status.toLowerCase()) && unambiguousAgentCall(snapshot, call))
  const timeouts = calls.filter((call) => call.model === model && budgetExhaustedProvenNoAction(call)
    && (reviewerTripKind(call) === 'budget' || isFileGroupBudgetExhaustion(call) || isLocalInspectionBudgetExhaustion(call))
    && (call.action === null && call.outcome === null || call.action === 'not_started' && call.outcome === 'preflight_failed'))
  const stopped = timeouts.length >= 2 || retainedFailedLaunchesForPr(behavior, repo, number).some((claim) =>
    claim.launchError === REVIEW_BUDGET_STOPPED && claim.launchExpectedHead === head
    && (timeouts.some((call) => call.id === claim.launchCallId && call.correlation_id === claim.launchCorrelationId)
      || !snapshot.entries.some((call) => call.id === claim.launchCallId)))
  const operatorRetryKey = calls.map((call) => {
    const key = `${META_PREFIX}operator_retry:${call.id}`
    const raw = parseJsonMeta(key)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const retry = raw as Record<string, unknown>
    // Approval targets encode the author response and review context after
    // `@`, so a same-head reply after the grant derives a new target. Match
    // the stable `repo#number` base there; review slots keep exact targets.
    const targetMatches = behavior === 'approve-prs'
      && typeof retry.target === 'string'
      ? retry.target.split('@')[0] === target.split('@')[0]
      : retry.target === target
    return targetMatches && retry.expectedHead === head && retry.correlationId === call.correlation_id
      && typeof retry.at === 'string' && Number.isFinite(Date.parse(retry.at)) ? key : null
  }).find((key) => key !== null) ?? null
  return { stopped, operatorRetryKey, timeouts, calls }
}

async function reportRetainedReviewTimeouts(behavior: 'review-new-prs' | 'approve-prs', snapshot: AgentLogSnapshot): Promise<void> {
  // Most workspaces opt out. Do not add target reads to their legacy ticks.
  const repositories = repairReportRepositories(db).split(',').map(value => value.trim().toLowerCase())
  for (const claim of failedBehaviorLaunches(behavior)) {
    if (!repositories.includes(claim.launchRepo.toLowerCase()) || claim.launchError !== REVIEW_BUDGET_STOPPED) continue
    const { launchRepo: repo, launchPr: number, launchExpectedHead: head, launchActor: actor, target } = claim
    const matching = (history: AgentLogSnapshot) => {
      const current = getFailedBehaviorLaunch(behavior, target)
      if (!current || !isDeepStrictEqual(current, claim) || current.launchQuarantine
        || claim.launchBehavior !== upstreamBehavior(behavior) || claim.launchSource !== `poise:${behavior}`
        || behavior === 'review-new-prs' && target !== reviewSlotTarget(`${repo}#${number}`, reviewSlotOfTarget(target))
        || !SHA_PATTERN.test(head) || !Number.isFinite(Date.parse(claim.launchRequestedAt))
        || hasActiveAgentLaunchForPr(repo, number) || replayReservationActive(repo, number, claim.launchBehavior)
        || behaviorChainForPull(repo, number)?.invocations.some(invocation => invocation.state !== 'settled')
        || history.quarantined.some(row => quarantinedLogMayMatch(row, { repo, prId: String(number) }))) return null
      const original = history.entries.find(call => call.id === claim.launchCallId
        && call.correlation_id === claim.launchCorrelationId)
      if (!original || Date.parse(agentCallStartedAt(original)) < Date.parse(claim.launchRequestedAt)) return null
      const retry = prReviewRetryState(history, behavior, repo, number, head, actor, original.model, target)
      if (!retry.stopped || retry.operatorRetryKey || retry.timeouts.length < 2 || !retry.timeouts.includes(original)) return null
      // Keep other verified timeout attempts in the report without counting
      // another model or an inspection timeout toward the legacy retry stop.
      const attempts = retry.calls.filter(call => budgetExhaustedProvenNoAction(call)
        || call.error_code === 'review_inspection_timeout' && postedNothing(call) && call.review_comments == null)
        .sort((a, b) => Date.parse(agentCallStartedAt(a)) - Date.parse(agentCallStartedAt(b)))
      if (attempts.at(-1) !== original || attempts.some(call => {
        const completed = Date.parse(call.completed_at ?? '')
        return !Number.isFinite(completed) || completed < Date.parse(agentCallStartedAt(call)) || completed > Date.now()
          || call.action !== 'not_started' || call.outcome !== 'preflight_failed'
          || call.artifact?.phase !== 'reviewing'
          || call.resource_ownership != null && !resourceReleaseProven({ ...call }, true)
      }) || history.entries.some(call => call.repo === repo && String(call.pr_id) === String(number)
        && (!terminalAgentStatus(call.status) || !attempts.includes(call)
          && Date.parse(agentCallStartedAt(call)) >= Date.parse(agentCallStartedAt(original))))) return null
      return attempts
    }
    const attempts = matching(snapshot)
    if (!attempts) continue
    const accounts = getSettings()
    const verify = async () => {
      await requireFreshDatastore()
      const pr = await readPullRequest(repo, number)
      if (!pr || pr.status !== 'open' || pr.draft || configuredReviewer(pr.author).toLowerCase() !== actor.toLowerCase()) return false
      const activity = await checkReviewActivity(repo, number, actor, agentCallStartedAt(attempts[0]))
      if (activity.state !== 'OPEN' || activity.draft || activity.headSha !== head || !activity.reviewContext
        || activity.reviewerPendingReviews !== 0 || activity.reviewerReviewsSince !== 0
        || activity.reviewerReviewIdsSince === null || attempts.some(call => {
          const context = call.artifact?.review_context as Record<string, unknown> | undefined
          return !context || context.repository !== repo || context.pull_number !== number || context.head_sha !== head
            || context.context_sha !== activity.reviewContext || context.model !== call.model
        })) return false
      if (behavior === 'approve-prs' && target.includes('@req=')) {
        const check = await checkChangesAddressed(repo, number, actor)
        if (!check.hasChangeRequest || check.headSha !== head
          || target !== `${repo}#${number}@req=${check.latestRequestAt}/r=${check.responseCount}/head=${head}`) return false
      } else if (behavior === 'approve-prs' && target !== `${repo}#${number}@head=${head}`
        && target !== `${repo}#${number}@head=${head}/context=${activity.reviewContext}`) {
        return false
      }
      const fresh = matching(await readBehaviorLogSnapshot(true))
      return !!fresh && isDeepStrictEqual(fresh, attempts)
    }
    const status = await reportLegacyReviewTimeout(db, behaviorChainJournal(), {
      repository: repo, pull: number, author: accounts.me, reviewer: accounts.agentAccount, behavior, target, head,
      slot: behavior === 'review-new-prs' ? reviewSlotOfTarget(target) : target,
      heldAt: Date.parse(claim.seenAt), attempts,
    }, verify, () => tickerStarted && !behaviorAborted() && isRunnable(behavior) && !releaseBackgroundPaused())
    if (status) console.log(`[behaviors] ${status}`)
  }
}

// An upgrade from a runtime that released its claims leaves only Caller
// receipts: two matching automatic timeouts with no retained launch would
// otherwise skip silently with no visible hold and no retryable claim.
// Materialize the stopped hold from the latest receipt so the stop stays
// visible and the verified explicit retry has a claim to release.
function ensureBudgetStopHold(
  behavior: 'review-new-prs' | 'approve-prs',
  repo: string,
  number: number,
  head: string,
  actor: string,
  model: string,
  target: string,
  snapshot: AgentLogSnapshot,
  activeClaimId?: string,
): void {
  const retainedStops = retainedFailedLaunchesForPr(behavior, repo, number).filter((claim) =>
    claim.launchError === REVIEW_BUDGET_STOPPED && claim.launchExpectedHead === head)
  if (retainedStops.length > 0) {
    for (const retained of retainedStops) {
      if (!listBehaviorDeadLetters(500).some((row) => row.behavior === behavior
        && row.target === retained.target && row.correlationId === retained.launchCorrelationId && row.callId === retained.launchCallId)) {
        databaseRecordBehaviorDeadLetter(retained, REVIEW_BUDGET_STOPPED, retained.launchCallId)
      }
    }
    return
  }
  const timeouts = snapshot.entries.filter((call) => call.repo === repo && String(call.pr_id) === String(number)
    && call.behavior === upstreamBehavior(behavior) && call.source === `poise:${behavior}`
    && call.expected_head === head && call.actor?.toLowerCase() === actor.toLowerCase()
    && !!call.correlation_id && Number.isFinite(Date.parse(agentCallStartedAt(call)))
    && FAILED_AGENT_STATUSES.has(call.status.toLowerCase()) && unambiguousAgentCall(snapshot, call)
    && call.model === model && budgetExhaustedProvenNoAction(call)
    && (reviewerTripKind(call) === 'budget' || isFileGroupBudgetExhaustion(call) || isLocalInspectionBudgetExhaustion(call))
    && (call.action === null && call.outcome === null || call.action === 'not_started' && call.outcome === 'preflight_failed'))
    .sort((a, b) => Date.parse(agentCallStartedAt(b)) - Date.parse(agentCallStartedAt(a)))
  if (timeouts[0]) retainFailedReview(behavior, repo, number, head, actor, target, timeouts[0], REVIEW_BUDGET_STOPPED, activeClaimId)
}

// Holds a target on a review that ended earlier, as when its launch failed.
function retainFailedReview(
  behavior: 'review-new-prs' | 'approve-prs',
  repo: string,
  number: number,
  head: string,
  actor: string,
  target: string,
  call: LogEntry,
  error: string,
  activeClaimId?: string,
): void {
  if (!call.correlation_id || !call.id) return
  const requestedAt = agentCallStartedAt(call)
  if (!Number.isFinite(Date.parse(requestedAt))) return
  const launchBehavior = upstreamBehavior(behavior)
  const source = `poise:${behavior}` as const
  if (activeClaimId) {
    const converted = cachedStatement(db, `
      UPDATE behavior_seen SET claim_id = '', lease_until = NULL, seen_at = ?,
        launch_behavior = ?, launch_repo = ?, launch_pr = ?,
        launch_requested_at = ?, launch_call_id = ?, launch_error = ?,
        launch_outcome = NULL, launch_completed_at = NULL, launch_head_sha = NULL,
        launch_expected_head = ?, launch_actor = ?, launch_source = ?,
        launch_correlation_id = ?, launch_action = NULL, launch_covers = NULL,
        launch_quarantine = NULL, launch_quarantine_may_run = 1
      WHERE key = ? AND target = ? AND claim_id = ? AND launch_requested_at IS NULL
    `).run(new Date().toISOString(), launchBehavior, repo, number, requestedAt,
      call.id, error, head, actor, source, call.correlation_id,
      behavior, target, activeClaimId)
    if (converted.changes === 1) {
      const claim = getFailedBehaviorLaunch(behavior, target)
      if (claim && !listBehaviorDeadLetters(500).some((row) => row.behavior === behavior
        && row.target === target && row.correlationId === claim.launchCorrelationId && row.callId === claim.launchCallId)) {
        databaseRecordBehaviorDeadLetter(claim, error, claim.launchCallId)
      }
      return
    }
    if (listBehaviorLaunchClaims(behavior).some((claim) => claim.target === target)) return
    if (getFailedBehaviorLaunch(behavior, target)) return
  } else {
    if (listBehaviorLaunchClaims(behavior).some((claim) => claim.target === target)) return
    if (getFailedBehaviorLaunch(behavior, target)) return
  }
  cachedStatement(db, `
    INSERT INTO behavior_seen(key, target, seen_at, claim_id, launch_behavior, launch_repo, launch_pr,
      launch_requested_at, launch_call_id, launch_error, launch_expected_head, launch_actor, launch_source, launch_correlation_id)
    VALUES(?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key, target) DO UPDATE SET
      seen_at = excluded.seen_at,
      lease_until = NULL,
      launch_behavior = excluded.launch_behavior,
      launch_repo = excluded.launch_repo,
      launch_pr = excluded.launch_pr,
      launch_requested_at = excluded.launch_requested_at,
      launch_call_id = excluded.launch_call_id,
      launch_error = excluded.launch_error,
      launch_outcome = NULL,
      launch_completed_at = NULL,
      launch_head_sha = NULL,
      launch_expected_head = excluded.launch_expected_head,
      launch_actor = excluded.launch_actor,
      launch_source = excluded.launch_source,
      launch_correlation_id = excluded.launch_correlation_id,
      launch_action = NULL,
      launch_covers = NULL,
      launch_quarantine = NULL,
      launch_quarantine_may_run = 1
    WHERE behavior_seen.claim_id = '' AND behavior_seen.launch_error IS NULL
  `).run(behavior, target, new Date().toISOString(), launchBehavior, repo, number, requestedAt,
    call.id, error, head, actor, source, call.correlation_id)
  const claim = getFailedBehaviorLaunch(behavior, target)
  if (claim && !listBehaviorDeadLetters(500).some((row) => row.behavior === behavior
    && row.target === target && row.correlationId === claim.launchCorrelationId && row.callId === claim.launchCallId)) {
    databaseRecordBehaviorDeadLetter(claim, error, claim.launchCallId)
  }
}

// An explicit operator retry releases only failed slots whose live GitHub
// inventory proves no unclaimed or pending publication. The scheduler owns
// the next launch; this API neither submits reviews nor rewrites Caller logs.
export async function retryFailedPrReviews(callIds: unknown): Promise<{ ok: true, targets: string[] }> {
  if (!Array.isArray(callIds) || callIds.length < 1 || callIds.length > 3
    || callIds.some((id) => typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id))
    || new Set(callIds).size !== callIds.length) throw new HttpError(400, 'callIds must contain 1-3 distinct failed review call IDs')
  const snapshot = await readBehaviorLogSnapshot()
  const calls = callIds.map((id) => snapshot.entries.find((row) => row.id === id))
  if (calls.some((call) => !call || !unambiguousAgentCall(snapshot, call)
    || !FAILED_AGENT_STATUSES.has(call.status.toLowerCase()) || call.head_sha || call.review_id
    || !call.repo || !call.pr_id || !call.expected_head || !SHA_PATTERN.test(call.expected_head)
    || !Number.isFinite(Date.parse(agentCallStartedAt(call)))
    || !(call.action === null && call.outcome === null
      || call.action === 'not_started' && call.outcome === 'preflight_failed'))) {
    throw new HttpError(409, 'Retry requires unambiguous failed calls without a recorded review action')
  }
  const first = calls[0]!
  const behavior = first.behavior === 'pr_review' ? 'review-new-prs' : first.behavior === 'pr_approve' ? 'approve-prs' : null
  if (!behavior || calls.some((call) => call!.repo !== first.repo || call!.pr_id !== first.pr_id
    || call!.expected_head !== first.expected_head || call!.actor !== first.actor
    || call!.behavior !== first.behavior || call!.source !== `poise:${behavior}`)) {
    throw new HttpError(409, 'Retry calls must belong to one automated PR review on one head')
  }
  return withBehaviorOrganization(first.repo!.split('/')[0], async () => {
    const pr = await readPullRequest(first.repo!, Number(first.pr_id))
    if (!pr || !isEnabled(behavior) || first.actor?.toLowerCase() !== configuredReviewer(pr.author).toLowerCase()) {
      throw new HttpError(409, 'Retry does not match the enabled reviewer')
    }
    const failed = failedBehaviorLaunches(behavior).filter((claim) => callIds.includes(claim.launchCallId))
    if (failed.length !== calls.length || failed.some((claim) => claim.launchQuarantine
      || claim.launchRepo !== first.repo || String(claim.launchPr) !== first.pr_id
      || claim.launchBehavior !== first.behavior || claim.launchSource !== first.source
      || claim.launchExpectedHead !== first.expected_head
      || claim.launchActor.toLowerCase() !== String(first.actor || '').toLowerCase()
      || !calls.some((call) => call!.id === claim.launchCallId && call!.correlation_id === claim.launchCorrelationId))) {
      throw new HttpError(409, 'Failed launch ownership changed or remains quarantined')
    }
    if (snapshot.quarantined.some((row) => quarantinedLogMayMatch(row, { repo: first.repo!, prId: first.pr_id! }))
      || hasActiveAgentLaunchForPr(first.repo!, Number(first.pr_id)) || snapshot.entries.some((row) =>
      row.repo === first.repo && row.pr_id === first.pr_id && RUNNING_AGENT_STATUSES.has(row.status.toLowerCase()))) {
      throw new HttpError(409, 'Another PR worker is still active')
    }
    const operation = claimPrOperationOwned(failed[0].target, PR_OPERATION_EVALUATION_LEASE_MS)
    if (!operation) throw new HttpError(409, 'PR operation is busy')
    try {
      const since = calls.map((call) => agentCallStartedAt(call!)).sort((a, b) => Date.parse(a) - Date.parse(b))[0]
      const activity = await checkReviewActivity(first.repo!, Number(first.pr_id), first.actor!, since)
      const claimed = new Set(snapshot.entries.filter((row) => row.repo === first.repo && row.pr_id === first.pr_id
        && typeof row.review_id === 'number').map((row) => row.review_id))
      if (activity.state !== 'OPEN' || activity.draft || activity.headSha !== first.expected_head
        || activity.reviewerPendingReviews !== 0 || activity.reviewerReviewIdsSince === null
        || activity.reviewerReviewIdsSince.some((id) => !claimed.has(id))) {
        throw new HttpError(409, 'Live GitHub evidence cannot prove a safe retry')
      }
      db.transaction(() => {
        for (const claim of failed) {
          const current = getFailedBehaviorLaunch(behavior, claim.target)
          if (!current || current.launchQuarantine || current.launchCorrelationId !== claim.launchCorrelationId
            || !releaseFailedBehaviorLaunch(behavior, claim.target, claim.launchCallId!, first.expected_head!)) {
            throw new HttpError(409, 'Failed launch changed during retry')
          }
          setMeta(`${META_PREFIX}operator_retry:${claim.launchCallId}`, JSON.stringify({ at: new Date().toISOString(),
            target: claim.target, expectedHead: first.expected_head, correlationId: claim.launchCorrelationId }))
          retireBehaviorDeadLettersForTarget(behavior, claim.target)
          clearBehaviorFailure(behavior, claim.target, claim.launchActor)
          clearBehaviorFailure(behavior, `${claim.target}:check`, claim.launchActor)
        }
        setMeta(packetBlockKey(behavior, first.repo!, Number(first.pr_id)), '')
      })()
      return { ok: true as const, targets: failed.map((claim) => claim.target) }
    } finally {
      releasePrOperationOwned(operation)
    }
  })
}

function settledOriginalReview(claim: BehaviorLaunchClaim, call: LogEntry, snapshot: AgentLogSnapshot): boolean {
  return unambiguousAgentCall(snapshot, call) && call.id === claim.launchCallId
    && call.correlation_id === claim.launchCorrelationId && call.source === claim.launchSource
    && call.repo === claim.launchRepo && Number(call.pr_id) === claim.launchPr && call.behavior === claim.launchBehavior
    && call.expected_head === claim.launchExpectedHead && call.actor?.toLowerCase() === claim.launchActor.toLowerCase()
    && Date.parse(agentCallStartedAt(call)) >= Date.parse(claim.launchRequestedAt)
    && resourceReleaseProven({ ...call, completedAt: Date.parse(call.completed_at ?? '') }, true)
}

async function recoverChangedQuotaHold(behavior: 'review-new-prs' | 'approve-prs', claim: BehaviorLaunchClaim,
  call: LogEntry, snapshot: AgentLogSnapshot): Promise<boolean> {
  const checkTarget = `${claim.target}:check`
  if (!legacyQuotaHoldNoWrite(call) || !settledOriginalReview(claim, call, snapshot)
    || !behaviorRetryDue(behavior, checkTarget)) return false
  try {
    const pr = await readPullRequest(claim.launchRepo, claim.launchPr)
    if (!pr || !stillEligible(behavior, pr, claim.launchActor)
      || Date.parse(pr.updated_at) <= Date.parse(agentCallStartedAt(call))) return false
    const activity = await checkReviewActivity(pr.repo, pr.number, claim.launchActor, agentCallStartedAt(call))
    if (activity.state === 'OPEN' && !activity.draft && activity.headSha !== claim.launchExpectedHead
      && activity.reviewerPendingReviews === 0 && activity.reviewerReviewsSince === 0) return true
    recordBehaviorFailure(behavior, 'operation', 'Quota-held review is awaiting a changed head with no pending review',
      checkTarget, { actingAccount: claim.launchActor })
  } catch (error) {
    if (!behaviorAborted()) recordBehaviorFailure(behavior, 'operation', error, checkTarget, { actingAccount: claim.launchActor })
  }
  return false
}

function settleRecoveredReview(behavior: 'review-new-prs' | 'approve-prs', claim: BehaviorLaunchClaim,
  call: LogEntry, changedHead: boolean): boolean {
  const released = db.transaction(() => {
    const changed = claim.claimId ? releaseSeenOwned(behavior, claim.target, claim.claimId)
      : releaseFailedBehaviorLaunch(behavior, claim.target, call.id, claim.launchExpectedHead)
    if (!changed) return false
    retireQuarantineIncident(claim)
    clearBehaviorFailure(behavior, claim.target, claim.launchActor)
    clearBehaviorFailure(behavior, `${claim.target}:check`, claim.launchActor)
    return true
  })()
  if (!released) return false
  if (claim.claimId) dropActiveClaim(claim.claimId)
  captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id, activity: 'settled', stateSource: 'native',
    state: changedHead ? 'superseded' : 'pending', outcome: changedHead ? 'superseded' : 'waiting', completedAt: call.completed_at })
  return true
}

async function recoverLegacyApprovalCheckpoint(claim: BehaviorLaunchClaim, call: LogEntry, snapshot: AgentLogSnapshot): Promise<boolean> {
  if (claim.key !== 'approve-prs' || call.error_code !== 'review_continuation_held' || !reviewContinuationNoWrite(call)
    || !settledOriginalReview(claim, call, snapshot)) return false
  const refused = SAVED_REVIEW_REFUSAL.exec(call.error)
  if (!refused) return false
  const original = snapshot.entries.find(row => row.id === refused[1])
  if (!original || original.behavior !== call.behavior || original.source !== call.source || original.repo !== call.repo
    || original.pr_id !== call.pr_id || original.actor !== call.actor || original.expected_head !== call.expected_head
    || original.model !== call.model || !unambiguousAgentCall(snapshot, original)
    || !resourceReleaseProven({ ...original, completedAt: Date.parse(original.completed_at ?? '') }, true)) return false
  const checkpoint = legacyPacketFinalization(original)
  const link = original.artifact?.review_resume as { slot?: unknown } | undefined
  const slot = await approvalSlot()
  if (!checkpoint || String(checkpoint.generation) !== refused[2] || slot?.model !== original.model
    || link?.slot !== legacyReviewSlotId(slot.slot, claim.target)) return false
  const activity = await checkReviewActivity(claim.launchRepo, claim.launchPr, claim.launchActor, agentCallStartedAt(original))
  return activity.state === 'OPEN' && !activity.draft && activity.headSha === claim.launchExpectedHead
    && activity.reviewerPendingReviews === 0 && activity.reviewerReviewsSince === 0
}

async function releaseFailedBehaviorIfNoAction(
  behavior: 'review-new-prs' | 'approve-prs',
  { repo, number, updated_at: revision }: DatastorePr,
  target: string,
  headProbe?: { slot: ReviewerSlot },
): Promise<boolean> {
  const launchBehavior = upstreamBehavior(behavior)
  const source = `poise:${behavior}`
  const failed = getFailedBehaviorLaunch(behavior, target)
  if (!failed?.launchCallId
    || failed.launchBehavior !== launchBehavior
    || failed.launchRepo !== repo
    || failed.launchPr !== number
    || failed.launchSource !== source) {
    return false
  }
  const currentHead = headProbe
    ? () => withNoticeDiagnosticIdentity({ ...diagnosticIdentity()!, progress: { slot: headProbe.slot, primitive: 'head-sha', expectedHead: failed.launchExpectedHead } },
      () => currentHeadSha(repo, number, failed.launchActor, false))
    : () => currentHeadSha(repo, number, failed.launchActor)
  const snapshot = await readBehaviorLogSnapshot()
  const logs = snapshot.entries
  const call = logs.find((row) => row.id === failed.launchCallId)
  if (call && await recoverChangedQuotaHold(behavior, failed, call, snapshot)) {
    return settleRecoveredReview(behavior, failed, call, true)
  }
  if (failed.launchQuarantine || quarantineFailedLog(snapshot, failed)) return false
  if (call && await recoverLegacyApprovalCheckpoint(failed, call, snapshot)) {
    return settleRecoveredReview(behavior, failed, call, false)
  }
  if (!call
    || !FAILED_AGENT_STATUSES.has(call.status.toLowerCase())
    || call.behavior !== launchBehavior
    || call.repo !== repo
    || String(call.pr_id || '') !== String(number)
    || String(call.actor || '').toLowerCase() !== failed.launchActor.toLowerCase()
    || call.source !== failed.launchSource
    || call.correlation_id !== failed.launchCorrelationId
    || call.expected_head !== failed.launchExpectedHead
    || call.head_sha !== null) {
    return false
  }
  if (call.artifact?.phase === 'submitting_review' || call.artifact?.phase === 'review_submitted') {
    // A quiet or changed GitHub inventory cannot unreserve the original POST.
    return false
  }
  // A bounded attempt already used its recovery. Hold this input across
  // restarts; a different head or an explicit model change can be reconsidered.
  const configuredModel = launchBehavior === 'pr_approve'
    ? (await approvalSlot())?.model
    : (await slotModel(reviewSlotOfTarget(target), panelSeedKey(repo, number, 'pr_review')))?.model
  // An explicit replay is a separate Caller run. Reconcile its verified
  // receipt into the held launch so approval sees the recovered decision.
  // Replay runs the reviewer configured now, and any reviewer's verdict
  // finishes a first review that its own reviewer cannot continue.
  const stoppedFirstReview = behavior === 'review-new-prs' && call.error_code === 'review_continuation_held' && reviewContinuationNoWrite(call)
  if (stoppedFirstReview || boundedReviewFailure(call) && call.model === configuredModel
    && call.action === 'not_started' && call.outcome === 'preflight_failed') {
    const after = Date.parse(call.completed_at || agentCallStartedAt(call))
    const replays = logs.filter((row) => row.status === 'completed'
      && row.behavior === launchBehavior && row.repo === repo && String(row.pr_id) === String(number)
      && row.actor?.toLowerCase() === failed.launchActor.toLowerCase()
      && (stoppedFirstReview || row.model === call.model) && row.source === 'poise:replay'
      && row.expected_head === failed.launchExpectedHead && row.head_sha === failed.launchExpectedHead
      && Number.isFinite(after) && Date.parse(agentCallStartedAt(row)) > after
      && Number.isFinite(Date.parse(row.completed_at || ''))
      && Date.parse(row.completed_at!) >= Date.parse(agentCallStartedAt(row))
      && !!row.correlation_id && unambiguousAgentCall(snapshot, row)
      && Number.isSafeInteger(row.review_id) && (row.review_id || 0) > 0
      && (partialReviewComment(row) || row.action === 'requested_changes' && (row.outcome === 'changes_requested' || partialReviewFindings(row))
        || launchBehavior === 'pr_review' && row.action === 'reviewed_clean' && row.outcome === 'clean'
        || launchBehavior === 'pr_approve' && row.action === 'approved' && row.outcome === 'approved'))
      .sort((a, b) => Date.parse(b.completed_at!) - Date.parse(a.completed_at!))
    for (const replay of replays) {
      const activity = await checkReviewActivity(repo, number, failed.launchActor, agentCallStartedAt(replay))
      if (activity.headSha === failed.launchExpectedHead
        && activity.reviewerReviewIdsSince?.includes(replay.review_id!)
        && activity.reviewerPendingReviews === 0
        && completeFailedBehaviorReplay({ key: behavior, target, failedCallId: call.id,
          headSha: failed.launchExpectedHead, callId: replay.id, correlationId: replay.correlation_id!,
          startedAt: agentCallStartedAt(replay), completedAt: replay.completed_at!,
          action: replay.action as 'reviewed_clean' | 'requested_changes' | 'approved',
          outcome: (partialReviewFindings(replay) ? 'changes_requested' : replay.outcome) as 'clean' | 'changes_requested' | 'approved' | 'incomplete' })) {
        captureBehaviorOutcome({ nativeId: failed.launchCorrelationId, callId: call.id,
          state: 'completed', activity: 'settled', stateSource: 'native', outcome: 'adopted',
          head: replay.head_sha, completedAt: replay.completed_at,
          refs: [{ kind: 'caller', identity: replay.id, availability: 'available' }] })
        retireBehaviorDeadLettersForTarget(behavior, target)
        clearBehaviorFailure(behavior, target, failed.launchActor)
        return false
      }
    }
  }
  const rejectedSlot = call.error === 'material review basis changed; saved analysis and repair verifications are invalid'
    && call.diagnostic?.context.submission === 'none' ? failed.launchReviewSlot : null
  if (call.error_code === 'review_continuation_held'
    && (call.error === CHANGED_BEFORE_SUBMISSION || rejectedSlot || refusedAfterOutage(call, logs))
    && unambiguousAgentCall(snapshot, call)
    && reviewContinuationNoWrite(call)
    && resourceReleaseProven({ ...call, completedAt: Date.parse(call.completed_at ?? '') }, true)) {
    const released = db.transaction(() => {
      if (!releaseFailedBehaviorLaunch(behavior, target, call.id, failed.launchExpectedHead)) return false
      // A refusal during preparation has no review_resume link to supersede the older receipt.
      if (rejectedSlot) setMeta(supersededReviewCheckpointKey(rejectedSlot, call), agentCallStartedAt(call))
      const checkedAt = new Date().toISOString()
      cachedStatement(db, `
        UPDATE behavior_dead_letters SET retired_at = ?, resolution = 'superseded', resolution_evidence = ?, resolved_at = ?
        WHERE behavior = ? AND target = ? AND correlation_id = ? AND (call_id IS NULL OR call_id = ?) AND retired_at IS NULL
      `).run(checkedAt, JSON.stringify({ callId: call.id, reason: call.error, checkedAt }), checkedAt,
        behavior, target, failed.launchCorrelationId, call.id)
      return true
    })()
    if (released) captureBehaviorOutcome({ nativeId: failed.launchCorrelationId, callId: call.id,
      state: 'superseded', activity: 'settled', stateSource: 'native', outcome: 'superseded', completedAt: call.completed_at })
    return released
  }
  if (call.error_code === 'review_continuation_held'
    && call.error.startsWith('review checkpoint validation failed: inspection checkpoint ')
    && reviewContinuationNoWrite(call)
    && resourceReleaseProven({ ...call, completedAt: Date.parse(call.completed_at ?? '') }, true)) {
    // The old checkpoint validator stopped for optional context errors. Its
    // released, unsubmitted Call can be reconsidered under the new review rules.
    return releaseFailedBehaviorLaunch(behavior, target, failed.launchCallId, failed.launchExpectedHead)
  }
  let observedHead: string | null = null
  const retry = prReviewRetryState(snapshot, behavior, repo, number, failed.launchExpectedHead,
    failed.launchActor, configuredModel ?? call.model, target)
  if (retry.stopped && (observedHead = await currentHead()) === failed.launchExpectedHead) return false
  if (boundedReviewFailure(call) && !isHeldReviewBudget(call) && !budgetExhaustedProvenNoAction(call)
    && (configuredModel == null || call.model === configuredModel)
    && (observedHead = await currentHead()) === failed.launchExpectedHead) return false
  // Caller refuses the reviewer that would run now while its own stopped
  // review matches the current inputs, whichever reviewer failed here last.
  // A changed PR row is checked at once; a merge into the base branch or an
  // edited linked issue is noticed on the clock of any hard failure.
  const stopped = headProbe && configuredModel && nativeReviewContinuationSupported() && !isHeldReviewBudget(call)
    ? stoppedReviewCall(retry.calls.filter((row) => row.model === configuredModel), legacyReviewSlotId(headProbe.slot, target)) : null
  if (headProbe && stopped && resourceReleaseProven({ ...stopped, completedAt: Date.parse(stopped.completed_at ?? '') }, true)) {
    const input = await heldReviewInput(stopped, repo, number, failed.launchActor, failed.launchSource, failed.launchExpectedHead, revision)
    if (input === 'unchanged'
      || input !== 'changed' && (observedHead ?? await currentHead()) === failed.launchExpectedHead) return false
  }
  if (call.error_code === 'review_continuation_held' && reviewContinuationNoWrite(call)
    && resourceReleaseProven({ ...call, completedAt: Date.parse(call.completed_at ?? '') }, true)) {
    // A substituted model cannot clear an exhausted initial-review slot.
    // Recheck the retained Call's inputs before admitting another attempt.
    if (isHeldReviewBudget(call) && (behavior === 'review-new-prs' || call.model === configuredModel)) {
      if (await currentHead() !== failed.launchExpectedHead) {
        return releaseFailedBehaviorLaunch(behavior, target, failed.launchCallId, failed.launchExpectedHead)
      }
      if (await heldReviewInput(call, repo, number, failed.launchActor, failed.launchSource, failed.launchExpectedHead, revision) !== 'changed') {
        return false
      }
    }
    return releaseFailedBehaviorLaunch(behavior, target, failed.launchCallId, failed.launchExpectedHead)
  }
  const blockedPacket = call.action === 'not_started'
    && call.outcome === 'preflight_failed'
    && call.error_code === 'review_packet_too_large'
  if (blockedPacket) {
    if (await currentHead() === failed.launchExpectedHead) return false
    return releaseFailedBehaviorLaunch(behavior, target, failed.launchCallId, failed.launchExpectedHead)
  }
  // Older Caller logs were closed before their no-action outcome was typed.
  // Apply the same preflight recovery rule used for active claims above; exact
  // identity, bounded-failure and oversized-packet holds have already passed.
  if (call.action === 'not_started' && call.outcome === 'preflight_failed') {
    return releaseFailedBehaviorLaunch(behavior, target, failed.launchCallId, failed.launchExpectedHead)
  }
  if (call.action !== null || call.outcome !== null) return false
  const startedAt = agentCallStartedAt(call)
  if (!Number.isFinite(Date.parse(startedAt))) return false
  const refusalKey = `${META_PREFIX}review_recovery:${behavior}:${target}:${call.id}:${failed.launchCorrelationId}`
  const retainRefusal = (reason: string, head: string | null) => {
    const current = getFailedBehaviorLaunch(behavior, target)
    if (!current || current.launchQuarantine || current.launchCallId !== call.id
      || current.launchCorrelationId !== failed.launchCorrelationId
      || current.launchRequestedAt !== failed.launchRequestedAt
      || current.launchExpectedHead !== failed.launchExpectedHead) return
    // Diagnostic evidence only: keep the original failure, retry marker and clocks.
    const message = reason ? `Legacy review retry held for Call ${call.id} (correlation ${failed.launchCorrelationId}); original head ${failed.launchExpectedHead}; observed head ${head ?? 'unavailable'}; reviewer ${failed.launchActor}. ${reason}` : ''
    if (getMeta(refusalKey) !== message) setMeta(refusalKey, behaviorErrorMessage(message, 1_600))
  }
  let activity: ReviewActivityResult
  try {
    activity = await checkReviewActivity(repo, number, failed.launchActor, startedAt)
  } catch (error) {
    if (!behaviorAborted()) retainRefusal(`Publication evidence unavailable: ${behaviorErrorMessage(error)}`, observedHead)
    throw error
  }
  // Reviews the other reviewers of this pull request claim as their own
  // (Caller's receipts) are not this run's; only an unclaimed one could be
  // the dead run's own review, posted a moment before it died.
  const claimed = new Set(logs
    .filter((row) => row.id !== call.id && row.repo === repo && String(row.pr_id || '') === String(number) && typeof row.review_id === 'number')
    .map((row) => row.review_id as number))
  const unclaimed = activity.reviewerReviewIdsSince === null
    ? activity.reviewerReviewsSince
    : activity.reviewerReviewIdsSince.filter((id) => !claimed.has(id)).length
  if (unclaimed !== 0 || activity.reviewerPendingReviews !== 0) {
    const reasons: string[] = []
    if (activity.reviewerPendingReviews !== 0) reasons.push(`Pending publication: ${activity.reviewerPendingReviews} pending reviews`)
    if (unclaimed !== 0) reasons.push(activity.reviewerReviewIdsSince === null
      ? `Publication evidence incomplete: ${unclaimed} reviews since Call start, review identities unavailable`
      : `Unclaimed publication: ${unclaimed} reviews not attributed to this Call`)
    const reviews = activity.reviewerReviewsSinceItems?.filter((review) => !claimed.has(review.id))
    if (reviews?.length) reasons.push(`Observed reviews: ${reviews.slice(-3).map((review) => `${review.id} ${review.state} on ${review.commit}`).join(', ')}${reviews.length > 3 ? ` (${reviews.length - 3} more omitted)` : ''}`)
    else if (activity.reviewerReviewsSinceItems === null && activity.reviewerLatestState) {
      reasons.push(`Latest review: ${activity.reviewerLatestState} on ${activity.reviewerLatestCommit ?? 'unavailable head'} (ID unavailable)`)
    }
    retainRefusal(`${reasons.join('. ')}. Observed reviews are not this Call's receipt.`, activity.headSha)
    return false
  }
  retainRefusal('', activity.headSha)
  if (behavior === 'approve-prs' && activity.headSha !== failed.launchExpectedHead) {
    return false
  }
  const released = releaseFailedBehaviorLaunch(
    behavior,
    target,
    failed.launchCallId,
    failed.launchExpectedHead,
  )
  if (released) {
    console.log(`[behaviors] ${behavior} recovered failed no-action launch for ${repo}#${number}`)
  }
  return released
}

async function checkChangesAddressed(repo: string, number: number, reviewer: string, reportFailure = true): Promise<ChangesAddressedResult> {
  const [owner, name] = repo.split('/', 2)
  const cwd = join(GH_INTERFACE_CWD_ROOT, owner, name)
  await mkdir(cwd, { recursive: true })
  const { stdout } = await runFile(
    GH_INTERFACE,
    [
      '--requested-changes-addressed',
      `#${number}`,
      '--username',
      reviewer,
      '--token-user',
      reviewer,
    ],
    { cwd, timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, signal: behaviorSignal(), reportFailure },
  )
  return parseChangesAddressedResult(
    objectValue(
      parseJson(stdout, 'github-interface --requested-changes-addressed'),
      'github-interface --requested-changes-addressed',
    ),
    repo,
    number,
    reviewer,
  )
}

function parseChangesAddressedResult(
  data: Record<string, unknown>,
  repo: string,
  number: number,
  reviewer: string,
): ChangesAddressedResult {
  if (typeof data.pr_author !== 'string' || configuredReviewer(data.pr_author).toLowerCase() !== reviewer.toLowerCase()) {
    throw new Error('Live PR author is missing or differs from the admitted account routing')
  }
  const hasChangeRequest = data.has_change_request
  const status = data.status
  const headSha = String(data.head_sha || '').toLowerCase()
  const commitsAfterRequest = safeInteger(
    data.commits_after_request,
    'requested-changes-addressed commits_after_request',
  )
  const authorInlineRepliesAfterRequest = safeInteger(
    data.author_inline_replies_after_request,
    'requested-changes-addressed author_inline_replies_after_request',
  )
  // Older Caller releases do not report public PR replies yet.
  const authorPrCommentsAfterRequest = data.author_pr_comments_after_request === undefined
    ? 0
    : safeInteger(
      data.author_pr_comments_after_request,
      'requested-changes-addressed author_pr_comments_after_request',
    )
  const resolvedRequestThreads = data.resolved_request_threads === undefined
    ? 0
    : safeInteger(
      data.resolved_request_threads,
      'requested-changes-addressed resolved_request_threads',
    )
  const responseCount = safeInteger(
    data.response_count,
    'requested-changes-addressed response_count',
  )
  const latestRequestAt = data.latest_request_at === null
    ? null
    : String(data.latest_request_at || '')
  const latestState = data.reviewer_latest_state === null
    ? null
    : String(data.reviewer_latest_state || '')
  if (data.action !== 'requested_changes_addressed'
    || data.repository !== repo
    || data.pull_number !== number
    || String(data.username || '').toLowerCase() !== reviewer.toLowerCase()
    || typeof hasChangeRequest !== 'boolean'
    || typeof status !== 'boolean'
    || !SHA_PATTERN.test(headSha)
    || responseCount !== commitsAfterRequest + authorInlineRepliesAfterRequest + authorPrCommentsAfterRequest + resolvedRequestThreads
    || (hasChangeRequest
      ? latestState !== 'CHANGES_REQUESTED'
        || latestRequestAt === null
        || !Number.isFinite(Date.parse(latestRequestAt))
      : latestRequestAt !== null)) {
    throw new Error('github-interface --requested-changes-addressed returned malformed state')
  }
  return {
    hasChangeRequest,
    reviewerLatestState: latestState,
    latestRequestAt,
    headSha,
    commitsAfterRequest,
    authorInlineRepliesAfterRequest,
    authorPrCommentsAfterRequest,
    resolvedRequestThreads,
    responseCount,
  }
}

interface BatchRead<T> {
  pr: DatastorePr
  result: T | null
  error: string | null
}

function prBatchRecords(rows: unknown[], numberField: 'number' | 'pull_number') {
  const records = new Map<string, Record<string, unknown> | null>()
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const record = row as Record<string, unknown>
    const number = record[numberField]
    if (typeof record.repository !== 'string' || typeof number !== 'number' || !Number.isSafeInteger(number)) continue
    const key = `${record.repository}#${number}`
    records.set(key, records.has(key) ? null : record)
  }
  return (pr: DatastorePr) => {
    const record = records.get(`${pr.repo}#${pr.number}`)
    if (record === null) throw new Error('GitHub returned duplicate evidence for this PR')
    if (!record) throw new Error('GitHub returned no matching evidence for this PR')
    return record
  }
}

// One process per batch, not one per pull request: the same evidence reads
// the single-PR commands run, gathered on one client. One PR's error holds
// only that target's check, never the whole sweep.
async function readChangesAddressedBatch(
  prs: DatastorePr[],
  reviewer: string,
): Promise<BatchRead<ChangesAddressedResult>[]> {
  const { stdout } = await runFile(GH_INTERFACE, [
    '--requested-changes-addressed', '--requests-json',
    JSON.stringify(prs.map((pr) => ({ repository: pr.repo, number: pr.number }))),
    '--username', reviewer, '--token-user', reviewer,
  ], { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, signal: behaviorSignal(), reportFailure: false })
  const packet = objectValue(
    parseJson(stdout, 'github-interface --requested-changes-addressed batch'),
    'github-interface --requested-changes-addressed batch',
  )
  if (packet.action !== 'requested_changes_addressed_batch'
    || String(packet.username || '').toLowerCase() !== reviewer.toLowerCase()
    || !Array.isArray(packet.records)) {
    throw new Error('github-interface --requested-changes-addressed returned malformed batch evidence')
  }
  const recordFor = prBatchRecords(packet.records, 'pull_number')
  return prs.map(pr => {
    try {
      const record = recordFor(pr)
      if (record.error === null) {
        if (typeof record.pr_author !== 'string' || record.pr_author.toLowerCase() !== pr.author.toLowerCase()) {
          return { pr, result: null, error: 'Live PR author is missing or differs from the admitted author' }
        }
        return { pr, result: parseChangesAddressedResult(record, pr.repo, pr.number, reviewer), error: null }
      }
      if (typeof record.error !== 'string' || !record.error) {
        throw new Error('github-interface --requested-changes-addressed returned malformed record evidence')
      }
      return { pr, result: null, error: record.error }
    } catch (error) {
      return { pr, result: null, error: behaviorErrorMessage(error) }
    }
  })
}

async function readReviewActivityBatch(
  requests: { pr: DatastorePr, since: string }[],
  reviewer: string,
  { reportFailure = true, authorReplies = false } = {},
): Promise<BatchRead<ReviewActivityResult>[]> {
  const { stdout } = await runFile(GH_INTERFACE, [
    '--review-activity-since', '--requests-json',
    JSON.stringify(requests.map(({ pr, since }) => ({ repository: pr.repo, number: pr.number,
      since: reviewer.toLowerCase() === (getMeta('me') || '').toLowerCase() ? '1970-01-01T00:00:00Z' : since }))),
    '--username', reviewer, '--token-user', reviewer, ...(authorReplies ? ['--author-replies'] : []),
  ], { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, signal: behaviorSignal(), reportFailure })
  const packet = objectValue(
    parseJson(stdout, 'github-interface --review-activity-since batch'),
    'github-interface --review-activity-since batch',
  )
  if (packet.action !== 'review_activity_since_batch'
    || String(packet.username || '').toLowerCase() !== reviewer.toLowerCase()
    || !Array.isArray(packet.records)) {
    throw new Error('github-interface --review-activity-since returned malformed batch evidence')
  }
  const recordFor = prBatchRecords(packet.records, 'pull_number')
  return requests.map(({ pr }) => pr).map(pr => {
    try {
      const record = recordFor(pr)
      if (record.error === null) {
        return { pr, result: parseReviewActivityResult(record, pr.repo, pr.number, reviewer), error: null }
      }
      if (typeof record.error !== 'string' || !record.error) {
        throw new Error('github-interface --review-activity-since returned malformed record evidence')
      }
      return { pr, result: null, error: record.error }
    } catch (error) {
      return { pr, result: null, error: behaviorErrorMessage(error) }
    }
  })
}

async function dismissedApprovalHeld(pr: DatastorePr, head: string, model: string): Promise<boolean> {
  const failed = retainedFailedLaunchesForPr('approve-prs', pr.repo, pr.number).filter((claim) =>
    claim.launchExpectedHead === head)
  if (!failed.length) return false
  const snapshot = await readBehaviorLogSnapshot()
  if (prReviewRetryState(snapshot, 'approve-prs', pr.repo, pr.number, head,
    configuredReviewer(pr.author), model, '').stopped) return true
  for (const claim of failed) {
    const call = snapshot.entries.find((row) => row.id === claim.launchCallId)
    if (claim.launchQuarantine || !call || !unambiguousAgentCall(snapshot, call)
      || logQuarantine(snapshot, claimLogIdentity(claim), true)
      || claim.launchBehavior !== 'pr_approve' || claim.launchSource !== 'poise:approve-prs'
      || !FAILED_AGENT_STATUSES.has(call.status.toLowerCase())
      || call.behavior !== claim.launchBehavior || call.repo !== claim.launchRepo
      || String(call.pr_id) !== String(claim.launchPr)
      || call.actor?.toLowerCase() !== claim.launchActor.toLowerCase()
      || call.source !== claim.launchSource || call.correlation_id !== claim.launchCorrelationId
      || call.expected_head !== head || !Number.isFinite(Date.parse(claim.launchRequestedAt))
      || !Number.isFinite(Date.parse(agentCallStartedAt(call)))
      || Date.parse(agentCallStartedAt(call)) < Date.parse(claim.launchRequestedAt)) return true
    if (isHeldReviewBudget(call) && call.model === model && reviewContinuationNoWrite(call)
      && resourceReleaseProven({ ...call, completedAt: Date.parse(call.completed_at ?? '') }, true)) {
      if (await heldReviewInput(call, pr.repo, pr.number, claim.launchActor, claim.launchSource, head, pr.updated_at) !== 'changed') return true
      continue
    }
    if ((!budgetExhaustedProvenNoAction(call)
        && (call.action !== 'not_started' || call.outcome !== 'preflight_failed'))
      || call.head_sha !== null || call.review_id != null || call.receipts != null || call.review_comments != null) return true
    if (boundedReviewFailure(call) && !budgetExhaustedProvenNoAction(call) && call.model === model
      || !behaviorRetryDue('approve-prs', claim.target)) return true
  }
  return false
}

async function fireApprove(
  pr: DatastorePr,
  claimTarget: string,
  claimId: string,
  expectedHead: string,
  admittedReviewer?: string,
  replacesFailedCallId?: string,
): Promise<boolean> {
  return withNoticeDiagnosticIdentity({ correlationId: claimId, behavior: 'approve-prs', repository: pr.repo, target: `${pr.repo}#${pr.number}`, account: configuredReviewer(pr.author), phase: 'launch', expectedHead }, async () => {
  if (!isRunnable('approve-prs')) return false
  const accounts = prAccounts()
  const m = pr.url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/)
  if (!m) throw new Error('not a github PR url: ' + pr.url)
  const [, owner, repo, num] = m
  const approval = await waitForBehavior(approvalSlot())
  // Every slot tripped: wait for the backoff instead of launching into it.
  if (!approval) return false
  const { model, recovery, slot, catalog } = approval
  const claude = needsClaude(catalog, model)
  const actor = configuredReviewer(pr.author)
  if (admittedReviewer && (actor.toLowerCase() !== admittedReviewer.toLowerCase()
    || await dismissedApprovalHeld(pr, expectedHead, model))) return false
  if (claude) await waitForBehavior(claudeAuth.requireReady())
  const modelCliEnv = await prepareBehaviorModelClis(catalog, [model, recovery], claimId, 'approve-prs')
  if (!modelCliEnv) return false
  await mkdir(join(GH_INTERFACE_CWD_ROOT, owner, repo), { recursive: true })
  if (!isEnabled('approve-prs')) return false
  if (claude) await waitForBehavior(claudeAuth.requireReady())
  if (!isEnabled('approve-prs') || behaviorAborted()) return false
  // Provider preparation keeps the operation deadline and its accounting; the
  // launch below runs under the lifecycle signal so an expired sweep deadline
  // does not discard it. Only shutdown or disable discards prepared work.
  return underLifecycleSignal(async () => {
  try {
  const currentHead = await withNoticeDiagnosticIdentity({ ...diagnosticIdentity()!, phase: 'head-check' },
    () => currentHeadSha(pr.repo, pr.number, actor, false))
  // The head-SHA lookup above is a subprocess with a 30s timeout, so the user
  // has a real window to turn the behaviour off while it is out. Nothing
  // re-read the flag between it returning and the spawn below, so a toggle-off
  // in that window still posted on the pull request it was meant to stop.
  if (!isEnabled('approve-prs') || behaviorAborted()) return false
  if (currentHead !== expectedHead) {
    const settledAt = new Date().toISOString()
    const organization = currentOrganization()?.login ?? null
    // This rejected request has not reached markLaunchIntent's ledger admission.
    captureBehaviorAdmission({
      admissionKey: JSON.stringify(slot === 'primary'
        ? [organization, 'approve-prs', claimTarget]
        : [organization, 'approve-prs', claimTarget, slot]),
      nativeId: claimId, behavior: 'approve-prs', source: 'poise:approve-prs', owner: organization,
      actor, repository: pr.repo, number: pr.number, head: expectedHead, slot, plannedSlots: [slot], startedAt: settledAt,
    })
    captureBehaviorOutcome({ nativeId: claimId, state: 'superseded', activity: 'settled', stateSource: 'native',
      outcome: 'superseded', completedAt: settledAt })
    return false
  }
  // Shed load before provisioning a checkout: a launch past the shared
  // budget defers without backoff and retries when a slot frees.
  const checkSlot = tryLegacyReviewSlot('approve-prs', claimTarget)
  if (!checkSlot) {
    recordCheckSlotBusy('approve-prs', `${pr.repo}#${pr.number}`, `${pr.repo}#${pr.number}:check`)
    return false
  }
  attachCheckSlotToClaim(claimId, checkSlot)
  const pwd = await withNoticeDiagnosticIdentity({ ...diagnosticIdentity()!, phase: 'checkout' },
    () => localCheckoutPath(owner, repo, pr.number, expectedHead, actor, false))
  const reviewEnvironment = await automatedReviewEnvironment(pr.repo, pr.number, actor, accounts)
  // The final lookup runs first: the gates below catch anything that changed
  // while it was out, including role swaps during the lookup itself. A Random
  // draw varies per read, so it revalidates membership in the current runnable
  // slots instead of identity with a fresh draw.
  const stored = getModelSettings().places?.['pr_approve']?.slot ?? 'primary'
  const selectedModel = stored === 'random' ? null : (await approvalSlot())?.model
  const drawValid = stored === 'random' ? await randomDrawStillValid('pr_approve', model) : selectedModel === model
  if (!isRunnable('approve-prs') || behaviorAborted() || !prAccountsMatch(accounts) || !stillEligible('approve-prs', pr, actor)) return false
  if (!drawValid) return false
  if (admittedReviewer && configuredReviewer(pr.author).toLowerCase() !== admittedReviewer.toLowerCase()) return false
  if (replacesFailedCallId && !renewPrOperationOwned(claimId, BEHAVIOR_CLAIM_RENEWAL_MS)) {
    throw new Error(`approval PR operation ownership was lost for ${pr.repo}#${pr.number}`)
  }
  const source = 'poise:approve-prs'
  const round = reviewRoundArgs(countReviewRounds(pr.repo, pr.number), getReviewCap() ?? DEFAULT_PR_REVIEW_CAP)
  const reviewSlot = legacyReviewSlot(catalog, model, slot, claimTarget)
  const args = [
    '--pr-approve',
    reviewPrRef(pwd, owner, repo, Number(num)),
    '--model',
    model,
    '--recovery-model',
    recovery,
    '--actor',
    actor,
    '--expected-head',
    expectedHead,
    '--source',
    source,
    '--correlation-id',
    claimId,
    '--pwd',
    pwd,
    ...noteArgs('approve-prs'),
    ...round,
  ]
  // The model read above awaits: a pause landing in that window must
  // still hold this launch, so this is the last check before it.
  if (!isRunnable('approve-prs') || behaviorAborted()) return false
  const stopSnapshot = await readBehaviorLogSnapshot()
  const retry = prReviewRetryState(stopSnapshot, 'approve-prs', pr.repo,
    pr.number, expectedHead, actor, model, claimTarget)
  const checkpoint = legacyReviewCheckpoint(stopSnapshot, retry.calls.filter(call => call.model === model), legacyReviewSlotId(slot, claimTarget))
  if (checkpoint && !reviewSlot) {
    recordBehaviorFailure('approve-prs', 'operation', `Review Call ${checkpoint.root_call} awaits its original Caller continuation path`,
      `${pr.repo}#${pr.number}:check`, { noBackoff: true })
    return false
  }
  if (reviewSlot) args.push(...reviewContinuationArgs(reviewSlot, checkpoint))
  if (!isRunnable('approve-prs') || behaviorAborted() || retry.stopped && !retry.operatorRetryKey) {
    if (retry.stopped && !retry.operatorRetryKey) {
      ensureBudgetStopHold('approve-prs', pr.repo, pr.number, expectedHead,
        actor, model, claimTarget, stopSnapshot, claimId)
    }
    return false
  }
  // The history read above awaits: the account pair or approval model may
  // have changed while it was out, so revalidate ownership and selection
  // after it instead of launching on the pre-read gates.
  const reselected = stored === 'random' ? null : (await approvalSlot())?.model
  const drawStillValid = stored === 'random' ? await randomDrawStillValid('pr_approve', model) : reselected === model
  if (!prAccountsMatch(accounts) || !drawStillValid
    || admittedReviewer && configuredReviewer(pr.author).toLowerCase() !== admittedReviewer.toLowerCase()) return false
  // At most one probe per backoff window: a sibling that already claimed it
  // makes this launch wait for the verdict instead of doubling the probe.
  if (!claimReviewerTripProbe(model)) return false
  if (!markLaunchIntent(
    'approve-prs',
    pr,
    claimTarget,
    claimId,
    expectedHead,
    actor,
    slot,
    [slot],
    replacesFailedCallId,
    reviewSlot,
  )) return false
  if (!renewPrOperationOwned(claimId, BEHAVIOR_CLAIM_RENEWAL_MS)) {
    captureBehaviorOutcome({ nativeId: claimId, state: 'failed', activity: 'settled', stateSource: 'native',
      outcome: 'preflight_failed', completedAt: new Date().toISOString() })
    throw new Error(`approval PR operation ownership was lost for ${pr.repo}#${pr.number}`)
  }
  try { await spawnDetached(AGENT_INTERFACE, args, {
    cwd: agentInterfaceCwd(),
    env: { ...claudeSubscriptionEnvironment(), ...modelCliEnv, ...reviewEnvironment, ...(reviewSlot ? nativeReviewEnvironment() : {}),
      ...reviewInputHintEnvironment() },
    onExit: settleClaimAfterExit('approve-prs', claimTarget, claimId),
  }) } catch (error) {
    captureBehaviorOutcome({ nativeId: claimId, state: 'failed', activity: 'settled', stateSource: 'native', outcome: 'spawn_failed' })
    throw error
  }
  if (retry.operatorRetryKey) setMeta(retry.operatorRetryKey, '')
  markClaimLaunched(claimId)
  return true
  } catch (err) {
    // The sweep deadline may expire while a launch is in flight; tickApprovePrs
    // reads that as an abort and would drop a genuine failure silently, so log
    // and record it here, as review-new-prs phase 3 does.
    let retry: BehaviorFailureState | null = null
    try {
      if (behaviorAborted()) return false
      recordBehaviorFailure('approve-prs', 'operation', err, `${pr.repo}#${pr.number}:check`)
      retry = getBehaviorFailureState('approve-prs', `${pr.repo}#${pr.number}:check`)
    } finally {
      if (!(err instanceof BehaviorLogFeedError) && !isAbortError(err)) diagnosticFailure(
        processFailureEvidence(err)?.operation ?? 'application.behaviors', err, { retry })
    }
    return false
  }
  })
  })
}

interface ApproveActivityCheck {
  pr: DatastorePr
  check: ChangesAddressedResult
  since: string
  clean: boolean
  review: CompletedApprovalBasisLaunch | null
  admittedReviewer: string | undefined
}

interface ApproveLaunch {
  pr: DatastorePr
  expectedHead: string
  seenTarget: string
  firedReason: string
  admittedReviewer: string | undefined
  dismissedRecovery?: boolean
}

// The change gate (#488): reading every open PR on every tick exhausts the
// bot's hourly quota. --requested-changes-addressed costs 2-5 core REST calls
// per PR, --review-activity-since a GraphQL point. A push, review, reply or
// comment moves the datastore's updated_at, so a terminal no-op decision
// stays valid while updated_at and the local inputs it consumed are
// unchanged. The ceiling bounds inputs the gate cannot see, such as a thread
// resolution that leaves updated_at alone.
const CHECK_CEILING_MS = 20 * 60_000
type GatedBehavior = 'approve-prs' | 'resolve-unblocking'

interface CheckSnapshot {
  reviewer: string
  webhook: number
}

interface ApproveCheckSnapshot extends CheckSnapshot {
  basis: string | null
  dismissed: string | null
  packet: string | null
  awaitsAuthor: boolean
}

function approveCheckSnapshot(repo: string, number: number, reviewer: string): ApproveCheckSnapshot {
  return {
    reviewer,
    basis: latestApprovalBasisLaunch(repo, number, reviewer)?.callId ?? null,
    dismissed: latestCompletedChangeRequestLaunch(repo, number, reviewer)?.callId ?? null,
    packet: getMeta(packetBlockKey('approve-prs', repo, number)) || null,
    webhook: latestPullWebhookSequence(repo, number),
    awaitsAuthor: awaitsAuthor(repo),
  }
}

function checkGateKey(behavior: GatedBehavior, pr: DatastorePr): string {
  return `${META_PREFIX}${behavior.replace(/-/g, '_')}_check:${pr.repo}#${pr.number}`
}

// An unreadable watermark counts as none: the pull request is checked again.
function lastCheck(behavior: GatedBehavior, pr: DatastorePr): Record<string, unknown> | null {
  const raw = getMeta(checkGateKey(behavior, pr))
  if (!raw) return null
  try {
    return JSON.parse(raw) as Record<string, unknown> | null
  } catch {
    return null
  }
}

function checkFresh(behavior: GatedBehavior, pr: DatastorePr, snapshot: CheckSnapshot): boolean {
  const watermark = lastCheck(behavior, pr)
  return watermark !== null && typeof watermark.updated_at === 'string' && watermark.updated_at === pr.updated_at
    && typeof watermark.at === 'number' && Number.isFinite(watermark.at)
    && Date.now() - watermark.at < CHECK_CEILING_MS
    && Object.entries(snapshot).every(([input, value]) => watermark[input] === value)
}

// A watermark the gate can lose: a commit lost to a power cut only checks the
// pull request again, so it never waits for the disk on the server's thread
// (up to 0.8 s on production).
function recordCheck(behavior: GatedBehavior, pr: DatastorePr, snapshot: CheckSnapshot, authorWait?: AuthorWait): void {
  writeObservation(() => setMeta(checkGateKey(behavior, pr), JSON.stringify({ ...snapshot, updated_at: pr.updated_at, at: Date.now(), authorWait })))
}

// A dismissed approval that never gets re-selected is invisible without a
// skip reason (#559). Log once per reason so a permanently parked PR does
// not emit a line every minute.
function approveSkipKey(pr: DatastorePr): string {
  return `${META_PREFIX}approve_prs_skip:${pr.repo}#${pr.number}`
}

function logApproveSkip(pr: DatastorePr, reason: string): void {
  const key = approveSkipKey(pr)
  if (getMeta(key) === reason) return
  setMeta(key, reason)
  console.log(`[behaviors] approve-prs skipped ${pr.repo}#${pr.number}: ${reason}`)
}

function clearApproveSkip(pr: DatastorePr): void {
  setMeta(approveSkipKey(pr), '')
}

async function tickApprovePrs(targets?: ReadonlySet<string>): Promise<void> {
  if (!isEnabled('approve-prs')) return
  const author = getMeta('me') || ''
  // Each PR uses the configured account opposite its author.
  if (!author) return
  // Reconciliation already ran before this tick; a pause holds the new
  // launches below, and the ledger keeps them for the resume.
  if (isPaused('approve-prs')) return
  const context = diagnosticIdentity()
  const progress = { eligiblePrs: null as number | null, checksPending: null as number | null,
    changeChecksRead: 0, activityChecksRead: 0, launchesPending: 0, launched: 0, publication: 'unverified' }
  const attemptedClaims = new Set<string>()
  // Shutdown aborts and clears the controller before awaiting this cycle;
  // retain its signal so the deadline diagnostic's fresh read still cancels.
  const lifecycleSignal = behaviorAbortController?.signal
  if (context) context.phase = 'listing'
  try {
    const prs = await listEligiblePrs('approve-prs', author)
    progress.eligiblePrs = prs.length
    // Backed-off PRs don't spend batch capacity, and the cursor rotates
    // coverage so a sweep cut short by its deadline resumes beyond the
    // blocked batch. Every filter logs its reason once (#559), so a
    // dismissed approval that never gets re-selected is visible.
    const candidates: DatastorePr[] = []
    const ordered = targets ? prs.filter((pr) => targets.has(`${pr.repo}#${pr.number}`))
      : orderByCursor(prs, 'behavior_approve_prs_cursor')
    for (const pr of ordered) {
      const hold = invalidPrResultHoldDetail(pr.repo, pr.number)
      if (hold) {
        const call = hold.callId ? ` launch ${hold.callId.slice(0, 8)}` : ''
        const head = hold.head ? ` (head ${String(hold.head).slice(0, 8)})` : ''
        logApproveSkip(pr, `held by invalid_result${call}${head}`)
        continue
      }
      const checkTarget = `${pr.repo}#${pr.number}:check`
      const failure = readBehaviorFailure('approve-prs', checkTarget)
      if (failure && Date.now() < failure.nextRetryAtMs) {
        logApproveSkip(pr, `check backoff until ${new Date(failure.nextRetryAtMs).toISOString()}: ${failure.error ?? 'check failed'}`)
        continue
      }
      candidates.push(pr)
    }
    // The change gate parks terminal no-ops while the datastore row and
    // the local inputs are unchanged. Snapshots are taken up front so a
    // review completing mid-sweep invalidates the watermark instead of
    // being parked under inputs the check never saw.
    const snapshots = new Map(candidates.map((pr) => [
      `${pr.repo}#${pr.number}`,
      approveCheckSnapshot(pr.repo, pr.number, configuredReviewer(pr.author)),
    ] as const))
    // Nothing here can launch an approval while the PR has a live review
    // claim. Its exit reconciles the claim and wakes this PR; the periodic
    // sweep also checks for a changed local receipt.
    const stage1: DatastorePr[] = []
    for (const pr of candidates) {
      const key: `${string}#${number}` = `${pr.repo}#${pr.number}`
      if (hasActiveAgentLaunchForPr(pr.repo, pr.number)) {
        logApproveSkip(pr, 'review or approval launch in flight')
        continue
      }
      if (readBehaviorFailure('approve-prs', `${key}:check`) !== null
        || !checkFresh('approve-prs', pr, snapshots.get(key)!)) {
        clearApproveSkip(pr)
        stage1.push(pr)
      } else {
        logApproveSkip(pr, `no change since last check (datastore updated_at ${pr.updated_at})`)
      }
    }
    let failure: unknown
    const clearCheck = (checkTarget: string, reviewer: string) => {
      if (!behaviorAborted()) clearBehaviorFailure('approve-prs', checkTarget, reviewer)
    }
    // A terminal no-op parks the PR: a launch, a deferral (busy PR,
    // active launch, held claim) or an error never does, so the next
    // tick checks it again.
    const parkCheck = (pr: DatastorePr, reason: string, authorWait?: AuthorWait) => {
      if (behaviorAborted()) return
      clearBehaviorFailure('approve-prs', `${pr.repo}#${pr.number}:check`, configuredReviewer(pr.author))
      recordCheck('approve-prs', pr, snapshots.get(`${pr.repo}#${pr.number}`)!, authorWait)
      logApproveSkip(pr, `parked: ${reason}`)
    }
    progress.checksPending = stage1.length
    for (const { reviewer, batch: queued } of reviewBatches(stage1, PR_READ_BATCH_SIZE)) {
      if (!isEnabled('approve-prs') || behaviorAborted()) return
      const admitted = reserveApprovalDiscovery(reviewer, queued.length)
      const batch = queued.slice(0, admitted)
      for (const pr of queued.slice(admitted)) logApproveSkip(pr, 'waiting for GitHub REST budget for approval discovery')
      if (!batch.length) continue
      const last = batch[batch.length - 1]!
      if (!targets) setMeta('behavior_approve_prs_cursor', `${last.repo}#${last.number}`)
      let records: BatchRead<ChangesAddressedResult>[]
      try {
        if (context) context.phase = 'changes-addressed'
        records = await readChangesAddressedBatch(batch, reviewer)
        const read = records.filter((record) => record.error === null).length
        progress.changeChecksRead += read
        progress.checksPending -= read
      } catch (err) {
        let retry: Array<{ target: string, consecutiveFailures: number | null, nextRetryAt: string | null }> | null = null
        try {
          if (behaviorAborted()) return
          for (const pr of batch) {
            // One error for the whole batch: unattributable to any repository.
            recordBehaviorFailure('approve-prs', 'operation', err, `${pr.repo}#${pr.number}:check`, { hold: false })
          }
          retry = batch.map((pr) => {
            const state = getBehaviorFailureState('approve-prs', `${pr.repo}#${pr.number}:check`)
            return { target: `${pr.repo}#${pr.number}`,
              consecutiveFailures: state?.consecutiveFailures ?? null, nextRetryAt: state?.nextRetryAt ?? null }
          })
        } finally {
          if (!isAbortError(err)) diagnosticFailure(processFailureEvidence(err)?.operation ?? 'application.behaviors', err, {
            account: reviewer, phase: 'changes-addressed', targets: batch.map((pr) => ({ target: `${pr.repo}#${pr.number}` })), retry,
          })
        }
        continue
      }
      const checks: ApproveActivityCheck[] = []
      for (const { pr, result, error } of records) {
        const checkTarget = `${pr.repo}#${pr.number}:check`
        if (!targets) setMeta('behavior_approve_prs_cursor', `${pr.repo}#${pr.number}`)
        if (error !== null) {
          console.error(`[behaviors] approve-prs check/fire failed for ${pr.repo}#${pr.number}:`, error)
          recordBehaviorFailure('approve-prs', 'operation', error, checkTarget, { actingAccount: reviewer })
          continue
        }
        try {
          const check = result!
          if (await packetBlocked('approve-prs', pr.repo, pr.number, reviewer, check.headSha)) {
            parkCheck(pr, `review packet too large for head ${check.headSha.slice(0, 8)}`)
            continue
          }
          const basis = check.hasChangeRequest ? null : latestApprovalBasisLaunch(pr.repo, pr.number, reviewer)
          const basisSnapshot = basis ? await readBehaviorLogSnapshot() : null
          const basisCall = basisSnapshot?.entries.find((call) => call.id === basis!.callId)
          const cleanReview = basisSnapshot && basisCall && unambiguousAgentCall(basisSnapshot, basisCall)
            && basisCall.repo === pr.repo && basisCall.pr_id === String(pr.number) && basisCall.actor === reviewer
            && basisCall.head_sha === basis!.headSha && callReviewResponse(basisCall, Date.now()) ? basis : null
          let dismissedReview: CompletedApprovalBasisLaunch | null = null
          if (!check.hasChangeRequest && !cleanReview) {
            dismissedReview = check.reviewerLatestState === 'DISMISSED'
              ? latestCompletedChangeRequestLaunch(pr.repo, pr.number, reviewer) : null
            if (!dismissedReview) {
              parkCheck(pr, 'dismissed approval without a recorded approval or change-request basis')
              continue
            }
          }
          // Follow-up trigger: reviewer has at least one CHANGES_REQUESTED review
          // on the PR, AND either its findings are all resolved or the author
          // has engaged since — by pushing a commit, replying inline on a
          // review thread, or posting a public PR comment. A refutation ("FTL is internal,
          // everyone knows") is as much a "respond to this" signal as
          // a code change; the agent run that follows decides whether
          // it's convincing.
          //
          // Each subsequent author response (commit or reply) re-arms
          // the trigger — the dedupe key sums all four counters, so every
          // increment produces a fresh seen-key. If the reviewer posts
          // another CHANGES_REQUESTED (latest_request_at advances),
          // author response counters reset to 0. Caller matches resolution
          // evidence to that request's findings, including reaffirmations.
          if (check.hasChangeRequest) {
            if (reviewer.toLowerCase() === (getMeta('me') || '').toLowerCase()
              && !latestCompletedChangeRequestLaunch(pr.repo, pr.number, reviewer)) {
              parkCheck(pr, 'change request has no automated review receipt')
              continue
            }
            if (check.responseCount < 1 || check.latestRequestAt === null) {
              parkCheck(pr, 'waiting for author response to change request')
              continue
            }
            checks.push({ pr, check, since: check.latestRequestAt, clean: false, review: null, admittedReviewer: reviewer })
          } else {
            const review = cleanReview ?? dismissedReview
            if (!review) {
              parkCheck(pr, 'no review basis')
              continue
            }
            checks.push({ pr, check, since: review.completedAt, clean: cleanReview !== null, review,
              admittedReviewer: reviewer })
          }
        } catch (err) {
          if (behaviorAborted()) return
          if (!(err instanceof BehaviorLogFeedError)) console.error(`[behaviors] approve-prs check/fire failed for ${pr.repo}#${pr.number}:`, err)
          recordBehaviorFailure('approve-prs', 'operation', err, checkTarget, { actingAccount: reviewer })
        }
      }
      // Each chunk runs the whole pipeline — activity read, claim and fire —
      // so a sweep cut short by its deadline still fires the approvals it
      // managed to prepare, and the next sweep prepares the rest.
      const launches: ApproveLaunch[] = []
      progress.checksPending += checks.length
      for (let sub = 0; sub < checks.length; sub += PR_READ_BATCH_SIZE) {
        if (!isEnabled('approve-prs') || behaviorAborted()) return
        const activityBatch = checks.slice(sub, sub + PR_READ_BATCH_SIZE)
        let activityRecords: BatchRead<ReviewActivityResult>[]
        try {
          if (context) context.phase = 'review-activity'
          activityRecords = await readReviewActivityBatch(activityBatch, reviewer,
            { reportFailure: false, authorReplies: activityBatch.some(({ pr }) => awaitsAuthor(pr.repo)) })
          const activityRead = activityRecords.filter((record) => record.error === null).length
          progress.activityChecksRead += activityRead
          progress.checksPending -= activityRead
        } catch (err) {
          let retry: Array<{ target: string, consecutiveFailures: number | null, nextRetryAt: string | null }> | null = null
          try {
            if (behaviorAborted()) return
            for (const { pr } of activityBatch) {
              // One error for the whole batch: unattributable to any repository.
              recordBehaviorFailure('approve-prs', 'operation', err, `${pr.repo}#${pr.number}:check`, { hold: false })
            }
            retry = activityBatch.map(({ pr }) => {
              const state = getBehaviorFailureState('approve-prs', `${pr.repo}#${pr.number}:check`)
              return { target: `${pr.repo}#${pr.number}`,
                consecutiveFailures: state?.consecutiveFailures ?? null, nextRetryAt: state?.nextRetryAt ?? null }
            })
          } finally {
            if (!isAbortError(err)) diagnosticFailure(processFailureEvidence(err)?.operation ?? 'application.behaviors', err, {
              account: reviewer, phase: 'review-activity',
              targets: activityBatch.map(({ pr, check }) => ({ target: `${pr.repo}#${pr.number}`, expectedHead: check.headSha })), retry,
            })
          }
          continue
        }
        for (let index = 0; index < activityRecords.length; index++) {
          const { pr, result, error } = activityRecords[index]!
          const request = activityBatch[index]!
          const checkTarget = `${pr.repo}#${pr.number}:check`
          if (error !== null) {
            console.error(`[behaviors] approve-prs check/fire failed for ${pr.repo}#${pr.number}:`, error)
            recordBehaviorFailure('approve-prs', 'operation', error, checkTarget, { actingAccount: reviewer })
            continue
          }
          try {
            const activity = result!
            await requireOwnedHumanReviews(pr, reviewer, activity)
            const check = request.check
            if (check.hasChangeRequest) {
              // An outdated thread is evidence to inspect, not a current-head veto.
              // The approval agent receives every thread in its immutable PR packet.
              if (activity.state !== 'OPEN'
                || activity.draft
                || activity.headSha !== check.headSha
                || activity.unresolvedLiveConversationAuthors.some(
                  (author) => author.toLowerCase() !== reviewer.toLowerCase(),
                )) {
                const reason = activity.state !== 'OPEN' ? `PR is ${activity.state.toLowerCase()}`
                  : activity.draft ? 'PR is draft'
                    : activity.headSha !== check.headSha
                      ? `head race (activity ${activity.headSha.slice(0, 8)} vs check ${check.headSha.slice(0, 8)})`
                      : 'live conversations owned by another author'
                parkCheck(pr, reason)
                continue
              }
              launches.push({ pr, expectedHead: check.headSha,
                seenTarget: `${pr.repo}#${pr.number}@req=${check.latestRequestAt}/r=${check.responseCount}/head=${check.headSha}`,
                firedReason: `req=${check.latestRequestAt}, r=${check.responseCount}: ${check.commitsAfterRequest}c+${check.authorInlineRepliesAfterRequest}inline+${check.authorPrCommentsAfterRequest}pr-comment+${check.resolvedRequestThreads}resolved, head=${check.headSha.slice(0, 8)}`,
                admittedReviewer: reviewer })
              progress.launchesPending++
            } else {
              const review = request.review!
              const { entries } = await readBehaviorLogSnapshot()
              const basisCall = entries.find((call) => call.id === review.callId)
              const response = basisCall ? callReviewResponse(basisCall, Date.now()) : null
              const freshContextNeeded = response !== null && activity.reviewContext !== null && response.context_sha !== activity.reviewContext
              if (!request.clean && (activity.reviewerLatestState !== 'DISMISSED'
                || activity.headSha !== check.headSha || activity.headSha === review.headSha)) {
                parkCheck(pr, `dismissal race (reviewer ${activity.reviewerLatestState ?? 'none'}, activity ${activity.headSha.slice(0, 8)} vs check ${check.headSha.slice(0, 8)})`)
                continue
              }
              const reapprovalOwnsEveryUnresolvedConversation =
                (activity.reviewerLatestState === 'APPROVED'
                  || activity.reviewerLatestState === 'DISMISSED')
                && activity.reviewerLatestCommit !== null
                && activity.reviewerLatestCommit !== activity.headSha
                && activity.unresolvedLiveConversationAuthors.length > 0
                && activity.unresolvedLiveConversationAuthors.every(
                  (author) => author.toLowerCase() === reviewer.toLowerCase(),
                )
              if (activity.state !== 'OPEN'
                || activity.draft
                || activity.activeChangeRequestAuthors.length > 0
                || (activity.unresolvedLiveConversationCount > 0
                  && !reapprovalOwnsEveryUnresolvedConversation)
                || (activity.reviewerLatestState === 'APPROVED'
                  && activity.reviewerLatestCommit === activity.headSha && !freshContextNeeded)) {
                const reason = activity.state !== 'OPEN' ? `PR is ${activity.state.toLowerCase()}`
                  : activity.draft ? 'PR is draft'
                    : activity.activeChangeRequestAuthors.length > 0
                      ? `active change requests by ${activity.activeChangeRequestAuthors.join(', ')}`
                      : activity.unresolvedLiveConversationCount > 0
                        ? 'live conversations owned by another author'
                        : `already approved on head ${activity.headSha.slice(0, 8)}`
                parkCheck(pr, reason)
                continue
              }
              if (activity.headSha !== review.headSha && activity.latestActivityAt === null) {
                throw new Error(`head changed without an activity watermark for ${pr.repo}#${pr.number}`)
              }
              // Parked like any wait: a push, a reply or the ceiling checks it
              // again, so the time running out is seen within that ceiling.
              const wait = authorWait(entries, pr.repo, pr.number, activity.headSha)
              if (wait && !(activity.authorLatestReplyAt && Date.parse(activity.authorLatestReplyAt) > wait.reviewedAt)) {
                parkCheck(pr, `waiting until ${new Date(wait.until).toISOString()} for the author to answer ${wait.filed}`, wait)
                continue
              }
              launches.push({ pr, expectedHead: activity.headSha,
                seenTarget: `${pr.repo}#${pr.number}@head=${activity.headSha}${freshContextNeeded ? `/context=${activity.reviewContext}` : ''}`,
                firedReason: `${request.clean ? 'clean' : 'dismissed'} review ${review.callId.slice(0, 8)}, head=${activity.headSha.slice(0, 8)}`,
                admittedReviewer: request.admittedReviewer, dismissedRecovery: !request.clean })
              progress.launchesPending++
            }
          } catch (err) {
            if (behaviorAborted()) return
            if (!(err instanceof BehaviorLogFeedError)) console.error(`[behaviors] approve-prs check/fire failed for ${pr.repo}#${pr.number}:`, err)
            recordBehaviorFailure('approve-prs', 'operation', err, checkTarget, { actingAccount: reviewer })
          }
        }
      }
      // Launches run in a small pool: preparations overlap the way the
      // provider layer expects, while the sweep stays bounded.
      if (context) context.phase = 'launch'
      await forEachPool(launches, APPROVE_FIRE_CONCURRENCY, async (launch) => {
        if (!isRunnable('approve-prs') || behaviorAborted()) return
        const { pr, expectedHead, seenTarget, firedReason, admittedReviewer, dismissedRecovery } = launch
        const prTarget = `${pr.repo}#${pr.number}`
        // Pool starts are ordered; resume after the last attempted launch,
        // even when its claim or preparation consumes the sweep deadline.
        if (!targets) setMeta('behavior_approve_prs_cursor', prTarget)
        const checkTarget = `${prTarget}:check`
        let operationId: string | null = null
        let launched = false
        let checked = false
        try {
          if (hasActiveAgentLaunchForPr(pr.repo, pr.number)) return
          operationId = await claimEligiblePrOperation('approve-prs', prTarget)
          if (!operationId) {
            console.log(`[behaviors] approve-prs deferred for ${prTarget}: PR operation busy`)
            return
          }
          if (!isRunnable('approve-prs')) return
          if (!behaviorRetryDue('approve-prs', seenTarget)) return
          {
            const stopSnapshot = await readBehaviorLogSnapshot()
            const stopModel = (await approvalSlot())?.model ?? ''
            const stopActor = configuredReviewer(pr.author)
            const stopState = prReviewRetryState(stopSnapshot, 'approve-prs', pr.repo,
              pr.number, expectedHead, stopActor, stopModel, seenTarget)
            if (stopState.stopped && !stopState.operatorRetryKey) {
              ensureBudgetStopHold('approve-prs', pr.repo, pr.number, expectedHead,
                stopActor, stopModel, seenTarget, stopSnapshot)
              return
            }
          }
          let claimId = claimSeenOwnedAs('approve-prs', seenTarget, operationId)
          let replacesFailedCallId: string | undefined
          if (!claimId) {
            if (dismissedRecovery) {
              const held = getFailedBehaviorLaunch('approve-prs', seenTarget)
              if (!held?.launchCallId || await dismissedApprovalHeld(
                pr, expectedHead, (await approvalSlot())?.model ?? '',
              )) return
              // Keep the held record until preparation admits a complete new intent.
              replacesFailedCallId = held.launchCallId
              claimId = operationId
            } else {
              const recovered = await releaseFailedBehaviorIfNoAction(
                'approve-prs', pr, seenTarget,
              )
              if (!recovered) return
              claimId = claimSeenOwnedAs('approve-prs', seenTarget, operationId)
            }
          }
          if (!claimId) return
          trackClaim('approve-prs', seenTarget, claimId)
          attemptedClaims.add(claimId)
          try {
            const accepted = await fireApprove(pr, seenTarget, claimId, expectedHead, admittedReviewer, replacesFailedCallId)
            if (!accepted) {
              releaseOwnedClaim('approve-prs', seenTarget, claimId)
              return
            }
            launched = true
            progress.launched++
            progress.launchesPending--
            checked = true
          } catch (err) {
            releaseOwnedClaim('approve-prs', seenTarget, claimId)
            throw err
          }
          console.log(`[behaviors] approve-prs fired for ${pr.repo}#${pr.number} (${firedReason})`)
          clearApproveSkip(pr)
        } catch (err) {
          checked = false
          if (behaviorAborted()) return
          if (!(err instanceof BehaviorLogFeedError)) console.error(`[behaviors] approve-prs check/fire failed for ${pr.repo}#${pr.number}:`, err)
          if (err instanceof BehaviorLogFeedError) failure ??= err
          else recordBehaviorFailure('approve-prs', 'operation', err, checkTarget, { actingAccount: reviewer })
        } finally {
          if (checked) clearCheck(checkTarget, reviewer)
          if (!launched && operationId) releasePrOperationOwned(operationId)
        }
      })
    }
    if (failure) throw failure
  } finally {
    await retainPrSweepProgress('approve-prs', progress, attemptedClaims, lifecycleSignal)
  }
}

// ── resolve-unblocking implementation ──────────────────────────────────
//
// For each open PR by the configured user, ask github-interface to
// resolve any non-blocking review conversations IF the PR is otherwise
// green (approved + checks passing). This is the third in the trilogy
// — review-new-prs does the initial review, approve-prs handles the
// follow-up after the user addresses feedback, and this clears the
// "all conversations must be resolved" branch-protection gate so a
// human can step in and merge.
//
// Different shape from the first two:
//  * github-interface does the work directly — no agent-interface, no
//    spawn, no detached process. Synchronous CLI call per PR.
//  * The CLI is idempotent: when there's nothing to resolve it returns
//    resolved_count: 0 and changes nothing, so we don't need claimSeen
//    to gate fires. We simply call it every tick for every open PR
//    and record `last_fired` only when resolved_count > 0.

interface ResolveResult {
  ready_except_conversations: boolean
  headSha: string
  resolved_count: number
  unresolved_count: number
  blockers: string[]
  superseded: boolean
}

// Meta key holding the last real resolve-unblocking fire as JSON
// { at, target }. setMeta overwrites, so it always reflects the most
// recent resolve. Read back by the /api/behaviors handler.
const RESOLVE_LAST_FIRED_KEY = 'behavior_resolve_unblocking_last_fired'

// Last time resolve-unblocking actually resolved one or more
// conversations — null if it hasn't fired since persistence was
// added (the run history before that point was never recorded and
// can't be reconstructed). Shape matches the lastTriggered envelope
// the Behaviors view already consumes for the other two behaviors.
export function getResolveUnblockingLastFired(): { at: string, target: string } | null {
  if (behaviorOrganization.getStore() === undefined) {
    const events = readyOrganizations().map((org) => behaviorOrganization.run(org, getResolveUnblockingLastFired))
      .filter((event): event is { at: string, target: string } => event !== null)
    return events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null
  }
  const raw = getMeta(RESOLVE_LAST_FIRED_KEY)
  if (!raw) return null
  try {
    const p = JSON.parse(raw)
    if (typeof p.at === 'string' && Number.isFinite(Date.parse(p.at)) && typeof p.target === 'string') {
      return { at: p.at, target: p.target }
    }
  } catch { /* corrupt value — treat as never-fired */ }
  return null
}

// github-interface appends this marker to resolve failures that happened
// before any conversation mutation. Only that explicit marker proves no
// side effects: every other post-admission failure (an unmarked rate limit,
// a timeout, a malformed response) leaves the resolved state uncertain and
// must reconcile from live thread evidence before retrying.
const RESOLVE_NO_ACTION_MARKER = '(no conversation was resolved before this failure)'
type ResolveSideEffects = 'none' | 'uncertain'

// Reads the full CLI evidence, not the bounded failure summary: cause
// selection keeps the rate-limit facts but may drop the trailing marker.
function behaviorFailureEvidence(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const stderr = (error as { stderr?: unknown } | null)?.stderr
  return `${message}\n${typeof stderr === 'string' ? stderr : ''}`
}

function resolveFailureSideEffects(error: unknown): ResolveSideEffects {
  return behaviorFailureEvidence(error).trimEnd().endsWith(RESOLVE_NO_ACTION_MARKER) ? 'none' : 'uncertain'
}

// What an admitted resolve attempt reports back to the tick. Empty when the
// attempt never reached admission: only an admitted invocation owns a firing
// that later evidence must settle.
interface ResolveAttemptDetail {
  nativeId?: string
  sideEffects?: ResolveSideEffects
  phase?: 'command' | 'validation' | 'bookkeeping'
  unresolvedBefore: number
  actor?: string
}

// Persisted before each admitted resolve. Earlier uncertain attempts stay
// linked until positive target evidence settles them; a later failure is
// never proof of their effects. `cause` is the bounded actionable failure
// message (behaviorErrorMessage); absent only for a freshly admitted firing
// that has not failed yet. It survives through `previous` and every archived
// receipt so a later supersession never replaces the original evidence.
interface ResolveRecovery {
  nativeId: string
  code: string
  nextRetryAtMs: number
  sideEffects: ResolveSideEffects
  head: string
  unresolvedBefore: number
  at: string
  actor?: string
  cause?: string
  previous?: ResolveRecovery[]
}
const RESOLVE_RECOVERY_PREFIX = `${META_PREFIX}resolve_unblocking_recovery:`

function resolveRecoveryKey(checkTarget: string): string {
  return `${RESOLVE_RECOVERY_PREFIX}${checkTarget}`
}

function readResolveRecovery(checkTarget: string): ResolveRecovery | null {
  const raw = getMeta(resolveRecoveryKey(checkTarget))
  if (!raw) return null
  const validCause = (cause: unknown): cause is string =>
    typeof cause === 'string' && cause.length >= 1 && cause.length <= 300
  try {
    const value = objectValue(parseJson(raw, 'resolve recovery'), 'resolve recovery')
    if (typeof value.nativeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.nativeId)
      || typeof value.code !== 'string' || !value.code
      || !Number.isFinite(value.nextRetryAtMs) || Number(value.nextRetryAtMs) < 0
      || Number(value.nextRetryAtMs) > 8.64e15
      || (value.sideEffects !== 'none' && value.sideEffects !== 'uncertain')
      || typeof value.head !== 'string' || !SHA_PATTERN.test(value.head)
      || !Number.isSafeInteger(value.unresolvedBefore) || Number(value.unresolvedBefore) < 0
      || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))
      || (value.actor !== undefined && (typeof value.actor !== 'string' || !GITHUB_USERNAME_PATTERN.test(value.actor)))
      || (value.cause !== undefined && !validCause(value.cause))
      || (value.previous !== undefined && (!Array.isArray(value.previous) || value.previous.length > 31))) return null
    const previous: ResolveRecovery[] = []
    if (Array.isArray(value.previous)) {
      for (const entry of value.previous) {
        const item = objectValue(entry, 'previous resolve recovery')
        if (typeof item.nativeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item.nativeId)
          || typeof item.code !== 'string' || !item.code || item.previous !== undefined
          || !Number.isFinite(item.nextRetryAtMs) || Number(item.nextRetryAtMs) < 0 || Number(item.nextRetryAtMs) > 8.64e15
          || item.sideEffects !== 'uncertain' || typeof item.head !== 'string' || !SHA_PATTERN.test(item.head)
          || !Number.isSafeInteger(item.unresolvedBefore) || Number(item.unresolvedBefore) < 0
          || typeof item.at !== 'string' || !Number.isFinite(Date.parse(item.at))
          || (item.actor !== undefined && (typeof item.actor !== 'string' || !GITHUB_USERNAME_PATTERN.test(item.actor)))
          || (item.cause !== undefined && !validCause(item.cause))) return null
        previous.push({ nativeId: item.nativeId, code: item.code, nextRetryAtMs: Number(item.nextRetryAtMs),
          sideEffects: 'uncertain', head: item.head, unresolvedBefore: Number(item.unresolvedBefore), at: item.at,
          ...(typeof item.actor === 'string' ? { actor: item.actor } : {}),
          ...(typeof item.cause === 'string' ? { cause: item.cause } : {}) })
      }
    }
    return {
      nativeId: value.nativeId,
      code: value.code,
      nextRetryAtMs: Number(value.nextRetryAtMs),
      sideEffects: value.sideEffects,
      head: value.head,
      unresolvedBefore: Number(value.unresolvedBefore),
      at: value.at,
      ...(typeof value.actor === 'string' ? { actor: value.actor } : {}),
      ...(typeof value.cause === 'string' ? { cause: value.cause } : {}),
      ...(previous.length ? { previous } : {}),
    }
  } catch {
    return null
  }
}

function clearResolveRecovery(checkTarget: string): void {
  setMeta(resolveRecoveryKey(checkTarget), '')
}

function resolveRecoveryAttempts(pending: ResolveRecovery): ResolveRecovery[] {
  const { previous, ...latest } = pending
  return [...(previous ?? []), latest]
}

function archiveResolveRecovery(checkTarget: string, pending: ResolveRecovery, disposition: 'completed' | 'superseded', head: string): void {
  const at = new Date().toISOString()
  const receipt = { ...pending, disposition: pending.sideEffects === 'none' ? 'failed' : disposition,
    targetDisposition: disposition, observedHead: head, observedAt: at }
  // This native receipt is durable before the optional observer is notified.
  const stored = cachedStatement(db, "UPDATE behavior_runs SET note = ? WHERE id = ? AND behavior = 'resolve-unblocking'")
    .run(JSON.stringify({ target: checkTarget, ...receipt }), pending.nativeId)
  // Legacy releases used unrelated run/admission IDs. Do not invent their
  // correlation; retain their exact native receipt when no run row matches.
  if (!stored.changes) setMeta(`${resolveRecoveryKey(checkTarget)}:receipt:${pending.nativeId}`, JSON.stringify(receipt))
  if (pending.sideEffects === 'uncertain') captureBehaviorOutcome({ nativeId: pending.nativeId,
    state: disposition, activity: disposition === 'completed' ? 'settled' : 'unknown', stateSource: 'native',
    outcome: disposition === 'completed' ? 'no_op' : 'superseded', head,
    ...(disposition === 'completed' ? { completedAt: at } : {}) })
}

// A direct CLI supersession settles its own firing inside
// resolveNonblockingIfReady, which already captured the superseded outcome.
// Persist the receipt only: the original head/actor/correlation (and any
// failure cause) must survive alongside the observed head, without a second
// ledger outcome and without authorizing a replay from the changed head.
// The attempt is the single firing being settled, never the whole chain.
function retainResolveSupersededReceipt(checkTarget: string, attempt: ResolveRecovery, observedHead: string): void {
  const single: ResolveRecovery = { nativeId: attempt.nativeId, code: attempt.code,
    nextRetryAtMs: attempt.nextRetryAtMs, sideEffects: attempt.sideEffects, head: attempt.head,
    unresolvedBefore: attempt.unresolvedBefore, at: attempt.at,
    ...(attempt.actor !== undefined ? { actor: attempt.actor } : {}),
    ...(attempt.cause !== undefined ? { cause: attempt.cause } : {}) }
  const at = new Date().toISOString()
  const receipt = { ...single, disposition: 'superseded', targetDisposition: 'superseded' as const,
    observedHead, observedAt: at }
  const stored = cachedStatement(db, "UPDATE behavior_runs SET note = ? WHERE id = ? AND behavior = 'resolve-unblocking'")
    .run(JSON.stringify({ target: checkTarget, ...receipt }), single.nativeId)
  if (!stored.changes) setMeta(`${resolveRecoveryKey(checkTarget)}:receipt:${single.nativeId}`, JSON.stringify(receipt))
}

async function retireClosedResolveRecoveries(open: ReadonlySet<string>): Promise<void> {
  const prefix = scopedMetaKey(RESOLVE_RECOVERY_PREFIX)
  const rows = (cachedStatement(db,
    "SELECT key FROM meta WHERE key >= ? AND key < ? AND value <> ''",
  ).all(...prefixRange(prefix)) as Array<{ key: string }>).filter((row) => {
    const match = /^([^#]+)#([1-9][0-9]*):check$/.exec(row.key.slice(prefix.length))
    return match && !open.has(`${match[1]}#${match[2]}`)
  }).sort((a, b) => a.key.localeCompare(b.key))
  const cursor = getMeta('behavior_resolve_unblocking_recovery_cursor') ?? ''
  const next = rows.find((row) => row.key.localeCompare(cursor) > 0) ?? rows[0]
  // Reuse this resolver pass's reader and deadline, after ordinary work.
  // One retained target per pass prevents recovery from blocking the queue.
  for (const row of next ? [next] : []) {
    setMeta('behavior_resolve_unblocking_recovery_cursor', row.key)
    const target = row.key.slice(prefix.length)
    const match = /^([^#]+)#([1-9][0-9]*):check$/.exec(target)
    if (!match || open.has(`${match[1]}#${match[2]}`) || behaviorAborted()) continue
    const pending = readResolveRecovery(target)
    if (!pending || pending.nextRetryAtMs > Date.now()) continue
    try {
      const actor = pending.actor ?? agentAccount()
      if (!actor || readRepoAccessHold(match[1]!, actor)) continue
      const activity = await checkReviewActivity(match[1]!, Number(match[2]), actor, '1970-01-01T00:00:00Z')
      if (activity.state !== 'CLOSED' && activity.state !== 'MERGED') continue
      for (const attempt of resolveRecoveryAttempts(pending)) archiveResolveRecovery(target, attempt, 'superseded', activity.headSha)
      clearResolveRecovery(target)
      clearBehaviorFailureKeepHold('resolve-unblocking', target)
    } catch (error) {
      console.error(`[behaviors] retained resolve lifecycle remains unreadable for ${target}:`, error)
    }
  }
}

// An admitted invocation failed: settle its firing (terminal when Caller
// proves nothing was resolved, held while the resolved state is uncertain)
// and persist the recovery a later read reconciles. Returns the direct-run
// note, or null when nothing was admitted.
function retainResolveRecoveryFailure(checkTarget: string, detail: ResolveAttemptDetail, headSha: string,
  unresolvedBefore: number, recordedAtMs: number, cause: unknown): string | null {
  if (!detail.nativeId || !detail.sideEffects) return null
  const at = new Date().toISOString()
  const admitted = readResolveRecovery(checkTarget)
  const attempts = admitted ? resolveRecoveryAttempts(admitted) : []
  const ownIndex = attempts.findIndex((attempt) => attempt.nativeId === detail.nativeId)
  if (ownIndex < 0) {
    // A later native settlement owns the target now. Preserve its receipt
    // when the old process finally reports failure; never rearm its pointer.
    const row = cachedStatement(db, 'SELECT note FROM behavior_runs WHERE id = ?').get(detail.nativeId) as { note: string | null } | undefined
    const receipt = getMeta(`${resolveRecoveryKey(checkTarget)}:receipt:${detail.nativeId}`) ?? row?.note
    if (receipt?.startsWith('{')) {
      const settled = objectValue(parseJson(receipt, 'settled resolution receipt'), 'settled resolution receipt')
      if (settled.nativeId === detail.nativeId && ['completed', 'superseded', 'failed'].includes(String(settled.disposition))) {
        return JSON.stringify({ ...settled, lateFailure: { at, error: behaviorErrorMessage(cause), sideEffects: detail.sideEffects } })
      }
    }
    throw new Error(`admitted resolution receipt is missing for ${checkTarget} / ${detail.nativeId}`)
  }
  const failure = readBehaviorFailure('resolve-unblocking', checkTarget)
  const current = admitted?.nativeId === detail.nativeId && failure && failure.lastFailureAtMs >= recordedAtMs ? failure : null
  const causeMessage = current?.error ?? behaviorErrorMessage(cause)
  const code = current?.diagnostic?.code ?? classifyBehaviorDiagnostic(causeMessage).code
  const retryAt = current?.nextRetryAtMs ?? Math.min(Math.max(
    rateLimitRetryAtMs(behaviorFailureEvidence(cause), recordedAtMs) ?? recordedAtMs + BEHAVIOR_RETRY_BASE_MS,
    recordedAtMs + BEHAVIOR_RETRY_BASE_MS), recordedAtMs + BEHAVIOR_RETRY_MAX_MS)
  attempts[ownIndex] = {
    nativeId: detail.nativeId, code, nextRetryAtMs: retryAt, sideEffects: detail.sideEffects,
    head: headSha, unresolvedBefore, at, actor: detail.actor, cause: causeMessage,
  }
  const latest = attempts.pop()!
  const previous = attempts.filter((attempt) => attempt.sideEffects === 'uncertain')
  setMeta(resolveRecoveryKey(checkTarget), JSON.stringify({ ...latest, ...(previous.length ? { previous } : {}) }))
  if (detail.sideEffects === 'none') {
    captureBehaviorOutcome({ nativeId: detail.nativeId, state: 'failed', activity: 'settled',
      stateSource: 'native', completedAt: at })
  } else {
    captureBehaviorOutcome({ nativeId: detail.nativeId, state: 'held', activity: 'unknown', stateSource: 'native' })
  }
  return `target=${checkTarget} native=${detail.nativeId} actor=${detail.actor} head=${headSha} code=${code} retry=${new Date(retryAt).toISOString()} side_effects=${detail.sideEffects} cause=${causeMessage}`
}

// Authoritative evidence proves nothing remains to resolve: settle a
// retained uncertain firing as recovered without invoking the mutation.
function settleResolveRecoveryEndState(checkTarget: string, headSha: string): void {
  const pending = readResolveRecovery(checkTarget)
  if (!pending) return
  for (const attempt of resolveRecoveryAttempts(pending)) archiveResolveRecovery(checkTarget, attempt,
    attempt.head === headSha && attempt.code !== 'admitted' ? 'completed' : 'superseded', headSha)
  clearResolveRecovery(checkTarget)
}

// Retire only the invocation whose result was verified, retaining earlier
// uncertain writes even when the newer invocation failed or was ineligible.
function retireResolveRecoveryAttempt(checkTarget: string, nativeId: string): void {
  const pending = readResolveRecovery(checkTarget)
  if (!pending) return
  const remaining = resolveRecoveryAttempts(pending).filter((attempt) => attempt.nativeId !== nativeId)
  const latest = remaining.pop()
  if (latest) setMeta(resolveRecoveryKey(checkTarget), JSON.stringify({ ...latest, ...(remaining.length ? { previous: remaining } : {}) }))
  else clearResolveRecovery(checkTarget)
}

function discardResolveRun(runId: string, checkTarget: string): void {
  const row = cachedStatement(db, 'SELECT note FROM behavior_runs WHERE id = ?').get(runId) as { note: string | null } | undefined
  if (row?.note?.startsWith('{')) {
    const receipt = objectValue(parseJson(row.note, 'resolution run receipt'), 'resolution run receipt')
    if (receipt.nativeId === runId && ['completed', 'superseded', 'failed'].includes(String(receipt.disposition))) {
      setMeta(`${resolveRecoveryKey(checkTarget)}:receipt:${runId}`, row.note)
    }
  }
  discardDirectBehaviorRun(runId)
}

// A retained uncertain record turns an ineligible read into a user-action
// disposition instead of a silent clear: the earlier failure's side effects
// are still unknown, so the target keeps a visible held row (and its
// recovery) until a person acts. Returns false when no uncertain record
// stands and the caller should handle the target normally.
function retainResolveRecoveryUserAction(checkTarget: string, reason: string): boolean {
  const pending = readResolveRecovery(checkTarget)
  if (!pending) return false
  if (!resolveRecoveryAttempts(pending).some((attempt) => attempt.sideEffects === 'uncertain')) { clearResolveRecovery(checkTarget); return false }
  recordBehaviorFailure('resolve-unblocking', 'worker',
    `${reason}; earlier ${pending.code} failure left conversation state uncertain`,
    checkTarget, { held: true })
  return true
}

// The expected head comes from the pre-check's observed activity, not a
// separate lookup: the primitive revalidates it against a fresh read at
// execution time and reports superseded when the head already moved.
async function resolveNonblockingIfReady(pr: DatastorePr, expectedHead: string, reviewer: string, nativeId: string, detail: ResolveAttemptDetail): Promise<ResolveResult | null> {
  const { repo, number } = pr
  const accounts = prAccounts()
  const [owner, name] = repo.split('/', 2)
  if (!owner || !name || !Number.isSafeInteger(number) || number < 1) {
    throw new Error(`invalid GitHub PR identity: ${repo}#${number}`)
  }
  const cwd = join(GH_INTERFACE_CWD_ROOT, owner, name)
  await mkdir(cwd, { recursive: true })
  const reviewEnvironment = await automatedReviewEnvironment(repo, number, reviewer, accounts)
  // Final admission before the mutation: a pause landing during the awaits
  // above must still hold this resolve.
  if (!isRunnable('resolve-unblocking') || behaviorAborted() || !prAccountsMatch(accounts) || !stillEligible('resolve-unblocking', pr, reviewer)) return null
  // The caller passes the behavior_runs row id, so the durable run and the
  // ledger firing share one stable correlation key like the other directs.
  const checkTarget = `${repo}#${number}:check`
  const pending = readResolveRecovery(checkTarget)
  if (!pending && getMeta(resolveRecoveryKey(checkTarget))) throw new Error(`retained resolution recovery is malformed for ${checkTarget}`)
  const previous = pending ? resolveRecoveryAttempts(pending).filter((attempt) => attempt.sideEffects === 'uncertain') : []
  if (previous.length >= 32) throw new Error(`resolution recovery needs reconciliation before another admission for ${checkTarget}`)
  const at = new Date().toISOString()
  const admitted: ResolveRecovery = { nativeId, code: 'admitted', nextRetryAtMs: Date.now() + BEHAVIOR_RETRY_BASE_MS,
    sideEffects: 'uncertain', head: expectedHead, unresolvedBefore: detail.unresolvedBefore, at, actor: reviewer,
    ...(previous.length ? { previous } : {}) }
  db.transaction(() => {
    setMeta(resolveRecoveryKey(checkTarget), JSON.stringify(admitted))
    cachedStatement(db, "UPDATE behavior_runs SET note = ? WHERE id = ? AND behavior = 'resolve-unblocking'")
      .run(JSON.stringify({ target: checkTarget, ...admitted }), nativeId)
  })()
  detail.nativeId = nativeId
  detail.sideEffects = 'uncertain'
  detail.actor = reviewer
  captureBehaviorAdmission({ admissionKey: nativeId, nativeId, behavior: 'resolve-unblocking',
    source: 'poise:resolve-unblocking', owner: currentOrganization()?.login ?? null,
    actor: reviewer, repository: repo, number, head: expectedHead, startedAt: new Date().toISOString() })
  try {
  return await withNoticeDiagnosticIdentity({ correlationId: nativeId, behavior: 'resolve-unblocking',
    repository: repo, target: `${repo}#${number}`, account: reviewer }, async () => {
  detail.phase = 'command'
  const { stdout } = await runFile(
    GH_INTERFACE,
    [
      '--resolve-nonblocking-conversations-if-ready',
      `#${number}`,
      '--username',
      reviewer,
      '--expected-head',
      expectedHead,
      '--token-user',
      reviewer,
    ],
    { cwd, timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, signal: behaviorSignal(),
      env: reviewEnvironment, reportFailure: false },
  )
  detail.phase = 'validation'
  const data = objectValue(
    parseJson(stdout, 'github-interface --resolve-nonblocking-conversations-if-ready'),
    'github-interface --resolve-nonblocking-conversations-if-ready',
  )
  const headSha = String(data.head_sha || '').toLowerCase()
  if (data.outcome === 'superseded') {
    const currentHeadSha = String(data.current_head_sha || '').toLowerCase()
    if (data.action !== 'resolved_nonblocking_conversations_if_ready'
      || data.repository !== repo
      || data.pull_number !== number
      || headSha !== expectedHead
      || !SHA_PATTERN.test(currentHeadSha)
      || currentHeadSha === expectedHead) {
      throw new Error('github-interface resolution returned malformed supersession')
    }
    detail.phase = 'bookkeeping'
    captureBehaviorOutcome({ nativeId, state: 'superseded', activity: 'settled', stateSource: 'native',
      outcome: 'superseded', head: currentHeadSha, completedAt: new Date().toISOString() })
    return {
      ready_except_conversations: false,
      headSha: currentHeadSha,
      resolved_count: 0,
      unresolved_count: 0,
      blockers: [],
      superseded: true,
    }
  }
  const resolvedCount = safeInteger(data.resolved_count, 'resolve resolved_count')
  const unresolvedCount = safeInteger(data.unresolved_count, 'resolve unresolved_count')
  if (!Array.isArray(data.blockers)
    || data.blockers.some((value) => typeof value !== 'string')) {
    throw new Error('github-interface resolution returned malformed blockers')
  }
  if (data.action !== 'resolved_nonblocking_conversations_if_ready'
    || data.repository !== repo
    || data.pull_number !== number
    || headSha !== expectedHead
    || typeof data.ready_except_conversations !== 'boolean'
    || typeof data.reviewer_approved_current_head !== 'boolean'
    || typeof data.changes_requested !== 'boolean'
    || typeof data.statuses_green !== 'boolean'
    || typeof data.checks_green !== 'boolean'
    || typeof data.checks_present !== 'boolean'
    || !Array.isArray(data.conversations)
    || data.conversations.length !== resolvedCount
    || (resolvedCount > 0
      && (data.ready_except_conversations !== true
        || data.reviewer_approved_current_head !== true
        || data.changes_requested !== false
        || data.statuses_green !== true
        || data.checks_green !== true
        || (data.checks_present !== true && (data.checks_not_required !== true || data.blockers.length !== 0))
        || unresolvedCount !== 0))) {
    throw new Error('github-interface resolution returned malformed or unsafe state')
  }
  detail.phase = 'bookkeeping'
  captureBehaviorOutcome({ nativeId, state: 'completed', activity: 'settled', stateSource: 'native',
    outcome: resolvedCount > 0 ? 'resolved' : unresolvedCount > 0 ? 'waiting' : 'no_op', head: headSha,
    completedAt: new Date().toISOString() })
  return {
    ready_except_conversations: data.ready_except_conversations,
    headSha,
    resolved_count: resolvedCount,
    unresolved_count: unresolvedCount,
    blockers: data.blockers.map(String),
    superseded: false,
  }
  })
  } catch (error) {
    // The tick settles the firing once it records the failure: a proven
    // no-action failure closes it, an uncertain one retains recovery.
    detail.sideEffects = resolveFailureSideEffects(error)
    throw error
  }
}

async function tickResolveUnblocking(): Promise<void> {
  if (!isEnabled('resolve-unblocking')) return
  const author = getMeta('me') || ''
  if (!author) return
  if (isPaused('resolve-unblocking')) return
  try {
    const prs = await listEligiblePrs('resolve-unblocking', author)
    // The change gate leaves a PR with nothing to resolve unread until it
    // changes. Snapshots are taken before the reads, so a webhook that lands
    // during one opens the gate again.
    const snapshots = new Map<string, CheckSnapshot>()
    const park = (pr: DatastorePr) => {
      if (!behaviorAborted()) recordCheck('resolve-unblocking', pr, snapshots.get(`${pr.repo}#${pr.number}`)!)
    }
    const ordered = orderByCursor(prs, 'behavior_resolve_unblocking_cursor').filter((pr) => {
      const key = `${pr.repo}#${pr.number}`
      const checkTarget = `${key}:check`
      if (!behaviorRetryDue('resolve-unblocking', checkTarget)) return false
      const snapshot = { reviewer: configuredReviewer(pr.author), webhook: latestPullWebhookSequence(pr.repo, pr.number) }
      snapshots.set(key, snapshot)
      return readBehaviorFailure('resolve-unblocking', checkTarget) !== null
        || readResolveRecovery(checkTarget) !== null
        || !checkFresh('resolve-unblocking', pr, snapshot)
    })
    // A read cannot resolve anything. One batched pre-check per chunk finds
    // the PRs with unresolved conversations, so only those occupy the
    // mutation lock — and each chunk resolves before the next is read, so a
    // sweep cut short still resolves what it prepared.
    for (const { reviewer, batch } of reviewBatches(ordered, PR_READ_BATCH_SIZE)) {
      if (!isEnabled('resolve-unblocking') || behaviorAborted()) return
      const last = batch[batch.length - 1]!
      setMeta('behavior_resolve_unblocking_cursor', `${last.repo}#${last.number}`)
      let records: BatchRead<ReviewActivityResult>[]
      try {
        records = await readReviewActivityBatch(
          batch.map((pr) => ({ pr, since: '1970-01-01T00:00:00Z' })), reviewer)
      } catch (err) {
        if (behaviorAborted()) return
        console.error('[behaviors] resolve-unblocking batch check failed:', err)
        for (const pr of batch) {
          // One error for the whole batch: unattributable to any repository.
          recordBehaviorFailure('resolve-unblocking', 'operation', err, `${pr.repo}#${pr.number}:check`, { hold: false })
        }
        continue
      }
      const actionable: { pr: DatastorePr, headSha: string, unresolvedBefore: number }[] = []
      for (const { pr, result, error } of records) {
        const key = `${pr.repo}#${pr.number}`
        const checkTarget = `${key}:check`
        setMeta('behavior_resolve_unblocking_cursor', key)
        if (error !== null) {
          console.error(`[behaviors] resolve-unblocking failed for ${pr.repo}#${pr.number}:`, error)
          recordBehaviorFailure('resolve-unblocking', 'operation', error, checkTarget, { actingAccount: reviewer })
          continue
        }
        const activity = result!
        if (activity.state === 'CLOSED' || activity.state === 'MERGED') {
          const pending = readResolveRecovery(checkTarget)
          if (pending) {
            for (const attempt of resolveRecoveryAttempts(pending)) archiveResolveRecovery(checkTarget, attempt, 'superseded', activity.headSha)
            clearResolveRecovery(checkTarget)
          }
          clearBehaviorFailureKeepHold('resolve-unblocking', checkTarget)
          continue
        }
        if (activity.state !== 'OPEN' || activity.draft) {
          if (!retainResolveRecoveryUserAction(checkTarget, activity.draft ? 'pull request is draft' : 'pull request lifecycle is unknown')) {
            if (!behaviorAborted()) clearBehaviorFailure('resolve-unblocking', checkTarget, reviewer)
            if (activity.draft) park(pr)
          }
          continue
        }
        if (activity.unresolvedConversationCount === 0) {
          // Fresh evidence settles a retained firing by reading alone: the
          // mutation never runs merely to clear the diagnostic.
          settleResolveRecoveryEndState(checkTarget, activity.headSha)
          if (!behaviorAborted()) clearBehaviorFailure('resolve-unblocking', checkTarget, reviewer)
          park(pr)
          continue
        }
        // The resolve CLI re-verifies this gate itself and costs 3 core
        // REST calls plus a head lookup per run: skip the doomed call when
        // the approval blockers already fail on the activity in hand (#488).
        if (activity.reviewerLatestState !== 'APPROVED'
          || activity.reviewerLatestCommit !== activity.headSha
          || activity.activeChangeRequestAuthors.length > 0) {
          const reason = activity.activeChangeRequestAuthors.length > 0
            ? `changes requested by ${activity.activeChangeRequestAuthors.join(', ')} must be addressed before automatic resolution`
            : 'reviewer has not approved the current head'
          if (!retainResolveRecoveryUserAction(checkTarget, reason)) {
            if (!behaviorAborted()) clearBehaviorFailure('resolve-unblocking', checkTarget, reviewer)
            park(pr)
          }
          continue
        }
        try { await requireOwnedHumanReviews(pr, reviewer, activity) }
        catch (error) {
          if (!retainResolveRecoveryUserAction(checkTarget, error instanceof Error ? error.message : String(error))) {
            recordBehaviorFailure('resolve-unblocking', 'operation', error, checkTarget, { actingAccount: reviewer })
          }
          continue
        }
        actionable.push({ pr, headSha: activity.headSha, unresolvedBefore: activity.unresolvedConversationCount })
      }
      for (const { pr, headSha, unresolvedBefore } of actionable) {
        if (!isEnabled('resolve-unblocking') || behaviorAborted()) return
        const key = `${pr.repo}#${pr.number}`
        // Reads finish before mutations start; resume beyond the last actual
        // attempt when a slow resolve exhausts the remainder of this sweep.
        setMeta('behavior_resolve_unblocking_cursor', key)
        const checkTarget = `${key}:check`
        const pending = readResolveRecovery(checkTarget)
        if (pending && pending.nextRetryAtMs > Date.now()) continue
        let checked = false
        let operationId: string | null = null
        let runId: string | null = null
        let runNote: string | null = null
        const detail: ResolveAttemptDetail = { unresolvedBefore }
        try {
          operationId = claimPrOperationOwned(key, PR_OPERATION_EVALUATION_LEASE_MS)
          if (!operationId) continue
          // This CLI performs the mutation itself. The synchronous checks
          // immediately before invocation prevent a disabled or paused
          // behavior, or one whose repository was just skipped, from
          // starting another resolve.
          if (!isRunnable('resolve-unblocking') || !stillEligible('resolve-unblocking', pr, reviewer)) continue
          runId = startDirectBehaviorRun('resolve-unblocking')
          const result = await resolveNonblockingIfReady(pr, headSha, reviewer, runId, detail)
          if (!result) { discardDirectBehaviorRun(runId); runId = null; continue }
          // Idle polls stay out of the run ledger; their firing keeps the
          // no-op disposition. Retained rows are actual resolutions.
          if (result.resolved_count > 0) finishDirectBehaviorRun(runId, true, 'resolved')
          else discardResolveRun(runId, checkTarget)
          runId = null
          // A late result only proves its own invocation. Check ownership
          // and settle older receipts atomically with the current pointer.
          db.transaction(() => {
            const pendingBefore = readResolveRecovery(checkTarget)
            const current = pendingBefore?.nativeId === detail.nativeId
            if (result.superseded) {
              // A late superseded response settles only its own firing, even
              // when a newer attempt already owns the recovery pointer. Find
              // its admitted evidence in the chain; when the pointer already
              // moved on, rebuild the receipt from this invocation's pinned
              // head/actor/correlation rather than dropping them.
              const known = pendingBefore
                ? resolveRecoveryAttempts(pendingBefore).find((attempt) => attempt.nativeId === detail.nativeId)
                : undefined
              const attempt: ResolveRecovery = known ?? { nativeId: detail.nativeId!, code: 'admitted',
                nextRetryAtMs: Date.now() + BEHAVIOR_RETRY_BASE_MS, sideEffects: 'uncertain',
                head: headSha, unresolvedBefore, at: new Date().toISOString(), actor: reviewer }
              retainResolveSupersededReceipt(checkTarget, attempt, result.headSha)
            }
            retireResolveRecoveryAttempt(checkTarget, detail.nativeId!)
            if (current && !result.superseded && result.unresolved_count === 0) settleResolveRecoveryEndState(checkTarget, result.headSha)
            checked = current && readResolveRecovery(checkTarget) === null
            if (current && !checked) retainResolveRecoveryUserAction(checkTarget, 'earlier resolution remains unverified after the current invocation')
          })()
          if (result.superseded) {
            console.log(`[behaviors] resolve-unblocking superseded on ${pr.repo}#${pr.number} by head ${result.headSha}`)
          } else if (result.resolved_count > 0) {
            console.log(`[behaviors] resolve-unblocking cleared ${result.resolved_count} convo(s) on ${key}`)
            // github-interface doesn't write a log row for this call, so
            // unlike pr_review / pr_approve there's no agent-interface
            // surface to derive "last triggered" from. Persist it here:
            // a meta row that setMeta overwrites, so the Behaviors view
            // shows the most recent real resolve instead of a dash.
            setMeta(RESOLVE_LAST_FIRED_KEY, JSON.stringify({
              at: new Date().toISOString(),
              target: key,
            }))
          } else if (result.unresolved_count > 0) {
            console.log(
              `[behaviors] resolve-unblocking waiting on ${key}: ${result.blockers.join(', ')}`,
            )
          }
        } catch (err) {
          checked = false
          const recordedAtMs = Date.now()
          let recovery: ResolveRecovery | undefined
          let safeRetry = false
          try {
            try {
              if (!behaviorAborted() && (!detail.nativeId || readResolveRecovery(checkTarget)?.nativeId === detail.nativeId)) {
                recordBehaviorFailure('resolve-unblocking', 'operation', err, checkTarget, { actingAccount: reviewer })
              }
            } finally {
              runNote = retainResolveRecoveryFailure(checkTarget, detail, headSha, unresolvedBefore, recordedAtMs, err)
            }
            const pending = readResolveRecovery(checkTarget)
            recovery = pending ? resolveRecoveryAttempts(pending).find((attempt) => attempt.nativeId === detail.nativeId) : undefined
            const result = err as { code?: unknown; killed?: unknown } | null
            safeRetry = detail.phase === 'command' && recovery?.sideEffects === 'none'
              && typeof result?.code === 'number' && result.code !== 0 && result.killed !== true
              && !isTimeoutCause(behaviorFailureEvidence(err))
              && ['rate_limit', 'upstream_unavailable', 'network_interruption'].includes(recovery.code)
              && recovery.nextRetryAtMs > recordedAtMs && isRunnable('resolve-unblocking') && !behaviorAborted()
          } finally {
            // Bookkeeping and cancellation must not erase the original command result.
            if (!(err instanceof BehaviorLogFeedError)) diagnosticFailure('github-interface.resolve-nonblocking-conversations-if-ready', err, {
              behavior: 'resolve-unblocking', repository: pr.repo, target: key, account: reviewer,
              correlationId: detail.nativeId ?? diagnosticIdentity(err)?.correlationId,
              primitive: 'resolve-nonblocking-conversations-if-ready', nativeId: detail.nativeId ?? null,
              phase: detail.phase ?? 'preflight', timeoutMs: 30_000, sideEffects: detail.sideEffects ?? null,
              recovery: recovery ? { code: recovery.code, nextRetryAtMs: recovery.nextRetryAtMs, sideEffects: recovery.sideEffects } : null,
              safeRetry,
            }, { level: safeRetry ? 'warning' : 'error' })
          }
          if (behaviorAborted()) return
        } finally {
          if (runId) finishDirectBehaviorRun(runId, false, null, runNote ?? undefined)
          if (checked && !behaviorAborted()) clearBehaviorFailure('resolve-unblocking', checkTarget, reviewer)
          if (operationId) releasePrOperationOwned(operationId)
        }
      }
    }
    await retireClosedResolveRecoveries(new Set(prs.map((pr) => `${pr.repo}#${pr.number}`)))
  } catch (err) {
    if (!staleDatastoreFailure(err)) console.error('[behaviors] resolve-unblocking tick failed:', err)
    throw err
  }
}

const MERGE_LAST_FIRED_KEY = 'behavior_merge_prs_last_fired'

export function getMergePrsLastFired(): { at: string, target: string } | null {
  if (behaviorOrganization.getStore() === undefined) {
    const events = readyOrganizations().map((org) => behaviorOrganization.run(org, getMergePrsLastFired))
      .filter((event): event is { at: string, target: string } => event !== null)
    return events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null
  }
  const raw = getMeta(MERGE_LAST_FIRED_KEY)
  if (raw === null) return null
  try {
    const event = objectValue(parseJson(raw, MERGE_LAST_FIRED_KEY), MERGE_LAST_FIRED_KEY)
    if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at)) || typeof event.target !== 'string') {
      throw new Error('merge-prs last triggered is malformed')
    }
    return { at: event.at, target: event.target }
  } catch (error) {
    console.error('[behaviors] merge-prs last triggered could not be read:', error)
    return null
  }
}

export const MERGE_CANDIDATE_BATCH_SIZE = 50

interface MergeCandidate {
  actor: string
  pr: DatastorePr
  ready: boolean
  behind: boolean
  head: string | null
  author: string | null
  approvedAt: string | null
  queueEntryId: string | null
  error: string | null
  rollupState: string | null
  reviewDecision: string | null
  mergeStateStatus: string | null
  unresolvedThreads: number | null
  threadsComplete: boolean | null
  queueEnabled: boolean | null
}

// Last merge-candidate reading per pull request, cached by the existing
// merge-prs tick for the per-PR status projection: no new GitHub read.
// Best-effort and bounded; a missing or stale entry reads as unknown.
export interface CachedMergeCandidate {
  head: string | null
  ready: boolean
  behind: boolean
  author: string | null
  approvedAt: string | null
  queueEntryId: string | null
  rollupState: string | null
  reviewDecision: string | null
  mergeStateStatus: string | null
  unresolvedThreads: number | null
  threadsComplete: boolean | null
  queueEnabled: boolean | null
  error: string | null
  /** When this process read it, ISO. */
  at: string
}

const mergeCandidateCache = new Map<string, CachedMergeCandidate>()
const MERGE_CANDIDATE_CACHE_MAX = 2000
/** A reading older than this no longer describes the pull request. */
export const MERGE_CANDIDATE_CACHE_STALE_MS = 5 * 60_000

function cacheMergeCandidate(repo: string, number: number, candidate: Omit<CachedMergeCandidate, 'at'>): void {
  if (mergeCandidateCache.size >= MERGE_CANDIDATE_CACHE_MAX) {
    const oldest = mergeCandidateCache.keys().next()
    if (!oldest.done) mergeCandidateCache.delete(oldest.value)
  }
  mergeCandidateCache.set(`${repo.toLowerCase()}#${number}`, { ...candidate, at: new Date().toISOString() })
}

export function getCachedMergeCandidate(repo: string, number: number): CachedMergeCandidate | null {
  return mergeCandidateCache.get(`${repo.toLowerCase()}#${number}`) ?? null
}

/** Test-only: drop cached merge-candidate readings. */
export function resetMergeCandidateCache(): void {
  mergeCandidateCache.clear()
}

/** Test-only: seed one cached merge-candidate reading. */
export function seedMergeCandidateCache(repo: string, number: number,
  candidate: Omit<CachedMergeCandidate, 'at'> & { at?: string }): void {
  mergeCandidateCache.set(`${repo.toLowerCase()}#${number}`,
    { ...candidate, at: candidate.at ?? new Date().toISOString() })
}

async function readMergeCandidates(prs: DatastorePr[], actor: string): Promise<MergeCandidate[]> {
  const { stdout } = await runFile(GH_INTERFACE, [
    '--merge-candidates', '--requests-json', JSON.stringify(prs.map((pr) => ({ repository: pr.repo, number: pr.number }))),
    '--token-user', actor,
  ], { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, signal: behaviorSignal() })
  const result = objectValue(parseJson(stdout, 'github-interface --merge-candidates'), 'merge candidates')
  if (result.action !== 'merge_candidates' || typeof result.actor !== 'string'
    || result.actor.toLowerCase() !== actor.toLowerCase()
    || !Number.isSafeInteger(result.graphql_cost) || Number(result.graphql_cost) < 1
    || !Array.isArray(result.records)) {
    throw new Error('github-interface --merge-candidates returned malformed batch evidence')
  }
  const recordFor = prBatchRecords(result.records, 'number')
  return prs.map(pr => {
    try {
      const record = recordFor(pr)
      // The status-projection fields are absent from older Callers; absent
      // reads as unknown, never as a malformed batch.
      const rollupState = record.rollup_state ?? null
      const reviewDecision = record.review_decision ?? null
      const mergeStateStatus = record.merge_state_status ?? null
      const unresolvedThreads = record.unresolved_threads ?? null
      const threadsComplete = record.threads_complete ?? null
      const queueEnabled = record.queue_enabled ?? null
      if (typeof record.ready !== 'boolean'
        || typeof record.behind !== 'boolean'
        || !(record.head_sha === null || (typeof record.head_sha === 'string' && SHA_PATTERN.test(record.head_sha)))
        || !(record.author === null || typeof record.author === 'string')
        || !(record.approved_at === null || (typeof record.approved_at === 'string' && Number.isFinite(Date.parse(record.approved_at))))
        || !(record.queue_entry_id === null || (typeof record.queue_entry_id === 'string' && record.queue_entry_id.length > 0))
        || !(record.error === null || (typeof record.error === 'string' && record.error.length > 0))
        || !(rollupState === null || typeof rollupState === 'string')
        || !(reviewDecision === null || typeof reviewDecision === 'string')
        || !(mergeStateStatus === null || typeof mergeStateStatus === 'string')
        || !(unresolvedThreads === null || (Number.isSafeInteger(unresolvedThreads) && (unresolvedThreads as number) >= 0))
        || !(threadsComplete === null || typeof threadsComplete === 'boolean')
        || !(queueEnabled === null || typeof queueEnabled === 'boolean')
        || (record.ready && (record.head_sha === null || !record.author || record.error !== null))
        || (record.behind && (record.ready || record.head_sha === null || !record.author || record.error !== null))) {
        throw new Error('github-interface --merge-candidates returned malformed candidate evidence')
      }
      const candidate = { pr, actor, ready: record.ready, behind: record.behind, head: record.head_sha as string | null,
        author: record.author as string | null, approvedAt: record.approved_at as string | null,
        queueEntryId: record.queue_entry_id as string | null, error: record.error as string | null,
        rollupState: rollupState as string | null, reviewDecision: reviewDecision as string | null,
        mergeStateStatus: mergeStateStatus as string | null,
        unresolvedThreads: unresolvedThreads as number | null, threadsComplete: threadsComplete as boolean | null,
        queueEnabled: queueEnabled as boolean | null }
      const { pr: _pr, actor: _actor, ...cached } = candidate
      cacheMergeCandidate(pr.repo, pr.number, cached)
      return candidate
    } catch (error) {
      const candidate: MergeCandidate = { pr, actor, ready: false, behind: false, head: null, author: null,
        approvedAt: null, queueEntryId: null, error: behaviorErrorMessage(error), rollupState: null,
        reviewDecision: null, mergeStateStatus: null, unresolvedThreads: null, threadsComplete: null, queueEnabled: null }
      const { pr: _pr, actor: _actor, ...cached } = candidate
      cacheMergeCandidate(pr.repo, pr.number, cached)
      return candidate
    }
  })
}

// Oldest approval first; never-approved candidates sort last with a stable tiebreak.
function compareBehindCandidates(a: MergeCandidate, b: MergeCandidate): number {
  const aAt = a.approvedAt === null ? Number.POSITIVE_INFINITY : Date.parse(a.approvedAt)
  const bAt = b.approvedAt === null ? Number.POSITIVE_INFINITY : Date.parse(b.approvedAt)
  if (aAt !== bAt) return aAt - bAt
  return a.pr.repo.localeCompare(b.pr.repo) || a.pr.number - b.pr.number
}

// The queue entry last seen for a PR head: Poise's own `enqueued` receipt or
// an observed entry. GitHub ejects entries for routine reasons (failed
// integration CI, conflicts, manual dequeue) without changing the PR head's
// green checks, so a vanished entry must read as a rejection to retain, not
// as a fresh PR to resubmit. A new head, a manual requeue, or the merge
// itself releases the admission.
export interface MergeQueueAdmission { entryId: string, head: string, at: string }
const MERGE_QUEUE_ADMISSION_PREFIX = `${META_PREFIX}merge_prs_queue:`

function mergeQueueAdmissionKey(target: string): string {
  return `${MERGE_QUEUE_ADMISSION_PREFIX}${target}`
}

function readQueueAdmission(target: string): MergeQueueAdmission | null {
  const raw = getMeta(mergeQueueAdmissionKey(target))
  if (!raw) return null
  try {
    const value = objectValue(parseJson(raw, 'merge queue admission'), 'merge queue admission')
    if (typeof value.entryId !== 'string' || !value.entryId
      || typeof value.head !== 'string' || !SHA_PATTERN.test(value.head)
      || typeof value.at !== 'string' || !Number.isFinite(Date.parse(value.at))) return null
    return { entryId: value.entryId, head: value.head, at: value.at }
  } catch {
    return null
  }
}

function storeQueueAdmission(target: string, admission: MergeQueueAdmission): void {
  setMeta(mergeQueueAdmissionKey(target), JSON.stringify(admission))
}

function clearQueueAdmission(target: string): void {
  setMeta(mergeQueueAdmissionKey(target), '')
}

/** Merge-queue admission for one PR target, read-only for the per-PR status projection. */
export function getMergeQueueAdmission(target: string): MergeQueueAdmission | null {
  return readQueueAdmission(target)
}

function retireClosedQueueAdmissions(open: ReadonlySet<string>): void {
  const prefix = scopedMetaKey(MERGE_QUEUE_ADMISSION_PREFIX)
  const rows = cachedStatement(db,
    "SELECT key FROM meta WHERE key >= ? AND key < ? AND value <> ''",
  ).all(...prefixRange(prefix)) as Array<{ key: string }>
  for (const row of rows) {
    const target = row.key.slice(prefix.length)
    const ref = target.match(/^[^#]+#\d+/)?.[0]
    if (ref && !open.has(ref)) clearQueueAdmission(target)
  }
}

function branchUpdateFailureDiagnostic(error: unknown) {
  const failure = error as { code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown } | null
  // A last-seen stage cannot prove that a killed process never reached the PUT.
  if (failure?.code !== 1 || failure.signal != null || failure.killed === true || typeof failure.stderr !== 'string') return null
  const prefix = 'caller_diagnostic: '
  const line = failure.stderr.trim()
  if (!line.startsWith(prefix) || Buffer.byteLength(line) > 64 * 1024) return null
  try {
    const evidence = parseProcessDiagnostic(JSON.parse(line.slice(prefix.length)))
    return evidence?.operation === 'update_branch_if_behind'
      && ['read_pull', 'read_readiness', 'recheck_pull', 'update_branch'].includes(evidence.phase) ? evidence : null
  } catch {
    // Unreadable terminal evidence leaves the original process failure unknown.
    return null
  }
}

async function tickMergePrs(): Promise<void> {
  if (!isEnabled('merge-prs')) return
  const author = getMeta('me') || ''
  if (!author) return
  if (isPaused('merge-prs')) return
  const prs = await listEligiblePrs('merge-prs', author)
  const cursor = getMeta('behavior_merge_prs_cursor')
  const start = (prs.findIndex((pr) => `${pr.repo}#${pr.number}` === cursor) + 1) % Math.max(prs.length, 1)
  const ordered = [...prs.slice(start), ...prs.slice(0, start)]
  const behind: MergeCandidate[] = []
  for (const { reviewer: actor, batch } of reviewBatches(ordered, MERGE_CANDIDATE_BATCH_SIZE)) {
    if (!isEnabled('merge-prs') || behaviorAborted()) return
    // A timed-out batch must not repeatedly hide the later batches.
    const last = batch[batch.length - 1]!
    setMeta('behavior_merge_prs_cursor', `${last.repo}#${last.number}`)
    let candidates: MergeCandidate[]
    try { candidates = await readMergeCandidates(batch, actor) }
    catch (error) {
      if (behaviorAborted()) throw error
      for (const pr of batch) recordBehaviorFailure('merge-prs', 'operation', error, `${pr.repo}#${pr.number}`, { hold: false })
      continue
    }
    for (const candidate of candidates) {
      if (!isEnabled('merge-prs') || behaviorAborted()) return
      const pr = candidate.pr
      const target = `${pr.repo}#${pr.number}`
      setMeta('behavior_merge_prs_cursor', target)
      if (!stillEligible('merge-prs', pr) || !behaviorRetryDue('merge-prs', target)) continue
      if (candidate.error !== null) {
        recordBehaviorFailure('merge-prs', 'operation', candidate.error, target, { actingAccount: actor })
        continue
      }
      if (candidate.author?.toLowerCase() !== pr.author.toLowerCase()) {
        recordBehaviorFailure('merge-prs', 'operation', 'Live PR author is missing or differs from the admitted author', target, { actingAccount: actor })
        continue
      }
      if (candidate.head !== null) {
        const admission = readQueueAdmission(target)
        if (candidate.queueEntryId !== null) {
          // Already queued, by us or by someone else: never spend a lock and
          // a CLI call re-observing it. Adopt the observed entry so a later
          // disappearance reads as an ejection, not a fresh PR.
          if (!admission || admission.entryId !== candidate.queueEntryId || admission.head !== candidate.head) {
            storeQueueAdmission(target, { entryId: candidate.queueEntryId, head: candidate.head, at: new Date().toISOString() })
          }
          clearBehaviorFailure('merge-prs', target, actor)
          continue
        }
        if (admission !== null) {
          if (admission.head !== candidate.head) {
            // A new head supersedes the admission: decide fresh below.
            clearQueueAdmission(target)
          } else if (candidate.ready) {
            // The recorded entry is gone while the head is unchanged and
            // still green: integration CI rejected it or someone dequeued
            // it. Keep the rejection visible with backoff and never resubmit
            // it silently. A new head, a manual requeue, or the merge itself
            // releases this.
            recordBehaviorFailure('merge-prs', 'operation',
              `pull request #${pr.number} was removed from the merge queue without merging`, target)
            continue
          }
        }
      }
      if (!candidate.ready) {
        if (candidate.behind) {
          // A failed update keeps its failure record so retries back off like merges.
          behind.push(candidate)
          continue
        }
        // An admission keeps its rejection: the entry is still gone, the head
        // only went unready meanwhile.
        if (candidate.head === null || readQueueAdmission(target) === null) clearBehaviorFailure('merge-prs', target, actor)
        continue
      }
      const operationId = claimPrOperationOwned(target, PR_OPERATION_EVALUATION_LEASE_MS)
      if (!operationId) continue
      let runId: string | null = null
      let runNote: string | null = null
      let nativeId: string | null = null
      let phase = 'preflight'
      try {
        const expectedHead = candidate.head!
        const [owner, name] = pr.repo.split('/', 2)
        const cwd = join(GH_INTERFACE_CWD_ROOT, owner, name)
        await mkdir(cwd, { recursive: true })
        if (!isRunnable('merge-prs') || behaviorAborted() || !stillEligible('merge-prs', pr)
          || configuredReviewer(pr.author) !== actor) continue
        const snapshot = await readBehaviorLogSnapshot()
        const calls = snapshot.entries.filter((call) => call.repo === pr.repo && call.pr_id === String(pr.number)
          && call.actor === actor && ['pr_review', 'pr_approve'].includes(call.behavior || '') && call.source?.startsWith('poise:'))
          .sort((a, b) => Date.parse(b.started_at_precise || b.started_at) - Date.parse(a.started_at_precise || a.started_at))
        const call = calls[0]
        const response = call && unambiguousAgentCall(snapshot, call) && call.head_sha === expectedHead ? callReviewResponse(call, Date.now()) : null
        if (!response) continue
        runId = startDirectBehaviorRun('merge-prs')
        nativeId = runId
        captureBehaviorAdmission({ admissionKey: runId, nativeId: runId, behavior: 'merge-prs',
          source: 'poise:merge-prs', owner: currentOrganization()?.login ?? null,
          actor, repository: pr.repo, number: pr.number, head: expectedHead, startedAt: new Date().toISOString() })
        phase = 'command'
        const { stdout } = await runFile(GH_INTERFACE, [
          '--merge-if-ready', `#${pr.number}`, '--expected-head', expectedHead,
          '--review-response-json', JSON.stringify({ ...response, review_id: call.review_id }),
          '--author', pr.author, '--token-user', actor,
        ], { cwd, timeoutMs: 30_000, maxOutputBytes: 1 * 1024 * 1024, signal: behaviorSignal(), reportFailure: false })
        phase = 'validation'
        const result = objectValue(parseJson(stdout, 'github-interface --merge-if-ready'), 'merge-if-ready')
        if (result.action !== 'merge_if_ready' || result.repository !== pr.repo
          || result.pull_number !== pr.number || result.head_sha !== expectedHead
          || !['merged', 'already_merged', 'not_ready', 'superseded', 'enqueued', 'in_queue'].includes(String(result.outcome))
          || (['enqueued', 'in_queue'].includes(String(result.outcome))
            && (typeof result.queue_entry_id !== 'string' || !result.queue_entry_id.trim()))
          || (result.outcome === 'merged' && (typeof result.merge_sha !== 'string' || !SHA_PATTERN.test(result.merge_sha)))) {
          throw new Error('github-interface --merge-if-ready returned malformed state')
        }
        phase = 'bookkeeping'
        const disposition = result.outcome === 'enqueued' ? 'enqueued'
          : result.outcome === 'in_queue' ? 'waiting'
            : result.outcome as 'merged' | 'already_merged' | 'not_ready' | 'superseded'
        if (result.outcome === 'not_ready' && typeof result.review_context === 'string'
          && result.review_context !== response.context_sha) setMeta(checkGateKey('approve-prs', pr), '')
        captureBehaviorOutcome({ nativeId: runId, state: result.outcome === 'superseded' ? 'superseded' : 'completed',
          activity: 'settled', stateSource: 'native', outcome: disposition,
          ...(result.outcome === 'enqueued'
            ? { refs: [{ kind: 'queue' as const, identity: String(result.queue_entry_id), availability: 'available' as const }] } : {}),
          head: expectedHead, completedAt: new Date().toISOString() })
        const receipt = result.outcome === 'merged' ? ` merge_sha=${result.merge_sha}`
          : ['enqueued', 'in_queue'].includes(String(result.outcome)) ? ` queue_entry=${String(result.queue_entry_id).slice(0, 120)}` : ''
        runNote = `target=${target} native=${runId} actor=${actor} head=${expectedHead} op=merge-if-ready outcome=${result.outcome}${receipt}`
        finishDirectBehaviorRun(runId, true, disposition, runNote)
        runId = null
        if (result.outcome === 'enqueued' || result.outcome === 'in_queue') {
          storeQueueAdmission(target, { entryId: String(result.queue_entry_id), head: expectedHead, at: new Date().toISOString() })
        } else {
          clearQueueAdmission(target)
        }
        if (result.outcome === 'merged') {
          setMeta(MERGE_LAST_FIRED_KEY, JSON.stringify({ at: new Date().toISOString(), target }))
          console.log(`[behaviors] merge-prs merged ${target}`)
        } else if (result.outcome === 'enqueued') {
          // The enqueue is the merge-causing write on a queue branch.
          setMeta(MERGE_LAST_FIRED_KEY, JSON.stringify({ at: new Date().toISOString(), target }))
          console.log(`[behaviors] merge-prs enqueued ${target}`)
        }
        clearBehaviorFailure('merge-prs', target, actor)
      } catch (error) {
        let retry: BehaviorFailureState | null = null
        try {
          if (runId) {
            captureBehaviorOutcome({ nativeId: runId, state: 'unknown', activity: 'unknown', stateSource: 'native' })
            runNote = `target=${target} native=${runId} actor=${actor} head=${candidate.head ?? 'unknown'} op=merge-if-ready error=${behaviorErrorMessage(error)}`
          }
          if (behaviorAborted()) return
          recordBehaviorFailure('merge-prs', 'operation', error, target, { actingAccount: actor })
          retry = getBehaviorFailureState('merge-prs', target)
        } finally {
          if (!(error instanceof BehaviorLogFeedError)) diagnosticFailure('github-interface.merge-if-ready', error, {
            behavior: 'merge-prs', repository: pr.repo, target, account: actor, correlationId: nativeId,
            primitive: 'merge-if-ready', nativeId, phase, timeoutMs: 30_000, retry,
          })
        }
      } finally {
        if (runId) finishDirectBehaviorRun(runId, false, null, runNote ?? undefined)
        releasePrOperationOwned(operationId)
      }
    }
  }
  // One branch update per scan, after the merges, so an updated branch already
  // includes what just merged and updates don't churn CI.
  if (behind.length === 0 || !isEnabled('merge-prs') || behaviorAborted()) return
  behind.sort(compareBehindCandidates)
  const update = behind[0]!
  const updatePr = update.pr
  const actor = update.actor
  const updateTarget = `${updatePr.repo}#${updatePr.number}`
  if (!stillEligible('merge-prs', updatePr) || !behaviorRetryDue('merge-prs', updateTarget)) return
  const updateOperationId = claimPrOperationOwned(updateTarget, PR_OPERATION_EVALUATION_LEASE_MS)
  if (!updateOperationId) return
  let updateRunId: string | null = null
  let updateRunNote: string | null = null
  let updateNativeId: string | null = null
  let updatePhase = 'preflight'
  try {
    const expectedHead = update.head!
    const [owner, name] = updatePr.repo.split('/', 2)
    const cwd = join(GH_INTERFACE_CWD_ROOT, owner, name)
    await mkdir(cwd, { recursive: true })
    if (!isRunnable('merge-prs') || behaviorAborted() || !stillEligible('merge-prs', updatePr)
      || configuredReviewer(updatePr.author) !== actor) return
    updateRunId = startDirectBehaviorRun('merge-prs')
    updateNativeId = updateRunId
    captureBehaviorAdmission({ admissionKey: updateRunId, nativeId: updateRunId, behavior: 'merge-prs',
      source: 'poise:merge-prs', owner: currentOrganization()?.login ?? null,
      actor, repository: updatePr.repo, number: updatePr.number, head: expectedHead, startedAt: new Date().toISOString() })
    updatePhase = 'command'
    const { stdout } = await withNoticeDiagnosticIdentity({ correlationId: updateRunId, behavior: 'merge-prs',
      repository: updatePr.repo, target: updateTarget, account: actor, phase: updatePhase, expectedHead }, () => runFile(GH_INTERFACE, [
      '--update-branch-if-behind', `#${updatePr.number}`, '--expected-head', expectedHead,
      '--author', updatePr.author, '--token-user', actor,
    ], { cwd, timeoutMs: 30_000, maxOutputBytes: 1 * 1024 * 1024, signal: behaviorSignal(), reportFailure: false }))
    updatePhase = 'validation'
    const result = objectValue(parseJson(stdout, 'github-interface --update-branch-if-behind'), 'update-branch-if-behind')
    if (result.action !== 'update_branch_if_behind' || result.repository !== updatePr.repo
      || result.pull_number !== updatePr.number || result.head_sha !== expectedHead
      || !['updated', 'not_ready', 'superseded'].includes(String(result.outcome))) {
      throw new Error('github-interface --update-branch-if-behind returned malformed state')
    }
    updatePhase = 'bookkeeping'
    const updateDisposition = result.outcome as 'updated' | 'not_ready' | 'superseded'
    captureBehaviorOutcome({ nativeId: updateRunId, state: result.outcome === 'superseded' ? 'superseded' : 'completed',
      activity: 'settled', stateSource: 'native', outcome: updateDisposition,
      head: expectedHead, completedAt: new Date().toISOString() })
    updateRunNote = `target=${updateTarget} native=${updateRunId} actor=${actor} head=${expectedHead} op=update-branch-if-behind outcome=${result.outcome}`
    finishDirectBehaviorRun(updateRunId, true, updateDisposition, updateRunNote)
    updateRunId = null
    if (result.outcome === 'updated') {
      console.log(`[behaviors] merge-prs updated ${updateTarget}`)
    }
    clearBehaviorFailure('merge-prs', updateTarget, actor)
  } catch (error) {
    const evidence = updatePhase === 'command' ? branchUpdateFailureDiagnostic(error) : null
    const readOnly = evidence?.context.submission === 'none' && evidence.outcome === 'failed'
      && ['read_pull', 'read_readiness', 'recheck_pull'].includes(evidence.phase)
    let retry: BehaviorFailureState | null = null
    let safeRetry = false
    try {
      if (updateRunId) {
        updateRunNote = `target=${updateTarget} native=${updateRunId} actor=${actor} head=${update.head ?? 'unknown'} op=update-branch-if-behind phase=${evidence?.phase ?? updatePhase} side_effects=${readOnly ? 'none' : 'uncertain'} error=${behaviorErrorMessage(error)}`
        captureBehaviorOutcome({ nativeId: updateRunId, state: readOnly ? 'failed' : 'unknown',
          activity: readOnly ? 'settled' : 'unknown', stateSource: 'native',
          ...(readOnly ? { outcome: 'read_failed', completedAt: new Date().toISOString() } : {}) })
      }
      if (behaviorAborted()) return
      recordBehaviorFailure('merge-prs', 'operation', error, updateTarget, { actingAccount: actor })
      retry = getBehaviorFailureState('merge-prs', updateTarget)
      safeRetry = readOnly && retry?.kind === 'operation' && retry.correlationId === updateNativeId
        && Date.parse(retry.nextRetryAt) > Date.now()
        && ['rate_limit', 'upstream_unavailable', 'network_interruption'].includes(retry.diagnostic?.code ?? '')
        && isRunnable('merge-prs') && !behaviorAborted() && stillEligible('merge-prs', updatePr, actor)
    } finally {
      diagnosticFailure('github-interface.update-branch-if-behind', error, {
        behavior: 'merge-prs', repository: updatePr.repo, target: updateTarget, account: actor, correlationId: updateNativeId,
        primitive: 'update-branch-if-behind', nativeId: updateNativeId, phase: evidence?.phase ?? updatePhase,
        timeoutMs: 30_000, sideEffects: readOnly ? 'none' : 'uncertain', retry, safeRetry,
      }, { level: safeRetry ? 'warning' : 'error' })
    }
  } finally {
    if (updateRunId) finishDirectBehaviorRun(updateRunId, false, null, updateRunNote ?? undefined)
    releasePrOperationOwned(updateOperationId)
  }
}

// ── Completed grey CI recovery ─────────────────────────────────────────

export function getGreyCiLastFired(): { at: string, target: string, url: string } | null {
  if (behaviorOrganization.getStore() === undefined) {
    const events = readyOrganizations().map((org) => behaviorOrganization.run(org, getGreyCiLastFired))
      .filter((event): event is { at: string, target: string, url: string } => event !== null)
    return events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null
  }
  const raw = getMeta('behavior_rerun_grey_ci_last_fired')
  if (raw === null) return null
  try {
    const event = objectValue(parseJson(raw, 'grey CI last triggered'), 'grey CI last triggered')
    if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))
      || typeof event.target !== 'string' || typeof event.url !== 'string'
      || !/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/[1-9]\d*$/.test(event.url)) {
      throw new Error('grey CI last triggered is malformed')
    }
    return { at: event.at, target: event.target, url: event.url }
  } catch (error) {
    console.error('[behaviors] grey CI last triggered could not be read:', error)
    return null
  }
}

export function getGreyCiLastSucceeded(): { at: string } | null {
  if (behaviorOrganization.getStore() === undefined) {
    const events = readyOrganizations().map((org) => behaviorOrganization.run(org, getGreyCiLastSucceeded))
      .filter((event): event is { at: string } => event !== null)
    return events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null
  }
  const raw = getMeta('behavior_rerun_grey_ci_last_success')
  if (!raw) return null
  if (!Number.isFinite(Date.parse(raw))) {
    console.error('[behaviors] grey CI last success could not be read: not a timestamp')
    return null
  }
  return { at: raw }
}

export const GREY_CI_INTENT_KEY = 'grey-ci-recovery'

async function tickRerunGreyCi(): Promise<void> {
  const behavior = 'rerun-grey-ci' as const
  if (!isEnabled(behavior)) return
  const author = getMeta('me') || ''
  if (!author) return
  if (isPaused(behavior)) return
  const prs = await listEligiblePrs(behavior, author)
  const cursor = getMeta('behavior_rerun_grey_ci_cursor')
  const start = (prs.findIndex((pr) => `${pr.repo}#${pr.number}` === cursor) + 1) % Math.max(prs.length, 1)
  const ordered = [...prs.slice(start), ...prs.slice(0, start)]
  for (const { reviewer: actor, batch } of reviewBatches(ordered, MERGE_CANDIDATE_BATCH_SIZE)) {
    if (!isEnabled(behavior) || behaviorAborted()) return
    const last = batch[batch.length - 1]!
    setMeta('behavior_rerun_grey_ci_cursor', `${last.repo}#${last.number}`)
    let packet: Record<string, unknown>
    try {
      const { stdout } = await runFile(GH_INTERFACE, ['--grey-ci-candidates', '--requests-json',
        JSON.stringify(batch.map((pr) => ({ repository: pr.repo, number: pr.number }))), '--token-user', actor],
      { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, signal: behaviorSignal() })
      packet = objectValue(parseJson(stdout, 'grey CI candidates'), 'grey CI candidates')
      if (packet.action !== 'grey_ci_candidates' || packet.actor !== actor
        || !Number.isSafeInteger(packet.graphql_cost) || Number(packet.graphql_cost) < 1
        || !Array.isArray(packet.records)) {
        throw new Error('github-interface returned malformed grey CI batch evidence')
      }
    } catch (error) {
      // One unreadable batch must not stop the others: each of its targets
      // keeps a visible failure and the scan continues. An aborted tick ends.
      if (behaviorAborted()) throw error
      if (!isEnabled(behavior)) return
      // One error for the whole batch: unattributable to any repository.
      for (const pr of batch) recordBehaviorFailure(behavior, 'operation', error, `${pr.repo}#${pr.number}`, { hold: false })
      continue
    }
    const recordFor = prBatchRecords(packet.records as unknown[], 'number')
    for (const pr of batch) {
      if (!isEnabled(behavior) || behaviorAborted()) return
      const target = `${pr.repo}#${pr.number}`
      let row: Record<string, unknown>
      try {
        setMeta('behavior_rerun_grey_ci_cursor', target)
        if (!stillEligible(behavior, pr) || !behaviorRetryDue(behavior, target)) continue
        row = recordFor(pr)
        if (!Array.isArray(row.runs)
          || !(row.error === null || typeof row.error === 'string')) throw new Error('malformed grey CI target evidence')
        if (row.error !== null) { recordBehaviorFailure(behavior, 'operation', row.error, target, { actingAccount: actor }); continue }
        if (typeof row.head_sha !== 'string' || !SHA_PATTERN.test(row.head_sha)
          || !(row.author === null || typeof row.author === 'string')) throw new Error('missing grey CI head or author evidence')
      } catch (error) {
        // One PR's unreadable evidence must not stop the readable ones.
        if (behaviorAborted()) throw error
        if (!isEnabled(behavior)) return
        recordBehaviorFailure(behavior, 'operation', error, target, { actingAccount: actor })
        continue
      }
      if (row.author === null || (row.author as string).toLowerCase() !== pr.author.toLowerCase()) {
        recordBehaviorFailure(behavior, 'operation', 'Live PR author is missing or differs from the admitted author', target, { actingAccount: actor })
        continue
      }
      clearBehaviorFailure(behavior, target, actor)
      // Rehydrate every unconfirmed intent on this head, even when its CI is
      // now green or running and discovery no longer returns a grey candidate.
      const pending = cachedStatement(db, `SELECT launch_source AS source, launch_error AS error FROM behavior_seen
        WHERE key = ? AND launch_repo = ? AND launch_expected_head = ? AND claim_id <> ''`)
        .all(GREY_CI_INTENT_KEY, pr.repo.toLowerCase(), row.head_sha) as Array<{ source: string, error: string | null }>
      for (const intent of pending) {
        const pendingTarget = `${target}:${intent.source}`
        if (!readBehaviorFailure(behavior, pendingTarget)) recordBehaviorFailure(behavior, 'worker',
          intent.error || 'Rerun intent has no confirmed receipt; automatic recovery is held', pendingTarget, { held: true })
      }
      for (const value of row.runs) {
        if (!isEnabled(behavior) || behaviorAborted()) return
        let runId: number
        let attempt: number
        let workflowId: number
        let event: string
        try {
          const run = objectValue(value, 'grey CI workflow')
          runId = safeInteger(run.run_id, 'workflow run id')
          attempt = safeInteger(run.run_attempt, 'workflow attempt')
          workflowId = safeInteger(run.workflow_id, 'workflow id')
          if (!runId || !attempt || !workflowId || run.status !== 'completed'
            || !['cancelled', 'stale', 'timed_out'].includes(String(run.conclusion))
            || typeof run.event !== 'string' || !/^[a-z_]+$/.test(run.event)) throw new Error('unsafe grey CI workflow evidence')
          event = run.event
        } catch (error) {
          // One workflow's unsafe evidence must not stop the readable ones.
          if (behaviorAborted()) throw error
          if (!isEnabled(behavior)) return
          recordBehaviorFailure(behavior, 'operation', error, target, { actingAccount: actor })
          continue
        }
        const claimKey = GREY_CI_INTENT_KEY
        const source = `workflow:${workflowId}:${event}:${row.head_sha}`
        const failureTarget = `${target}:${source}`
        const claimTarget = `${pr.repo.toLowerCase()}:${row.head_sha}:${workflowId}:${event}`
        if (hasSeen(claimKey, claimTarget) || !behaviorRetryDue(behavior, failureTarget)) continue
        const claimId = randomUUID()
        const operationId = claimPrOperationOwned(target, PR_OPERATION_EVALUATION_LEASE_MS)
        if (!operationId) continue
        let metricRunId: string | null = null
        try {
          const [owner, name] = pr.repo.split('/', 2)
          const cwd = join(GH_INTERFACE_CWD_ROOT, owner, name)
          await mkdir(cwd, { recursive: true })
          if (!isRunnable(behavior) || behaviorAborted() || !stillEligible(behavior, pr)
            || configuredReviewer(pr.author) !== actor) continue
          const claimed = db.transaction(() => {
            if (!claimSeenOwnedAs(claimKey, claimTarget, claimId, PR_OPERATION_EVALUATION_LEASE_MS)) return false
            cachedStatement(db, `UPDATE behavior_seen SET launch_requested_at = ?, launch_repo = ?, launch_pr = ?,
              launch_expected_head = ?, launch_actor = ?, launch_source = ? WHERE key = ? AND target = ? AND claim_id = ?`)
              .run(new Date().toISOString(), pr.repo.toLowerCase(), pr.number, row.head_sha, actor, source, claimKey, claimTarget, claimId)
            return true
          })()
          if (!claimed) continue
          metricRunId = startDirectBehaviorRun('rerun-grey-ci')
          captureBehaviorAdmission({ admissionKey: metricRunId, nativeId: metricRunId, behavior,
            source: 'poise:rerun-grey-ci', owner: currentOrganization()?.login ?? null,
            actor, repository: pr.repo, number: pr.number, head: row.head_sha,
            workflow: { id: workflowId, runId, attempt, event }, startedAt: new Date().toISOString() })
          const { stdout: receipt } = await runFile(GH_INTERFACE, ['--rerun-grey-ci-if-ready', `#${pr.number}`,
            '--run-id', String(runId), '--run-attempt', String(attempt), '--expected-head', row.head_sha,
            '--author', pr.author, '--token-user', actor],
          { cwd, timeoutMs: 30_000, maxOutputBytes: 1024 * 1024, signal: behaviorSignal() })
          const result = objectValue(parseJson(receipt, 'grey CI rerun'), 'grey CI rerun')
          if (result.action !== 'rerun_grey_ci_if_ready' || result.repository !== pr.repo || result.pull_number !== pr.number
            || result.head_sha !== row.head_sha || result.run_id !== runId || result.run_attempt !== attempt
            || !['rerun_requested', 'not_ready', 'superseded', 'read_failed'].includes(String(result.outcome))
            || (result.outcome === 'read_failed' && (typeof result.error !== 'string' || !result.error))) throw new Error('malformed grey CI rerun receipt')
          const rerunDisposition = result.outcome as 'rerun_requested' | 'not_ready' | 'superseded' | 'read_failed'
          captureBehaviorOutcome({ nativeId: metricRunId,
            state: result.outcome === 'superseded' ? 'superseded' : result.outcome === 'read_failed' ? 'failed' : 'completed',
            activity: 'settled', stateSource: 'native', outcome: rerunDisposition,
            completedAt: new Date().toISOString(), refs: [{ kind: 'intent', identity: claimId, availability: 'available' }] })
          finishDirectBehaviorRun(metricRunId, rerunDisposition !== 'read_failed', rerunDisposition)
          metricRunId = null
          if (result.outcome === 'rerun_requested') {
            if (!completeSeenOwned(claimKey, claimTarget, claimId)) throw new Error('grey CI intent ownership changed before receipt')
            setMeta('behavior_rerun_grey_ci_last_fired', JSON.stringify({ at: new Date().toISOString(), target,
              url: `https://github.com/${pr.repo}/actions/runs/${runId}` }))
          } else if (!releaseSeenOwned(claimKey, claimTarget, claimId)) throw new Error('grey CI intent ownership changed before no-write receipt')
          if (result.outcome === 'read_failed') {
            // The rerun preflight reads the pull request before its workflow
            // runs and jobs: a 404 here can name a deleted run on a readable
            // repository, so it never holds the repository.
            recordBehaviorFailure(behavior, 'operation', result.error, failureTarget, { hold: false })
          } else clearBehaviorFailure(behavior, failureTarget, actor)
        } catch (error) {
          // A missing receipt may follow an accepted write. Retain the durable
          // claim across restarts; never automatically replay that ambiguity.
          const held = setBehaviorLaunchErrorOwned(claimKey, claimTarget, claimId, behaviorErrorMessage(error))
          if (held && metricRunId) captureBehaviorOutcome({ nativeId: metricRunId, state: 'held', activity: 'unknown', stateSource: 'native',
            refs: [{ kind: 'intent', identity: claimId, availability: 'available' }] })
          recordBehaviorFailure(behavior, 'worker', error, failureTarget, { held: true })
          console.error(`[behaviors] grey CI rerun held for ${target}:`, error)
        } finally {
          if (metricRunId) finishDirectBehaviorRun(metricRunId, false)
          releasePrOperationOwned(operationId)
        }
      }
    }
  }
  // The scan completed: per-target failures above are recorded individually,
  // and this stamp proves the behavior itself is alive. A stale stamp with no
  // failures is a silent stop, not a quiet queue.
  // What the page shows as the last scan, written by every tick: a commit lost
  // to a power cut only shows the tick before, so it never waits for the disk
  // on the server's thread (up to 0.8 s on production).
  writeObservation(() => setMeta('behavior_rerun_grey_ci_last_success', new Date().toISOString()))
}

// ── Close old pull requests ────────────────────────────────────────────

const DAY_MS = 86_400_000
const CLOSE_OLD_PRS_DAYS_KEY = 'behavior_close_old_prs_days'
const CLOSE_OLD_PRS_LAST_FIRED_KEY = 'behavior_close_old_prs_last_fired'

export function isValidCloseOldPrsDays(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

export function getCloseOldPrsDays(): number | null {
  const raw = getMeta(CLOSE_OLD_PRS_DAYS_KEY)
  const days = raw === null || !raw.trim() ? null : Number(raw)
  return isValidCloseOldPrsDays(days) ? days : null
}

export function setCloseOldPrsDays(days: number): void {
  if (!isValidCloseOldPrsDays(days)) throw new Error('days must be a positive whole number')
  setMeta(CLOSE_OLD_PRS_DAYS_KEY, String(days))
}

export function getCloseOldPrsLastFired(): { at: string, target: string, url: string } | null {
  if (behaviorOrganization.getStore() === undefined) {
    const events = readyOrganizations().map((org) => behaviorOrganization.run(org, getCloseOldPrsLastFired))
      .filter((event): event is { at: string, target: string, url: string } => event !== null)
    return events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0] ?? null
  }
  const raw = getMeta(CLOSE_OLD_PRS_LAST_FIRED_KEY)
  if (raw === null) return null
  try {
    const event = objectValue(parseJson(raw, CLOSE_OLD_PRS_LAST_FIRED_KEY), CLOSE_OLD_PRS_LAST_FIRED_KEY)
    if (typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))
      || typeof event.target !== 'string' || !/^[^/\s]+\/[^#\s]+#[1-9]\d*$/.test(event.target)
      || event.url !== `https://github.com/${event.target.replace('#', '/pull/')}`) {
      throw new Error('close-old-prs last triggered is malformed')
    }
    return { at: event.at, target: event.target, url: String(event.url) }
  } catch (error) {
    console.error('[behaviors] close-old-prs last triggered could not be read:', error)
    return null
  }
}

async function tickCloseOldPrs(): Promise<void> {
  const behavior = 'close-old-prs' as const
  if (!isRunnable(behavior) || behaviorAborted()) return
  const configurationError = 'Close Old Pull Requests requires a positive whole number of days'
  if (getCloseOldPrsDays() === null) throw new Error(configurationError)
  const accounts = prAccounts()
  const prs = await listEligiblePrs(behavior, accounts.me)
  for (const pr of orderByCursor(prs, 'behavior_close_old_prs_cursor')) {
    if (!isRunnable(behavior) || behaviorAborted()) return
    const target = `${pr.repo}#${pr.number}`
    setMeta('behavior_close_old_prs_cursor', target)
    if (!behaviorRetryDue(behavior, target) || !stillEligible(behavior, pr)) continue
    const operationId = claimPrOperationOwned(target, PR_OPERATION_EVALUATION_LEASE_MS)
    if (!operationId) continue
    const actor = configuredReviewer(pr.author)
    let runId: string | null = null
    try {
      const [owner, name] = pr.repo.split('/', 2)
      const cwd = join(GH_INTERFACE_CWD_ROOT, owner, name)
      await mkdir(cwd, { recursive: true })
      if (!isRunnable(behavior) || behaviorAborted() || !prAccountsMatch(accounts) || !stillEligible(behavior, pr, actor)) continue
      const days = getCloseOldPrsDays()
      if (days === null) throw new Error(configurationError)
      const now = Date.now()
      const created = pr.created_at === null ? NaN : Date.parse(pr.created_at)
      if (!Number.isFinite(created) || created > now) throw new Error(`${target} has missing, invalid or future created_at; leaving it open`)
      if (now - created < days * DAY_MS) continue
      const cutoff = now - days * DAY_MS
      runId = startDirectBehaviorRun(behavior)
      captureBehaviorAdmission({ admissionKey: runId, nativeId: runId, behavior, source: 'poise:close-old-prs',
        owner: currentOrganization()?.login ?? null, actor, repository: pr.repo, number: pr.number,
        head: null, startedAt: new Date().toISOString() })
      const { stdout } = await runFile(GH_INTERFACE, ['--close-old-pr-if-ready', `#${pr.number}`,
        '--cutoff-ms', String(cutoff), '--author', pr.author, '--token-user', actor],
      { cwd, timeoutMs: 30_000, maxOutputBytes: 1024 * 1024, signal: behaviorSignal() })
      const result = objectValue(parseJson(stdout, 'close old PR'), 'close old PR')
      if (result.action !== 'close_old_pr_if_ready' || result.repository !== pr.repo || result.pull_number !== pr.number
        || result.cutoff_ms !== cutoff || !['closed', 'already_closed', 'not_ready'].includes(String(result.outcome))
        || (result.outcome === 'closed' && (result.state !== 'closed' || result.merged !== false))) {
        throw new Error('github-interface returned an unconfirmed PR close receipt')
      }
      const outcome = result.outcome as 'closed' | 'already_closed' | 'not_ready'
      captureBehaviorOutcome({ nativeId: runId, state: 'completed', activity: 'settled', stateSource: 'native',
        outcome, completedAt: new Date().toISOString() })
      finishDirectBehaviorRun(runId, true, outcome, JSON.stringify({ target, actor, cutoff, ...result }))
      runId = null
      if (outcome === 'closed') setMeta(CLOSE_OLD_PRS_LAST_FIRED_KEY, JSON.stringify({ at: new Date().toISOString(), target, url: pr.url }))
      clearBehaviorFailure(behavior, target, actor)
    } catch (error) {
      if (!runId && getCloseOldPrsDays() === null) throw error
      const message = behaviorErrorMessage(error)
      if (runId) {
        captureBehaviorOutcome({ nativeId: runId, state: 'failed', activity: 'settled', stateSource: 'native', completedAt: new Date().toISOString() })
        finishDirectBehaviorRun(runId, false, null, message)
      }
      recordBehaviorFailure(behavior, 'operation', error, target, { actingAccount: actor })
      if (!readRepoAccessHold(pr.repo, actor)) {
        cachedStatement(db, `INSERT INTO behavior_dead_letters(id, behavior, target, repo, pr, actor, source, correlation_id, error, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), behavior, target, pr.repo, pr.number,
          actor, 'poise:close-old-prs', runId, message, new Date().toISOString())
      }
    } finally {
      releasePrOperationOwned(operationId)
    }
  }
}

// ── review-new-issues implementation ────────────────────────────────────
//
// Opt-in per repository. A new issue in a selected repository, opened by a
// trusted author, gets an adversarial review from each reviewer of the Issue
// review place (Settings → Models) that Behaviors asks for. Caller runs every
// reviewer as its provider's own CLI with full access in a fresh checkout and
// posts the comments as the review agent, on the issue and its sub-issues.
//
// Each issue is reviewed once. A repository's backlog is never reviewed: an
// issue counts only when it was opened after its repository was selected, and
// an extra reviewer only for issues opened after the panel grew to include it.
// A sub-issue that its parent's review comments on gets no review of its own.

const ISSUES_KEY = 'review-new-issues' as const
export const ISSUE_REVIEW_SOURCE = 'poise:review-new-issues'
// Authors often add sub-issues and links right after opening an issue.
export const ISSUE_SETTLE_MS = 10 * 60_000
// Full-access reviewers build and run test suites on this machine.
export const MAX_ISSUE_REVIEW_RUNS = 3
// The first launch and one relaunch after a failure that posted nothing.
const ISSUE_REVIEW_ATTEMPTS = 2
// How long a claim may sit between being taken and its launch being recorded;
// a process that dies in between leaves the target free again after this.
const ISSUE_PRE_LAUNCH_LEASE_MS = 5 * 60_000
// Failures that are held for a person rather than relaunched: a time limit or
// failed recovery would repeat as expensively, a stop was the user's decision,
// and a run that began posting may already have commented.
const HELD_ISSUE_REVIEW_ERRORS = new Set([
  'review_budget_exhausted',
  'review_recovery_failed',
  'review_provider_blocked',
  'stopped',
  'review_packet_too_large',
  'posting_failed',
])
const MAX_ISSUE_AUTHORS = 20
const REPOSITORY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/
const ISSUE_REPOS_KEY = `${META_PREFIX}review_new_issues_repos`
const ISSUE_AUTHORS_KEY = `${META_PREFIX}review_new_issues_authors`
const ISSUE_SLOT_SINCE_KEY = `${META_PREFIX}review_new_issues_slot_since`

export interface IssueRepository {
  repo: string
  // When it was selected: only issues opened from then on are reviewed.
  since: string
}

function parseJsonMeta(key: string): unknown {
  const raw = getMeta(key)
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

export function isValidRepository(value: unknown): value is string {
  return typeof value === 'string' && REPOSITORY_PATTERN.test(value)
}

export function getIssueRepositories(): IssueRepository[] {
  const value = parseJsonMeta(ISSUE_REPOS_KEY)
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is IssueRepository =>
    !!entry && isValidRepository(entry.repo) && typeof entry.since === 'string' && Number.isFinite(Date.parse(entry.since)))
}

// A repository that stays selected keeps its date; a newly selected one starts
// now, so selecting it never reviews what was already open.
export function setIssueRepositories(repos: readonly string[]): IssueRepository[] {
  const current = new Map(getIssueRepositories().map((entry) => [entry.repo, entry.since]))
  const now = new Date().toISOString()
  const next = [...new Set(repos)].sort((a, b) => a.localeCompare(b))
    .map((repo) => ({ repo, since: current.get(repo) ?? now }))
  setMeta(ISSUE_REPOS_KEY, JSON.stringify(next))
  return next
}

export function isValidAuthorList(value: unknown): value is string[] {
  return Array.isArray(value)
    && value.length <= MAX_ISSUE_AUTHORS
    && value.every((author) => typeof author === 'string' && GITHUB_USERNAME_PATTERN.test(author))
}

// Until the person saves a list: their own account and the agent account,
// whichever are set.
export function defaultIssueAuthors(): string[] {
  const accounts = [getMeta('me') || '', agentAccount()].filter((account) => GITHUB_USERNAME_PATTERN.test(account))
  return accounts.filter((account, index) => accounts.findIndex((other) => other.toLowerCase() === account.toLowerCase()) === index)
}

export function getIssueAuthors(): string[] {
  const value = parseJsonMeta(ISSUE_AUTHORS_KEY)
  return isValidAuthorList(value) ? value : defaultIssueAuthors()
}

export function setIssueAuthors(authors: readonly string[]): string[] {
  const seen = new Set<string>()
  const next = authors.filter((author) => {
    const lower = author.toLowerCase()
    if (seen.has(lower)) return false
    seen.add(lower)
    return true
  })
  setMeta(ISSUE_AUTHORS_KEY, JSON.stringify(next))
  return next
}

// When each extra reviewer joined the panel. Raising the count gives the new
// reviewers a start date; lowering it forgets theirs.
function getIssueSlotSince(): Partial<Record<ReviewerSlot, string>> {
  const value = parseJsonMeta(ISSUE_SLOT_SINCE_KEY)
  const out: Partial<Record<ReviewerSlot, string>> = {}
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const slot of ['secondary', 'tertiary'] as const) {
      const since = (value as Record<string, unknown>)[slot]
      if (typeof since === 'string' && Number.isFinite(Date.parse(since))) out[slot] = since
    }
  }
  return out
}

function setIssueSlotSince(previous: ReviewerCount, next: ReviewerCount): void {
  const since = getIssueSlotSince()
  const now = new Date().toISOString()
  REVIEWER_SLOTS.forEach((slot, index) => {
    if (slot === 'primary') return
    if (index >= next) delete since[slot]
    else if (index >= previous) since[slot] = now
  })
  setMeta(ISSUE_SLOT_SINCE_KEY, JSON.stringify(since))
}

export interface IssueFacts {
  syncError?: string
  repo: string
  number: number
  status: string
  author: string
}

// Which repositories are opted in and whose issues count, read once per scan.
export interface IssueReviewPolicy {
  repositories: ReadonlySet<string>
  authors: ReadonlySet<string>
}

export function issueReviewPolicy(): IssueReviewPolicy {
  return {
    repositories: new Set(getIssueRepositories().map((entry) => entry.repo.toLowerCase())),
    authors: new Set(getIssueAuthors().map((author) => author.toLowerCase())),
  }
}

// The one check an issue passes before Review New Issues reviews it, applied by
// the scheduler and by a replay from Swarm alike. It names what failed; `issue`
// is null when the datastore does not have the issue.
export function issueReviewRefusal(policy: IssueReviewPolicy, repo: string, number: number, issue: IssueFacts | null): string | null {
  const ref = `${repo}#${number}`
  if (issue?.syncError) return `${ref} is waiting for its GitHub snapshot to refresh: ${issue.syncError}`
  if (!policy.repositories.has(repo.toLowerCase())) return `${repo} is not opted in to Review New Issues`
  if (issue?.status !== 'open') return `${ref} is not an open issue`
  if (!policy.authors.has(issue.author.toLowerCase())) return `${ref} was opened by ${issue.author}, who is not a trusted author of Review New Issues`
  return null
}

interface DatastoreIssue extends IssueFacts {
  createdAt: string
}

function datastoreIssue(row: unknown, index: number, repo: string): DatastoreIssue {
  const value = objectValue(row, `github-datastore issue row ${index}`)
  const number = safeInteger(value.number, `github-datastore issue row ${index} number`)
  const author = String(value.author || '')
  const createdAt = String(value.created_at || '')
  const status = String(value.status || '')
  if (value.repo !== repo
    || number < 1
    || !['open', 'closed'].includes(status)
    || !author
    || !Number.isFinite(Date.parse(createdAt))
    || value.url !== `https://github.com/${repo}/issues/${number}`) {
    throw new Error(`github-datastore issue row ${index} violates the candidate contract`)
  }
  const syncError = rowSyncError(value)
  return { repo, number, author, createdAt, status, ...(syncError ? { syncError } : {}) }
}

async function listOpenIssues(repo: string, since: string): Promise<DatastoreIssue[]> {
  const parsed = await datastoreView(['view', 'issue', '--repo', repo, '--status', 'open', '--created-since-datetime', since, '--limit', '500', '--format', 'json'], 32 * 1024 * 1024)
  if (!Array.isArray(parsed)) throw new Error('github-datastore view issue returned a non-array')
  return parsed.flatMap((row, index) => {
    try {
      const issue = datastoreIssue(row, index, repo)
      if (issue.status !== 'open') throw new Error(`github-datastore issue row ${index} violates the candidate contract`)
      return [issue]
    } catch (error) {
      diagnosticFailure('github-datastore.view-issue', error, { repository: repo, index }, { level: 'warning' })
      return []
    }
  })
}

// One issue as the datastore has it, whatever its state; null when it has no
// such issue.
async function readIssue(repo: string, number: number): Promise<DatastoreIssue | null> {
  const parsed = await datastoreView(['view', 'issue', '--repo', repo, '--number', String(number), '--format', 'json'], 1 * 1024 * 1024)
  if (!Array.isArray(parsed)) throw new Error('github-datastore view issue returned a non-array')
  const rows = parsed.map((row, index) => datastoreIssue(row, index, repo))
  if (rows.length > 1 || rows.some((row) => row.number !== number)) {
    throw new Error(`github-datastore view issue returned rows other than ${repo}#${number}`)
  }
  return rows[0] ?? null
}

// The issues this one makes its sub-issues, read the way Caller's review reads
// them: GitHub sub-issues and the links under its own Work Slices heading.
async function listSubIssues(repo: string, number: number): Promise<string[]> {
  const { stdout } = await runFile(
    GH_INTERFACE,
    ['--sub-issues', `#${number}`, '--repository', repo, '--token-user', configuredReviewer()],
    { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024, signal: behaviorSignal() },
  )
  const data = objectValue(parseJson(stdout, 'github-interface --sub-issues'), 'github-interface --sub-issues')
  if (data.action !== 'sub_issues'
    || String(data.repository || '').toLowerCase() !== repo.toLowerCase()
    || data.issue_number !== number
    || !Array.isArray(data.sub_issues)) {
    throw new Error(`github-interface --sub-issues returned a malformed result for ${repo}#${number}`)
  }
  // A link no issue can answer to, such as a `#0` placeholder, is no sub-issue:
  // the review cannot comment on it either.
  return data.sub_issues.flatMap((row) => {
    const value = row && typeof row === 'object' ? row as Record<string, unknown> : {}
    const repository = String(value.repository || '')
    const issue = value.issue_number
    return isValidRepository(repository) && Number.isSafeInteger(issue) && Number(issue) >= 1 && Number(issue) <= MAX_ISSUE_NUMBER
      ? [`${repository}#${issue}`]
      : []
  })
}

// Sub-issues are read a few at a time, inside the minute's budget. What
// failed last is kept so one broken issue is not reported every minute.
const SUB_ISSUE_READS_AT_ONCE = 4
const subIssueReadErrors = new Map<string, string>()

// The sub-issues of each issue that could be read. An issue whose read fails
// covers nothing and waits on its own retry timer; other issues keep running.
async function readSubIssues(entries: readonly EligibleIssue[]): Promise<Map<string, string[]>> {
  const subIssues = new Map<string, string[]>()
  let next = 0
  const reader = async () => {
    while (next < entries.length) {
      const { issue } = entries[next++]
      const ref = issueRef(`${issue.repo}#${issue.number}`)
      const checkTarget = `${issue.repo}#${issue.number}:sub-issues`
      if (!behaviorRetryDue(ISSUES_KEY, checkTarget)) continue
      try {
        subIssues.set(ref, await listSubIssues(issue.repo, issue.number))
        subIssueReadErrors.delete(ref)
        clearBehaviorFailure(ISSUES_KEY, checkTarget)
      } catch (error) {
        if (behaviorAborted()) throw error
        recordBehaviorFailure(ISSUES_KEY, 'operation', error, checkTarget)
        const message = error instanceof Error ? error.message : String(error)
        if (subIssueReadErrors.get(ref) !== message) {
          console.error(`[behaviors] review-new-issues cannot read the sub-issues of ${issue.repo}#${issue.number}: ${message}`)
        }
        subIssueReadErrors.set(ref, message)
      }
      if (next < entries.length && !behaviorAborted()) await loopTurn()
    }
  }
  // Space reader entries and later pickups like forEachPool workers; shared
  // async work can still release continuations together.
  const readers: Array<Promise<void>> = []
  let firstFailure: { error: unknown } | undefined
  const readerCount = Math.min(SUB_ISSUE_READS_AT_ONCE, entries.length)
  for (let started = 0; started < readerCount; started++) {
    const running = reader()
    // Same ownership as forEachPool workers: own the rejection before the
    // stagger below yields, retaining the first observed original failure.
    void running.catch((error: unknown) => { firstFailure ??= { error } })
    readers.push(running)
    if (started + 1 < readerCount) await loopTurn()
  }
  await Promise.all(readers).catch((error: unknown) => { throw firstFailure ? firstFailure.error : error })
  return subIssues
}

// The largest issue number a launch record keeps.
const MAX_ISSUE_NUMBER = 9_999_999_999

// GitHub treats repository names case-insensitively.
function issueRef(issue: string): string {
  return issue.toLowerCase()
}

// Which of the issues whose review is still to come get a review of their
// own. `refs` lists them, oldest first. An issue that one of them makes
// its sub-issue is covered by that one's review. A sub-issue of a covered
// issue is not, since a review reaches only its own issue's sub-issues. In a
// loop of sub-issues the oldest issue is reviewed on its own.
export function reviewRoots(
  refs: readonly string[],
  subIssues: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const order = [...new Set(refs)]
  const members = new Set(order)
  const parents = new Map<string, string[]>()
  for (const parent of order) {
    for (const child of subIssues.get(parent) ?? []) {
      const ref = issueRef(child)
      if (ref === parent || !members.has(ref)) continue
      parents.set(ref, [...(parents.get(ref) ?? []), parent])
    }
  }
  const roots = new Set<string>()
  const covered = new Set<string>()
  while (roots.size + covered.size < order.length) {
    let decided = false
    for (const ref of order) {
      if (roots.has(ref) || covered.has(ref)) continue
      const of = parents.get(ref) ?? []
      if (of.some((parent) => roots.has(parent))) {
        covered.add(ref)
        decided = true
      } else if (of.every((parent) => covered.has(parent))) {
        roots.add(ref)
        decided = true
      }
    }
    if (!decided) roots.add(order.find((ref) => !roots.has(ref) && !covered.has(ref))!)
  }
  return roots
}

interface IssueCandidate {
  issue: DatastoreIssue
  slot: ReviewerSlot
  target: string
  order: number
  admissionKey: string
  plannedSlots: ReviewerSlot[]
}

interface EligibleIssue {
  issue: DatastoreIssue
  // Its reviewer targets, one per slot the panel gives it.
  targets: string[]
}

interface IssueReviewPlan {
  // The issues to launch now, each with the sub-issues its review covers.
  launch: Map<string, string[]>
  // Issues another review has already commented on, and which review.
  reviewed: Array<{ ref: string, by: string }>
}

// A sub-issue is reviewed once. A review comments on its issue and on that
// issue's sub-issues, so an issue that another review covers gets no review of
// its own. It waits while that review is still to come or running, and is
// settled once the review has commented on it. An issue that became a
// sub-issue only after its parent's review began, or that the review left
// without a comment, is reviewed on its own.
async function planIssueReviews(
  candidates: readonly IssueCandidate[],
  eligible: readonly EligibleIssue[],
  logs: () => Promise<AgentLogSnapshot>,
): Promise<IssueReviewPlan> {
  const plan: IssueReviewPlan = { launch: new Map(), reviewed: [] }
  const due = [...new Set(candidates.map(({ issue }) => issueRef(`${issue.repo}#${issue.number}`)))]
  if (due.length === 0) return plan

  const snapshot = await logs()
  const uncertainRefs = new Set<string>()
  const quarantinedClaims = quarantinedIssueReviews()
  for (const claim of quarantinedClaims) {
    // Absence is not a new running signal; only identified conflicting rows are.
    if (!claim.launchQuarantineMayRun && quarantineEvidence(snapshot, claim).hasLiveEvidence) {
      if (claim.claimId) quarantineClaim(claim, claim.launchQuarantine!, claim.launchError || 'agent result remains held', claim.launchCallId, true)
      else quarantineFailedClaim(claim, claim.launchQuarantine!, claim.launchError || 'agent result remains held', true)
    }

    uncertainRefs.add(issueRef(`${claim.launchRepo}#${claim.launchPr}`))
    for (const ref of claim.launchCovers) uncertainRefs.add(issueRef(ref))
  }
  for (const row of snapshot.quarantined) {
    // A review may comment across repositories. Only its durable launch
    // coverage bounds that uncertainty; its own repository alone cannot.
    // A valid duplicate may expose the correlation before reconciliation
    // can link its call ID. Include that identity without accepting its result.
    const identities = [row, ...snapshot.entries
      .filter((call) => (row.id && call.id === row.id)
        || (row.correlationId && call.correlation_id === row.correlationId))
      .map((call) => ({ id: call.id, correlationId: call.correlation_id }))]
    const launches = identities.flatMap((identity) => cachedStatement(db, `
      SELECT launch_repo AS repo, launch_pr AS number, launch_covers AS covers
      FROM behavior_seen WHERE launch_behavior = 'issue_review'
        AND ((? IS NOT NULL AND launch_call_id = ?) OR (? IS NOT NULL AND launch_correlation_id = ?))
    `).all(identity.id, identity.id, identity.correlationId, identity.correlationId) as Array<{ repo: string, number: number, covers: string | null }>)
    if (launches.length === 0) {
      if (!quarantinedLogMayMatch(row, { behavior: ISSUE_REVIEW_BEHAVIOR })) continue
      throw new Error(`Issue review coverage is uncertain: ${row.error}`)
    }
    for (const launch of launches) {
      uncertainRefs.add(issueRef(`${launch.repo}#${launch.number}`))
      let covers: unknown
      try { covers = JSON.parse(launch.covers || '[]') } catch {
        throw new Error(`Issue review coverage is invalid for ${launch.repo}#${launch.number}`)
      }
      if (!Array.isArray(covers) || covers.some((ref) => typeof ref !== 'string')) {
        throw new Error(`Issue review coverage is invalid for ${launch.repo}#${launch.number}`)
      }
      for (const ref of covers as string[]) uncertainRefs.add(issueRef(ref))
    }
  }
  // What reviews have commented on besides their own issue.
  const commentedBy = new Map<string, string>()
  for (const call of snapshot.entries) {
    if (quarantinedClaims.some((claim) => claim.launchCallId === call.id
      || claim.launchCorrelationId === call.correlation_id)) continue
    if (logQuarantine(snapshot, { id: call.id, correlationId: call.correlation_id }, true)) continue
    if (call.behavior !== ISSUE_REVIEW_BEHAVIOR || !call.receipts) continue
    const reviewed = `${call.repo}#${call.pr_id}`
    for (const receipt of call.receipts) {
      if (issueRef(receipt.issue) !== issueRef(reviewed)) commentedBy.set(issueRef(receipt.issue), reviewed)
    }
  }
  // What running reviews will comment on besides their own issue.
  const runningFor = new Map<string, string>()
  for (const claim of listBehaviorLaunchClaims(ISSUES_KEY)) {
    const reviewed = `${claim.launchRepo}#${claim.launchPr}`
    for (const covered of claim.launchCovers) {
      if (issueRef(covered) !== issueRef(reviewed)) runningFor.set(issueRef(covered), reviewed)
    }
  }
  for (const ref of due) {
    const by = commentedBy.get(ref)
    if (by && !uncertainRefs.has(ref)) plan.reviewed.push({ ref, by })
  }

  // Every issue whose own review is still to come, settled or not, may cover
  // a due one; the roots among them are reviewed.
  const pending: EligibleIssue[] = []
  const pendingRefs = new Set<string>()
  for (const entry of eligible) {
    const ref = issueRef(`${entry.issue.repo}#${entry.issue.number}`)
    if (uncertainRefs.has(ref) || commentedBy.has(ref) || runningFor.has(ref)) continue
    for (const target of entry.targets) {
      if (await issueTargetLaunchable(target, logs)) {
        pending.push(entry)
        pendingRefs.add(ref)
        break
      }
    }
  }
  // A due issue held after a failure launches nothing, and while every
  // reviewer is busy nothing can launch: neither asks anything of GitHub.
  const open = due.filter((ref) => pendingRefs.has(ref))
  if (open.length === 0 || runningIssueReviewCount() >= MAX_ISSUE_REVIEW_RUNS) return plan
  pending.sort((a, b) => Date.parse(a.issue.createdAt) - Date.parse(b.issue.createdAt)
    || a.issue.repo.localeCompare(b.issue.repo)
    || a.issue.number - b.issue.number)
  const subIssues = await readSubIssues(pending)
  const readable = pending
    .map(({ issue }) => issueRef(`${issue.repo}#${issue.number}`))
    .filter((ref) => subIssues.has(ref))
  const roots = reviewRoots(readable, subIssues)
  for (const ref of open) {
    if (roots.has(ref)) plan.launch.set(ref, subIssues.get(ref) ?? [])
  }
  return plan
}

async function issueSlotModel(slot: ReviewerSlot, seedKey?: string): Promise<{ model: string, recovery: string, catalog: Catalog } | null> {
  const panel = await launchReviewPanel(getReviewers(ISSUES_KEY), 'issue_review', seedKey)
  const reviewer = panel.reviewers.find((entry) => entry.slot === slot)
  return reviewer ? { model: reviewer.model, recovery: reviewer.recovery, catalog: panel.catalog } : null
}

async function fireIssueReview(
  issue: DatastoreIssue,
  target: string,
  claimId: string,
  slot: ReviewerSlot,
  covers: readonly string[],
  admissionKey: string,
  plannedSlots: ReviewerSlot[],
): Promise<boolean> {
  return withNoticeDiagnosticIdentity({ correlationId: claimId, behavior: 'review-new-issues', repository: issue.repo, target: `${issue.repo}#${issue.number}`, account: agentAccount() || null }, async () => {
  if (!isEnabled(ISSUES_KEY)) return false
  const seedKey = panelSeedKey(issue.repo, issue.number, 'issue_review')
  const resolved = await waitForBehavior(issueSlotModel(slot, seedKey))
  if (!resolved) return false
  const { model, recovery, catalog } = resolved
  const claude = needsClaude(catalog, model)
  const actor = configuredReviewer()
  if (claude) await waitForBehavior(claudeAuth.requireReady())
  const modelCliEnv = await prepareBehaviorModelClis(catalog, [model, recovery], undefined, ISSUES_KEY)
  if (!modelCliEnv) return false
  // The CLI check and the model read can each take a while; turning the
  // behavior off, deselecting the repository, untrusting the author or
  // changing the panel meanwhile must stop this launch, so these are the last
  // checks before it.
  if ((await waitForBehavior(issueSlotModel(slot, seedKey)))?.model !== model) return false
  if (!isRunnable(ISSUES_KEY) || behaviorAborted() || behaviorChainJournal().cutover().mode !== 'v1') return false
  if (issueReviewRefusal(issueReviewPolicy(), issue.repo, issue.number, issue)) return false
  // Shed load before claiming a recovery probe: a launch past the shared
  // budget defers without backoff and retries when a slot frees.
  const checkSlot = behaviorCheckSlots.tryAcquire('behavior')
  if (!checkSlot) {
    recordCheckSlotBusy(ISSUES_KEY, `${issue.repo}#${issue.number}`, `${target}:check`)
    return false
  }
  attachCheckSlotToClaim(claimId, checkSlot)
  // At most one probe per backoff window: a sibling that already claimed it
  // makes this issue wait for the verdict.
  if (!claimReviewerTripProbe(model)) return false
  const startedAt = new Date().toISOString()
  if (!markBehaviorLaunchIntentOwned({
    key: ISSUES_KEY,
    target,
    claimId,
    launchBehavior: 'issue_review',
    repo: issue.repo,
    pr: issue.number,
    requestedAt: startedAt,
    expectedHead: '',
    actor,
    source: ISSUE_REVIEW_SOURCE,
    correlationId: claimId,
    covers,
  })) return false
  captureBehaviorAdmission({ admissionKey, nativeId: claimId, behavior: ISSUES_KEY,
    source: ISSUE_REVIEW_SOURCE, owner: currentOrganization()?.login ?? null, actor,
    repository: issue.repo, number: issue.number, head: null, slot, plannedSlots, startedAt })
  try { await spawnDetached(AGENT_INTERFACE, [
    '--issue-review',
    `${issue.repo}#${issue.number}`,
    '--model',
    model,
    '--recovery-model',
    recovery,
    '--actor',
    actor,
    '--source',
    ISSUE_REVIEW_SOURCE,
    '--correlation-id',
    claimId,
    ...noteArgs(ISSUES_KEY),
  ], {
    cwd: agentInterfaceCwd(),
    env: { ...claudeSubscriptionEnvironment(), ...modelCliEnv },
    onExit: settleClaimAfterExit(ISSUES_KEY, target, claimId),
  }) } catch (error) {
    captureBehaviorOutcome({ nativeId: claimId, state: 'failed', activity: 'settled', stateSource: 'native', outcome: 'spawn_failed' })
    throw error
  }
  markClaimLaunched(claimId)
  return true
  })
}

// A failed reviewer runs again only when it provably posted nothing, the
// failure is not one held for a person, and it has not already had its retry.
// `logs` is shared by the whole scan: a held reviewer is looked at every
// tick, and each read of the agent log is a subprocess.
function issueFailureCanRetry(target: string, call: LogEntry): boolean {
  return call.receipts == null && !HELD_ISSUE_REVIEW_ERRORS.has(call.error_code || '')
    && countBehaviorDeadLetters(ISSUES_KEY, target) < ISSUE_REVIEW_ATTEMPTS
}

async function releasableIssueReviewFailure(
  target: string,
  logs: () => Promise<AgentLogSnapshot>,
): Promise<BehaviorLaunchClaim | null> {
  const failed = getFailedBehaviorLaunch(ISSUES_KEY, target)
  if (!failed?.launchCallId
    || failed.launchQuarantine
    || failed.launchBehavior !== 'issue_review'
    || failed.launchSource !== ISSUE_REVIEW_SOURCE
    || countBehaviorDeadLetters(ISSUES_KEY, target) >= ISSUE_REVIEW_ATTEMPTS) return null
  const snapshot = await logs()
  if (quarantineFailedLog(snapshot, failed)) return null
  const call = snapshot.entries.find((row) => row.id === failed.launchCallId)
  if (!call
    || !FAILED_AGENT_STATUSES.has(call.status.toLowerCase())
    || call.behavior !== ISSUE_REVIEW_BEHAVIOR
    || call.correlation_id !== failed.launchCorrelationId
    || !issueFailureCanRetry(target, call)) return null
  return failed
}

// Whether a reviewer's launch is still to come: never claimed, claimed by a
// process that died before launching, or failed in a way that runs once more.
async function issueTargetLaunchable(target: string, logs: () => Promise<AgentLogSnapshot>): Promise<boolean> {
  if (!hasSeen(ISSUES_KEY, target)) return countBehaviorDeadLetters(ISSUES_KEY, target) < ISSUE_REVIEW_ATTEMPTS
  if (hasExpiredPreLaunchClaim(ISSUES_KEY, target)) return true
  return !!await releasableIssueReviewFailure(target, logs)
}

async function releaseFailedIssueReviewIfSafe(target: string, logs: () => Promise<AgentLogSnapshot>): Promise<boolean> {
  const failed = await releasableIssueReviewFailure(target, logs)
  if (!failed?.launchCallId) return false
  const released = releaseFailedBehaviorLaunch(ISSUES_KEY, target, failed.launchCallId, failed.launchExpectedHead)
  if (released) console.log(`[behaviors] review-new-issues relaunching ${target} after a failure that posted nothing`)
  return released
}

async function launchIssueReview(
  issue: DatastoreIssue,
  slot: ReviewerSlot,
  target: string,
  logs: () => Promise<AgentLogSnapshot>,
  covers: readonly string[],
  admissionKey: string,
  plannedSlots: ReviewerSlot[],
): Promise<boolean> {
  if (!behaviorRetryDue(ISSUES_KEY, target)) return false
  if (countBehaviorDeadLetters(ISSUES_KEY, target) >= ISSUE_REVIEW_ATTEMPTS && !hasSeen(ISSUES_KEY, target)) return false
  let claimId = claimSeenOwned(ISSUES_KEY, target, ISSUE_PRE_LAUNCH_LEASE_MS)
  if (!claimId) {
    if (!await releaseFailedIssueReviewIfSafe(target, logs)) return false
    claimId = claimSeenOwned(ISSUES_KEY, target, ISSUE_PRE_LAUNCH_LEASE_MS)
    if (!claimId) return false
  }
  trackClaim(ISSUES_KEY, target, claimId)
  try {
    if (!await fireIssueReview(issue, target, claimId, slot, covers, admissionKey, plannedSlots)) {
      releaseOwnedClaim(ISSUES_KEY, target, claimId)
      return false
    }
  } catch (error) {
    releaseOwnedClaim(ISSUES_KEY, target, claimId)
    throw error
  }
  console.log(`[behaviors] review-new-issues fired for ${issue.repo}#${issue.number} (${slot})`)
  return true
}

async function tickReviewNewIssues(): Promise<void> {
  if (behaviorChainJournal().cutover().mode !== 'v1') return
  if (!isEnabled(ISSUES_KEY)) return
  const repositories = getIssueRepositories().filter((entry) => organizationOwns(entry.repo))
  if (repositories.length === 0) return
  // Reconciliation already ran before this tick; a pause holds the new
  // launches below, and the ledger keeps them for the resume.
  if (isPaused(ISSUES_KEY)) return
  const policy = issueReviewPolicy()
  const reviewerCount = getReviewers(ISSUES_KEY)
  await retireStaleReviewerTrips()
  // Planned slots remember the configured panel; only launches slide past
  // tripped reviewers, so a recovered reviewer still owns its waiting slot.
  // A fixed panel guards on its configured count, so a blocked reviewer holds
  // the scan before any external work; a Random panel guards on the full set,
  // since different targets draw different slots. Each issue below draws its
  // own seeded panel so a Random target keeps exactly its N reviewers.
  const stored = getModelSettings().places?.['issue_review']?.slot ?? 'primary'
  const guard = stored === 'random'
    ? availableReviewSlots(await launchReviewPanel(REVIEWER_SLOTS.length, 'issue_review', 'guard:issue_review'))
    : availableReviewSlots(await launchReviewPanel(reviewerCount, 'issue_review'))
  if (guard.length === 0) return
  const slotSince = getIssueSlotSince()
  await requireFreshDatastore()
  const open = new Set<string>()
  const eligible: EligibleIssue[] = []
  const candidates: IssueCandidate[] = []
  const now = Date.now()
  const unreadRepositories = new Set<string>()
  for (const { repo, since } of repositories) {
    const scanTarget = `${repo}:scan`
    if (!behaviorRetryDue(ISSUES_KEY, scanTarget)) {
      unreadRepositories.add(repo)
      continue
    }
    let issues: DatastoreIssue[]
    try {
      issues = await listOpenIssues(repo, since)
      clearBehaviorFailure(ISSUES_KEY, scanTarget)
    } catch (error) {
      if (behaviorAborted()) return
      unreadRepositories.add(repo)
      console.error(`[behaviors] review-new-issues cannot list ${repo}:`, error)
      recordBehaviorFailure(ISSUES_KEY, 'operation', error, scanTarget)
      continue
    }
    for (const issue of issues) {
      if (behaviorChainOwner(issue.repo, issue.number, 'issues')) continue
      const key = `${issue.repo}#${issue.number}`
      open.add(key)
      const created = Date.parse(issue.createdAt)
      if (issueReviewRefusal(policy, issue.repo, issue.number, issue) || created < Date.parse(since)) continue
      const targets: string[] = []
      const seedKey = panelSeedKey(issue.repo, issue.number, 'issue_review')
      const panel = await reviewPanel(reviewerCount, 'issue_review', seededRandom(seedKey))
      const plannedSlots = panel.reviewers.map(({ slot }) => slot).filter((slot) =>
        slot === 'primary' || !slotSince[slot] || created >= Date.parse(slotSince[slot]!))
      const admissionKey = JSON.stringify([ISSUES_KEY, currentOrganization()?.login ?? null, repo, since, issue.number])
      const slots = availableReviewSlots(await launchReviewPanel(reviewerCount, 'issue_review', seedKey))
      slots.forEach((slot, index) => {
        const joined = slot === 'primary' ? undefined : slotSince[slot]
        if (joined && created < Date.parse(joined)) return
        const target = reviewSlotTarget(key, slot)
        targets.push(target)
        if (now - created < ISSUE_SETTLE_MS) return
        if (hasSeen(ISSUES_KEY, target)
          && !getFailedBehaviorLaunch(ISSUES_KEY, target)
          && !hasExpiredPreLaunchClaim(ISSUES_KEY, target)) return
        candidates.push({ issue, slot, target, order: created * REVIEWER_SLOTS.length + index, admissionKey, plannedSlots })
      })
      if (targets.length > 0) eligible.push({ issue, targets })
    }
  }
  // An unread repository is unknown, not empty: preserve its incidents.
  reconcileBehaviorDeadLetters(open, [ISSUES_KEY], currentOrganization()?.login, unreadRepositories)
  candidates.sort((a, b) => a.order - b.order)
  let logs: Promise<AgentLogSnapshot> | null = null
  const readLogs = () => (logs ??= readBehaviorLogSnapshot())
  const plan = await planIssueReviews(candidates, eligible, readLogs)
  for (const { ref, by } of plan.reviewed) {
    let settled: string | null = null
    for (const { issue, target } of candidates) {
      if (issueRef(`${issue.repo}#${issue.number}`) !== ref) continue
      // Exact parent receipts settle both launch and eligibility diagnostics.
      clearBehaviorFailure(ISSUES_KEY, `${target}:check`)
      clearBehaviorFailure(ISSUES_KEY, `${issue.repo}#${issue.number}:sub-issues`)
      // Its own review failing earlier is no longer an incident: it was reviewed.
      if (retireBehaviorDeadLettersForTarget(ISSUES_KEY, target) > 0) {
        clearBehaviorFailure(ISSUES_KEY, target)
        settled = `${issue.repo}#${issue.number}`
      }
      // A claim whose process died before launching gives way to the marker.
      if (hasExpiredPreLaunchClaim(ISSUES_KEY, target)) releaseSeen(ISSUES_KEY, target)
      if (hasSeen(ISSUES_KEY, target)) continue
      recordSeen(ISSUES_KEY, target)
      settled = `${issue.repo}#${issue.number}`
    }
    if (settled) console.log(`[behaviors] review-new-issues: ${settled} was reviewed as a sub-issue of ${by}`)
  }
  for (const { issue, slot, target, admissionKey, plannedSlots } of candidates) {
    if (!isRunnable(ISSUES_KEY) || behaviorAborted()) return
    const covers = plan.launch.get(issueRef(`${issue.repo}#${issue.number}`))
    if (!covers) continue
    // A full shared budget also stops the scan: later candidates wait for
    // the next tick instead of each recording a busy failure.
    if (runningIssueReviewCount() >= MAX_ISSUE_REVIEW_RUNS || !behaviorCheckSlots.available('behavior')) break
    const checkTarget = `${target}:check`
    if (!behaviorRetryDue(ISSUES_KEY, checkTarget)) continue
    try {
      if (await launchIssueReview(issue, slot, target, readLogs, covers, admissionKey, plannedSlots)) {
        clearBehaviorFailure(ISSUES_KEY, checkTarget)
      }
    } catch (error) {
      if (behaviorAborted()) return
      if (error instanceof BehaviorLogFeedError) throw error
      console.error(`[behaviors] review-new-issues step failed for ${target}:`, error)
      recordBehaviorFailure(ISSUES_KEY, 'operation', error, checkTarget)
    }
  }
}

async function reconcileIssueReviewClaims(): Promise<void> {
  const claims = listBehaviorLaunchClaims(ISSUES_KEY).filter((claim) => {
    if (claim.launchQuarantine !== 'invalid_result') return true
    retainClaimSafely(claim, claim.launchError || 'invalid agent result remains held')
    return false
  })
  const deadLetters = listBehaviorDeadLetters(500).filter(
    (letter) => letter.behavior === ISSUES_KEY && letter.callId !== null
      && !quarantineBlocksLogCorrection(letter.behavior, letter.target),
  )
  const failedClaims = failedBehaviorLaunches(ISSUES_KEY).filter((claim) => claim.launchQuarantine !== 'invalid_result')
  if (claims.length === 0 && deadLetters.length === 0 && failedClaims.length === 0) return

  let snapshot: AgentLogSnapshot
  try {
    snapshot = await readBehaviorLogSnapshot()
  } catch (error) {
    const message = `agent log reconciliation unavailable: ${error instanceof Error ? error.message : String(error)}`
    for (const claim of claims) quarantineClaim(claim, 'unreadable', message)
    for (const failed of failedClaims) quarantineFailedClaim(failed, 'unreadable', message)
    throw error
  }
  const logs = snapshot.entries
  for (const failed of failedClaims) {
    const call = logs.find((row) => row.id === failed.launchCallId)
    if (!quarantineFailedLog(snapshot, failed, call)) restoreReadableFailedClaim(failed, call, snapshot)
  }
  const catalogForCalls: Catalog | null = await loadCatalog().catch(() => null)
  const commented = (call: LogEntry | undefined) => call?.status.toLowerCase() === 'completed'
    && call.behavior === ISSUE_REVIEW_BEHAVIOR
    && call.action === 'commented'
    && call.outcome === 'commented'
    && Number.isFinite(Date.parse(String(call.completed_at || '')))

  // A dead letter whose exact call finished after all was a false alarm.
  let recoveredDeadLetter = false
  for (const letter of deadLetters) {
    const call = logs.find((row) => row.status.toLowerCase() === 'completed'
      && (row.id === letter.callId || (!!letter.correlationId && row.correlation_id === letter.correlationId)))
      ?? logs.find((row) => row.id === letter.callId)
    const failed = getFailedBehaviorLaunch(letter.behavior, letter.target)
    if (failed?.launchCallId === letter.callId && failed.launchCorrelationId === letter.correlationId
      && quarantineFailedLog(snapshot, failed, call)) continue
    if (call?.status.toLowerCase() === 'completed' && failed?.launchCallId === letter.callId
      && failed.launchCorrelationId === letter.correlationId
      && !clearCompletedUnreadableHold(failed, call, snapshot)) continue
    if (commented(call)
      && !logQuarantine(snapshot, { id: call!.id, correlationId: call!.correlation_id }, true)
      && call!.repo === letter.repo
      && String(call!.pr_id || '') === String(letter.pr)
      && call!.correlation_id === letter.correlationId) {
      if (retireBehaviorDeadLetter(letter.id)) {
        clearBehaviorFailure(ISSUES_KEY, letter.target)
        recoveredDeadLetter = true
      }
    }
  }
  if (recoveredDeadLetter && !listBehaviorDeadLetters(500).some((letter) => letter.behavior === ISSUES_KEY)) {
    clearBehaviorFailure(ISSUES_KEY)
  }

  for (const claim of claims) {
    if (claim.launchBehavior !== 'issue_review'
      || !claim.launchRepo
      || !Number.isSafeInteger(claim.launchPr)
      || claim.launchPr <= 0
      || claim.launchExpectedHead !== ''
      || !GITHUB_USERNAME_PATTERN.test(claim.launchActor)
      || claim.launchSource !== ISSUE_REVIEW_SOURCE
      || claim.launchCorrelationId !== claim.claimId
      || (claim.launchCallId !== null && !/^[0-9a-f]{32}$/.test(claim.launchCallId))) {
      deadLetterClaim(claim, 'launch correlation metadata is invalid; retained to prevent duplicate launch')
      continue
    }
    const requestedAtMs = Date.parse(claim.launchRequestedAt)
    if (!Number.isFinite(requestedAtMs)) {
      deadLetterClaim(claim, 'launch watermark is invalid; retained to prevent duplicate launch')
      continue
    }
    const candidates = logs.filter((row) => row.correlation_id === claim.launchCorrelationId)
    let call = claim.launchCallId
      ? candidates.find((row) => row.id.toLowerCase() === claim.launchCallId)
      : undefined
    const observed = call ?? (candidates.length === 1 ? candidates[0] : undefined)
    const quarantine = logQuarantine(snapshot, {
      ...claimLogIdentity(claim), id: claim.launchCallId ?? observed?.id ?? null,
    }, observed !== undefined)
    const ambiguousCompletion = claim.launchQuarantine === 'unreadable'
      ? logs.find((row) => row.status.toLowerCase() === 'completed'
        && (row.correlation_id === claim.launchCorrelationId || row.id === claim.launchCallId)
        && (!unambiguousAgentCall(snapshot, row)
          || (!!claim.launchCallId && row.id !== claim.launchCallId)
          || row.correlation_id !== claim.launchCorrelationId))
      : undefined
    if (ambiguousCompletion) {
      quarantineClaim(claim, 'invalid_result',
        'completed agent evidence conflicts with another record for the same launch',
        claim.launchCallId ?? ambiguousCompletion.id, quarantineEvidence(snapshot, claim, ambiguousCompletion).mayRun)
      continue
    }
    if (quarantine) {
      const evidence = quarantineEvidence(snapshot, claim, observed)
      quarantineClaim(claim, evidence.terminal ? 'invalid_result' : 'unreadable',
        `agent log row quarantined: ${evidence.terminal?.error || quarantine.error}`,
        claim.launchCallId ?? observed?.id ?? evidence.terminal?.id ?? null, evidence.mayRun)
      continue
    }
    if (claim.launchQuarantine === 'unreadable' && !observed) {
      retainClaimSafely(claim, claim.launchError || 'agent evidence remains unreadable')
      continue
    }
    if (!call) {
      if (claim.launchCallId) {
        if (Date.now() - requestedAtMs < BEHAVIOR_CLAIM_RENEWAL_MS) {
          retainClaimSafely(claim, 'awaiting linked agent call visibility')
        } else {
          deadLetterClaim(claim, 'linked agent call remained missing for the full launch lease; retained to prevent duplicate launch')
        }
        continue
      }
      if (candidates.length > 1) {
        deadLetterClaim(claim, `ambiguous correlation id matched ${candidates.length} agent calls; retained to prevent duplicate launch`)
        continue
      }
      if (candidates.length === 0) {
        if (Date.now() - requestedAtMs < BEHAVIOR_REGISTRATION_GRACE_MS) {
          retainClaimSafely(claim, 'awaiting agent call registration')
        } else if (activeClaims.get(claim.claimId)?.launched) {
          // The worker has not exited — a machine that slept can delay its
          // registration past the grace. Launching another now could post twice.
          retainClaimSafely(claim, 'worker still running; awaiting agent call registration')
        } else {
          // Nothing ran, so nothing was posted; the next scan may launch it
          // again, once.
          recordBehaviorDeadLetter(claim, 'agent call did not register before the launch deadline')
          if (releaseOwnedClaim(ISSUES_KEY, claim.target, claim.claimId)) {
            recordBehaviorFailure(ISSUES_KEY, 'worker', 'agent call did not register before the launch deadline', claim.target)
          }
        }
        continue
      }
      call = candidates[0]
      if (!linkBehaviorLaunchCallOwned(claim.key, claim.target, claim.claimId, call.id)) continue
      claim.launchCallId = call.id
    }

    const startedAtMs = Date.parse(agentCallStartedAt(call))
    if (call.behavior !== ISSUE_REVIEW_BEHAVIOR
      || call.repo !== claim.launchRepo
      || String(call.pr_id || '') !== String(claim.launchPr)
      || String(call.actor || '').toLowerCase() !== claim.launchActor.toLowerCase()
      || call.source !== claim.launchSource
      || call.correlation_id !== claim.launchCorrelationId
      || !Number.isFinite(startedAtMs)
      || startedAtMs < requestedAtMs) {
      quarantineClaim(claim, terminalAgentStatus(call.status) ? 'invalid_result' : 'unreadable',
        'linked agent call does not match the persisted launch contract; retained to prevent duplicate launch', call.id,
        quarantineEvidence(snapshot, claim, call).mayRun)
      continue
    }

    const status = call.status.toLowerCase()
    if (status === 'invalid' || call.error_code === 'invalid_agent_result') {
      quarantineClaim(claim, 'invalid_result', call.error || 'agent result is invalid', call.id,
        quarantineEvidence(snapshot, claim, call).mayRun)
      continue
    }
    if (claim.launchQuarantine === 'unreadable' && !unambiguousAgentCall(snapshot, call)) {
      retainClaimSafely(claim, claim.launchError || 'agent evidence remains ambiguous')
      continue
    }
    if (claim.launchQuarantine === 'unreadable' && status !== 'completed') {
      const recognized = RUNNING_AGENT_STATUSES.has(status) || FAILED_AGENT_STATUSES.has(status) || status === 'superseded'
      if (!recognized || !restoreReadableClaim(claim, call, snapshot)) {
        retainClaimSafely(claim, claim.launchError || 'agent evidence remains unreadable')
        continue
      }
    }
    if (status === 'completed') {
      if (!commented(call)) {
        const error = 'completed agent call is missing its commented outcome'
        quarantineClaim(claim, 'invalid_result', error, call.id, quarantineEvidence(snapshot, claim, call).mayRun)
        continue
      }
      reviewerSucceeded(call)
      dropActiveClaim(claim.claimId)
      if (completeIssueReviewLaunchOwned({
        key: claim.key,
        target: claim.target,
        claimId: claim.claimId,
        completedAt: String(call.completed_at),
      })) {
        captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
          state: 'completed', activity: 'settled', stateSource: 'native', outcome: 'commented',
          completedAt: call.completed_at })
        if (claim.launchQuarantine === 'unreadable') retireQuarantineIncident(claim)
        clearBehaviorFailure(ISSUES_KEY, claim.target)
      }
      continue
    }
    if (FAILED_AGENT_STATUSES.has(status)) {
      const message = call.error || `agent call terminated with status ${status}`
      if (closedTargetIncidentRetired(claim.key, claim.target, claim.launchCorrelationId)) {
        retainClaimSafely(claim, message)
        continue
      }
      if (releaseTrippedCall(ISSUES_KEY, claim, call)) {
        // A time-limit trip still relaunches the review once with the next
        // reviewer — but the attempt counts toward the retry bound, so
        // repeated time-limits hold instead of relaunching without end.
        // Account and rate-limit trips substitute reviewers on backoff and
        // stay uncounted, as documented.
        if (call.error_code === 'review_budget_exhausted') recordBehaviorDeadLetter(claim, message, call.id)
        continue
      }
      if (deadLetterClaim(claim, message)) {
        const posted = call.receipts !== null && call.receipts !== undefined
        if (call.error_code !== 'stopped' && (posted || !HELD_ISSUE_REVIEW_ERRORS.has(call.error_code || ''))) {
          recordBehaviorFailure(ISSUES_KEY, 'worker', message, claim.target,
            { errorCode: call.error_code, held: !issueFailureCanRetry(claim.target, call), callId: call.id })
        }
        if (call.error_code !== 'stopped' && needsClaude(catalogForCalls, call.model)) claudeAuth.observeProcessFailure(message)
      }
      continue
    }
    if (RUNNING_AGENT_STATUSES.has(status)) {
      if (Date.now() - requestedAtMs >= BEHAVIOR_CLAIM_RENEWAL_MS) {
        const message = `behavior launch exceeded ${BEHAVIOR_CLAIM_RENEWAL_MS}ms running limit`
        if (deadLetterClaim(claim, message)) recordBehaviorFailure(ISSUES_KEY, 'worker', message, claim.target)
        continue
      }
      setBehaviorLaunchErrorOwned(claim.key, claim.target, claim.claimId, null)
      renewSeenOwned(claim.key, claim.target, claim.claimId, BEHAVIOR_CLAIM_RENEWAL_MS)
      continue
    }
    if (status === 'superseded'
      && call.outcome === 'superseded'
      && call.error_code === 'review_target_closed'
      && call.action === null
      && call.head_sha === null
      && call.receipts == null
      && Number.isFinite(Date.parse(call.completed_at || ''))
      && unambiguousAgentCall(snapshot, call)) {
      // Caller proved seed closure, not a no-publication outcome. Keep
      // the terminal launch and Caller receipt evidence; do not release
      // its seen marker or infer that a conflicting worker stopped.
      if (completeClaimSafely(claim, call.error || 'review target closed')) {
        captureBehaviorOutcome({ nativeId: claim.launchCorrelationId, callId: call.id,
          state: 'superseded', activity: 'settled', stateSource: 'native',
          outcome: 'review_target_closed', completedAt: call.completed_at })
        clearBehaviorFailureKeepHold(ISSUES_KEY, claim.target)
      }
      continue
    }
    const message = `unrecognized agent call status "${status || 'missing'}"`
    if (deadLetterClaim(claim, message)) recordBehaviorFailure(ISSUES_KEY, 'worker', message, claim.target)
  }
}

// ── Replay checks ───────────────────────────────────────────────────────
// A replay from Swarm launches only what the scheduler itself would launch.
// It reads the target fresh, behind the same freshness gate and from the same
// datastore the scheduler reads, and applies the same check. A refusal names
// the check that failed; facts that cannot be read launch nothing.

const REPLAY_SKIPS: Record<Exclude<BehaviorAgentLaunch, 'issue_review'>, SkippableBehavior> = {
  pr_review: 'review-new-prs',
  pr_approve: 'approve-prs',
}

export class ReplayRefusedError extends HttpError {
  constructor(refusal: string) {
    super(409, `Replay refused: ${refusal}.`)
    this.name = 'ReplayRefusedError'
  }
}

export async function admitReplay(behavior: BehaviorAgentLaunch, repo: string, number: number): Promise<{ author: string, actor: string, accounts: ReturnType<typeof prAccounts>, reviewEnvironment?: NodeJS.ProcessEnv, reviewCap?: number } | void> {
  const owner = repo.split('/')[0].toLowerCase()
  const org = readyOrganizations().find((candidate) => candidate.login.toLowerCase() === owner)
  if (!org) throw new ReplayRefusedError(`${repo} does not belong to a ready GitHub account`)
  let author: string | undefined
  let actor: string | undefined
  let accounts: ReturnType<typeof prAccounts> | undefined
  let reviewEnvironment: NodeJS.ProcessEnv | undefined
  const refusal = await behaviorOrganization.run(org, async () => {
    try {
      await requireFreshDatastore()
      const pr = behavior === 'issue_review' ? null : await readPullRequest(repo, number)
      author = pr?.author
      const targetRefusal = behavior === 'issue_review'
        ? issueReviewRefusal(issueReviewPolicy(), repo, number, await readIssue(repo, number))
        : pullRequestRefusal(pullRequestPolicy(REPLAY_SKIPS[behavior]), repo, number, pr)
      if (targetRefusal || behavior === 'issue_review') return targetRefusal
      accounts = prAccounts()
      actor = configuredReviewer(author)
      reviewEnvironment = behavior === 'pr_approve' ? await automatedReviewEnvironment(repo, number, actor, accounts) : undefined
      if (!prAccountsMatch(accounts) || configuredReviewer(author) !== actor) return 'GitHub accounts changed; retry the replay'
      return await replayPublicationRefusal(behavior, repo, number, actor, author!, accounts)
    } catch (error) {
      throw new HttpError(502, `Replay could not check ${repo}#${number}: ${behaviorErrorMessage(error)}`)
    }
  })
  if (refusal) throw new ReplayRefusedError(refusal)
  if (author && actor && accounts) {
    return { author, actor, accounts, reviewEnvironment, reviewCap: getReviewCap() ?? DEFAULT_PR_REVIEW_CAP }
  }
}

// A replay carries no call identity — behavior, repository and number only —
// so the publication check is per target, not per obligation. Refuse while
// any worker owns the pull request, and refuse what live GitHub already
// shows as published on the current head, so a replay can never post a
// duplicate review. Each behavior replays only its own publication kind: a
// lost review verdict never blocks an approval replay, and a lost approval
// never blocks a review replay. Panel siblings share the agent account on
// one head, so a review another Caller row claims as its own receipt is not
// this replay's duplicate; only an outstanding failed slot on this head may
// retry beside a claimed sibling review. Dismissed reviews never count:
// re-approving after a dismissal is approve-prs's job. Reviews an older
// Caller reports only as a count cannot be placed, so they refuse like
// the retry path; zero reviews means nothing was published. An unreadable
// target throws, and the caller answers 502 with no launch.
//
// The reservation comes first, before the slow reads below: a scheduler
// tick in that window must see this replay coming, or it can launch first
// and this replay will duplicate it. The launch claim itself fences live
// reservations atomically, so either side loses cleanly. A refusal or a
// throw releases the reservation; an admission holds it through spawn,
// then leaves it to expire.
async function replayPublicationRefusal(
  behavior: 'pr_review' | 'pr_approve',
  repo: string,
  number: number,
  reviewer: string,
  author: string,
  accounts: ReturnType<typeof prAccounts>,
): Promise<string | null> {
  const reservedAt = Date.now()
  if (!reserveBehaviorReplay(repo, number, behavior, reservedAt)) {
    return `a ${behavior} replay is already in progress for ${repo}#${number}`
  }
  const stamp = new Date(reservedAt).toISOString()
  let refusal: string | null
  try {
    refusal = await replayTargetRefusal(behavior, repo, number, reviewer)
    if (!refusal && (!prAccountsMatch(accounts) || configuredReviewer(author) !== reviewer)) refusal = 'GitHub accounts changed; retry the replay'
  } catch (error) {
    releaseBehaviorReplay(repo, number, behavior, stamp)
    throw error
  }
  if (refusal) releaseBehaviorReplay(repo, number, behavior, stamp)
  return refusal
}

async function replayTargetRefusal(
  behavior: 'pr_review' | 'pr_approve',
  repo: string,
  number: number,
  reviewer: string,
): Promise<string | null> {
  if (hasActiveAgentLaunchForPr(repo, number)) {
    return `another behavior worker is still active on ${repo}#${number}`
  }
  const snapshot = await readBehaviorLogSnapshot()
  // Quarantined rows are absent from entries: unreadable identity is
  // uncertainty, never proof that no worker is active.
  if (snapshot.quarantined.some((row) => quarantinedLogMayMatch(row, { repo, prId: String(number) }))) {
    return `unreadable worker evidence for ${repo}#${number} cannot prove no worker is active`
  }
  if (snapshot.entries.some((row) => row.repo === repo && String(row.pr_id || '') === String(number)
    && RUNNING_AGENT_STATUSES.has(row.status.toLowerCase()))) {
    return `another PR worker is still active on ${repo}#${number}`
  }
  const activity = await checkReviewActivity(repo, number, reviewer, '1970-01-01T00:00:00Z')
  if (activity.reviewerReviewsSinceItems === null && activity.reviewerReviewsSince !== 0) {
    return `live GitHub evidence cannot prove no review by ${reviewer} is published on ${repo}#${number}`
  }
  if (activity.reviewerPendingReviews !== 0) {
    return `a review submission by ${reviewer} is still pending on ${repo}#${number}`
  }
  const head = activity.headSha
  const verdicts = behavior === 'pr_approve' ? ['APPROVED'] : ['COMMENTED', 'CHANGES_REQUESTED']
  const published = (activity.reviewerReviewsSinceItems ?? []).filter((review) =>
    review.commit === head && verdicts.includes(review.state))
  const claimed = new Set(snapshot.entries
    .filter((row) => row.repo === repo && String(row.pr_id || '') === String(number) && typeof row.review_id === 'number')
    .map((row) => row.review_id as number))
  const unclaimed = published.filter((review) => !claimed.has(review.id))
  if (unclaimed.length > 0) {
    return `review ${unclaimed.map((review) => review.id).join(', ')} by ${reviewer} is already published on ${head}`
  }
  if (behavior === 'pr_approve') {
    if (published.length > 0) return `approval ${published[0].id} by ${reviewer} is already published on ${head}`
  } else if (published.length > 0 && !failedReviewSlotWithoutOutcome(repo, number, head, reviewer)) {
    return `review ${published.map((review) => review.id).join(', ')} by ${reviewer} is already published on ${head}`
  }
  return null
}

// A failed review slot with no launch outcome keeps its replay admissible
// even after reconciliation retired its incident behind a sibling success:
// the incident is visibility, the claim row is the obligation.
function failedReviewSlotWithoutOutcome(repo: string, pr: number, head: string, actor: string): boolean {
  return !!cachedStatement(db, `
    SELECT 1 FROM behavior_seen
    WHERE key = 'review-new-prs' AND claim_id = '' AND launch_call_id IS NOT NULL
      AND launch_requested_at IS NOT NULL AND launch_error IS NOT NULL AND launch_outcome IS NULL
      AND launch_quarantine IS NULL AND launch_repo = ? AND launch_pr = ?
      AND lower(launch_expected_head) = ? AND lower(launch_actor) = ?
    LIMIT 1
  `).get(repo, pr, head.toLowerCase(), actor.toLowerCase())
}

// ── Public API ──────────────────────────────────────────────────────────

const enabledChanges = new Map<BehaviorKey, number>()

export async function setEnabled(key: BehaviorKey, enabled: boolean): Promise<void> {
  if (key === 'close-old-prs' && enabled && getCloseOldPrsDays() === null) {
    throw new Error('Close Old Pull Requests requires a positive whole number of days before enabling')
  }
  const lifecycle = behaviorAbortController?.signal
  const change = (enabledChanges.get(key) ?? 0) + 1
  enabledChanges.set(key, change)
  // Publish globally before waiting: every account's in-flight tick must see
  // disable at its next launch gate. A queued enable never republishes its
  // stale value after a newer settings request.
  setPersistedEnabled(key, enabled)
  if (enabled && key === 'review-new-prs') prepareInitialReviewBaselines()
  const organizations = enabled ? readyOrganizations() : getOrganizations()
  const pending = [...behaviorOperationTails.entries()]
    .filter(([scope]) => scope.endsWith(`:${key}`)).map(([, tail]) => tail)
  const updates = organizations.map((org) => behaviorOrganization.run(org, async () => {
    if (!enabled) clearBehaviorFailure(key)
    try {
      await serializeBehaviorOperation(key, async () => {
        await withBehaviorProcessLock(key, async () => {
          if (enabledChanges.get(key) !== change) return
          if (enabled && !isEnabled(key)) return
          if (key === 'review-new-prs' && enabled) {
            // Re-enabling resumes the completed ledger, including work opened
            // during the pause. Only a missing baseline needs initialization.
            migrateReviewNewPrsLedger()
            await initializeReviewBaseline()
            await reconcileBehaviorLaunchClaims(key)
          } else if (key === 'approve-prs') {
            if (enabled) await reconcileBehaviorLaunchClaims(key)
            else clearSeenExceptLaunched(key, org.login)
          } else if (key === 'review-new-issues' && enabled) {
            await reconcileIssueReviewClaims()
          }
        })
      })
    } catch (error) {
      if (lifecycle?.aborted === true || error instanceof BehaviorProcessLockContentionError || !enabled) throw error
      if (!isEnabled(key)) return
      recordBehaviorFailure(key, 'operation', error)
      if (!(error instanceof BehaviorLogFeedError) && !staleDatastoreFailure(error)) console.error(`[behaviors] ${org.login} ${key} enable reconciliation failed:`, error)
    }
  }))
  // Include removed accounts' existing work too. Disable is acknowledged only
  // once every operation that could have observed the old flag has settled.
  const results = await Promise.allSettled([...pending, ...updates])
  const failure = results.find((result) => result.status === 'rejected')
  if (failure?.status === 'rejected') throw failure.reason
}

export function setSetting(key: BehaviorKey, setting: BehaviorSetting): void {
  setPersistedSetting(key, setting)
}

const pauseChanges = new Map<BehaviorKey, number>()

// Pause the behavior until an ISO time, or clear the pause with null.
// The decision publishes first and this answers after operations that
// started under the old state have settled, like disabling — but with
// none of setEnabled's side effects: claims, seen state and backoff are
// kept, so work that arrives during the pause is handled on resume, and
// expiry never flips the saved on/off.
export async function setPaused(key: BehaviorKey, pausedUntil: string | null, by: PausedBy): Promise<void> {
  const change = (pauseChanges.get(key) ?? 0) + 1
  pauseChanges.set(key, change)
  if (pausedUntil === null) {
    setMeta(pausedUntilKey(key), '')
    setMeta(pausedByKey(key), '')
  } else {
    const at = Date.parse(pausedUntil)
    if (!Number.isFinite(at)) throw new Error('pausedUntil must be an ISO time or null')
    setMeta(pausedUntilKey(key), new Date(at).toISOString())
    setMeta(pausedByKey(key), by)
  }
  if (pauseChanges.get(key) !== change) return
  const pending = [...behaviorOperationTails.entries()]
    .filter(([scope]) => scope.endsWith(`:${key}`)).map(([, tail]) => tail)
  await Promise.allSettled(pending)
}

// Wall-clock-aligned ticker — mirrors src/config.ts startRefreshTicker.
// Fixed 60 s cadence here; the per-user UI refresh-rate (1m / 5m) is
// browser-only and not relevant to behavior cadence.
let tickerStarted = false
let tickTimer: ReturnType<typeof setTimeout> | null = null
let nextTickAtMs: number | null = null
let runtimeGeneration = 0
export const BEHAVIOR_TICK_MS = 60_000

export const BEHAVIOR_OPERATION_TIMEOUT_MS = 55_000
const BEHAVIOR_HEALTH_GRACE_MS = 5_000
let runtimeStartedAtMs: number | null = null
let lastTickAtMs: number | null = null
let lastTickCompletedAtMs: number | null = null

// Startup snapshots, enable snapshots, and ticks must not overtake each
// other. The database marker covers multiple processes; this tail also avoids
// needless duplicate CLI work inside one process.
const behaviorOperationTails = new Map<string, Promise<void>>()
const behaviorOperationStartedAt = new Map<string, number>()
const behaviorOperationClocks = new Map<string, BehaviorDeadline>()

function serializeBehaviorOperation<T>(
  key: BehaviorKey,
  operation: () => Promise<T>,
): Promise<T> {
  const scopeKey = operationKey(key)
  const releaseOperation = trackReleaseBackground('behavior')
  const previous = behaviorOperationTails.get(scopeKey) || Promise.resolve()
  const execute = async () => {
    const startedAt = Date.now()
    behaviorOperationStartedAt.set(scopeKey, startedAt)
    const clock = new BehaviorDeadline(BEHAVIOR_OPERATION_TIMEOUT_MS, CLI_UPDATE_TIMEOUT_MS)
    behaviorOperationClocks.set(scopeKey, clock)
    const deadline = clock.controller.signal
    const lifecycle = behaviorAbortController?.signal
    const signal = lifecycle ? AbortSignal.any([lifecycle, deadline]) : deadline
    behaviorOperationDeadline.set(signal, clock)
    const context = key === 'approve-prs' || key === 'review-new-prs' ? diagnosticIdentity() : undefined
    if (context) context.deadline = clock.expiresAt
    try {
      const result = await behaviorOperationSignal.run(signal, operation)
      if (signal.aborted) throw signal.reason
      return result
    } finally {
      // Provider preparation moves the effective deadline. Keep its live value
      // before cleanup, including when the tick returned on an aborted signal.
      if (context) context.deadline = clock.expiresAt
      clock.close()
      if (behaviorOperationStartedAt.get(scopeKey) === startedAt) {
        behaviorOperationStartedAt.delete(scopeKey)
        behaviorOperationClocks.delete(scopeKey)
      }
    }
  }
  const run = previous.then(execute, execute).finally(releaseOperation)
  const tail = run.then(() => undefined, () => undefined)
  behaviorOperationTails.set(scopeKey, tail)
  void tail.finally(() => {
    if (behaviorOperationTails.get(scopeKey) === tail) behaviorOperationTails.delete(scopeKey)
  })
  return run
}

export interface RunEnabledBehaviorsOptions {
  /** Scheduled ticks coalesce instead of queuing behind a busy behavior. */
  skipBusy?: boolean
  /** Scheduled ticks start each organization apart, spreading CLI bursts. */
  stagger?: boolean
  /** A freed check slot retries only the work that waits for one. */
  slotRetry?: boolean
}

const behaviorChains = new Map<string, BehaviorChainRuntime>()
const behaviorChainHealth = new Map<string, { lastSweepAt: number, error: string | null, stale?: boolean }>()
const behaviorChainOverlaps = new Map<string, { since: number, skips: number, warned: boolean }>()
// Measure from the first overlap, independent of check-slot retry frequency.
const CHAIN_SWEEP_PROGRESS_BUDGET_MS = 2 * BEHAVIOR_TICK_MS
const CHAIN_SWEEP_BUSY_MESSAGE = 'behavior chain sweep is already running'
class ChainSweepBusyError extends Error {}
export interface BehaviorChainCapacity {
  status: 'available' | 'unavailable'
  error: string | null
  reservedModelInvocations: number | null
  retainedModelInvocations: number | null
  modelInvocationLimit: number
  enabled: boolean | null
  mode: 'v1' | 'draining' | 'v2' | null
  intake: { seedMode: 'all' | 'label', label: string | null } | null
  processLocal: { behaviorRunning: number, allRunning: number, cap: number }
  resources: { budget: BehaviorResourceBudget | null, reserved: BehaviorResourceReservation, unaccounted: number } | null
}

/** Workspace-wide durable admissions, distinct from Manager worker Chats
 * and from the process-local semaphore's current holdings. */
export function getBehaviorChainCapacity(): BehaviorChainCapacity {
  const modelInvocationLimit = behaviorCheckSlots.laneCapacity('behavior')
  const slots = behaviorCheckSlots.stats()
  const processLocal = { behaviorRunning: slots.behaviorRunning, allRunning: slots.running, cap: slots.cap }
  try {
    const settings = getBehaviorChainSettings()
    const journal = behaviorChainJournal()
    const usage = journal.capacitySnapshot()
    const admission = readBehaviorResourceAdmission()
    const mode = journal.cutover().mode
    return { status: 'available', error: null, modelInvocationLimit, processLocal,
      reservedModelInvocations: usage.modelInvocations, retainedModelInvocations: usage.retainedModelInvocations, mode,
      enabled: settings.enabled && mode === 'v2' && nativeCleanupSupport().status === 'supported',
      resources: { budget: admission?.budget ?? null,
        reserved: { memoryBytes: usage.reservations.memoryBytes, diskBytes: usage.reservations.diskBytes },
        unaccounted: usage.reservations.unaccounted },
      intake: { seedMode: settings.seedMode, label: settings.seedMode === 'label' ? settings.label : null } }
  } catch (error) {
    return { status: 'unavailable', error: error instanceof Error ? error.message : String(error),
      modelInvocationLimit, processLocal, reservedModelInvocations: null, retainedModelInvocations: null, mode: null, enabled: null, intake: null, resources: null }
  }
}

export function getBehaviorChainRuntimeHealth() {
  return [...behaviorChainHealth].filter(([organization]) => organization !== '@cutover' || behaviorAdmissionDraining())
    .map(([organization, { lastSweepAt, error }]) => ({ organization, lastSweepAt, error }))
}
export function chainBehaviorKey(behavior: ChainBehavior): BehaviorKey | null {
  return ({ 'review-issue': 'review-new-issues', 'review-pr': 'review-new-prs', 'approve-pr': 'approve-prs',
    'implement-issue': 'implement-issues', 'repair-pr': 'repair-prs', 'retire-pr': 'repair-prs', 'refresh-pr-ci': 'repair-prs',
    'resolve-threads': 'resolve-unblocking', 'merge-pr': 'merge-prs', 'rerun-grey-ci': 'rerun-grey-ci' } as Partial<Record<ChainBehavior, BehaviorKey>>)[behavior] ?? null
}

async function runBehaviorChains(): Promise<void> {
  const configured = databaseGetMeta('behavior_chain_settings')
  if (!configured && (!cachedStatement(db, "SELECT 1 FROM sqlite_master WHERE name = 'behavior_chain_current'").get()
    || !cachedStatement(db, 'SELECT 1 FROM behavior_chain_current WHERE merged = 0 LIMIT 1').get())) return
  const org = currentOrganization()
  if (!org) return
  if (!loadedCatalog() && providerSignInFailure('codex')?.verifiedAt != null) await loadCatalog()
  const cleanup = nativeCleanupSupport()
  if (behaviorChainJournal().cutover().mode === 'v2' && ['unsupported', 'unavailable'].includes(cleanup.status)) {
    behaviorChainHealth.set('@native-cleanup', { lastSweepAt: Date.now(), error: cleanup.error })
  } else behaviorChainHealth.delete('@native-cleanup')
  let runtime = behaviorChains.get(org.login.toLowerCase())
  if (!runtime) {
    const roster = async (chainKey: string) => {
      // One chain draws one roster: every observation refresh re-reads the
      // same seeded draws, so a Random chain keeps exactly its N reviewers —
      // and one implementer — instead of admitting a new slot per refresh.
      const [issues, prs, approval, catalog] = await Promise.all([
        reviewPanel(getReviewers(ISSUES_KEY), 'issue_review', seededRandom(`${chainKey}:issue_review:panel`)),
        reviewPanel(getReviewers('review-new-prs'), 'pr_review', seededRandom(`${chainKey}:pr_review:panel`)),
        reviewChoice('pr_approve', seededRandom(`${chainKey}:pr_approve`)),
        loadCatalog(),
      ])
      if (issues.reviewers.length !== getReviewers(ISSUES_KEY) || prs.reviewers.length !== getReviewers('review-new-prs')) throw new Error('behavior chain reviewer count exceeds configured model slots')
      const model = (place: 'issue_implement' | 'pr_repair') => { const resolved = resolvePlace(catalog, place, getModelSettings(), seededRandom(`${chainKey}:${place}`)); return { ...resolved, recovery: resolved.model } }
      return { issueReviewers: issues.reviewers, prReviewers: prs.reviewers, implementer: model('issue_implement'), repairer: model('pr_repair'),
        approver: { slot: approval.slot, model: approval.model, recovery: approval.recovery }, reviewCap: getReviewCap() ?? DEFAULT_PR_REVIEW_CAP }
    }
    const operations = nativeChainOperations(org, {
      webhooks: {
        sequence: webhookDeliverySequence,
        closedPullWebhookPending,
        heldClosedPullWebhookIds: after => heldClosedPullWebhookIds(org.login, after),
      },
      roster,
      async resolve(decision, chainKey, chain, observation) {
        if (decision.checkpoint && decision.reviewer) {
          const catalog = await loadCatalog()
          return reviewModelAvailable(catalog, decision.reviewer.model) && claimReviewerTripProbe(decision.reviewer.model)
            ? decision.reviewer : null
        }
        if (decision.behavior === 'review-issue' || decision.behavior === 'review-pr') {
          const place = decision.behavior === 'review-issue' ? 'issue_review' : 'pr_review'
          const panel = await launchReviewPanel(getReviewers(decision.behavior === 'review-issue' ? ISSUES_KEY : 'review-new-prs'), place, `${chainKey}:${place}:panel`, true)
          const reviewer = panel.reviewers.find((entry) => entry.slot === decision.reviewer?.slot)
          if (!reviewer || !claimReviewerTripProbe(reviewer.model)) return null
          return reviewer
        }
        if (decision.behavior === 'approve-pr') {
          const approval = await approvalSlot()
          if (!approval || !claimReviewerTripProbe(approval.model)) return null
          return { ...approval, slot: decision.reviewer?.slot ?? approval.slot }
        }
        const models = await roster(chainKey)
        const selected = decision.behavior === 'repair-pr' ? models.repairer : models.implementer
        const place = decision.behavior === 'repair-pr' ? 'pr_repair' : 'issue_implement'
        const catalog = await loadCatalog()
        const slots = resolveSlots(catalog, getModelSettings().slots)
        const stored = getModelSettings().places?.[place]?.slot ?? 'primary'
        const ordered = stored === 'random' ? [...MODEL_SLOTS] : MODEL_SLOTS.slice(MODEL_SLOTS.indexOf(selected.slot))
        const attempts = chain.invocations.filter(invocation => invocation.behavior === 'repair-pr' && invocation.basis === decision.basis
          && invocation.slot === decision.reviewer?.slot && invocation.admissionSequence > chain.resumedAfterSequence
          && invocation.evidence?.status !== 'deferred')
        const exhausted = decision.behavior === 'repair-pr' && attempts.length === 2 && attempts.every(invocation => {
          const evidence = invocation.evidence
          const artifact = evidence?.artifact as Record<string, unknown> | null | undefined
          const argv = invocation.request.argv
          return invocation.state === 'settled' && !!invocation.callId && invocation.actor === decision.actor
            && invocation.model === selected.model && invocation.slot === selected.slot
            && invocation.request.context?.head === observation.pull?.head
            && invocation.request.context?.reviewRevision === observation.pull?.reviewRevision
            && argv.includes('--expected-issue-revision') && argv[argv.indexOf('--expected-issue-revision') + 1] === observation.issue.revision
            && evidence?.status === 'failed' && evidence.action === 'not_started' && evidence.outcome === 'preflight_failed'
            && evidence.error_code === 'atomic_work_execution_budget_exhausted'
            && artifact?.phase === 'executing'
            && [artifact.plan_sha, artifact.publication_head, artifact.replies_started, artifact.publication, artifact.result,
              artifact.receipts, evidence.receipts, evidence.review_id, evidence.head_sha, evidence.publicationPlan,
              evidence.publicationResume, evidence.publicationReceipt, evidence.nativeActionReceipt].every(value => value == null)
            && resourceReleaseProven(evidence, true)
        })
        const candidates = [selected.model, ...ordered.map((slot) => slots[slot])]
          .filter(identity => isPlaceModel(catalog, place, identity) && reviewModelAvailable(catalog, identity))
        // Spend the existing final attempt on an alternate without changing its retry slot or basis.
        const model = (exhausted ? candidates.find(identity => identity !== selected.model) : null) ?? candidates[0]
        if (!model || !claimReviewerTripProbe(model)) return null
        const slot = stored === 'random' && !exhausted ? (MODEL_SLOTS.find((candidate) => slots[candidate] === model) ?? selected.slot) : selected.slot
        return { slot, model, recovery: model }
      },
      async prepare(identities) {
        const catalog = loadedCatalog()
        if (!catalog) throw new Error('native model selection requires its loaded catalog')
        // Scheduled account health owns its probes. This admission only reads
        // that result; per-Call CLI preparation runs inside Caller's boundary.
        const status = claudeAuth.snapshot().status
        if (identities.some((identity) => needsClaude(catalog, identity)) && status !== 'authenticated') {
          throw new ClaudeAuthReadinessError(status)
        }
        return { ...claudeSubscriptionEnvironment(), ...nativeReviewEnvironment() }
      },
      borrow() {
        return behaviorCheckSlots.tryAcquire('behavior')
      },
      available: () => { const available = behaviorCheckSlots.available('behavior'); if (!available) checkSlotRetryPending = true; return available },
      availableSlots: () => behaviorCheckSlots.availableSlots('behavior'),
      capacity: () => behaviorCheckSlots.laneCapacity('behavior'),
      permitted(chain, decision) {
        if (!tickerStarted || behaviorAbortController?.signal.aborted || !getBehaviorChainSettings().enabled || releaseBackgroundPaused()) return false
        const key = chainBehaviorKey(decision.behavior)
        if (key && !isRunnable(key)) return false
        const pull = chain.observation?.pull as { number?: number, state: string, draft: boolean } | null | undefined
        if (key && isSkippableBehavior(key) && pull?.number && pullRequestRefusal(pullRequestPolicy(key), chain.repository, pull.number,
          { author: chain.author, status: pull.state, draft: pull.draft })) return false
        return true
      },
      note: (behavior) => {
        const key = chainBehaviorKey(behavior)
        return key ? noteArgs(key)[1] ?? '' : ''
      },
      reviewScope: (chain, pull) => repairReportReviewScope(db, chain, pull.number),
      reviewContinuation: model => continuationModel(loadedCatalog(), model) && nativeReviewContinuationSupported(),
      severity: (behavior) => getSetting(behavior === 'approve-pr' ? 'approve-prs' : 'review-new-prs'),
      authenticationRejected(call) {
        if (reviewContinuationCode(call.error_code) || yieldedReview(call)) return
        observeProviderRejection(call)
        // The new signin trip needs provider evidence: local interface
        // diagnostics must not trip the reviewer. (reviewAccountFailure
        // itself stays unscoped: reviewerTripKind already excludes the
        // local-inspection case and still trips balance on interface
        // diagnostics in other phases.)
        if (reviewAccountFailure(call) === 'signin' && call.action === 'not_started' && postedNothing(call)
          && (!call.diagnostic || call.diagnostic.operation.startsWith('provider.'))) {
          const identity = tripIdentity(call)
          if (identity) tripReviewer(call.behavior === 'pr_review' || call.behavior === 'pr_approve' ? 'review-new-prs' : ISSUES_KEY,
            identity, 'signin', call.id)
        }
      },
      received(invocation, call) {
        observeProviderRejection(call)
        if (call.error_code === 'native_cleanup_failed') invalidateNativeCleanup(call.error || 'Native cleanup verification failed')
        if (invocation.model === null) return
        if (call.status === 'completed') reviewerSucceeded(call)
        else tripReviewerForCall(invocation.behavior === 'review-pr' || invocation.behavior === 'approve-pr' ? 'review-new-prs' : ISSUES_KEY, call)
      },
      authRecovered(invocation) {
        const failure = providerSignInFailure('codex')
        if (!failure) return false
        const catalog = loadedCatalog()
        const admittedProvider = catalog?.models.find(model => model.identity === invocation.model)?.provider
        const rejectedProvider = catalog?.models.find(model => model.identity === failure.model)?.provider
        // The recovery route still names the Claude primary on the admitted
        // invocation while the rejection names the Codex recovery model.
        // Caller only writes authentication_failed for Codex, so that code
        // proves the route when the catalog is unavailable after a restart.
        const isCodex = admittedProvider === 'codex' || rejectedProvider === 'codex'
          || ((admittedProvider === undefined || rejectedProvider === undefined)
            && invocation.evidence?.error_code === 'authentication_failed')
        if (!isCodex) return false
        const completedAt = invocation.evidence?.completedAt
        const diagnostic = invocation.evidence?.diagnostic as LogEntry['diagnostic']
        const recovered = failure.verifiedAt !== null && failure.verifiedAt > failure.rejectedAt
          && typeof completedAt === 'number' && completedAt >= failure.since && completedAt <= failure.rejectedAt
          && diagnostic?.operation === 'provider.review' && diagnostic.context.submission === 'none'
          && invocation.evidence?.error_code === 'authentication_failed'
        if (!recovered) return false
        // A failed Connect-triggered verification retains its resolving Connect
        // separately: a successful review Call that completed before the
        // failure and is reconciled later must still read as operator help
        // even after a newer Connect overwrites verificationLogin.
        const claimedAt = failure.verificationLogin !== null ? Number(failure.verificationLogin) : null
        const retainedRaw = (failure as { retainedVerificationLogin?: string | null }).retainedVerificationLogin ?? null
        const retainedAt = retainedRaw !== null ? Number(retainedRaw) : null
        const reconnectAt = failure.reconnectedAt !== null && failure.reconnectedAt > failure.rejectedAt
          && failure.reconnectedAt <= failure.verifiedAt! ? failure.reconnectedAt
          : claimedAt !== null && Number.isSafeInteger(claimedAt) && claimedAt > failure.rejectedAt && claimedAt <= failure.verifiedAt! ? claimedAt
          : retainedAt !== null && Number.isSafeInteger(retainedAt) && retainedAt > failure.rejectedAt && retainedAt <= failure.verifiedAt! ? retainedAt : null
        return reconnectAt !== null
          ? { origin: 'operator', intervention: { callId: failure.callId, at: reconnectAt, verifiedAt: failure.verifiedAt! } }
          : { origin: 'unknown' }
      },
      async reviews(repository, number) {
        const { readWorkReviews } = await import('./chat/control')
        const target = { repo: repository, number, kind: 'pull' as const, url: `https://github.com/${repository}/pull/${number}` }
        let cursor = { reviewAfter: 0, commentAfter: 0 }
        const revisions = new Map<string, unknown>()
        for (;;) {
          const page = await readWorkReviews(target, cursor)
          if (!page) throw new Error('behavior chain cannot read existing review observations')
          if (!page.found) return chainBasis(['datastore-not-yet-indexed', repository, number])
          addReviewBasis(revisions, page, getSettings().me)
          if (!page.truncated) break
          if (!page.page || (page.page.reviewAfter === cursor.reviewAfter && page.page.commentAfter === cursor.commentAfter)) throw new Error('behavior chain review pagination did not advance')
          cursor = page.page
        }
        return chainBasis([...revisions].sort(([a], [b]) => a.localeCompare(b)))
      },
      async existing(seeds) {
        const existing = new Set<string>()
        if (!seeds.length) return existing
        const wanted = new Set(seeds.map((seed) => `${seed.repository.toLowerCase()}#${seed.number}`))
        if (cachedStatement(db, "SELECT 1 FROM sqlite_master WHERE name = 'chat_work_bindings'").get()) {
          for (const row of db.prepare('SELECT target FROM chat_work_bindings').iterate() as Iterable<{ target: string }>) {
            const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9][0-9]*)$/.exec(row.target)
            if (match) existing.add(`${match[1].toLowerCase()}#${match[2]}`)
          }
        }
        const { readOpenPrClosingRefs } = await import('./chat/control')
        let cursor: { repo: string, number: number } | undefined
        for (;;) {
          const page = await readOpenPrClosingRefs(org, cursor)
          if (!page) throw new Error('existing issue-to-PR ownership observations are unavailable')
          // Keep positive matches. Each seed still checks its existing PRs
          // directly in GitHub before an invocation can be admitted.
          for (const pr of page.prs) for (const ref of pr.closing) { const key = `${ref.repo.toLowerCase()}#${ref.number}`; if (wanted.has(key)) existing.add(key) }
          if (!page.more) break
          const last = page.next ?? page.prs.at(-1)
          if (!last || (cursor?.repo === last.repo && cursor?.number === last.number)) throw new Error('existing PR ownership pagination did not advance')
          cursor = { repo: last.repo, number: last.number }
        }
        return existing
      },
      wake() { checkSlotRetryPending = true; onCheckSlotReleased() },
    })
    runtime = new BehaviorChainRuntime(behaviorChainJournal(), { ...operations,
      implementationAdmission: (chain, observation) => implementationReportAdmission(db, behaviorChainJournal(), chain, observation, async source => {
        await requireFreshDatastore()
        return operations.observe(source)
      }),
      permitted: (chain, decision) => !repairReportImplementationFence(db, chain, decision.behavior) && operations.permitted(chain, decision),
      recoverReport: (chain, observation) => recoverReportedRepair(db, behaviorChainJournal(), chain, observation, async (target, verifyConflict) => {
        await requireFreshDatastore()
        return operations.observe(target, verifyConflict)
      }, () => tickerStarted && !behaviorAbortController?.signal.aborted && !releaseBackgroundPaused()
        && behaviorChainJournal().cutover().mode === 'v2' && getBehaviorChainSettings().enabled, behaviorAbortController?.signal),
      reportHold: chain => reportRepairExhaustion(db, behaviorChainJournal(), chain, async () => {
        await requireFreshDatastore()
        return operations.observe(chain)
      }, () => tickerStarted && !behaviorAbortController?.signal.aborted && !releaseBackgroundPaused()
        && behaviorChainJournal().cutover().mode === 'v2' && getBehaviorChainSettings().enabled),
      enabled: () => behaviorChainJournal().cutover().mode === 'v2'
        && nativeCleanupSupport().status === 'supported' && operations.enabled() })
    behaviorChains.set(org.login.toLowerCase(), runtime)
  }
  const directory = dirname(behaviorProcessLockPath(ISSUES_KEY))
  // A try-lock: a zero timeout also exempts lock setup from the deadline, so a
  // stalled controller delays this sweep instead of losing it to a false overlap.
  await withProcessLock({
    path: join(directory, `.poise-${org.login.toLowerCase()}-behavior-chain-runtime-lock.sqlite3`),
    timeoutMs: 0,
    timeoutMessage: CHAIN_SWEEP_BUSY_MESSAGE,
    errorFactory: (message, cause) => message === CHAIN_SWEEP_BUSY_MESSAGE
      ? new ChainSweepBusyError(message)
      : new ProcessLockError(message, { cause }),
  }, async () => {
    const release = trackReleaseBackground('behavior')
    try { await runtime!.run() } finally { release() }
  })
}

async function runBehaviorCycle(
  key: BehaviorKey,
  operation: () => Promise<boolean>,
): Promise<void> {
  const cycle = async () => {
    const lifecycle = behaviorAbortController?.signal
    if (readBehaviorFailure(key)?.kind === 'worker') clearBehaviorFailure(key)
    try {
      const context = diagnosticIdentity()
      const run = () => serializeBehaviorOperation(key, operation)
      // A target can attach its identity to the shared deadline exception.
      // Reattach the sweep identity before failure bookkeeping and capture.
      const recovered = context && (key === 'approve-prs' || key === 'review-new-prs')
        ? await withNoticeDiagnosticIdentity(context, run) : await run()
      if (recovered || readBehaviorFailure(key)?.kind === 'operation') {
        clearBehaviorFailure(key)
      }
      clearBehaviorDeferral(key)
    } catch (error) {
      if (error instanceof BehaviorProcessLockContentionError) {
        recordBehaviorDeferral(key, error)
        return
      }
      if (lifecycle?.aborted !== true) {
        recordBehaviorFailure(key, 'operation', error)
        if (!(error instanceof BehaviorLogFeedError) && !staleDatastoreFailure(error)) {
          const deferred = (key === 'approve-prs' || key === 'review-new-prs') && error instanceof DOMException && error.name === 'TimeoutError'
            && diagnosticIdentity()?.progress?.disposition === 'deferred'
          const report = deferred ? console.warn : console.error
          report(`[behaviors] ${key} operation failed:`, error)
        }
      }
    }
  }
  return key === 'approve-prs' || key === 'review-new-prs' ? withNoticeDiagnosticIdentity({
    correlationId: randomUUID(), behavior: key, target: null, repository: null, account: null,
    organization: currentOrganization()?.login, phase: 'reconciliation',
  }, cycle) : cycle()
}

// A Caller exit is a wake-up, not proof that its resources or publication
// settled. Run the same reconciliation and admission gates as the tick, with
// a fresh Caller snapshot. Only the PRs that exited need immediate admission;
// the normal tick retains discovery and fairness for the rest of the org.
const pendingReviewExitSweeps = new Map<string, { generation: number, targets: Set<string> }>()
function requestReviewExitSweep(behavior: 'review-new-prs' | 'approve-prs', org: Organization | null, target: string): void {
  const key = `${org?.login.toLowerCase() ?? 'legacy'}:${behavior}`
  if (!tickerStarted) return
  const generation = runtimeGeneration
  const pending = pendingReviewExitSweeps.get(key)
  if (pending?.generation === generation) { pending.targets.add(target); return }
  const request = { generation, targets: new Set([target]) }
  pendingReviewExitSweeps.set(key, request)
  setImmediate(() => {
    behaviorOrganization.run(org, () => behaviorOperationSignal.exit(() => sharedPrListing.exit(() => {
      const allowed = () => tickerStarted && runtimeGeneration === generation && !behaviorAborted()
        && !releaseBackgroundPaused() && !releaseSwitchPending() && !behaviorAdmissionDraining() && isEnabled(behavior)
      const drain = async () => {
        try {
          while (request.targets.size && allowed()) {
            const targets = new Set(request.targets)
            request.targets.clear()
            await runBehaviorCycle(behavior, async () => {
              // The sweep may have waited behind another operation or a shutdown.
              if (!allowed()) return false
              if (behavior === 'review-new-prs') {
                await tickReviewNewPrs(true, targets)
                return listBehaviorLaunchClaims(behavior).length === 0
              }
              return await withBehaviorProcessLock('approve-prs', async () => {
                await reconcileBehaviorLaunchClaims('approve-prs', true)
                if (claudeAuth.snapshot().status !== 'authenticated' && !await approvalSlot()) return false
                await tickApprovePrs(targets)
                return listBehaviorLaunchClaims(behavior).length === 0
              })
            })
          }
        } finally {
          if (pendingReviewExitSweeps.get(key) === request) pendingReviewExitSweeps.delete(key)
        }
      }
      void drain().catch((error) => {
        console.error('[behaviors] review exit sweep failed:', error)
      })
    })))
  })
}

export async function runEnabledBehaviorsOnce(
  options: RunEnabledBehaviorsOptions = {},
): Promise<void> {
  const lifecycle = behaviorAbortController?.signal
  if (!behaviorOperationSignal.getStore() && lifecycle) {
    return behaviorOperationSignal.run(lifecycle, () => runEnabledBehaviorsOnce(options))
  }
  if (behaviorAborted()) return
  if (releaseBackgroundPaused() || releaseSwitchPending()) return
  if (behaviorOrganization.getStore() === undefined) restoreReviewCheckSlots()
  prepareInitialReviewBaselines()
  if (behaviorOrganization.getStore() === undefined) {
    if (reviewClearanceConfigured() && readyOrganizations().some(org => org.login.toLowerCase() === 'autonomio')) {
      const release = trackReleaseBackground('behavior')
      try {
        await runReviewClearance(getSettings(), async chain => {
          const panel = await reviewPanel(getReviewers('review-new-prs'), 'pr_review',
            seededRandom(`${chain.repository}#${chain.issue}:pr_review:panel`))
          if (panel.reviewers.length !== getReviewers('review-new-prs')) throw new Error('Review clearance panel is incomplete')
          return panel.reviewers
        })
        behaviorChainHealth.delete('@review-clearance')
      } catch (error) {
        const message = behaviorErrorMessage(error)
        behaviorChainHealth.set('@review-clearance', { lastSweepAt: Date.now(), error: message })
        console.error(`[behaviors] review clearance failed: ${message}`)
      } finally { release() }
    }
    if (behaviorAdmissionDraining()) {
      await Promise.allSettled(readyOrganizations().map((org) =>
        behaviorOrganization.run(org, reconcileClosedTargetIncidents)))
      if (behaviorAborted()) return
      const configuration = () => JSON.stringify([getSettings().me, getSettings().agentAccount,
        getOrganizations().map((org) => [org.login.toLowerCase(), org.datastorePath]).sort()])
      const expectedConfiguration = configuration()
      try {
        await requireNativeCleanup()
        await advanceBehaviorCutover(behaviorChainJournal(), async () => {
        const pulls: string[] = []
        const { readOpenPrClosingRefs } = await import('./chat/control')
        const organizations = getOrganizations()
        if (readyOrganizations().length !== organizations.length) throw new Error('Cutover waits for every followed organization to be ready')
        for (const org of organizations) {
          await runDatastoreHealth(org, { timeoutMs: 30_000 })
          let cursor: { repo: string, number: number } | undefined
          for (;;) {
            const page = await readOpenPrClosingRefs(org, cursor)
            if (!page || page.incomplete || (page.truncated && !page.more) || page.prs.some((pr) => pr.closingTruncated)) throw new Error('Cutover cannot establish complete legacy PR ownership')
            for (const pr of page.prs) {
              if (pr.repo.split('/')[0].toLowerCase() !== org.login.toLowerCase()) throw new Error('Cutover PR observation escaped its followed organization')
              if (!behaviorChainOwner(pr.repo, pr.number, 'pull', pr)) pulls.push(`${pr.repo}#${pr.number}`)
            }
            if (!page.more) break
            const last = page.next ?? page.prs.at(-1)
            if (!last || (cursor?.repo === last.repo && cursor?.number === last.number)) throw new Error('Cutover PR pagination did not advance')
            cursor = { repo: last.repo, number: last.number }
          }
        }
        return pulls
      }, behaviorCutoverBlockers, () => {
        if (configuration() !== expectedConfiguration) throw new Error('Cutover accounts or organizations changed during discovery; waiting for a fresh boundary')
        // A confirmed integrity failure fences admissions until an explicit resume.
        // The cutover may still complete, but it must not re-enable invocations.
        if (databaseGetMeta(BEHAVIOR_CHAIN_INTEGRITY_HOLD_KEY) === '1') return
        databaseSetMeta('behavior_chain_settings', JSON.stringify({ ...getBehaviorChainSettings(), enabled: true }))
      })
        behaviorChainHealth.delete('@cutover')
      } catch (error) {
        behaviorChainHealth.set('@cutover', { lastSweepAt: Date.now(), error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    // This sweep is the retry a shed launch waits for; a shed inside it
    // re-arms the wake below. Cleared once for the whole fan-out: a later
    // staggered organization must not erase an earlier one's retry.
    checkSlotRetryPending = false
    // The run ledger is global, not per organization: reap once before the
    // fan-out. Abandoned direct runs close as interrupted with their
    // completion unknown, never deleted.
    reapAbandonedDirectBehaviorRuns()
    const orgs = readyOrganizations()
    await Promise.allSettled(orgs.map((org, index) => (async () => {
      if (options.stagger && index > 0) {
        await new Promise((resolve) => setTimeout(resolve, BEHAVIOR_ORG_STAGGER_MS * index))
        if (!tickerStarted || releaseBackgroundPaused()) return
      }
      return behaviorOrganization.run(org, () => runEnabledBehaviorsOnce(options))
    })()))
    return
  }
  const org = currentOrganization()
  if (!org || !readyOrganizations().some((candidate) => candidate.login.toLowerCase() === org.login.toLowerCase()
    && candidate.datastorePath === org.datastorePath)) return
  // This tick's PR behaviors share one open-PR listing, dropped when the
  // tick ends.
  return sharedPrListing.run({ promise: null, author: '' }, async () => {
    const reconciliation = reconcileClosedTargetIncidents()
    if (behaviorAdmissionDraining()) return reconciliation
    const organization = org.login.toLowerCase()
    let sweepSkipped = false
    try {
      await runBehaviorChains()
      behaviorChainHealth.set(organization, { lastSweepAt: Date.now(), error: null })
    } catch (error) {
      if (error instanceof ChainSweepBusyError) {
        sweepSkipped = true
        const overlap = behaviorChainOverlaps.get(organization) ?? { since: Date.now(), skips: 0, warned: false }
        overlap.skips += 1
        behaviorChainOverlaps.set(organization, overlap)
        const elapsedMs = Date.now() - overlap.since
        if (!overlap.warned && elapsedMs > CHAIN_SWEEP_PROGRESS_BUDGET_MS) {
          overlap.warned = true
          console.warn(`[behaviors] behavior chain sweep overlap exceeded ${CHAIN_SWEEP_PROGRESS_BUDGET_MS}ms progress budget for ${org.login}: skipped ticks: ${overlap.skips}; elapsed: ${elapsedMs}ms`)
        }
      } else {
        const message = behaviorErrorMessage(error)
        const stale = !!staleDatastoreFailure(error)
        behaviorChainHealth.set(organization, { lastSweepAt: Date.now(), error: message, stale })
        const recorded = error instanceof CallerReceiptStoreError && error.diagnosticRecorded
        if (!stale && !recorded) {
          const code = classifyBehaviorDiagnostic(message).code
          const transient = message.startsWith('behavior observation failed for ')
            && ['upstream_unavailable', 'network_interruption'].includes(code)
          const report = transient ? console.warn : console.error
          report(`[behaviors] behavior chain failed for ${org.login}: ${message}`)
        }
      }
    }
    if (!sweepSkipped) {
      const overlap = behaviorChainOverlaps.get(organization)
      if (overlap) {
        behaviorChainOverlaps.delete(organization)
        console.log(`[behaviors] behavior chain sweep overlap ended for ${org.login}: skipped ticks: ${overlap.skips}; elapsed: ${Date.now() - overlap.since}ms`)
      }
    }
    const operations: Promise<void>[] = [reconciliation]
    if (isEnabled('review-new-prs')
      && (!options.skipBusy || !behaviorOperationTails.has(operationKey('review-new-prs')))) {
      // review-new-prs manages its own phased lock inside tickReviewNewPrs:
      // reconcile, then prepare and spawn unlocked around a short claim
      // critical section.
      operations.push(runBehaviorCycle('review-new-prs', async () => {
        await tickReviewNewPrs()
        return listBehaviorLaunchClaims('review-new-prs').length === 0
      }))
    }
    if (isEnabled('approve-prs')
      && (!options.skipBusy || !behaviorOperationTails.has(operationKey('approve-prs')))) {
      operations.push(runBehaviorCycle('approve-prs', async () => {
        return await withBehaviorProcessLock('approve-prs', async () => {
          await reconcileBehaviorLaunchClaims('approve-prs')
          if (claudeAuth.snapshot().status !== 'authenticated' && !await approvalSlot()) return false
          await tickApprovePrs()
          return listBehaviorLaunchClaims('approve-prs').length === 0
        })
      }))
    }
    if (isEnabled('review-new-issues')
      && (!options.skipBusy || !behaviorOperationTails.has(operationKey('review-new-issues')))) {
      operations.push(runBehaviorCycle('review-new-issues', async () => {
        return await withBehaviorProcessLock('review-new-issues', async () => {
          await reconcileIssueReviewClaims()
          await tickReviewNewIssues()
          return listBehaviorLaunchClaims('review-new-issues').length === 0
        })
      }))
    }
    // The behaviors below take no check slot, and each reads GitHub for every
    // open pull request: they keep the minute cadence however often slots free.
    if (options.slotRetry) {
      await Promise.all(operations)
      return
    }
    if (isEnabled('resolve-unblocking')
      && (!options.skipBusy || !behaviorOperationTails.has(operationKey('resolve-unblocking')))) {
      operations.push(runBehaviorCycle('resolve-unblocking', async () => {
        return await withBehaviorProcessLock('resolve-unblocking', async () => {
          await tickResolveUnblocking()
          return true
        })
      }))
    }
    if (isEnabled('merge-prs')
      && (!options.skipBusy || !behaviorOperationTails.has(operationKey('merge-prs')))) {
      operations.push(runBehaviorCycle('merge-prs', async () => {
        return await withBehaviorProcessLock('merge-prs', async () => {
          await tickMergePrs()
          return true
        })
      }))
    }
    if (isEnabled('rerun-grey-ci')
      && (!options.skipBusy || !behaviorOperationTails.has(operationKey('rerun-grey-ci')))) {
      operations.push(runBehaviorCycle('rerun-grey-ci', async () => {
        return await withBehaviorProcessLock('rerun-grey-ci', async () => {
          await tickRerunGreyCi()
          return true
        })
      }))
    }
    if (isEnabled('close-old-prs')
      && (!options.skipBusy || !behaviorOperationTails.has(operationKey('close-old-prs')))) {
      operations.push(runBehaviorCycle('close-old-prs', () => withBehaviorProcessLock('close-old-prs', async () => {
        await tickCloseOldPrs()
        return true
      })))
    }
    await Promise.all(operations)
  })
}

function scheduleNextTick(generation: number) {
  if (!tickerStarted || generation !== runtimeGeneration) return
  if (tickTimer) clearTimeout(tickTimer)
  const now = Date.now()
  const nextBoundary = Math.ceil((now + 1) / BEHAVIOR_TICK_MS) * BEHAVIOR_TICK_MS
  nextTickAtMs = nextBoundary
  tickTimer = setTimeout(() => {
    tickTimer = null
    nextTickAtMs = null
    if (!tickerStarted || generation !== runtimeGeneration) return
    lastTickAtMs = Date.now()
    behaviorLedgerHeartbeat()
    // Rearm before external work. One slow scan can no longer silence the
    // scheduler; the next tick skips only behaviors that are still busy.
    scheduleNextTick(generation)
    void runEnabledBehaviorsOnce({ skipBusy: true, stagger: true }).then(
      () => {
        if (tickerStarted && generation === runtimeGeneration) {
          lastTickCompletedAtMs = Date.now()
        }
      },
      (err) => {
        if (tickerStarted && generation === runtimeGeneration) {
          lastTickCompletedAtMs = Date.now()
        }
        console.error('[behaviors] tick handler error:', err)
      },
    )
  }, Math.max(0, nextBoundary - now))
}

export interface BehaviorsRuntimeHealth {
  status: 'ok' | 'degraded'
  runtimeError: string | null
  running: boolean
  startedAt: string | null
  lastTickAt: string | null
  lastTickCompletedAt: string | null
  busy: Array<{ behavior: BehaviorKey, since: string, org?: string, phase?: 'provider-preparation', deadlineAt?: string }>
  failures: Array<{
    org?: string
    behavior: BehaviorKey
    target?: string
    kind: BehaviorFailureKind
    consecutiveFailures: number
    /** When this run of failures began, for how long it has stood. */
    failingSince: string
    lastFailureAt: string
    nextRetryAt: string
    error?: string
    diagnostic?: DiagnosticClassification
    callId?: string
    correlationId?: string
    recovered?: boolean
  }>
  holds: Array<{
    org?: string
    repo: string
    actor?: string
    error: string
    heldAt: string
    nextRecheckAt: string
  }>
  datastore: DatastoreFreshness
  identity: {
    status: 'valid' | 'invalid'
    actor: string | null
    error: string | null
  }
  deadLetters: ReturnType<typeof listBehaviorIncidents>
  /** Main-thread stall in the current minute window; spikes mark CLI fan-out. */
  eventLoop: EventLoopDelayStats
  /** Shared heavy-work budget: turns and behavior runs draw from one pool;
   *  `callerLaunches` counts live agent-interface children, including manual
   *  runs outside the budget. */
  checkSlots: CheckSlotStats & { callerLaunches: number }
  /** Manager worker slots in use versus target, and the labelled backlog. */
  workerCapacity: WorkerCapacity
  chainCapacity: BehaviorChainCapacity
}

function scopedBehaviorsRuntimeHealth(chainCapacity: BehaviorChainCapacity): BehaviorsRuntimeHealth {
  // Each behavior's switch, read once for this report: the checks below ask
  // again and again, and each ask read every account afresh.
  const ready = readyOrganizations()
  const switches = new Map<BehaviorKey, boolean>()
  const enabled = (key: BehaviorKey): boolean => {
    let on = switches.get(key)
    if (on === undefined) switches.set(key, on = isEnabled(key, ready))
    return on
  }
  const now = Date.now()
  const busyEntries = [...behaviorOperationStartedAt.entries()].filter(([key]) => key.startsWith(`${currentOrganization()?.login.toLowerCase() ?? 'legacy'}:`))
  const busy = busyEntries.map(([key, since]) => ({
    behavior: key.slice(key.indexOf(':') + 1) as BehaviorKey,
    since: new Date(since).toISOString(),
    ...(behaviorOperationClocks.get(key)?.preparing ? { phase: 'provider-preparation' as const } : {}),
    deadlineAt: new Date(behaviorOperationClocks.get(key)?.expiresAt ?? since + BEHAVIOR_OPERATION_TIMEOUT_MS).toISOString(),
  }))
  const heartbeatAt = lastTickAtMs ?? runtimeStartedAtMs
  const heartbeatStale = heartbeatAt === null
    || now - heartbeatAt > (2 * BEHAVIOR_TICK_MS) + BEHAVIOR_HEALTH_GRACE_MS
  const operationStale = busyEntries
    .some(([key, startedAt]) => now > (behaviorOperationClocks.get(key)?.expiresAt ?? startedAt + BEHAVIOR_OPERATION_TIMEOUT_MS) + BEHAVIOR_HEALTH_GRACE_MS)
  const staleEpisodes = openStaleMirrors(currentOrganization())
  const failures = BEHAVIOR_KEYS.flatMap((behavior) => {
    if (!enabled(behavior)) return []
    return [undefined, ...behaviorFailureTargets(behavior)].flatMap((target) => {
      const failure = readBehaviorFailure(behavior, target)
      let recovered = false
      if (failure?.kind === 'worker' && failure.diagnostic?.severity === 'info' && target
        && cachedStatement(db, 'SELECT 1 FROM behavior_seen WHERE key = ? AND target = ? AND launch_quarantine IS NOT NULL')
          .get(behavior, target)) {
        failure.diagnostic = diagnosticClassification('held_result')
      }
      if (failure?.kind === 'worker' && failure.diagnostic?.severity === 'info' && target) {
        const ref = /^([^#]+)#(\d+)/.exec(target)
        const failedActor = failure.callId
          ? (cachedStatement(db, 'SELECT launch_actor FROM behavior_seen WHERE launch_call_id = ?').get(failure.callId) as { launch_actor: string } | undefined)?.launch_actor
          : undefined
        if (ref && failedActor && cachedStatement(db, `
          SELECT 1 FROM behavior_seen recovered
          WHERE recovered.key = ? AND recovered.launch_repo = ? AND recovered.launch_pr = ?
            AND lower(recovered.launch_actor) = lower(?) AND recovered.launch_source = ?
            AND recovered.launch_outcome IN ('clean', 'approved', 'changes_requested', 'commented')
            AND julianday(recovered.launch_completed_at) > julianday(?)
            AND (? <> 'review-new-issues' OR recovered.target = ?)
            AND NOT EXISTS (SELECT 1 FROM behavior_seen held WHERE held.key = ?
              AND held.target = ? AND held.launch_quarantine IS NOT NULL)
          LIMIT 1
        `).get(behavior, ref[1], Number(ref[2]), failedActor, `poise:${behavior}`,
          new Date(failure.lastFailureAtMs).toISOString(), behavior, target, behavior, target)) recovered = true
      }
      return failure ? [{
        behavior,
        ...(target ? { target } : {}),
        kind: failure.kind,
        consecutiveFailures: failure.consecutiveFailures,
        failingSince: new Date(failure.firstFailureAtMs ?? failure.lastFailureAtMs).toISOString(),
        lastFailureAt: new Date(failure.lastFailureAtMs).toISOString(),
        nextRetryAt: new Date(failure.nextRetryAtMs).toISOString(),
        ...(failure.error ? { error: failure.error } : {}),
        ...(failure.diagnostic ? { diagnostic: failure.diagnostic } : {}),
        ...(failure.callId ? { callId: failure.callId } : {}),
        ...(failure.correlationId ? { correlationId: failure.correlationId } : {}),
        ...(recovered ? { recovered: true } : {}),
      }] : []
    })
  }).filter((failure) => failure.diagnostic?.code !== 'datastore_stale'
    || staleEpisodes.some((episode) => episode.id === failure.correlationId))
  // An unreadable/crashed probe cannot close a previously validated stale
  // episode. Keep its blocked behaviors beside any newer, independent fault.
  for (const episode of staleEpisodes) {
    for (const behavior of episode.behaviors) {
      if (!(BEHAVIOR_KEYS as readonly string[]).includes(behavior)
        || !enabled(behavior as BehaviorKey)
        || failures.some((failure) => failure.behavior === behavior && failure.correlationId === episode.id)) continue
      failures.push({ behavior: behavior as BehaviorKey, kind: 'operation', consecutiveFailures: 1,
        failingSince: episode.startedAt, lastFailureAt: episode.startedAt, nextRetryAt: '', error: staleMirrorMessage(episode),
        diagnostic: diagnosticClassification('datastore_stale'), correlationId: episode.id })
    }
  }
  const enabledForRuntime = (key: BehaviorKey) => enabled(key)
    && (key !== 'implement-issues' && key !== 'repair-prs' || getBehaviorChainSettings().enabled)
  const anyEnabled = BEHAVIOR_KEYS.some(enabledForRuntime)
  let reviewer: string | null = null
  let reviewerError: string | null = null
  try {
    reviewer = requireAgentAccount()
  } catch (error) {
    reviewerError = error instanceof Error ? error.message : String(error)
  }
  // Every behaviour reads `me` to know whose pull requests to act on, and each
  // returns immediately when it is unset. So an enabled behaviour with no `me`
  // does nothing at all, tick after tick, while the view reported a healthy
  // runtime and an Active toggle — the user has no way to tell it is inert.
  // Every behaviour reads `me` to know whose pull requests to act on, and each
  // returns immediately when it is unset. So an enabled behaviour with no `me`
  // does nothing at all, tick after tick, while the view showed an Active
  // toggle and said nothing — the user has no way to tell it is inert. Report
  // it, but leave the overall status alone: the runtime itself is healthy, and
  // the production monitor alerts on that field.
  const author = getMeta('me') || ''
  // Review New Issues is scoped by repository and author list, not by `me`.
  const needsMe = BEHAVIOR_KEYS.some((key) => key !== 'review-new-issues' && enabledForRuntime(key))
  let pairError: string | null = null
  if (needsMe) {
    try { prAccounts() } catch (error) { pairError = behaviorErrorMessage(error) }
  }
  const identityValid = reviewer !== null && pairError === null
  const identityError = reviewer === null
    ? reviewerError
    : pairError ?? (needsMe && author === ''
      ? 'No GitHub username set in Settings — enabled behaviours cannot act until it is'
      : null)
  const identity = {
    status: identityValid ? 'valid' as const : 'invalid' as const,
    actor: reviewer,
    error: identityError,
  }
  const datastoreUnavailable = anyEnabled && datastoreFreshness().status === 'unavailable'
  const organization = currentOrganization()?.login.toLowerCase() || ''
  const overlap = behaviorChainOverlaps.get(organization)
  const overlapError = overlap && now - overlap.since > CHAIN_SWEEP_PROGRESS_BUDGET_MS
    ? 'A behavior chain sweep overlap exceeded its progress budget.' : null
  const chainStale = behaviorChainHealth.get(organization)?.stale
  const chainRawError = behaviorChainHealth.get(organization)?.error
  const chainError = chainStale && staleEpisodes.length === 0 ? overlapError
    : chainRawError || overlapError
  return {
    runtimeError: !tickerStarted ? 'The behavior scheduler has stopped.'
      : heartbeatStale ? 'The behavior scheduler is no longer responding.'
        : operationStale ? 'A behavior operation exceeded its execution deadline.' : (!chainStale ? chainError : overlapError) || chainCapacity.error || null,
    status: tickerStarted
      && !heartbeatStale
      && !operationStale
      && !failures.some((failure) => !failure.target)
      && (!anyEnabled || identityValid)
      && !datastoreUnavailable
      && !chainError
      && chainCapacity.status === 'available'
      ? 'ok'
      : 'degraded',
    running: tickerStarted,
    startedAt: runtimeStartedAtMs === null ? null : new Date(runtimeStartedAtMs).toISOString(),
    lastTickAt: lastTickAtMs === null ? null : new Date(lastTickAtMs).toISOString(),
    lastTickCompletedAt: lastTickCompletedAtMs === null
      ? null
      : new Date(lastTickCompletedAtMs).toISOString(),
    busy,
    failures,
    holds: listRepoAccessHolds().map((hold) => ({
      repo: hold.repo,
      actor: hold.actor,
      error: hold.error,
      heldAt: new Date(hold.heldAtMs).toISOString(),
      nextRecheckAt: new Date(hold.nextRecheckAtMs).toISOString(),
    })),
    datastore: { ...datastoreFreshness() },
    identity,
    deadLetters: listBehaviorIncidents(),
    eventLoop: eventLoopDelayStats(),
    checkSlots: { ...behaviorCheckSlots.stats(), callerLaunches: runningCallerLaunches() },
    workerCapacity: getWorkerCapacity(),
    chainCapacity,
  }
}

export function getBehaviorDiagnosticIncidents(snapshot: AgentLogSnapshot | null) {
  const scoped = () => {
    const failed = BEHAVIOR_KEYS.flatMap((behavior) => failedBehaviorLaunches(behavior))
    const launches = [...BEHAVIOR_KEYS.flatMap((behavior) => listBehaviorLaunchClaims(behavior)), ...failed]
    return behaviorIncidentDiagnostics(listBehaviorDeadLetters(500), snapshot, launches)
    // A failure clock identifies an attempt, but does not authorize its retry.
    .map((incident): typeof incident & { nextRetryAt?: string } => {
      const stopped = incident.error === REVIEW_BUDGET_STOPPED
      const launch = failed.find((claim) => claim.key === incident.behavior && claim.target === incident.target
        && claim.launchCallId === incident.callId && claim.launchCorrelationId === incident.correlationId
        && !claim.launchQuarantine)
      const refusal = launch && getMeta(`${META_PREFIX}review_recovery:${launch.key}:${launch.target}:${launch.launchCallId}:${launch.launchCorrelationId}`)
      const unresolved = snapshot?.entries.some((call) => call.id === incident.callId && call.action === null && call.outcome === null)
        || snapshot?.quarantined.some((call) => call.id === incident.callId)
      const current = refusal ? { ...incident, error: `${incident.error} ${refusal}` }
        : launch && unresolved && !stopped && (incident.behavior === 'review-new-prs' || incident.behavior === 'approve-prs')
          ? { ...incident, error: `${incident.error} Publication disposition unverified for Call ${incident.callId}. Inspect the original Call and reconcile publication before retrying.` } : incident
      if (stopped || !incident.callId
        || !(BEHAVIOR_KEYS as readonly string[]).includes(incident.behavior)) return current
      const failure = readBehaviorFailure(incident.behavior as BehaviorKey, incident.target)
      if (failure?.callId !== incident.callId) return current
      if (incident.behavior === 'review-new-prs' || incident.behavior === 'approve-prs') {
        const call = snapshot?.entries.find((row) => row.id === incident.callId)
        if (!snapshot || !call || !unambiguousAgentCall(snapshot, call)
          || call.behavior !== upstreamBehavior(incident.behavior)
          || !incident.repo || incident.pr === null || call.repo !== incident.repo || String(call.pr_id) !== String(incident.pr)
          || !incident.actor || call.actor?.toLowerCase() !== incident.actor.toLowerCase()
          || incident.source !== `poise:${incident.behavior}` || call.source !== incident.source
          || !incident.correlationId || call.correlation_id !== incident.correlationId
          || !call.expected_head || !SHA_PATTERN.test(call.expected_head) || !FAILED_AGENT_STATUSES.has(call.status.toLowerCase())
          || call.action !== 'not_started' || call.outcome !== 'preflight_failed'
          || !postedNothing(call) || call.review_comments != null || refusal
          || launches.some((claim) => (claim.launchCallId === call.id || claim.launchCorrelationId === call.correlation_id)
            && (claim.key !== incident.behavior || claim.target !== incident.target
              || claim.launchQuarantine || claim.launchExpectedHead !== call.expected_head
              || claim.launchActor.toLowerCase() !== call.actor?.toLowerCase() || claim.launchRepo !== call.repo
              || String(claim.launchPr) !== String(call.pr_id) || claim.launchBehavior !== call.behavior
              || claim.launchSource !== call.source || claim.launchCorrelationId !== call.correlation_id
              || claim.launchCallId !== call.id || !Number.isFinite(Date.parse(claim.launchRequestedAt))
              || Date.parse(agentCallStartedAt(call)) < Date.parse(claim.launchRequestedAt)))
          || call.error_code === 'invalid_agent_result' || call.error_code === 'review_packet_too_large'
          || boundedReviewFailure(call) && !budgetExhaustedProvenNoAction(call)
          || prReviewRetryState(snapshot, incident.behavior, incident.repo, incident.pr, call.expected_head,
            incident.actor, call.model, incident.target).stopped) return current
      }
      return { ...current, nextRetryAt: new Date(failure.nextRetryAtMs).toISOString() }
    })
  }
  if (behaviorOrganization.getStore() !== undefined) return scoped()
  const organizations = readyOrganizations()
  return organizations.length ? organizations.flatMap((org) => behaviorOrganization.run(org, scoped)) : scoped()
}

export function getBehaviorsRuntimeHealth(): BehaviorsRuntimeHealth {
  const chainCapacity = getBehaviorChainCapacity()
  if (behaviorOrganization.getStore() !== undefined) return scopedBehaviorsRuntimeHealth(chainCapacity)
  const health = readyOrganizations().map((org) => ({
    org: org.login,
    health: behaviorOrganization.run(org, () => scopedBehaviorsRuntimeHealth(chainCapacity)),
  }))
  if (health.length === 0) return scopedBehaviorsRuntimeHealth(chainCapacity)
  const first = health[0].health
  if (health.length === 1) return first
  const isTransientObservation = (message: string) => message.startsWith('behavior observation failed for ')
    && ['upstream_unavailable', 'network_interruption'].includes(classifyBehaviorDiagnostic(message).code)
  return {
    ...first,
    runtimeError: health.find((entry) => entry.health.runtimeError && !isTransientObservation(entry.health.runtimeError))?.health.runtimeError
      ?? health.find((entry) => entry.health.runtimeError)?.health.runtimeError ?? null,
    status: health.some((entry) => entry.health.status === 'degraded') ? 'degraded' : 'ok',
    busy: health.flatMap((entry) => entry.health.busy.map((item) => ({ ...item, org: entry.org }))),
    failures: health.flatMap((entry) => entry.health.failures.map((item) => ({ ...item, org: entry.org }))),
    holds: health.flatMap((entry) => entry.health.holds.map((item) => ({ ...item, org: entry.org }))),
    deadLetters: health.flatMap((entry) => entry.health.deadLetters),
    datastore: health.find((entry) => entry.health.datastore.status === 'unavailable')?.health.datastore ?? first.datastore,
    identity: health.find((entry) => entry.health.identity.status === 'invalid')?.health.identity ?? first.identity,
  }
}

export function startBehaviorsRuntime(): void {
  if (tickerStarted) return
  tickerStarted = true
  behaviorAbortController = new AbortController()
  runtimeGeneration += 1
  const generation = runtimeGeneration
  runtimeStartedAtMs = Date.now()
  lastTickAtMs = null
  lastTickCompletedAtMs = null
  prepareInitialReviewBaselines()
  for (const org of readyOrganizations()) {
    behaviorOrganization.run(org, () => {
      // Preserve an existing completed ledger across restart. Otherwise a PR
      // opened while Poise was down is absorbed into a new snapshot and never
      // reviewed. Pending initial baselines survive failed startup snapshots.
      if (isEnabled('review-new-prs')) {
        void runBehaviorCycle('review-new-prs', async () => {
          return await withBehaviorProcessLock('review-new-prs', async () => {
            migrateReviewNewPrsLedger()
            await initializeReviewBaseline()
            await reconcileBehaviorLaunchClaims('review-new-prs')
            // Startup reconciliation can clear a breaker only by observing an
            // owned worker completion. An empty claim list does not prove that a
            // previously failing model has recovered.
            return false
          })
        })
      }
      if (isEnabled('approve-prs')) {
        void runBehaviorCycle('approve-prs', async () => {
          return await withBehaviorProcessLock('approve-prs', async () => {
            await reconcileBehaviorLaunchClaims('approve-prs')
            return false
          })
        })
      }
      if (isEnabled('review-new-issues')) {
        void runBehaviorCycle('review-new-issues', async () => {
          return await withBehaviorProcessLock('review-new-issues', async () => {
            await reconcileIssueReviewClaims()
            return false
          })
        })
      }
    })
  }
  scheduleNextTick(generation)
}

export async function stopBehaviorsRuntime(): Promise<void> {
  tickerStarted = false
  runtimeGeneration += 1
  if (tickTimer) clearTimeout(tickTimer)
  tickTimer = null
  nextTickAtMs = null
  if (checkSlotRetryTimer) clearTimeout(checkSlotRetryTimer)
  checkSlotRetryTimer = null
  checkSlotRetryPending = false
  behaviorAbortController?.abort()
  behaviorAbortController = null
  await Promise.allSettled([...behaviorOperationTails.values(), ...closedTargetReconciliations.values()])
  await waitForImplementationRechecks()
  // Detached workers survive Poise itself, but spawn acceptance is not proof
  // of a successful side effect. Leave launched claims with their durable
  // identity so a later runtime reconciles exact log status before retrying;
  // release pre-launch work aborted during shutdown immediately.
  for (const [claimId, claim] of activeClaims) {
    if (claim.launched) dropActiveClaim(claimId)
    else releaseOwnedClaim(claim.behavior, claim.target, claimId)
  }
  runtimeStartedAtMs = null
  lastTickAtMs = null
  lastTickCompletedAtMs = null
}

// Snapshot for read-only callers (the GET /api/behaviors endpoint).
export function getEnabledMap(): Record<BehaviorKey, boolean> {
  const out: Record<BehaviorKey, boolean> = {} as any
  for (const k of BEHAVIOR_KEYS) out[k] = isEnabled(k)
  return out
}

export function getSettingMap(): Record<BehaviorKey, BehaviorSetting> {
  const out: Record<BehaviorKey, BehaviorSetting> = {} as any
  for (const k of BEHAVIOR_KEYS) out[k] = getSetting(k)
  return out
}

export function getScratchpadMap(): Record<BehaviorKey, string> {
  const out: Record<BehaviorKey, string> = {} as any
  for (const k of BEHAVIOR_KEYS) out[k] = getScratchpad(k)
  return out
}

function availableReviewSlots(panel: Awaited<ReturnType<typeof reviewPanel>>): ReviewerSlot[] {
  return panel.reviewers.filter(({ model }) =>
    !needsClaude(panel.catalog, model) || claudeAuth.snapshot().status === 'authenticated',
  ).map(({ slot }) => slot)
}
