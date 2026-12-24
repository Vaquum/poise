import Database from 'better-sqlite3'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BehaviorLedgerStore } from '../server/behavior-ledger-store'
import { LedgerError, type LedgerAdmission, type LedgerCaller, type LedgerOutcome, type LedgerPolicy, type LedgerRecord } from '../server/behavior-ledger-contract'

const roots: string[] = []
const stores: BehaviorLedgerStore[] = []
let clock = Date.parse('2026-10-19T10:00:00.000Z')
const head = 'a'.repeat(40)
const stamp = () => new Date(clock).toISOString()
function store(policy: Partial<LedgerPolicy> = {}, path?: string): BehaviorLedgerStore {
  if (!path) {
    const root = mkdtempSync(join(tmpdir(), 'poise-ledger-store-'))
    roots.push(root)
    path = join(root, 'behavior-ledger.db')
  }
  const value = new BehaviorLedgerStore(path, policy, () => clock)
  stores.push(value)
  return value
}
function admission(nativeId = 'claim-1', extra: Partial<LedgerAdmission> = {}): LedgerAdmission {
  return { type: 'admit', nativeId, admissionKey: 'native-panel:acme/project#7', behavior: 'review-new-prs', source: 'poise:review-new-prs',
    owner: 'acme', actor: 'review-bot', repository: 'acme/project', number: 7, head,
    slot: 'primary', plannedSlots: ['primary'], startedAt: stamp(), ...extra }
}
function caller(nativeId = 'claim-1', extra: Partial<LedgerCaller> = {}): LedgerCaller {
  return { type: 'caller', nativeId, callId: 'b'.repeat(32), repository: 'acme/project', number: 7,
    actor: 'review-bot', source: 'poise:review-new-prs', behavior: 'pr_review', expectedHead: head,
    head, status: 'completed', action: 'reviewed_clean', outcome: 'clean', startedAt: stamp(), completedAt: stamp(), ...extra }
}
function records(db: BehaviorLedgerStore): LedgerRecord[] {
  const page = db.read({ operation: 'list', limit: 100 })
  expect(page.status).toBe(200)
  return page.body.records!
}
function complete(db: BehaviorLedgerStore, nativeId: string, outcome: LedgerOutcome = 'clean'): void {
  db.capture({ type: 'result', nativeId, state: 'completed', activity: 'settled', outcome, completedAt: stamp() })
}
function direct(db: BehaviorLedgerStore, nativeId: string, outcome: LedgerOutcome = 'not_ready'): void {
  db.capture(admission(nativeId, { admissionKey: nativeId, behavior: 'merge-prs', source: 'poise:merge-prs', plannedSlots: [], slot: undefined }))
  complete(db, nativeId, outcome)
}

afterEach(() => {
  for (const db of stores.splice(0)) db.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  clock = Date.parse('2026-10-19T10:00:00.000Z')
})

