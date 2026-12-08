import Database from 'better-sqlite3'
import { afterEach, expect, it, vi } from 'vitest'
import { parseAgentLogStdout, type LogEntry } from '../server/agent-log-parse'
import { BehaviorChainJournal, type BehaviorChain, type ChainBehavior, type ChainEvent } from '../server/behavior-chain-store'
import { BehaviorChainRuntime, type ChainRuntimeOperations } from '../server/behavior-chain-runtime'
import type { ChainObservation } from '../server/behavior-chain-decision'
import { completedReviewCall } from './review-response-fixture'

const NOW = 1_800_000_000_000
const HEAD = 'a'.repeat(40)
const MERGE = 'b'.repeat(40)
const reviewer = { slot: 'primary', model: 'fixture', recovery: 'fixture' }
const databases: Database.Database[] = []
afterEach(() => { databases.splice(0).forEach(db => db.close()); vi.useRealTimers() })

function record(journal: BehaviorChainJournal, chain: BehaviorChain, event: ChainEvent) {
  return journal.append(chain.id, `${chain.id}:${chain.sequence}`, chain.sequence, event)
}
function observed(kind: 'merged' | 'closed' | 'issue-closed' | 'open' = 'merged'): ChainObservation {
  const hasPull = kind !== 'issue-closed'
  return { checkedAt: Date.now(), existingPulls: [], issue: { open: kind !== 'issue-closed', eligible: true, revision: 'seed', commentIds: [] },
    issueReviewers: [reviewer], prReviewers: [reviewer], implementer: reviewer, repairer: reviewer, approver: reviewer,
    publication: { pull_number: hasPull ? 17 : null, head_sha: hasPull ? HEAD : null, head_invocation: null,
      state: hasPull ? kind === 'open' ? 'open' : 'closed' : null, merged: kind === 'merged', merge_sha: kind === 'merged' ? MERGE : null },
    pull: hasPull ? { number: 17, head: HEAD, headSince: NOW - 1000, state: kind === 'open' ? 'open' : 'closed', draft: false,
      merged: kind === 'merged', mergeSha: kind === 'merged' ? MERGE : null, mergedAt: kind === 'merged' ? NOW : null,
      queueEntry: null, queueRemoval: null, changesRequested: false, unresolved: 0, approved: false, ready: false,
      reviewIds: [], reviewReceipts: [], reviewRevision: 'revision', reviewContext: 'c'.repeat(64), greyRuns: [], pending: false,
      failing: [], conflict: false, behind: false } : null }
}
function setup(behavior: ChainBehavior | null = 'repair-pr', started = false) {
  vi.useFakeTimers(); vi.setSystemTime(NOW)
  const db = new Database(':memory:'); databases.push(db)
  const journal = new BehaviorChainJournal(db)
  let chain = journal.append('aaa/repo#7', 'seed', 0, { type: 'chain.admitted', repository: 'aaa/repo', issue: 7,
    branch: 'poise/issue-7', author: 'author', reviewer: 'reviewer' })
  if (behavior) chain = record(journal, chain, { type: 'invocation.admitted', invocation: { id: 'original', behavior,
    actor: ['implement-issue', 'repair-pr'].includes(behavior) ? 'author' : 'reviewer', model: 'fixture', slot: 'primary',
    basis: 'original', admittedAt: NOW - 60_000, reservation: { memoryBytes: 8, diskBytes: 16 },
    request: { command: 'agent-interface', cwd: '/isolated', argv: behavior === 'review-pr' || behavior === 'approve-pr'
      ? ['--pr-review', 'https://github.com/aaa/repo/pull/17', '--expected-head', HEAD, '--model', 'fixture']
      : ['--atomic-work', 'aaa/repo#7', '--model', 'fixture'] } } })
  if (started) chain = record(journal, chain, { type: 'invocation.started', invocationId: 'original' })
  const calls: LogEntry[] = []
  const forbidden = vi.fn(async () => { throw new Error('closed work must not execute') })
  const fenceClosedTarget = vi.fn(async (_chain: BehaviorChain, invocation: BehaviorChain['invocations'][number]) => {
    const call = completedReviewCall(chain.repository, 17, HEAD, invocation.actor)
    Object.assign(call, { correlation_id: invocation.id, source: 'poise:behavior-chain', model: invocation.model,
      behavior: ({ 'repair-pr': 'repair_pr', 'review-pr': 'pr_review', 'approve-pr': 'pr_approve',
        'implement-issue': 'implement_issue', 'review-issue': 'issue_review' } as Partial<Record<ChainBehavior, string>>)[invocation.behavior],
      status: 'superseded', action: 'not_started', outcome: 'target_closed', artifact: { phase: 'admission_fenced' },
      head_sha: null, expected_head: ['review-issue', 'implement-issue'].includes(invocation.behavior) ? null : HEAD,
      pr_id: ['review-issue', 'implement-issue'].includes(invocation.behavior) ? String(chain.issue) : '17',
      review_id: null, review_comments: null, receipts: null, error_code: 'target_closed',
      resources_settled_at: new Date().toISOString() })
    calls.push(call)
    return true
  })
  const operations: ChainRuntimeOperations = { enabled: () => true, accounts: () => ({ author: 'author', reviewer: 'reviewer' }),
    discover: async () => [], ownsRepository: () => true, observe: vi.fn(async () => observed()),
    readInvocations: vi.fn(async () => parseAgentLogStdout(JSON.stringify(calls), 'closed-target native receipt fixture')), received: () => {},
    available: () => true, capacity: () => 1, permitted: (_chain, decision) => !['review-pr', 'approve-pr'].includes(decision.behavior),
    request: forbidden, launch: forbidden, perform: forbidden, readActionResult: forbidden, resumePublication: forbidden, fenceClosedTarget, wake: () => {} }
  return { db, journal, chain, calls, operations, forbidden, fenceClosedTarget }
}

