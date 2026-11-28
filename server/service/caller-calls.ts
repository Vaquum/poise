// `runningCallerCalls` in /api/service/health: the Caller calls running in
// this workspace that a restart of the container would cut. Detached launches
// (behavior runs, manual reviews and replays, card chats, /content) are
// counted from spawn to exit where this server spawns them; the /consensus
// debate runs inside its request and is counted around it here. A release
// switch restarts only the server, so calls an earlier server started keep
// running unseen by this count: Caller's own records, with each process still
// alive, count those. Chat turns are `activeChatTurns`.

import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { BEHAVIOR_CALL_SOURCES, runningCallerLaunches } from '../process'
import { callerDatabase } from '../caller-store'
import { diagnosticFailure } from '../logging'
import { getMeta, setMeta } from '../db'
import { BEHAVIOR_CHAIN_INTEGRITY_HOLD_KEY } from '../settings'

let debates = 0

export async function countDebate<T>(run: () => Promise<T>): Promise<T> {
  debates += 1
  try {
    return await run()
  } finally {
    debates -= 1
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** How long one service-health read waits on Caller's records: an uncontended
 *  open-select-close costs under 2 ms at 13 rows, so 100 ms keeps generous
 *  headroom while bounding a contended health handler to a tenth of its
 *  former worst case. Unknown stays safe: health reports idle false. */
export const CALLER_CALLS_READ_TIMEOUT_MS = 100

export class CallerReceiptStoreError extends Error {
  readonly code: string | null
  readonly kind: 'integrity' | 'contention' | 'unavailable'
  readonly firstObservedAt = new Date().toISOString()
  diagnosticRecorded = false

  constructor(readonly dataDir: string | undefined, cause: unknown) {
    const code = cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' ? cause.code : null
    const kind = /^SQLITE_(?:CORRUPT|NOTADB)(?:_|$)/.test(code ?? '') ? 'integrity'
      : /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/.test(code ?? '') ? 'contention' : 'unavailable'
    super(`Caller receipt store ${kind} failure${code ? ` (${code})` : ''}`, { cause })
    this.name = 'CallerReceiptStoreError'
    this.code = code
    this.kind = kind
  }
}

let failure: CallerReceiptStoreError | null = null

export interface NativeCleanupHold { callId: string, reason: string | null, retainedCalls?: number }
interface CallerActivity { live: number, pendingResources: number | null, cleanupHold?: NativeCleanupHold,
  nativeWorkBlocker?: { callId: string, reason: string }, cause?: unknown }
type ResourceRead = 'skip' | 'count' | 'health'
const pendingNative = `((source='poise:behavior-chain' and (resources_settled_at is null or resource_cleanup is not null))
  or (source in ('poise:review-new-prs','poise:approve-prs') and resource_cleanup is not null))`

const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

function workspaceBoot(): string | null {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    return BOOT_ID.test(boot) ? boot : null
  } catch {
    // Boot identity is unavailable on hosts without readable Linux procfs.
    return null
  }
}

// A boot value is only meaningful when it belongs to the original registered
// Caller and the complete namespace binding. A corrupt or partial receipt must
// not make an active namespace transferable across a replacement.
function priorWorkspaceBoot(current: string | null, rawNamespace: unknown, rawProcess: unknown, rawPid: unknown,
  rawControl: unknown, callId: unknown, correlation: unknown): number {
  try {
    if (!current || typeof rawNamespace !== 'string' || typeof rawProcess !== 'string' || typeof rawControl !== 'string'
      || [rawNamespace, rawProcess, rawControl].some(value => Buffer.byteLength(value) > 64 * 1024)) return 0
    const namespace = JSON.parse(rawNamespace) as Record<string, any>
    const binding = namespace?.binding
    const process = JSON.parse(rawProcess) as Record<string, any>
    const control = JSON.parse(rawControl) as Record<string, any>
    const epoch = process?.epoch, bound = binding?.epoch
    const pid = Number(rawPid)
    const digits = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value)
    const unsigned = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
    if (!binding || !process || !control || ![1, 2].includes(process.version) || !Number.isSafeInteger(pid) || pid <= 0
      || String(pid) !== String(rawPid) || process.pid !== pid || !digits(process.start) || !epoch || !bound
      || namespace.controller?.version !== 1 || typeof namespace.controller.instance !== 'string'
      || !/^[0-9a-f]{32}$/.test(namespace.controller.instance) || control.address?.version !== 1
      || control.address.instance !== namespace.controller.instance || control.callId !== callId || control.correlation !== correlation
      || typeof control.address.path !== 'string' || !/^\/tmp\/poise-native-[A-Za-z0-9_-]+\/control\.sock$/.test(control.address.path)
      || Buffer.byteLength(control.address.path) > 103 || !control.address.store
      || typeof control.address.store !== 'object' || Array.isArray(control.address.store)
      || typeof control.token !== 'string' || !/^[0-9a-f]{32}$/.test(control.token)
      || typeof epoch.boot !== 'string' || !BOOT_ID.test(epoch.boot) || epoch.boot === current
      || !digits(epoch.init_start) || !unsigned(epoch.namespace_dev) || !unsigned(epoch.namespace_ino)
      || bound.boot !== epoch.boot || bound.init_start !== epoch.init_start
      || bound.namespace_dev !== String(epoch.namespace_dev) || bound.namespace_ino !== String(epoch.namespace_ino)
      || binding.owner?.pid !== pid || binding.owner?.start !== process.start
      || !Number.isSafeInteger(binding.pid) || binding.pid <= 0 || !digits(binding.start)
      || !Number.isSafeInteger(binding.holder?.pid) || binding.holder.pid <= 0 || !digits(binding.holder.start)
      || typeof binding.namespace !== 'string' || !/^pid:\[\d+\]$/.test(binding.namespace)) return 0
    return 1
  } catch { return 0 }
}

