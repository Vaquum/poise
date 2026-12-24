import { describe, expect, it, vi } from 'vitest'
import type { LogEntry } from '../server/agent'
import { mocks, pr, HEAD_SHA, loadModules, resetLogCache, arrangeCli, agentLog, fixture } from './behaviors-runtime-fixture'

const BALANCE_ERROR = 'Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}'
const SIGNIN_ERROR = 'Not signed in. To authenticate without a browser, run:\n  grok login --device-code\n\nAlternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser.'

function modelOf(call: unknown[]): string {
  const args = call[1] as string[]
  return args[args.indexOf('--model') + 1]
}

async function startPrReviews(slots: { primary: string, secondary: string, tertiary: string }) {
  arrangeCli(false)
  mocks.spawnDetached.mockResolvedValue(undefined)
  const { database: db, behaviors: runtime } = await loadModules()
  runtime.startBehaviorsRuntime()
  db.setMeta('me', 'poise-user')
  db.setMeta('behavior_review_new_prs_keyver', '3')
  db.setMeta('behavior_review_new_prs_enabled', '1')
  db.setMeta('behavior_review_new_prs_reviewers', '1')
  db.setMeta('models', JSON.stringify({ slots, places: { pr_review: { slot: 'primary' } } }))
  db.recordSeen('review-new-prs', '__snapshot_v3__')
  return { db, runtime }
}

function tripReviewer(db: { setMeta: (key: string, value: string) => void }, identity: string): void {
  db.setMeta(`behavior_review_new_prs_failure:reviewer:${identity}`, JSON.stringify({
    kind: 'operation',
    consecutiveFailures: 1,
    lastFailureAtMs: Date.now(),
    nextRetryAtMs: Date.now() + 3_600_000,
    error: `${identity} cannot review delivery probe`,
  }))
}

function failedLog(
  db: { listBehaviorLaunchClaims: (behavior: string) => Array<{ target: string, launchRequestedAt: string, launchExpectedHead: string, launchActor: string, launchSource: string, launchCorrelationId: string }> },
  target: string,
  model: string,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const claim = db.listBehaviorLaunchClaims('review-new-prs').find((row) => row.target === target)!
  return agentLog({
    id: '1'.repeat(32),
    model,
    started_at: claim.launchRequestedAt,
    started_at_precise: claim.launchRequestedAt,
    status: 'failed',
    expected_head: claim.launchExpectedHead,
    actor: claim.launchActor,
    source: claim.launchSource,
    correlation_id: claim.launchCorrelationId,
    ...overrides,
  })
}

function expireBackoff(db: { getMeta: (key: string) => string | null, setMeta: (key: string, value: string) => void }, key: string, target: string): void {
  const meta = `behavior_${key}_failure:${target}`
  const stored = JSON.parse(db.getMeta(meta)!)
  db.setMeta(meta, JSON.stringify({ ...stored, nextRetryAtMs: Date.now() - 1 }))
}

