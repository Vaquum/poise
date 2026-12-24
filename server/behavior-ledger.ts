import { Worker } from 'node:worker_threads'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { AgentLogSnapshot, LogEntry } from './agent'
import { recordHandling } from './alerts/handling'
import { AGENT_BEHAVIORS } from './behavior-estimates'
import { db, rememberDetachedReviewRounds } from './db'
import { LEDGER_CAPTURE_BATCH_LIMIT } from './behavior-ledger-contract'
import type {
  LedgerAdmission, LedgerCaller, LedgerHealth, LedgerObservation, LedgerPending, LedgerPolicy,
  LedgerRead, LedgerReadReply, LedgerReadTiming, LedgerReply, LedgerResult, LedgerWorkerReply, LedgerWorkerRequest,
} from './behavior-ledger-contract'

interface Options {
  path?: string
  workerPath?: string
  policy?: Partial<LedgerPolicy>
  captureLimit?: number
  captureBytes?: number
  readLimit?: number
  readTimeoutMs?: number
  stallTimeoutMs?: number
  /** Capture-loss evidence. Omitted: durable dropped/gap accounting only, which
   *  keeps isolated observer bundles (native-stop test) free of the logging chain. */
  lossDiagnostic?: (event: { level: 'error'; operation: 'behavior-ledger.capture_loss'; message: string; context: Record<string, unknown> }) => void
}
interface Job {
  id: number
  operation: LedgerWorkerRequest['operation']
  observation?: LedgerObservation
  request?: LedgerRead
  bytes: number
  resolve?: (reply: LedgerReadReply) => void
  timer?: ReturnType<typeof setTimeout>
  enqueuedAt?: number
  dispatchedAt?: number
  batch?: Job[]
  single?: boolean
}
const emptyHealth = (): LedgerHealth => ({
  status: 'unavailable', unavailableReason: 'worker_unavailable', coverageStart: null, observedAt: null, callerObservedAt: null,
  pending: 0, dropped: 0, gaps: [], detailFloor: null, generation: null, retainedFrom: null,
  changeLowerBound: null, lastSequence: null, instances: null, changes: null,
})
const CAPTURE_RETRY_MS = 250
/** Queued captures at which Caller evidence waits for a later history: four worker turns. */
export const LEDGER_CALLER_BACKLOG = 4 * LEDGER_CAPTURE_BATCH_LIMIT
/** Maximum queue age before an over-capacity backlog sheds arrivals. */
export const LEDGER_STALL_TIMEOUT_MS = 10_000

/** What health and its alerts read: memory only, never the worker queue. */
export interface BehaviorLedgerSnapshot {
  /** The worker answered readiness; before that, `health` is still the initial placeholder. */
  ready: boolean
  failed: boolean
  stopping: boolean
  /** Age of the oldest queued or in-flight capture; null when none. */
  queueAgeMs: number | null
  pending: number
  unreportedLoss: number
  stallBudgetMs: number
  health: LedgerHealth
}

/** Capture never awaits or performs filesystem/SQLite work on the behavior thread. */
export class BehaviorLedgerObserver {
  private worker: Worker | null = null
  private workerExited: Promise<void> = Promise.resolve()
  private initializing: Promise<void> | null = null
  private ready = false
  private captureBatch = false
  private closed = false
  private stopping = false
  private stopTimedOut = false
  private stopPromise: Promise<void> | null = null
  private failed = false
  private sequence = 0
  private queue: Job[] = []
  private active: Job | null = null
  private captures = 0
  private captureBytes = 0
  private reads = 0
  private unreportedLoss = 0
  private unreportedLossSince: number | null = null
  private lossReason: string | null = null
  private retryAt = 0
  private retryTimer?: ReturnType<typeof setTimeout>
  private health = emptyHealth()
  private pending = new Map<string, string | null>()
  private admitted = new Map<string, string | null>()
  private callerProjections = new Map<string, string>()
  private developmentDirectory: string | null = null

  constructor(private readonly options: Options = {}) {}

  start(): Promise<void> {
    this.initializing ??= this.initialize().catch(() => { this.fail() })
    return this.initializing
  }

