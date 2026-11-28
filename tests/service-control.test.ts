import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ChatRuntime } from '../server/chat/runtime'
import type { SessionRecord } from '../server/chat/protocol'
import type { RequestAuthority } from '../server/http'
import { createCpuCapture } from '../server/production-cpu-profile'
import Database from 'better-sqlite3'
import { CURRENT_IMAGE_ID, OLD_IMAGE_ID, startHarness, workspaceHost } from '../gateway/tests/harness'
import { REPLACEMENT_DRAIN_MS } from '../gateway/src/orchestrator'

const observedBoot = vi.hoisted(() => ({ id: undefined as string | undefined }))
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync: (path: Parameters<typeof fs.readFileSync>[0], options?: Parameters<typeof fs.readFileSync>[1]) =>
      path === '/proc/sys/kernel/random/boot_id' && observedBoot.id !== undefined ? observedBoot.id : fs.readFileSync(path, options),
  }
})
const CURRENT_BOOT = '26bee00e-661f-44ff-9c2f-8921e261e710'
const PRIOR_BOOT = '701d593a-dbe7-40f0-aba5-860684c60507'
const priorEpoch = { boot: PRIOR_BOOT, init_start: '10', namespace_dev: 1, namespace_ino: 2 }
const priorProcess = { version: 2, pid: 123, start: '11', epoch: priorEpoch }
const priorBinding = { pid: 124, start: '12', namespace: 'pid:[2]', owner: { pid: 123, start: '11' },
  holder: { pid: 125, start: '13' }, epoch: { ...priorEpoch, namespace_dev: '1', namespace_ino: '2' } }
const priorController = { version: 1, instance: '1'.repeat(32) }
const priorControl = (callId: string, correlation: string) => ({ callId, correlation, token: '2'.repeat(32),
  address: { ...priorController, path: '/tmp/poise-native-test/control.sock', store: {} } })

let root = ''
let control: typeof import('../server/service/control')
let storage: typeof import('../server/chat/storage')
let background: typeof import('../server/release-background')
let callerCalls: typeof import('../server/service/caller-calls')

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'poise-service-control-'))
  vi.stubEnv('POISE_DB', join(root, 'cache.db'))
  vi.resetModules()
  storage = await import('../server/chat/storage')
  control = await import('../server/service/control')
  background = await import('../server/release-background')
  callerCalls = await import('../server/service/caller-calls')
})