it('parks a verified closed PR, observes new webhook sequences once, and checks for missed deliveries after ten minutes', async () => {
  const { journal, chain, operations, forbidden } = setup(null)
  let sequence = 1
  let arrivalDuringRead = false
  operations.recoverReport = async () => 'waiting for a closure follow-up'
  operations.closedPullWebhookPending = vi.fn((_repo, _pull, _issue, after) => sequence > after)
  operations.observe = vi.fn(async () => {
    const snapshot = { ...observed('closed'), githubWebhookSequence: sequence }
    if (arrivalDuringRead) sequence++
    return snapshot
  })
  const runtime = new BehaviorChainRuntime(journal, operations)
  await runtime.run()
  await runtime.run()
  expect(operations.observe).toHaveBeenCalledTimes(1)

  sequence++
  arrivalDuringRead = true
  await runtime.run()
  expect(journal.read(chain.id)?.observation?.githubWebhookSequence).toBe(2)
  arrivalDuringRead = false
  await runtime.run()
  await runtime.run()
  expect(journal.read(chain.id)?.observation?.githubWebhookSequence).toBe(3)
  expect(operations.observe).toHaveBeenCalledTimes(3)

  vi.setSystemTime(NOW + 599_999)
  await new BehaviorChainRuntime(journal, operations).run()
  expect(operations.observe).toHaveBeenCalledTimes(3)
  vi.setSystemTime(NOW + 600_000)
  await runtime.run()
  expect(operations.observe).toHaveBeenCalledTimes(4)
  expect(forbidden).not.toHaveBeenCalled()
})

it('parks a verified ineligible unbound seed until a webhook, intake change, or slow fallback', async () => {
  const { journal, chain, operations, forbidden } = setup(null)
  let label = 'poise'
  let sequence = 1
  let eligible = false
  operations.intakeLabel = () => label
  operations.permitted = () => false
  operations.closedPullWebhookPending = vi.fn((_repo, pull, issue, after) => pull === null && issue === 7 && sequence > after)
  operations.observe = vi.fn(async () => {
    const observation = observed('issue-closed')
    return { ...observation, issue: { ...observation.issue, open: true, eligible, intakeLabel: label }, githubWebhookSequence: sequence }
  })
  const runtime = new BehaviorChainRuntime(journal, operations)
  await runtime.run()
  expect(journal.read(chain.id)?.waiting).toBe('seed issue no longer matches intake settings')
  for (const seconds of [30, 60, 120, 599]) {
    vi.setSystemTime(NOW + seconds * 1000)
    await new BehaviorChainRuntime(journal, operations).run()
  }
  expect(operations.observe).toHaveBeenCalledTimes(1)
  vi.setSystemTime(NOW + 600_000)
  await runtime.run()
  expect(operations.observe).toHaveBeenCalledTimes(2)
  sequence++
  await runtime.run()
  await runtime.run()
  expect(operations.observe).toHaveBeenCalledTimes(3)
  label = 'new-intake'
  await runtime.run()
  expect(operations.observe).toHaveBeenCalledTimes(4)
  sequence++
  eligible = true
  await runtime.run()
  expect(journal.read(chain.id)?.observation?.issue).toMatchObject({ open: true, eligible: true })
  expect(operations.observe).toHaveBeenCalledTimes(5)
  expect(forbidden).not.toHaveBeenCalled()
})

it('defers exhausted chain observations without blocking another account or hiding the original error', async () => {
  const { journal, chain, operations } = setup(null)
  const other = journal.append('aaa/repo#8', 'other', 0, { type: 'chain.admitted', repository: 'aaa/repo', issue: 8,
    branch: 'poise/issue-8', author: 'another-author', reviewer: 'reviewer' })
  operations.recoverReport = async () => 'waiting for a closure follow-up'
  const reset = NOW + 60_000
  let blockedUntil: number | null = null
  operations.observationQuotaReset = candidate => candidate.author === chain.author ? blockedUntil : null
  operations.observe = vi.fn(async candidate => {
    if (candidate.id === chain.id && blockedUntil === null) {
      blockedUntil = reset
      throw new Error('GitHub GraphQL rate-limit: original evidence')
    }
    return observed('closed')
  })
  const runtime = new BehaviorChainRuntime(journal, operations)
  await expect(runtime.run()).rejects.toThrow('original evidence')
  expect(journal.read(other.id)?.observation).not.toBeNull()
  expect(journal.read(chain.id)?.observation).toBeNull()
  vi.setSystemTime(reset - 1)
  await new BehaviorChainRuntime(journal, operations).run()
  expect(operations.observe).toHaveBeenCalledTimes(2)
  vi.setSystemTime(reset)
  await runtime.run()
  expect(journal.read(chain.id)?.observation).not.toBeNull()
  expect(operations.observe).toHaveBeenCalledTimes(3)
})