  private async asset(): Promise<URL> {
    if (this.options.workerPath) return pathToFileURL(this.options.workerPath)
    const built = new URL('./behavior-ledger-worker.js', import.meta.url)
    if (existsSync(built)) return built
    const source = new URL('./behavior-ledger-worker.ts', import.meta.url)
    if (process.env.NODE_ENV === 'production' || !existsSync(source)) throw new Error('ledger_worker_missing')
    const cache = fileURLToPath(new URL('../node_modules/.cache/', import.meta.url))
    mkdirSync(cache, { recursive: true })
    this.developmentDirectory = mkdtempSync(join(cache, 'behavior-ledger-'))
    const output = join(this.developmentDirectory, 'worker.mjs')
    const { build } = await import('esbuild')
    await build({ entryPoints: [fileURLToPath(source)], outfile: output, bundle: true,
      platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
    return pathToFileURL(output)
  }

  private async initialize(): Promise<void> {
    const asset = await this.asset()
    if (this.closed) { this.removeDevelopmentAsset(); return }
    const configured = process.env.POISE_DB
    const path = this.options.path ?? (configured === ':memory:' ? ':memory:'
      : join(configured ? dirname(resolve(configured)) : join(homedir(), '.poise'), 'behavior-ledger.db'))
    const worker = new Worker(asset, {
      workerData: { path, policy: this.options.policy },
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
    })
    this.worker = worker
    this.workerExited = new Promise(resolveExit => { worker.once('exit', () => resolveExit()) })
    await new Promise<void>((resolveReady, rejectReady) => {
      // The startup wait bounds its caller; elapsed time does not prove worker failure.
      const timer = setTimeout(resolveReady, 2_000)
      worker.on('message', (message: LedgerWorkerReply | { ready: true; captureBatch?: boolean; health: LedgerHealth; pending: LedgerPending[] }) => {
        if (this.worker !== worker) return
        try {
          if (!message || typeof message !== 'object' || !Array.isArray(message.pending)) throw new Error('Invalid ledger worker reply')
          if ('ready' in message) {
            if (!message.health || !Array.isArray(message.health.gaps)) throw new Error('Invalid ledger worker health')
            clearTimeout(timer)
            this.ready = true
            this.captureBatch = message.captureBatch === true
            this.health = message.health
            this.setPending(message.pending)
            resolveReady()
            this.pump()
            return
          }
          if (!message.body?.health || !Array.isArray(message.body.health.gaps)) throw new Error('Invalid ledger worker health')
          this.receive(message)
        } catch {
          clearTimeout(timer)
          rejectReady(new Error('ledger_worker_protocol'))
          this.fail()
        }
      })
      const fail = () => { clearTimeout(timer); rejectReady(new Error('ledger_worker_stopped')); this.fail() }
      worker.on('error', fail)
      worker.on('exit', () => {
        if (this.worker === worker) this.worker = null
        if (this.stopping) this.closed = true
        fail()
        this.removeDevelopmentAsset()
      })
    })
  }

  capture(observation: LedgerObservation): boolean {
    try {
      if (this.closed || this.stopping) return false
      const serialized = JSON.stringify(observation)
      const bytes = Buffer.byteLength(serialized)
      if (bytes > 4_096 || this.failed) { this.lose(1, this.failed ? 'worker_failed' : 'capture_oversized'); return false }
      const captured = JSON.parse(serialized) as LedgerObservation
      // Startup shares the drain grace: readiness alone does not prove a stall.
      // Spill overflow only once captures sit undrained past the stall budget.
      if ((this.captures >= (this.options.captureLimit ?? 1_000)
        || this.captureBytes + bytes > (this.options.captureBytes ?? 2 * 1024 * 1024))
        && this.stalled()) {
        this.lose(1, 'queue_saturated')
        return false
      }
      this.captures++
      this.captureBytes += bytes
      if (captured.type === 'admit' && ['review-new-prs', 'approve-prs', 'review-new-issues'].includes(captured.behavior)) {
        this.admitted.set(captured.nativeId, null)
      }
      this.queue.push({ id: ++this.sequence, operation: 'capture', observation: captured, bytes, enqueuedAt: Date.now() })
      this.pump()
      return true
    } catch { this.lose(1, 'invalid_capture'); return false }
  }

  private oldestCaptureAt(): number {
    let oldest = Infinity
    for (const job of [...(this.active ? [this.active] : []), ...this.queue]) {
      if (job.operation === 'capture' && job.enqueuedAt !== undefined && job.enqueuedAt < oldest) oldest = job.enqueuedAt
    }
    return oldest
  }

  private stalled(): boolean {
    // Idle is not stalled: a fresh burst is always accepted, and sustained
    // overload or a wedged worker spills once the oldest capture outwaits the budget.
    return this.captures > 0
      && Date.now() - this.oldestCaptureAt() > (this.options.stallTimeoutMs ?? LEDGER_STALL_TIMEOUT_MS)
  }

  /** Synchronous observer state for health: no worker round trip, so a
   *  wedged worker cannot slow the reader down. */
  snapshot(): BehaviorLedgerSnapshot {
    const oldest = this.oldestCaptureAt()
    return {
      ready: this.ready,
      failed: this.failed,
      stopping: this.stopping || this.closed,
      queueAgeMs: oldest === Infinity ? null : Math.max(0, Date.now() - oldest),
      pending: this.captures,
      unreportedLoss: this.unreportedLoss,
      stallBudgetMs: this.options.stallTimeoutMs ?? LEDGER_STALL_TIMEOUT_MS,
      health: this.projectedHealth(),
    }
  }

  private lose(count: number, reason: 'queue_saturated' | 'capture_oversized' | 'invalid_capture' | 'capture_rejected' | 'worker_failed' | 'shutdown_timeout', rejection: string | null = null, active = this.active): void {
    if (!count) return
    if (!this.unreportedLoss || this.lossReason !== reason) {
      const oldest = this.oldestCaptureAt()
      const context = { reason, count, rejection, pending: this.captures, queuedBytes: this.captureBytes,
        queueAgeMs: oldest === Infinity ? null : Math.max(0, Date.now() - oldest),
        captureLimit: this.options.captureLimit ?? 1_000, captureBytes: this.options.captureBytes ?? 2 * 1024 * 1024,
        stallBudgetMs: this.options.stallTimeoutMs ?? LEDGER_STALL_TIMEOUT_MS,
        workerReady: this.ready, workerFailed: this.failed, workerOperation: active?.operation ?? null,
        workerReadOperation: active?.operation === 'read' ? active.request?.operation ?? null : null,
        workerCaptureType: active?.operation === 'capture' ? active.observation?.type ?? null : null,
        workerBatchSize: active?.operation === 'capture' ? active.batch?.length ?? 1 : null,
        workerElapsedMs: active?.dispatchedAt === undefined ? null : Math.max(0, Math.round(performance.now() - active.dispatchedAt)),
        workerRetryMs: Math.max(0, this.retryAt - Date.now()) }
      // Logging may journal its own overflow; keep that I/O outside capture.
      // Only shutdown loss emits synchronously: stopPoiseRuntime stops
      // logging after waitForExit without yielding, so a deferred emit would
      // be discarded by ingest. Hot-path capture (including the next capture
      // after an idle worker failure) always stays deferred, so the behavior
      // thread never performs logging filesystem I/O.
      const report = (): void => { this.options.lossDiagnostic?.({ level: 'error', operation: 'behavior-ledger.capture_loss',
        message: 'Behavior ledger captures lost', context }) }
      const shutdown = this.stopping || this.closed || this.stopTimedOut
      if ((reason === 'shutdown_timeout' || reason === 'worker_failed') && shutdown) report()
      else setImmediate(report)
      this.lossReason = reason
    }
    // Memory-only bounds for the pending marker: losses are attributed from
    // the first unreported one, so pump delay cannot shift them forward.
    this.unreportedLossSince ??= Date.now()
    this.unreportedLoss += count
  }

  private projectedHealth(): LedgerHealth {
    const health = { ...this.health, pending: this.captures, dropped: this.health.dropped + this.unreportedLoss }
    if (this.closed || this.stopping) { health.status = 'stopped'; health.unavailableReason = null }
    else if (this.failed) { health.status = 'unavailable'; health.unavailableReason = 'worker_unavailable' }
    else if (health.pending || health.dropped || health.gaps.length) {
      if (health.status === 'ok') health.status = 'incomplete'
    }
    return health
  }

  private unavailable(request: LedgerRead, error = 'ledger_unavailable'): { status: number; body: LedgerReply } {
    const health = this.projectedHealth()
    if (health.status !== 'stopped') {
      health.status = 'unavailable'
      // A read that misses its budget with no deeper cause names the miss
      // itself; unavailable never surfaces without a reason.
      health.unavailableReason ??= 'read_timeout'
    }
    return { status: request.operation === 'health' ? 200 : 503,
      body: { version: 1, health, ...(request.operation === 'health' ? {} : { error }) } }
  }

  read(request: LedgerRead): Promise<LedgerReadReply> {
    if (this.failed || this.closed || this.stopping) return Promise.resolve(this.unavailable(request))
    if (this.reads >= (this.options.readLimit ?? 16)) return Promise.resolve({ status: 429,
      body: { version: 1, health: this.projectedHealth(), error: 'ledger_busy' } })
    this.reads++
    return new Promise((resolveReply) => {
      const job: Job = { id: ++this.sequence, operation: 'read', request, bytes: 0, resolve: resolveReply, enqueuedAt: performance.now() }
      job.timer = setTimeout(() => {
        if (!job.resolve) return
        // A late active reply still owns its bounded worker slot until it arrives.
        if (this.active !== job) this.reads--
        const timing = this.readTiming(job)
        timing.timeout = this.active === job ? 'active' : 'queued'
        if (timing.timeout === 'queued' && this.active?.dispatchedAt !== undefined) {
          timing.blocking = { kind: this.active.observation?.type ?? this.active.operation,
            elapsedMs: performance.now() - this.active.dispatchedAt }
        }
        job.resolve({ ...this.unavailable(request, 'ledger_read_timeout'), timing })
        job.resolve = undefined
        this.queue = this.queue.filter((candidate) => candidate !== job)
      }, this.options.readTimeoutMs ?? 2_000)
      this.queue.push(job)
      this.pump()
    })
  }

  private setPending(rows: LedgerPending[]): void {
    this.pending = new Map(rows.map((row) => [row.nativeId, row.callId]))
    for (const nativeId of this.callerProjections.keys()) {
      if (!this.pending.has(nativeId) && !this.admitted.has(nativeId)) this.callerProjections.delete(nativeId)
    }
  }

  private readTiming(job: Job): LedgerReadTiming {
    const now = performance.now()
    return { queueMs: (job.dispatchedAt ?? now) - job.enqueuedAt!,
      ...(job.dispatchedAt === undefined ? {} : { activeMs: now - job.dispatchedAt }) }
  }

  private receive(message: LedgerWorkerReply): void {
    const job = this.active
    if (!job || message.id !== job.id) return
    this.active = null
    this.health = message.body.health
    this.setPending(message.pending)
    if (job.operation === 'capture') {
      if (job.batch && message.status >= 400 && (message.status < 500 || !this.stopTimedOut)) {
        // The whole transaction rolled back. Retry 4xx individually so one poison
        // observation cannot shed its valid neighbors or be counted twice.
        if (message.status < 500) for (const capture of job.batch) capture.single = true
        this.queue.unshift(...job.batch)
        if (message.status >= 500) this.retryAt = Date.now() + CAPTURE_RETRY_MS
        this.pump(true)
        return
      }
      if (message.status >= 500 && job.observation?.type !== 'loss' && !this.stopTimedOut) {
        // Storage-side failure: hold the job at the head for retry instead
        // of consuming it, so an outage delays captures without losing them.
        job.dispatchedAt = undefined
        this.queue.unshift(job)
        this.retryAt = Date.now() + CAPTURE_RETRY_MS
        this.pump(true)
        return
      }
      for (const capture of job.batch ?? [job]) {
        this.captures--
        this.captureBytes -= capture.bytes
        if (capture.observation?.type === 'admit') this.admitted.delete(capture.observation.nativeId)
        if (capture.observation?.type === 'loss') {
          if (message.status < 400) this.unreportedLoss = Math.max(0, this.unreportedLoss - capture.observation.count)
          else { this.fail(); return }
        } else if (message.status >= 400) this.lose(1, this.stopTimedOut ? 'shutdown_timeout' : 'capture_rejected', message.body.error ?? null, job)
      }
    }
    if (job.operation === 'read') this.reads--
    if (job.operation === 'close') this.closed = true
    if (job.resolve) {
      clearTimeout(job.timer)
      job.resolve({ status: message.status, body: { ...message.body, health: this.projectedHealth() },
        ...(job.operation === 'read' ? { timing: { ...this.readTiming(job), worker: message.timing } } : {}) })
    }
    this.pump(job.operation === 'capture')
  }

  private pump(preferRead = false): void {
    if (!this.ready || this.closed || this.failed || this.active || !this.worker) return
    // A loss marker has a reserved slot; dropping it would hide capture loss.
    if (this.unreportedLoss && !this.queue.some((job) => job.observation?.type === 'loss')) {
      this.queue.unshift({ id: ++this.sequence, operation: 'capture', bytes: 0, enqueuedAt: Date.now(),
        observation: { type: 'loss', count: this.unreportedLoss, since: new Date(this.unreportedLossSince ?? Date.now()).toISOString() } })
      // A later loss starts a fresh span: its bounds and count survive the
      // in-flight marker's acknowledgement instead of stretching it.
      this.unreportedLossSince = null
      this.captures++
    }
    // Read deadlines include queue wait; permit a turn without starving capture.
    const readIndex = preferRead ? this.queue.findIndex((job) => job.operation === 'read') : -1
    let job = readIndex < 0 ? this.queue[0] : this.queue[readIndex]
    if (!job) { this.worker.unref(); return }
    if (job.operation === 'capture' && Date.now() < this.retryAt) {
      // A failing store backs capture dispatch off; reads still flow.
      if (!this.retryTimer) {
        this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.pump() }, this.retryAt - Date.now())
        this.retryTimer.unref()
      }
      return
    }
    if (readIndex < 0) this.queue.shift()
    else this.queue.splice(readIndex, 1)
    if (this.captureBatch && job.operation === 'capture' && !job.single && job.observation?.type !== 'loss') {
      const batch = [job]
      while (batch.length < LEDGER_CAPTURE_BATCH_LIMIT && this.queue[0]?.operation === 'capture'
        && !this.queue[0].single && this.queue[0].observation?.type !== 'loss') batch.push(this.queue.shift()!)
      if (batch.length > 1) job = { ...job, batch }
    }
    this.active = job
    job.dispatchedAt = performance.now()
    this.worker.ref()
    try { this.worker.postMessage({ id: job.id, operation: job.operation,
      observation: job.observation, observations: job.batch?.map(capture => capture.observation!), request: job.request } satisfies LedgerWorkerRequest) }
    catch { this.fail() }
  }