afterAll(async () => {
  background.resumeReleaseBackground()
  ;(await import('../server/db')).closeDatabase()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function session(instance: string, openTurn: boolean): string {
  const id = randomUUID()
  const now = new Date().toISOString()
  storage.insertSession({
    id, agent: 'grok', repo: '', checkout: '/workspace', branch: { name: 'chat/x', origin: 'new', provisional: true },
    status: openTurn ? 'running' : 'idle', title: '', instance, createdAt: now, updatedAt: now,
  } as unknown as SessionRecord)
  if (openTurn) storage.setOpenTurn(id, randomUUID(), null)
  return id
}

function fakeRuntime(instance = `poise-production:${randomUUID()}`) {
  return {
    instance, busyNow: 0, workingNow: 0, heldNow: new Set<string>(),
    busy() { return this.busyNow }, working() { return this.workingNow },
    relayHeldSessions() { return this.heldNow },
    startDrain: vi.fn(), endDrain: vi.fn(), stopTurnsForDrain: vi.fn(async () => 0),
    setSwitchPending: vi.fn(), releaseSwitchWait: vi.fn(async () => {}),
    runningTurnSessions: vi.fn((): Array<{ sessionId: string, turnId: string }> => []),
    cancel: vi.fn(async (_sessionId: string) => ({ settled: true })),
    recordSwitchInterrupted: vi.fn(),
  }
}

class FakeTimer {
  timers = new Map<number, { delayMs: number, callback: () => void }>()
  private ids = 0
  setTimeout(callback: () => void, delayMs: number): number {
    this.timers.set(++this.ids, { delayMs, callback })
    return this.ids
  }
  clearTimeout(timer: unknown): void { this.timers.delete(timer as number) }
  fire(): void {
    const [id, timer] = [...this.timers.entries()][0]
    this.timers.delete(id)
    timer.callback()
  }
  fireDelay(delayMs: number): void {
    const entry = [...this.timers.entries()].find(([_, timer]) => timer.delayMs === delayMs)
    if (!entry) throw new Error(`no timer with delay ${delayMs}`)
    this.timers.delete(entry[0])
    entry[1].callback()
  }
}

function serviceOf(runtime = fakeRuntime(), timer = new FakeTimer(), log = vi.fn()) {
  return { runtime, timer, log, service: new control.ServiceControl(runtime as unknown as ChatRuntime, { drainTimeoutSeconds: 1800, timer, log }) }
}

function response() {
  const res = { statusCode: 0, body: '', headers: {} as Record<string, string>,
    setHeader(name: string, value: string) { res.headers[name] = value },
    end(body: string) { res.body = body } }
  return res
}

function call(method: string, path: string, authority: RequestAuthority, service: InstanceType<typeof control.ServiceControl>) {
  const res = response()
  const req = Object.assign(Readable.from([]), { method, headers: {} }) as unknown as IncomingMessage
  control.handleServiceApi(req, res as unknown as ServerResponse, path, authority, service)
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, allow: res.headers.Allow }
}

describe('service health', () => {
  it('keeps earlier-boot cleanup held when the Caller store lacks identity columns', async () => {
    const { service } = serviceOf()
    const records = join(root, 'legacy-cleanup-schema')
    await mkdir(records, { recursive: true })
    const database = new Database(join(records, 'calls.sqlite3'))
    database.exec('create table calls (id text, status text, pid integer, runner text, source text, resources_settled_at real, resource_cleanup text, resource_ownership text, correlation_id text)')
    const id = 'd'.repeat(32)
    const ownership = { version: 2, namespace: { callId: id, correlation: 'old', state: 'active', binding: priorBinding, controller: priorController } }
    database.prepare('insert into calls values (?,?,?,?,?,?,?,?,?)').run(id, 'failed', 123, null, 'poise:behavior-chain', null,
      JSON.stringify({ failures: 1 }), JSON.stringify(ownership), 'old')
    observedBoot.id = CURRENT_BOOT
    vi.stubEnv('AGENT_INTERFACE_DATA_DIR', records)
    vi.stubEnv('POISE_MODE', 'service')
    try {
      expect(service.health().nativeCleanupHold).toEqual({ callId: id, reason: null })
      ownership.namespace.state = 'settled'
      database.prepare('update calls set resource_ownership=? where id=?').run(JSON.stringify({ ...ownership,
        process_pending: false, namespace: { ...ownership.namespace, settled_at: 1 } }), id)
      expect(service.health().nativeCleanupHold).toEqual({ callId: id, reason: null, retainedCalls: 1 })
    } finally {
      observedBoot.id = undefined
      vi.stubEnv('AGENT_INTERFACE_DATA_DIR', '')
      vi.stubEnv('POISE_MODE', undefined)
      service.reset()
      database.close()
    }
  })

  it.each(['settled namespace', 'earlier boot'])('drains live Calls and replaces the workspace with retained cleanup (%s)', async (example) => {
    const h = await startHarness()
    const records = join(root, `replacement-${example}`)
    await mkdir(records)
    const database = new Database(join(records, 'calls.sqlite3'))
    database.exec('create table calls (id text, status text, pid integer, runner text, source text, resources_settled_at real, resource_cleanup text, resource_ownership text, correlation_id text, process_identity text, namespace_control text)')
    const insert = database.prepare('insert into calls (id,status,pid,runner,source,resources_settled_at,resource_cleanup,resource_ownership,correlation_id) values (?,?,?,?,?,?,?,?,?)')
    const a = 'a'.repeat(32), b = 'b'.repeat(32), cleanup = 'c'.repeat(32)
    for (const id of [a, b]) insert.run(id, 'running', process.pid, null, 'poise:behavior-chain', null, null, null, id)
    const namespace = example === 'earlier boot'
      ? { state: 'active', binding: priorBinding, controller: priorController }
      : { state: 'settled', settled_at: 1 }
    const ownership = { version: 2, namespace: { ...namespace, callId: cleanup, correlation: cleanup },
      ...(namespace.state === 'settled' && { process_pending: false }) }
    insert.run(cleanup, 'failed', null, null, 'poise:behavior-chain', null,
      JSON.stringify({ failures: 1, last_error: 'original cleanup handle unavailable' }),
      JSON.stringify(ownership), cleanup)
    if (example === 'earlier boot') database.prepare('update calls set pid=?, process_identity=?, namespace_control=? where id=?')
      .run(priorProcess.pid, JSON.stringify(priorProcess), JSON.stringify(priorControl(cleanup, cleanup)), cleanup)
    observedBoot.id = CURRENT_BOOT
    const cleanupReceipt = database.prepare('select * from calls where id=?').get(cleanup)
    vi.stubEnv('AGENT_INTERFACE_DATA_DIR', records)
    vi.stubEnv('POISE_MODE', 'service')
    const runtime = fakeRuntime()
    const timer = new FakeTimer()
    let now = Date.now(), synced = false, reconciled = false
    const recovery = () => !synced ? 'datastore refresh' : !reconciled ? 'journal settlement' : null
    let service = new control.ServiceControl(runtime as unknown as ChatRuntime, {
      drainTimeoutSeconds: 5400, timer, now: () => now, replacementRecovery: recovery,
      release: { name: 'old-release', base: 'old-base' },
    })
    try {
      h.workspace.reachable = false
      h.docker.onStart = () => { h.workspace.reachable = true }
      const { workspaceCookie } = await h.openWorkspace('Alice')
      await h.request({ host: workspaceHost('alice'), path: '/', headers: { cookie: workspaceCookie } })
      await h.orchestrator.startInProgress('alice')
      const original = h.docker.containers.get('poise-ws-alice')!
      original.imageId = OLD_IMAGE_ID
      h.docker.imageLabels.set(CURRENT_IMAGE_ID, { 'poise.release': 'pending-release', 'poise.base': 'new-base' })
      h.workspace.onServiceRequest = request => {
        if (request.url === '/api/service/health' && service.draining) {
          now += REPLACEMENT_DRAIN_MS + 1
          h.advance(REPLACEMENT_DRAIN_MS + 1)
        }
        const body = JSON.parse(request.body || '{}') as { replacement?: string | boolean }
        const health = request.url === '/api/service/drain' ? service.drain(String(body.replacement))
          : request.url === '/api/service/resume' ? service.resume(body.replacement === true) : service.health()
        delete h.workspace.health.nativeWorkBlocker
        delete h.workspace.health.nativeCleanupHold
        Object.assign(h.workspace.health, health)
        h.workspace.drainApplies = health.draining
      }
      await h.orchestrator.upgradePass()
      expect(h.docker.containers.get(original.name)?.id).toBe(original.id)
      expect(service.health()).toMatchObject({ draining: false, runningCallerCalls: 2, unsettledNativeCalls: 3,
        nativeWorkBlocker: { callId: a }, replacement: { target: 'pending-release', waitingOn: 'datastore refresh' } })
      expect(background.releaseBackgroundPaused()).toBe(false)
      expect(background.releaseReplacementPending()).toBe(true)
      expect(service.admitLaunch('POST', '/api/pr-review')).toBe('draining')
      expect(h.logs.find(entry => entry.event === 'workspace.drain.timeout')).toMatchObject({
        timeoutSeconds: 120, callId: a, release: 'pending-release', blocker: expect.stringContaining('original completion'),
      })
      expect(h.logs.some(entry => entry.event === 'workspace.upgrade.finished')).toBe(false)
      // A finishes while the overlapping B outlasts another attempt.
      database.prepare("update calls set status='completed', resources_settled_at=1 where id=?").run(a)
      expect(service.drain('pending-release')).toMatchObject({ draining: false, replacement: { waitingOn: 'datastore refresh' } })
      synced = true
      expect(service.drain('pending-release')).toMatchObject({ draining: false, replacement: { waitingOn: 'journal settlement' } })
      reconciled = true
      await h.orchestrator.upgradePass()
      expect(service.health()).toMatchObject({ draining: false, runningCallerCalls: 1, nativeWorkBlocker: { callId: b } })
      expect(h.docker.containers.get(original.name)?.id).toBe(original.id)
      for (let candidate = 0; candidate < 4; candidate++) expect(service.admitLaunch('POST', '/api/pr-review')).toBe('draining')
      database.prepare("update calls set status='completed', resources_settled_at=2 where id=?").run(b)
      h.docker.onStart = name => {
        if (name !== original.name) return
        service.reset()
        service = new control.ServiceControl(fakeRuntime() as unknown as ChatRuntime, {
          drainTimeoutSeconds: 5400, timer, release: { name: 'pending-release', base: 'new-base' },
        })
      }
      await h.orchestrator.upgradePass()
      expect(h.docker.containers.get(original.name)).toMatchObject({ imageId: CURRENT_IMAGE_ID, running: true })
      expect(h.docker.containers.get(original.name)?.id).not.toBe(original.id)
      expect(service.health()).toMatchObject({ release: 'pending-release', unsettledNativeCalls: 1 })
      expect(database.prepare('select * from calls where id=?').get(cleanup)).toEqual(cleanupReceipt)
      expect(database.prepare('select count(*) as count from calls').get()).toEqual({ count: 3 })
      expect(h.docker.calls.filter(call => call.method === 'POST' && call.path.endsWith('/stop'))).toHaveLength(1)
      expect(h.logs.filter(entry => entry.event === 'workspace.upgrade.finished')).toHaveLength(1)
    } finally {
      observedBoot.id = undefined
      service.reset(); database.close(); vi.stubEnv('AGENT_INTERFACE_DATA_DIR', undefined); vi.stubEnv('POISE_MODE', undefined); await h.close()
    }
  })

  it('expires the actual replacement pause despite renewals and a lost gateway, then releases its admission fence', () => {
    const runtime = fakeRuntime(), timer = new FakeTimer(), log = vi.fn()
    let now = 0
    const service = new control.ServiceControl(runtime as unknown as ChatRuntime, {
      drainTimeoutSeconds: 5400, timer, log, now: () => now, replacementRecovery: () => 'datastore refresh',
    })
    try {
      service.drain('pending-release')
      now = 60_000
      service.drain('pending-release')
      expect([...timer.timers.values()].map(entry => entry.delayMs)).toContain(control.REPLACEMENT_PAUSE_MS - now)
      timer.fireDelay(control.REPLACEMENT_PAUSE_MS - now)
      expect(service.health()).toMatchObject({ draining: false, replacement: { waitingOn: 'datastore refresh' } })
      expect(background.releaseBackgroundPaused()).toBe(false)
      expect(runtime.stopTurnsForDrain).not.toHaveBeenCalled()
      expect(service.drain('pending-release').draining).toBe(false)
      timer.fireDelay(control.REPLACEMENT_ADMISSION_MS)
      expect(service.health().replacement).toBeNull()
      expect(background.releaseReplacementPending()).toBe(false)
      expect(runtime.releaseSwitchWait).toHaveBeenCalled()
      expect(service.admitLaunch('POST', '/api/pr-review')).toBeTypeOf('function')
    } finally { service.reset() }
  })

  it('bounds an over-cap environment allowlist in the health echo', () => {
    const { service } = serviceOf()
    vi.stubEnv('POISE_MODE', undefined)
    vi.stubEnv('POISE_REPAIR_EXHAUSTION_REPOSITORIES', `${'a/b,'.repeat(20000)}a/b`)
    try {
      const health = service.health()
      expect(Buffer.byteLength(health.repairExhaustionRepositories)).toBeLessThanOrEqual(8192)
      expect(Buffer.byteLength(JSON.stringify(health))).toBeLessThan(64 * 1024)
    } finally {
      vi.stubEnv('POISE_REPAIR_EXHAUSTION_REPOSITORIES', undefined)
    }
  })
  it('retains pending native cleanup through drain until its durable release and claim retirement', async () => {
    const { service, runtime, timer } = serviceOf()
    const records = join(root, 'native-cleanup-records')
    await mkdir(records, { recursive: true })
    const database = new Database(join(records, 'calls.sqlite3'))
    database.exec('create table calls (id text, status text, pid integer, runner text, source text, resources_settled_at real, resource_cleanup text, resource_ownership text, correlation_id text, process_identity text, namespace_control text)')
    const insert = database.prepare('insert into calls (id,status,pid,runner,source,resources_settled_at,resource_cleanup,resource_ownership,correlation_id) values (?,?,?,?,?,?,?,?,?)')
    const heldId = 'a'.repeat(32)
    const claim = { token: 'private-cleanup-token', failures: 2, last_error: 'Original handle missing: Bearer sample-credential' }
    insert.run(heldId, 'failed', null, null, 'poise:behavior-chain', null, JSON.stringify(claim), null, 'review-1')
    insert.run('fenced', 'superseded', null, null, 'poise:behavior-chain', 1, null, null, null)
    insert.run('chat', 'failed', null, 'external', 'poise:chat', null, null, null, null)
    vi.stubEnv('AGENT_INTERFACE_DATA_DIR', records)
    vi.stubEnv('POISE_MODE', 'service')
    try {
      const hold = { callId: heldId, reason: 'Original handle missing: [redacted credential]' }
      expect(service.health()).toMatchObject({ runningCallerCalls: 0, unsettledNativeCalls: 1, nativeCleanupHold: hold, backgroundWork: 1, idle: false })
      expect(JSON.stringify(service.health())).not.toContain(claim.token)
      expect(service.drain()).toMatchObject({ draining: true, unsettledNativeCalls: 1, backgroundWork: 1, idle: false })
      const readHeld = database.prepare('select * from calls where id=?')
      const original = readHeld.get(heldId)
      for (const repositories of ['acme/repo', '']) {
        const body = JSON.stringify({ repairExhaustionRepositories: repositories })
        const req = Object.assign(Readable.from([body]), { method: 'POST', headers: { 'content-type': 'application/json' } }) as unknown as IncomingMessage
        const res = response()
        await control.handleServiceApi(req, res as unknown as ServerResponse, '/api/service/config', { kind: 'gateway', scope: 'admin' }, service)
        expect(res.statusCode).toBe(200)
        expect(service.health()).toMatchObject({ repairExhaustionRepositories: repositories, draining: true, unsettledNativeCalls: 1, idle: false })
        expect(readHeld.get(heldId)).toEqual(original)
      }
      const setOwnership = database.prepare('update calls set resource_ownership=? where id=?')
      const namespace = { state: 'settled', callId: heldId, correlation: 'review-1', settled_at: 1 }
      const sessionId = session(runtime.instance, true)
      observedBoot.id = CURRENT_BOOT
      for (const boot of [CURRENT_BOOT, 'unknown', undefined]) {
        setOwnership.run(JSON.stringify({ version: 2, namespace: {
          ...namespace, state: 'active', binding: { epoch: { boot } },
        } }), heldId)
        expect(service.health().nativeCleanupHold).toEqual(hold)
      }
      const priorBoot = { version: 2, namespace: { ...namespace, state: 'active', binding: priorBinding, controller: priorController } }
      setOwnership.run(JSON.stringify({ ...priorBoot, namespace: { ...priorBoot.namespace, correlation: 'different-call' } }), heldId)
      expect(service.health().nativeCleanupHold).toEqual(hold)
      setOwnership.run(JSON.stringify(priorBoot), heldId)
      // A plausible boot value alone is not a registered Caller identity.
      expect(service.health().nativeCleanupHold).toEqual(hold)
      database.prepare('update calls set pid=?, process_identity=? where id=?').run(priorProcess.pid, JSON.stringify(priorProcess), heldId)
      const setControl = database.prepare('update calls set namespace_control=? where id=?')
      for (const invalid of [null, '{}', '{', JSON.stringify(priorControl('f'.repeat(32), 'review-1')),
        JSON.stringify(priorControl(heldId, 'other')), JSON.stringify({ ...priorControl(heldId, 'review-1'), token: 'invalid' }),
        JSON.stringify({ ...priorControl(heldId, 'review-1'), address: { ...priorController, instance: '3'.repeat(32) } }),
        JSON.stringify({ ...priorControl(heldId, 'review-1'), address: { ...priorController, path: '/tmp/other', store: {} } }),
        JSON.stringify({ ...priorControl(heldId, 'review-1'), address: { ...priorController, path: '/tmp/poise-native-x' } })]) {
        setControl.run(invalid, heldId)
        expect(service.health().nativeCleanupHold).toEqual(hold)
      }
      setControl.run(JSON.stringify(priorControl(heldId, 'review-1')), heldId)
      setControl.run(JSON.stringify({ ...priorControl(heldId, 'review-1'), address: {
        ...priorControl(heldId, 'review-1').address, path: '/tmp/poise-native-custom/nested.sock',
      } }), heldId)
      expect(service.health().nativeCleanupHold).toEqual({ ...hold, retainedCalls: 1 })
      setControl.run(JSON.stringify(priorControl(heldId, 'review-1')), heldId)
      const setIdentity = database.prepare('update calls set process_identity=? where id=?')
      for (const invalid of [null, '{}', '{', JSON.stringify({ ...priorProcess, pid: 999 }),
        JSON.stringify({ ...priorProcess, start: '99' }),
        JSON.stringify({ ...priorProcess, oversized: 'x'.repeat(64 * 1024) }),
        JSON.stringify({ ...priorProcess, epoch: { ...priorEpoch, boot: CURRENT_BOOT } }),
        JSON.stringify({ ...priorProcess, epoch: { ...priorEpoch, namespace_ino: 3 } })]) {
        setIdentity.run(invalid, heldId)
        expect(service.health().nativeCleanupHold).toEqual(hold)
      }
      setIdentity.run(JSON.stringify(priorProcess), heldId)
      setIdentity.run(JSON.stringify({ ...priorProcess, version: 1 }), heldId)
      expect(service.health().nativeCleanupHold).toEqual({ ...hold, retainedCalls: 1 })
      setIdentity.run(JSON.stringify(priorProcess), heldId)
      for (const invalid of [
        { ...priorBinding, owner: { ...priorBinding.owner, pid: 999 } },
        { ...priorBinding, owner: { ...priorBinding.owner, start: '99' } },
        { ...priorBinding, holder: null },
        { ...priorBinding, pid: null },
        { ...priorBinding, namespace: '' },
        { ...priorBinding, epoch: { ...priorBinding.epoch, namespace_ino: '3' } },
        { ...priorBinding, epoch: { boot: PRIOR_BOOT } },
      ]) {
        setOwnership.run(JSON.stringify({ ...priorBoot, namespace: { ...priorBoot.namespace, binding: invalid } }), heldId)
        expect(service.health().nativeCleanupHold).toEqual(hold)
      }
      // A terminal row can coexist with a live writer. A mismatched old boot
      // must never let replacement interrupt this workspace's process.
      expect(() => process.kill(process.pid, 0)).not.toThrow()
      database.prepare('update calls set pid=?, process_identity=? where id=?').run(process.pid,
        JSON.stringify({ ...priorProcess, pid: process.pid, epoch: { ...priorEpoch, boot: CURRENT_BOOT } }), heldId)
      setOwnership.run(JSON.stringify({ ...priorBoot, namespace: { ...priorBoot.namespace,
        binding: { ...priorBinding, owner: { pid: process.pid, start: priorProcess.start } } } }), heldId)
      expect(service.health().nativeCleanupHold).toEqual(hold)
      database.prepare('update calls set pid=?, process_identity=? where id=?').run(priorProcess.pid, JSON.stringify(priorProcess), heldId)
      setOwnership.run(JSON.stringify(priorBoot), heldId)
      observedBoot.id = ''
      expect(service.health().nativeCleanupHold).toEqual(hold)
      observedBoot.id = CURRENT_BOOT
      expect(service.health().nativeCleanupHold).toEqual({ ...hold, retainedCalls: 1 })
      setOwnership.run(JSON.stringify({ version: 2, process_pending: true, namespace }), heldId)
      expect(service.health().nativeCleanupHold).toEqual(hold)
      setOwnership.run(JSON.stringify({ version: 2, process_pending: false, namespace }), heldId)
      const unsettled = readHeld.get(heldId)
      const retainedHold = { ...hold, retainedCalls: 1 }
      expect(service.health()).toMatchObject({ unsettledNativeCalls: 1, nativeCleanupHold: retainedHold, backgroundWork: 1, idle: false })
      expect(readHeld.get(heldId)).toEqual(unsettled)
      timer.fireDelay(control.DRAIN_TURN_DEADLINE_MS)
      expect(runtime.stopTurnsForDrain).not.toHaveBeenCalled()
      service.resume()
      for (let request = 0; request < 2; request++) {
        expect(service.drain()).toMatchObject({ activeChatTurns: 1, draining: true, nativeCleanupHold: retainedHold })
        expect([...timer.timers.values()].map(entry => entry.delayMs)).toEqual([(1800 + 300) * 1000])
      }

      const otherId = 'b'.repeat(32)
      insert.run(otherId, 'failed', null, null, 'poise:behavior-chain', null, JSON.stringify(claim), null, 'review-2')
      expect(service.health()).toMatchObject({ unsettledNativeCalls: 2, nativeCleanupHold: { ...hold, callId: otherId } })
      expect(service.health().nativeCleanupHold?.retainedCalls).toBeUndefined()
      setOwnership.run(JSON.stringify({ version: 2, process_pending: false,
        namespace: { ...namespace, callId: otherId, correlation: 'review-2' } }), otherId)
      expect(service.health()).toMatchObject({ unsettledNativeCalls: 2, nativeCleanupHold: { ...hold, retainedCalls: 2 } })
      database.prepare('delete from calls where id=?').run(otherId)

      database.prepare('update calls set resources_settled_at=1 where id=?').run(heldId)
      expect(service.health()).toMatchObject({ unsettledNativeCalls: 1, nativeCleanupHold: retainedHold, backgroundWork: 1, idle: false })
      database.prepare('update calls set resource_cleanup=null where id=?').run(heldId)
      storage.setOpenTurn(sessionId, null, null)
      expect(service.health()).toMatchObject({ unsettledNativeCalls: 0, backgroundWork: 0, idle: true, draining: true })
      expect(service.health().nativeCleanupHold).toBeUndefined()
    } finally {
      observedBoot.id = undefined
      service.resume()
      vi.stubEnv('AGENT_INTERFACE_DATA_DIR', '')
      vi.stubEnv('POISE_MODE', undefined)
      database.close()
    }
  })

  it('counts this workspace\'s open Chat turns and Caller calls', async () => {
    const runtime = fakeRuntime()
    session(runtime.instance, true)
    session(runtime.instance, false)
    session('poise-dev:another-database', true)
    const { service } = serviceOf(runtime)
    expect(service.health()).toEqual({ ok: true, mode: 'service', version: null, activeChatTurns: 1, runningCallerCalls: 0, unsettledNativeCalls: 0, backgroundWork: 0, idle: false, draining: false, release: null, switching: null, repairExhaustionRepositories: '', eventLoop: { p50Ms: expect.any(Number), p99Ms: expect.any(Number), maxMs: expect.any(Number), meanMs: expect.any(Number), samples: expect.any(Number), windowStartedAt: expect.any(String) }, desiredRelease: null, installedRelease: null, pendingSince: null, switchWaitingOn: null, replacement: null })

    let finish!: () => void
    const debate = callerCalls.countDebate(() => new Promise<void>((resolve) => { finish = resolve }))
    expect(service.health().runningCallerCalls).toBe(1)
    finish()
    await debate
    expect(service.health().runningCallerCalls).toBe(0)
    await expect(callerCalls.countDebate(async () => { throw new Error('debate failed') })).rejects.toThrow('debate failed')
    expect(service.health().runningCallerCalls).toBe(0)
  })

  it('counts every other piece of work a restart would cut, and is idle only when all are done', () => {
    const { runtime, service } = serviceOf()
    expect(service.health()).toMatchObject({ backgroundWork: 0, idle: true })
    runtime.busyNow = 2
    expect(service.health()).toMatchObject({ backgroundWork: 2, idle: false })
    runtime.busyNow = 0
    const tick = background.trackReleaseBackground()
    expect(service.health()).toMatchObject({ backgroundWork: 1, idle: false })
    tick()
    const launch = service.admitLaunch('POST', '/api/pr-review')
    if (typeof launch !== 'function') throw new Error('the launch was not admitted')
    expect(service.health()).toMatchObject({ backgroundWork: 1, idle: false })
    launch()
    launch()
    expect(service.health()).toMatchObject({ backgroundWork: 0, idle: true })
  })

  it('is never idle while Caller\'s records cannot be read, since an earlier server\'s calls may still run', async () => {
    const { service } = serviceOf()
    const records = join(root, 'caller-records')
    await mkdir(records, { recursive: true })
    await writeFile(join(records, 'calls.sqlite3'), 'not a database')
    vi.stubEnv('AGENT_INTERFACE_DATA_DIR', records)
    try {
      expect(service.health()).toMatchObject({ runningCallerCalls: 0, unsettledNativeCalls: null, idle: false })
    } finally {
      vi.stubEnv('AGENT_INTERFACE_DATA_DIR', '')
    }
    expect(service.health()).toMatchObject({ idle: true })
  })
})

describe('service drain', () => {
  it('drains with the release drain and lifts it again', () => {
    const { runtime, service } = serviceOf()
    expect(service.drain()).toMatchObject({ draining: true })
    expect(runtime.startDrain).toHaveBeenCalledWith('service')
    expect(background.releaseBackgroundPaused()).toBe(true)
    expect(service.resume()).toMatchObject({ draining: false })
    expect(runtime.endDrain).toHaveBeenCalledTimes(1)
    expect(background.releaseBackgroundPaused()).toBe(false)
  })

  it('refuses browser launches while draining and counts an admitted one until it is released', () => {
    const { service } = serviceOf()
    const launches = ['/api/pr-review', '/api/agent-replay', '/api/chat-content', '/api/debate', '/api/models/refresh']
    const admitted = launches.map((path) => service.admitLaunch('POST', path))
    expect(admitted.every((launch) => typeof launch === 'function')).toBe(true)
    // A launch that passed the gate before the drain still counts after it.
    const health = service.drain()
    expect(health).toMatchObject({ backgroundWork: launches.length, idle: false, draining: true })
    for (const path of launches) expect(service.admitLaunch('POST', path), path).toBe('draining')
    for (const [method, path] of [['GET', '/api/chat'], ['POST', '/api/chat'], ['POST', '/api/settings'], ['POST', '/api/agent-stop'], ['POST', '/api/chat-attachment'], ['PUT', '/api/editor/doc/x']]) {
      expect(service.admitLaunch(method, path), `${method} ${path}`).toBeNull()
    }
    for (const release of admitted) (release as () => void)()
    expect(service.health()).toMatchObject({ backgroundWork: 0, idle: true, draining: true })
    service.resume()
    expect(typeof service.admitLaunch('POST', '/api/pr-review')).toBe('function')
  })

  it('lapses POISE_DRAIN_TIMEOUT plus five minutes after the last drain call', () => {
    const { runtime, timer, log, service } = serviceOf()
    service.drain()
    expect([...timer.timers.values()].map((entry) => entry.delayMs)).toEqual([(1800 + 300) * 1000, control.DRAIN_TURN_DEADLINE_MS])
    // The gateway renews the drain by calling it again while it waits.
    service.drain()
    expect(timer.timers.size).toBe(2)
    timer.fireDelay((1800 + 300) * 1000)
    expect(service.draining).toBe(false)
    expect(runtime.endDrain).toHaveBeenCalledTimes(1)
    expect(background.releaseBackgroundPaused()).toBe(false)
    expect(log).toHaveBeenCalledWith('[service] the drain lapsed: no drain call renewed it within 2100 s, so new work is admitted again')
  })

  it('holds the replacement pause when the first replacement arrives during an ordinary drain', () => {
    const timer = new FakeTimer()
    let now = 1_800_000_000_000
    const service = new control.ServiceControl(fakeRuntime() as unknown as ChatRuntime,
      { drainTimeoutSeconds: 1800, timer, log: vi.fn(), now: () => now })
    service.drain()
    expect(service.draining).toBe(true)
    const health = service.drain('new-image')
    expect(health.draining).toBe(true)
    // The replacement pause ceiling must arm, not an immediate release.
    const delays = [...timer.timers.values()].map((entry) => entry.delayMs)
    expect(delays).toContain(control.REPLACEMENT_PAUSE_MS)
    expect(delays).not.toContain(0)
    timer.fireDelay(control.REPLACEMENT_PAUSE_MS)
    expect(service.draining).toBe(false)
  })

  it('disarms the ordinary Chat-turn deadline when replacement starts during an ordinary drain', () => {
    const runtime = fakeRuntime(), timer = new FakeTimer()
    const service = new control.ServiceControl(runtime as unknown as ChatRuntime,
      { drainTimeoutSeconds: 1800, timer, log: vi.fn(), now: () => 1_800_000_000_000 })
    try {
      service.drain()
      expect(service.draining).toBe(true)
      service.drain('new-image')
      expect(service.draining).toBe(true)
      // Only the replacement admission fence remains at the 30-minute delay; the ordinary deadline is gone.
      // Pre-fix this fires the stale deadline and stops a live turn during cooperative replacement.
      timer.fireDelay(control.REPLACEMENT_ADMISSION_MS)
      expect(runtime.stopTurnsForDrain).not.toHaveBeenCalled()
      expect(service.health().replacement).toBeNull()
      expect(service.draining).toBe(false)
    } finally { service.reset() }
  })

  it('holds replacement admission across serial passes of busy outdated workspaces', () => {
    // Five 120-second attempts plus the five-minute retry interval must fit within the fence,
    // or the first workspace's fence expires before its retry and new long Calls starve replacement.
    expect(control.REPLACEMENT_ADMISSION_MS).toBeGreaterThan(5 * REPLACEMENT_DRAIN_MS + 5 * 60_000)
  })

  it('stops Chat turns that hold the drain past the turn deadline, once per drain', () => {
    const { runtime, timer, log, service } = serviceOf()
    service.drain()
    // The gateway's renewals renew the lapse, never the turn deadline.
    service.drain()
    service.drain()
    expect([...timer.timers.values()].filter((entry) => entry.delayMs === control.DRAIN_TURN_DEADLINE_MS)).toHaveLength(1)
    timer.fireDelay(control.DRAIN_TURN_DEADLINE_MS)
    expect(runtime.stopTurnsForDrain).toHaveBeenCalledTimes(1)
    expect(runtime.stopTurnsForDrain).toHaveBeenCalledWith(control.DRAIN_TURN_STOPPED)
    expect(log).toHaveBeenCalledWith('[service] the drain reached the Chat-turn deadline; turns still running are stopped for the update')
    // The drain stays on: idle follows once the stopped turns settle.
    expect(service.draining).toBe(true)
  })

  it('drops the turn deadline when the drain is lifted, lapses, or the runtime stops', () => {
    const { runtime, timer, service } = serviceOf()
    service.drain()
    service.resume()
    expect(timer.timers.size).toBe(0)
    service.drain()
    service.reset()
    expect(timer.timers.size).toBe(0)
    service.drain()
    timer.fireDelay((1800 + 300) * 1000)
    expect(timer.timers.size).toBe(0)
    expect(runtime.stopTurnsForDrain).not.toHaveBeenCalled()
  })

  it('stops the lapse when the drain is lifted or the runtime stops', () => {
    const { timer, service } = serviceOf()
    service.drain()
    service.resume()
    expect(timer.timers.size).toBe(0)
    service.drain()
    service.reset()
    expect(timer.timers.size).toBe(0)
    expect(service.draining).toBe(false)
    expect(background.releaseBackgroundPaused()).toBe(false)
  })
})

describe('service endpoints', () => {
  it('answer loopback and the gateway\'s admin scope', () => {
    const { service } = serviceOf()
    expect(call('GET', '/api/service/health', { kind: 'local' }, service)).toMatchObject({ status: 200, body: { ok: true, mode: 'service', draining: false } })
    expect(call('POST', '/api/service/drain', { kind: 'gateway', scope: 'admin' }, service)).toMatchObject({ status: 200, body: { draining: true } })
    expect(call('GET', '/api/service/health', { kind: 'gateway', scope: 'admin' }, service)).toMatchObject({ status: 200, body: { draining: true } })
    expect(call('POST', '/api/service/resume', { kind: 'local' }, service)).toMatchObject({ status: 200, body: { draining: false } })
  })

  it('let the owner\'s browser lift a drain, and nothing more', () => {
    const { service } = serviceOf()
    service.drain()
    expect(call('POST', '/api/service/resume', { kind: 'gateway', scope: 'browser' }, service)).toMatchObject({ status: 200, body: { draining: false } })
    for (const [method, path] of [['GET', '/api/service/health'], ['POST', '/api/service/drain'], ['GET', '/api/service/unknown']]) {
      expect(() => call(method, path, { kind: 'gateway', scope: 'browser' }, service), path).toThrow(expect.objectContaining({ statusCode: 403 }))
    }
    for (const path of ['/api/service/health', '/api/service/drain', '/api/service/resume']) {
      expect(() => call('POST', path, { kind: 'gateway', scope: 'link' }, service), path).toThrow(expect.objectContaining({ statusCode: 403 }))
    }
  })

  it('name the method a route takes and refuse unknown routes', () => {
    const { service } = serviceOf()
    expect(call('POST', '/api/service/health', { kind: 'local' }, service)).toMatchObject({ status: 405, allow: 'GET' })
    expect(call('GET', '/api/service/drain', { kind: 'local' }, service)).toMatchObject({ status: 405, allow: 'POST' })
    expect(call('GET', '/api/service/resume', { kind: 'local' }, service)).toMatchObject({ status: 405, allow: 'POST' })
    expect(call('GET', '/api/service/unknown', { kind: 'local' }, service)).toMatchObject({ status: 404 })
  })

  it('keeps ordinary drain/resume for empty bodies without a replacement claim', async () => {
    const { service } = serviceOf()
    const bodied = async (path: string, authority: RequestAuthority, body: string, contentType?: string) => {
      const res = response()
      const req = Object.assign(Readable.from(body ? [body] : []),
        { method: 'POST', headers: { 'content-length': String(body.length), ...(contentType ? { 'content-type': contentType } : {}) } })
      await control.handleServiceApi(req as unknown as IncomingMessage, res as unknown as ServerResponse, path, authority, service)
      return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null }
    }
    // Existing callers POST '{}' with no JSON content-type.
    expect(await bodied('/api/service/drain', { kind: 'local' }, '{}')).toMatchObject({ status: 200, body: { draining: true } })
    expect(await bodied('/api/service/resume', { kind: 'local' }, '{}')).toMatchObject({ status: 200, body: { draining: false } })
    expect(await bodied('/api/service/resume', { kind: 'gateway', scope: 'browser' }, '{}')).toMatchObject({ status: 200 })
    // A non-empty body without a valid claim still fails.
    await expect(bodied('/api/service/drain', { kind: 'local' }, '{"replacement":123}', 'application/json')).rejects
      .toMatchObject({ statusCode: 400 })
  })
})

