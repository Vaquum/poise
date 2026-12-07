import { prepareModelClis, ProviderCliUnavailable } from './provider-clis'
import { captureBehaviorAdmission, captureBehaviorOutcome, observeAgentSnapshot } from './behavior-ledger'
// Bridge to the local `agent-interface` CLI for Swarm's data source.
//
// Log reads:
//   --logs                        → JSON array of all calls, oldest first
//   --logs --status running        → the running calls only, indexed
//   --logs --limit N [--cursor C]  → one bounded newest-first page
//   --read-response <id>          → response body, looked up by the full
//                                   call id field
//
// Everything is hash-routed now — Poise never touches the filesystem
// the agent-interface project owns.

import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { agentInterfaceRoot } from '../scripts/caller.mjs'
import { countReviewRounds, releaseIssueReviewRevision, requestIssueReviewRevision } from './db'
import { DEFAULT_PR_REVIEW_CAP, reviewRoundArgs } from './review-continuation'
import { getHeadSha, getPrAuthor } from './gh'
import { claudeAuth, ClaudeAuthReadinessError } from './claude-auth'
import { HttpError } from './http'
import { needsClaude, randomDrawStillValid, reviewChoice, type ReviewChoice } from './review-model'
import { isPlaceModel, MODEL_SLOTS, resolveSlots } from './models'
import { behaviorChainForPull } from './behavior-chain-journal'
import { completedChainReviewRounds } from './behavior-chain-decision'
import { claudeSubscriptionEnvironment, isExpectedFailure, runFile, spawnDetached } from './process'
import { withNoticeDiagnosticIdentity } from './logging-context'
import { diagnostic, diagnosticFailure } from './logging'
import { getModelSettings, requireAgentAccount } from './settings'
import { prAccounts, prAccountsMatch, prReviewer } from './pr-accounts'
import { resolveReviewCheckout, reviewPrRef } from './review-checkout'
import { ISSUE_REVIEW_BEHAVIOR, freezeAgentLogSnapshot, parseAgentLogPage, parseAgentLogRow, parseAgentLogStdout, scopedAgentLogs } from './agent-log-parse'
import type { AgentLogParseReply, AgentLogParseRequest } from './agent-log-worker'
import type { AgentLogIdentity, AgentLogSnapshot, LogEntry, QuarantinedAgentLog } from './agent-log-parse'
import { webhookEnvironment } from './github-webhook-env'

export { ISSUE_REVIEW_BEHAVIOR, freezeAgentLogSnapshot, quarantinedLogMayMatch, scopedAgentLogs } from './agent-log-parse'
export type {
  AgentLogIdentity, AgentLogSnapshot, IssueCommentReceipt, LogEntry, QuarantinedAgentLog,
} from './agent-log-parse'

const CLI = 'agent-interface'
const GH_INTERFACE = 'github-interface'

// agent-interface's DB stores some response_paths as relative
// (`data/responses/<id>.txt`) and `--read-response` reads them without
// resolving against the project root — so the CLI must be invoked with
// cwd at the agent-interface project root for those entries to work.
// That is caller/agent_interface unless AGENT_INTERFACE_ROOT names another.
function agentCwd(): string {
  return agentInterfaceRoot()
}

/** An unscoped read remains strict; scoped reads retain uncertainty in that scope. */
export async function fetchAgentLogs(
  options: { signal?: AbortSignal, identity?: AgentLogIdentity, fresh?: boolean } = {},
): Promise<LogEntry[]> {
  return scopedAgentLogs(await fetchAgentLogSnapshot(options), options.identity)
}

// A running-only read: indexed at the source, so retained history does not
// raise its cost. The status filter stays on this side too: Caller
// pre-filters, and the read is still exactly the running set when it cannot.
export async function fetchRunningAgentLogs(
  options: { signal?: AbortSignal, identity?: AgentLogIdentity, fresh?: boolean } = {},
): Promise<LogEntry[]> {
  return scopedAgentLogs(await fetchRunningAgentLogSnapshot(options), options.identity)
    .filter((entry) => entry.status === 'running')
}

// `--logs` still dumps the whole Caller log on every read, and runFile kills
// the child once stdout passes the cap below: reads work fully until then,
// then all fail at once. Warn into the workspace diagnostics at 75% of the
// cap, once until a successful history read falls below the threshold.
const AGENT_LOG_READ_CAP_BYTES = 128 * 1024 * 1024
const AGENT_LOG_CAP_WARN_BYTES = (AGENT_LOG_READ_CAP_BYTES * 3) / 4
let agentLogCapWarningActive = false

// Two lanes share nothing: a history read's seconds-long child never queues a
// current read behind it. One child runs per lane: the whole-log dump used
// to convoy a dozen children on Caller's database until each hit its 30 s
// timeout. Concurrent readers join the in-flight read, and readers arriving
// within the TTL reuse its snapshot, so a behavior tick plus open browser
// views share one read instead of spawning at the same minute boundary. A
// read-after-write caller passes fresh to queue the *next* read, which
// starts when the running one settles, so it only sees data from a child
// spawned after it called.
interface AgentLogWaiter {
  signal: AbortSignal | undefined
  onAbort: () => void
  resolve: (snapshot: AgentLogSnapshot) => void
  reject: (error: unknown) => void
}

interface AgentLogRead {
  controller: AbortController
  waiters: Set<AgentLogWaiter>
  started: boolean
  settled: boolean
  /** The lane's generation when this read started. */
  generation?: number
}

interface AgentLogLane {
  args: readonly string[]
  source: string
  running: AgentLogRead | null
  queued: AgentLogRead | null
  cached: { snapshot: AgentLogSnapshot, expiresAt: number, readAt: number } | null
  /** The latest read failed: the last snapshot no longer answers a reader at once. */
  failed?: boolean
  /** Bumped when the lane's calls changed under it (a stop): a read started
   *  before answers only its own waiters and never becomes the last snapshot. */
  generation?: number
}

const AGENT_LOG_SNAPSHOT_TTL_MS = 5_000
/** How old a running snapshot the running views take at once, read again
 *  behind the answer: under load, starting agent-interface takes seconds, and
 *  every open view polls the running lane. */
export const RUNNING_SNAPSHOT_SERVED_MS = 30_000

// History leaves out each call's progress events, the largest field: no
// reader of the whole history uses them (a call's own view reads them by its
// page, its id or the running read). A Caller from before the flag answers
// with its usage, and history is read whole, as before.
const historyAgentLogLane: AgentLogLane = {
  args: ['--logs', '--without-progress'], source: 'agent-interface --logs', running: null, queued: null, cached: null,
}
const FULL_HISTORY_ARGS: readonly string[] = ['--logs']
let historyArgs: readonly string[] = historyAgentLogLane.args