  private fail(): void {
    if (this.failed) return
    // Readiness has completed native initialization, and no dispatched
    // request means the worker is verifiably idle rather than in SQLite.
    const idle = this.ready && this.active === null
    this.failed = true
    this.ready = false
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    const worker = this.worker
    const active = this.active
    const jobs = [...(this.active ? this.active.batch ?? [this.active] : []), ...this.queue]
    this.active = null
    this.queue = []
    this.lose(jobs.filter((job) => job.operation === 'capture' && job.observation?.type !== 'loss').length, 'worker_failed', null, active)
    this.captures = 0
    this.captureBytes = 0
    this.admitted.clear()
    this.callerProjections.clear()
    for (const job of jobs) {
      if (job.operation === 'read') this.reads--
      if (!job.resolve) continue
      clearTimeout(job.timer)
      job.resolve(this.unavailable(job.request ?? { operation: 'health' }))
    }
    if (worker && idle) {
      void worker.terminate()
    } else if (worker) {
      // An active request or unfinished initialization may still be in
      // native SQLite. Keep it tracked and close cooperatively.
      worker.ref()
      if (this.unreportedLoss) worker.postMessage({ id: ++this.sequence, operation: 'capture',
        observation: { type: 'loss', count: this.unreportedLoss,
          since: new Date(this.unreportedLossSince ?? Date.now()).toISOString() } } satisfies LedgerWorkerRequest)
      worker.postMessage({ id: ++this.sequence, operation: 'close' } satisfies LedgerWorkerRequest)
    } else this.removeDevelopmentAsset()
  }