it('keeps an unseen webhook pending when the live verification fails', async () => {
  const { journal, chain, operations } = setup(null)
  record(journal, chain, { type: 'chain.observed', observation: { ...observed('closed'), githubWebhookSequence: 4 } })
  operations.enabled = () => false
  operations.closedPullWebhookPending = (_repo, _pull, _issue, after) => after < 5
  operations.observe = vi.fn(async () => ({ ...observed('open'), githubWebhookSequence: 5 }))
    .mockRejectedValueOnce(new Error('GitHub unavailable'))
  const runtime = new BehaviorChainRuntime(journal, operations)
  await expect(runtime.run()).rejects.toThrow('GitHub unavailable')
  expect(journal.read(chain.id)?.observation?.githubWebhookSequence).toBe(4)
  await runtime.run()
  expect(operations.observe).toHaveBeenCalledTimes(1)
  vi.setSystemTime(NOW + 120_000)
  await runtime.run()
  expect(journal.read(chain.id)?.observation?.pull).toMatchObject({ state: 'open' })
  expect(operations.observe).toHaveBeenCalledTimes(2)
})

it('paces live reads of a closed PR with an uncertain merge while still reading its original receipt', async () => {
  const { journal, chain, operations, forbidden } = setup(null)
  let latest = record(journal, chain, { type: 'chain.observed', observation: { ...observed('closed'), githubWebhookSequence: 4 } })
  latest = record(journal, latest, { type: 'invocation.admitted', invocation: { id: 'merge', behavior: 'merge-pr',
    actor: 'reviewer', model: null, slot: null, basis: 'tested', admittedAt: NOW - 60_000,
    request: { command: 'github-interface', cwd: '/isolated', argv: ['--merge-if-ready', '#17', '--expected-head', HEAD] } } })
  latest = record(journal, latest, { type: 'invocation.started', invocationId: 'merge' })
  record(journal, latest, { type: 'invocation.uncertain', invocationId: 'merge', reason: 'original response lost' })
  let sequence = 4
  operations.closedPullWebhookPending = (_repository, _pull, _issue, after) => sequence > after
  operations.observe = vi.fn(async () => ({ ...observed('closed'), githubWebhookSequence: sequence }))
  const runtime = new BehaviorChainRuntime(journal, operations)
  await runtime.run()
  await runtime.run()
  expect(operations.readInvocations).toHaveBeenCalledWith(['merge'])
  expect(operations.observe).not.toHaveBeenCalled()
  sequence++
  await runtime.run()
  expect(operations.observe).toHaveBeenCalledTimes(1)
  expect(journal.read(chain.id)?.invocations[0]).toMatchObject({ state: 'uncertain', outcome: 'original response lost' })
  expect(forbidden).not.toHaveBeenCalled()
})

it('accepts only unattempted managed issue reviews superseded by closure without a PR head', () => {
  const closed = { ...completedReviewCall('aaa/repo', 7, HEAD, 'reviewer'), behavior: 'issue_review', head_sha: null,
    expected_head: null, status: 'superseded', outcome: 'superseded', error_code: 'review_target_closed',
    action: null, receipts: null, review_id: null, review_comments: null }
  const parse = (row: Record<string, unknown>) => parseAgentLogStdout(JSON.stringify([row]), 'closed issue review')
  for (const source of ['poise:review-new-issues', 'poise:behavior-chain']) {
    const row = { ...closed, source, artifact: source === 'poise:behavior-chain' ? { phase: 'reviewing' } : null }
    expect(parse(row)).toMatchObject({ entries: [{ status: 'superseded', head_sha: null }], quarantined: [] })
    for (const change of [{ receipts: [] }, { review_id: 7 }, { review_comments: 1 }, { expected_head: HEAD },
      { error_code: null }, { action: 'not_started' }, { outcome: 'target_closed' }, { completed_at: null },
      { artifact: { phase: 'posting_issue_reviews', plan_sha: 'b'.repeat(64) } },
      { artifact: { phase: 'reviewing', plan_sha: 'b'.repeat(64) } }]) {
      expect(parse({ ...row, ...change })).toMatchObject({ entries: [], quarantined: [expect.anything()] })
    }
  }
  for (const change of [{ source: 'poise:behavior-chain', artifact: null }, { behavior: 'pr_review', expected_head: HEAD }]) {
    expect(parse({ ...closed, ...change })).toMatchObject({ entries: [], quarantined: [expect.anything()] })
  }
})

it.each(['repair-pr', 'review-pr', 'approve-pr', 'review-issue', 'implement-issue'] as const)(
  'settles an admitted %s on a merged target before any worker start, even while paused', async behavior => {
    const { journal, chain, operations, forbidden, fenceClosedTarget } = setup(behavior)
    operations.enabled = () => false
    await new BehaviorChainRuntime(journal, operations).run()
    const current = journal.read(chain.id)!
    expect(current.invocations[0]).toMatchObject({ state: 'settled', outcome: 'target_closed',
      evidence: { status: 'deferred', action: 'not_started' } })
    expect(current.mergeSha).toBe(MERGE)
    expect(journal.history(chain.id).some(row => JSON.parse(row.payload).type === 'invocation.started')).toBe(false)
    expect(journal.liveModelInvocationCount()).toBe(0)
    expect(journal.reservedResources().unaccounted).toBe(0)
    expect(forbidden).not.toHaveBeenCalled()
    expect(fenceClosedTarget).not.toHaveBeenCalled()
  })

