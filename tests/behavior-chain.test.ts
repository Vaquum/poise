import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BehaviorChainJournal, chainBasis, chainIdentity, type BehaviorChain, type ChainAdmission, type ChainEvent, type ChainInvocation } from '../server/behavior-chain-store'
import { decideBehaviorChain, type ChainObservation } from '../server/behavior-chain-decision'
import { BehaviorChainRuntime, ReviewScopeIndexingError, implementationPrerequisiteWait, type ChainRuntimeOperations } from '../server/behavior-chain-runtime'
import { behaviorChainAttention, behaviorChainSummary, CHAIN_ATTENTION_DELAY_MS, chainProgress, chainProgressOf } from '../server/behavior-chain-summary'
import { parseAgentLogList, type LogEntry } from '../server/agent-log-parse'
import { CheckSemaphore } from '../server/check-semaphore'
import { nativeRequestSha } from '../server/behavior-chain-action'
import { markReplacementPending, releaseReplacementPending } from '../server/release-background'
import { reviewContinuationArgs } from '../server/review-continuation'
import { addReviewBasis } from '../server/behavior-chain-review-basis'
import type { ReviewsObservation } from '../server/chat/control'

const NOW = 1_800_000_000_000
const HEAD = '1'.repeat(40)
const NEXT = '2'.repeat(40)
const MERGE = '3'.repeat(40)
const CONTEXT = '4'.repeat(64)
const REVIEWER = { slot: 'primary', model: 'fixture-model', recovery: 'fixture-model' }
const databases: Database.Database[] = []
afterEach(() => { markReplacementPending(false); for (const db of databases.splice(0)) db.close() })

function setup(): { db: Database.Database, journal: BehaviorChainJournal, chain: BehaviorChain } {
  const db = new Database(':memory:'); databases.push(db)
  const journal = new BehaviorChainJournal(db)
  const id = chainIdentity('Example/Repo', 7)
  const chain = journal.append(id, 'seed', 0, { type: 'chain.admitted', repository: 'Example/Repo', issue: 7,
    branch: 'poise/issue-7', author: 'author', reviewer: 'reviewer' }, NOW)
  return { db, journal, chain }
}
function observation(): ChainObservation {
  return { checkedAt: NOW, existingPulls: [], issue: { open: true, eligible: true, revision: chainBasis(['title', 'body']), commentIds: [17, 18, 19] },
    prerequisites: { wait: null, base: HEAD, evidence: [] },
    issueReviewers: [REVIEWER], prReviewers: [REVIEWER], implementer: REVIEWER, repairer: REVIEWER, approver: REVIEWER,
    publication: { pull_number: null, head_sha: null, head_invocation: null, state: null, merged: false, merge_sha: null }, pull: null }
}
function record(journal: BehaviorChainJournal, chain: BehaviorChain, event: ChainEvent): BehaviorChain {
  return journal.append(chain.id, `event-${chain.sequence}`, chain.sequence, event, NOW)
}
function invocation(id: string, behavior: ChainInvocation['behavior'], basis: string, slot: string | null = 'primary'): ChainAdmission {
  return { id, behavior, basis, actor: behavior === 'implement-issue' || behavior === 'repair-pr' ? 'author' : 'reviewer',
    model: 'fixture-model', slot, admittedAt: NOW, request: { command: 'agent-interface', argv: ['--fixture'], cwd: '/fixture' } }
}
function finish(journal: BehaviorChainJournal, chain: BehaviorChain, id: string, behavior: ChainInvocation['behavior'], basis: string,
  evidence: Record<string, unknown>, slot: string | null = 'primary'): BehaviorChain {
  const callId = ['review-pr', 'approve-pr'].includes(behavior) ? chainBasis(id).slice(0, 32) : id
  if (['review-pr', 'approve-pr'].includes(behavior)) evidence = { ...evidence, completedAt: NOW,
    artifact: { review_response: reviewResponse(callId, String(evidence.head_sha)) } }
  chain = record(journal, chain, { type: 'invocation.admitted', invocation: invocation(id, behavior, basis, slot) })
  chain = record(journal, chain, { type: 'invocation.started', invocationId: id })
  return record(journal, chain, { type: 'invocation.settled', invocationId: id, callId, outcome: String(evidence.outcome), evidence })
}
function reviewResponse(callId: string, head = HEAD) {
  return { repository: 'Example/Repo', pull_number: 21, head_sha: head, context_sha: CONTEXT,
    invocation_id: callId, reviewer: 'reviewer', model: 'fixture-model', completed_at: NOW,
    coverage: 'complete', assessment: { verdict: 'The changed validation has no remaining blocking defects.',
      reviewed_context: 'Inspected the immutable diff and affected callers.', limitations: 'No live provider calls.' } }
}
function reviewed(journal: BehaviorChainJournal, chain: BehaviorChain, obs: ChainObservation, slot = 'primary', comment = 17): BehaviorChain {
  return finish(journal, chain, `issue-${slot}`, 'review-issue', chainBasis(['issue', obs.issue.revision]),
    { status: 'completed', action: 'commented', outcome: 'commented', issue_revision: obs.issue.revision,
      receipts: [{ issue: 'Example/Repo#7', comment_id: comment, author: 'reviewer' }] }, slot)
}
function pull(obs: ChainObservation): void {
  obs.publication = { pull_number: 21, head_sha: HEAD, head_invocation: 'implementation', state: 'open', merged: false, merge_sha: null }
  obs.pull = { number: 21, head: HEAD, headSince: NOW, state: 'open', draft: false, merged: false, mergeSha: null,
    queueEntry: null, queueRemoval: null, changesRequested: false, unresolved: 0, approved: false, ready: false,
    reviewIds: [27], reviewContext: CONTEXT, mergedAt: NOW,
    reviewReceipts: [['pr-review', 27], ['verify-integration-repair', 28]].map(([id, number]) => ({
      id: Number(number), head: HEAD, state: number === 28 ? 'APPROVED' : 'COMMENTED', invocation: chainBasis(id).slice(0, 32), submittedAt: NOW,
      response: reviewResponse(chainBasis(id).slice(0, 32)) })),
    reviewRevision: 'findings-1', greyRuns: [], pending: false, failing: [], conflict: false, behind: false }
}

it('replays #893 reply envelopes without resetting the repair basis, while retaining new review input', () => {
  const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  const finding = { id: '5819409482', author: 'bit-mis', state: 'CHANGES_REQUESTED',
    revision: '7e4de00eda213f936433e4ee39889882377435775cdf7a1bbbbdb0fe8e2041a5' }
  const page = (reviews: ReviewsObservation['reviews'], comments: NonNullable<ReviewsObservation['comments']> = []): ReviewsObservation =>
    ({ found: true, truncated: false, reviews, comments, threads: [] })
  const basis = (reviews: ReviewsObservation['reviews'], comments: NonNullable<ReviewsObservation['comments']> = []) => {
    const revisions = new Map<string, unknown>()
    addReviewBasis(revisions, page(reviews, comments), 'mikkokotila')
    return chainBasis([...revisions].sort(([a], [b]) => a.localeCompare(b)))
  }
  const original = basis([finding])
  const replies = ['5819457846', '5819457911', '5819458004', '5819458131', '5819458204',
    '5819458309', '5819458412', '5819458494', '5819458600', '5819458741']
    .map(id => ({ id, author: 'mikkokotila', state: 'COMMENTED', revision: empty }))
  const replyComments = [{ id: 'reply', author: 'mikkokotila', thread: 'thread', resolved: false, revision: 'reply' }]
  expect(basis([finding, ...replies], replyComments)).toBe(original)

  const { journal, chain } = setup(); const obs = observation(); pull(obs)
  let current = reviewed(journal, chain, obs)
  current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
    { status: 'completed', action: 'requested_changes', outcome: 'changes_requested', review_id: 27, head_sha: HEAD })
  obs.pull!.reviewReceipts[0].state = 'CHANGES_REQUESTED'
  Object.assign(obs.pull!, { changesRequested: true, unresolved: 1, reviewRevision: original })
  const repair = invocation('reply-repair', 'repair-pr', 'repair')
  repair.request.context = { head: HEAD, reviewRevision: original }
  current = record(journal, current, { type: 'invocation.admitted', invocation: repair })
  current = record(journal, current, { type: 'invocation.settled', invocationId: repair.id, callId: 'reply-call', outcome: 'no_changes',
    evidence: { status: 'completed', action: 'no_changes', outcome: 'no_changes', head_sha: HEAD } })
  obs.pull!.reviewRevision = basis([finding, ...replies], replyComments)
  expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
  for (const changed of [
    [...replies, { id: 'new', author: 'bit-mis', state: 'COMMENTED', revision: empty }],
    [...replies, { id: 'new', author: 'mikkokotila', state: 'COMMENTED', revision: 'substantive' }],
    [...replies, { id: 'new', author: 'mikkokotila', state: 'COMMENTED' }],
    [...replies, { ...finding, revision: 'edited' }],
    [...replies, { ...finding, state: 'DISMISSED' }],
  ]) {
    obs.pull!.reviewRevision = basis([finding, ...changed], replyComments)
    expect(obs.pull!.reviewRevision).not.toBe(original)
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
  }
  const reviewerComment = { id: 'reviewer-comment', author: 'bit-mis', thread: 'thread', resolved: false, revision: 'finding' }
  expect(basis([finding, ...replies], [reviewerComment])).not.toBe(
    basis([finding, ...replies], [{ ...reviewerComment, resolved: true }]))
})

describe('progress clock', () => {
  it('continues a chain’s clock over its new events only, as a replay from the start reads it', () => {
    const { journal, chain } = setup()
    const observed = (change: (obs: ChainObservation) => void) => { const obs = observation(); pull(obs); change(obs); return obs }
    let current = record(journal, chain, { type: 'chain.observed', observation: observed((obs) => { obs.pull!.pending = true; obs.pull!.checksState = 'PENDING' }) })
    current = record(journal, current, { type: 'chain.observed', observation: observed((obs) => { obs.pull!.checksState = 'SUCCESS' }) })
    const replay = () => chainProgressOf(journal.history(chain.id).map((row) => ({ sequence: row.sequence, at: row.at, event: JSON.parse(row.payload) as ChainEvent })), chain.id, undefined, true)
    const first = chainProgress(journal, chain.id, undefined, true)
    expect(first).toEqual(replay())
    expect(first.advances.length).toBeGreaterThan(0)
    const before = current.sequence
    current = record(journal, current, { type: 'chain.observed', observation: observed((obs) => { obs.pull!.checksState = 'SUCCESS'; obs.pull!.approved = true }) })
    current = record(journal, current, { type: 'chain.held', reason: 'person stopped it' })
    current = record(journal, current, { type: 'chain.observed', observation: observed((obs) => {
      obs.publication.head_sha = NEXT; obs.pull!.head = NEXT; obs.pull!.checksState = 'SUCCESS' }) })
    const read = vi.spyOn(journal, 'history')
    const next = chainProgress(journal, chain.id, undefined, true)
    expect(read.mock.calls.map(([, after]) => after)).toEqual([before])
    read.mockRestore()
    expect(next).toEqual(replay())
    expect(next.advances.length).toBeGreaterThan(first.advances.length)
    // What a caller is handed is its own: changing it never changes the clock kept.
    next.advances[0].at = 0
    next.advances[0].sequence = 0
    next.advances.length = 1
    expect(chainProgress(journal, chain.id, undefined, true)).toEqual(replay())
    // A failed invocation's view is still read from the start.
    expect(chainProgress(journal, chain.id, 'missing')).toEqual(chainProgressOf(journal.history(chain.id).map((row) => ({ sequence: row.sequence, at: row.at, event: JSON.parse(row.payload) as ChainEvent })), chain.id, 'missing'))
  })
})

describe('authoritative behavior journal', () => {
  it('reads a projection by its own text, one written another way the long way, and refuses any other state', () => {
    const { db, journal, chain } = setup()
    const next = record(journal, chain, { type: 'chain.held', reason: 'person stopped it' })
    expect(journal.read(chain.id)).toEqual(next)
    const stored = db.prepare('SELECT state FROM behavior_chain_current WHERE chain_id = ?').pluck().get(chain.id) as string
    const write = (state: string) => db.prepare('UPDATE behavior_chain_current SET state = ? WHERE chain_id = ?').run(state, chain.id)
    // The same state written with other spacing is still that state.
    write(JSON.stringify(JSON.parse(stored), null, 2))
    expect(journal.read(chain.id)).toEqual(next)
    // Another state is refused, however it is written.
    write(JSON.stringify({ ...JSON.parse(stored), held: 'someone else' }))
    expect(() => journal.read(chain.id)).toThrow(/disagrees with the authoritative event journal/)
    write(JSON.stringify({ ...JSON.parse(stored), held: 'someone else' }, null, 2))
    expect(() => journal.read(chain.id)).toThrow(/disagrees with the authoritative event journal/)
  })

  it('rebuilds every projection from immutable events and refuses corrupted authority', () => {
    const { db, journal, chain } = setup()
    const next = record(journal, chain, { type: 'chain.held', reason: 'person stopped it' })
    expect(() => db.prepare('DELETE FROM behavior_chain_events').run()).toThrow('immutable')
    expect(() => db.prepare("UPDATE behavior_chain_events SET payload = '{}' ").run()).toThrow('immutable')
    db.prepare("UPDATE behavior_chain_current SET state = '{}' ").run()
    expect(() => journal.read(chain.id)).toThrow('authoritative event journal')
    journal.rebuild()
    expect(journal.read(chain.id)).toEqual(next)
    db.prepare('DELETE FROM behavior_chain_current').run()
    expect(() => journal.read(chain.id)).toThrow('rebuild')
    journal.rebuild()
    expect(journal.read(chain.id)).toEqual(next)
  })

  it('makes duplicate triggers idempotent, conflicts loud and stale concurrent decisions unable to launch', () => {
    const { journal, chain } = setup()
    const event: ChainEvent = { type: 'chain.waiting', reason: 'CI is running' }
    const next = journal.append(chain.id, 'observation-1', chain.sequence, event, NOW)
    expect(journal.append(chain.id, 'observation-1', chain.sequence, event, NOW + 1)).toEqual(next)
    expect(() => journal.append(chain.id, 'observation-1', next.sequence, { type: 'chain.resumed' }, NOW)).toThrow('identity conflicts')
    expect(() => journal.append(chain.id, 'new', chain.sequence, { type: 'chain.resumed' }, NOW)).toThrow('changed before event admission')
  })

  it('retains ownership across restart and refuses a second invocation while an outcome is uncertain', () => {
    const { db, journal, chain } = setup()
    const admitted = record(journal, chain, { type: 'invocation.admitted', invocation: invocation('first', 'implement-issue', 'body') })
    const uncertain = record(journal, admitted, { type: 'invocation.uncertain', invocationId: 'first', reason: 'publication response lost' })
    const recovered = new BehaviorChainJournal(db); recovered.rebuild()
    expect(recovered.read(chain.id)).toEqual(uncertain)
    expect(() => record(recovered, uncertain, { type: 'invocation.admitted', invocation: invocation('duplicate', 'implement-issue', 'body') })).toThrow('already owns')
    expect(decideBehaviorChain(uncertain, observation(), NOW)).toMatchObject({ kind: 'wait' })
  })

  it('does not steal an existing Chat binding and never turns CLOSED or queue admission into merge completion', () => {
    const { db, journal, chain } = setup()
    db.exec('CREATE TABLE chat_work_bindings (target TEXT)')
    db.prepare('INSERT INTO chat_work_bindings VALUES (?)').run('https://github.com/example/repo/issues/8')
    expect(() => journal.append('example/repo#8', 'seed-8', 0, { type: 'chain.admitted', repository: 'Example/Repo', issue: 8,
      branch: 'poise/issue-8', author: 'author', reviewer: 'reviewer' }, NOW)).toThrow('already owned')
    expect(() => record(journal, chain, { type: 'chain.merged', mergeSha: MERGE,
      evidence: { repository: 'Example/Repo', pull_number: 21, state: 'closed', outcome: 'enqueued' } })).toThrow('verified GitHub merge artifact')
    expect(record(journal, chain, { type: 'chain.merged', mergeSha: MERGE,
      evidence: { repository: 'Example/Repo', pull_number: 21, merged: true, merge_sha: MERGE } }).mergeSha).toBe(MERGE)
  })
})