  private removeDevelopmentAsset(): void {
    if (!this.developmentDirectory) return
    rmSync(this.developmentDirectory, { recursive: true, force: true })
    this.developmentDirectory = null
  }

  private captureCaller(nativeId: string, observation: LedgerCaller): void {
    // Snapshots repeat unchanged Caller evidence while the store ignores
    // semantic duplicates, so only changed projections reach the worker queue.
    // Static running evidence then lapses under the documented staleness
    // decay instead of re-emitting on a timer.
    const projection = JSON.stringify(observation)
    if (this.callerProjections.get(nativeId) === projection) return
    // A restart forgets these projections, so its first history repeats every
    // unsettled attempt at once. The next one repeats what waits here, newest
    // Calls first, while an admission or an outcome arrives once and needs room.
    if (this.captures >= LEDGER_CALLER_BACKLOG) return
    if (this.capture(observation)) this.callerProjections.set(nativeId, projection)
  }

  observe(snapshot: AgentLogSnapshot, coverage: 'complete' | 'selected'): void {
    try {
      const pending = new Map([...this.pending, ...this.admitted])
      if (!pending.size) return
      const byCall = new Map([...pending].flatMap(([nativeId, callId]) => callId ? [[callId, nativeId] as const] : []))
      const related = new Map<string, { row: LogEntry; duplicate: boolean }>()
      // Keep at most one bounded source projection per known pending identity.
      for (const row of snapshot.entries) {
        const nativeId = row.correlation_id && pending.has(row.correlation_id) ? row.correlation_id : byCall.get(row.id)
        if (!nativeId) continue
        const prior = related.get(nativeId)
        if (!prior) related.set(nativeId, { row, duplicate: false })
        else {
          prior.duplicate = true
          if (/^(running|in_progress)$/.test(row.status)) prior.row = row
        }
      }
      const calls = new Map<string, number>()
      for (const { row } of related.values()) calls.set(row.id, 0)
      for (const row of snapshot.entries) {
        if (calls.has(row.id)) calls.set(row.id, calls.get(row.id)! + 1)
      }
      const quarantinedCalls = new Set<string>()
      const quarantinedCorrelations = new Set<string>()
      let unattributed = false
      for (const item of snapshot.quarantined) {
        if (item.id && calls.has(item.id)) quarantinedCalls.add(item.id)
        if (item.correlationId && pending.has(item.correlationId)) quarantinedCorrelations.add(item.correlationId)
        if (!item.id && !item.correlationId) unattributed = true
      }
      for (const [nativeId, { row, duplicate }] of related) {
        const correlationMatches = row.correlation_id === nativeId
        const quarantined = !correlationMatches || duplicate || (calls.get(row.id) ?? 0) > 1
          || quarantinedCalls.has(row.id) || quarantinedCorrelations.has(nativeId) || unattributed
        const observation: LedgerCaller = {
          type: 'caller', nativeId, callId: row.id, repository: row.repo,
          number: row.pr_id ? Number(row.pr_id) : null, actor: row.actor, source: row.source,
          behavior: row.behavior, expectedHead: row.expected_head, head: row.head_sha,
          status: correlationMatches ? row.status : null, action: row.action, outcome: row.outcome,
          startedAt: row.started_at_precise ?? row.started_at, completedAt: row.completed_at ?? null,
          uncertain: quarantined, mayRun: correlationMatches && /^(running|in_progress)$/.test(row.status),
          interrupted: row.error_code === 'interrupted',
        }
        this.captureCaller(nativeId, observation)
      }
      // Pages and exact searches can prove presence, but only the complete
      // history can prove that an unrelated pending Call is missing.
      if (coverage === 'selected') return
      for (const [nativeId, callId] of pending) {
        if (related.has(nativeId)) continue
        this.captureCaller(nativeId, { type: 'caller', nativeId, callId, repository: null, number: null, actor: null,
          source: null, behavior: null, expectedHead: null, head: null, status: null,
          action: null, outcome: null, startedAt: null, completedAt: null, uncertain: true, mayRun: false })
      }
    } catch { this.lose(1, 'invalid_capture') }
  }