// The whole history, held between reads and brought up to date with only the
// calls Caller numbered as changed since (agent-interface --logs
// --changed-after): every refresh used to dump, transfer and parse every call
// ever made, which grows without bound. A Caller whose answer is the bare
// whole history, or its usage, is read whole as before.
interface HeldCall {
  seq: number
  /** The row as Caller printed it; dropped once it parsed into an entry,
   *  kept while quarantined, whose record names its position. */
  row: unknown
  index: number
  parsed: { entry: LogEntry } | { quarantined: QuarantinedAgentLog } | null
}
interface HeldHistory { cursor: number, calls: Map<number, HeldCall>, loadedAt: number }
interface ChangedHistoryPage {
  rows: Array<{ rowid: number, seq: number, row: unknown }>
  cursor: number
  more: boolean
  order: number[]
  newest: number
  /** Every running call as the page read it: its row changes with the clock
   *  alone (its elapsed time), so no change number marks it. */
  running: Array<{ rowid: number, seq: number, row: unknown }>
}
let heldHistory: HeldHistory | null = null
/** False once this Caller answered a changed read with the whole history or its usage. */
let changedHistoryReads = true
/** Rows per changed-call page: its JSON is read on the server's thread, so a
 *  first load after a restart comes in parts of a few megabytes. */
const CHANGED_HISTORY_PAGE_ROWS = 2000
/** Pages one read may take: the first load of a long history, with room. */
const CHANGED_HISTORY_MAX_PAGES = 1000
/** The held history is read whole again past this age, so nothing a change
 *  number missed can outlive it. */
const HELD_HISTORY_RELOAD_MS = 30 * 60_000
/** Parsing yields the server's thread past this long. */
const HISTORY_PARSE_SLICE_MS = 8

let historyReadFailure: { id: string, firstFailureAt: string, failedReads: number } | null = null

const runningAgentLogLane: AgentLogLane = {
  args: ['--logs', '--status', 'running'], source: 'agent-interface --logs --status running',
  running: null, queued: null, cached: null,
}
const selectedAgentLogLanes = new Map<string, AgentLogLane>()

// Test lifecycle: drop both lanes' cached snapshots so the next read spawns.
// Production never calls it; in-flight reads are untouched.
export function resetAgentLogCache(): void {
  historyAgentLogLane.cached = null
  historyArgs = historyAgentLogLane.args
  heldHistory = null
  changedHistoryReads = true
  runningAgentLogLane.cached = null
  for (const [key, lane] of selectedAgentLogLanes) {
    lane.cached = null
    if (!lane.running && !lane.queued) selectedAgentLogLanes.delete(key)
  }
}

/** Retained history only: never starts a read or reuses evidence after a failed read. */
export function getCachedAgentLogSnapshot(): AgentLogSnapshot | null {
  return historyAgentLogLane.failed ? null : historyAgentLogLane.cached?.snapshot ?? null
}

// Shaped like runFile's own abort rejection, minus the child-kill fields:
// the child may live on for the remaining waiters.
function agentLogAbortError(signal: AbortSignal): Error {
  const error = new Error('The operation was aborted', { cause: signal.reason })
  error.name = 'AbortError'
  return Object.assign(error, { code: 'ABORT_ERR' })
}

/** The whole history. `lastObserved` answers at once from the last snapshot
 *  and reads it again behind the answer; never-read history is read now. */
export async function fetchAgentLogSnapshot(
  options: { signal?: AbortSignal, fresh?: boolean, lastObserved?: boolean } = {},
): Promise<AgentLogSnapshot> {
  return laneAgentLogSnapshot(historyAgentLogLane, options, readHistoryAgentLogSnapshot)
}

/** Running calls. `lastObserved` answers at once from a snapshot read within
 *  `lastObservedMs` and reads it again behind the answer; an older one is
 *  read now. */
export async function fetchRunningAgentLogSnapshot(
  options: { signal?: AbortSignal, fresh?: boolean, lastObserved?: boolean, lastObservedMs?: number } = {},
): Promise<AgentLogSnapshot> {
  return laneAgentLogSnapshot(runningAgentLogLane, options, readRunningAgentLogSnapshot)
}

async function laneAgentLogSnapshot(
  lane: AgentLogLane,
  options: { signal?: AbortSignal, fresh?: boolean, lastObserved?: boolean, lastObservedMs?: number },
  read: (signal: AbortSignal) => Promise<AgentLogSnapshot>,
): Promise<AgentLogSnapshot> {
  // A caller that is already gone never joins work it cannot use.
  options.signal?.throwIfAborted()
  if (!options.fresh && lane.cached && Date.now() < lane.cached.expiresAt) return lane.cached.snapshot
  // A reader that takes the last snapshot gets it at once, past its time, and
  // the lane reads again behind it.
  // A refresh that failed is reported by the next read, never hidden behind the last snapshot.
  if (options.lastObserved && !options.fresh && lane.cached && !lane.failed
    && (options.lastObservedMs === undefined || Date.now() - lane.cached.readAt <= options.lastObservedMs)) {
    if (!lane.running) startLaneAgentLogRead(lane, createLaneAgentLogRead(lane), read)
    return lane.cached.snapshot
  }
  // A read started before the lane's calls changed is not joined: the next one is.
  const current = lane.running !== null && lane.running.generation === (lane.generation ?? 0)
  const target = lane.running
    ? (!options.fresh && current ? lane.running : (lane.queued ?? createLaneAgentLogRead(lane)))
    : startLaneAgentLogRead(lane, createLaneAgentLogRead(lane), read)
  return new Promise<AgentLogSnapshot>((resolve, reject) => {
    const waiter: AgentLogWaiter = { signal: options.signal, onAbort: () => {}, resolve, reject }
    const signal = waiter.signal
    if (signal) {
      waiter.onAbort = () => {
        target.waiters.delete(waiter)
        if (target.waiters.size === 0 && !target.settled) {
          if (!target.started) {
            // Dropped before it ever spawned.
            if (lane.queued === target) lane.queued = null
          } else {
            // Clear synchronously so a caller arriving during kill
            // teardown spawns fresh instead of joining a dying child.
            target.controller.abort()
            if (lane.running === target) {
              lane.running = null
              promoteLaneAgentLogRead(lane, read)
            }
          }
        }
        reject(agentLogAbortError(signal))
      }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
    }
    target.waiters.add(waiter)
  })
}

function createLaneAgentLogRead(lane: AgentLogLane): AgentLogRead {
  const read: AgentLogRead = { controller: new AbortController(), waiters: new Set(), started: false, settled: false }
  if (lane.running) lane.queued = read
  return read
}

function startLaneAgentLogRead(
  lane: AgentLogLane,
  read: AgentLogRead,
  readSnapshot: (signal: AbortSignal) => Promise<AgentLogSnapshot>,
): AgentLogRead {
  read.started = true
  read.generation = lane.generation ?? 0
  lane.running = read
  readSnapshot(read.controller.signal).then(
    (snapshot) => {
      if (read.generation === (lane.generation ?? 0)) {
        const readAt = Date.now()
        lane.cached = { snapshot, expiresAt: readAt + AGENT_LOG_SNAPSHOT_TTL_MS, readAt }
        lane.failed = false
      }
      settleLaneAgentLogRead(lane, read, { snapshot }, readSnapshot)
    },
    (error) => {
      if (!read.controller.signal.aborted) lane.failed = true
      settleLaneAgentLogRead(lane, read, { error }, readSnapshot)
    },
  )
  return read
}