describe('completion-driven atomic behavior decisions', () => {
  it.each(['review-pr', 'approve-pr'] as const)('immediately re-admits a released %s budget hold only for a verified changed packet', behavior => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    if (behavior === 'approve-pr') current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    const initial = decideBehaviorChain(current, obs, NOW)
    if (initial.kind !== 'invoke' || initial.behavior !== behavior) throw new Error('expected review admission')
    const root = 'a'.repeat(32), call = 'b'.repeat(32), basis = 'c'.repeat(64)
    const link = { root_call: root, generation: 4, basis, slot: 'primary' }
    current = record(journal, current, { type: 'invocation.admitted', invocation: invocation('held', behavior, initial.basis) })
    current = record(journal, current, { type: 'invocation.settled', invocationId: 'held', callId: call,
      outcome: 'incomplete', evidence: { status: 'failed', action: 'not_started', outcome: 'incomplete', head_sha: null,
        review_id: null, receipts: null, error_code: 'review_continuation_held', error: 'cumulative review time allowance exhausted',
        completedAt: NOW, resources_settled_at: new Date(NOW).toISOString(), resource_ownership: { version: 1, roots: [], errors: [] },
        artifact: { phase: 'reviewing', review_resume: link } } })
    const proof = { root, last_call: call, generation: 4, basis, actor: 'reviewer', slot: 'primary', model: REVIEWER.model,
      behavior: behavior === 'review-pr' ? 'pr_review' as const : 'pr_approve' as const, source: 'poise:behavior-chain',
      repository: chain.repository, number: '21', head: HEAD, changed: true, old_input_sha: 'd'.repeat(64), input_sha: 'e'.repeat(64), basis_available: true }
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait' })
    for (const invalid of [{ ...proof, changed: false }, { ...proof, input_sha: proof.old_input_sha },
      { ...proof, root: 'f'.repeat(32) }, { ...proof, slot: 'other' }, { ...proof, head: NEXT }, { ...proof, model: 'other' }]) {
      expect(decideBehaviorChain(current, { ...obs, heldReviewInputs: [invalid] }, NOW)).toMatchObject({ kind: 'wait' })
    }
    expect(decideBehaviorChain(current, { ...obs, heldReviewInputs: [proof] }, NOW)).toMatchObject({ kind: 'invoke', behavior,
      reason: 'review inputs changed after the released budget hold' })
    const unsafe = structuredClone(current)
    unsafe.invocations.at(-1)!.evidence!.review_id = 99
    expect(decideBehaviorChain(unsafe, { ...obs, heldReviewInputs: [proof] }, NOW)).toMatchObject({ kind: 'wait' })
  })

  it.each(['review-pr', 'approve-pr'] as const)('reuses a %s checkpoint after a preflight failure with no progress receipt', behavior => {
    const { journal, chain } = setup()
    const obs = observation()
    pull(obs)
    let current = reviewed(journal, chain, obs)
    if (behavior === 'approve-pr') {
      current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
        { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    }
    const initial = decideBehaviorChain(current, obs, NOW)
    if (initial.kind !== 'invoke' || initial.behavior !== behavior) throw new Error('expected review admission')
    const root = '1'.repeat(32)
    const link = { root_call: root, basis: '2'.repeat(64), generation: 13 }
    const checkpoint = { ...link, unit: 6, required_units: 23, attempts: 7, spent_ms: 60_000,
      allowance_ms: 2_826_000, last_progress_at: NOW, progress_call: root }
    const released = { completedAt: NOW, resources_settled_at: new Date(NOW).toISOString(),
      resource_ownership: { version: 1, roots: [], errors: [] }, action: 'not_started' }
    current = record(journal, current, { type: 'invocation.admitted', invocation: invocation('first-slice', behavior, initial.basis) })
    current = record(journal, current, { type: 'invocation.settled', invocationId: 'first-slice', callId: root,
      outcome: 'review_continuation_required', evidence: { ...released, status: 'deferred', outcome: 'incomplete',
        artifact: { phase: 'reviewing', review_resume: link, review_checkpoint: checkpoint } } })
    current = record(journal, current, { type: 'invocation.admitted', invocation: invocation('preflight', behavior, initial.basis) })
    current = record(journal, current, { type: 'invocation.settled', invocationId: 'preflight', callId: '3'.repeat(32),
      outcome: 'preflight_failed', evidence: { ...released, status: 'failed', outcome: 'preflight_failed' } })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait', reason: `${behavior} is in native failure backoff` })
    expect(decideBehaviorChain(current, { ...obs, checkedAt: NOW + 60_000 }, NOW + 60_000)).toMatchObject({
      kind: 'invoke', behavior, checkpoint,
    })
    const reset = NOW + 300_000
    current.invocations.at(-2)!.evidence!.artifact = { phase: 'reviewing',
      review_resume: link, review_checkpoint: checkpoint, review_finalization_quota_reset_at: reset }
    expect(decideBehaviorChain(current, { ...obs, checkedAt: reset - 1 }, reset - 1)).toMatchObject({
      kind: 'wait', reason: expect.stringContaining('GitHub REST quota'),
    })
    expect(decideBehaviorChain(current, { ...obs, checkedAt: reset }, reset)).toMatchObject({
      kind: 'invoke', behavior, checkpoint,
    })
  })

  it('retains receipted partial findings for repair without granting merge clearance', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'requested_changes', outcome: 'incomplete', review_id: 27, head_sha: HEAD })
    const response = { ...reviewResponse(chainBasis('pr-review').slice(0, 32)), coverage: 'incomplete' }
    current.invocations.at(-1)!.evidence!.artifact = { review_response: response }
    Object.assign(obs.pull!.reviewReceipts[0], { state: 'CHANGES_REQUESTED', response })
    obs.pull!.changesRequested = true
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
    obs.pull!.changesRequested = false; obs.pull!.approved = true; obs.pull!.ready = true
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'hold',
      reason: 'merge requires a retained substantive final-context review response' })
  })

  it('advances a receipted partial review to approval and still requires a substantive merge verdict', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'incomplete', review_id: 27, head_sha: HEAD })
    const receipt = { ...reviewResponse(chainBasis('pr-review').slice(0, 32)), coverage: 'incomplete' }
    current.invocations.at(-1)!.evidence!.artifact = { review_response: receipt }
    obs.pull!.reviewReceipts[0].response = receipt
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
    obs.pull!.approved = true; obs.pull!.ready = true
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'hold',
      reason: 'merge requires a retained substantive final-context review response' })
  })

  it('keeps acknowledgements pending and rejects metadata, late and superseded response coverage', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    const first = invocation('pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]))
    current = record(journal, current, { type: 'invocation.admitted', invocation: first })
    current = record(journal, current, { type: 'invocation.started', invocationId: first.id })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait' })
    current = record(journal, current, { type: 'invocation.settled', invocationId: first.id,
      callId: chainBasis(first.id).slice(0, 32), outcome: 'clean', evidence: { status: 'completed', action: 'reviewed_clean',
        review_id: 27, head_sha: HEAD, completedAt: NOW } })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'hold' })
    const valid = structuredClone(current)
    valid.invocations.at(-1)!.evidence!.artifact = { review_response: reviewResponse(chainBasis(first.id).slice(0, 32)) }
    expect(decideBehaviorChain(valid, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
    for (const coverage of ['incomplete', null, true, {}]) {
      const partial = structuredClone(valid)
      const response = { ...reviewResponse(chainBasis(first.id).slice(0, 32)), coverage }
      partial.invocations.at(-1)!.evidence!.artifact = { review_response: response }
      const bounded = structuredClone(obs)
      bounded.pull!.reviewReceipts[0].response = response
      expect(decideBehaviorChain(partial, bounded, NOW)).toMatchObject({ kind: 'hold' })
      bounded.pull!.approved = true; bounded.pull!.ready = true
      expect(decideBehaviorChain(partial, bounded, NOW)).toMatchObject({ kind: 'hold' })
    }
    const late = structuredClone(valid)
    late.invocations.at(-1)!.evidence!.completedAt = NOW + 1
    expect(decideBehaviorChain(late, obs, NOW)).toMatchObject({ kind: 'hold' })
    obs.pull!.reviewContext = '5'.repeat(64)
    expect(decideBehaviorChain(valid, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
    obs.pull!.head = NEXT
    expect(decideBehaviorChain(valid, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
  })

  it('records an external merge separately and retains its open review obligation through rebuild', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    obs.pull!.merged = true; obs.pull!.mergeSha = MERGE; obs.pull!.state = 'closed'
    expect(decideBehaviorChain(chain, obs, NOW)).toMatchObject({ kind: 'hold', reason: expect.stringContaining('open review obligation') })
    const merged = record(journal, chain, { type: 'chain.merged', mergeSha: MERGE,
      evidence: { repository: chain.repository, pull_number: 21, merged: true, merge_sha: MERGE, review_complete: false } })
    expect(merged).toMatchObject({ mergeSha: MERGE, reviewPending: true })
    journal.rebuild()
    expect(journal.read(chain.id)).toEqual(merged)
    expect(journal.active().map(item => item.id)).toContain(chain.id)
  })

  it('requires every configured review slot and its actually posted comment before implementation, without a settle delay', () => {
    const { journal, chain } = setup(); const obs = observation()
    obs.issueReviewers = [REVIEWER, { ...REVIEWER, slot: 'secondary' }, { ...REVIEWER, slot: 'tertiary' }]
    expect(decideBehaviorChain(chain, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-issue', reviewer: { slot: 'primary' } })
    let current = reviewed(journal, chain, obs)
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-issue', reviewer: { slot: 'secondary' } })
    current = reviewed(journal, current, obs, 'secondary', 18)
    current = reviewed(journal, current, obs, 'tertiary', 19)
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'implement-issue' })
    obs.issue.commentIds.pop()
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'hold', reason: expect.stringContaining('posted GitHub comment') })
    obs.issue.revision = 'edited body'
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-issue' })
  })

  it('requires an actual current-head PR review, treats a new head as a fresh review cycle and retains strict CI/approval gates', () => {
    const { journal, chain } = setup(); const obs = observation()
    let current = reviewed(journal, chain, obs); pull(obs)
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    obs.pull!.pending = true
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait', reason: 'exact-head CI is still running' })
    obs.pull!.pending = false
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
    obs.pull!.approved = true; obs.pull!.ready = true
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'merge-pr' })
    obs.pull!.head = NEXT
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
  })

  it('repairs a first conflicting PR before spending review slots, then requires every review and the normal merge gates on the new head', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    obs.prReviewers.push({ ...REVIEWER, slot: 'secondary' })
    Object.assign(obs.pull!, { conflict: true, reviewIds: [], reviewReceipts: [] })
    const repair = decideBehaviorChain(current, obs, NOW)
    expect(repair).toMatchObject({ kind: 'invoke', behavior: 'repair-pr', actor: 'author', reviewer: REVIEWER,
      basis: chainBasis(['repair', HEAD, [], true, false, false, 0, obs.pull!.reviewRevision, obs.issue.revision]) })
    if (repair.kind !== 'invoke') throw new Error('expected conflict repair')
    current = finish(journal, current, 'conflict-repair', 'repair-pr', repair.basis,
      { status: 'completed', action: 'published', outcome: 'published', head_sha: NEXT })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait', reason: expect.stringContaining('repair-pr finished') })
    obs.publication.head_sha = NEXT; obs.publication.head_invocation = 'conflict-repair'
    obs.pull!.head = NEXT; obs.pull!.conflict = false
    obs.pull!.reviewRevision = 'repaired-findings'
    for (const [index, reviewer] of obs.prReviewers.entries()) {
      const basis = chainBasis(['pr', NEXT, CONTEXT])
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr', basis,
        reviewer: { slot: reviewer.slot } })
      const id = `repaired-${reviewer.slot}`
      current = finish(journal, current, id, 'review-pr', basis,
        { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 30 + index, head_sha: NEXT }, reviewer.slot)
      obs.pull!.reviewIds.push(30 + index)
      obs.pull!.reviewReceipts.push({ id: 30 + index, head: NEXT, state: 'COMMENTED', invocation: chainBasis(id).slice(0, 32),
        submittedAt: NOW, response: reviewResponse(chainBasis(id).slice(0, 32), NEXT) })
    }
    obs.pull!.pending = true
    expect(decideBehaviorChain(current, obs, NOW)).toEqual({ kind: 'wait', reason: 'exact-head CI is still running' })
    obs.pull!.pending = false
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
    obs.pull!.approved = true; obs.pull!.unresolved = 1
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'resolve-threads' })
    obs.pull!.unresolved = 0
    expect(decideBehaviorChain(current, obs, NOW)).toEqual({ kind: 'wait', reason: 'native repository readiness gates are not satisfied' })
    obs.pull!.ready = true
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'merge-pr' })
    obs.pull!.queueEntry = 'repaired-queue-entry'
    expect(decideBehaviorChain(current, obs, NOW)).toEqual({ kind: 'wait', reason: 'native merge queue owns entry repaired-queue-entry' })
  })

  it('reviews a PR with failing CI, then repairs CI and reviews the repaired head', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    Object.assign(obs.pull!, { failing: ['unit:failure'], reviewIds: [], reviewReceipts: [] })
    const review = decideBehaviorChain(current, obs, NOW)
    expect(review).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
    current = finish(journal, current, 'review-red-ci', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 28, head_sha: HEAD })
    obs.pull!.reviewIds.push(28)
    obs.pull!.reviewReceipts.push({ id: 28, head: HEAD, state: 'COMMENTED', invocation: chainBasis('review-red-ci').slice(0, 32),
      submittedAt: NOW, response: reviewResponse(chainBasis('review-red-ci').slice(0, 32), HEAD) })
    obs.reviewCap = 1
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
    obs.reviewCap = 3
    const repair = decideBehaviorChain(current, obs, NOW)
    expect(repair).toMatchObject({ kind: 'invoke', behavior: 'repair-pr', actor: 'author', reviewer: REVIEWER,
      basis: chainBasis(['repair', HEAD, ['unit:failure'], false, false, false, 0, obs.pull!.reviewRevision, obs.issue.revision]) })
    if (repair.kind !== 'invoke') throw new Error('expected CI-failure repair')
    current = finish(journal, current, 'ci-repair', 'repair-pr', repair.basis,
      { status: 'completed', action: 'published', outcome: 'published', head_sha: NEXT })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait', reason: expect.stringContaining('repair-pr finished') })
    obs.publication.head_sha = NEXT; obs.publication.head_invocation = 'ci-repair'
    Object.assign(obs.pull!, { head: NEXT, failing: [], reviewRevision: 'repaired-findings', reviewIds: [], reviewReceipts: [] })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr',
      basis: chainBasis(['pr', NEXT, CONTEXT]) })
  })

  it('leaves completed grey CI to the existing grey recovery instead of the pre-review CI repair', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    Object.assign(obs.pull!, { failing: ['grey-check:cancelled'], greyRuns: [{ id: 99, attempt: 2 }], reviewIds: [], reviewReceipts: [] })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    obs.pull!.reviewIds.push(27)
    obs.pull!.reviewReceipts.push({ id: 27, head: HEAD, state: 'COMMENTED', invocation: chainBasis('pr-review').slice(0, 32),
      submittedAt: NOW, response: reviewResponse(chainBasis('pr-review').slice(0, 32), HEAD) })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'rerun-grey-ci' })
  })

  it.each([
    ['started', 'review-pr is started'], ['uncertain', 'review-pr is uncertain'],
    ['held', 'operator hold'], ['queue', 'native merge queue owns'], ['stale', 'observations need refreshing'],
  ])('preserves the %s guard before conflict or CI-failure repair or PR review', (guard, reason) => {
    for (const defect of ['conflict', 'failing'] as const) {
      const { journal, chain } = setup(); const obs = observation(); pull(obs)
      let current = reviewed(journal, chain, obs)
      Object.assign(obs.pull!, defect === 'conflict'
        ? { conflict: true, failing: [], reviewIds: [], reviewReceipts: [] }
        : { conflict: false, failing: ['unit:failure'], reviewIds: [], reviewReceipts: [] })
      if (guard === 'started' || guard === 'uncertain') {
        current = record(journal, current, { type: 'invocation.admitted', invocation: invocation('owned-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT])) })
        current = record(journal, current, { type: 'invocation.started', invocationId: 'owned-review' })
        if (guard === 'uncertain') current = record(journal, current, { type: 'invocation.uncertain', invocationId: 'owned-review', reason: 'verdict unavailable' })
      }
      if (guard === 'held') current = record(journal, current, { type: 'chain.held', reason: 'operator hold' })
      if (guard === 'queue') obs.pull!.queueEntry = 'existing-entry'
      if (guard === 'stale') obs.checkedAt = NOW - 120_001
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait', reason: expect.stringContaining(reason) })
    }
  })

  it('merges a ready pull request without making its outdated threads a prerequisite', () => {
    const { journal, chain } = setup(); const obs = observation()
    let current = reviewed(journal, chain, obs); pull(obs)
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    Object.assign(obs.pull!, { approved: true, ready: true, unresolvedOutdated: 1, readinessBlockers: [] })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'merge-pr' })
  })

  it('repairs actual blockers with a fresh invocation and diagnoses queue rejection instead of blindly re-enqueuing', () => {
    const { journal, chain } = setup(); const obs = observation()
    let current = reviewed(journal, chain, obs); pull(obs)
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    for (const flag of ['conflict', 'behind', 'changesRequested'] as const) {
      obs.pull![flag] = true
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
      obs.pull![flag] = false
    }
    obs.pull!.failing = ['unit:failure']
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
    obs.pull!.failing = []
    current = finish(journal, current, 'merge', 'merge-pr', 'merge-basis', { status: 'completed', outcome: 'enqueued', head_sha: HEAD, queue_entry_id: 'queue-1' }, null)
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait', reason: expect.stringContaining('removal evidence') })
    obs.pull!.queueRemoval = { id: 'removal-1', reason: 'failed_checks', at: NOW, actor: null }
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr', reason: expect.stringContaining('PR-head green checks do not prove integration success') })
    obs.pull!.queueRemoval.reason = 'manual'
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'hold', reason: expect.stringContaining('decision') })
    current = record(journal, current, { type: 'chain.observed', observation: structuredClone(obs) })
    obs.pull!.merged = true; obs.pull!.mergeSha = MERGE; obs.pull!.state = 'closed'
    expect(decideBehaviorChain(current, obs, NOW)).toEqual({ kind: 'complete', mergeSha: MERGE })
  })

  it('waits for a confirmed merge when the queue reports merged during an open-PR observation', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    current = finish(journal, current, 'queue', 'merge-pr', 'queue-basis',
      { status: 'completed', outcome: 'enqueued', head_sha: HEAD, queue_entry_id: 'original-entry' }, null)
    obs.pull!.approved = true; obs.pull!.ready = true
    obs.pull!.queueRemoval = { id: 'merged-removal', reason: 'merged', at: NOW, actor: null }
    const decision = decideBehaviorChain(current, obs, NOW)
    expect(decision).toEqual({ kind: 'wait', reason: 'GitHub queue reports a merge; awaiting confirmed merge evidence' })
    if (decision.kind !== 'wait') throw new Error('expected merge observation wait')
    current = record(journal, current, { type: 'chain.observed', observation: structuredClone(obs) })
    current = record(journal, current, { type: 'chain.waiting', reason: decision.reason })
    journal.rebuild()
    current = journal.read(chain.id)!
    expect(current.held).toBeNull()
    expect(current.mergeSha).toBeNull()
    expect(current.invocations).toHaveLength(3)
    obs.pull!.merged = true; obs.pull!.state = 'closed'; obs.pull!.mergeSha = MERGE
    expect(decideBehaviorChain(current, obs, NOW)).toEqual({ kind: 'complete', mergeSha: MERGE })
  })

  it('surfaces an unmergeable queue entry after 24 hours without resetting attention age on polls or restart', () => {
    const { db, journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    Object.assign(obs.pull!, { approved: true, checksState: 'SUCCESS', queueEntry: 'entry',
      queueEntryDetails: { id: 'entry', state: 'UNMERGEABLE', base: NEXT, head: null } })
    current = record(journal, current, { type: 'chain.observed', observation: structuredClone(obs) })
    const decision = decideBehaviorChain(current, obs, NOW)
    expect(decision).toMatchObject({ kind: 'wait', reason: expect.stringContaining('UNMERGEABLE; cause unknown') })
    if (decision.kind !== 'wait') throw new Error('expected queue wait')
    current = record(journal, current, { type: 'chain.waiting', reason: decision.reason })
    for (const elapsed of [CHAIN_ATTENTION_DELAY_MS - 1, CHAIN_ATTENTION_DELAY_MS, CHAIN_ATTENTION_DELAY_MS + 1000]) {
      obs.checkedAt = NOW + elapsed
      current = journal.append(chain.id, `poll-${elapsed}`, current.sequence, { type: 'chain.observed', observation: structuredClone(obs) }, obs.checkedAt)
      const attention = behaviorChainAttention(journal, obs.checkedAt)
      if (elapsed < CHAIN_ATTENTION_DELAY_MS) expect(attention).toEqual([])
      else expect(attention[0]).toMatchObject({ progressAt: NOW, ageMs: elapsed,
        evidence: { state: 'fresh', gates: expect.arrayContaining(['Queue UNMERGEABLE; cause unknown']) },
        nextAction: 'Queue UNMERGEABLE needs attention; cause unknown. Await GitHub queue resolution or removal; GitHub retains ownership' })
    }
    const before = behaviorChainAttention(journal, obs.checkedAt)
    const recovered = new BehaviorChainJournal(db); recovered.rebuild()
    expect(behaviorChainAttention(recovered, obs.checkedAt)).toEqual(before)
    expect(recovered.read(chain.id)!.held).toBeNull()
  })

  it.each([{ shared: false, reason: 'failed_checks' }, { shared: true, reason: 'failed_checks' }, { shared: false, reason: 'merge_conflict' }])(
    'requires diagnosis, baseline recovery when shared=$shared, and approval after $reason before a fresh integration attempt', ({ shared, reason }) => {
    const { journal, chain } = setup(); const obs = observation()
    let current = reviewed(journal, chain, obs); pull(obs)
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    current = finish(journal, current, 'queue', 'merge-pr', 'queue-basis', { status: 'completed', outcome: 'enqueued', head_sha: HEAD }, null)
    obs.pull!.approved = true; obs.pull!.ready = true
    obs.pull!.queueEntry = 'unmergeable-entry'
    obs.pull!.queueEntryDetails = { id: 'unmergeable-entry', state: 'UNMERGEABLE', base: NEXT, head: null }
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait', reason: expect.stringContaining('UNMERGEABLE; cause unknown') })
    obs.pull!.queueEntry = null; obs.pull!.queueEntryDetails = null
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait', reason: expect.stringContaining('removal evidence') })
    obs.pull!.queueRemoval = { id: 'failed-integration', reason, at: NOW, actor: null }
    const repair = decideBehaviorChain(current, obs, NOW)
    expect(repair).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
    if (repair.kind !== 'invoke') throw new Error('expected repair')
    const repairInvocation = invocation('diagnosis', 'repair-pr', repair.basis)
    repairInvocation.request.context = { head: HEAD, reviewRevision: obs.pull!.reviewRevision, queueRemoval: 'failed-integration' }
    current = record(journal, current, { type: 'invocation.admitted', invocation: repairInvocation })
    current = record(journal, current, { type: 'invocation.settled', invocationId: 'diagnosis', callId: 'diagnosis-native', outcome: 'no_changes',
      evidence: { status: 'completed', action: 'no_changes', head_sha: HEAD,
        ...(shared ? { artifact: { ci_dependency: { head: HEAD, integration: MERGE, base: NEXT, removal: 'failed-integration',
          remediation: 'https://github.com/Example/Repo/pull/99', allShared: true,
          failures: [{ name: 'unit', check: 11, run: 10, workflow: 1 }] } } } : {}) } })
    if (shared) {
      const waiting = { kind: 'wait', reason: expect.stringContaining('shared baseline CI dependency') }
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject(waiting)
      obs.ciDependency = { invocationId: 'diagnosis', base: NEXT, recovered: false }
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject(waiting)
      // A shared shard never excuses a separate candidate defect.
      obs.pull!.failing = ['candidate-only:failure']
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
      obs.pull!.failing = []
      obs.pull!.queueRemoval!.id = 'new-failed-integration'
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
      obs.pull!.queueRemoval!.id = 'failed-integration'
      current = record(journal, current, { type: 'chain.observed', observation: structuredClone(obs) })
      const decision = decideBehaviorChain(current, obs, NOW)
      if (decision.kind !== 'wait') throw new Error('expected dependency wait')
      current = record(journal, current, { type: 'chain.waiting', reason: decision.reason })
      journal.rebuild()
      current = journal.read(chain.id)!
      expect(current.held).toBeNull()
      expect(current.waiting).toContain('check 11')
      expect(current.waiting).toContain(HEAD)
      expect(current.waiting).toContain(NEXT)
      obs.ciDependency.recovered = true
      expect(decideBehaviorChain({ ...current, held: 'operator hold' }, obs, NOW)).toEqual({ kind: 'wait', reason: 'operator hold' })
      // Recovery cannot adopt another head or its old reviews.
      obs.pull!.head = NEXT
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
      obs.pull!.head = HEAD
      obs.pull!.reviewContext = '5'.repeat(64)
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
      obs.pull!.reviewContext = CONTEXT
    }
    const verify = decideBehaviorChain(current, obs, NOW)
    expect(verify).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
    if (verify.kind !== 'invoke') throw new Error('expected independent approval')
    obs.pull!.reviewIds.push(28)
    current = finish(journal, current, 'verify-integration-repair', 'approve-pr', verify.basis,
      { status: 'completed', action: 'approved', outcome: 'approved', review_id: 28, head_sha: HEAD })
    if (shared) {
      obs.ciDependency!.base = '7'.repeat(40)
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
      obs.ciDependency!.base = NEXT
    }
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'merge-pr' })
    // Admission to the second queue attempt still cannot complete the chain.
    obs.pull!.queueEntry = 'second-integration-attempt'
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'wait' })
  })

  it('hands a published repair to approval after its fresh review instead of repeating repair for the answered thread', () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    const repair = invocation('repair', 'repair-pr', 'original-findings')
    repair.request.context = { head: NEXT, reviewRevision: 'original-findings' }
    repair.request.argv = ['--atomic-work', 'Example/Repo#7', '--expected-issue-revision', obs.issue.revision]
    current = record(journal, current, { type: 'invocation.admitted', invocation: repair })
    current = record(journal, current, { type: 'invocation.settled', invocationId: repair.id, callId: 'repair-call', outcome: 'published',
      evidence: { status: 'completed', action: 'published', outcome: 'published', head_sha: HEAD } })
    obs.publication.head_invocation = 'repair-call'
    obs.pull!.unresolved = 1
    obs.pull!.reviewRevision = 'fresh-clean-review-with-original-thread'
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'review-pr' })
    current = finish(journal, current, 'pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT]),
      { status: 'completed', action: 'reviewed_clean', outcome: 'clean', review_id: 27, head_sha: HEAD })
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'approve-pr' })
    for (const flag of ['conflict', 'behind', 'changesRequested'] as const) {
      obs.pull![flag] = true
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
      obs.pull![flag] = false
    }
    obs.pull!.failing = ['unit:failure']
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
    obs.pull!.failing = []
    obs.publication.head_invocation = 'unrelated-call'
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
    obs.publication.head_invocation = 'repair-call'
    current.invocations.find(item => item.id === repair.id)!.request.argv[3] = 'superseded-issue-revision'
    expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
  })
})