it.each(['merged', 'closed', 'issue-closed'] as const)('holds a started original missing from readable receipts after %s without a retry or no-effect fence', async kind => {
  const { db, journal, chain, operations, forbidden, fenceClosedTarget } = setup(kind === 'issue-closed' ? 'review-issue' : 'repair-pr', true)
  operations.observe = vi.fn(async () => observed(kind))
  const runtime = new BehaviorChainRuntime(journal, operations)
  await runtime.run()
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  expect(journal.read(chain.id)?.invocations[0]).toMatchObject({ state: 'uncertain', callId: null,
    outcome: expect.stringContaining('without a durable Call receipt') })
  expect(journal.liveModelInvocationCount()).toBe(1)
  expect(journal.reservedResources()).toEqual({ memoryBytes: 8, diskBytes: 16, unaccounted: 0 })
  const before = journal.history(chain.id)
  const reopened = new BehaviorChainJournal(db)
  reopened.rebuild()
  expect(journal.history(chain.id)).toEqual(before)
  await new BehaviorChainRuntime(reopened, operations).run()
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  expect(forbidden).not.toHaveBeenCalled()
})

it('honors a durable merge even when a later observation has no PR', async () => {
  const { journal, chain, operations, forbidden, fenceClosedTarget } = setup('repair-pr', true)
  let current = record(journal, chain, { type: 'chain.observed', observation: observed('issue-closed') })
  current = record(journal, current, { type: 'chain.merged', mergeSha: MERGE,
    evidence: { repository: chain.repository, pull_number: 17, merged: true, merge_sha: MERGE, review_complete: false } })
  await new BehaviorChainRuntime(journal, operations).run()
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  expect(journal.read(chain.id)?.invocations[0].state).toBe('uncertain')
  expect(operations.observe).not.toHaveBeenCalled()
  expect(forbidden).not.toHaveBeenCalled()
})

it('keeps capacity reserved for a closed original whose receipt is missing', async () => {
  const { journal, operations, fenceClosedTarget } = setup('repair-pr', true)
  const other = journal.append('zzz/repo#8', 'other-seed', 0, { type: 'chain.admitted', repository: 'zzz/repo', issue: 8,
    branch: 'poise/issue-8', author: 'author', reviewer: 'reviewer' })
  operations.observe = async chain => {
    const obs = observed(chain.id === other.id ? 'issue-closed' : 'merged')
    if (chain.id === other.id) obs.issue.open = true
    return obs
  }
  operations.request = vi.fn(async () => ({ command: 'agent-interface' as const, cwd: '/isolated', argv: ['--issue-review', 'zzz/repo#8', '--model', 'fixture'] }))
  operations.launch = vi.fn(async (_invocation, _exit, allowed) => allowed())
  await new BehaviorChainRuntime(journal, operations).run()
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  expect(journal.read(other.id)?.invocations).toEqual([])
  expect(operations.launch).not.toHaveBeenCalled()
  expect(journal.liveModelInvocationCount()).toBe(1)
})

it('does not continue uncertain publication after merge but still adopts complete original replies', async () => {
  const { journal, chain, operations, forbidden } = setup('repair-pr', true)
  let current = record(journal, chain, { type: 'invocation.reconciled', invocationId: 'original', evidence: {
    callId: 'd'.repeat(32), resources_settled_at: new Date().toISOString(), artifact: { replies_started: false },
    resource_ownership: { version: 1, roots: [], errors: [] } } })
  current = record(journal, current, { type: 'invocation.uncertain', invocationId: 'original', reason: 'publication acknowledgement lost' })
  let complete = false
  operations.observe = async () => {
    const obs = observed()
    obs.publication.head_invocation = 'd'.repeat(32)
    obs.workPublication = { callId: 'd'.repeat(32), repliesComplete: complete, resumable: true, planSha: 'e'.repeat(64) }
    return obs
  }
  const runtime = new BehaviorChainRuntime(journal, operations)
  await runtime.run()
  const before = journal.history(chain.id)
  for (let pass = 0; pass < 5; pass++) await new BehaviorChainRuntime(journal, operations).run()
  expect(journal.history(chain.id)).toEqual(before)
  expect(forbidden).not.toHaveBeenCalled()
  complete = true
  vi.setSystemTime(NOW + 120_000)
  await runtime.run()
  expect(journal.read(chain.id)?.invocations[0]).toMatchObject({ state: 'settled', outcome: 'published' })
})

it('keeps a running original and uncertain resource ownership until native settlement, without observing or stopping it', async () => {
  const { journal, chain, calls, operations, forbidden, fenceClosedTarget } = setup('review-pr', true)
  const call = completedReviewCall(chain.repository, 17, HEAD, chain.reviewer)
  Object.assign(call, { source: 'poise:behavior-chain', correlation_id: 'original', status: 'running', completed_at: null,
    resources_settled_at: null, action: null, outcome: null, artifact: null,
    resource_ownership: { version: 1, roots: [], errors: [] } })
  calls.push(call)
  const runtime = new BehaviorChainRuntime(journal, operations)
  await runtime.run()
  Object.assign(call, { status: 'failed', action: 'not_started', outcome: 'preflight_failed', head_sha: null,
    review_id: null, error: 'original target closed before the provider ran', completed_at: new Date().toISOString() })
  await runtime.run()
  expect(journal.liveModelInvocationCount()).toBe(1)
  expect(operations.observe).not.toHaveBeenCalled()
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  call.resources_settled_at = new Date().toISOString()
  await runtime.run()
  expect(journal.read(chain.id)?.invocations[0].state).toBe('settled')
  expect(journal.liveModelInvocationCount()).toBe(0)
  expect(forbidden).not.toHaveBeenCalled()
})