describe('reviewer account trips', () => {
  it.each([['authentication', false], ['rate limit', false], ['authentication', true]])('consumes verified recovery once when the next probe fails with %s (backoff expired=%s)', async (kind, expired) => {
    const identity = 'gpt-6-astra-ultra'
    const { db, runtime } = await startPrReviews({ primary: identity, secondary: 'opus-5-xhigh', tertiary: 'grok-4.6-xhigh' })
    for (const model of ['opus-5-xhigh', 'grok-4.6-xhigh']) tripReviewer(db, model)
    await runtime.runEnabledBehaviorsOnce()
    const key = `${pr.repo}#${pr.number}`
    const failure = { error: 'Your refresh [redacted credential] was already used. Please sign in again.',
      error_code: 'authentication_failed', completed_at: new Date().toISOString(), action: 'not_started', outcome: 'preflight_failed',
      diagnostic: { version: 1, source: 'caller', severity: 'error', operation: 'provider.review', phase: 'provider_execution',
        outcome: 'exit', stderr: 'refresh rejected', submission: 'none' } }
    fixture.agentLogs = [failedLog(db, key, identity, failure)]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(1)
    const need = () => runtime.pausedReviewerCause(fixture.agentLogs[0] as never)
    expect(need()).toContain('is not signed in')
    const producers = await import('../server/alerts/producers')
    producers.accountsChecked([{ id: 'codex', installed: true, signedIn: true, version: '1', identity: null, detail: null, login: { label: 'codex' } }],
      { me: 'poise-user', agentAccount: 'review-bot' })
    expect(db.db.prepare("SELECT count(*) AS n FROM alerts WHERE dedupe_key='sign-in:codex' AND resolved_at IS NULL").get()).toEqual({ n: 1 })

    const evidence = await import('../server/accounts/logins')
    const rejection = evidence.providerSignInFailure('codex')!
    expect(rejection.startedAt).toBe(Date.parse(String(fixture.agentLogs[0].started_at_precise)))
    evidence.recordProviderRecovery('codex', rejection.callId, Date.now())
    expect(need()).toBeNull()
    if (expired) expireBackoff(db, 'review_new_prs', `reviewer:${identity}`)
    fixture.listedPrs = [pr, { ...pr, number: 18, url: 'https://github.com/Vaquum/poise-test/pull/18' }]
    await runtime.runEnabledBehaviorsOnce()
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(evidence.providerRecoveryAvailable('codex')).toBe(false)
    const probe = db.listBehaviorLaunchClaims('review-new-prs')[0]
    const target = `${probe.launchRepo}#${probe.launchPr}`
    fixture.agentLogs = [failedLog(db, target, identity, { ...failure, id: '2'.repeat(32), pr_id: String(probe.launchPr),
      repo: probe.launchRepo, completed_at: new Date().toISOString(),
      ...(kind === 'rate limit' ? { error: 'HTTP 429 Too Many Requests', error_code: 'review_provider_exit' } : {}) })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()
    expect(evidence.providerSignInFailure('codex')?.callId).toBe(kind === 'rate limit' ? rejection.callId : '2'.repeat(32))
    // Re-reading the successful native request cannot rearm its allowance.
    evidence.recordProviderRecovery('codex', rejection.callId, Date.now())
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: `reviewer:${identity}`, consecutiveFailures: 2 }),
    ]))
  })

  it('preserves an unrelated rate-limit trip when the provider has fresh sign-in recovery', async () => {
    const identity = 'gpt-6-astra-ultra'
    const { db, runtime } = await startPrReviews({ primary: identity, secondary: 'opus-5-xhigh', tertiary: 'grok-4.6-xhigh' })
    for (const model of ['opus-5-xhigh', 'grok-4.6-xhigh']) tripReviewer(db, model)
    db.setMeta(`behavior_review_new_prs_failure:reviewer:${identity}`, JSON.stringify({ kind: 'operation', consecutiveFailures: 1,
      lastFailureAtMs: Date.now(), nextRetryAtMs: Date.now() + 3600_000, diagnostic: { severity: 'info', code: 'rate_limit' }, error: 'HTTP 429 Too Many Requests' }))
    const evidence = await import('../server/accounts/logins')
    evidence.recordProviderRejection('codex', 'a'.repeat(32), identity, Date.now() - 1000)
    evidence.recordProviderRecovery('codex', 'a'.repeat(32), Date.now())
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).not.toHaveBeenCalled()
    expect(evidence.providerRecoveryAvailable('codex')).toBe(true)
  })

  const accountFailures: Array<{ name: string, error: string, extras: Record<string, unknown> }> = [
    {
      name: 'a 402 balance-exhausted preflight',
      error: BALANCE_ERROR,
      extras: { error_code: 'review_provider_blocked', review_policy: 'bounded-v1', action: 'not_started', outcome: 'preflight_failed' },
    },
    { name: 'a not-signed-in failure', error: SIGNIN_ERROR, extras: {} },
  ]

  it.each(accountFailures)('trips the reviewer on $name and falls back to the next reviewer', async ({ error, extras }) => {
    const { db, runtime } = await startPrReviews({
      primary: 'grok-4.6-xhigh', secondary: 'opus-5-xhigh', tertiary: 'gpt-6-astra-ultra',
    })
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(1)
    expect(modelOf(mocks.spawnDetached.mock.calls[0])).toBe('grok-4.6-xhigh')

    const key = `${pr.repo}#${pr.number}`
    fixture.agentLogs = [failedLog(db, key, 'grok-4.6-xhigh', { error, ...extras })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()

    // One clear failure about the reviewer — not a dead letter for the target.
    expect(db.listBehaviorDeadLetters()).toEqual([])
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([
      expect.objectContaining({
        behavior: 'review-new-prs', target: 'reviewer:grok-4.6-xhigh', kind: 'operation',
        consecutiveFailures: 1,
        error: expect.stringContaining('grok-4.6-xhigh cannot review'),
      }),
    ])
    // The same tick relaunches the review with the next configured reviewer.
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(mocks.spawnDetached.mock.calls[1][1]).toContain('#17')
    expect(modelOf(mocks.spawnDetached.mock.calls[1])).toBe('opus-5-xhigh')

    // Later reviews skip the tripped reviewer without further dead letters.
    fixture.listedPrs = [pr, { ...pr, number: 18, url: 'https://github.com/Vaquum/poise-test/pull/18' }]
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
    expect(mocks.spawnDetached.mock.calls[2][1]).toContain('#18')
    expect(modelOf(mocks.spawnDetached.mock.calls[2])).toBe('opus-5-xhigh')
    expect(db.listBehaviorDeadLetters()).toEqual([])
    expect(runtime.getBehaviorsRuntimeHealth().failures).toHaveLength(1)
  })

  it('waits while every reviewer is tripped, then retries and clears on success', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'grok-4.6-xhigh', secondary: 'opus-5-xhigh', tertiary: 'gpt-6-astra-ultra',
    })
    // Every slot but the primary is already down: tripping the primary must
    // wait, not substitute.
    for (const identity of ['opus-5-xhigh', 'gpt-6-astra-ultra']) tripReviewer(db, identity)
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(1)

    const key = `${pr.repo}#${pr.number}`
    fixture.agentLogs = [failedLog(db, key, 'grok-4.6-xhigh', {
      error: BALANCE_ERROR, error_code: 'review_provider_blocked',
      review_policy: 'bounded-v1', action: 'not_started', outcome: 'preflight_failed',
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()

    // Tripped, released, and nothing to fall back to: the review waits.
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(1)
    expect(db.listBehaviorDeadLetters()).toEqual([])
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: 'reviewer:grok-4.6-xhigh' }),
    ]))

    // Still waiting on the next tick: no launch, no new incident.
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(1)
    expect(db.listBehaviorDeadLetters()).toEqual([])

    // Once the backoff comes due, one launch probes the account again.
    expireBackoff(db, 'review_new_prs', 'reviewer:grok-4.6-xhigh')
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(modelOf(mocks.spawnDetached.mock.calls[1])).toBe('grok-4.6-xhigh')

    // Its success clears the trip; the next review uses it again.
    const probe = db.listBehaviorLaunchClaims('review-new-prs')[0]
    fixture.agentLogs = [agentLog({
      id: '2'.repeat(32),
      model: 'grok-4.6-xhigh',
      started_at: probe.launchRequestedAt,
      started_at_precise: probe.launchRequestedAt,
      status: 'completed',
      completed_at: new Date().toISOString(),
      action: 'reviewed_clean',
      outcome: 'clean',
      head_sha: HEAD_SHA,
      expected_head: probe.launchExpectedHead,
      actor: probe.launchActor,
      source: probe.launchSource,
      correlation_id: probe.launchCorrelationId,
    })]
    await resetLogCache()
    fixture.listedPrs = [pr, { ...pr, number: 18, url: 'https://github.com/Vaquum/poise-test/pull/18' }]
    await runtime.runEnabledBehaviorsOnce()
    // The probe's success clears its own trip; the other two slots stay down.
    expect(runtime.getBehaviorsRuntimeHealth().failures.map((failure) => failure.target).sort()).toEqual([
      'reviewer:gpt-6-astra-ultra', 'reviewer:opus-5-xhigh',
    ])
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
    expect(mocks.spawnDetached.mock.calls[2][1]).toContain('#18')
    expect(modelOf(mocks.spawnDetached.mock.calls[2])).toBe('grok-4.6-xhigh')
  })

  it('leaves an ordinary review failure on the per-target path without tripping', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'opus-5-xhigh', secondary: 'gpt-6-astra-ultra', tertiary: 'grok-4.6-xhigh',
    })
    await runtime.runEnabledBehaviorsOnce()
    expect(modelOf(mocks.spawnDetached.mock.calls[0])).toBe('opus-5-xhigh')

    const key = `${pr.repo}#${pr.number}`
    fixture.agentLogs = [failedLog(db, key, 'opus-5-xhigh', { error: 'max turns reached' })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()

    expect(db.listBehaviorDeadLetters()).toEqual([
      expect.objectContaining({ target: key, error: 'max turns reached' }),
    ])
    const failures = runtime.getBehaviorsRuntimeHealth().failures
    expect(failures).toEqual([expect.objectContaining({ target: key, kind: 'worker' })])
    expect(failures.some((failure) => failure.target?.startsWith('reviewer:'))).toBe(false)

    // After its backoff it runs again with the same reviewer.
    expireBackoff(db, 'review_new_prs', key)
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(modelOf(mocks.spawnDetached.mock.calls[1])).toBe('opus-5-xhigh')
  })

  it('retires trips for reviewers no place configures, and keeps the rest', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'opus-5-xhigh', secondary: 'gpt-6-astra-ultra', tertiary: 'grok-4.6-xhigh',
    })
    for (const identity of ['retired-model-1-max', 'grok-4.6-xhigh']) {
      db.setMeta(`behavior_review_new_prs_failure:reviewer:${identity}`, JSON.stringify({
        kind: 'operation',
        consecutiveFailures: 1,
        lastFailureAtMs: Date.now(),
        nextRetryAtMs: Date.now() + 3_600_000,
        error: `${identity} cannot review delivery probe`,
      }))
    }
    await runtime.runEnabledBehaviorsOnce()
    const targets = runtime.getBehaviorsRuntimeHealth().failures.map((failure) => failure.target)
    expect(targets).toContain('reviewer:grok-4.6-xhigh')
    expect(targets).not.toContain('reviewer:retired-model-1-max')
  })

  const classifications: Array<{ name: string, error: string, expected: 'balance' | 'signin' | null }> = [
    { name: '402 balance JSON', error: BALANCE_ERROR, expected: 'balance' },
    { name: 'bare balance-exhausted text', error: 'Grok Build usage balance exhausted', expected: 'balance' },
    { name: '402 status text', error: 'API error (status 402 Payment Required)', expected: 'balance' },
    { name: 'http_status 402', error: '{"http_status": 402}', expected: 'balance' },
    { name: 'sign-in text', error: SIGNIN_ERROR, expected: 'signin' },
    { name: 'missing credentials', error: 'grok: missing credentials for Grok Build', expected: 'signin' },
    { name: 'ordinary failure', error: 'max turns reached', expected: null },
    { name: 'pull number 402', error: 'failed to fetch https://api.github.com/repos/o/r/pulls/402', expected: null },
    { name: 'issue reference 402', error: 'see #402 for context', expected: null },
    { name: 'line number 402', error: 'verdict failed at line 402', expected: null },
    { name: 'local latch', error: 'MUSE GUARD: Muse provider access is latched off locally', expected: null },
    { name: 'safeguards', error: 'safeguards flagged this message', expected: null },
    { name: 'empty', error: '', expected: null },
  ]

  it.each(classifications)('classifies $name', async ({ error, expected }) => {
    const { behaviors } = await loadModules()
    expect(behaviors.reviewAccountFailure({ error } as LogEntry)).toBe(expected)
  })

  it('probes a due trip with one launch while the other waiting targets hold', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-13T14:00:00.000Z'))
    const { db, runtime } = await startPrReviews({
      primary: 'grok-4.6-xhigh', secondary: 'opus-5-xhigh', tertiary: 'gpt-6-astra-ultra',
    })
    for (const identity of ['opus-5-xhigh', 'gpt-6-astra-ultra']) tripReviewer(db, identity)
    await runtime.runEnabledBehaviorsOnce()
    const key = `${pr.repo}#${pr.number}`
    fixture.agentLogs = [failedLog(db, key, 'grok-4.6-xhigh', {
      error: BALANCE_ERROR, error_code: 'review_provider_blocked',
      review_policy: 'bounded-v1', action: 'not_started', outcome: 'preflight_failed',
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(1)
    const failureKey = 'behavior_review_new_prs_failure:reviewer:grok-4.6-xhigh'
    const originalFailure = JSON.parse(db.getMeta(failureKey)!)
    expect(originalFailure).toMatchObject({
      consecutiveFailures: 1, firstFailureAtMs: Date.now(), lastFailureAtMs: Date.now(), callId: '1'.repeat(32),
    })

    // Two reviews wait while the trip is due: exactly one probes.
    vi.setSystemTime(originalFailure.nextRetryAtMs + 1)
    const reservedUntil = Date.now() + 2 * runtime.BEHAVIOR_RETRY_BASE_MS
    fixture.listedPrs = [pr, { ...pr, number: 18, url: 'https://github.com/Vaquum/poise-test/pull/18' }]
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(db.listBehaviorLaunchClaims('review-new-prs')).toHaveLength(1)
    expect(modelOf(mocks.spawnDetached.mock.calls[1])).toBe('grok-4.6-xhigh')
    expect(JSON.parse(db.getMeta(failureKey)!)).toEqual({ ...originalFailure, nextRetryAtMs: reservedUntil })
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: 'reviewer:grok-4.6-xhigh', consecutiveFailures: 1,
        failingSince: new Date(originalFailure.firstFailureAtMs).toISOString(),
        lastFailureAt: new Date(originalFailure.lastFailureAtMs).toISOString(),
        callId: originalFailure.callId, nextRetryAt: new Date(reservedUntil).toISOString() }),
    ]))
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(JSON.parse(db.getMeta(failureKey)!)).toEqual({ ...originalFailure, nextRetryAtMs: reservedUntil })

    // The probe's failure re-trips instead of launching the waiter.
    const probe = db.listBehaviorLaunchClaims('review-new-prs')[0]
    vi.setSystemTime(Date.now() + 1000)
    fixture.agentLogs = [agentLog({
      id: '3'.repeat(32),
      model: 'grok-4.6-xhigh',
      pr_id: String(probe.launchPr),
      started_at: probe.launchRequestedAt,
      started_at_precise: probe.launchRequestedAt,
      status: 'failed',
      error: BALANCE_ERROR,
      error_code: 'review_provider_blocked',
      review_policy: 'bounded-v1',
      action: 'not_started',
      outcome: 'preflight_failed',
      expected_head: probe.launchExpectedHead,
      actor: probe.launchActor,
      source: probe.launchSource,
      correlation_id: probe.launchCorrelationId,
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(db.listBehaviorDeadLetters()).toEqual([])
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: 'reviewer:grok-4.6-xhigh', consecutiveFailures: 2,
        failingSince: new Date(originalFailure.firstFailureAtMs).toISOString(),
        lastFailureAt: new Date().toISOString(), callId: '3'.repeat(32),
        nextRetryAt: new Date(Date.now() + 2 * runtime.BEHAVIOR_RETRY_BASE_MS).toISOString() }),
    ]))

    // The next due probe succeeds and clears the trip.
    const failedProbe = JSON.parse(db.getMeta(failureKey)!)
    vi.setSystemTime(failedProbe.nextRetryAtMs + 1)
    await runtime.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
    const successfulProbe = db.listBehaviorLaunchClaims('review-new-prs')[0]
    fixture.agentLogs = [agentLog({
      id: '4'.repeat(32), model: 'grok-4.6-xhigh', pr_id: String(successfulProbe.launchPr),
      started_at: successfulProbe.launchRequestedAt, started_at_precise: successfulProbe.launchRequestedAt,
      status: 'completed', action: 'reviewed_clean', outcome: 'clean', head_sha: HEAD_SHA,
      expected_head: successfulProbe.launchExpectedHead, actor: successfulProbe.launchActor,
      source: successfulProbe.launchSource, correlation_id: successfulProbe.launchCorrelationId,
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()
    expect(runtime.getBehaviorsRuntimeHealth().failures.map(failure => failure.target)).not.toContain('reviewer:grok-4.6-xhigh')
    expect(db.getMeta(failureKey)).toBe('')
  })

  it('tries another recovery after a 402 and leaves the PR eligible', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'opus-5-xhigh', secondary: 'gpt-6-astra-ultra', tertiary: 'grok-4.6-xhigh',
    })
    await runtime.runEnabledBehaviorsOnce()
    expect(modelOf(mocks.spawnDetached.mock.calls[0])).toBe('opus-5-xhigh')

    // Caller names the original reviewer in `model` and the refused recovery
    // in `recovery_model`.
    const key = `${pr.repo}#${pr.number}`
    fixture.agentLogs = [failedLog(db, key, 'opus-5-xhigh', {
      error: `grok-4.6-xhigh recovery failed; needs attention: ${BALANCE_ERROR}`,
      error_code: 'review_recovery_failed',
      review_policy: 'bounded-v1',
      recovery_model: 'grok-4.6-xhigh',
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()

    expect(db.listBehaviorDeadLetters()).toEqual([])
    const failures = runtime.getBehaviorsRuntimeHealth().failures
    expect(failures).toEqual(expect.arrayContaining([
      expect.objectContaining({
        target: 'reviewer:grok-4.6-xhigh',
        error: expect.stringContaining('grok-4.6-xhigh cannot review'),
      }),
    ]))
    const { openAlerts } = await import('../server/alerts/store')
    expect(openAlerts({ kind: 'provider_unavailable' })).toEqual([
      expect.objectContaining({ dedupeKey: 'provider-unavailable:grok' }),
    ])
    const { providerSignInFailure } = await import('../server/accounts/logins')
    expect(providerSignInFailure('codex')).toBeNull()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(mocks.spawnDetached.mock.calls[1][1]).toContain(`#${pr.number}`)
    expect(modelOf(mocks.spawnDetached.mock.calls[1])).toBe('gpt-6-astra-ultra')
  })

  it('falls through with one alert for the provider named by native CLI preparation', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'opus-5-xhigh', secondary: 'gpt-6-astra-ultra', tertiary: 'grok-4.6-xhigh',
    })
    await runtime.runEnabledBehaviorsOnce()
    fixture.agentLogs = [failedLog(db, `${pr.repo}#${pr.number}`, 'opus-5-xhigh', {
      action: 'not_started', outcome: 'preflight_failed', error_code: 'launch_preflight_failed',
      error: 'Claude CLI has no verified launcher',
      diagnostic: { version: 1, source: 'caller', severity: 'error', operation: 'provider.cli_update',
        phase: 'launcher_verification', outcome: 'unavailable', provider: 'claude', submission: 'none', stderr: 'launcher is missing' },
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()
    expect(db.listBehaviorDeadLetters()).toEqual([])
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(modelOf(mocks.spawnDetached.mock.calls[1])).toBe('gpt-6-astra-ultra')
    const { openAlerts } = await import('../server/alerts/store')
    expect(openAlerts({ kind: 'provider_unavailable' })).toEqual([
      expect.objectContaining({ dedupeKey: 'provider-unavailable:claude' }),
    ])
  })

  it('leaves the PR eligible when recovery rejects credentials', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'opus-5-xhigh', secondary: 'gpt-6-astra-ultra', tertiary: 'grok-4.6-xhigh',
    })
    await runtime.runEnabledBehaviorsOnce()
    expect(modelOf(mocks.spawnDetached.mock.calls[0])).toBe('opus-5-xhigh')

    const key = `${pr.repo}#${pr.number}`
    fixture.agentLogs = [failedLog(db, key, 'opus-5-xhigh', {
      error: 'Your refresh token was already used. Please sign in again.',
      error_code: 'authentication_failed',
      review_policy: 'bounded-v1',
      recovery_model: 'grok-4.6-xhigh',
      diagnostic: { version: 1, source: 'caller', severity: 'error', operation: 'provider.review', phase: 'provider_execution',
        outcome: 'exit', stderr: 'refresh rejected', submission: 'none' },
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()

    expect(db.listBehaviorDeadLetters()).toEqual([])
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(modelOf(mocks.spawnDetached.mock.calls[1])).toBe('gpt-6-astra-ultra')
    const { openAlerts } = await import('../server/alerts/store')
    expect(openAlerts({ kind: 'provider_unavailable' })).toEqual([
      expect.objectContaining({ dedupeKey: 'provider-unavailable:grok' }),
    ])
  })

  it('clears only the recovery trip when a verdict comes from the recovery', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'opus-5-xhigh', secondary: 'gpt-6-astra-ultra', tertiary: 'grok-4.6-xhigh',
    })
    for (const identity of ['opus-5-xhigh', 'grok-4.6-xhigh']) {
      db.setMeta(`behavior_review_new_prs_failure:reviewer:${identity}`, JSON.stringify({
        kind: 'operation',
        consecutiveFailures: 1,
        lastFailureAtMs: Date.now(),
        nextRetryAtMs: Date.now() + 3_600_000,
        error: `${identity} cannot review delivery probe`,
      }))
    }
    await runtime.runEnabledBehaviorsOnce()
    expect(modelOf(mocks.spawnDetached.mock.calls[0])).toBe('gpt-6-astra-ultra')

    const probe = db.listBehaviorLaunchClaims('review-new-prs')[0]
    fixture.agentLogs = [agentLog({
      id: '4'.repeat(32),
      model: 'gpt-6-astra-ultra',
      recovery_model: 'grok-4.6-xhigh',
      started_at: probe.launchRequestedAt,
      started_at_precise: probe.launchRequestedAt,
      status: 'completed',
      completed_at: new Date().toISOString(),
      action: 'reviewed_clean',
      outcome: 'clean',
      head_sha: HEAD_SHA,
      expected_head: probe.launchExpectedHead,
      actor: probe.launchActor,
      source: probe.launchSource,
      correlation_id: probe.launchCorrelationId,
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()
    expect(runtime.getBehaviorsRuntimeHealth().failures.map((failure) => failure.target))
      .toEqual(['reviewer:opus-5-xhigh'])
  })

  it('does not verify a Codex Call started before the latest rejection', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'gpt-6-astra-ultra', secondary: 'opus-5-xhigh', tertiary: 'grok-4.6-xhigh',
    })
    await runtime.runEnabledBehaviorsOnce()
    const probe = db.listBehaviorLaunchClaims('review-new-prs')[0]
    const logins = await import('../server/accounts/logins')
    const requestedAt = Date.parse(probe.launchRequestedAt)
    const rejectedAt = requestedAt + 5_000
    logins.recordProviderRejection('codex', 'a'.repeat(32), 'gpt-6-astra-ultra', rejectedAt)
    fixture.agentLogs = [agentLog({
      id: 'b'.repeat(32),
      model: 'gpt-6-astra-ultra',
      started_at: probe.launchRequestedAt,
      started_at_precise: probe.launchRequestedAt,
      status: 'completed',
      completed_at: new Date(rejectedAt + 5_000).toISOString(),
      action: 'reviewed_clean',
      outcome: 'clean',
      head_sha: HEAD_SHA,
      expected_head: probe.launchExpectedHead,
      actor: probe.launchActor,
      source: probe.launchSource,
      correlation_id: probe.launchCorrelationId,
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()
    expect(logins.providerSignInFailure('codex')?.verifiedAt).toBeNull()
  })

  it('holds a target whose run posted before its account error, without tripping', async () => {
    const { db, runtime } = await startPrReviews({
      primary: 'grok-4.6-xhigh', secondary: 'opus-5-xhigh', tertiary: 'gpt-6-astra-ultra',
    })
    await runtime.runEnabledBehaviorsOnce()
    expect(modelOf(mocks.spawnDetached.mock.calls[0])).toBe('grok-4.6-xhigh')

    const key = `${pr.repo}#${pr.number}`
    fixture.agentLogs = [failedLog(db, key, 'grok-4.6-xhigh', {
      error: BALANCE_ERROR, head_sha: HEAD_SHA, review_id: 91,
    })]
    await resetLogCache()
    await runtime.runEnabledBehaviorsOnce()

    // Submitted work proves the account ran: the ordinary hold applies.
    expect(db.listBehaviorDeadLetters()).toEqual([expect.objectContaining({ target: key })])
    const failures = runtime.getBehaviorsRuntimeHealth().failures
    expect(failures).toEqual([expect.objectContaining({ target: key, kind: 'worker' })])
    expect(failures.some((failure) => failure.target?.startsWith('reviewer:'))).toBe(false)
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(1)
  })
})