/** Caller calls recorded as running whose process is alive, whichever server
 *  started them; null when the records exist but cannot be read. */
function callerActivity(dataDir: string | undefined, behaviorOnly: boolean, resources: ResourceRead): CallerActivity | null {
  let activity: CallerActivity | null = null
  try {
    activity = callerDatabase(dataDir, path => readCallerActivity(path, behaviorOnly, resources))
    if (activity.pendingResources === null) throw activity.cause
    failure = null
    return activity
  } catch (cause) {
    const next = new CallerReceiptStoreError(dataDir, cause)
    if (!failure || failure.dataDir !== dataDir || failure.kind !== next.kind || failure.code !== next.code) {
      failure = next
    }
    // The independent diagnostic store retains the first observation even
    // when Caller cannot open its own receipts. Health remains bounded/unknown.
    if (!failure.diagnosticRecorded) failure.diagnosticRecorded = diagnosticFailure(`caller.receipts.${failure.kind}`, failure,
      { dataDir, firstObservedAt: failure.firstObservedAt }, { level: failure.kind === 'contention' ? 'warning' : 'error' }) !== null
    if (failure.kind === 'integrity') {
      // Narrow reads can recover before the store and original effects do.
      // The hold persists even when admissions are already disabled, so a
      // pending v2 cutover cannot re-enable them without an explicit resume.
      // The hold alone fences effective settings, so a stop before the
      // settings update still resumes fenced; read the stored (not effective)
      // setting here so the pause is also persisted for display.
      setMeta(BEHAVIOR_CHAIN_INTEGRITY_HOLD_KEY, '1')
      try {
        const raw = getMeta('behavior_chain_settings')
        if (raw) {
          const stored = JSON.parse(raw) as { enabled?: unknown, seedMode?: unknown, label?: unknown }
          if (stored && typeof stored === 'object' && stored.enabled === true) {
            setMeta('behavior_chain_settings', JSON.stringify({ ...stored, enabled: false }))
          }
        }
      } catch {
        // A corrupt stored setting already refuses broader intake or
        // execution on read; the hold above still fences admissions.
      }
    }
    return activity
  }
}