it.each((['review-pr', 'approve-pr'] as const).flatMap(behavior =>
  (['merged', 'closed'] as const).map(state => ({ behavior, state }))))(
  'settles same-head $state during $behavior only after original native resource release, without replay', async ({ behavior, state }) => {
    const { db, journal, chain, calls, operations, forbidden, fenceClosedTarget } = setup(behavior, true)
    operations.observe = vi.fn(async () => observed(state))
    const call = completedReviewCall(chain.repository, 17, HEAD, chain.reviewer)
    Object.assign(call, { source: 'poise:behavior-chain', correlation_id: 'original',
      behavior: behavior === 'review-pr' ? 'pr_review' : 'pr_approve', status: 'running',
      completed_at: null, resources_settled_at: null, review_id: null, action: null, outcome: null, artifact: { phase: 'reviewing' },
      resource_ownership: { version: 1, roots: [], errors: [] } })
    calls.push(call)
    const runtime = new BehaviorChainRuntime(journal, operations)
    await runtime.run()
    Object.assign(call, { status: 'superseded', outcome: 'superseded', error_code: 'review_target_closed',
      head_sha: HEAD, error: `target ${state.toUpperCase()}; no submission attempted`, completed_at: new Date().toISOString() })
    await runtime.run()
    expect(journal.read(chain.id)?.invocations[0]).toMatchObject({ state: 'uncertain', callId: null, evidence: { callId: call.id } })
    expect(journal.liveModelInvocationCount()).toBe(1)
    expect(journal.reservedResources()).toEqual({ memoryBytes: 8, diskBytes: 16, unaccounted: 0 })
    expect(operations.observe).not.toHaveBeenCalled()

    call.resources_settled_at = new Date().toISOString()
    await runtime.run()
    expect(journal.read(chain.id)?.invocations[0]).toMatchObject({ state: 'settled', callId: call.id, outcome: 'superseded',
      evidence: { error_code: 'review_target_closed', head_sha: HEAD, review_id: null, artifact: { phase: 'reviewing' } } })
    expect(journal.liveModelInvocationCount()).toBe(0)
    expect(journal.reservedResources()).toEqual({ memoryBytes: 0, diskBytes: 0, unaccounted: 0 })
    const reopened = new BehaviorChainJournal(db)
    reopened.rebuild()
    await new BehaviorChainRuntime(reopened, operations).run()
    expect(reopened.read(chain.id)?.invocations).toHaveLength(1)
    expect(forbidden).not.toHaveBeenCalled()
    expect(fenceClosedTarget).not.toHaveBeenCalled()
  })

it.each([false, true])('journals the recovery hold before a partial restore is readable, with a competing exit: %s', async competingExit => {
  const { db, journal, chain, operations, forbidden, fenceClosedTarget } = setup('repair-pr', true)
  record(journal, chain, { type: 'chain.held', reason: 'person hold' })
  operations.enabled = () => false
  const receiptError = new Error('native receipt store unavailable')
  const nativeExit = { code: 1, signal: null, error: null }
  operations.readInvocations = vi.fn(async () => {
    if (competingExit) record(journal, journal.read(chain.id)!, { type: 'invocation.reconciled', invocationId: 'original', evidence: { nativeExit } })
    throw receiptError
  })
  const runtime = new BehaviorChainRuntime(journal, operations)
  await expect(runtime.run()).rejects.toBe(receiptError)
  expect(journal.read(chain.id)).toMatchObject({ held: 'person hold', invocations: [{ state: 'uncertain', callId: null }] })
  if (competingExit) expect(journal.read(chain.id)?.invocations[0].evidence?.nativeExit).toEqual(nativeExit)
  const reopened = new BehaviorChainJournal(db)
  reopened.rebuild()
  operations.readInvocations = async () => ({ entries: [], quarantined: [] })
  await new BehaviorChainRuntime(reopened, operations).run()
  expect(journal.read(chain.id)).toMatchObject({ held: 'person hold', invocations: [{ state: 'uncertain', callId: null }] })
  if (competingExit) expect(journal.read(chain.id)?.invocations[0].evidence?.nativeExit).toEqual(nativeExit)
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  expect(forbidden).not.toHaveBeenCalled()
  expect(journal.liveModelInvocationCount()).toBe(1)
  expect(journal.reservedResources()).toEqual({ memoryBytes: 8, diskBytes: 16, unaccounted: 0 })
})

it('keeps receipt and journal failures visible when uncertainty cannot be recorded', async () => {
  const { db, journal, operations, forbidden } = setup('repair-pr', true)
  const receiptError = new Error('native receipt store unavailable')
  operations.readInvocations = async () => { throw receiptError }
  db.exec(`CREATE TRIGGER fail_uncertainty BEFORE INSERT ON behavior_chain_events
    WHEN json_extract(NEW.payload, '$.type') = 'invocation.uncertain'
    BEGIN SELECT RAISE(ABORT, 'journal unavailable'); END`)
  await expect(new BehaviorChainRuntime(journal, operations).run()).rejects.toMatchObject({
    message: expect.stringContaining('native receipt store unavailable'),
    cause: receiptError, errors: [receiptError, { message: 'journal unavailable' }],
  })
  expect(forbidden).not.toHaveBeenCalled()
})