  stop(): Promise<void> {
    if (!this.stopPromise) {
      this.stopping = true
      this.stopPromise = this.finishStop()
    }
    return this.stopPromise
  }

  /** After stop(), wait for actual exit before removing the worker's files. */
  async waitForExit(): Promise<void> {
    await this.initializing
    await this.workerExited
  }

  private async finishStop(): Promise<void> {
    if (!this.initializing && !this.worker) { this.closed = true; return }
    let timer: ReturnType<typeof setTimeout> | undefined
    if (!this.failed) await Promise.race([
      new Promise<void>((resolveClose) => {
        this.queue.push({ id: ++this.sequence, operation: 'close', bytes: 0, resolve: () => resolveClose() })
        this.pump()
      }),
      new Promise<void>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, 2_000)
        timer.unref()
      }),
    ])
    clearTimeout(timer)
    if (this.closed || this.failed) return
    // The caller's budget does not prove the native request ended. Keep
    // that worker referenced until it replies and closes its own SQLite.
    this.stopTimedOut = true
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
    this.retryAt = 0
    // Close stays after accepted captures. The stop deadline bounds the
    // caller's wait, and only the worker's acknowledgements settle the drain.
    const reads = this.queue.filter((job) => job.operation === 'read')
    this.queue = this.queue.filter((job) => job.operation !== 'read')
    for (const job of reads) {
      this.reads--
      clearTimeout(job.timer)
      job.resolve?.(this.unavailable(job.request ?? { operation: 'health' }))
    }
    this.pump()
  }
}