function readCallerActivity(path: string, behaviorOnly: boolean, resources: ResourceRead): CallerActivity {
  if (!path || !existsSync(path)) return { live: 0, pendingResources: 0 }
  let db: InstanceType<typeof Database> | undefined
  try {
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: CALLER_CALLS_READ_TIMEOUT_MS })
    db.exec('BEGIN')
    // A turn Poise runs itself is recorded with an external runner and no process.
    const rows = db.prepare("select pid from calls where status = 'running' and pid is not null and runner is null"
      + (behaviorOnly ? ` and (source is null or source in (${BEHAVIOR_CALL_SOURCES.map(() => '?').join(',')}))` : ''))
      .all(...(behaviorOnly ? BEHAVIOR_CALL_SOURCES : [])) as Array<{ pid: unknown }>
    const live = rows.filter(({ pid }) => Number.isSafeInteger(Number(pid)) && Number(pid) > 0 && alive(Number(pid))).length
    if (resources === 'skip') return { live, pendingResources: 0 }
    try {
      const { count: pendingResources } = db.prepare(`select count(*) as count from calls where ${pendingNative}`).get() as { count: number }
      if (resources !== 'health' || pendingResources === 0) return { live, pendingResources }
      const pending = db.prepare(`select id, status from calls where ${pendingNative}
        and (status = 'running' or resource_cleanup is null) order by (status = 'running') desc, id limit 1`)
        .get() as { id: string, status: string } | undefined
      const nativeWorkBlocker = pending && /^[a-f0-9]{32}$/.test(pending.id)
        ? { callId: pending.id, reason: pending.status === 'running' ? 'native Call is still running; waiting for its original completion and resource settlement'
          : 'native Call is awaiting original resource settlement' } : undefined
      const boot = workspaceBoot()
      const columns = new Set((db.pragma('table_info(calls)') as Array<{ name: string }>).map(column => column.name))
      db.function('prior_workspace_boot', { deterministic: true },
        (namespace: unknown, identity: unknown, pid: unknown, control: unknown, callId: unknown, correlation: unknown) =>
          priorWorkspaceBoot(boot, namespace, identity, pid, control, callId, correlation))
      // A terminal Call bound to an earlier boot cannot belong to the
      // workspace being replaced. Its ownership and cleanup stay pending.
      const hold = db.prepare(`
        with holds as (
          select id as callId, case when json_type(resource_cleanup, '$.last_error') = 'text'
            then substr(json_extract(resource_cleanup, '$.last_error'), 1, 2000) end as reason,
            case when status in ('completed', 'failed') and json_valid(resource_ownership) then
              json_extract(resource_ownership, '$.version') = 2
              and json_extract(resource_ownership, '$.namespace.callId') = id
              and json_extract(resource_ownership, '$.namespace.correlation') = correlation_id
              and (
                (json_extract(resource_ownership, '$.namespace.state') = 'settled'
                  and json_type(resource_ownership, '$.process_pending') = 'false'
                  and json_type(resource_ownership, '$.namespace.settled_at') in ('integer', 'real')
                  and json_extract(resource_ownership, '$.namespace.settled_at') > 0)
                or (json_extract(resource_ownership, '$.namespace.state') in ('active', 'settled')
                  and prior_workspace_boot(json_extract(resource_ownership, '$.namespace'), ${columns.has('process_identity') ? 'process_identity' : 'null'}, pid,
                    ${columns.has('namespace_control') ? 'namespace_control' : 'null'}, id, correlation_id) = 1)
              )
            end as canRetain
          from calls where ${pendingNative} and status <> 'running'
            and case when json_valid(resource_cleanup) then json_type(resource_cleanup, '$.failures') = 'integer'
              and json_extract(resource_cleanup, '$.failures') > 0 end
        )
        select callId, reason, case when min(coalesce(canRetain, 0)) over () = 1
          then count(*) over () end as retainedCalls
        from holds order by coalesce(canRetain, 0), callId limit 1
      `).get() as { callId: string, reason: string | null, retainedCalls: number | null } | undefined
      if (!hold || !/^[a-f0-9]{32}$/.test(hold.callId)) return { live, pendingResources, nativeWorkBlocker }
      const { callId, reason, retainedCalls } = hold
      return { live, pendingResources, nativeWorkBlocker, cleanupHold: { callId, reason, ...(retainedCalls !== null && { retainedCalls }) } }
    } catch (cause) { return { live, pendingResources: null, cause } }
  } finally {
    db?.close()
  }
}

/** Rechecked by managed work at its existing final admission boundaries. */
export function requireCallerReceipts(): void {
  callerActivity(process.env.AGENT_INTERFACE_DATA_DIR, false, 'count')
  if (failure) throw failure
}

export function liveCallerCalls(dataDir = process.env.AGENT_INTERFACE_DATA_DIR, behaviorOnly = false): number | null {
  return callerActivity(dataDir, behaviorOnly, 'skip')?.live ?? null
}

/** The Caller calls a restart would cut. `known` is false while Caller's
 *  records cannot be read; `count` then holds this server's own launches. */
export function runningCallerCalls(behaviorOnly = false): { count: number, pendingResources: number, known: boolean, cleanupHold?: NativeCleanupHold,
  nativeWorkBlocker?: { callId: string, reason: string } } {
  const activity = callerActivity(process.env.AGENT_INTERFACE_DATA_DIR, behaviorOnly, behaviorOnly ? 'count' : 'health')
  return { count: Math.max(runningCallerLaunches(behaviorOnly) + (behaviorOnly ? 0 : debates), activity?.live ?? 0),
    pendingResources: activity?.pendingResources ?? 0, known: activity !== null && activity.pendingResources !== null,
    cleanupHold: activity?.cleanupHold, nativeWorkBlocker: activity?.nativeWorkBlocker }
}