function promoteLaneAgentLogRead(
  lane: AgentLogLane,
  readSnapshot: (signal: AbortSignal) => Promise<AgentLogSnapshot>,
): void {
  // A queued read starts even after a failure: its waiters arrived for
  // data, and the running read's failure is not theirs.
  if (lane.queued && !lane.running) {
    const next = lane.queued
    lane.queued = null
    startLaneAgentLogRead(lane, next, readSnapshot)
  }
}

function settleLaneAgentLogRead(
  lane: AgentLogLane,
  read: AgentLogRead,
  outcome: { snapshot: AgentLogSnapshot } | { error: unknown },
  readSnapshot: (signal: AbortSignal) => Promise<AgentLogSnapshot>,
): void {
  read.settled = true
  if (lane.running === read) lane.running = null
  for (const waiter of read.waiters) {
    read.waiters.delete(waiter)
    // Completion wins over a racing abort once the read has settled,
    // matching a directly linked child.
    waiter.signal?.removeEventListener('abort', waiter.onAbort)
    if ('snapshot' in outcome) waiter.resolve(outcome.snapshot)
    else waiter.reject(copyAgentLogError(outcome.error))
  }
  promoteLaneAgentLogRead(lane, readSnapshot)
}

// Each waiter gets its own error object, as if it had spawned its own
// child: sharing one object would attribute it to whichever waiter's
// diagnostic context logged it last.
function copyAgentLogError(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return new Error(typeof error === 'string' ? error : 'agent-interface --logs failed without an Error', { cause: error })
  }
  const copy = new Error(error.message, { cause: error })
  copy.name = error.name
  copy.stack = error.stack
  const source = error as unknown as Record<string, unknown>
  const target = copy as unknown as Record<string, unknown>
  for (const field of ['code', 'errno', 'killed', 'signal', 'stdout', 'stderr']) {
    if (source[field] !== undefined) target[field] = source[field]
  }
  return copy
}

/** A changed-call read's page, or null when the answer is no page: then it is
 *  what a Caller without the read printed for it, its whole history, and is
 *  decoded as one, with that read's own errors. */
function parseChangedHistoryPage(stdout: string): ChangedHistoryPage | null {
  let value: unknown
  try { value = JSON.parse(stdout.trim()) } catch { return null }
  const page = value as Partial<ChangedHistoryPage> | null
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0
  const calls = (items: unknown): boolean => Array.isArray(items)
    && items.every((item) => item !== null && typeof item === 'object' && count(item.rowid) && item.rowid > 0 && count(item.seq))
  if (!page || typeof page !== 'object' || Array.isArray(page) || !calls(page.rows) || !count(page.cursor)
    || typeof page.more !== 'boolean' || !Array.isArray(page.order) || !page.order.every((rowid) => count(rowid) && rowid > 0)
    || !count(page.newest) || (page.running !== undefined && !calls(page.running))) {
    return null
  }
  return { ...page, running: page.running ?? [] } as ChangedHistoryPage
}

/** The whole history from the held calls in Caller's order, parsed as one
 *  whole read would parse it: a call is parsed again when it changed, or when
 *  it is quarantined and its position moved. */
async function assembleHeldHistory(held: HeldHistory, order: readonly number[], signal: AbortSignal): Promise<AgentLogSnapshot> {
  const entries: LogEntry[] = []
  const quarantined: QuarantinedAgentLog[] = []
  let slice = performance.now()
  for (let index = 0; index < order.length; index++) {
    const call = held.calls.get(order[index])!
    if (!call.parsed || ('quarantined' in call.parsed && call.index !== index)) {
      if (performance.now() - slice > HISTORY_PARSE_SLICE_MS) {
        await new Promise((resolve) => setImmediate(resolve))
        signal.throwIfAborted()
        slice = performance.now()
      }
      call.parsed = parseAgentLogRow(call.row, index)
      call.index = index
      if ('entry' in call.parsed) {
        Object.freeze(call.parsed.entry)
        call.row = null
      } else Object.freeze(call.parsed.quarantined)
    }
    if ('entry' in call.parsed) entries.push(call.parsed.entry)
    else quarantined.push(call.parsed.quarantined)
  }
  entries.reverse()
  // Each new row froze as it parsed; the arrays and the snapshot freeze here.
  Object.freeze(entries)
  Object.freeze(quarantined)
  return Object.freeze({ entries, quarantined })
}

/** The whole history through changed-call reads, or the whole history Caller
 *  printed instead (it reads no changes), or null when it does not know the
 *  read. */
async function readChangedHistory(signal: AbortSignal): Promise<{ snapshot: AgentLogSnapshot } | { stdout: string } | null> {
  const source = 'agent-interface --logs --changed-after'
  const now = Date.now()
  let held = heldHistory && now - heldHistory.loadedAt < HELD_HISTORY_RELOAD_MS ? heldHistory : null
  // A replaced database, or a call the held history lacks, is read from 0 once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const reading: HeldHistory = held ?? { cursor: 0, calls: new Map(), loadedAt: now }
    let order: number[] | null = null
    for (let pages = 0; ; pages++) {
      if (pages >= CHANGED_HISTORY_MAX_PAGES) throw new Error(`${source} did not reach the newest change`)
      let stdout: string
      try {
        ({ stdout } = await spawnAgentLogRead(['--logs', '--without-progress', '--changed-after', String(reading.cursor),
          '--limit', String(CHANGED_HISTORY_PAGE_ROWS)], signal))
      } catch (error) {
        if (!signal.aborted && callerUsageError(error)) return null
        throw error
      }
      const page = parseChangedHistoryPage(stdout)
      if (!page) return { stdout }
      if (page.newest < reading.cursor) break
      for (const item of page.rows) {
        if (reading.calls.get(item.rowid)?.seq !== item.seq) reading.calls.set(item.rowid, { seq: item.seq, row: item.row, index: -1, parsed: null })
      }
      // Running calls are taken as this page read them, changed or not.
      for (const item of page.running) reading.calls.set(item.rowid, { seq: item.seq, row: item.row, index: -1, parsed: null })
      reading.cursor = page.cursor
      if (!page.more) {
        order = page.order
        break
      }
    }
    // Calls are never deleted: the order names every held call, and nothing else.
    if (order && order.length === reading.calls.size && order.every((rowid) => reading.calls.has(rowid))) {
      heldHistory = reading
      return { snapshot: await assembleHeldHistory(reading, order, signal) }
    }
    held = null
    heldHistory = null
  }
  throw new Error(`${source} returned a history that does not add up`)
}