it.each([false, true])('retains native-exit uncertainty without closure as release proof, with quarantine: %s', async quarantined => {
  const { journal, chain, operations, fenceClosedTarget } = setup('repair-pr', true)
  record(journal, chain, { type: 'invocation.reconciled', invocationId: 'original',
    evidence: { nativeExit: { code: 1, signal: null, error: null } } })
  if (quarantined) operations.readInvocations = async () => parseAgentLogStdout(JSON.stringify([
    { id: 'd'.repeat(32), correlation_id: 'original', status: 'invalid' },
  ]), 'closed-target malformed receipt fixture')
  await new BehaviorChainRuntime(journal, operations).run()
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  expect(journal.read(chain.id)?.invocations[0].state).toBe('uncertain')
  expect(journal.liveModelInvocationCount()).toBe(1)
})

it('does not prepare a new repair for an open PR whose seed issue is closed', async () => {
  const { journal, chain, operations, forbidden } = setup(null)
  operations.observe = async () => {
    const obs = observed('open')
    obs.issue.open = false
    obs.pull!.failing = ['required-check']
    return obs
  }
  await new BehaviorChainRuntime(journal, operations).run()
  expect(journal.read(chain.id)?.invocations).toEqual([])
  expect(journal.read(chain.id)?.held).toContain('seed issue is closed')
  expect(forbidden).not.toHaveBeenCalled()
})

it('settles a never-started closed admission while disabled without replacing the person hold', async () => {
  const { journal, chain, operations, forbidden } = setup('repair-pr')
  record(journal, chain, { type: 'chain.held', reason: 'New invocations held by the person' })
  operations.enabled = () => false
  await new BehaviorChainRuntime(journal, operations).run()
  expect(journal.read(chain.id)).toMatchObject({ held: 'New invocations held by the person',
    invocations: [{ state: 'settled', outcome: 'target_closed' }] })
  expect(journal.liveModelInvocationCount()).toBe(0)
  expect(forbidden).not.toHaveBeenCalled()
})

it('rechecks canonical closure at the late launch boundary without accepting a worker', async () => {
  const { journal, chain, operations, fenceClosedTarget } = setup('repair-pr')
  operations.observe = async () => observed('open')
  operations.launch = vi.fn(async (_invocation, _exit, allowed) => {
    expect(allowed()).toBe(true)
    let current = record(journal, journal.read(chain.id)!, { type: 'chain.observed', observation: observed() })
    current = record(journal, current, { type: 'chain.merged', mergeSha: MERGE,
      evidence: { repository: chain.repository, pull_number: 17, merged: true, merge_sha: MERGE, review_complete: false } })
    expect(allowed()).toBe(false)
    return false
  })
  await new BehaviorChainRuntime(journal, operations).run()
  expect(journal.read(chain.id)?.invocations[0]).toMatchObject({ state: 'settled', outcome: 'launch_deferred' })
  expect(journal.liveModelInvocationCount()).toBe(0)
  expect(fenceClosedTarget).not.toHaveBeenCalled()
})

it('adopts an already-recorded native fence without repeating it or starting a worker', async () => {
  const { journal, chain, operations, fenceClosedTarget, forbidden } = setup('repair-pr', true)
  await fenceClosedTarget(chain, chain.invocations[0])
  fenceClosedTarget.mockClear()
  await new BehaviorChainRuntime(journal, operations).run()
  expect(journal.read(chain.id)?.invocations[0]).toMatchObject({ state: 'settled', outcome: 'target_closed' })
  expect(journal.liveModelInvocationCount()).toBe(0)
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  expect(forbidden).not.toHaveBeenCalled()
})

it.each(['closed directly', 'closed by an external merge'])('retires a running first implementation when its seed is %s', async closure => {
  const { db, journal, chain, calls, operations, forbidden, fenceClosedTarget } = setup('implement-issue', true)
  const open: ChainObservation = { checkedAt: NOW - 180_000, existingPulls: [], issue: { open: true, eligible: true, revision: 'seed', commentIds: [] },
    issueReviewers: [reviewer], prReviewers: [reviewer], implementer: reviewer, repairer: reviewer, approver: reviewer,
    publication: { pull_number: null, head_sha: null, head_invocation: null, state: null, merged: false, merge_sha: null }, pull: null }
  record(journal, chain, { type: 'chain.observed', observation: open })
  const call = { id: 'b'.repeat(32), repo: chain.repository, pr_id: String(chain.issue), actor: chain.author,
    model: 'fixture', behavior: 'implement_issue', session_id: null, prompt: '', started_at: new Date(NOW - 60_000).toISOString(),
    completed_at: null, time_elapsed: '60s', status: 'running', action: null, outcome: null, review_id: null,
    head_sha: null, expected_head: null, source: 'poise:behavior-chain', correlation_id: 'original', response: null, error: '',
    artifact: { phase: 'executing', resource_root: '/isolated' },
    resource_ownership: { version: 1, roots: [], errors: [] } } as unknown as LogEntry
  calls.push(call)
  const retire = vi.fn<NonNullable<ChainRuntimeOperations['retireClosedImplementation']>>(async () => true)
  operations.retireClosedImplementation = retire
  const pull = closure === 'closed directly' ? null : observed().pull
  operations.observe = vi.fn(async () => ({ ...open, checkedAt: Date.now(), issue: { ...open.issue, open: false }, pull }))
  await new BehaviorChainRuntime(journal, operations).run()
  expect(operations.observe).toHaveBeenCalledTimes(1)
  expect(retire).toHaveBeenCalledTimes(1)
  expect(retire.mock.calls[0][2]).toMatchObject({ id: call.id })
  expect(calls).toHaveLength(1)
  expect(journal.read(chain.id)?.invocations[0].state).not.toBe('settled')
  expect(journal.liveModelInvocationCount()).toBe(1)
  expect(forbidden).not.toHaveBeenCalled()
  expect(fenceClosedTarget).not.toHaveBeenCalled()
  Object.assign(call, { status: 'superseded', action: 'not_started', outcome: 'target_closed', error_code: 'target_closed', error: '',
    completed_at: new Date().toISOString(), resources_settled_at: new Date().toISOString(),
    artifact: { phase: 'executing', resource_root: '/isolated', retirement: { cause: 'target_closed', requested_at: Date.now() } } })
  await new BehaviorChainRuntime(journal, operations).run()
  const settled = journal.read(chain.id)!
  expect(settled.invocations[0]).toMatchObject({ state: 'settled', callId: call.id, outcome: 'target_closed',
    evidence: { status: 'deferred', action: 'not_started', outcome: 'target_closed' } })
  expect(settled.held).toBe(pull
    ? 'confirmed merge retains an open review obligation: original pre-merge review basis is missing or contradictory'
    : 'seed issue closed without a confirmed merged pull request')
  expect(settled.mergeSha).toBe(pull ? MERGE : null)
  expect(journal.liveModelInvocationCount()).toBe(0)
  expect(journal.reservedResources()).toEqual({ memoryBytes: 0, diskBytes: 0, unaccounted: 0 })
  const before = journal.history(chain.id)
  const reopened = new BehaviorChainJournal(db)
  reopened.rebuild()
  expect(journal.history(chain.id)).toEqual(before)
  expect(reopened.read(chain.id)?.invocations[0].evidence?.status).toBe('deferred')
  expect(reopened.liveModelInvocationCount()).toBe(0)
})