describe('native admission and recovery', () => {
  function operations(overrides: Partial<ChainRuntimeOperations> = {}): ChainRuntimeOperations {
    return { enabled: () => true, accounts: () => ({ author: 'author', reviewer: 'reviewer' }), discover: async () => [],
      ownsRepository: () => true, observe: async () => ({ ...observation(), checkedAt: Date.now() }),
      readInvocations: async () => ({ entries: [], quarantined: [] }), received: () => {}, available: () => true, capacity: () => 2,
      permitted: () => true, request: async () => ({ command: 'agent-interface', argv: ['--model', 'fixture-model'], cwd: '/fixture' }),
      launch: async () => true, perform: async () => ({}), resumePublication: async () => { throw new Error('unexpected publication resume') },
      readActionResult: async () => { throw new Error('unexpected native response read') },
      fenceClosedTarget: async () => { throw new Error('unexpected closed-target fence') }, wake: () => {}, ...overrides }
  }

  it.each(['already_queued', 'push_rejected', 'contradictory'])('settles %s only with original no-write evidence and resource release', async kind => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW)
    try {
      const { journal, chain } = setup()
      const obs = observation(); pull(obs)
      obs.pull!.queueEntry = 'external-entry'
      let current = reviewed(journal, chain, obs)
      const repair = invocation('original-repair', 'repair-pr', chainBasis(['repair', HEAD]))
      const callId = 'c'.repeat(32)
      repair.admittedAt = NOW - 1000
      repair.request.argv = ['--atomic-work', `${chain.repository}#7`, '--branch', chain.branch, '--pull-number', '21', '--expected-head', HEAD]
      repair.request.context = { head: HEAD, reviewRevision: 'findings-1', queueRemoval: 'old-removal' }
      current = record(journal, current, { type: 'chain.observed', observation: obs })
      current = record(journal, current, { type: 'invocation.admitted', invocation: repair })
      record(journal, current, { type: 'invocation.started', invocationId: repair.id })
      const call: LogEntry = { id: callId, correlation_id: repair.id, source: 'poise:behavior-chain', repo: chain.repository,
        pr_id: '21', actor: chain.author, model: REVIEWER.model, behavior: 'repair_pr', session_id: null, prompt: '',
        started_at: new Date(NOW - 1000).toISOString(), completed_at: new Date(NOW).toISOString(), time_elapsed: '1s',
        status: 'completed', action: 'not_started', outcome: 'repair_queue_blocked', head_sha: null, expected_head: HEAD,
        response: null, error: '', resources_settled_at: null, resource_ownership: { version: 1, roots: [], errors: [] },
        artifact: { phase: 'repair_queue_blocked', plan_sha: 'a'.repeat(64), prepared: { repository: chain.repository,
          branch: chain.branch, pull_number: 21, head_sha: HEAD, checkout_head: HEAD }, queue_blocker: {
          kind: kind === 'contradictory' ? 'push_rejected' : kind,
          repository: chain.repository, pull_number: 21, ref: `refs/heads/${chain.branch}`, head: HEAD, call_id: callId,
          checked_at: new Date(NOW - 250).toISOString(),
          ...(kind === 'already_queued' ? { entry_id: 'external-entry' } : { attempted_head: NEXT, rejection_code: 'GH006' }) },
        ...(kind === 'already_queued' ? {} : { publication_head: NEXT, replies_started: kind === 'contradictory' }) } }
      const calls = [call]
      const launch = vi.fn(async (admission: ChainInvocation) => {
        calls.push({ ...call, id: 'd'.repeat(32), correlation_id: admission.id, status: 'running', action: null,
          outcome: null, completed_at: null, artifact: null, resources_settled_at: null })
        return true
      })
      const received = vi.fn()
      const ops = operations({ launch, received, observe: async () => ({ ...structuredClone(obs), checkedAt: Date.now() }),
        readInvocations: async () => {
          const snapshot = parseAgentLogList(calls)
          expect(snapshot.quarantined).toEqual([])
          return snapshot
        } })
      await new BehaviorChainRuntime(journal, ops).run()
      expect(journal.read(chain.id)!.invocations.at(-1)).toMatchObject({ state: 'uncertain' })
      expect(received).not.toHaveBeenCalled()
      expect(launch).not.toHaveBeenCalled()

      call.resources_settled_at = new Date(NOW).toISOString()
      await new BehaviorChainRuntime(journal, ops).run()
      journal.rebuild()
      current = journal.read(chain.id)!
      if (kind === 'contradictory') {
        expect(current.invocations.at(-1)).toMatchObject({ state: 'uncertain', evidence: { queueBlockerConflict: true } })
        call.artifact!.replies_started = false
        await new BehaviorChainRuntime(journal, ops).run()
        expect(journal.read(chain.id)!.invocations.at(-1)).toMatchObject({ state: 'uncertain', evidence: { queueBlockerConflict: true } })
        expect(launch).not.toHaveBeenCalled()
        return
      }
      expect(current.invocations.at(-1)).toMatchObject({ state: 'settled', callId, outcome: 'repair_queue_blocked',
        evidence: { status: 'deferred', nativeCallStatus: 'completed', action: 'not_started', head_sha: null,
          artifact: { plan_sha: 'a'.repeat(64), queue_blocker: { kind } } } })
      expect(received).toHaveBeenCalledTimes(1)
      expect(launch).not.toHaveBeenCalled()
      obs.pull!.queueEntry = null
      obs.pull!.conflict = true
      obs.pull!.queueRemoval = { id: 'old-removal', reason: 'failed_checks', at: NOW, actor: null }
      expect(decideBehaviorChain(current, obs, NOW)).toEqual({ kind: 'wait', reason: 'queue entry disappeared; awaiting GitHub removal evidence' })
      obs.pull!.queueRemoval = { id: 'new-removal', reason: 'manual', at: NOW, actor: 'maintainer' }
      expect(decideBehaviorChain(current, obs, NOW)).toMatchObject({ kind: 'hold', reason: expect.stringContaining('manual') })
      obs.pull!.conflict = false

      clock.mockReturnValue(NOW + 60_000)
      if (kind === 'push_rejected') {
        obs.issue.open = false
        Object.assign(obs.pull!, { state: 'closed', merged: true, mergeSha: MERGE, mergedAt: Date.now(), queueRemoval: null })
        Object.assign(obs.publication, { state: 'closed', merged: true, merge_sha: MERGE })
      } else {
        obs.pull!.queueRemoval.reason = 'failed_checks'
      }
      await new BehaviorChainRuntime(journal, ops).run()
      await new BehaviorChainRuntime(journal, ops).run()
      current = journal.read(chain.id)!
      expect(current.invocations.filter(item => item.outcome === 'repair_queue_blocked')).toHaveLength(1)
      if (kind === 'push_rejected') {
        expect(current).toMatchObject({ mergeSha: MERGE, reviewPending: true })
        expect(launch).not.toHaveBeenCalled()
      } else {
        expect(current.invocations.at(-1)).toMatchObject({ behavior: 'repair-pr', state: 'started' })
        expect(launch).toHaveBeenCalledTimes(1)
      }
    } finally { clock.mockRestore() }
  })

  it.each(['one slot', 'bounded memory', 'spare slot'] as const)('preserves review admission order across runtimes with %s', async limit => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
    if (limit === 'bounded memory') {
      vi.stubEnv('POISE_BEHAVIOR_MEMORY_BUDGET_BYTES', '100')
      vi.stubEnv('POISE_BEHAVIOR_MEMORY_RESERVATION_BYTES', '60')
    }
    try {
      const { db, journal, chain: large } = setup()
      const small = journal.append(chainIdentity('Other/Repo', 8), 'small', 0, { type: 'chain.admitted', repository: 'Other/Repo', issue: 8,
        branch: 'poise/issue-8', author: large.author, reviewer: large.reviewer }, NOW)
      const observations = new Map([large, small].map(chain => {
        const obs = observation(); pull(obs); obs.issueReviewers = []; obs.pull!.reviewIds = []; obs.pull!.reviewReceipts = []; obs.pull!.pending = true
        return [chain.repository, obs]
      }))
      const launches: ChainInvocation[] = []
      const calls: LogEntry[] = []
      let capacity = limit === 'bounded memory' ? 2 : 1
      const shared = operations({
        capacity: () => capacity,
        availableSlots: () => capacity,
        measureHeadroom: () => ({ freeMemoryBytes: 1000, freeDiskBytes: 1000, diskPath: '/fixture' }),
        observe: async chain => structuredClone(observations.get(chain.repository)!),
        readInvocations: async ids => ({ entries: calls.filter(call => ids.includes(call.correlation_id!)), quarantined: [] }),
        request: async (chain, _obs, decision) => ({ command: 'agent-interface', cwd: '/fixture', argv: [
          '--pr-review', `https://github.com/${chain.repository}/pull/21`, '--model', REVIEWER.model, '--expected-head', HEAD,
          ...reviewContinuationArgs('primary', decision.checkpoint),
        ] }),
        launch: async invocation => { launches.push(invocation); return true },
      })
      const runtime = (owner: string) => new BehaviorChainRuntime(new BehaviorChainJournal(db), {
        ...shared, ownsRepository: repository => repository.split('/')[0] === owner.split('/')[0],
      })
      let a = runtime(large.repository), b = runtime(small.repository)
      const addCall = (number: number, chain: BehaviorChain, invocation: ChainInvocation): LogEntry => {
        const call: LogEntry = { id: chainBasis(invocation.id).slice(0, 32), status: 'failed', model: REVIEWER.model, session_id: null, prompt: '',
          started_at: new Date(NOW).toISOString(), completed_at: new Date(NOW).toISOString(), time_elapsed: '408s',
          repo: chain.repository, pr_id: '21', behavior: 'pr_review', actor: chain.reviewer, source: 'poise:behavior-chain', correlation_id: invocation.id,
          expected_head: HEAD, head_sha: null, action: 'not_started', outcome: 'incomplete', response: null,
          error: 'completed the scheduled review units', error_code: 'review_continuation_required', resources_settled_at: null,
          resource_ownership: { version: 1, roots: [], errors: [] } }
        const root = number === 1 ? call.id : calls[0].id
        const link = { root_call: root, generation: number * 12, basis: HEAD.padEnd(64, '0') }
        call.artifact = { phase: 'reviewing', review_resume: { ...link, slot: 'primary' }, review_checkpoint: { ...link, unit: number * 6,
          required_units: 23, attempts: number * 6 + 1, spent_ms: number * 408_000, allowance_ms: 2_826_000,
          last_progress_at: NOW, progress_call: call.id } }
        if (invocation.request.resourceLimits) call.resource_guard = { version: 1, limits: invocation.request.resourceLimits, state: 'measured',
          memoryModel: 'rss', peakMemoryBytes: 30, peakDiskBytes: 0, samples: 1, partialSamples: 0, lastCompleteAt: NOW,
          longestUnavailableSeconds: 0, failure: null }
        calls.push(call)
        return call
      }
      await Promise.all([a.run(), a.run()])
      expect(launches).toHaveLength(1)
      const first = addCall(1, large, launches[0])
      await b.run()
      expect(journal.read(small.id)!.waiting).toContain(limit === 'bounded memory' ? 'resource budget is exhausted' : 'capacity is occupied')
      await a.run()
      expect(journal.read(large.id)!.invocations[0].state).toBe('uncertain')
      journal.rebuild()
      a = runtime(large.repository); b = runtime(small.repository)
      await Promise.all([a.run(), b.run()])
      expect(launches).toHaveLength(1)

      // Caller died after the checkpoint was committed, before it acknowledged it.
      Object.assign(first, { error_code: 'interrupted', outcome: 'preflight_failed', resources_settled_at: first.completed_at })
      await a.run()
      expect(journal.read(large.id)!.invocations.at(-1)!.outcome).toBe('review_continuation_required')
      expect(launches).toHaveLength(1)
      await b.run()
      expect(launches[1].request.argv[1]).toContain(small.repository)
      const ordinary = addCall(1, small, launches[1])
      Object.assign(ordinary, { error: '', error_code: null, status: 'completed', action: 'reviewed_clean', outcome: 'clean', head_sha: HEAD,
        resources_settled_at: ordinary.completed_at, review_id: 29, artifact: { phase: 'review_submitted', review_response: {
          ...reviewResponse(ordinary.id), repository: small.repository,
        } } })
      const smallPull = observations.get(small.repository)!.pull!
      smallPull.reviewIds = [29]
      smallPull.reviewReceipts = [{ id: 29, head: HEAD, invocation: ordinary.id, state: 'COMMENTED', response: ordinary.artifact?.review_response, submittedAt: NOW }]
      const arrivals = [9, 10, 11].map(number => {
        const repository = `Other/Later-${number}`
        const obs = observation(); pull(obs); obs.issueReviewers = []; obs.pull!.pending = true
        observations.set(repository, obs)
        journal.append(chainIdentity(repository, number), `seed:${number}`, 0, { type: 'chain.admitted', repository, issue: number,
          branch: `poise/issue-${number}`, author: large.author, reviewer: large.reviewer }, NOW)
        return obs.pull!
      })
      if (limit === 'spare slot') capacity = 2
      await b.run()
      if (limit === 'spare slot') {
        await b.run()
        expect(launches).toHaveLength(3)
        expect(launches[2].request.argv[1]).toContain('Other/Later-')
        await a.run()
        expect(launches).toHaveLength(4)
        expect(launches[3].request.argv).toContain(`${first.id}:12`)
        return
      }
      expect(launches).toHaveLength(2)

      for (const number of [2, 3, 4]) {
        await Promise.all([a.run(), a.run()])
        const invocation = launches.at(-1)!
        expect(invocation.request.argv[invocation.request.argv.indexOf('--resume-review') + 1]).toBe(`${first.id}:${(number - 1) * 12}`)
        expect(journal.read(large.id)!.held).toBeNull()
        if (number === 2) {
          for (const pull of arrivals) pull.draft = true
          await b.run()
        }
        if (number < 4) {
          const call = addCall(number, large, invocation)
          call.resources_settled_at = call.completed_at
          await a.run()
        }
      }
      expect(launches).toHaveLength(5)
      const largeReview = journal.read(large.id)!.invocations
      expect(largeReview.filter(item => item.evidence?.status === 'deferred')).toHaveLength(3)
      expect(largeReview.some(item => item.evidence?.review_id)).toBe(false)
      const final = addCall(4, large, launches[4])
      Object.assign(final, { error: 'submission acknowledgement lost', error_code: 'review_submission_failed', action: null, outcome: null,
        resources_settled_at: final.completed_at, artifact: { phase: 'submitting_review', review_response: reviewResponse(final.id) } })
      await a.run()
      expect(journal.read(large.id)!.invocations.at(-1)!.state).toBe('uncertain')
      expect(launches).toHaveLength(5)
      const largePull = observations.get(large.repository)!.pull!
      largePull.reviewIds = [31]
      largePull.reviewReceipts = [{ id: 31, head: HEAD, invocation: final.id, state: 'COMMENTED', response: final.artifact?.review_response, submittedAt: NOW }]
      await a.run()
      expect(journal.read(large.id)!.invocations.filter(item => item.evidence?.review_id === 31)).toHaveLength(1)
      await a.run()
      expect(journal.read(large.id)!.waiting).toBe('exact-head CI is still running')
      expect(launches).toHaveLength(5)
    } finally { vi.unstubAllEnvs() }
  })

  function admissionQueue() {
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
    const { db, journal, chain } = setup()
    const observations = new Map<string, ChainObservation>()
    const obs = observation(); obs.issueReviewers = []
    observations.set(chain.id, obs)
    const slots = new CheckSemaphore(() => 1)
    const calls: LogEntry[] = [], launches: string[] = []
    let release: (() => void) | null = null
    const seed = (number: number) => {
      const id = chainIdentity(chain.repository, number)
      const next = journal.append(id, `seed:${number}`, 0, { type: 'chain.admitted', repository: chain.repository,
        issue: number, branch: `poise/issue-${number}`, author: chain.author, reviewer: chain.reviewer }, NOW)
      observations.set(id, structuredClone(obs))
      return next
    }
    const call = (current: BehaviorChain, pending: ChainInvocation): LogEntry => ({ id: chainBasis(pending.id).slice(0, 32),
      correlation_id: pending.id, source: 'poise:behavior-chain', actor: pending.actor, repo: current.repository,
      pr_id: String(current.issue), behavior: 'implement_issue', model: pending.model!, session_id: null, prompt: '',
      started_at: new Date(NOW).toISOString(), time_elapsed: '1s', completed_at: null, status: 'running',
      head_sha: null, expected_head: null, response: null, error: '', action: null, outcome: null,
      resource_ownership: { version: 1, roots: [], errors: [] }, resources_settled_at: null })
    const native = operations({ available: () => slots.available('behavior'), capacity: () => slots.laneCapacity('behavior'),
      observe: async current => ({ ...structuredClone(observations.get(current.id)!), checkedAt: Date.now() }),
      readInvocations: async () => ({ entries: calls, quarantined: [] }),
      request: async current => ({ command: 'agent-interface', argv: ['--model', REVIEWER.model, current.id], cwd: '/fixture' }),
      launch: async pending => {
        const current = journal.read(pending.request.argv.at(-1)!)!
        expect(release).toBeNull()
        release = slots.tryAcquire('behavior')
        expect(release).not.toBeNull()
        launches.push(current.id); calls.push(call(current, pending))
        return true
      } })
    const complete = (entry: LogEntry) => Object.assign(entry, { status: 'completed', action: 'no_changes', outcome: 'no_changes',
      completed_at: new Date(NOW).toISOString(), resources_settled_at: new Date(NOW).toISOString() })
    const finishLaunch = () => {
      const entry = calls.at(-1)!
      complete(entry)
      const current = journal.read(launches.at(-1)!)!
      record(journal, current, { type: 'invocation.settled', invocationId: entry.correlation_id!, callId: entry.id,
        outcome: 'no_changes', evidence: { status: 'completed', outcome: 'no_changes',
          resource_ownership: entry.resource_ownership, resources_settled_at: entry.resources_settled_at } })
      release!(); release = null
    }
    return { db, journal, chain, observations, slots, calls, launches, seed, call, native, complete, finishLaunch }
  }

  it.each(['semaphore', 'journal'] as const)('gives an older implementation the freed %s slot across cursor pages and restart', async gate => {
    const queue = admissionQueue()
    const { db, journal, chain, native, launches } = queue
    let release: (() => void) | null = null, busyCall: LogEntry | null = null
    if (gate === 'semaphore') release = queue.slots.tryAcquire('behavior')!
    else {
      let busy = queue.seed(1)
      busy = record(journal, busy, { type: 'invocation.admitted', invocation: invocation('busy', 'implement-issue', chainBasis(['issue', observation().issue.revision])) })
      busy = record(journal, busy, { type: 'invocation.started', invocationId: 'busy' })
      busyCall = queue.call(busy, busy.invocations[0]); queue.calls.push(busyCall)
    }
    let runtime = new BehaviorChainRuntime(journal, native)
    await runtime.run()
    expect(journal.read(chain.id)!.waiting).toBe(gate === 'semaphore'
      ? 'waiting for the shared native behavior capacity' : 'shared native invocation capacity is occupied')
    for (let turn = 0; turn < 3; turn++) {
      // Each release has another full page of later issues before #7. Without
      // global ordering they consume every release and the cursor never gets #7.
      for (let index = 0; index < 100; index++) queue.seed(1000 + turn * 100 + index)
      expect(journal.reconcilableIds(turn ? `example/repo#${999 + turn * 100}` : '', NOW, false)).not.toContain(chain.id)
      if (turn === 0) {
        release?.(); release = null
        if (busyCall) queue.complete(busyCall) // Reconciliation frees this slot inside the next page.
      } else queue.finishLaunch()
      await Promise.all([runtime.run(), runtime.run()])
      expect(launches).toHaveLength(turn + 1)
      if (turn === 0) {
        expect(launches).toEqual([chain.id])
        journal.rebuild()
        runtime = new BehaviorChainRuntime(new BehaviorChainJournal(db), native)
        await runtime.run()
        expect(launches).toEqual([chain.id])
      }
    }
    expect(launches.filter(id => id === chain.id)).toHaveLength(1)
    expect(launches.slice(1).every(id => id !== chain.id)).toBe(true)
  })

  it.each(['unchanged', 'hold-resume', 'basis', 'behavior', 'slot', 'eligibility', 'permission'] as const)(
    'ages only the current eligible capacity-wait episode: %s', async change => {
      const queue = admissionQueue()
      const { journal, chain, native, observations, launches } = queue
      const release = queue.slots.tryAcquire('behavior')!
      let runtime = new BehaviorChainRuntime(journal, native)
      await runtime.run()
      const later = queue.seed(change === 'unchanged' ? 6 : 8)
      await runtime.run()
      const obs = observations.get(chain.id)!
      let permitted = true
      native.permitted = current => current.id !== chain.id || permitted
      if (change === 'hold-resume') {
        const held = record(journal, journal.read(chain.id)!, { type: 'chain.held', reason: 'operator hold' })
        record(journal, held, { type: 'chain.resumed' })
      } else {
        if (change === 'basis') obs.issue.revision = 'changed seed'
        if (change === 'behavior') obs.issueReviewers = [REVIEWER]
        if (change === 'slot') obs.implementer = { ...REVIEWER, slot: 'secondary' }
        if (change === 'eligibility') obs.issue.eligible = false
        if (change === 'permission') permitted = false
        // More than one journal history page of unchanged checks cannot renew age.
        for (let check = 0; check < (change === 'unchanged' ? 101 : 1); check++) await runtime.run()
        if (change === 'permission') expect(journal.read(chain.id)!.waiting).toContain('disabled or held')
        obs.issue.eligible = true; permitted = true
      }
      journal.rebuild()
      runtime = new BehaviorChainRuntime(journal, native)
      release()
      await runtime.run()
      expect(launches).toEqual([change === 'unchanged' ? chain.id : later.id])
    })

  it.each(['ineligible', 'held', 'backoff', 'changed basis'] as const)(
    'leaves the slot usable when a fresh check of the oldest waiter is %s', async cause => {
      const queue = admissionQueue()
      const { journal, chain, native, observations, launches } = queue
      const release = queue.slots.tryAcquire('behavior')!
      const runtime = new BehaviorChainRuntime(journal, native)
      await runtime.run()
      const later = queue.seed(6)
      await runtime.run()
      if (cause === 'ineligible') observations.get(chain.id)!.issue.eligible = false
      if (cause === 'changed basis') observations.get(chain.id)!.issue.revision = 'fresh changed seed'
      if (cause === 'held') record(journal, journal.read(chain.id)!, { type: 'chain.held', reason: 'person hold' })
      const request = native.request
      const prepared: string[] = []
      native.request = async (current, ...args) => {
        prepared.push(current.id)
        return current.id === chain.id && cause === 'backoff' ? null : request(current, ...args)
      }
      release()
      await runtime.run()
      expect(launches).toEqual([later.id])
      expect(prepared).toEqual(cause === 'backoff' ? [chain.id, later.id] : [later.id])
    })

  it('rechecks a settled shared failure on the existing tick across restart and honors operator holds', async () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    obs.prReviewers = []
    let current = reviewed(journal, chain, obs)
    current = finish(journal, current, 'queue', 'merge-pr', 'queue', { status: 'completed', outcome: 'enqueued', head_sha: HEAD }, null)
    obs.pull!.queueRemoval = { id: 'failed-integration', reason: 'failed_checks', at: NOW, actor: null }
    const repair = invocation('diagnosis', 'repair-pr', 'queue-repair')
    repair.request.context = { head: HEAD, reviewRevision: obs.pull!.reviewRevision, queueRemoval: 'failed-integration' }
    current = record(journal, current, { type: 'invocation.admitted', invocation: repair })
    const call: LogEntry = { id: 'a'.repeat(32), correlation_id: repair.id, source: 'poise:behavior-chain', actor: 'author',
      pr_id: '21', repo: chain.repository, behavior: 'repair_pr', model: 'fixture-model', session_id: null, prompt: '',
      started_at: new Date(NOW).toISOString(), completed_at: new Date(NOW).toISOString(), time_elapsed: '1s',
      expected_head: HEAD, head_sha: HEAD, response: null, error: '', status: 'completed', action: 'no_changes', outcome: 'no_changes',
      resources_settled_at: new Date(NOW).toISOString(), resource_ownership: { version: 1, roots: [], errors: [] },
      artifact: { phase: 'waiting_baseline', ci_dependency: { head: HEAD, integration: MERGE, base: NEXT, removal: 'failed-integration',
        remediation: 'https://github.com/Example/Repo/pull/99', allShared: true,
        failures: [{ name: 'unit', check: 11, run: 10, workflow: 1 }] } } }
    let recovered = false
    let observations = 0
    const launched: string[] = []
    const native = operations({ capacity: () => 10,
      readInvocations: async () => ({ entries: [call], quarantined: [] }),
      observe: async () => { observations++; return { ...structuredClone(obs), checkedAt: Date.now(),
        ciDependency: { invocationId: repair.id, base: NEXT, recovered } } },
      launch: async invocation => { launched.push(invocation.behavior); return true },
    })
    await new BehaviorChainRuntime(journal, native).run()
    current = journal.read(chain.id)!
    expect(current.invocations.at(-1)).toMatchObject({ state: 'settled', outcome: 'no_changes' })
    expect(current.held).toBeNull()
    expect(current.waiting).toContain('shared baseline CI dependency')
    journal.rebuild()
    const runtime = new BehaviorChainRuntime(journal, native)
    await runtime.run()
    expect(observations).toBe(2)
    expect(launched).toEqual([])
    current = record(journal, journal.read(chain.id)!, { type: 'chain.held', reason: 'operator hold' })
    recovered = true
    await runtime.run()
    expect(journal.read(chain.id)!.held).toBe('operator hold')
    expect(launched).toEqual([])
    record(journal, journal.read(chain.id)!, { type: 'chain.resumed' })
    obs.pull!.pending = true
    await runtime.run()
    expect(launched).toEqual([])
    obs.pull!.pending = false
    await runtime.run()
    expect(launched).toEqual(['approve-pr'])
  })

  it.each(['recovered', 'operator recovery', 'operator hold', 'posting began', 'resources unknown', 'unrelated failure'])('reconciles only a proved auth hold: %s', async mode => {
    const { journal, chain } = setup()
    const obs = { ...observation(), checkedAt: Date.now() }
    const basis = chainBasis(['issue', obs.issue.revision])
    let current = chain
    for (let index = 0; index < 3; index++) current = finish(journal, current, `rejected-${index}`, 'review-issue', basis,
      { status: 'failed', action: 'not_started', outcome: 'preflight_failed', error_code: 'authentication_failed',
        error: 'Refresh credential was rejected', completedAt: Date.now(), receipts: mode === 'posting began' && index === 2 ? [] : null,
        review_id: null, head_sha: null, resources_settled_at: mode === 'resources unknown' && index === 2 ? null : new Date().toISOString(),
        resource_ownership: { version: 1, roots: [], errors: [] } })
    const reason = 'review-issue failed before publication three times: Refresh credential was rejected'
    current = record(journal, current, { type: 'chain.held', reason: mode === 'operator hold' ? 'New invocations held by the person' : reason })
    // Held observations would ordinarily be deferred, even after sign-in.
    current = record(journal, current, { type: 'chain.observed', observation: obs })
    let recovered = false
    const launched: ChainInvocation[] = []
    const calls: LogEntry[] = []
    const runtime = new BehaviorChainRuntime(journal, operations({ observe: async () => ({ ...obs, checkedAt: Date.now() }),
      readInvocations: async () => ({ entries: calls, quarantined: [] }),
      authRecovered: () => recovered && mode !== 'unrelated failure' && (mode === 'operator recovery'
        ? { origin: 'operator', intervention: { callId: 'rejected-2', at: Date.now(), verifiedAt: Date.now() } } : true),
      launch: async invocation => { launched.push(invocation); return true } }))
    await runtime.run()
    expect(launched).toHaveLength(0)
    recovered = true
    await runtime.run()
    await runtime.run()
    const after = journal.read(chain.id)!
    if (mode === 'recovered' || mode === 'operator recovery') {
      expect(after.held).toBeNull()
      expect(after.resumedAfterSequence).toBeGreaterThan(current.sequence)
      expect(launched).toHaveLength(1)
      expect(launched[0].behavior).toBe('review-issue')
      expect(after.invocations).toHaveLength(4)
      const resumes = journal.history(chain.id).filter(row => JSON.parse(row.payload).type === 'chain.resumed')
      expect(resumes).toHaveLength(1)
      expect(JSON.parse(resumes[0].payload).recovery).toMatchObject({ origin: mode === 'operator recovery' ? 'operator' : 'unknown' })
      const review = launched[0]
      calls.push({ id: 'a'.repeat(32), correlation_id: review.id, source: 'poise:behavior-chain', actor: 'reviewer',
        pr_id: '7', model: 'fixture-model', session_id: null, prompt: '', started_at: new Date(review.admittedAt).toISOString(),
        completed_at: new Date().toISOString(), time_elapsed: '1s', head_sha: null, expected_head: null, response: null,
        error: '', repo: 'Example/Repo', behavior: 'issue_review', status: 'completed', action: 'commented', outcome: 'commented',
        issue_revision: obs.issue.revision, resources_settled_at: new Date().toISOString(),
        resource_ownership: { version: 1, roots: [], errors: [] },
        receipts: [{ issue: 'Example/Repo#7', comment_id: 17, author: 'reviewer', url: null }] })
      await runtime.run()
      await runtime.run()
      expect(launched.map(invocation => invocation.behavior)).toEqual(['review-issue', 'implement-issue'])
      const advanced = journal.read(chain.id)!
      expect(advanced.invocations.filter(invocation => invocation.evidence?.action === 'commented')).toHaveLength(1)
      expect(journal.history(chain.id).filter(row => JSON.parse(row.payload).type === 'chain.resumed')).toHaveLength(1)
      journal.rebuild()
      expect(journal.read(chain.id)).toEqual(advanced)
    } else {
      expect(after.held).toBe(current.held)
      expect(after.resumedAfterSequence).toBe(0)
      expect(launched).toHaveLength(0)
    }
  })

  it('pages authentication holds from their own partial index, never reading other chains', () => {
    const { db, journal, chain } = setup()
    const seed = (issue: number) => journal.append(chainIdentity('Example/Repo', issue), `seed-${issue}`, 0, { type: 'chain.admitted',
      repository: 'Example/Repo', issue, branch: `poise/issue-${issue}`, author: 'author', reviewer: 'reviewer' }, NOW)
    record(journal, chain, { type: 'chain.held', reason: 'review-issue failed before publication three times: Refresh credential was rejected' })
    record(journal, seed(8), { type: 'chain.held', reason: 'repair-pr failed before publication three times: required CI shard failed' })
    seed(9)
    expect(journal.authenticationHoldIds('')).toEqual([chain.id])
    expect(journal.authenticationHoldIds(chain.id)).toEqual([])
    const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT chain_id FROM behavior_chain_current INDEXED BY behavior_chain_authentication_holds
      WHERE merged = 0 AND json_extract(state, '$.held') LIKE 'review-issue failed before publication three times:%' AND chain_id > ?`)
      .all('') as Array<{ detail: string }>).map(row => row.detail).join('\n')
    expect(plan).toMatch(/USING (COVERING )?INDEX behavior_chain_authentication_holds/)
    expect(db.prepare('SELECT count(*) FROM behavior_chain_current INDEXED BY behavior_chain_authentication_holds WHERE merged = 0 AND json_extract(state, \'$.held\') LIKE \'review-issue failed before publication three times:%\'').pluck().get()).toBe(1)
  })

  it('recovers a later slot despite an earlier slot failure and success', async () => {
    const { journal, chain } = setup()
    const obs = { ...observation(), checkedAt: Date.now() }
    const basis = chainBasis(['issue', obs.issue.revision])
    let current = chain
    current = finish(journal, current, 'earlier-failed', 'review-issue', basis,
      { status: 'failed', action: 'not_started', outcome: 'preflight_failed', error_code: 'review_provider_exit',
        error: 'provider died', completedAt: Date.now(), receipts: null, review_id: null, head_sha: null,
        resources_settled_at: new Date().toISOString(), resource_ownership: { version: 1, roots: [], errors: [] } }, 'secondary')
    current = finish(journal, current, 'earlier-ok', 'review-issue', basis,
      { status: 'completed', action: 'commented', outcome: 'commented', completedAt: Date.now(),
        receipts: [{ issue: 'Example/Repo#7', comment_id: 17, author: 'reviewer' }] }, 'secondary')
    for (let index = 0; index < 3; index++) current = finish(journal, current, `rejected-${index}`, 'review-issue', basis,
      { status: 'failed', action: 'not_started', outcome: 'preflight_failed', error_code: 'authentication_failed',
        error: 'Refresh credential was rejected', completedAt: Date.now(), receipts: null,
        review_id: null, head_sha: null, resources_settled_at: new Date().toISOString(),
        resource_ownership: { version: 1, roots: [], errors: [] } })
    const reason = 'review-issue failed before publication three times: Refresh credential was rejected'
    current = record(journal, current, { type: 'chain.held', reason })
    current = record(journal, current, { type: 'chain.observed', observation: obs })
    const launched: ChainInvocation[] = []
    const calls: LogEntry[] = []
    const runtime = new BehaviorChainRuntime(journal, operations({ observe: async () => ({ ...obs, checkedAt: Date.now() }),
      readInvocations: async () => ({ entries: calls, quarantined: [] }),
      authRecovered: () => true,
      launch: async invocation => { launched.push(invocation); return true } }))
    await runtime.run()
    await runtime.run()
    const after = journal.read(chain.id)!
    expect(after.held).toBeNull()
    expect(after.resumedAfterSequence).toBeGreaterThan(current.sequence)
    expect(launched).toHaveLength(1)
  })

  it.each([{ receipts: null }, { receipts: [] }])('requires original resource settlement and preserves posting receipts $receipts', async ({ receipts }) => {
    const { journal, chain } = setup(); const obs = observation()
    const pending = invocation('rejected-review', 'review-issue', chainBasis(['issue', obs.issue.revision]))
    record(journal, chain, { type: 'invocation.admitted', invocation: pending })
    const call: LogEntry = { id: 'a'.repeat(32), correlation_id: pending.id, source: 'poise:behavior-chain', actor: 'reviewer',
      pr_id: '7', model: 'fixture-model', session_id: null, prompt: '', started_at: new Date(NOW).toISOString(),
      completed_at: new Date().toISOString(), time_elapsed: '1s', head_sha: null, expected_head: null, response: null,
      repo: 'Example/Repo', behavior: 'issue_review', status: 'failed', action: 'not_started', outcome: 'preflight_failed',
      error: 'refresh rejected', error_code: 'authentication_failed', receipts,
      resources_settled_at: null, resource_ownership: { version: 1, roots: [], errors: [] } }
    let notified = 0
    const launched: ChainInvocation[] = []
    const runtime = new BehaviorChainRuntime(journal, operations({ readInvocations: async () => ({ entries: [call], quarantined: [] }),
      authenticationRejected: () => { notified++ }, authRecovered: () => true,
      launch: async invocation => { launched.push(invocation); return true } }))
    await runtime.run()
    expect(notified).toBe(1)
    expect(journal.read(chain.id)!.invocations[0].state).toBe('uncertain')
    expect(launched).toHaveLength(0)
    call.resources_settled_at = new Date().toISOString()
    await runtime.run()
    await runtime.run()
    expect(journal.read(chain.id)!.invocations[0].state).toBe(receipts === null ? 'settled' : 'uncertain')
    expect(launched).toHaveLength(receipts === null ? 1 : 0)
  })

  it('deduplicates provider waits across runtime replacement without skipping changed blockers, recovery or retries', async () => {
    const { db, journal, chain } = setup(); const obs = observation()
    let blocked = true
    const request = vi.fn<ChainRuntimeOperations['request']>(async () => blocked ? null
      : { command: 'agent-interface', argv: ['--model', 'fixture-model'], cwd: '/fixture' })
    const launch = vi.fn<ChainRuntimeOperations['launch']>(async () => true)
    const ops = operations({ observe: async () => ({ ...obs, checkedAt: Date.now() }), request, launch })
    let runtime = new BehaviorChainRuntime(journal, ops)
    const waits = () => journal.history(chain.id).filter(row => JSON.parse(row.payload).type === 'chain.waiting')
    const reason = 'review-issue is waiting for native provider backoff'

    await runtime.run()
    const firstWait = waits()
    expect(firstWait).toHaveLength(1)
    expect(JSON.parse(firstWait[0].payload)).toEqual({ type: 'chain.waiting', reason })
    await runtime.run()
    const restarted = new BehaviorChainJournal(db); restarted.rebuild()
    runtime = new BehaviorChainRuntime(restarted, ops)
    await runtime.run()
    expect(waits()).toEqual(firstWait)
    expect(request).toHaveBeenCalledTimes(3)
    expect(journal.read(chain.id)!.invocations).toHaveLength(0)
    expect(launch).not.toHaveBeenCalled()

    obs.issue.eligible = false
    await runtime.run()
    obs.issue.eligible = true
    await runtime.run()
    await runtime.run()
    expect(waits().map(row => JSON.parse(row.payload).reason)).toEqual([
      reason, 'seed issue no longer matches intake settings', reason,
    ])
    expect(request).toHaveBeenCalledTimes(5)
    expect(journal.read(chain.id)!.invocations).toHaveLength(0)
    expect(launch).not.toHaveBeenCalled()

    blocked = false
    await runtime.run()
    const admitted = journal.read(chain.id)!
    expect(request).toHaveBeenCalledTimes(6)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(admitted.waiting).toBeNull()
    expect(admitted.invocations).toHaveLength(1)
    expect(admitted.invocations[0]).toMatchObject({ behavior: 'review-issue', state: 'started' })

    record(journal, admitted, { type: 'invocation.settled', invocationId: admitted.invocations[0].id,
      callId: 'failed-attempt', outcome: 'preflight_failed', evidence: { status: 'failed', action: 'not_started',
        completedAt: Date.now() - 61_000, resources_settled_at: new Date().toISOString() } })
    blocked = true
    await runtime.run()
    await runtime.run()
    expect(waits()).toHaveLength(4)
    expect(JSON.parse(waits().at(-1)!.payload)).toEqual({ type: 'chain.waiting', reason })
    expect(journal.read(chain.id)!.invocations).toHaveLength(1)
    expect(launch).toHaveBeenCalledTimes(1)
    blocked = false
    await runtime.run()
    expect(journal.read(chain.id)!.invocations).toHaveLength(2)
    expect(launch).toHaveBeenCalledTimes(2)
  })

  it('records one fresh provider wait after Hold and Resume without a sweep while held', async () => {
    const { db, journal, chain } = setup()
    const request = vi.fn<ChainRuntimeOperations['request']>(async () => null)
    const launch = vi.fn<ChainRuntimeOperations['launch']>(async () => true)
    const ops = operations({ request, launch })
    const waits = () => journal.history(chain.id).filter(row => JSON.parse(row.payload).type === 'chain.waiting')
    await new BehaviorChainRuntime(journal, ops).run()
    const firstWait = waits()[0]
    let current = record(journal, journal.read(chain.id)!, { type: 'chain.held', reason: 'person paused it' })
    current = record(journal, current, { type: 'chain.resumed' })
    expect(current.waiting).toBe(JSON.parse(firstWait.payload).reason)
    expect(behaviorChainSummary(current, journal).waiting).toBeNull()
    const restarted = new BehaviorChainJournal(db); restarted.rebuild()
    expect(restarted.read(chain.id)).toEqual(current)

    const runtime = new BehaviorChainRuntime(restarted, ops)
    await runtime.run()
    expect(waits()).toHaveLength(2)
    expect(waits()[0]).toEqual(firstWait)
    expect(waits()[1].payload).toBe(firstWait.payload)
    expect(waits()[1].sequence).toBeGreaterThan(current.resumedAfterSequence)
    expect(behaviorChainSummary(journal.read(chain.id)!, journal).waiting).toBe(JSON.parse(firstWait.payload).reason)
    await runtime.run()
    await new BehaviorChainRuntime(restarted, ops).run()
    expect(waits()).toHaveLength(2)
    expect(request).toHaveBeenCalledTimes(4)
    expect(journal.read(chain.id)!.invocations).toHaveLength(0)
    expect(launch).not.toHaveBeenCalled()
  })

  it('keeps journal-less summary callers on the pre-boundary projection', () => {
    const { journal, chain } = setup()
    const reason = 'older caller cannot date its wait'
    let current = record(journal, chain, { type: 'chain.waiting', reason })
    current = record(journal, current, { type: 'chain.held', reason: 'person paused it' })
    current = record(journal, current, { type: 'chain.resumed' })
    expect(behaviorChainSummary(current).waiting).toBe(reason)
    expect(behaviorChainSummary(current, journal).waiting).toBeNull()
  })

  it('records one fresh draft wait after Hold and Resume while the PR remains a draft', async () => {
    const { db, journal, chain } = setup()
    const obs = observation(); pull(obs)
    obs.pull!.draft = true
    const request = vi.fn<ChainRuntimeOperations['request']>(async () => { throw new Error('must not prepare a provider while the PR is a draft') })
    const launch = vi.fn<ChainRuntimeOperations['launch']>(async () => true)
    const ops = operations({ observe: async () => ({ ...obs, checkedAt: Date.now() }), request, launch })
    const waits = () => journal.history(chain.id).filter(row => JSON.parse(row.payload).type === 'chain.waiting')
    await new BehaviorChainRuntime(journal, ops).run()
    const firstWait = waits()[0]
    expect(JSON.parse(firstWait.payload)).toEqual({ type: 'chain.waiting', reason: 'pull request is a draft' })
    let current = record(journal, journal.read(chain.id)!, { type: 'chain.held', reason: 'person paused it' })
    current = record(journal, current, { type: 'chain.resumed' })
    expect(current.waiting).toBe('pull request is a draft')
    expect(behaviorChainSummary(current, journal).waiting).toBeNull()
    const restarted = new BehaviorChainJournal(db); restarted.rebuild()
    expect(restarted.read(chain.id)).toEqual(current)

    const runtime = new BehaviorChainRuntime(restarted, ops)
    await runtime.run()
    expect(waits()).toHaveLength(2)
    expect(waits()[0]).toEqual(firstWait)
    expect(waits()[1].payload).toBe(firstWait.payload)
    expect(waits()[1].sequence).toBeGreaterThan(current.resumedAfterSequence)
    expect(behaviorChainSummary(journal.read(chain.id)!, journal).waiting).toBe('pull request is a draft')
    await runtime.run()
    await new BehaviorChainRuntime(restarted, ops).run()
    expect(waits()).toHaveLength(2)
    expect(request).not.toHaveBeenCalled()
    expect(journal.read(chain.id)!.invocations).toHaveLength(0)
    expect(launch).not.toHaveBeenCalled()
    const history = journal.history(chain.id)
    journal.rebuild()
    expect(journal.read(chain.id)).toEqual(restarted.read(chain.id))
    expect(journal.history(chain.id)).toEqual(history)
    expect(behaviorChainSummary(journal.read(chain.id)!, journal).waiting).toBe('pull request is a draft')
  })

  it('records one fresh indexing wait after Hold and Resume while PR scope stays unindexed', async () => {
    const { db, journal, chain } = setup()
    const reason = `Repair report review awaits indexed PR closing references for ${chain.repository}#21`
    const request = vi.fn<ChainRuntimeOperations['request']>(async () => { throw new ReviewScopeIndexingError(chain.repository, 21) })
    const launch = vi.fn<ChainRuntimeOperations['launch']>(async () => true)
    const ops = operations({ request, launch })
    const waits = () => journal.history(chain.id).filter(row => JSON.parse(row.payload).type === 'chain.waiting')
    await new BehaviorChainRuntime(journal, ops).run()
    const firstWait = waits()[0]
    expect(JSON.parse(firstWait.payload)).toEqual({ type: 'chain.waiting', reason })
    let current = record(journal, journal.read(chain.id)!, { type: 'chain.held', reason: 'person paused it' })
    current = record(journal, current, { type: 'chain.resumed' })
    expect(current.waiting).toBe(reason)
    expect(behaviorChainSummary(current, journal).waiting).toBeNull()
    // A deferred sweep observes without reaching the wait site; renewal must survive it.
    current = record(journal, current, { type: 'chain.observed', observation: { checkedAt: Date.now() } })
    expect(behaviorChainSummary(current, journal).waiting).toBeNull()
    const restarted = new BehaviorChainJournal(db); restarted.rebuild()
    expect(restarted.read(chain.id)).toEqual(current)

    const runtime = new BehaviorChainRuntime(restarted, ops)
    await runtime.run()
    expect(waits()).toHaveLength(2)
    expect(waits()[0]).toEqual(firstWait)
    expect(waits()[1].payload).toBe(firstWait.payload)
    expect(waits()[1].sequence).toBeGreaterThan(current.resumedAfterSequence)
    expect(behaviorChainSummary(journal.read(chain.id)!, journal).waiting).toBe(reason)
    await runtime.run()
    await new BehaviorChainRuntime(restarted, ops).run()
    expect(waits()).toHaveLength(2)
    expect(request).toHaveBeenCalled()
    expect(journal.read(chain.id)!.invocations).toHaveLength(0)
    expect(launch).not.toHaveBeenCalled()
    const history = journal.history(chain.id)
    journal.rebuild()
    expect(journal.read(chain.id)).toEqual(restarted.read(chain.id))
    expect(journal.history(chain.id)).toEqual(history)
    expect(behaviorChainSummary(journal.read(chain.id)!, journal).waiting).toBe(reason)
  })

  it.each(['review-pr', 'approve-pr'] as const)('settles %s during replacement only with its original substantive response and completion time', async behavior => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    const now = Date.now(); const nativeId = 'c'.repeat(32)
    obs.checkedAt = now
    const pending = invocation('original-review', behavior, chainBasis(['pr', HEAD, CONTEXT]))
    pending.admittedAt = now - 3000
    pending.request.argv = [behavior === 'review-pr' ? '--pr-review' : '--pr-approve', '#21', '--expected-head', HEAD]
    let current = record(journal, chain, { type: 'invocation.admitted', invocation: pending })
    current = record(journal, current, { type: 'invocation.uncertain', invocationId: pending.id, reason: 'submission response lost' })
    current = record(journal, current, { type: 'invocation.reconciled', invocationId: pending.id,
      evidence: { callId: nativeId, resources_settled_at: new Date(now).toISOString(), completedAt: now,
        resource_ownership: { version: 1, roots: [], errors: [] } } })
    obs.pull!.reviewReceipts = [{ id: 91, head: HEAD, state: behavior === 'review-pr' ? 'COMMENTED' : 'APPROVED', invocation: nativeId, submittedAt: now - 1000 }]
    markReplacementPending(true)
    const launch = vi.fn(async () => true), perform = vi.fn(async () => ({}))
    const runtime = new BehaviorChainRuntime(journal, operations({ enabled: () => !releaseReplacementPending(),
      observe: async () => obs, launch, perform }))
    await runtime.run()
    current = journal.read(chain.id)!
    expect(current.invocations[0].state).toBe('uncertain')
    const response = { ...reviewResponse(nativeId), completed_at: now - 2000 }
    obs.pull!.reviewReceipts[0].response = response
    record(journal, current, { type: 'invocation.reconciled', invocationId: pending.id, evidence: { artifact: { review_response: response } } })
    await runtime.run()
    expect(journal.read(chain.id)!.invocations[0]).toMatchObject({ state: 'settled', callId: nativeId,
      evidence: { artifact: { review_response: { completed_at: now - 2000 } } } })
    await runtime.run()
    expect(launch).not.toHaveBeenCalled()
    expect(perform).not.toHaveBeenCalled()
  })

  it.each(['intake failure', 'replacement'])('reconciles original receipts during %s without duplicate publication', async mode => {
    const { journal, chain } = setup(); const obs = observation()
    const pending = invocation('existing-review', 'review-issue', chainBasis(['issue', obs.issue.revision]))
    record(journal, chain, { type: 'invocation.admitted', invocation: pending })
    const call: LogEntry = { id: 'a'.repeat(32), correlation_id: pending.id, source: 'poise:behavior-chain', actor: 'reviewer',
      pr_id: '7', model: 'fixture-model', session_id: null, prompt: '', started_at: new Date(NOW).toISOString(),
      time_elapsed: '1s', head_sha: null, expected_head: null, response: null, error: '',
      repo: 'Example/Repo', behavior: 'issue_review', status: 'completed', outcome: 'commented', action: 'commented',
      issue_revision: obs.issue.revision, resources_settled_at: new Date(NOW).toISOString(),
      resource_ownership: { version: 1, roots: [], errors: [] },
      receipts: [{ issue: 'Example/Repo#7', comment_id: 17, author: 'reviewer', url: null }] }
    markReplacementPending(mode === 'replacement')
    const launch = vi.fn(async () => true), perform = vi.fn(async () => ({}))
    const runtime = new BehaviorChainRuntime(journal, operations({ enabled: () => !releaseReplacementPending(), launch, perform,
      discover: async () => { throw new Error('intake is stale') },
      readInvocations: async () => ({ entries: [call], quarantined: [] }) }))
    if (mode === 'replacement') {
      await runtime.run()
      await runtime.run()
      expect(journal.read(chain.id)!.invocations).toHaveLength(1)
      expect(launch).not.toHaveBeenCalled()
      expect(perform).not.toHaveBeenCalled()
      markReplacementPending(false)
    }
    await expect(runtime.run()).rejects.toThrow('intake is stale')
    const current = journal.read(chain.id)!
    expect(current.invocations[0]).toMatchObject({ state: 'settled', callId: call.id, outcome: 'commented' })
    expect(current.invocations[1]).toMatchObject({ behavior: 'implement-issue', state: 'started' })
    expect(launch).toHaveBeenCalledTimes(1)
    expect(perform).not.toHaveBeenCalled()
  })

  it.each(['review-pr', 'approve-pr'] as const)('starts a never-started relative %s target against the original chain without a checkout or a new admission', async (behavior) => {
    const { journal, chain } = setup()
    const pending = invocation('original-correlation', behavior, 'head')
    pending.admittedAt = Date.now() - 60_000
    pending.request = { command: 'agent-interface', cwd: '/interface', argv: [behavior === 'review-pr' ? '--pr-review' : '--pr-approve', '#37', '--pwd', '/empty/interface/directory'] }
    record(journal, chain, { type: 'invocation.admitted', invocation: pending })
    const launched: ChainInvocation[] = []
    await new BehaviorChainRuntime(journal, operations({ launch: async (request) => { launched.push(request); return true } })).run()
    expect(launched).toHaveLength(1)
    expect(launched[0].id).toBe(pending.id)
    expect(launched[0].request.argv).toEqual([pending.request.argv[0], 'https://github.com/Example/Repo/pull/37', '--pwd', '/empty/interface/directory'])
    const recovered = journal.read(chain.id)!
    expect(recovered.invocations).toHaveLength(1)
    expect(recovered.invocations[0].request).toEqual(pending.request)
    expect(recovered.invocations[0].state).toBe('started')
  })

  it('retains native exit evidence and refuses to relaunch an exited process with no Call receipt', async () => {
    const { journal, chain } = setup()
    const pending = invocation('exited-before-track', 'review-issue', 'revision')
    pending.admittedAt = Date.now() - 60_000
    record(journal, chain, { type: 'invocation.admitted', invocation: pending })
    let launches = 0
    const runtime = new BehaviorChainRuntime(journal, operations({ launch: async (_request, onExit) => {
      launches++; onExit({ code: 1, signal: null }); return true
    } }))
    await runtime.run()
    await runtime.run()
    expect(launches).toBe(1)
    expect(journal.read(chain.id)!.invocations[0]).toMatchObject({ state: 'uncertain',
      outcome: expect.stringContaining('without a durable Call receipt'), evidence: { nativeExit: { code: 1, signal: null, error: null } } })
  })

  it('advances on the completion wake without an empty cursor pass or polling GitHub during a running invocation', async () => {
    const { journal } = setup()
    const obs = observation()
    let running: ChainInvocation | null = null
    let completed = false
    let observations = 0
    const launched: string[] = []
    const runtime = new BehaviorChainRuntime(journal, operations({
      observe: async () => { observations++; return { ...obs, checkedAt: Date.now() } },
      launch: async (invocation) => { launched.push(invocation.behavior); running = invocation; return true },
      readInvocations: async () => ({ quarantined: [], entries: running ? [{ id: 'a'.repeat(32), correlation_id: running.id,
        pr_id: '7', model: 'fixture-model', session_id: null, prompt: '', started_at: new Date(NOW).toISOString(),
        time_elapsed: '1s', head_sha: null, expected_head: null, response: null, error: '',
        source: 'poise:behavior-chain', repo: 'Example/Repo', actor: 'reviewer', behavior: 'issue_review',
        status: completed ? 'completed' : 'running', action: completed ? 'commented' : null, outcome: completed ? 'commented' : null,
        issue_revision: obs.issue.revision, receipts: [{ issue: 'Example/Repo#7', comment_id: 17, author: 'reviewer', url: null }],
        resources_settled_at: completed ? new Date().toISOString() : null,
        resource_ownership: { version: 1, roots: [], errors: [] },
      } as LogEntry] : [] }),
    }))
    await runtime.run()
    expect(launched).toEqual(['review-issue'])
    await runtime.run()
    expect(observations).toBe(1)
    completed = true
    await runtime.run()
    expect(launched).toEqual(['review-issue', 'implement-issue'])
    expect(observations).toBe(3) // Includes the implementation's final admission read.
  })

  it('commits authority before launch, coalesces duplicate ticks and rechecks controls after preparation', async () => {
    const { journal, chain } = setup()
    let launches = 0
    const runtime = new BehaviorChainRuntime(journal, operations({
      launch: async (invocation, _exit, allowed) => {
        const current = journal.read(chain.id)!
        expect(current.invocations[0].id).toBe(invocation.id)
        expect(current.invocations[0].state).toBe('started')
        record(journal, current, { type: 'chain.held', reason: 'person paused during preparation' })
        if (!allowed()) return false
        launches++; return true
      },
    }))
    await Promise.all([runtime.run(), runtime.run()])
    expect(launches).toBe(0)
    const current = journal.read(chain.id)!
    expect(current.held).toBe('person paused during preparation')
    expect(current.invocations).toHaveLength(1)
    expect(current.invocations[0]).toMatchObject({ state: 'settled', outcome: 'launch_deferred' })
  })

  it('retains original ownership without retrying a started invocation whose Call is missing', async () => {
    const { journal, chain } = setup()
    const admitted = record(journal, chain, { type: 'invocation.admitted', invocation: { ...invocation('same-correlation', 'review-issue', 'revision'), admittedAt: Date.now() - 60_000 } })
    record(journal, admitted, { type: 'invocation.started', invocationId: 'same-correlation' })
    const launch = vi.fn(async () => false)
    const runtime = new BehaviorChainRuntime(journal, operations({ launch }))
    await runtime.run()
    await runtime.run()
    expect(launch).not.toHaveBeenCalled()
    expect(journal.read(chain.id)!.invocations[0]).toMatchObject({ state: 'uncertain', callId: null,
      outcome: expect.stringContaining('without a durable Call receipt') })
    expect(journal.liveModelInvocationCount()).toBe(1)
    expect(journal.history(chain.id).filter(row => JSON.parse(row.payload).type === 'invocation.uncertain')).toHaveLength(1)
  })

  it('does not release ownership from a terminal turn without worker resource proof', async () => {
    const { journal, chain } = setup()
    const admitted = record(journal, chain, { type: 'invocation.admitted', invocation: invocation('pending', 'review-issue', 'revision') })
    record(journal, admitted, { type: 'invocation.started', invocationId: 'pending' })
    const call = { id: 'a'.repeat(32), correlation_id: 'pending', source: 'poise:behavior-chain', actor: 'reviewer',
      repo: 'Example/Repo', behavior: 'issue_review', status: 'completed', outcome: 'commented', action: 'commented' } as LogEntry
    let launches = 0
    const runtime = new BehaviorChainRuntime(journal, operations({ readInvocations: async () => ({ entries: [call], quarantined: [] }),
      launch: async () => { launches++; return true } }))
    await runtime.run()
    expect(launches).toBe(0)
    expect(journal.read(chain.id)!.invocations[0].state).toBe('uncertain')
  })

  it('settles a lost grey-CI response from its later native attempt without issuing another rerun', async () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    const pending = invocation('uncertain-grey', 'rerun-grey-ci', 'attempt-2', null)
    pending.model = null
    pending.request = { command: 'github-interface', cwd: '/interface', argv: ['--rerun-grey-ci-if-ready', '21',
      '--run-id', '100', '--run-attempt', '2', '--expected-head', HEAD] }
    let current = record(journal, chain, { type: 'invocation.admitted', invocation: pending })
    current = record(journal, current, { type: 'invocation.uncertain', invocationId: pending.id, reason: 'HTTP response lost' })
    let writes = 0
    const runtime = new BehaviorChainRuntime(journal, operations({ observe: async () => ({ ...obs, checkedAt: Date.now() }),
      perform: async () => { writes++; return {} } }))
    obs.greyRecovery = { invocationId: pending.id, receipt: { outcome: 'unconfirmed' } }
    await runtime.run()
    expect(journal.read(chain.id)!.invocations[0].state).toBe('uncertain')
    obs.greyRecovery.receipt = { outcome: 'rerun_observed', run_id: 100, run_attempt: 2, observed_run_attempt: 3, head_sha: HEAD }
    await runtime.run()
    expect(journal.read(chain.id)!.invocations[0]).toMatchObject({ state: 'settled', outcome: 'rerun_observed' })
    expect(writes).toBe(0)
  })

  it('resumes only provably unattempted repair replies under the original admission and verifies their actual outcome', async () => {
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    const pending = invocation('original-repair', 'repair-pr', 'findings')
    record(journal, chain, { type: 'invocation.admitted', invocation: pending })
    const callId = 'a'.repeat(32)
    const call: LogEntry = { id: callId, correlation_id: pending.id, source: 'poise:behavior-chain', actor: 'author', repo: 'Example/Repo', behavior: 'repair_pr',
      status: 'failed', action: null, outcome: null, resources_settled_at: new Date(NOW).toISOString(),
      resource_ownership: { version: 1, roots: [], errors: [] },
      pr_id: '21', model: 'fixture-model', session_id: null, prompt: '', started_at: new Date(NOW).toISOString(), time_elapsed: '1s',
      head_sha: null, expected_head: HEAD, response: null, error: 'PR head confirmation timed out',
      artifact: { phase: 'publishing', plan_sha: 'b'.repeat(64) } }
    obs.publication.head_invocation = callId
    obs.workPublication = { callId, repliesComplete: false, resumable: true, planSha: 'b'.repeat(64) }
    let resumed = 0
    let received = 0
    let publicationCall: LogEntry | null = null
    const runtime = new BehaviorChainRuntime(journal, operations({ observe: async () => ({ ...obs, checkedAt: Date.now() }),
      received: () => { received++ },
      readInvocations: async () => ({ entries: [call, ...(publicationCall ? [publicationCall] : [])], quarantined: [] }), resumePublication: async (original, head, correlation) => {
        expect(original.id).toBe(pending.id)
        expect(head).toBe(HEAD)
        expect(journal.read(chain.id)!.invocations[0].evidence).toMatchObject({ publicationResume: { callId, head: HEAD } })
        publicationCall = { ...call, id: 'c'.repeat(32), correlation_id: correlation, behavior: 'native_publication', model: 'native-action',
          status: 'running', resources_settled_at: null, artifact: { phase: 'preparing_native_action',
            request_sha: nativeRequestSha({ kind: 'native_publication', call_id: callId, digest: 'b'.repeat(64), head }) } }
        resumed++; throw new Error('completion response lost')
      }, launch: async () => { throw new Error('must not launch a replacement worker') } }))
    const releasedAt = call.resources_settled_at
    call.resources_settled_at = null
    await runtime.run()
    expect(resumed).toBe(0)
    expect(received).toBe(0)
    expect(journal.liveModelInvocationCount()).toBe(1)
    call.resources_settled_at = releasedAt
    await runtime.run()
    expect(resumed).toBe(1)
    expect(received).toBe(1)
    expect(journal.read(chain.id)!.invocations).toHaveLength(1)
    expect(journal.read(chain.id)!.invocations[0].state).toBe('uncertain')
    obs.workPublication.resumable = false
    call.artifact = { ...call.artifact, replies_started: true }
    await runtime.run()
    expect(resumed).toBe(1)
    expect(received).toBe(1)
    expect(journal.read(chain.id)!.invocations[0].evidence?.artifact).toMatchObject({ replies_started: true })
    obs.workPublication.repliesComplete = true
    await runtime.run()
    expect(journal.read(chain.id)!.invocations[0].state).toBe('uncertain')
    expect(journal.liveModelInvocationCount()).toBe(1)
    const continuation = publicationCall as LogEntry | null
    expect(continuation).not.toBeNull()
    Object.assign(continuation!, { status: 'completed', action: 'native_action', outcome: 'native_action', head_sha: HEAD,
      resources_settled_at: releasedAt, resource_ownership: { version: 2, roots: [], errors: [], namespace: {
        state: 'settled', callId: continuation!.id, correlation: continuation!.correlation_id!, settled_at: NOW / 1000,
        controller: { version: 1, instance: 'd'.repeat(32) }, binding: { pid: 104, start: '12', namespace: 'pid:[91]',
          owner: { pid: 102, start: '10' }, holder: { pid: 103, start: '11' },
          epoch: { boot: 'fixture', init_start: '1', namespace_dev: '2', namespace_ino: '3' } } } },
      artifact: { ...continuation!.artifact, phase: 'received_native_action', response_sha: chainBasis({ outcome: 'published' }) } })
    await runtime.run()
    expect(journal.read(chain.id)!.invocations[0]).toMatchObject({ state: 'settled', callId, outcome: 'published' })
  })

  it('bounds active model admissions transactionally and excludes completed history', () => {
    const { journal, chain } = setup()
    expect(journal.admitInvocation(chain, 'admit-first', invocation('one', 'review-issue', 'revision'), 1)).not.toBeNull()
    const other = journal.append('example/repo#8', 'seed-eight', 0, { type: 'chain.admitted', repository: 'Example/Repo', issue: 8,
      branch: 'poise/issue-8', author: 'author', reviewer: 'reviewer' }, NOW)
    expect(journal.admitInvocation(other, 'admit-second', invocation('two', 'review-issue', 'revision'), 1)).toBeNull()
    let current = journal.read(chain.id)!
    current = record(journal, current, { type: 'invocation.settled', invocationId: 'one', callId: 'native', outcome: 'commented', evidence: { status: 'completed' } })
    current = record(journal, current, { type: 'chain.merged', mergeSha: MERGE,
      evidence: { repository: 'Example/Repo', pull_number: 21, merged: true, merge_sha: MERGE } })
    expect(journal.page('', 100, true).map(item => item.id)).toEqual([current.id])
    expect(journal.admitInvocation(other, 'admit-second', invocation('two', 'review-issue', 'revision'), 1)).not.toBeNull()
  })

  it('preserves the interactive reserve and provider probes when an empty process adopts three durable behavior invocations', async () => {
    const { db, journal, chain } = setup()
    const slots = new CheckSemaphore(() => 4)
    expect(slots.laneCapacity('behavior')).toBe(3)
    for (const number of [7, 8, 9]) {
      const current = number === 7 ? chain : journal.append(`example/repo#${number}`, `seed-${number}`, 0,
        { type: 'chain.admitted', repository: 'Example/Repo', issue: number, branch: `poise/issue-${number}`, author: 'author', reviewer: 'reviewer' }, NOW)
      expect(journal.admitInvocation(current, `admit-${number}`, invocation(`work-${number}`, 'review-issue', 'revision'), slots.laneCapacity('behavior'))).not.toBeNull()
    }
    const restarted = new BehaviorChainJournal(db); restarted.rebuild()
    const freshSlots = new CheckSemaphore(() => 4)
    expect(freshSlots.stats().running).toBe(0)
    const fourth = restarted.append('example/repo#10', 'seed-10', 0,
      { type: 'chain.admitted', repository: 'Example/Repo', issue: 10, branch: 'poise/issue-10', author: 'author', reviewer: 'reviewer' }, NOW)
    expect(restarted.admitInvocation(fourth, 'admit-10', invocation('work-10', 'review-issue', 'revision'), freshSlots.laneCapacity('behavior'))).toBeNull()
    expect(freshSlots.tryAcquire('person')).not.toBeNull()
    let prepared = 0
    const entries = [7, 8, 9].map((number) => ({ id: String(number).repeat(32), correlation_id: `work-${number}`,
      source: 'poise:behavior-chain', actor: 'reviewer', repo: 'Example/Repo', behavior: 'issue_review', status: 'running' }) as LogEntry)
    await new BehaviorChainRuntime(restarted, operations({ capacity: () => freshSlots.laneCapacity('behavior'),
      available: () => freshSlots.available('behavior'), readInvocations: async () => ({ entries, quarantined: [] }),
      request: async () => { prepared++; return { command: 'agent-interface', argv: ['--model', 'fixture-model'], cwd: '/fixture' } },
    })).run()
    expect(prepared).toBe(0)
    record(restarted, restarted.read(chain.id)!, { type: 'invocation.settled', invocationId: 'work-7', callId: 'native',
      outcome: 'commented', evidence: { status: 'completed', resources_settled_at: new Date(NOW).toISOString() } })
    expect(restarted.admitInvocation(restarted.read(fourth.id)!, 'admit-10', invocation('work-10', 'review-issue', 'revision'), freshSlots.laneCapacity('behavior'))).not.toBeNull()
  })

  it('recovers a held old-format negative for exactly one repair while retaining its finding', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
    const { journal, chain } = setup(); const obs = observation(); pull(obs)
    let current = reviewed(journal, chain, obs)
    const callId = chainBasis('pr-review').slice(0, 32)
    const { coverage: _dropped, ...old } = reviewResponse(callId)
    current = record(journal, current, { type: 'invocation.admitted',
      invocation: invocation('pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT])) })
    current = record(journal, current, { type: 'invocation.started', invocationId: 'pr-review' })
    current = record(journal, current, { type: 'invocation.settled', invocationId: 'pr-review', callId,
      outcome: 'changes_requested', evidence: { status: 'completed', action: 'requested_changes', outcome: 'changes_requested',
        review_id: 27, head_sha: HEAD, completedAt: NOW, resources_settled_at: new Date(NOW).toISOString(),
        resource_ownership: { version: 1, roots: [], errors: [] }, artifact: { review_response: old } } })
    Object.assign(obs.pull!.reviewReceipts[0], { state: 'CHANGES_REQUESTED', response: old })
    obs.pull!.changesRequested = true; obs.pull!.unresolved = 1
    current = record(journal, current, { type: 'chain.held', reason: 'PR review primary lacks its exact-head submission receipt' })
    expect(decideBehaviorChain(current, obs, NOW)).toEqual({ kind: 'wait', reason: 'PR review primary lacks its exact-head submission receipt' })
    expect(decideBehaviorChain({ ...current, held: null }, obs, NOW)).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
    const launched: ChainInvocation[] = []
    const ops = operations({ observe: async () => ({ ...structuredClone(obs), checkedAt: Date.now() }),
      readInvocations: async () => ({ entries: [], quarantined: [] }),
      request: async (_chain, _obs, decision) => ({ command: 'agent-interface', cwd: '/fixture', argv: ['--model', 'fixture-model'],
        ...(decision.behavior === 'repair-pr' ? { context: { head: HEAD, reviewRevision: obs.pull!.reviewRevision } } : {}) }),
      launch: async invocation => { launched.push(invocation); return true } })
    let runtime = new BehaviorChainRuntime(journal, ops)
    await runtime.run()
    current = journal.read(chain.id)!
    expect(current.held).toBeNull()
    expect(launched).toHaveLength(1)
    expect(launched[0].behavior).toBe('repair-pr')
    expect(current.invocations.filter(item => item.behavior === 'repair-pr')).toHaveLength(1)
    expect(current.invocations.find(item => item.id === 'pr-review')!.evidence!.artifact).toEqual({ review_response: old })
    expect(old).not.toHaveProperty('coverage')
    journal.rebuild()
    runtime = new BehaviorChainRuntime(journal, ops)
    await runtime.run()
    current = journal.read(chain.id)!
    expect(current.invocations.filter(item => item.behavior === 'repair-pr')).toHaveLength(1)
    expect(launched).toHaveLength(1)
    const repair = current.invocations.find(item => item.behavior === 'repair-pr')!
    current = record(journal, current, { type: 'invocation.settled', invocationId: repair.id, callId: 'repair-call', outcome: 'no_changes',
      evidence: { status: 'completed', action: 'no_changes', outcome: 'no_changes', head_sha: HEAD, completedAt: NOW,
        resources_settled_at: new Date(NOW).toISOString(), resource_ownership: { version: 1, roots: [], errors: [] } } })
    journal.rebuild()
    runtime = new BehaviorChainRuntime(journal, ops)
    await runtime.run()
    current = journal.read(chain.id)!
    expect(current.invocations.filter(item => item.behavior === 'repair-pr')).toHaveLength(1)
    expect(launched).toHaveLength(2)
    expect(launched[1].behavior).toBe('approve-pr')
    expect(current.invocations.find(item => item.id === 'pr-review')!.evidence!.artifact).toEqual({ review_response: old })
    expect(obs.pull!.reviewReceipts[0]).toMatchObject({ id: 27, state: 'CHANGES_REQUESTED', response: old })
    expect(obs.pull!.unresolved).toBe(1)
  })

  it.each(['clean', 'null', 'wrong-head', 'wrong-invocation', 'operator-held'] as const)(
    'keeps %s from advancing without a verified current-head negative', async variant => {
      vi.spyOn(Date, 'now').mockReturnValue(NOW)
      const { journal, chain } = setup(); const obs = observation(); pull(obs)
      let current = reviewed(journal, chain, obs)
      const clean = variant === 'clean'
      const callId = chainBasis('pr-review').slice(0, 32)
      let response: Record<string, unknown> = reviewResponse(callId)
      if (variant !== 'null') {
        const { coverage: _dropped, ...old } = response
        response = old
      } else response = { ...response, coverage: null }
      if (variant === 'wrong-head') response = { ...response, head_sha: NEXT }
      current = record(journal, current, { type: 'invocation.admitted',
        invocation: invocation('pr-review', 'review-pr', chainBasis(['pr', HEAD, CONTEXT])) })
      current = record(journal, current, { type: 'invocation.started', invocationId: 'pr-review' })
      current = record(journal, current, { type: 'invocation.settled', invocationId: 'pr-review', callId,
        outcome: clean ? 'clean' : 'changes_requested',
        evidence: { status: 'completed', action: clean ? 'reviewed_clean' : 'requested_changes',
          outcome: clean ? 'clean' : 'changes_requested', review_id: 27, head_sha: HEAD, completedAt: NOW,
          resources_settled_at: new Date(NOW).toISOString(), resource_ownership: { version: 1, roots: [], errors: [] },
          artifact: { review_response: response } } })
      Object.assign(obs.pull!.reviewReceipts[0], { state: clean ? 'COMMENTED' : 'CHANGES_REQUESTED', response,
        head: variant === 'wrong-head' ? NEXT : HEAD,
        invocation: variant === 'wrong-invocation' ? chainBasis('other').slice(0, 32) : callId })
      obs.pull!.changesRequested = !clean; obs.pull!.unresolved = clean ? 0 : 1
      const held = variant === 'operator-held' ? 'New invocations held by the person' : 'PR review primary lacks its exact-head submission receipt'
      current = record(journal, current, { type: 'chain.held', reason: held })
      expect(decideBehaviorChain(current, obs, NOW)).toEqual({ kind: 'wait', reason: held })
      const cleared = decideBehaviorChain({ ...current, held: null }, obs, NOW)
      if (variant === 'operator-held') expect(cleared).toMatchObject({ kind: 'invoke', behavior: 'repair-pr' })
      else expect(cleared).toMatchObject({ kind: 'hold', reason: expect.stringContaining('exact-head submission receipt') })
      const launched: ChainInvocation[] = []
      const ops = operations({ observe: async () => ({ ...structuredClone(obs), checkedAt: Date.now() }),
        readInvocations: async () => ({ entries: [], quarantined: [] }),
        launch: async invocation => { launched.push(invocation); return true } })
      await new BehaviorChainRuntime(journal, ops).run()
      current = journal.read(chain.id)!
      expect(current.held).toBe(held)
      expect(launched).toHaveLength(0)
      expect(current.invocations.filter(item => item.behavior === 'repair-pr')).toHaveLength(0)
      journal.rebuild()
      await new BehaviorChainRuntime(journal, ops).run()
      current = journal.read(chain.id)!
      expect(current.held).toBe(held)
      expect(launched).toHaveLength(0)
    })
})