async function readHistoryAgentLogSnapshot(signal: AbortSignal): Promise<AgentLogSnapshot> {
  const startedAt = Date.now()
  let stdout = ''
  let snapshot: AgentLogSnapshot
  try {
    const changed = changedHistoryReads ? await readChangedHistory(signal) : null
    if (changed && 'snapshot' in changed) snapshot = changed.snapshot
    else {
      // This Caller reads no changes: it printed the whole history, or knows no such read.
      changedHistoryReads = false
      if (changed) stdout = changed.stdout
      else {
        try {
          ({ stdout } = await spawnAgentLogRead(historyArgs, signal))
        } catch (error) {
          if (historyArgs === FULL_HISTORY_ARGS || !callerUsageError(error)) throw error
          historyArgs = FULL_HISTORY_ARGS
          ;({ stdout } = await spawnAgentLogRead(historyArgs, signal))
        }
      }
      snapshot = await decodeAgentLogSnapshot(stdout, historyAgentLogLane.source, signal)
    }
  } catch (error) {
    if (!signal.aborted) {
      historyReadFailure ??= { id: randomUUID(), firstFailureAt: new Date().toISOString(), failedReads: 0 }
      historyReadFailure.failedReads += 1
      diagnosticFailure('agent.logs.history', error, {
        behavior: 'agent-logs', correlationId: historyReadFailure.id,
        repository: null, target: null, account: null,
        firstFailureAt: historyReadFailure.firstFailureAt, failedReads: historyReadFailure.failedReads,
        command: historyAgentLogLane.source, cwd: agentCwd(), maxOutputBytes: AGENT_LOG_READ_CAP_BYTES,
        elapsedMs: Date.now() - startedAt, timeoutMs: 30_000,
      }, { condition: historyReadFailure.id })
    }
    throw error
  }
  if (historyReadFailure) {
    diagnostic({ level: 'warning', operation: 'agent.logs.history.recovered',
      condition: historyReadFailure.id, correlationId: historyReadFailure.id,
      behavior: 'agent-logs', repository: null, target: null, account: null,
      message: 'Caller history read recovered; original Call evidence still governs reconciliation',
      context: { ...historyReadFailure, recoveredAt: new Date().toISOString() } })
    historyReadFailure = null
  }
  observeAgentSnapshot(snapshot, 'complete')
  if (stdout) warnAgentLogCap(stdout, snapshot.entries.length + snapshot.quarantined.length)
  return snapshot
}

async function readRunningAgentLogSnapshot(signal: AbortSignal): Promise<AgentLogSnapshot> {
  let stdout: string
  try {
    ({ stdout } = await spawnAgentLogRead(runningAgentLogLane.args, signal))
  } catch (error) {
    throw callerUpdateError(runningAgentLogLane.args, error) ?? error
  }
  return decodeAgentLogSnapshot(stdout, runningAgentLogLane.source, signal)
}

function spawnAgentLogRead(args: readonly string[], signal: AbortSignal | undefined): Promise<{ stdout: string }> {
  // The child serves every waiter, so it runs under the shared read's own
  // diagnostic identity — never the AsyncLocalStorage context of whoever
  // started the preceding read, whose correlationId would otherwise own
  // this read's timeouts. Absent fields stay null: diagnostics persist ''
  // as a distinct value, not as absence.
  return withNoticeDiagnosticIdentity({
    correlationId: randomUUID(),
    behavior: 'agent-logs',
    repository: null,
    target: null,
    account: null,
  }, () => runFile(CLI, args, {
    cwd: agentCwd(),
    timeoutMs: 30_000,
    maxOutputBytes: AGENT_LOG_READ_CAP_BYTES,
    signal,
    reportFailure: args !== historyAgentLogLane.args && args !== FULL_HISTORY_ARGS && !args.includes('--changed-after'),
  }))
}

// An older Caller answers the new flags with its usage text. Name the fix;
// anything else is a real failure and passes through untouched.
/** Caller answered with its usage text: it does not know these flags. */
function callerUsageError(error: unknown): boolean {
  const stderr = (error as { stderr?: unknown } | null)?.stderr
  return typeof stderr === 'string' && stderr.includes('usage:')
}

function callerUpdateError(args: readonly string[], error: unknown): Error | null {
  if (args.length < 2) return null
  if (!callerUsageError(error)) return null
  const feature = args.includes('--status') ? 'running-only'
    : args.includes('--limit') ? 'paged' : 'selected'
  return new Error(`Update Caller: ${feature} log reads are unavailable`, { cause: error })
}

// Decoding moves off the event loop past this size. Measured on this tree:
// 6,276 rows (4 MB) decode inline in ~60 ms, a whole loop block; the worker
// halves the main-thread cost to the two structured-clone trips, and below
// 1 MB inline wins outright (~15 ms against the worker's ~150 ms boot).
const AGENT_LOG_WORKER_PARSE_BYTES = 1024 * 1024
const AGENT_LOG_PARSE_TIMEOUT_MS = 30_000

async function decodeAgentLogSnapshot(stdout: string, source: string, signal?: AbortSignal): Promise<AgentLogSnapshot> {
  if (Buffer.byteLength(stdout, 'utf8') < AGENT_LOG_WORKER_PARSE_BYTES) {
    return freezeAgentLogSnapshot(parseAgentLogStdout(stdout, source))
  }
  signal?.throwIfAborted()
  const asset = await agentLogWorkerAssetUrl()
  let worker: Worker | undefined
  try {
    signal?.throwIfAborted()
    return await new Promise<AgentLogSnapshot>((resolve, reject) => {
      worker = new Worker(asset.url)
      worker.unref()
      let settled = false
      const timer = setTimeout(() => fail(new Error(`${source} parse timed out`)), AGENT_LOG_PARSE_TIMEOUT_MS)
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(error)
      }
      const onAbort = () => fail(agentLogAbortError(signal!))
      signal?.addEventListener('abort', onAbort, { once: true })
      worker.once('message', (reply: AgentLogParseReply) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (reply?.ok) {
          try { resolve(freezeAgentLogSnapshot(reply.snapshot)) }
          catch (error) { reject(error) }
        } else {
          reject(Object.assign(
            new Error(reply?.error?.message ?? `${source} parse failed`,
              { cause: reply?.error?.causeMessage ?? undefined }),
            { name: reply?.error?.name ?? 'Error' }))
        }
      })
      worker.once('error', fail)
      worker.once('exit', (code) => fail(new Error(`${source} parse worker stopped (exit ${code})`)))
      worker.postMessage({ stdout, source } satisfies AgentLogParseRequest)
    })
  } finally {
    try { await worker?.terminate() } finally { await asset.release() }
  }
}

let agentLogWorkerAsset: URL | null = null
interface DevelopmentLogWorkerAsset { url: URL, dir: string, users: number }
let agentLogWorkerBuild: Promise<DevelopmentLogWorkerAsset> | null = null