it('settles validation-detected closure without a retirement signal and keeps a reopened seed running', async () => {
  const first = setup('implement-issue', true)
  const open: ChainObservation = { checkedAt: Date.now(), existingPulls: [], issue: { open: true, eligible: true, revision: 'seed', commentIds: [] },
    issueReviewers: [reviewer], prReviewers: [reviewer], implementer: reviewer, repairer: reviewer, approver: reviewer,
    publication: { pull_number: null, head_sha: null, head_invocation: null, state: null, merged: false, merge_sha: null }, pull: null }
  record(first.journal, first.chain, { type: 'chain.observed', observation: open })
  const call = { id: 'c'.repeat(32), repo: first.chain.repository, pr_id: String(first.chain.issue), actor: first.chain.author,
    model: 'fixture', behavior: 'implement_issue', session_id: null, prompt: '', started_at: new Date(NOW - 60_000).toISOString(),
    completed_at: new Date().toISOString(), time_elapsed: '60s', status: 'superseded', action: 'not_started', outcome: 'target_closed',
    review_id: null, head_sha: null, expected_head: null, source: 'poise:behavior-chain', correlation_id: 'original', response: 'd'.repeat(8), error: '', error_code: 'target_closed',
    artifact: { phase: 'executing', resource_root: '/isolated', retirement: { cause: 'target_closed', detected_at: Date.now() } },
    resources_settled_at: new Date().toISOString(), resource_ownership: { version: 1, roots: [], errors: [] } } as unknown as LogEntry
  first.calls.push(call)
  const retire = vi.fn<NonNullable<ChainRuntimeOperations['retireClosedImplementation']>>(async () => true)
  first.operations.retireClosedImplementation = retire
  await new BehaviorChainRuntime(first.journal, first.operations).run()
  expect(first.journal.read(first.chain.id)?.invocations[0]).toMatchObject({ state: 'settled', outcome: 'target_closed',
    evidence: { status: 'deferred' } })
  expect(retire).not.toHaveBeenCalled()
  expect(first.journal.liveModelInvocationCount()).toBe(0)
  const second = setup('implement-issue', true)
  record(second.journal, second.chain, { type: 'chain.observed', observation: { ...open, checkedAt: NOW - 180_000 } })
  const running = { ...call, id: 'd'.repeat(32), status: 'running', action: null, outcome: null, error_code: null, completed_at: null,
    resources_settled_at: null, response: null, artifact: { phase: 'executing', resource_root: '/isolated' } } as unknown as LogEntry
  second.calls.push(running)
  second.operations.retireClosedImplementation = retire
  second.operations.observe = vi.fn(async () => ({ ...open, checkedAt: Date.now() }))
  retire.mockClear()
  await new BehaviorChainRuntime(second.journal, second.operations).run()
  expect(second.operations.observe).toHaveBeenCalledTimes(1)
  expect(retire).not.toHaveBeenCalled()
  expect(second.journal.read(second.chain.id)?.invocations[0].state).not.toBe('settled')
  expect(second.journal.liveModelInvocationCount()).toBe(1)
})