describe('switching to another release', () => {
  // Releases as the gateway installs them: a directory with its base and an installed marker.
  async function releases(installed: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(root, 'releases-'))
    for (const [name, base] of Object.entries(installed)) {
      await mkdir(join(dir, name))
      await writeFile(join(dir, name, 'base'), `${base}\n`)
      await writeFile(join(dir, name, 'installed'), '')
    }
    return dir
  }

  function switching(dir: string, options: { restart?: () => boolean, canRestart?: () => boolean, name?: string, boundMinutes?: number, now?: () => number } = {}) {
    const runtime = fakeRuntime()
    const timer = new FakeTimer()
    const restart = vi.fn(options.restart ?? (() => true))
    const log = vi.fn()
    const service = new control.ServiceControl(runtime as unknown as ChatRuntime, {
      drainTimeoutSeconds: 1800, timer, log, releasesDir: dir,
      release: { name: options.name ?? 'r1', base: 'b1' }, restart, canRestart: options.canRestart ?? (() => true),
      ...(options.boundMinutes !== undefined ? { switchTurnBoundMinutes: () => options.boundMinutes as number } : {}),
      ...(options.now ? { now: options.now } : {}),
    })
    return { runtime, timer, restart, log, service }
  }

  it('restarts onto an installed release of its base once no Chat turn or work of its own runs', async () => {
    const dir = await releases({ r2: 'b1' })
    const { runtime, timer, restart, service } = switching(dir)
    try {
      expect(service.switchRelease('r2')).toEqual({ release: 'r2', switching: true })
      expect((await readFile(join(dir, 'next'), 'utf8')).trim()).toBe('r2')
      // Browser launches remain available while recurring work yields.
      expect(background.releaseBackgroundPaused()).toBe(false)
      const launch = service.admitLaunch('POST', '/api/debate')
      expect(launch).toEqual(expect.any(Function))
      ;(launch as () => void)()
      runtime.workingNow = 1
      timer.fire()
      expect(restart).not.toHaveBeenCalled()
      // Agent processes idle between turns do not hold it back; work in a turn does.
      runtime.workingNow = 0
      runtime.busyNow = 3
      const sessionId = session(runtime.instance, true)
      timer.fire()
      expect(restart).not.toHaveBeenCalled()
      storage.setOpenTurn(sessionId, null, null)
      timer.fire()
      expect(restart).toHaveBeenCalledTimes(1)
      expect(runtime.startDrain).toHaveBeenCalledWith('service')
      expect(background.releaseBackgroundPaused()).toBe(true)
      expect(service.health().draining).toBe(true)
      expect(timer.timers.size).toBe(0)
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('holds a switch while someone uses Poise, and queues it after a quiet minute and a half', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = Date.parse('2026-11-14T01:00:00Z')
    const { runtime, timer, restart, service } = switching(dir, { now: () => now })
    try {
      service.notePersonActivity()
      expect(service.switchRelease('r2')).toEqual({ release: 'r2', switching: true })
      // Held, not queued: nothing for the supervisor yet, and new Chat turns do not wait.
      expect(existsSync(join(dir, 'next'))).toBe(false)
      expect(runtime.setSwitchPending).not.toHaveBeenCalled()
      expect(service.health()).toMatchObject({ switching: 'r2', desiredRelease: 'r2', installedRelease: 'r2',
        pendingSince: new Date(now).toISOString(), switchWaitingOn: control.PERSON_ACTIVE })
      now += 60_000
      service.notePersonActivity()
      now += 60_000
      timer.fire()
      expect(existsSync(join(dir, 'next'))).toBe(false)
      now += control.PERSON_QUIET_MS
      timer.fire()
      expect((await readFile(join(dir, 'next'), 'utf8')).trim()).toBe('r2')
      expect(runtime.setSwitchPending).toHaveBeenCalledWith('r2')
      timer.fire()
      expect(restart).toHaveBeenCalledTimes(1)
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('queues at once when nobody has used Poise for a minute and a half', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = Date.parse('2026-11-14T01:00:00Z')
    const { runtime, service } = switching(dir, { now: () => now })
    try {
      service.notePersonActivity()
      now += control.PERSON_QUIET_MS
      service.switchRelease('r2')
      expect((await readFile(join(dir, 'next'), 'utf8')).trim()).toBe('r2')
      expect(runtime.setSwitchPending).toHaveBeenCalledWith('r2')
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('queues a held switch within five minutes of the first ask, even while someone keeps using Poise', async () => {
    const dir = await releases({ r2: 'b1', r3: 'b1' })
    const start = Date.parse('2026-11-14T01:00:00Z')
    let now = start
    const { timer, service } = switching(dir, { now: () => now })
    try {
      service.notePersonActivity()
      service.switchRelease('r2')
      // Asked again for a newer release, the hold keeps its start.
      now = start + 3 * 60_000
      service.notePersonActivity()
      expect(service.switchRelease('r3')).toEqual({ release: 'r3', switching: true })
      expect(service.health()).toMatchObject({ switching: 'r3', pendingSince: new Date(start).toISOString() })
      expect(timer.timers.size).toBe(1)
      now = start + control.PERSON_HOLD_MAX_MS
      service.notePersonActivity()
      timer.fire()
      expect((await readFile(join(dir, 'next'), 'utf8')).trim()).toBe('r3')
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('logs a held switch it cannot queue instead of throwing from its timer, and queues it when asked again', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = Date.parse('2026-11-14T01:00:00Z')
    const { runtime, timer, log, service } = switching(dir, { now: () => now })
    try {
      service.notePersonActivity()
      service.switchRelease('r2')
      // The queue cannot be written: its temporary file's name is taken by a directory.
      await mkdir(join(dir, 'next.tmp'))
      now += control.PERSON_QUIET_MS
      expect(() => timer.fire()).not.toThrow()
      expect(log).toHaveBeenCalledWith(expect.stringContaining('the held switch to release r2 could not be queued'))
      expect(existsSync(join(dir, 'next'))).toBe(false)
      expect(runtime.setSwitchPending).not.toHaveBeenCalled()
      expect(timer.timers.size).toBe(0)
      await rm(join(dir, 'next.tmp'), { recursive: true })
      expect(service.switchRelease('r2')).toEqual({ release: 'r2', switching: true })
      expect((await readFile(join(dir, 'next'), 'utf8')).trim()).toBe('r2')
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('calls a held switch off when asked for the release it runs', async () => {
    const dir = await releases({ r2: 'b1' })
    const { timer, service } = switching(dir)
    try {
      service.notePersonActivity()
      service.switchRelease('r2')
      expect(service.switchRelease('r1')).toEqual({ release: 'r1', switching: false })
      expect(timer.timers.size).toBe(0)
      expect(service.health()).toMatchObject({ switching: null, switchWaitingOn: null })
    } finally {
      service.reset()
    }
  })

  it('lets the browser say someone is using Poise, answering at once', () => {
    const { service } = serviceOf()
    expect(call('POST', '/api/service/activity', { kind: 'gateway', scope: 'browser' }, service)).toMatchObject({ status: 204, body: null })
    expect(call('GET', '/api/service/activity', { kind: 'gateway', scope: 'browser' }, service)).toMatchObject({ status: 405, allow: 'POST' })
  })

  it('does not let an optional CPU capture hold a pending quiet release switch', async () => {
    const dir = await releases({ r2: 'b1' })
    const capture = createCpuCapture({ directory: join(dir, 'diagnostics'), conflict: () => null,
      sessionFactory: () => ({ connect() {}, disconnect() {},
        // Hold setup indefinitely. A diagnostic must not enter the release
        // barrier even when an inspector callback has not completed.
        post() {},
      }), log: vi.fn() })
    const { runtime, timer, restart, service } = switching(dir, { restart: () => { capture.abandon(); return true } })
    try {
      runtime.workingNow = 1
      service.switchRelease('r2')
      capture.request()
      timer.fire()
      expect(restart).not.toHaveBeenCalled()
      runtime.workingNow = 0
      timer.fire()
      expect(restart).toHaveBeenCalledTimes(1)
      expect(service.health()).toMatchObject({ backgroundWork: 0, draining: true })
      expect(existsSync(join(dir, 'diagnostics', 'cpu-profile.json'))).toBe(false)
    } finally { capture.abandon(); service.reset(); background.resumeReleaseBackground() }
  })

  it('lands while relay-held turns are running, and waits for the rest', async () => {
    const dir = await releases({ r2: 'b1' })
    const { runtime, timer, restart, service } = switching(dir)
    try {
      expect(service.switchRelease('r2')).toEqual({ release: 'r2', switching: true })
      const held = session(runtime.instance, true)
      const unheld = session(runtime.instance, true)
      expect(service.health().activeChatTurns).toBe(2)
      runtime.heldNow = new Set([held])
      timer.fire()
      expect(restart).not.toHaveBeenCalled()
      runtime.heldNow = new Set([held, unheld])
      timer.fire()
      expect(restart).toHaveBeenCalledTimes(1)
      // The switch landed with turns recorded open: health still counts them.
      expect(service.health().activeChatTurns).toBe(2)
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('cancels only unheld turns at the bound and leaves relay-held turns for adoption', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = 1_000_000
    const { runtime, timer, restart, service } = switching(dir, { boundMinutes: 15, now: () => now })
    try {
      const held = session(runtime.instance, true)
      const unheld = session(runtime.instance, true)
      const heldTurnId = storage.getOpenTurn(held)!.turnId
      const unheldTurnId = storage.getOpenTurn(unheld)!.turnId
      runtime.heldNow = new Set([held])
      runtime.runningTurnSessions.mockReturnValue([
        { sessionId: held, turnId: heldTurnId },
        { sessionId: unheld, turnId: unheldTurnId },
      ])
      runtime.workingNow = 1
      runtime.cancel.mockImplementation(async (sessionId: string) => {
        storage.finalizeTurn(sessionId, { type: 'turn.finished', turnId: unheldTurnId, stopReason: 'cancelled' })
        runtime.workingNow = 0
        return { settled: true }
      })
      service.switchRelease('r2')
      now += 15 * 60_000
      timer.fire()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(runtime.cancel.mock.calls).toEqual([[unheld]])
      expect(runtime.recordSwitchInterrupted).toHaveBeenCalledWith([{ sessionId: unheld, turnId: unheldTurnId }])
      expect(storage.getOpenTurn(held)?.turnId).toBe(heldTurnId)
      expect(restart).toHaveBeenCalledTimes(1)
      expect(service.health()).toMatchObject({ activeChatTurns: 1, draining: true })
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('waits new Chat turns while a switch is pending and releases them when it is withdrawn', async () => {
    const dir = await releases({ r2: 'b1' })
    const { runtime, service } = switching(dir)
    try {
      service.switchRelease('r2')
      expect(runtime.setSwitchPending).toHaveBeenCalledWith('r2')
      expect(service.switchRelease('r1')).toEqual({ release: 'r1', switching: false })
      expect(runtime.releaseSwitchWait).toHaveBeenCalledTimes(1)
      service.reset()
      expect(runtime.setSwitchPending).toHaveBeenCalledWith(null)
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('keeps browser launches available while a switch is pending', async () => {
    const dir = await releases({ r2: 'b1' })
    const { service } = switching(dir)
    try {
      service.switchRelease('r2')
      expect(service.health().switching).toBe('r2')
      const launches = ['/api/pr-review', '/api/agent-replay', '/api/chat-content', '/api/debate', '/api/models/refresh']
      const admitted = launches.map((path) => service.admitLaunch('POST', path))
      expect(admitted.every((launch) => typeof launch === 'function')).toBe(true)
      expect(service.admitLaunch('POST', '/api/chat')).toBeNull()
      expect(background.releaseBackgroundPaused()).toBe(false)
      expect(service.health()).toMatchObject({ backgroundWork: launches.length, idle: false, draining: false })
      for (const release of admitted) (release as () => void)()
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('cancels turns still running past the bound, records them, and restarts', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = 1_000_000
    const { runtime, timer, restart, service } = switching(dir, { boundMinutes: 15, now: () => now })
    try {
      const sessionId = session(runtime.instance, true)
      const turnId = storage.getOpenTurn(sessionId)!.turnId
      runtime.runningTurnSessions.mockReturnValue([{ sessionId, turnId }])
      runtime.workingNow = 1
      runtime.cancel.mockImplementation(async () => {
        storage.finalizeTurn(sessionId, { type: 'turn.finished', turnId, stopReason: 'cancelled' })
        runtime.workingNow = 0
        return { settled: true }
      })
      service.switchRelease('r2')
      // Inside the bound the switch keeps waiting for a quiet moment.
      timer.fire()
      expect(restart).not.toHaveBeenCalled()
      expect(runtime.cancel).not.toHaveBeenCalled()
      now += 15 * 60_000
      timer.fire()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(runtime.cancel).toHaveBeenCalledWith(sessionId)
      expect(runtime.recordSwitchInterrupted).toHaveBeenCalledWith([{ sessionId, turnId }])
      expect(restart).toHaveBeenCalledTimes(1)
      expect(service.health().draining).toBe(true)
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('does not record a turn that finished on its own while the bound cancels landed', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = 2_000_000
    const { runtime, timer, restart, service } = switching(dir, { boundMinutes: 15, now: () => now })
    try {
      const sessionId = session(runtime.instance, false)
      const turnId = randomUUID()
      storage.appendEvent(sessionId, { type: 'turn.finished', turnId, stopReason: 'end_turn' })
      runtime.runningTurnSessions.mockReturnValue([{ sessionId, turnId }])
      runtime.workingNow = 1
      runtime.cancel.mockImplementation(async () => { runtime.workingNow = 0; return { settled: true } })
      service.switchRelease('r2')
      now += 15 * 60_000
      timer.fire()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(runtime.cancel).toHaveBeenCalledWith(sessionId)
      expect(runtime.recordSwitchInterrupted).toHaveBeenCalledWith([])
      expect(restart).toHaveBeenCalledTimes(1)
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it.each(['runtime', 'background', 'launch'] as const)('keeps polling when %s work remains after bound cancellation', async work => {
    const dir = await releases({ r2: 'b1' })
    let now = 2_000_000
    const { runtime, timer, restart, service } = switching(dir, { boundMinutes: 15, now: () => now })
    const sessionId = session(runtime.instance, true)
    const turnId = storage.getOpenTurn(sessionId)!.turnId
    let releaseCancel!: () => void
    const barrier = new Promise<void>(resolve => { releaseCancel = resolve })
    runtime.runningTurnSessions.mockReturnValue([{ sessionId, turnId }])
    runtime.workingNow = 1
    runtime.cancel.mockImplementation(async () => {
      await barrier
      storage.finalizeTurn(sessionId, { type: 'turn.finished', turnId, stopReason: 'cancelled' })
      runtime.workingNow = work === 'runtime' ? 1 : 0
      return { settled: true }
    })
    let finishWork = () => { runtime.workingNow = 0 }
    try {
      service.switchRelease('r2')
      now += 15 * 60_000
      timer.fire()
      expect(runtime.cancel).toHaveBeenCalledTimes(1)
      if (work === 'background') finishWork = background.trackReleaseBackground()
      if (work === 'launch') {
        const admitted = service.admitLaunch('POST', '/api/models/refresh')
        if (typeof admitted !== 'function') throw new Error('the concurrent launch was not admitted')
        finishWork = admitted
      }
      releaseCancel()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(runtime.recordSwitchInterrupted).toHaveBeenCalledWith([{ sessionId, turnId }])
      expect(restart).not.toHaveBeenCalled()
      expect(service.draining).toBe(false)
      expect(background.releaseBackgroundPaused()).toBe(false)
      expect(timer.timers.size).toBe(1)
      finishWork()
      timer.fire()
      expect(restart).toHaveBeenCalledTimes(1)
      expect(service.draining).toBe(true)
    } finally {
      releaseCancel()
      finishWork()
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it.each([['runtime', '2 runtime operations'], ['background', '1 background operation'], ['launch', '1 browser launch']] as const)(
    'names %s work once past the bound and restarts when it settles', async (work, waitingOn) => {
      const dir = await releases({ r2: 'b1' })
      let now = 3_000_000
      const { runtime, timer, restart, log, service } = switching(dir, { boundMinutes: 15, now: () => now })
      let finishWork = () => { runtime.workingNow = 0 }
      try {
        if (work === 'runtime') runtime.workingNow = 2
        if (work === 'background') finishWork = background.trackReleaseBackground()
        if (work === 'launch') {
          const admitted = service.admitLaunch('POST', '/api/models/refresh')
          if (typeof admitted !== 'function') throw new Error('the concurrent launch was not admitted')
          finishWork = admitted
        }
        service.switchRelease('r2')
        expect(service.health().switchWaitingOn).toBe(waitingOn)
        now += 15 * 60_000
        timer.fire()
        timer.fire()
        timer.fire()
        // The bound expired once: one wait line, nothing cancelled, still polling.
        expect(log.mock.calls.filter(([line]) => String(line).includes('still waiting on'))).toHaveLength(1)
        expect(runtime.cancel).not.toHaveBeenCalled()
        expect(runtime.recordSwitchInterrupted).not.toHaveBeenCalled()
        expect(restart).not.toHaveBeenCalled()
        expect(timer.timers.size).toBe(1)
        finishWork()
        expect(service.health().switchWaitingOn).toBeNull()
        timer.fire()
        expect(restart).toHaveBeenCalledTimes(1)
      } finally {
        finishWork()
        service.reset()
        background.resumeReleaseBackground()
      }
    })

  it('logs the remaining work once when non-chat work outlives bound cancellation', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = 5_000_000
    const { runtime, timer, restart, log, service } = switching(dir, { boundMinutes: 15, now: () => now })
    const sessionId = session(runtime.instance, true)
    const turnId = storage.getOpenTurn(sessionId)!.turnId
    runtime.runningTurnSessions.mockReturnValue([{ sessionId, turnId }])
    runtime.workingNow = 1
    const finishTick = background.trackReleaseBackground()
    runtime.cancel.mockImplementation(async () => {
      storage.finalizeTurn(sessionId, { type: 'turn.finished', turnId, stopReason: 'cancelled' })
      runtime.workingNow = 0
      // The settled turn leaves the running set, as the runtime reports it.
      runtime.runningTurnSessions.mockReturnValue([])
      return { settled: true }
    })
    try {
      service.switchRelease('r2')
      now += 15 * 60_000
      timer.fire()
      await new Promise((resolve) => setTimeout(resolve, 10))
      // Cancellation settled; the background tick still holds the switch.
      expect(restart).not.toHaveBeenCalled()
      timer.fire()
      timer.fire()
      const waits = log.mock.calls.filter(([line]) => String(line).includes('still waiting on'))
      expect(waits).toHaveLength(1)
      expect(String(waits[0][0])).toContain('1 background operation')
      expect(service.health().switchWaitingOn).toBe('1 background operation')
      finishTick()
      timer.fire()
      expect(restart).toHaveBeenCalledTimes(1)
    } finally {
      finishTick()
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('restarts past the bound while only a Caller call runs', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = 4_000_000
    const { timer, restart, service } = switching(dir, { boundMinutes: 15, now: () => now })
    let finish!: () => void
    const debate = callerCalls.countDebate(() => new Promise<void>((resolve) => { finish = resolve }))
    try {
      service.switchRelease('r2')
      expect(service.health()).toMatchObject({ runningCallerCalls: 1, switchWaitingOn: null })
      now += 15 * 60_000
      timer.fire()
      expect(restart).toHaveBeenCalledTimes(1)
    } finally {
      finish()
      await debate
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('retries a failed bound cancellation silently until the turn settles', async () => {
    const dir = await releases({ r2: 'b1' })
    let now = 7_000_000
    const { runtime, timer, restart, log, service } = switching(dir, { boundMinutes: 15, now: () => now })
    const sessionId = session(runtime.instance, true)
    const turnId = storage.getOpenTurn(sessionId)!.turnId
    runtime.runningTurnSessions.mockReturnValue([{ sessionId, turnId }])
    runtime.workingNow = 1
    let attempts = 0
    runtime.cancel.mockImplementation(async () => {
      attempts += 1
      if (attempts < 3) throw new Error('transient stop failure')
      storage.finalizeTurn(sessionId, { type: 'turn.finished', turnId, stopReason: 'cancelled' })
      runtime.workingNow = 0
      // The settled turn leaves the running set, as the runtime reports it.
      runtime.runningTurnSessions.mockReturnValue([])
      return { settled: true }
    })
    try {
      service.switchRelease('r2')
      now += 15 * 60_000
      timer.fire()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(restart).not.toHaveBeenCalled()
      timer.fire()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(restart).not.toHaveBeenCalled()
      timer.fire()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(restart).toHaveBeenCalledTimes(1)
      expect(runtime.recordSwitchInterrupted).toHaveBeenCalledWith([{ sessionId, turnId }])
      // One expiry, one wait line, one loud failure; the retries stay silent.
      expect(runtime.cancel).toHaveBeenCalledTimes(3)
      expect(log.mock.calls.filter(([line]) => String(line).includes('cancelling them and restarting'))).toHaveLength(1)
      expect(log.mock.calls.filter(([line]) => String(line).includes('still waiting on'))).toHaveLength(1)
      expect(log.mock.calls.filter(([line]) => String(line).includes('for the switch failed'))).toHaveLength(1)
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('expires the bound afresh when the switch is retargeted', async () => {
    const dir = await releases({ r2: 'b1', r3: 'b1' })
    let now = 6_000_000
    const { timer, log, service } = switching(dir, { boundMinutes: 15, now: () => now })
    const finishTick = background.trackReleaseBackground()
    try {
      service.switchRelease('r2')
      now += 15 * 60_000
      timer.fire()
      timer.fire()
      service.switchRelease('r3')
      timer.fire()
      timer.fire()
      expect(log.mock.calls.filter(([line]) => String(line).includes('still waiting on')).map(([line]) => line)).toEqual([
        expect.stringContaining('release r2 waited 15 minutes'),
        expect.stringContaining('release r3 waited 15 minutes'),
      ])
    } finally {
      finishTick()
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('releases waited turns when the restart is refused, and ignores a withdrawal mid-shutdown', async () => {
    const dir = await releases({ r2: 'b1' })
    const { runtime, timer, service } = switching(dir, { restart: () => false })
    try {
      service.switchRelease('r2')
      timer.fire()
      expect(service.health().draining).toBe(false)
      expect(runtime.releaseSwitchWait).toHaveBeenCalledTimes(1)
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
    const quiet = await releases({ r2: 'b1' })
    const started = switching(quiet)
    try {
      started.service.switchRelease('r2')
      started.timer.fire()
      expect(started.restart).toHaveBeenCalledTimes(1)
      expect(existsSync(join(quiet, 'next'))).toBe(true)
      // Withdrawing mid-shutdown changes nothing: the supervisor owns `next` now.
      started.service.switchRelease('r1')
      expect(existsSync(join(quiet, 'next'))).toBe(true)
      expect(started.runtime.releaseSwitchWait).not.toHaveBeenCalled()
    } finally {
      started.service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('does nothing for the release it already runs', async () => {
    const dir = await releases({ r1: 'b1' })
    const { service } = switching(dir)
    expect(service.switchRelease('r1')).toEqual({ release: 'r1', switching: false })
    expect(existsSync(join(dir, 'next'))).toBe(false)
  })

  it('calls a pending switch off when asked for the release it runs, its image\'s own uninstalled one included', async () => {
    // r1, the release it runs, is the image's own: nothing in the home volume names it installed.
    const dir = await releases({ r2: 'b1' })
    const { timer, restart, service } = switching(dir)
    try {
      service.switchRelease('r2')
      expect(service.health().switching).toBe('r2')
      expect(service.switchRelease('r1')).toEqual({ release: 'r1', switching: false })
      expect(existsSync(join(dir, 'next'))).toBe(false)
      expect(service.health().switching).toBeNull()
      expect(timer.timers.size).toBe(0)
      expect(restart).not.toHaveBeenCalled()
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('refuses a release not installed, one built for another base or that failed to start, and a server without the supervisor', async () => {
    const dir = await releases({ r2: 'b1', r3: 'b2', r4: 'b1' })
    await writeFile(join(dir, 'r4', 'failed'), 'exited with 1 within a minute of starting\n')
    expect(() => switching(dir).service.switchRelease('r4')).toThrow(expect.objectContaining({ statusCode: 409, message: expect.stringContaining('failed to start') }))
    expect(() => switching(dir).service.switchRelease('r9')).toThrow(expect.objectContaining({ statusCode: 409 }))
    expect(() => switching(dir).service.switchRelease('r3')).toThrow(expect.objectContaining({ statusCode: 409 }))
    expect(() => switching(dir).service.switchRelease('../r2')).toThrow(expect.objectContaining({ statusCode: 400 }))
    expect(() => switching(dir, { canRestart: () => false }).service.switchRelease('r2')).toThrow(expect.objectContaining({ statusCode: 409 }))
    expect(existsSync(join(dir, 'next'))).toBe(false)
  })

  it('stays on its release and admits work again when the restart is refused', async () => {
    const dir = await releases({ r2: 'b1' })
    const { timer, restart, service } = switching(dir, { restart: () => false })
    try {
      service.switchRelease('r2')
      timer.fire()
      expect(restart).toHaveBeenCalledTimes(1)
      expect(service.health().draining).toBe(false)
      expect(background.releaseBackgroundPaused()).toBe(false)
      // The switch stays queued: the next exit of any kind still switches.
      expect((await readFile(join(dir, 'next'), 'utf8')).trim()).toBe('r2')
      expect(service.health().switching).toBe('r2')
    } finally {
      background.resumeReleaseBackground()
    }
  })

  it('reports a queued switch from the persisted record, even to a server that never asked for it', async () => {
    const dir = await releases({ r2: 'b1' })
    await writeFile(join(dir, 'next'), 'r2\n')
    const { timer, service } = switching(dir)
    try {
      expect(service.health().switching).toBe('r2')
      // Reporting never re-arms the poll: only asking for a switch does.
      expect(timer.timers.size).toBe(0)
      await rm(join(dir, 'next'))
      expect(service.health().switching).toBeNull()
      await writeFile(join(dir, 'next'), '../r2\n')
      expect(service.health().switching).toBeNull()
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('stops reporting a switch once its persisted record is gone', async () => {
    const dir = await releases({ r2: 'b1' })
    const { service } = switching(dir)
    try {
      service.switchRelease('r2')
      expect(service.health().switching).toBe('r2')
      await rm(join(dir, 'next'))
      expect(service.health().switching).toBeNull()
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('reports the desired, installed and active release with how long a switch has been pending', async () => {
    const dir = await releases({ r2: 'b1' })
    const { service } = switching(dir)
    try {
      // No switch pending: the desired release is the active one, and nothing has been pending.
      expect(service.health()).toMatchObject({ release: 'r1', switching: null, desiredRelease: 'r1', installedRelease: 'r1', pendingSince: null })
      // A switch stuck behind running turns: desired and installed are the target, active is still the old release.
      await writeFile(join(dir, 'next'), 'r2\n')
      const since = new Date('2026-10-22T18:00:00.000Z')
      await utimes(join(dir, 'next'), since, since)
      expect(service.health()).toMatchObject({ release: 'r1', switching: 'r2', desiredRelease: 'r2', installedRelease: 'r2', pendingSince: '2026-10-22T18:00:00.000Z' })
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('reports the desired release as not installed when it cannot be switched to', async () => {
    const dir = await releases({ r2: 'b1', r3: 'b2', r4: 'b1' })
    await writeFile(join(dir, 'r4', 'failed'), 'exited with 1 within a minute of starting\n')
    const { service } = switching(dir)
    try {
      // Missing, built for another base, or failed to start: desired names it, installed does not.
      for (const queued of ['r9', 'r3', 'r4']) {
        await writeFile(join(dir, 'next'), `${queued}\n`)
        expect(service.health(), queued).toMatchObject({ release: 'r1', switching: queued, desiredRelease: queued, installedRelease: null, pendingSince: expect.any(String) })
      }
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('keeps the pending age when the queued switch is asked for again', async () => {
    const dir = await releases({ r2: 'b1' })
    const first = switching(dir)
    try {
      first.service.switchRelease('r2')
      const since = new Date('2026-10-22T18:00:00.000Z')
      await utimes(join(dir, 'next'), since, since)
      expect(first.service.health().pendingSince).toBe('2026-10-22T18:00:00.000Z')
      // The gateway asks on every pass until the switch lands; re-asking must not move the age.
      first.service.switchRelease('r2')
      expect(first.service.health().pendingSince).toBe('2026-10-22T18:00:00.000Z')
      expect((await readFile(join(dir, 'next'), 'utf8')).trim()).toBe('r2')
      expect(first.timer.timers.size).toBe(1)
      // A restarted server re-arms its poll when asked again, without moving the age either.
      const second = switching(dir)
      try {
        second.service.switchRelease('r2')
        expect(second.timer.timers.size).toBe(1)
        expect(second.service.health().pendingSince).toBe('2026-10-22T18:00:00.000Z')
      } finally {
        second.service.reset()
        background.resumeReleaseBackground()
      }
    } finally {
      first.service.reset()
      background.resumeReleaseBackground()
    }
  })

  it('takes a switch only from the gateway\'s admin scope or loopback, as JSON over POST', async () => {
    const dir = await releases({ r2: 'b1' })
    const { service } = switching(dir)
    try {
      expect(() => call('POST', '/api/service/switch', { kind: 'gateway', scope: 'browser' }, service)).toThrow(expect.objectContaining({ statusCode: 403 }))
      expect(call('GET', '/api/service/switch', { kind: 'local' }, service)).toMatchObject({ status: 405, allow: 'POST' })
      const res = response()
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ release: 'r2' }))]), { method: 'POST', headers: { 'content-type': 'application/json' } }) as unknown as IncomingMessage
      await control.handleServiceApi(req, res as unknown as ServerResponse, '/api/service/switch', { kind: 'gateway', scope: 'admin' }, service)
      expect(res.statusCode).toBe(202)
      expect(JSON.parse(res.body)).toEqual({ release: 'r2', switching: true })
    } finally {
      service.reset()
      background.resumeReleaseBackground()
    }
  })
})

describe('private diagnostic maintenance delivery', () => {
  it('refuses browser/link assertions before reading any diagnostic evidence', () => {
    const { service } = serviceOf()
    for (const scope of ['browser', 'link'] as const) {
      expect(() => call('GET', '/api/service/diagnostics', { kind: 'gateway', scope }, service)).toThrow(expect.objectContaining({ statusCode: 403 }))
    }
    expect(call('POST', '/api/service/diagnostics', { kind: 'gateway', scope: 'admin' }, service)).toMatchObject({ status: 405, allow: 'GET' })
  })
})


it('distinguishes an invalid diagnostic cursor from an unavailable source', async () => {
  const logging = await import('../server/logging')
  const { DiagnosticCursorError } = await import('../gateway/src/diagnostics/store')
  const spy = vi.spyOn(logging, 'diagnosticPage').mockImplementation(() => { throw new DiagnosticCursorError('old source key') })
  const { service } = serviceOf()
  const req = Object.assign(Readable.from([]), { method: 'GET', url: '/api/service/diagnostics?cursor=old', headers: {} }) as unknown as IncomingMessage
  const res = response()
  try {
    control.handleServiceApi(req, res as unknown as ServerResponse, '/api/service/diagnostics', { kind: 'gateway', scope: 'admin' }, service)
    expect(res.statusCode).toBe(409)
    expect(JSON.parse(res.body)).toMatchObject({ error: 'diagnostic_cursor_invalid' })
    spy.mockImplementation(() => { throw new Error('source sink unavailable') })
    expect(() => control.handleServiceApi(req, res as unknown as ServerResponse, '/api/service/diagnostics', { kind: 'gateway', scope: 'admin' }, service)).toThrow('source sink unavailable')
  } finally { spy.mockRestore() }
})