let observer: BehaviorLedgerObserver | null = null
export function startBehaviorLedger(options: Options = {}): Promise<void> {
  observer ??= new BehaviorLedgerObserver(options)
  return observer.start()
}
export async function stopBehaviorLedger(): Promise<void> {
  const previous = observer
  observer = null
  await previous?.stop()
  // A single in-flight capture can fail after the stop budget while no queued
  // captures remain. Logging stops after this, so wait for the worker to exit
  // and let that late shutdown loss be diagnosed while ingestion is alive.
  // stop() itself still returns within its budget; the native-stop proof pins it.
  await previous?.waitForExit()
}
export function captureBehaviorAdmission(input: Omit<LedgerAdmission, 'type'>): void {
  observer?.capture({ ...input, type: 'admit' })
}
/** Whether the ledger accepted the outcome; a refused one is counted as lost. */
export function captureBehaviorOutcome(input: Omit<LedgerResult, 'type'>): boolean {
  return observer?.capture({ ...input, type: 'result' }) ?? false
}
export function observeAgentSnapshot(snapshot: AgentLogSnapshot, coverage: 'complete' | 'selected'): void {
  observer?.observe(snapshot, coverage)
  rememberDetachedReviewRounds(snapshot.entries)
  recordCallerCompletions(snapshot)
}