describe('behavior firing ledger store', () => {
  it('advances the change cursor across an unreadable entry', () => {
    const db = store()
    const watermark = db.read({ operation: 'list' }).body.watermark!
    db.capture(admission())
    const writer = new Database(db.path)
    writer.prepare(`UPDATE ledger_changes SET payload = '{"sequence":1,"op":"upsert"}' WHERE seq = 1`).run()
    writer.close()

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const first = db.read({ operation: 'changes', cursor: watermark, limit: 1 })
      expect(first).toMatchObject({ status: 200, body: { changes: [], hasMore: true } })
      const next = db.read({ operation: 'changes', cursor: first.body.nextCursor! })
      expect(next.body.changes?.[0]).toMatchObject({ sequence: 2, op: 'upsert' })
      expect(warning).toHaveBeenCalledWith('[ledger] Saved change 1 cannot be read', 'invalid shape')
    } finally { warning.mockRestore() }
  })

  it('reopens with an unreadable attempt and settles the remaining attempts', () => {
    const db = store()
    db.capture(admission('damaged'))
    db.capture(admission('same-panel'))
    db.capture(admission('next-panel', { admissionKey: 'native-panel:acme/project#8', number: 8 }))
    db.close()

    const writer = new Database(db.path)
    const { id } = writer.prepare("SELECT id FROM ledger_instances WHERE native_id = 'damaged'").get() as { id: string }
    writer.prepare("UPDATE ledger_instances SET payload = 'null' WHERE id = ?").run(id)
    writer.close()

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const resumed = store({}, db.path)
      expect(resumed.pending().map(row => row.nativeId)).toEqual(['same-panel', 'next-panel'])
      complete(resumed, 'same-panel')
      complete(resumed, 'next-panel')
      expect(resumed.read({ operation: 'get', id })).toMatchObject({ status: 503, body: { error: 'invalid_saved_record' } })
      const page = records(resumed)
      expect(page).toHaveLength(4)
      expect(page.filter(row => row.kind === 'attempt').map(row => row.state)).toEqual(['completed', 'completed'])
      expect(page.find(row => row.kind === 'firing' && row.target.number === 7)?.activity).toBe('unknown')
      expect(page.find(row => row.kind === 'firing' && row.target.number === 8)?.activity).toBe('settled')
      expect(warning).toHaveBeenCalledOnce()
      expect(warning).toHaveBeenCalledWith(`[ledger] Saved instance ${id} cannot be read`, 'invalid shape')
    } finally { warning.mockRestore() }
  })

  it('answers reads without scanning retained history or adding timing to the body', () => {
    const db = store()
    db.capture(admission())
    complete(db, 'claim-1')
    const before = db.budgetScanMs
    for (const request of [{ operation: 'health' }, { operation: 'list', limit: 50 }] as const) {
      const reply = db.read(request)
      expect(reply.status).toBe(200)
      expect(reply.body).not.toHaveProperty('timing')
    }
    db.pending()
    expect(db.budgetScanMs).toBe(before)
  })

  it('keeps usage and pending exact while trimming at the caps', () => {
    const db = store({ maxInstances: 6, maxChanges: 20, maxBytes: 16384 })
    for (let i = 0; i < 8; i++) { db.capture(admission('cap-' + i, { admissionKey: 'cap-' + i })); complete(db, 'cap-' + i) }
    db.capture(admission('open-1', { admissionKey: 'open-1' }))
    const check = new Database(db.path, { readonly: true })
    try {
      const instances = check.prepare('SELECT count(*) AS n FROM ledger_instances').get() as { n: number }
      const changes = check.prepare('SELECT count(*) AS n FROM ledger_changes').get() as { n: number }
      expect(db.health()).toMatchObject({ instances: instances.n, changes: changes.n })
      const rows = check.prepare('SELECT native_id AS nativeId, payload FROM ledger_instances WHERE native_id IS NOT NULL').all() as { nativeId: string; payload: string }[]
      const expected = rows.flatMap(({ nativeId, payload }) => {
        const record = JSON.parse(payload) as LedgerRecord
        return ['resolve-unblocking', 'merge-prs', 'rerun-grey-ci'].includes(record.behavior)
          || (record.activity === 'settled' && ['completed', 'failed', 'superseded'].includes(record.state)) ? [] : [nativeId]
      })
      expect(db.pending().map((row) => row.nativeId).sort()).toEqual(expected.sort())
    } finally { check.close() }
    expect(db.health()).toMatchObject({ status: 'ok', dropped: 0, gaps: [] })
    db.capture(Array.from({ length: 5 }, (_, index) => admission(`open-${index + 2}`, { admissionKey: `open-${index + 2}` })))
    expect(db.health()).toMatchObject({ instances: 6, dropped: 0 })
    expect(db.health().gaps).toEqual([])
    expect(db.read({ operation: 'list', repository: 'acme/project', number: 7, archive: true }).body.records).toHaveLength(28)
  })

  it('groups delayed siblings and retry attempts through the explicit admission, preserving the original plan', () => {
    const db = store()
    db.capture(admission('primary-1', { plannedSlots: ['primary', 'secondary'] }))
    complete(db, 'primary-1')
    const root = records(db).find((record) => record.kind === 'firing')!
    expect(root).toMatchObject({ state: 'pending', activity: 'unknown', head: null, plannedSlots: ['primary', 'secondary'] })
    db.capture(admission('secondary-1', { slot: 'secondary', plannedSlots: ['primary', 'secondary', 'tertiary'] }))
    db.capture(caller('secondary-1', { callId: 'c'.repeat(32), status: 'running', action: null, outcome: null, completedAt: null }))
    expect(records(db)[0]).toMatchObject({ id: root.id, state: 'running', activity: 'running', plannedSlots: ['primary', 'secondary'] })
    db.capture({ type: 'result', nativeId: 'secondary-1', state: 'failed', activity: 'settled' })
    expect(records(db)[0].state).toBe('failed')
    db.capture(admission('secondary-2', { slot: 'secondary', actor: 'replacement-bot', plannedSlots: ['primary', 'secondary'] }))
    complete(db, 'secondary-2')
    expect(records(db)[0]).toMatchObject({ id: root.id, state: 'completed' })
    expect(db.read({ operation: 'list', parent: root.id }).body.records).toHaveLength(3)
    expect(records(db).at(-1)?.actor).toBe('replacement-bot')
  })

  it('keeps native settlement authoritative over passive Caller projection and excludes historical rows', () => {
    const db = store()
    db.capture(caller('unknown-history'))
    expect(records(db)).toEqual([])
    db.capture(admission())
    db.capture({ type: 'result', nativeId: 'claim-1', state: 'unknown', activity: 'unknown', stateSource: 'native' })
    db.capture(caller())
    expect(records(db)[0]).toMatchObject({ state: 'completed', stateSource: 'caller_observed', activity: 'settled' })
    db.capture({ type: 'result', nativeId: 'claim-1', state: 'held', activity: 'unknown', stateSource: 'native' })
    db.capture(caller())
    expect(records(db)[0]).toMatchObject({ state: 'held', stateSource: 'native', activity: 'unknown' })
  })

  it('preserves native terminal state, activity and outcome when a delayed Caller row arrives', () => {
    const db = store()
    db.capture(admission())
    complete(db, 'claim-1')
    const settled = records(db)
    db.capture(caller('claim-1', { status: 'running', action: null, outcome: null, completedAt: null }))
    expect(records(db)).toEqual(settled)
    db.capture(caller('claim-1', { uncertain: true, status: 'running', action: null, outcome: null, completedAt: null, mayRun: true }))
    expect(records(db)).toEqual(settled)
    expect(records(db)[0]).toMatchObject({ state: 'completed', activity: 'settled', outcome: 'clean', stateSource: 'native' })
  })

  it('starts a new-head retry without inheriting the previous verdict or passive state source', () => {
    const db = store()
    db.capture(admission())
    db.capture(caller())
    const prior = records(db)[0]
    expect(prior).toMatchObject({ state: 'completed', outcome: 'clean', stateSource: 'caller_observed' })
    const nextHead = 'c'.repeat(40)
    db.capture(admission('claim-2', { head: nextHead }))
    const current = records(db)
    expect(current[0]).toMatchObject({ id: prior.id, state: 'pending', outcome: null, stateSource: 'native', head: nextHead, completedAt: null })
    expect(current.at(-1)).toMatchObject({ kind: 'attempt', state: 'pending', outcome: null, stateSource: 'native', head: nextHead, completedAt: null,
      refs: [{ kind: 'correlation', identity: 'claim-2', availability: 'available' }] })
  })

  it('uses the latest actual selected-slot completion rather than the latest admission timestamp', () => {
    const db = store()
    db.capture(admission('primary-1', { plannedSlots: ['primary', 'secondary'] }))
    clock += 1000
    db.capture(admission('secondary-1', { slot: 'secondary', plannedSlots: ['primary', 'secondary'] }))
    clock += 1000
    complete(db, 'secondary-1')
    const secondaryCompleted = stamp()
    clock += 1000
    complete(db, 'primary-1')
    const root = records(db)[0]
    expect(root).toMatchObject({ state: 'completed', activity: 'settled', completedAt: stamp() })
    expect(root.completedAt).not.toBe(secondaryCompleted)
  })

  it('does not project unrelated Caller evidence onto a direct invocation', () => {
    const db = store()
    db.capture(admission('direct-1', { admissionKey: 'direct-1', behavior: 'merge-prs', source: 'poise:merge-prs', plannedSlots: [], slot: undefined }))
    const active = records(db)
    db.capture(caller('direct-1', { source: 'poise:merge-prs', status: 'running', action: null, outcome: null, completedAt: null }))
    expect(records(db)).toEqual(active)
    expect(records(db)[0]).toMatchObject({ state: 'running', activity: 'running', stateSource: 'native' })
  })

  it.each(['closed', 'already_closed'] as const)('retains a direct age-close %s outcome without a model or expected head', outcome => {
    const db = store()
    db.capture(admission('close-1', { admissionKey: 'close-1', behavior: 'close-old-prs',
      source: 'poise:close-old-prs', head: null, slot: undefined, plannedSlots: [] }))
    expect(db.pending()).toEqual([])
    db.capture({ type: 'result', nativeId: 'close-1', state: 'completed', activity: 'settled', outcome, completedAt: stamp() })
    expect(records(db)).toHaveLength(2)
    expect(records(db).every(record => record.behavior === 'close-old-prs' && record.head === null
      && record.state === 'completed' && record.outcome === outcome && record.plannedSlots.length === 0)).toBe(true)
  })

  it('never downgrades a settled terminal firing with a delayed unknown observation', () => {
    const db = store()
    db.capture(admission('direct-1', { admissionKey: 'direct-1', behavior: 'merge-prs', source: 'poise:merge-prs', plannedSlots: [], slot: undefined }))
    db.capture({ type: 'result', nativeId: 'direct-1', state: 'completed', activity: 'settled', outcome: 'merged', head, completedAt: stamp() })
    const settled = records(db)[0]
    expect(settled).toMatchObject({ state: 'completed', activity: 'settled', outcome: 'merged', completedAt: stamp() })
    clock += 1000
    db.capture({ type: 'result', nativeId: 'direct-1', state: 'unknown', activity: 'unknown' })
    expect(records(db)[0]).toMatchObject({ state: 'completed', activity: 'settled', outcome: 'merged', completedAt: settled.completedAt, head })
  })

  it('does not mistake target similarity or conflicting provenance for authoritative completion', () => {
    const db = store()
    db.capture(admission())
    db.capture(caller('claim-1', { source: 'poise:replay' }))
    expect(records(db)[0]).toMatchObject({ state: 'unknown', activity: 'unknown' })
    db.capture(caller('claim-1', { uncertain: true, status: 'running', action: null, outcome: null, completedAt: null, mayRun: true }))
    expect(records(db)[0]).toMatchObject({ state: 'unknown', activity: 'running' })
    db.capture(caller('claim-1', { interrupted: true }))
    expect(records(db)[0]).toMatchObject({ state: 'unknown', activity: 'unknown' })
  })

  it('retains no-write direct invocations and gives repeated manual/replays independent identities', () => {
    const db = store()
    direct(db, 'direct-1')
    direct(db, 'direct-2')
    db.capture(admission('manual-1', { admissionKey: 'manual-1', source: 'poise:manual-review' }))
    db.capture(admission('replay-1', { admissionKey: 'replay-1', source: 'poise:replay' }))
    const firings = records(db).filter((record) => record.kind === 'firing')
    expect(new Set(firings.map((record) => record.id)).size).toBe(4)
    expect(firings.slice(0, 2).map((record) => record.outcome)).toEqual(['not_ready', 'not_ready'])
    expect(firings.every((record) => /^[a-f0-9]{64}$/.test(record.id) && record.replayOf === null)).toBe(true)
  })

  it('keeps exact review requests completed and PR-lifetime supersession pending for a later launch', () => {
    const db = store()
    db.capture(admission())
    db.capture(caller('claim-1', { action: 'requested_changes', outcome: 'changes_requested' }))
    expect(records(db)[0]).toMatchObject({ state: 'completed', outcome: 'changes_requested' })
    db.capture(admission('claim-2'))
    db.capture({ type: 'result', nativeId: 'claim-2', state: 'superseded', activity: 'settled', outcome: 'superseded' })
    expect(records(db)[0].state).toBe('pending')
  })

  it('retains incomplete coverage on a published change request', () => {
    const db = store()
    db.capture(admission())
    db.capture(caller('claim-1', { action: 'requested_changes', outcome: 'incomplete' }))
    expect(records(db)[0]).toMatchObject({ state: 'completed', outcome: 'incomplete' })
    complete(db, 'claim-1', 'incomplete')
    expect(records(db)[0]).toMatchObject({ state: 'completed', outcome: 'incomplete', stateSource: 'native' })
  })

  it('creates no lineage for results without a known correlation', () => {
    const db = store()
    db.capture({ type: 'result', nativeId: 'never-admitted', state: 'completed', activity: 'settled',
      outcome: 'clean', completedAt: stamp() })
    expect(records(db)).toEqual([])
    expect(db.health()).toMatchObject({ status: 'ok', dropped: 0, gaps: [] })
  })

  it.each([{ plannedSlots: ['primary'] }, { plannedSlots: ['primary', 'secondary', 'tertiary'] }] as const)('settles a closed-target panel without inventing its unstarted slots ($plannedSlots)', ({ plannedSlots }) => {
    let db = store()
    db.capture(admission('closed-1', { plannedSlots: [...plannedSlots] }))
    clock += 1_000
    db.capture({ type: 'result', nativeId: 'closed-1', state: 'superseded', activity: 'settled',
      outcome: 'review_target_closed', completedAt: stamp() })
    expect(records(db)[0]).toMatchObject({ state: 'superseded', activity: 'settled',
      outcome: 'review_target_closed', completedAt: stamp(), plannedSlots: [...plannedSlots] })
    expect(records(db)).toHaveLength(2)
    const path = db.path
    db.close()
    db = store({}, path)
    expect(records(db)[0]).toMatchObject({ state: 'superseded', activity: 'settled', completedAt: stamp() })
    expect(db.pending()).toEqual([])
  })

  it('settles a single-reviewer obsolete firing as superseded with unknown activity, not pending', () => {
    const db = store()
    db.capture(admission('obsolete-1', { plannedSlots: ['primary'] }))
    clock += 1_000
    db.capture({ type: 'result', nativeId: 'obsolete-1', state: 'superseded', activity: 'unknown',
      outcome: 'review_target_closed', completedAt: stamp() })
    expect(records(db)[0]).toMatchObject({ state: 'superseded', activity: 'unknown',
      outcome: 'review_target_closed', completedAt: null, plannedSlots: ['primary'] })
  })

  it.each(['settled', 'running', 'unknown'] as const)('retains the actual activity of a %s sibling when closure ends its target', (activity) => {
    const db = store()
    db.capture(admission('sibling-1', { plannedSlots: ['primary', 'secondary', 'tertiary'] }))
    if (activity === 'settled') complete(db, 'sibling-1')
    else db.capture({ type: 'result', nativeId: 'sibling-1', state: activity === 'running' ? 'running' : 'held', activity })
    clock += 1_000
    db.capture(admission('closed-1', { slot: 'secondary', plannedSlots: ['primary', 'secondary', 'tertiary'] }))
    clock += 1_000
    db.capture({ type: 'result', nativeId: 'closed-1', state: 'superseded', activity: 'settled',
      outcome: 'review_target_closed', completedAt: stamp() })
    expect(records(db)[0]).toMatchObject({ state: 'superseded', activity,
      completedAt: activity === 'settled' ? stamp() : null })
    expect(records(db).find((record) => record.kind === 'attempt' && record.slot === 'primary'))
      .toMatchObject({ activity, state: activity === 'settled' ? 'completed' : activity === 'running' ? 'running' : 'held' })
  })

  it('does not carry an old or delayed closure into a later admission after reopening', () => {
    const db = store()
    db.capture(admission('closed-1'))
    clock += 1_000
    const closedAt = stamp()
    const closed = { type: 'result', nativeId: 'closed-1', state: 'superseded', activity: 'settled',
      outcome: 'review_target_closed', completedAt: closedAt } as const
    db.capture(closed)
    clock += 1_000
    db.capture(admission('reopened-1', { slot: 'secondary', plannedSlots: ['primary', 'secondary'] }))
    expect(records(db)[0]).toMatchObject({ state: 'pending', activity: 'unknown', completedAt: null })
    clock += 1_000
    db.capture(closed)
    expect(records(db)[0]).toMatchObject({ state: 'pending', activity: 'unknown', completedAt: null })
  })

  it('retains a failed attempt underneath a recovered firing with the final completion', () => {
    const db = store()
    db.capture(admission('attempt-1'))
    db.capture({ type: 'result', nativeId: 'attempt-1', state: 'failed', activity: 'settled', completedAt: stamp() })
    clock += 60_000
    db.capture(admission('attempt-2'))
    complete(db, 'attempt-2')
    const root = records(db).find((record) => record.kind === 'firing')!
    expect(root).toMatchObject({ state: 'completed', activity: 'settled', outcome: 'clean', completedAt: stamp() })
    const attempts = db.read({ operation: 'list', parent: root.id }).body.records!
    expect(attempts.map((attempt) => [attempt.state, attempt.outcome])).toEqual([['failed', null], ['completed', 'clean']])
    expect(attempts[1]!.completedAt).toBe(stamp())
  })

  it('withholds the panel boundary while an earlier attempt stays unsettled, keeping the child timestamp', () => {
    const db = store()
    db.capture(admission('attempt-1'))
    db.capture({ type: 'result', nativeId: 'attempt-1', state: 'unknown', activity: 'unknown' })
    clock += 60_000
    db.capture(admission('attempt-2'))
    complete(db, 'attempt-2')
    const root = records(db).find((record) => record.kind === 'firing')!
    // The firing reads completed from its final successful child, but the
    // boundary stays null: deriving it from the child needs disclosure.
    expect(root).toMatchObject({ state: 'completed', activity: 'unknown', completedAt: null })
    const attempts = db.read({ operation: 'list', parent: root.id }).body.records!
    expect(attempts).toHaveLength(2)
    expect(attempts[1]).toMatchObject({ state: 'completed', completedAt: stamp() })
  })

  it('selects retained roots and attempts by GitHub target without scanning unrelated work', () => {
    const db = store()
    db.capture(admission('target-1', { admissionKey: 'target-1', repository: 'acme/project', number: 7 }))
    db.capture(admission('other-number', { admissionKey: 'other-number', repository: 'acme/project', number: 8 }))
    db.capture(admission('other-repo', { admissionKey: 'other-repo', repository: 'other/project', number: 7 }))
    db.capture(admission('mixed-case', { admissionKey: 'mixed-case', repository: 'Acme/Project', number: 7 }))
    complete(db, 'target-1')
    const prepared = vi.spyOn(Database.prototype, 'prepare')
    const page = db.read({ operation: 'list', repository: 'acme/project', number: 7, limit: 100 })
    const sql = prepared.mock.calls.find(([sql]) => sql.startsWith('SELECT * FROM ledger_instances WHERE creation_seq'))?.[0]
    prepared.mockRestore()
    expect(sql).toBeDefined()
    const check = new Database(db.path, { readonly: true })
    try {
      // Explain the SQL the list actually prepared, including its range and
      // ordering. Both target expressions must constrain the index seek.
      for (const [repository, number] of [['acme/project', 7], ['acme/project', 999], ['missing/project', 7]] as const) {
        const plan = check.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all(0, 8, repository, number, 101)
        expect(plan.map(row => row.detail)).toEqual([
          expect.stringContaining('SEARCH ledger_instances USING INDEX ledger_target (<expr>=? AND <expr>=? AND rowid>? AND rowid<?)'),
        ])
      }
    } finally { check.close() }
    expect(page.status).toBe(200)
    expect(page.body.records).toHaveLength(4)
    expect(page.body.records!.every((record) => record.target.repository.toLowerCase() === 'acme/project' && record.target.number === 7)).toBe(true)
    expect(new Set(page.body.records!.map((record) => record.target.repository))).toEqual(new Set(['acme/project', 'Acme/Project']))
    expect(new Set(page.body.records!.map((record) => record.kind))).toEqual(new Set(['firing', 'attempt']))
    expect(page.body.health).toMatchObject({ status: 'ok' })
    const missing = db.read({ operation: 'list', repository: 'acme/project', number: 999, limit: 100 })
    expect(missing.status).toBe(200)
    expect(missing.body.records).toEqual([])
    expect(missing.body.health).toMatchObject({ status: 'ok' })
    const first = db.read({ operation: 'list', repository: 'acme/project', number: 7, limit: 1 }).body
    expect(first.records).toHaveLength(1)
    expect(first.nextCursor).toEqual(expect.any(String))
    const rest = db.read({ operation: 'list', repository: 'acme/project', number: 7, cursor: first.nextCursor!, limit: 100 })
    expect(rest.status).toBe(200)
    expect(rest.body.records).toHaveLength(3)
    expect(db.read({ operation: 'list', repository: 'acme/project', number: 8, cursor: first.nextCursor!, limit: 100 }).status).toBe(400)
    expect(db.read({ operation: 'list', cursor: first.nextCursor!, limit: 100 }).status).toBe(400)
    const root = page.body.records!.find((record) => record.kind === 'firing')!
    expect(db.read({ operation: 'list', parent: root.id, repository: 'acme/project', number: 7 }).body.records).toHaveLength(1)
    expect(db.read({ operation: 'list', parent: root.id, repository: 'acme/project', number: 8 }).body.records).toEqual([])
    expect(db.read({ operation: 'list', repository: 'acme/project' }).status).toBe(400)
    expect(db.read({ operation: 'list', number: 7 }).status).toBe(400)
    expect(db.read({ operation: 'list', repository: 'not a repo', number: 7 }).status).toBe(400)
    expect(db.read({ operation: 'list', repository: 'acme/project', number: 0 }).status).toBe(400)
  })

  it('freezes listing boundaries and uses record revisions to reconcile interleaved updates', () => {
    const db = store()
    db.capture(admission())
    const first = db.read({ operation: 'list', limit: 1 }).body
    db.capture(admission('second-firing', { admissionKey: 'second-panel', number: 8 }))
    complete(db, 'claim-1')
    const rest = db.read({ operation: 'list', cursor: first.nextCursor!, limit: 100 }).body
    expect(rest.records).toHaveLength(1)
    expect(rest.watermark).toBe(first.watermark)
    const updates = db.read({ operation: 'changes', cursor: first.watermark! }).body
    expect(updates.changes?.some((change) => change.op === 'upsert' && change.record.state === 'completed')).toBe(true)
    expect(updates.changes?.every((change) => change.sequence > first.health.lastSequence!)).toBe(true)
    expect(db.read({ operation: 'changes', cursor: updates.nextCursor! }).body.changes).toEqual([])
  })

  it('validates cursor kind, parent binding, signature, generation and retained lower bounds', () => {
    const db = store({ maxChanges: 5 })
    const beginning = db.read({ operation: 'list' }).body.watermark!
    db.capture(admission())
    const first = db.read({ operation: 'list', limit: 1 }).body
    expect(db.read({ operation: 'changes', cursor: first.nextCursor! }).status).toBe(400)
    expect(db.read({ operation: 'list', cursor: first.nextCursor!, parent: first.records![0].id }).status).toBe(400)
    const [payload, signature] = first.watermark!.split('.')
    expect(db.read({ operation: 'changes', cursor: payload + '.' + (signature.startsWith('a') ? 'b' : 'a') + signature.slice(1) }).status).toBe(400)
    const foreign = store().read({ operation: 'list' }).body.watermark!
    expect(db.read({ operation: 'changes', cursor: foreign }).status).toBe(410)
    direct(db, 'direct-1'); direct(db, 'direct-2')
    expect(db.read({ operation: 'changes', cursor: beginning })).toMatchObject({ status: 410, body: { error: 'resync_required' } })
  })

  it('emits bounded removals and expires lookup only while a removal remains retained', () => {
    const db = store({ maxInstances: 2 })
    direct(db, 'first')
    const first = db.read({ operation: 'list' }).body
    direct(db, 'second')
    const removed = db.read({ operation: 'changes', cursor: first.watermark! })
    expect(removed.body.changes?.filter((change) => change.op === 'remove')).toHaveLength(2)
    expect(db.read({ operation: 'get', id: first.records![0].id }).status).toBe(410)
    expect(db.health().instances).toBe(2)
    expect(db.read({ operation: 'get', id: 'f'.repeat(64) }).status).toBe(404)
  })

  it('prunes repetitive direct no-ops before active panel work', () => {
    const db = store({ maxInstances: 4 })
    db.capture(admission())
    const panel = records(db)[0].id
    direct(db, 'poll-1')
    direct(db, 'poll-2')
    expect(db.read({ operation: 'get', id: panel }).status).toBe(200)
    expect(db.health().instances).toBeLessThanOrEqual(4)
    expect(records(db).filter((record) => record.behavior === 'merge-prs' && record.kind === 'firing')).toHaveLength(1)
  })

  it.each(['panel', 'direct'] as const)('preserves a completed but unsettled %s and its lineage before settled work under pressure', (kind) => {
    const db = store({ maxInstances: 5 })
    db.capture(admission('unsettled', kind === 'direct'
      ? { behavior: 'merge-prs', source: 'poise:merge-prs', plannedSlots: [], slot: undefined } : {}))
    db.capture({ type: 'result', nativeId: 'unsettled', state: 'completed', activity: 'unknown', outcome: 'waiting' })
    if (kind === 'panel') { db.capture(admission('retry')); complete(db, 'retry') }
    const retained = records(db)
    expect(retained[0]).toMatchObject({ state: 'completed', activity: 'unknown' })
    clock += 1000
    db.capture(admission('settled', { admissionKey: 'settled' })); complete(db, 'settled')
    const settled = records(db).filter(record => !retained.some(prior => prior.id === record.id))
    clock += 1000
    db.capture(admission('incoming', { admissionKey: 'incoming' }))
    const current = records(db)
    expect(current.filter(record => retained.some(prior => prior.id === record.id))).toEqual(retained)
    expect(current.some(record => settled.some(prior => prior.id === record.id))).toBe(false)
    expect(current.filter(record => record.parentId !== null).every(record => current.some(parent => parent.id === record.parentId))).toBe(true)
    expect(db.health()).toMatchObject({ status: 'ok', dropped: 0, gaps: [] })
    expect(db.health().instances).toBeLessThanOrEqual(5)
  })

  it.each(['instances', 'bytes', 'age'] as const)('protects unresolved persisted evidence and parent links at the %s bound on reopen', (bound) => {
    const db = store()
    db.capture(admission('uncertain-direct', { admissionKey: 'uncertain-direct', behavior: 'merge-prs', source: 'poise:merge-prs', plannedSlots: [], slot: undefined }))
    db.capture({ type: 'result', nativeId: 'uncertain-direct', state: 'completed', activity: 'unknown', outcome: 'waiting' })
    db.capture(admission('held'))
    db.capture({ type: 'result', nativeId: 'held', state: 'held', activity: 'settled' })
    db.capture(admission('retry')); complete(db, 'retry')
    const retained = records(db)
    // A parent's selected slot can be completed/settled while an older child is nonterminal.
    expect(retained.find(record => record.behavior === 'review-new-prs' && record.kind === 'firing'))
      .toMatchObject({ state: 'completed', activity: 'settled' })
    db.capture(admission('settled', { admissionKey: 'settled' })); complete(db, 'settled')
    db.close()
    const legacy = new Database(db.path)
    let retainedBytes: number
    try {
      // Reproduce the state-only flags written by the previous implementation.
      legacy.exec(`UPDATE ledger_instances SET terminal = json_extract(payload,'$.state') IN ('completed','failed','superseded'),
        no_write = json_extract(payload,'$.behavior') = 'merge-prs' AND json_extract(payload,'$.outcome') = 'waiting'`)
      const rowBytes = legacy.prepare('SELECT bytes FROM ledger_instances WHERE id=?')
      retainedBytes = retained.reduce((sum, record) => sum + (rowBytes.get(record.id) as { bytes: number }).bytes, 0)
    } finally { legacy.close() }
    clock += 1001
    const reopened = store(bound === 'instances' ? { maxInstances: retained.length }
      : bound === 'bytes' ? { maxBytes: retainedBytes + 512 } : { retentionMs: 1000 }, db.path)
    expect(records(reopened)).toEqual(retained)
    expect(reopened.health()).toMatchObject({ status: 'ok', instances: retained.length, dropped: 0, gaps: [] })
  })

  it('makes a root eligible when its older nonterminal child settles without changing the panel summary', () => {
    const db = store({ maxInstances: 5 })
    db.capture(admission('active', { admissionKey: 'active' }))
    const active = records(db)
    db.capture(admission('held'))
    db.capture({ type: 'result', nativeId: 'held', state: 'held', activity: 'settled' })
    db.capture(admission('retry')); complete(db, 'retry')
    const root = records(db).find(record => record.kind === 'firing' && record.id !== active[0].id)!
    db.capture({ type: 'result', nativeId: 'held', state: 'failed', activity: 'settled' })
    expect(db.read({ operation: 'get', id: root.id }).body.record).toEqual(root)
    db.capture(admission('incoming', { admissionKey: 'incoming' }))
    expect(records(db).slice(0, 2)).toEqual(active)
    expect(db.read({ operation: 'get', id: root.id }).body.record).toEqual(root)
    expect(db.health()).toMatchObject({ status: 'ok', instances: 4, dropped: 0, gaps: [] })
  })

  it('retains a confirmed enqueue write ahead of waiting observations under pressure', () => {
    const db = store({ maxInstances: 4 })
    direct(db, 'enqueue-1', 'enqueued')
    direct(db, 'observe-1', 'waiting')
    direct(db, 'observe-2', 'waiting')
    const firings = records(db).filter((record) => record.behavior === 'merge-prs' && record.kind === 'firing')
    expect(firings.map((record) => record.outcome).sort()).toEqual(['enqueued', 'waiting'])
    expect(db.health().instances).toBeLessThanOrEqual(4)
  })

  it('accepts a queue entry reference on an enqueue result', () => {
    const db = store()
    db.capture(admission('enqueue-1', { admissionKey: 'enqueue-1', behavior: 'merge-prs', source: 'poise:merge-prs', plannedSlots: [], slot: undefined }))
    db.capture({ type: 'result', nativeId: 'enqueue-1', state: 'completed', activity: 'settled', outcome: 'enqueued',
      refs: [{ kind: 'queue', identity: 'MQE_1', availability: 'available' }], completedAt: stamp() })
    const root = records(db).find((record) => record.kind === 'firing')!
    const attempts = db.read({ operation: 'list', parent: root.id }).body.records!
    expect(attempts.at(-1)?.refs).toContainEqual({ kind: 'queue', identity: 'MQE_1', availability: 'available' })
  })

  it('caps old attempts without coalescing identities or deleting the latest slot attempt', () => {
    const db = store({ maxAttempts: 3 })
    for (let i = 0; i < 6; i++) { db.capture(admission('attempt-' + i)); complete(db, 'attempt-' + i) }
    const all = records(db)
    expect(all).toHaveLength(4)
    expect(all[0]).toMatchObject({ omittedAttempts: 3, state: 'completed' })
    expect(new Set(all.map((record) => record.id)).size).toBe(4)
  })

  it('archives settled attempts first and preserves unresolved evidence through overflow and restart', () => {
    const db = store({ maxAttempts: 3 })
    db.capture(admission('unsettled', { plannedSlots: ['primary', 'secondary'] }))
    db.capture({ type: 'result', nativeId: 'unsettled', state: 'unknown', activity: 'unknown' })
    db.capture(admission('settled')); complete(db, 'settled')
    db.capture(admission('secondary', { slot: 'secondary' })); complete(db, 'secondary')
    const before = records(db)
    const root = before[0]
    const unsettled = before.find(record => record.refs.some(ref => ref.identity === 'unsettled'))!
    const settled = before.find(record => record.refs.some(ref => ref.identity === 'settled'))!
    const secondary = before.find(record => record.refs.some(ref => ref.identity === 'secondary'))!
    db.capture(admission('incoming'))
    expect(db.read({ operation: 'get', id: unsettled.id }).body.record).toEqual(unsettled)
    expect(db.read({ operation: 'get', id: secondary.id }).body.record).toEqual(secondary)
    expect(db.read({ operation: 'get', id: settled.id }).body.record).toEqual(settled)
    expect(records(db)[0]).toMatchObject({ id: root.id, omittedAttempts: 1, activity: 'unknown' })
    expect(db.health()).toMatchObject({ status: 'ok', instances: 4, dropped: 0, gaps: [] })
    // With no redundant settled attempt left, the original unresolved
    // identity moves to the archive and can still receive its native result.
    db.capture(admission('overflow'))
    expect(db.read({ operation: 'get', id: unsettled.id }).body.record).toEqual(unsettled)
    expect(db.read({ operation: 'get', id: secondary.id }).body.record).toEqual(secondary)
    expect(records(db)[0]).toMatchObject({ id: root.id, omittedAttempts: 2, activity: 'unknown' })
    expect(db.read({ operation: 'list', parent: root.id }).body.records).toHaveLength(3)
    expect(db.health()).toMatchObject({ status: 'ok', instances: 4, dropped: 0, gaps: [] })
    db.close()
    const reopened = store({ maxAttempts: 3 }, db.path)
    const page = reopened.read({ operation: 'list', parent: root.id, archive: true, limit: 2 }).body
    expect(page.records).toEqual([unsettled, settled])
    expect(reopened.read({ operation: 'list', parent: root.id, cursor: page.nextCursor! }).status).toBe(400)
    expect(reopened.read({ operation: 'list', parent: root.id, archive: true, cursor: page.nextCursor! }).body.records).toHaveLength(3)
    complete(reopened, 'unsettled')
    expect(reopened.read({ operation: 'get', id: unsettled.id }).body.record)
      .toMatchObject({ state: 'completed', outcome: 'clean', completedAt: stamp() })
    expect(reopened.health()).toMatchObject({ instances: 4, dropped: 0, gaps: [] })
  })

  it('rolls back the live eviction when the review archive is unavailable for writing', () => {
    const db = store({ maxAttempts: 1 })
    db.capture(admission('first')); complete(db, 'first')
    const original = records(db)
    const archive = new Database(db.path + '.reviews')
    try {
      archive.exec('BEGIN IMMEDIATE')
      expect(() => db.capture(admission('next'))).toThrow(/database is locked/)
      expect(records(db)).toEqual(original)
      expect(db.health()).toMatchObject({ instances: 2, dropped: 0, gaps: [] })
    } finally { archive.close() }
    db.capture(admission('next'))
    expect(db.read({ operation: 'get', id: original[1].id }).body.record).toEqual(original[1])
    expect(db.read({ operation: 'list', parent: original[0].id, archive: true }).body.records).toHaveLength(2)
  })

  it('fails visibly when a paired review archive is missing', () => {
    const db = store({ maxAttempts: 1 })
    db.capture(admission('first')); complete(db, 'first')
    db.capture(admission('second'))
    db.close()
    rmSync(db.path + '.reviews')
    const reopened = store({ maxAttempts: 1 }, db.path)
    expect(reopened.health()).toMatchObject({ status: 'unavailable', unavailableReason: 'store_unavailable' })
    expect(existsSync(db.path + '.reviews')).toBe(false)
  })

  it('does not extend retention through heartbeats and keeps settled terminal evidence settled', () => {
    const db = store({ retentionMs: 1000 })
    db.capture(admission()); complete(db, 'claim-1')
    clock += 900
    db.capture({ type: 'heartbeat' })
    expect(records(db)[0].activity).toBe('settled')
    clock += 200
    db.capture({ type: 'heartbeat' })
    expect(records(db)).toEqual([])
    expect(db.health().gaps).toEqual([])
  })

  it('finds expired firings without reading the unresolved ones that outlive retention', () => {
    const db = store({ retentionMs: 1000 })
    db.capture(admission('unresolved', { admissionKey: 'unresolved' }))
    db.capture(admission('settled', { admissionKey: 'settled' })); complete(db, 'settled')
    clock += 1001
    const prepared = vi.spyOn(Database.prototype, 'prepare')
    db.capture({ type: 'heartbeat' })
    const sql = prepared.mock.calls.map(([sql]) => sql)
      .find((sql) => sql.startsWith('SELECT * FROM ledger_instances') && sql.includes('terminal=1 AND updated_at < ?'))
    prepared.mockRestore()
    expect(records(db).flatMap((record) => record.refs).map((ref) => ref.identity)).toEqual(['unresolved'])
    expect(sql).toBeDefined()
    const check = new Database(db.path, { readonly: true })
    try {
      // Every write runs this query. Production kept 1,327 unresolved firings
      // past retention, and reading them took most of each write.
      const plan = check.prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all(stamp())
      expect(plan.map((row) => row.detail)).toEqual(['SEARCH ledger_instances USING INDEX ledger_expiry (updated_at<?)'])
      expect(check.prepare("SELECT sql FROM sqlite_master WHERE name='ledger_expiry'").pluck().get())
        .toMatch(/WHERE parent_id IS NULL AND terminal=1$/)
    } finally { check.close() }
  })

  it('separates capture freshness from old source evidence without polling Caller', () => {
    const db = store()
    db.capture(admission())
    db.capture(caller('claim-1', { status: 'running', completedAt: null, action: null, outcome: null }))
    clock += 125_001
    expect(db.health().status).toBe('stale')
    db.capture({ type: 'heartbeat' })
    expect(db.health().status).toBe('ok')
    expect(db.health().callerObservedAt).not.toBe(db.health().observedAt)
    expect(records(db)[0]).toMatchObject({ state: 'running', activity: 'unknown' })
  })

  it('rejects oversized identities and excludes arbitrary extra content from retained payloads', () => {
    const db = store()
    const input = { ...admission(), prompt: 'must never enter storage', stderr: 'also forbidden' }
    db.capture(input)
    expect(JSON.stringify(records(db))).not.toContain('must never')
    const invalid = () => db.capture(admission('bad', { admissionKey: 'x'.repeat(1025) }))
    expect(invalid).toThrow(LedgerError)
    try { invalid(); expect.unreachable() } catch (error) { expect((error as LedgerError).status).toBe(400) }
    expect(db.health()).toMatchObject({ status: 'ok', dropped: 0 })
    expect(records(db)).toHaveLength(2)
  })

  it('fails contested writes immediately as retryable and keeps committed evidence', () => {
    const db = store()
    db.capture(admission())
    const blocking = new Database(db.path)
    blocking.pragma('busy_timeout = 0')
    blocking.exec('BEGIN EXCLUSIVE')
    try {
      const before = Date.now()
      const contended = () => db.capture(admission('blocked', { admissionKey: 'blocked' }))
      expect(contended).toThrow()
      try { contended(); expect.unreachable() } catch (error) { expect(error).not.toBeInstanceOf(LedgerError) }
      expect(Date.now() - before).toBeLessThan(200)
      expect(db.read({ operation: 'health' }).status).toBe(200)
    } finally { blocking.exec('ROLLBACK'); blocking.close() }
    expect(db.health().dropped).toBe(0)
    expect(records(db)).toHaveLength(2)
    const check = new Database(db.path, { readonly: true })
    try {
      expect(db.health()).toMatchObject({
        instances: (check.prepare('SELECT count(*) AS n FROM ledger_instances').get() as { n: number }).n,
        changes: (check.prepare('SELECT count(*) AS n FROM ledger_changes').get() as { n: number }).n,
      })
    } finally { check.close() }
  })

  it('fails sustained writes fast under a pinned external reader with no WAL or lingering journal', () => {
    const ceiling = 4 * 1024 * 1024
    const db = store({ maxPagesBytes: ceiling, maxInstances: 64, maxChanges: 128, maxBytes: 256 * 1024 })
    for (let i = 0; i < 8; i++) direct(db, 'seed-' + i)
    // Rollback journaling, not WAL: a pinned reader causes fail-fast capture
    // loss, never unbounded WAL growth.
    const mode = new Database(db.path, { readonly: true })
    try { expect(mode.pragma('journal_mode', { simple: true })).toBe('delete') } finally { mode.close() }
    expect(existsSync(db.path + '-wal')).toBe(false)
    // A pinned external reader holds a SHARED lock across sustained writes:
    // captures fail fast as retryable instead of waiting, leave no partial
    // rows, and leave no journal or WAL file lingering between attempts.
    const pinned = new Database(db.path)
    pinned.pragma('busy_timeout = 0')
    pinned.exec('BEGIN')
    pinned.prepare('SELECT * FROM ledger_instances').all()
    let failed = 0
    const startedAt = Date.now()
    try {
      for (let i = 0; i < 32; i++) {
        try { direct(db, 'pinned-' + i) } catch { failed++ }
        expect(existsSync(db.path + '-journal')).toBe(false)
        expect(existsSync(db.path + '-wal')).toBe(false)
      }
    } finally { pinned.exec('ROLLBACK'); pinned.close() }
    expect(failed).toBe(32)
    expect(Date.now() - startedAt).toBeLessThan(5000)
    expect(records(db)).toHaveLength(16)
    // Release the reader: sustained successful writes prune at the earliest
    // reached bound, and every commit deletes its transient journal.
    for (let i = 0; i < 60; i++) {
      direct(db, 'sustained-' + i)
      expect(existsSync(db.path + '-journal')).toBe(false)
    }
    expect(existsSync(db.path + '-wal')).toBe(false)
    expect(statSync(db.path).size).toBeLessThanOrEqual(ceiling)
    expect(db.health()).toMatchObject({ status: 'ok', dropped: 0, gaps: [] })
    expect(db.health().instances).toBeLessThanOrEqual(64)
    expect(db.health().changes).toBeLessThanOrEqual(128)
  })

  it('fails closed at the hard page ceiling while the main file stays within it', () => {
    const ceiling = 128 * 1024
    const db = store({ maxPagesBytes: ceiling, maxInstances: 100_000, maxChanges: 100_000, maxBytes: 64 * 1024 * 1024 })
    // Pruning caps stay far away so growth genuinely reaches the page
    // ceiling; writes then fail closed instead of growing the main file.
    let fulls = 0
    for (let i = 0; i < 200 && fulls < 50; i++) {
      try { direct(db, 'fill-' + i) } catch (error) { expect(String(error)).toMatch(/full/i); fulls++ }
    }
    expect(fulls).toBe(50)
    const check = new Database(db.path, { readonly: true })
    try {
      const pages = check.pragma('page_count', { simple: true }) as number
      const pageSize = check.pragma('page_size', { simple: true }) as number
      expect(pages * pageSize).toBeLessThanOrEqual(ceiling)
    } finally { check.close() }
    expect(statSync(db.path).size).toBeLessThanOrEqual(ceiling)
    expect(existsSync(db.path + '-journal')).toBe(false)
    expect(existsSync(db.path + '-wal')).toBe(false)
    expect(db.health().status).toBe('ok')
  })

  it('holds no database transaction across the HTTP send window', () => {
    const db = store()
    db.capture(admission())
    complete(db, 'claim-1')
    // Negative control: the exclusive probe below is sensitive to a
    // genuinely held read lock (an immediate write lock would coexist).
    const holder = new Database(db.path)
    holder.pragma('busy_timeout = 0')
    try {
      holder.exec('BEGIN')
      holder.prepare('SELECT * FROM ledger_instances').all()
      const probe = new Database(db.path)
      probe.pragma('busy_timeout = 0')
      try { expect(() => probe.exec('BEGIN EXCLUSIVE')).toThrow() } finally { probe.close() }
    } finally { holder.exec('ROLLBACK'); holder.close() }
    // The HTTP layer serializes the materialized reply only after the
    // worker's single short read transaction commits, so while the body is
    // still unsent a slow or disconnected client holds no database lock:
    // a second connection takes (and releases) the exclusive lock at once.
    const page = db.read({ operation: 'list', limit: 50 })
    expect(page.status).toBe(200)
    const text = JSON.stringify(page.body)
    expect(text.length).toBeGreaterThan(0)
    const external = new Database(db.path)
    external.pragma('busy_timeout = 0')
    try {
      external.exec('BEGIN EXCLUSIVE')
      external.exec('ROLLBACK')
    } finally { external.close() }
    expect(page.body.records).toHaveLength(2)
  })

  it('retains generation and identifiers on clean restart and exposes an unclean epoch', () => {
    const db = store()
    direct(db, 'done')
    const before = records(db)
    const generation = db.health().generation
    db.close()
    const reopened = store({}, db.path)
    expect(records(reopened).map((record) => record.id)).toEqual(before.map((record) => record.id))
    expect(reopened.health()).toMatchObject({ status: 'ok', generation })
    reopened.close()
    const journal = JSON.parse(readFileSync(db.path + '.coverage.json', 'utf8')) as { closed: boolean }
    journal.closed = false
    writeFileSync(db.path + '.coverage.json', JSON.stringify(journal))
    const unclean = store({}, db.path)
    expect(unclean.health()).toMatchObject({ status: 'incomplete', gaps: [expect.objectContaining({ reason: 'unclean_restart' })] })
  })

  it('exposes replacement of a previously covered store and starts a new coverage boundary', () => {
    const db = store()
    direct(db, 'before-replacement')
    const generation = db.health().generation
    const coverageStart = db.health().coverageStart
    db.close()
    rmSync(db.path)
    clock += 1000
    const replacement = store({}, db.path)
    expect(replacement.health().generation).not.toBe(generation)
    expect(replacement.health().coverageStart).not.toBe(coverageStart)
    expect(replacement.health()).toMatchObject({ status: 'incomplete', gaps: [expect.objectContaining({ reason: 'unavailable' })] })
  })

  it('rejects unsupported schema versions before adding or changing tables', () => {
    const db = store()
    db.close()
    const unsupported = new Database(db.path)
    unsupported.exec("DROP TABLE ledger_instances; DROP TABLE ledger_changes; UPDATE ledger_meta SET value='999' WHERE key='version'")
    unsupported.close()
    const rejected = store({}, db.path)
    expect(rejected.health().status).toBe('unavailable')
    const retained = new Database(db.path, { readonly: true })
    try {
      expect(retained.prepare("SELECT value FROM ledger_meta WHERE key='version'").get()).toEqual({ value: '999' })
      expect(retained.prepare("SELECT 1 FROM sqlite_master WHERE name='ledger_instances'").get()).toBeUndefined()
    } finally { retained.close() }
  })

  it('reopens the store after an outage and recovers to ok', () => {
    const root = mkdtempSync(join(tmpdir(), 'poise-ledger-reopen-'))
    roots.push(root)
    const path = join(root, 'behavior-ledger.db')
    mkdirSync(path)
    const db = store({}, path)
    expect(db.health()).toMatchObject({ status: 'unavailable', unavailableReason: 'store_unavailable' })
    expect(db.read({ operation: 'list' })).toMatchObject({ status: 503 })
    rmdirSync(path)
    clock += 1001
    expect(db.health()).toMatchObject({ status: 'ok', unavailableReason: null })
    expect(db.read({ operation: 'list', limit: 50 })).toMatchObject({ status: 200 })
  })

  it('keeps unavailable health readable when initialization cannot allocate its bounded store', () => {
    const db = store({ maxPagesBytes: 4096 })
    expect(db.read({ operation: 'health' })).toMatchObject({ status: 200,
      body: { health: { status: 'unavailable', unavailableReason: 'store_unavailable' } } })
    expect(db.read({ operation: 'list' })).toMatchObject({ status: 503, body: { error: 'ledger_unavailable' } })
  })

  it('applies private file permissions and bounds the independent coverage journal', () => {
    const db = store()
    db.capture(admission())
    for (let i = 0; i < 30; i++) db.loss()
    expect(statSync(db.path).mode & 0o777).toBe(0o600)
    expect(statSync(db.path + '.coverage.json').mode & 0o777).toBe(0o600)
    expect(statSync(db.path + '.coverage.json').size).toBeLessThanOrEqual(8192)
    expect(db.health().gaps.length).toBeLessThanOrEqual(16)
    expect(db.health().dropped).toBe(30)
  })
})