describe('pre-publication prerequisite deferral', () => {
  const BASE = 'a'.repeat(40)
  function prerequisiteCall(): LogEntry {
    return { id: 'c'.repeat(32), pr_id: '7', repo: 'Example/Repo', actor: 'author', model: 'fixture-model',
      behavior: 'implement_issue', session_id: null, prompt: '', started_at: new Date(NOW - 2000).toISOString(),
      completed_at: new Date(NOW).toISOString(), time_elapsed: '2s', status: 'completed', action: 'not_started',
      outcome: 'prerequisite_wait', head_sha: null, expected_head: null, source: 'poise:behavior-chain',
      correlation_id: 'work-1', response: null, error: '', review_id: null, receipts: null,
      resources_settled_at: new Date(NOW).toISOString(),
      resource_ownership: { version: 1, roots: [], errors: [], process_pending: false },
      artifact: { phase: 'prerequisite_wait', plan_sha: 'b'.repeat(64),
        prepared: { repository: 'Example/Repo', issue_number: 7, branch: 'poise/issue-7', actor: 'author',
          pull_number: null, head_sha: null, checkout_head: BASE },
        prerequisite_wait: { base: BASE,
          prerequisites: { repo: 'Example/Repo', number: 7, found: true, complete: true,
            prerequisites: [{ repo: 'example/repo', number: 6 }] },
          deliveries: [{ repository: 'example/repo', issue_number: 6, base_sha: BASE }],
          reason: 'Waiting for prerequisite example/repo#6: prerequisite is open' } } } as unknown as LogEntry
  }
  function deferredChain(): BehaviorChain {
    const { journal, chain } = setup()
    const obs = observation()
    let current = reviewed(journal, chain, obs)
    const basis = chainBasis(['issue', obs.issue.revision])
    current = finish(journal, current, 'work-1', 'implement-issue', basis,
      { status: 'deferred', action: 'not_started', outcome: 'prerequisite_wait', completedAt: NOW })
    return journal.read(current.id)!
  }
  it('accepts only the typed no-write proof, never worker prose or attempted writes', () => {
    const { chain } = setup()
    const invocation = { id: 'work-1', behavior: 'implement-issue', model: 'fixture-model' } as ChainInvocation
    expect(implementationPrerequisiteWait(chain, invocation, prerequisiteCall())).toMatchObject({ base: BASE })
    // Worker prose alone cannot establish a typed disposition.
    const prose = prerequisiteCall()
    prose.status = 'failed'
    ;(prose as unknown as Record<string, unknown>).error_code = 'atomic_work_blocked'
    prose.error = 'atomic behavior blocked: prerequisite example/repo#6 is absent from the base'
    ;(prose.artifact as Record<string, unknown>).phase = 'executing'
    delete (prose.artifact as Record<string, unknown>).prerequisite_wait
    expect(implementationPrerequisiteWait(chain, invocation, prose)).toBeNull()
    // An attempted publication is not a no-write deferral.
    for (const tamper of [
      (call: LogEntry) => { (call.artifact as Record<string, unknown>).publication_head = 'd'.repeat(40) },
      (call: LogEntry) => { (call.artifact as Record<string, unknown>).replies_started = false },
      (call: LogEntry) => { (call.artifact as Record<string, unknown>).result = { outcome: 'published' } },
      (call: LogEntry) => { call.head_sha = 'd'.repeat(40) },
      (call: LogEntry) => { ((call.artifact as Record<string, unknown>).prerequisite_wait as Record<string, unknown>).base = 'e'.repeat(40) },
    ]) {
      const call = prerequisiteCall()
      tamper(call)
      expect(implementationPrerequisiteWait(chain, invocation, call)).toBeNull()
    }
    // Logging sees a routine completion without error evidence.
    const call = prerequisiteCall()
    expect(call.status).toBe('completed')
    expect(call.error || (call as unknown as Record<string, unknown>).error_code || (call as unknown as Record<string, unknown>).diagnostic).toBeFalsy()
  })
  it('waits visibly without another worker, then admits exactly one fresh implementation after delivery without Resume or backoff', () => {
    const chain = deferredChain()
    expect(chain.held).toBeNull()
    expect(chain.invocations).toHaveLength(2)
    const waiting = observation()
    waiting.prerequisites = { wait: 'Waiting for prerequisite Example/Repo#6: prerequisite is open', base: waiting.prerequisites!.base, evidence: [] }
    expect(decideBehaviorChain(chain, waiting, NOW)).toEqual({ kind: 'wait', reason: waiting.prerequisites.wait })
    // Repeated sweeps keep waiting; the deferred attempt never counts toward the three-attempt budget.
    expect(decideBehaviorChain(chain, waiting, NOW + 60_000)).toEqual({ kind: 'wait', reason: waiting.prerequisites.wait })
    const delivered = observation()
    delivered.prerequisites = { wait: null, base: 'f'.repeat(40), evidence: [] }
    const decision = decideBehaviorChain(chain, delivered, NOW + 1_000)
    expect(decision).toMatchObject({ kind: 'invoke', behavior: 'implement-issue' })
    expect(chain.resumedAfterSequence).toBe(0)
  })
})