// Caller-reported behavior runs, for the handling log: every completed
// agent behavior run in the snapshot that is not recorded yet. Quarantined
// rows never reach the entries, and the ref makes repeats idempotent.
function recordCallerCompletions(snapshot: AgentLogSnapshot): void {
  const completed = snapshot.entries.filter((entry) => entry.status === 'completed'
    && typeof entry.completed_at === 'string'
    && (AGENT_BEHAVIORS as readonly string[]).includes(entry.behavior ?? ''))
  if (completed.length === 0) return
  const known = new Set<string>()
  for (let i = 0; i < completed.length; i += 500) {
    const chunk = completed.slice(i, i + 500)
    const rows = db.prepare(`SELECT ref FROM handling_log WHERE ref IN (${chunk.map(() => '?').join(', ')})`)
      .all(...chunk.map((entry) => `caller:${entry.id}`)) as Array<{ ref: string }>
    for (const row of rows) known.add(row.ref)
  }
  for (const entry of completed) {
    const ref = `caller:${entry.id}`
    if (known.has(ref)) continue
    const subject = entry.repo && entry.pr_id ? `${entry.repo}#${entry.pr_id}` : entry.repo ?? entry.behavior ?? 'run'
    recordHandling({ kind: 'caller-update', source: entry.behavior as string, title: `${subject} ${entry.behavior}`,
      startedAt: entry.started_at_precise || entry.started_at, finishedAt: entry.completed_at as string,
      outcome: entry.outcome ?? 'completed', error: entry.error || null, actor: 'caller', ref },
      entry.completed_at as string)
    known.add(ref)
  }
}
export function behaviorLedgerHeartbeat(): void { observer?.capture({ type: 'heartbeat' }) }
export function readBehaviorLedger(request: LedgerRead): Promise<LedgerReadReply> {
  return observer ? observer.read(request) : Promise.resolve({ status: request.operation === 'health' ? 200 : 503,
    body: { version: 1, health: emptyHealth(), ...(request.operation === 'health' ? {} : { error: 'ledger_unavailable' }) } })
}

/** Synchronous observer state, or null before the ledger has started. */
export function behaviorLedgerSnapshot(): BehaviorLedgerSnapshot | null {
  return observer?.snapshot() ?? null
}