async function agentLogWorkerAssetUrl(): Promise<{ url: URL, release: () => Promise<void> }> {
  if (agentLogWorkerAsset) return { url: agentLogWorkerAsset, release: () => Promise.resolve() }
  const built = new URL('./agent-log-worker.js', import.meta.url)
  if (existsSync(built)) {
    agentLogWorkerAsset = built
    return { url: built, release: () => Promise.resolve() }
  }
  const source = new URL('./agent-log-worker.ts', import.meta.url)
  if (process.env.NODE_ENV === 'production' || !existsSync(source)) {
    throw new Error('The agent-log parse worker asset is missing')
  }
  const building = agentLogWorkerBuild ??= buildDevelopmentLogWorker(source)
  let asset: DevelopmentLogWorkerAsset
  try { asset = await building }
  catch (error) { if (agentLogWorkerBuild === building) agentLogWorkerBuild = null; throw error }
  asset.users += 1
  let released = false
  return { url: asset.url, release: async () => {
    if (released) return
    released = true
    if (--asset.users === 0) {
      if (agentLogWorkerBuild === building) agentLogWorkerBuild = null
      await rm(asset.dir, { recursive: true, force: true })
    }
  } }
}

async function buildDevelopmentLogWorker(source: URL): Promise<DevelopmentLogWorkerAsset> {
  const dir = await mkdtemp(join(tmpdir(), 'poise-agent-log-parse-'))
  const output = join(dir, 'worker.mjs')
  try {
    // Only builtins remain external; the development asset needs no dependency-tree location.
    const { build } = await import('esbuild')
    await build({ entryPoints: [fileURLToPath(source)], outfile: output, bundle: true,
      platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
    return { url: pathToFileURL(output), dir, users: 0 }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

export interface AgentLogSelection {
  latest: Array<{ behavior: string, source: string, owner: string }>
  ids: string[]
  correlations?: string[]
  pull?: { repository: string, number: number, limit: number }
}

export async function fetchSelectedAgentLogSnapshot(
  selection: AgentLogSelection,
  options: { signal?: AbortSignal, fresh?: boolean, lastObserved?: boolean } = {},
): Promise<AgentLogSnapshot> {
  return selectedAgentLogSnapshot(['--logs', '--select', JSON.stringify(selection)], options)
}

export async function fetchAgentLogsSince(
  after: string,
  selection: { session: string, behavior: string, prompt: string },
  options: { signal?: AbortSignal, fresh?: boolean } = {},
): Promise<AgentLogSnapshot> {
  return selectedAgentLogSnapshot(['--logs', '--after', after, '--session', selection.session,
    '--behavior', selection.behavior, '--prompt', selection.prompt], options)
}

// One exact call by id for Swarm's settled-running refresh. A primary-key
// read, so retained history never raises its cost. Observes like history
// pages: a run that finished outside the newest page still records its
// completion. Other selected readers keep their existing behavior.
export async function fetchAgentLogById(
  id: string,
  options: { signal?: AbortSignal, fresh?: boolean } = {},
): Promise<AgentLogSnapshot> {
  if (!/^[0-9a-fA-F]{32}$/.test(id)) throw new Error('agent call id must be 32 hex characters')
  const snapshot = await selectedAgentLogSnapshot(['--logs', '--id', id.toLowerCase()], options)
  observeAgentSnapshot(snapshot, 'selected')
  return snapshot
}

export interface AgentLogPage extends AgentLogSnapshot {
  nextCursor: string | null
  total: number
}

// One bounded history page for Swarm: newest-first rows behind a stable
// cursor, with an exact total that counts without loading. Reuses the
// per-args lanes, so concurrent identical pages share one child and the
// running lane never queues behind history. The page object extends the
// snapshot the lane caches; co-waiters alias it frozen.
export async function fetchAgentLogPage(
  limit: number,
  cursor: string | null,
  filter: { org?: string, search?: string } = {},
  options: { signal?: AbortSignal, fresh?: boolean } = {},
): Promise<AgentLogPage> {
  const args = ['--logs', '--limit', String(limit)]
  if (cursor !== null) args.push('--cursor', cursor)
  if (filter.org !== undefined) args.push('--org', filter.org)
  if (filter.search !== undefined) args.push('--search', filter.search)
  const key = JSON.stringify(args)
  let lane = selectedAgentLogLanes.get(key)
  if (!lane) {
    for (const [oldKey, old] of selectedAgentLogLanes) {
      if (!old.running && !old.queued && (!old.cached || Date.now() >= old.cached.expiresAt || selectedAgentLogLanes.size >= 32)) selectedAgentLogLanes.delete(oldKey)
    }
    if (selectedAgentLogLanes.size >= 32) throw new Error('agent log selection capacity is full; retry after current reads settle')
    lane = { args, source: 'agent-interface --logs paged read', running: null, queued: null, cached: null }
    selectedAgentLogLanes.set(key, lane)
  }
  const source = lane.source
  const snapshot = await laneAgentLogSnapshot(lane, options, async signal => {
    let stdout: string
    try { ({ stdout } = await spawnAgentLogRead(args, signal)) }
    catch (error) { throw callerUpdateError(args, error) ?? error }
    const page = parseAgentLogPage(stdout, source)
    // Swarm history previously arrived as whole-log snapshots; paged reads
    // still feed Caller-completion recording and pending projections.
    observeAgentSnapshot(page, 'selected')
    return freezeAgentLogSnapshot(page)
  })
  return snapshot as AgentLogPage
}

export async function fetchAgentLogWatermark(): Promise<string> {
  const args = ['--logs', '--watermark']
  let stdout: string
  try { ({ stdout } = await spawnAgentLogRead(args, undefined)) }
  catch (error) { throw callerUpdateError(args, error) ?? error }
  const value = JSON.parse(stdout) as { cursor?: unknown } | null
  if (!value || typeof value.cursor !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value.cursor)) {
    throw new Error('agent-interface --logs --watermark returned an invalid insertion boundary')
  }
  return value.cursor
}

async function selectedAgentLogSnapshot(
  args: readonly string[], options: { signal?: AbortSignal, fresh?: boolean, lastObserved?: boolean },
): Promise<AgentLogSnapshot> {
  const key = JSON.stringify(args)
  let lane = selectedAgentLogLanes.get(key)
  if (!lane) {
    for (const [oldKey, old] of selectedAgentLogLanes) {
      if (!old.running && !old.queued && (!old.cached || Date.now() >= old.cached.expiresAt || selectedAgentLogLanes.size >= 32)) selectedAgentLogLanes.delete(oldKey)
    }
    if (selectedAgentLogLanes.size >= 32) throw new Error('agent log selection capacity is full; retry after current reads settle')
    lane = { args, source: 'agent-interface --logs selected read', running: null, queued: null, cached: null }
    selectedAgentLogLanes.set(key, lane)
  }
  const source = lane.source
  return laneAgentLogSnapshot(lane, options, async signal => {
    let stdout: string
    try { ({ stdout } = await spawnAgentLogRead(args, signal)) }
    catch (error) { throw callerUpdateError(args, error) ?? error }
    return decodeAgentLogSnapshot(stdout, source, signal)
  })
}

function warnAgentLogCap(stdout: string, rows: number): void {
  const bytes = Buffer.byteLength(stdout, 'utf8')
  if (bytes < AGENT_LOG_CAP_WARN_BYTES) {
    agentLogCapWarningActive = false
    return
  }
  if (agentLogCapWarningActive) return
  agentLogCapWarningActive = true
  diagnostic({ level: 'warning', operation: 'agent.logs.cap', condition: 'agent_logs_read_cap',
    message: `agent-interface --logs is ${bytes} bytes (${rows} row${rows === 1 ? '' : 's'}), past 75% of the ${AGENT_LOG_READ_CAP_BYTES}-byte read cap`,
    resources: { bytes, rows, cap: AGENT_LOG_READ_CAP_BYTES } })
}

// Fetch one response body by the full 32-hex call id. agent-interface also
// accepts prefixes, but those become ambiguous as the log grows.
export type AgentResponse = { id: string, body: string }
  | { id: string, disposition: 'unavailable', reason: string }

export async function fetchAgentResponse(callId: string, readerPurpose: string): Promise<AgentResponse> {
  if (!/^[0-9a-fA-F]{32}$/.test(callId)) {
    throw new Error('invalid agent call id')
  }
  const unavailable = (stdout: string): Extract<AgentResponse, { disposition: string }> | null => {
    try {
      const value = JSON.parse(stdout) as { id?: unknown, disposition?: unknown, reason?: unknown }
      return value?.id === callId.toLowerCase() && value.disposition === 'unavailable'
        && typeof value.reason === 'string' && value.reason.length > 0
        ? { id: callId, disposition: 'unavailable', reason: value.reason } : null
    } catch { return null }
  }
  try {
    const { stdout } = await runFile(CLI, ['--read-response', callId], {
      cwd: agentCwd(), timeoutMs: 30_000, maxOutputBytes: 32 * 1024 * 1024,
      callId, readerPurpose,
      expected: readerPurpose === 'history' ? { codes: [3], stderr: /^$/, stdout: value => unavailable(value) !== null } : undefined,
    })
    return { id: callId, body: stdout }
  } catch (error) {
    if (isExpectedFailure(error)) {
      const result = unavailable((error as { stdout: string }).stdout)
      if (result) return result
    }
    throw error
  }
}

export async function fetchAgentReasoning(callId: string): Promise<{ id: string, body: string }> {
  if (!/^[0-9a-fA-F]{32}$/.test(callId)) throw new Error('invalid agent call id')
  const { stdout } = await runFile(CLI, ['--read-reasoning', callId.toLowerCase()], {
    cwd: agentCwd(), timeoutMs: 30_000, maxOutputBytes: 512 * 1024,
  })
  return { id: callId, body: stdout }
}

// Stop a running call. Caller owns the process: `agent-interface --stop`
// signals the call's process group and closes its row as failed with
// error_code "stopped". Used by the Swarm view's Stop column.
export interface StopResult { id: string, stopped: boolean, status: string, error_code?: string | null }

export async function stopAgentJob(callId: string): Promise<StopResult> {
  if (!/^[0-9a-fA-F]{32}$/.test(callId)) throw new HttpError(400, 'invalid agent call id')
  const { stdout } = await runFile(CLI, ['--stop', callId.toLowerCase()], {
    cwd: agentCwd(), timeoutMs: 30_000, maxOutputBytes: 64 * 1024,
  })
  let result: unknown
  try { result = JSON.parse(stdout) } catch { throw new Error('Update Caller: stopping a run is unavailable') }
  const value = result as Record<string, unknown>
  if (typeof value?.id !== 'string' || typeof value.stopped !== 'boolean' || typeof value.status !== 'string') {
    throw new Error('Update Caller: stopping a run is unavailable')
  }
  // A stopped run must not stay in the running views' last snapshot, nor
  // come back with a read that started before it stopped.
  if (value.stopped) {
    runningAgentLogLane.cached = null
    runningAgentLogLane.generation = (runningAgentLogLane.generation ?? 0) + 1
  }
  return { id: value.id, stopped: value.stopped, status: value.status, error_code: typeof value.error_code === 'string' ? value.error_code : null }
}

function completedPrReviewRounds(repo: string, number: number): number {
  const standalone = countReviewRounds(repo, number)
  const chain = behaviorChainForPull(repo, number)
  return chain ? completedChainReviewRounds(chain, undefined, standalone) : standalone
}

function observeDetachedReview(correlationId: string): void {
  void fetchSelectedAgentLogSnapshot({ latest: [], ids: [], correlations: [correlationId] }, { fresh: true })
    .then(snapshot => observeAgentSnapshot(snapshot, 'selected'))
    .catch(error => diagnosticFailure('agent-interface.review-receipt', error, { correlationId }, { level: 'warning' }))
}

async function preparePrReviewer(place: 'pr_review' | 'pr_approve', choice: ReviewChoice) {
  const { catalog } = choice
  const slots = resolveSlots(catalog, getModelSettings().slots)
  const candidates = [...new Set([choice.model, choice.recovery, ...MODEL_SLOTS.map(slot => slots[slot])])]
    .filter(model => isPlaceModel(catalog, place, model))
  const unavailable = new Set<string>()
  for (const model of candidates) {
    if (unavailable.has(model)) continue
    const recovery = candidates.find(identity => identity !== model && !unavailable.has(identity)) ?? model
    const claude = needsClaude(catalog, model)
    try {
      if (claude) await claudeAuth.requireReady()
      const modelCliEnv = await prepareModelClis(catalog, [model, recovery], true)
      return { model, recovery, claude, modelCliEnv }
    } catch (error) {
      if (!(error instanceof ProviderCliUnavailable || error instanceof ClaudeAuthReadinessError)) throw error
      const provider = catalog.models.find(entry => entry.identity === model)?.provider
      for (const entry of catalog.models) if (entry.provider === provider) unavailable.add(entry.identity)
      if (!candidates.some(identity => !unavailable.has(identity))) throw error
    }
  }
  throw new Error('No configured PR reviewer is available')
}

// Kick off `agent-interface --pr-review #<num> --pwd <local-checkout>`.
// The underlying claude run takes minutes; we spawn detached and return
// immediately. The user watches progress in the Swarm view (the agent
// call lands as a new entry with status='running' the moment track()
// fires upstream, then settles to completed/failed).
export async function triggerPrReview(
  prUrl: string,
  reviewCap = DEFAULT_PR_REVIEW_CAP,
): Promise<{ ok: true, source: string, correlationId: string }> {
  const m = String(prUrl || '').match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/)
  if (!m) throw new Error('not a github PR url')
  const [, owner, repo, num] = m
  const repoFullName = `${owner}/${repo}`
  const completed = completedPrReviewRounds(repoFullName, Number(num))
  if (completed >= reviewCap) throw new HttpError(409, `All ${reviewCap} PR review rounds are complete`)
  const accounts = prAccounts()
  const author = await getPrAuthor(repoFullName, Number(num), accounts.agent)
    .catch(() => getPrAuthor(repoFullName, Number(num), accounts.me))
  const actor = prReviewer(author, true)
  const choice = await reviewChoice('pr_review')
  const { model, recovery, claude, modelCliEnv } = await preparePrReviewer('pr_review', choice)
  const { slot } = choice
  const expectedHead = await getHeadSha(repoFullName, Number(num), { actor })
  const pwd = await resolveReviewCheckout(owner, repo, Number(num), actor, expectedHead)
  const source = 'poise:manual-review'
  const correlationId = randomUUID()

  if (claude) await claudeAuth.requireReady()
  // The final lookup runs first: the checks below catch anything that changed
  // while it was out, including account swaps during the lookup itself. A
  // Random draw varies per read, so it revalidates membership in the current
  // runnable slots instead of identity with a fresh draw.
  const stored = getModelSettings().places?.['pr_review']?.slot ?? 'primary'
  const selectedModel = stored === 'random' ? null : (await reviewChoice('pr_review')).model
  const drawValid = stored === 'random' ? await randomDrawStillValid('pr_review', choice.model) : selectedModel === choice.model
  if (!prAccountsMatch(accounts) || prReviewer(author, true) !== actor) throw new Error('GitHub accounts changed; retry the review')
  if (!drawValid) throw new Error('Review model changed; retry the request')
  captureBehaviorAdmission({ admissionKey: correlationId, nativeId: correlationId,
    behavior: 'review-new-prs', source, owner, actor, repository: repoFullName,
    number: Number(num), head: expectedHead, slot, plannedSlots: [slot], startedAt: new Date().toISOString() })
  try { await spawnDetached(CLI, [
    '--pr-review',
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
    correlationId,
    '--pwd',
    pwd,
    ...reviewRoundArgs(completed, reviewCap),
  ], {
    cwd: agentCwd(),
    env: { ...claudeSubscriptionEnvironment(), ...modelCliEnv, ...webhookEnvironment() },
    onExit: (result) => {
      if (claude) claudeAuth.observeProcessFailure(result)
      observeDetachedReview(correlationId)
    },
  }) } catch (error) {
    captureBehaviorOutcome({ nativeId: correlationId, state: 'failed', activity: 'settled', stateSource: 'native', outcome: 'spawn_failed' })
    throw error
  }
  return { ok: true, source, correlationId }
}

// The scheduler's eligibility check for a replay (server/behaviors.ts
// admitReplay): it reads the target fresh and throws when the scheduler would
// not act on it. Passed in rather than imported, so this bridge to Caller does
// not depend on the behavior runtime.
export type ReplayAdmission = (behavior: 'pr_review' | 'pr_approve' | 'issue_review', repo: string, number: number) => Promise<{ author: string, actor: string, accounts: ReturnType<typeof prAccounts>, reviewEnvironment?: NodeJS.ProcessEnv, reviewCap?: number } | void>

// Replay an existing agent-interface job — used by the Swarm view's
// Replay column. The frontend sends the row's `behavior` + `repo` +
// `pr_id`; we map behavior → CLI flag and re-spawn the same command
// with the repo's local checkout as --pwd. A new row will appear in
// `agent-interface --logs` for the new run; the existing row is
// untouched. pr_review, pr_approve and issue_review are replayable
// through this path — other behaviors aren't exposed as standalone CLI
// invocations today. Nothing is prepared or launched before `admit` passes.
export async function replayAgentJob(input: {
  behavior?: string,
  repo?: string,
  pr_id?: string | number,
}, admit: ReplayAdmission): Promise<{ ok: true, source: string, correlationId: string, revision?: string, deduped?: true }> {
  const behavior = String(input.behavior || '')
  const repo = String(input.repo || '')
  const prId = String(input.pr_id || '')
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error('repo must be owner/name')
  if (!/^[1-9]\d*$/.test(prId))          throw new Error('pr_id must be a positive integer')

  if (behavior === ISSUE_REVIEW_BEHAVIOR) {
    await admit(behavior, repo, Number(prId))
    return replayIssueReview(repo, prId)
  }

  let flag: string
  if (behavior === 'pr_review')       flag = '--pr-review'
  else if (behavior === 'pr_approve') flag = '--pr-approve'
  else throw new Error(`behavior "${behavior}" is not replayable`)

  const admission = await admit(behavior, repo, Number(prId))
  if (!admission) throw new Error('Replay admission returned no PR author')
  const actor = admission.actor
  if (!prAccountsMatch(admission.accounts) || prReviewer(admission.author) !== actor) throw new Error('GitHub accounts changed; retry the replay')
  const reviewCap = admission.reviewCap ?? DEFAULT_PR_REVIEW_CAP
  const completed = completedPrReviewRounds(repo, Number(prId))
  if (behavior === 'pr_review' && completed >= reviewCap) throw new HttpError(409, `All ${reviewCap} PR review rounds are complete`)
  const capFlags = reviewRoundArgs(completed, reviewCap)
  const place = behavior === 'pr_review' ? 'pr_review' : 'pr_approve'
  const choice = await reviewChoice(place)
  const { model, recovery, claude, modelCliEnv } = await preparePrReviewer(place, choice)
  const { slot } = choice
  const [owner, repoName] = repo.split('/', 2)
  const expectedHead = await getHeadSha(repo, Number(prId), { actor })
  const pwd = await resolveReviewCheckout(owner, repoName, Number(prId), actor, expectedHead)
  const source = 'poise:replay'
  const correlationId = randomUUID()
  if (claude) await claudeAuth.requireReady()
  // The final lookup runs first: the checks below catch anything that changed
  // while it was out, including account swaps during the lookup itself. A
  // Random draw varies per read, so it revalidates membership in the current
  // runnable slots instead of identity with a fresh draw.
  const stored = getModelSettings().places?.[place]?.slot ?? 'primary'
  const selectedModel = stored === 'random' ? null : (await reviewChoice(place)).model
  const drawValid = stored === 'random' ? await randomDrawStillValid(place, choice.model) : selectedModel === choice.model
  if (!prAccountsMatch(admission.accounts) || prReviewer(admission.author) !== actor) throw new Error('GitHub accounts changed; retry the replay')
  if (!drawValid) throw new Error('Review model changed; retry the request')
  captureBehaviorAdmission({ admissionKey: correlationId, nativeId: correlationId,
    behavior: behavior === 'pr_review' ? 'review-new-prs' : 'approve-prs', source, owner, actor,
    repository: repo, number: Number(prId), head: expectedHead, slot, plannedSlots: [slot], startedAt: new Date().toISOString() })
  try { await spawnDetached(CLI, [
    flag,
    reviewPrRef(pwd, owner, repoName, Number(prId)),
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
    correlationId,
    '--pwd',
    pwd,
    ...capFlags,
  ], {
    cwd: agentCwd(),
    env: { ...claudeSubscriptionEnvironment(), ...modelCliEnv, ...admission.reviewEnvironment, ...webhookEnvironment() },
    onExit: (result) => {
      if (claude) claudeAuth.observeProcessFailure(result)
      observeDetachedReview(correlationId)
    },
  }) } catch (error) {
    captureBehaviorOutcome({ nativeId: correlationId, state: 'failed', activity: 'settled', stateSource: 'native', outcome: 'spawn_failed' })
    throw error
  }
  return { ok: true, source, correlationId }
}

// The document revision an issue review reads: SHA-256 over the exact title
// and body, the same bytes Caller's issue_review.revision hashes —
// JSON([title, body]) with missing text as "". Comments and child documents
// are context, never identity: identical content is the same revision.
export function issueReviewRevision(title: unknown, body: unknown): string {
  const text = (value: unknown): string => typeof value === 'string' ? value : ''
  return createHash('sha256').update(JSON.stringify([text(title), text(body)]), 'utf8').digest('hex')
}

// The issue as it stands now, read as the agent account through the same
// primitive Caller reads: the authoritative body a revision-bound request
// pins. A closed issue is refused; an unreadable one throws, and launches
// nothing.
async function readIssueForReview(repo: string, issue: number, actor: string): Promise<{ title: unknown, body: unknown }> {
  let data: unknown
  try {
    const { stdout } = await runFile(GH_INTERFACE, [
      '--read-issue', `#${issue}`, '--repository', repo, '--token-user', actor,
    ], { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024 })
    data = JSON.parse(stdout)
  } catch (error) {
    throw new HttpError(502, `Replay could not read ${repo}#${issue}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const result = data && typeof data === 'object' ? data as Record<string, unknown> : null
  const entry = result && typeof result.issue === 'object' && result.issue !== null
    ? result.issue as Record<string, unknown> : null
  if (!result || result.action !== 'read_issue'
    || typeof result.repository !== 'string' || result.repository.toLowerCase() !== repo.toLowerCase()
    || result.issue_number !== issue || !entry
    || (typeof entry.title !== 'string' && entry.title !== null && entry.title !== undefined)
    || (typeof entry.body !== 'string' && entry.body !== null && entry.body !== undefined)) {
    throw new HttpError(502, `Replay could not read ${repo}#${issue}: unexpected answer`)
  }
  if (typeof entry.state !== 'string' || entry.state.toLowerCase() !== 'open') {
    throw new HttpError(409, `Replay refused: ${repo}#${issue} is not an open issue.`)
  }
  return { title: entry.title, body: entry.body }
}

// How long a recorded request without a registered run still counts as
// alive: its worker may be starting. Past this the recording outlived its
// spawn. Same length as the scheduler's launch registration grace.
const ISSUE_REVIEW_REQUEST_GRACE_MS = 5 * 60_000

// Whether a recorded request already has its run: any registered call, any
// quarantined evidence that may be its run, or still inside the grace where
// registration may land. Only past-grace silence is dead.
async function issueReviewRequestActive(correlationId: string, requestedAt: string): Promise<boolean> {
  const snapshot = await fetchAgentLogSnapshot()
  if (snapshot.entries.some((entry) => entry.correlation_id === correlationId)) return true
  if (snapshot.quarantined.some((row) => row.correlationId === correlationId)) return true
  return Date.now() - Date.parse(requestedAt) < ISSUE_REVIEW_REQUEST_GRACE_MS
}

// A replayed issue review is one fresh full-access run by the Issue review
// default, commenting again as the agent account. It needs no head and no
// local checkout: Caller prepares its own. The run is bound to the exact
// document revision read above: Caller verifies it before reading and
// before posting, and fails loud instead of reviewing another body.
// Repeated requests for the same revision reuse the recorded obligation
// and spawn nothing, even after the run finished, failed or is held.
async function replayIssueReview(repo: string, issue: string): Promise<{ ok: true, source: string, correlationId: string, revision: string, deduped?: true }> {
  const actor = requireAgentAccount()
  const { model, recovery, slot, catalog } = await reviewChoice('issue_review')
  // An older Caller silently ignores the expected revision and would run
  // unpinned: prove support before anything is read or launched.
  if (catalog.issue_review_revisions !== true) throw new Error('Update Caller: issue re-review is unavailable')
  const claude = needsClaude(catalog, model)
  if (claude) await claudeAuth.requireReady()
  const modelCliEnv = await prepareModelClis(catalog, [model, recovery])
  const source = 'poise:replay'
  const correlationId = randomUUID()
  if (claude) await claudeAuth.requireReady()
  // A Random draw varies per read, so it revalidates membership in the
  // current runnable slots instead of identity with a fresh draw.
  const stored = getModelSettings().places?.['issue_review']?.slot ?? 'primary'
  const drawValid = stored === 'random'
    ? await randomDrawStillValid('issue_review', model)
    : (await reviewChoice('issue_review')).model === model
  if (!drawValid) throw new Error('Review model changed; retry the request')
  const number = Number(issue)
  const current = await readIssueForReview(repo, number, actor)
  const revision = issueReviewRevision(current.title, current.body)
  const request = requestIssueReviewRevision(repo, number, revision, correlationId)
  let effectiveCorrelation: string = correlationId
  let created = request.created
  if (!created && !await issueReviewRequestActive(request.correlationId, request.requestedAt)) {
    // The recording outlived its spawn (a crash between the two): take it
    // over under the recorded correlation, so a late original registrant
    // still arbitrates through Caller's unique correlation instead of
    // running beside this one.
    effectiveCorrelation = request.correlationId
    created = true
  }
  if (!created) return { ok: true, source, correlationId: request.correlationId, revision, deduped: true }
  captureBehaviorAdmission({ admissionKey: effectiveCorrelation, nativeId: effectiveCorrelation,
    behavior: 'review-new-issues', source, owner: repo.split('/')[0], actor,
    repository: repo, number, head: null, slot, plannedSlots: [slot], startedAt: new Date().toISOString() })
  try { await spawnDetached(CLI, [
    '--issue-review',
    `${repo}#${issue}`,
    '--model',
    model,
    '--recovery-model',
    recovery,
    '--actor',
    actor,
    '--source',
    source,
    '--correlation-id',
    effectiveCorrelation,
    '--expected-issue-revision',
    revision,
  ], {
    cwd: agentCwd(),
    env: { ...claudeSubscriptionEnvironment(), ...modelCliEnv },
    onExit: (result) => { if (claude) claudeAuth.observeProcessFailure(result) },
  }) } catch (error) {
    // Nothing started. A row this call created is released, so a repeat
    // creates a new obligation at once; a taken-over row stays, so a repeat
    // takes it over again instead of forking the obligation.
    if (effectiveCorrelation === correlationId) releaseIssueReviewRevision(repo, number, revision, correlationId)
    captureBehaviorOutcome({ nativeId: effectiveCorrelation, state: 'failed', activity: 'settled', stateSource: 'native', outcome: 'spawn_failed' })
    throw error
  }
  return { ok: true, source, correlationId: effectiveCorrelation, revision }
}