it('preserves a publishing implementation and holds unreleased or failed-cleanup retirement', async () => {
  const publishing = setup('implement-issue', true)
  record(publishing.journal, publishing.chain, { type: 'chain.observed', observation: { checkedAt: NOW - 180_000, existingPulls: [],
    issue: { open: true, eligible: true, revision: 'seed', commentIds: [] }, issueReviewers: [reviewer], prReviewers: [reviewer],
    implementer: reviewer, repairer: reviewer, approver: reviewer,
    publication: { pull_number: null, head_sha: null, head_invocation: null, state: null, merged: false, merge_sha: null }, pull: null } })
  publishing.calls.push({ id: 'e'.repeat(32), repo: publishing.chain.repository, pr_id: String(publishing.chain.issue), actor: publishing.chain.author,
    model: 'fixture', behavior: 'implement_issue', session_id: null, prompt: '', started_at: new Date(NOW - 60_000).toISOString(),
    completed_at: null, time_elapsed: '60s', status: 'running', action: null, outcome: null, review_id: null,
    head_sha: null, expected_head: null, source: 'poise:behavior-chain', correlation_id: 'original', response: null, error: '',
    artifact: { phase: 'publishing', plan_sha: 'f'.repeat(64), publication_head: HEAD },
    resource_ownership: { version: 1, roots: [], errors: [] } } as unknown as LogEntry)
  const retire = vi.fn<NonNullable<ChainRuntimeOperations['retireClosedImplementation']>>(async () => true)
  publishing.operations.retireClosedImplementation = retire
  publishing.operations.observe = vi.fn(async () => { throw new Error('publishing work must not be observed for retirement') })
  await new BehaviorChainRuntime(publishing.journal, publishing.operations).run()
  expect(publishing.operations.observe).not.toHaveBeenCalled()
  expect(retire).not.toHaveBeenCalled()
  expect(publishing.journal.liveModelInvocationCount()).toBe(1)
  for (const broken of ['missing-release', 'cleanup-failure'] as const) {
    const held = setup('implement-issue', true)
    const artifact = broken === 'missing-release'
      ? { phase: 'executing', resource_root: '/isolated', retirement: { cause: 'target_closed', requested_at: Date.now() } }
      : { phase: 'executing', resource_root: '/isolated', retirement: { cause: 'target_closed', requested_at: Date.now() }, resource_error: 'resources_unknown' }
    held.calls.push({ id: 'f'.repeat(32), repo: held.chain.repository, pr_id: String(held.chain.issue), actor: held.chain.author,
      model: 'fixture', behavior: 'implement_issue', session_id: null, prompt: '', started_at: new Date(NOW - 60_000).toISOString(),
      completed_at: new Date().toISOString(), time_elapsed: '60s', status: 'superseded', action: 'not_started', outcome: 'target_closed',
      review_id: null, head_sha: null, expected_head: null, source: 'poise:behavior-chain', correlation_id: 'original', response: null, error: '', error_code: 'target_closed',
      artifact, ...(broken === 'missing-release' ? {} : { resources_settled_at: new Date().toISOString() }),
      resource_ownership: { version: 1, roots: [], errors: [] } } as unknown as LogEntry)
    await new BehaviorChainRuntime(held.journal, held.operations).run()
    expect(held.journal.read(held.chain.id)?.invocations[0].state).toBe('uncertain')
    expect(held.journal.liveModelInvocationCount()).toBe(1)
  }
})

it('lets unrelated work continue while one implementation retires', async () => {
  const { journal, chain, calls, operations, forbidden } = setup('implement-issue', true)
  const open: ChainObservation = { checkedAt: NOW - 180_000, existingPulls: [], issue: { open: true, eligible: true, revision: 'seed', commentIds: [] },
    issueReviewers: [reviewer], prReviewers: [reviewer], implementer: reviewer, repairer: reviewer, approver: reviewer,
    publication: { pull_number: null, head_sha: null, head_invocation: null, state: null, merged: false, merge_sha: null }, pull: null }
  record(journal, chain, { type: 'chain.observed', observation: open })
  calls.push({ id: 'b'.repeat(32), repo: chain.repository, pr_id: String(chain.issue), actor: chain.author,
    model: 'fixture', behavior: 'implement_issue', session_id: null, prompt: '', started_at: new Date(NOW - 60_000).toISOString(),
    completed_at: null, time_elapsed: '60s', status: 'running', action: null, outcome: null, review_id: null,
    head_sha: null, expected_head: null, source: 'poise:behavior-chain', correlation_id: 'original', response: null, error: '',
    artifact: { phase: 'executing', resource_root: '/isolated' },
    resource_ownership: { version: 1, roots: [], errors: [] } } as unknown as LogEntry)
  const other = journal.append('zzz/repo#8', 'other-seed', 0, { type: 'chain.admitted', repository: 'zzz/repo', issue: 8,
    branch: 'poise/issue-8', author: 'author', reviewer: 'reviewer' })
  operations.capacity = () => 2
  operations.observe = async (target) => target.id === chain.id
    ? { ...open, checkedAt: Date.now(), issue: { ...open.issue, open: false } }
    : { ...open, checkedAt: Date.now() }
  const retire = vi.fn<NonNullable<ChainRuntimeOperations['retireClosedImplementation']>>(async () => true)
  operations.retireClosedImplementation = retire
  operations.request = vi.fn(async () => ({ command: 'agent-interface' as const, cwd: '/isolated', argv: ['--issue-review', 'zzz/repo#8', '--model', 'fixture'] }))
  operations.launch = vi.fn(async (_invocation, _exit, allowed) => allowed())
  await new BehaviorChainRuntime(journal, operations).run()
  expect(retire).toHaveBeenCalledTimes(1)
  expect(operations.launch).toHaveBeenCalledTimes(1)
  expect(journal.read(other.id)?.invocations).toHaveLength(1)
  expect(journal.read(chain.id)?.invocations).toHaveLength(1)
  expect(forbidden).not.toHaveBeenCalled()
})
