import { createHash } from 'node:crypto'
import { agentInterfaceCwd } from './models'
import { runFile } from './process'
import { diagnostic } from './logging'
import type { HeldReviewInputProbe } from './review-continuation'

const callId = /^[a-f0-9]{32}$/
const digest = /^[a-f0-9]{64}$/

const missingHeldBasis = new Set<string>()

export async function probeHeldReviewInput(target: Omit<HeldReviewInputProbe, 'changed' | 'old_input_sha' | 'input_sha' | 'basis_available'>,
  config?: { priority: string, note: string, scope: string, round: number, cap: number }): Promise<HeldReviewInputProbe> {
  if (!callId.test(target.root) || !callId.test(target.last_call) || !digest.test(target.basis)
    || !Number.isSafeInteger(target.generation) || target.generation < 1) throw new Error('held review input identity is invalid')
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  const { stdout } = await runFile('agent-interface', ['--probe-held-review', '--root', target.root,
    '--generation', String(target.generation), ...(config ? ['--priority', config.priority, '--note-sha', hash(config.note), '--scope-sha', hash(config.scope),
      '--review-round', String(config.round), '--review-cap', String(config.cap)] : [])],
  { cwd: agentInterfaceCwd(), timeoutMs: 35_000, maxOutputBytes: 8192, reportFailure: false })
  const value: unknown = JSON.parse(stdout)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('held review input probe is invalid')
  const proof = value as Record<string, unknown>
  if (Object.entries(target).some(([key, expected]) => proof[key] !== expected)
    || typeof proof.changed !== 'boolean' || typeof proof.old_input_sha !== 'string' || !digest.test(proof.old_input_sha)
    || typeof proof.input_sha !== 'string' || !digest.test(proof.input_sha)
    || typeof proof.basis_available !== 'boolean' || proof.changed !== (proof.old_input_sha !== proof.input_sha)) throw new Error('held review input probe conflicts with its original Call')
  if (!proof.basis_available && !missingHeldBasis.has(target.root)) {
    if (missingHeldBasis.size >= 256) missingHeldBasis.delete(missingHeldBasis.values().next().value!)
    missingHeldBasis.add(target.root)
    const message = `The original review packet for Call ${target.root} is unavailable; input changes are checked against its retained hash.`
    if (!diagnostic({ level: 'warning', operation: 'caller.review-evidence', message })) console.warn(`[review] ${message}`)
  } else if (proof.basis_available) missingHeldBasis.delete(target.root)
  return proof as unknown as HeldReviewInputProbe
}

type HeldProbeTarget = Parameters<typeof probeHeldReviewInput>[0]
type HeldProbeConfig = Parameters<typeof probeHeldReviewInput>[1]
type HeldProbeResult = { status: 'pending' } | { status: 'ready', proof: HeldReviewInputProbe } | { status: 'error', error: unknown }
type HeldProbeEntry = { key: string, target: HeldProbeTarget, config: HeldProbeConfig, wake: () => void,
  result: HeldProbeResult, completedAt: number | null }
const HELD_PROBE_CONCURRENCY = 3
// One probe reads a whole review packet: 11 GraphQL and 6 REST requests. Its
// answer stands until the pull request changes. An edited linked issue doesn't
// show there, so it is asked again after an hour, and a failed read sooner.
const HELD_PROBE_ANSWER_MS = 60 * 60_000
const HELD_PROBE_RETRY_MS = 5 * 60_000
const HELD_PROBE_CAPACITY = 256
const heldProbes = new Map<string, HeldProbeEntry>()
const heldProbeQueue: HeldProbeEntry[] = []
let heldProbeRunning = 0

function pumpHeldProbes(): void {
  while (heldProbeRunning < HELD_PROBE_CONCURRENCY && heldProbeQueue.length) {
    const entry = heldProbeQueue.shift()!
    heldProbeRunning++
    void probeHeldReviewInput(entry.target, entry.config).then(
      proof => { entry.result = { status: 'ready', proof } },
      error => { entry.result = { status: 'error', error } },
    ).finally(() => {
      entry.completedAt = Date.now()
      heldProbeRunning--
      try { entry.wake() } catch (error) { console.error('[review] held input probe wake failed:', error) }
      pumpHeldProbes()
    })
  }
}

/** Do not block a scheduler sweep on a GitHub packet read. An answer serves
 * until the caller sees another `revision` of the pull request. */
export function requestHeldReviewInput(target: HeldProbeTarget, config: HeldProbeConfig, wake: () => void, revision: string): HeldProbeResult {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  const key = JSON.stringify([target, config ? { ...config, note: hash(config.note), scope: hash(config.scope) } : null, revision])
  const prior = heldProbes.get(key)
  const standsMs = prior?.result.status === 'error' ? HELD_PROBE_RETRY_MS : HELD_PROBE_ANSWER_MS
  if (prior && (prior.completedAt === null || Date.now() >= prior.completedAt && Date.now() - prior.completedAt < standsMs)) {
    prior.wake = wake
    return prior.result
  }
  if (prior) heldProbes.delete(key)
  if (heldProbes.size >= HELD_PROBE_CAPACITY) {
    const finished = [...heldProbes.values()].find(entry => entry.completedAt !== null)
    if (finished) heldProbes.delete(finished.key)
    else return { status: 'error', error: new Error('held review input observation capacity is full') }
  }
  const entry: HeldProbeEntry = { key, target, config, wake, result: { status: 'pending' }, completedAt: null }
  heldProbes.set(key, entry)
  heldProbeQueue.push(entry)
  pumpHeldProbes()
  return entry.result
}
