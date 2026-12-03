import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GITHUB_WEBHOOK_PREFIX } from '../gateway/src/github-webhook-contract'
import { db, getMeta, setMeta } from './db'
import { requireConfiguredRepository } from './gh'
import { diagnosticFailure } from './logging'
import { behaviorErrorMessage } from './behavior-diagnostics'
import { withProcessLock } from './process-lock'
import { runFile } from './process'
import { releaseBackgroundPaused, trackReleaseBackground } from './release-background'
import { prepareWebhook, pruneWebhookDeliveries, webhookRegistration, webhookRegistrations, type GithubWebhook } from './github-webhook-store'
import { HttpError } from './http'

const RECOVERY_MS = 10 * 60_000
interface Delivery { id: number, guid: string, delivered_at: string, status_code: number | null, redelivery: boolean }
interface RegistrationResult { repository_id: number, hook_id: number | null, deliveries?: Delivery[], truncated?: boolean }
let timer: ReturnType<typeof setInterval> | undefined
let recovery: Promise<void> | undefined
let controller: AbortController | undefined

function cooldownKey(account: string): string { return `github_rate_limit:${account.toLowerCase()}:reset_at` }

async function call(registration: GithubWebhook, origin: string, account: string, mode: string,
  extra: string[] = [], signal?: AbortSignal): Promise<RegistrationResult> {
  const until = Number(getMeta(cooldownKey(account)))
  if (until > Date.now()) throw new HttpError(429, `GitHub quota is cooling down until ${new Date(until).toISOString()}`)
  try {
    const result = await runFile('github-interface', ['--repository-webhook', registration.repository,
      '--mode', mode, '--url', `${origin}${GITHUB_WEBHOOK_PREFIX}${registration.endpoint}`, '--token-user', account,
      ...(registration.hook_id ? ['--hook-id', String(registration.hook_id)] : []),
      ...(registration.repository_id ? ['--repository-id', String(registration.repository_id)] : []), ...extra], {
      timeoutMs: 60_000, maxOutputBytes: 512 * 1024, signal,
    })
    const value = JSON.parse(result.stdout) as RegistrationResult
    if (!Number.isSafeInteger(value.repository_id) || value.repository_id < 1
      || (value.hook_id !== null && (!Number.isSafeInteger(value.hook_id) || value.hook_id < 1))) throw new Error('GitHub webhook registration evidence is malformed')
    return value
  } catch (error) {
    const details = String((error as { stderr?: unknown }).stderr ?? '')
    const remaining = details.match(/['"]x-ratelimit-remaining['"]:\s*['"](\d+)/)?.[1]
    if (/GitHub 429\b/.test(details) || remaining === '0' || /['"]retry-after['"]:|secondary rate limit/i.test(details)) {
      const reset = remaining === '0' ? Number(details.match(/['"]x-ratelimit-reset['"]:\s*['"](\d+)/)?.[1]) * 1000 : 0
      const retry = Number(details.match(/['"]retry-after['"]:\s*['"](\d+)/)?.[1]) * 1000
      const next = Math.max(Date.now() + (retry || 60_000), reset || 0, Number(getMeta(cooldownKey(account))) || 0)
      setMeta(cooldownKey(account), String(next))
    }
    throw error
  }
}

export function githubWebhookStatus() {
  return webhookRegistrations().map(row => ({ repository: row.repository, enabled: row.enabled === 1,
    registered: row.hook_id !== null, receiving: row.enabled === 1 && row.hook_id !== null
      && row.verified_at !== null && row.reconciled_at >= Date.now() - 2 * RECOVERY_MS,
    lastDeliveryAt: row.verified_at, lastCheckedAt: row.reconciled_at || null, error: row.error }))
}

function remember(registration: GithubWebhook, value: RegistrationResult): void {
  if (registration.repository_id !== null && registration.repository_id !== value.repository_id) throw new Error('GitHub webhook repository identity changed')
  db.prepare('UPDATE github_webhooks SET repository_id = ?, hook_id = ?, reconciled_at = ?, error = NULL WHERE endpoint = ?')
    .run(value.repository_id, value.hook_id, Date.now(), registration.endpoint)
}

export async function configureGithubWebhook(repository: string, enabled: boolean, origin: string): Promise<void> {
  const account = getMeta('me')
  if (enabled) {
    if (!account) throw new HttpError(409, 'Set your GitHub account before enabling webhook delivery')
    requireConfiguredRepository(repository)
  }
  await withProcessLock({ path: `${db.name}.webhooks.lock`, timeoutMs: 0 }, async () => {
    const registration = enabled ? prepareWebhook(repository) : webhookRegistration(repository)
    if (!registration) return
    try {
      if (!enabled) {
        db.prepare('UPDATE github_webhooks SET enabled = 0, verified_at = NULL WHERE endpoint = ?').run(registration.endpoint)
        if (!account) {
          db.prepare('UPDATE github_webhooks SET error = ? WHERE endpoint = ?')
            .run('Delivery is disabled locally. Sign in to GitHub to remove the remote webhook.', registration.endpoint)
          return
        }
        const value = await call(registration, origin, account, 'delete')
        remember(registration, value)
        db.prepare('UPDATE github_webhooks SET create_attempted = 0 WHERE endpoint = ?').run(registration.endpoint)
        return
      }
      if (!account) throw new HttpError(409, 'Set your GitHub account before enabling webhook delivery')
      const known = await call(registration, origin, account, 'inspect')
      remember(registration, known)
      if (known.hook_id !== null) return
      if (registration.create_attempted) throw new HttpError(409, 'Webhook creation has an unknown outcome. Reconciliation found no hook; disable and enable it explicitly to create another.')
      // Bind the immutable repository before GitHub's creation ping can arrive.
      const claimed = db.prepare('UPDATE github_webhooks SET create_attempted = 1 WHERE endpoint = ? AND create_attempted = 0').run(registration.endpoint)
      if (!claimed.changes) throw new HttpError(409, 'Webhook registration is already in progress')
      const directory = await mkdtemp(join(tmpdir(), 'poise-webhook-'))
      try {
        const path = join(directory, 'config.json')
        await writeFile(path, JSON.stringify({ secret: registration.secret }), { mode: 0o600 })
        remember(registration, await call({ ...registration, repository_id: known.repository_id }, origin, account, 'create', ['--config-file', path]))
      } finally { await rm(directory, { recursive: true, force: true }) }
    } catch (error) {
      const message = behaviorErrorMessage(error).replaceAll(registration.secret, '[redacted]')
      db.prepare('UPDATE github_webhooks SET error = ? WHERE endpoint = ?').run(message.slice(0, 1000), registration.endpoint)
      throw new HttpError(error instanceof HttpError ? error.statusCode : 502, message)
    }
  })
}

export async function recoverGithubWebhooks(origin: string, signal?: AbortSignal): Promise<void> {
  const account = getMeta('me')
  if (releaseBackgroundPaused()) return
  pruneWebhookDeliveries()
  if (!account) return
  const pending: Array<{ registration: GithubWebhook, delivery: Delivery, attemptedAt: number }> = []
  for (const registration of webhookRegistrations()) {
    if (releaseBackgroundPaused()) break
    if (!registration.enabled || registration.reconciled_at > Date.now() - RECOVERY_MS) continue
    signal?.throwIfAborted()
    try {
      const value = await call(registration, origin, account, 'recover', [], signal)
      if (!value.hook_id) throw new Error('The registered GitHub webhook is missing; enable it again in Settings')
      remember(registration, value)
      if (value.truncated) db.prepare('UPDATE github_webhooks SET error = ? WHERE endpoint = ?')
        .run('GitHub delivery history exceeded 100 records; some missed deliveries may be unavailable. Publication verification remains required.', registration.endpoint)
      const seen = new Set<string>()
      for (const delivery of value.deliveries ?? []) {
        if (seen.has(delivery.guid) || Date.parse(delivery.delivered_at) > Date.now() - 60_000) continue
        seen.add(delivery.guid)
        if (db.prepare('SELECT 1 FROM github_webhook_deliveries WHERE endpoint = ? AND delivery = ?').get(registration.endpoint, delivery.guid)) continue
        const attempted = db.prepare('SELECT attempted_at FROM github_webhook_redeliveries WHERE endpoint = ? AND delivery = ?')
          .get(registration.endpoint, delivery.guid) as { attempted_at: number } | undefined
        if (attempted && attempted.attempted_at > Date.now() - RECOVERY_MS) continue
        if (registration.verified_at !== null && Date.parse(delivery.delivered_at) >= registration.verified_at) {
          db.prepare('UPDATE github_webhooks SET verified_at = NULL, error = ? WHERE endpoint = ?')
            .run('GitHub reports a delivery that this workspace has not received; recovery is pending.', registration.endpoint)
        }
        pending.push({ registration, delivery, attemptedAt: attempted?.attempted_at ?? 0 })
      }
    } catch (error) {
      if (signal?.aborted) throw error
      db.prepare('UPDATE github_webhooks SET error = ? WHERE endpoint = ?')
        .run((error instanceof Error ? error.message : String(error)).slice(0, 1000), registration.endpoint)
      diagnosticFailure('github_webhook_recovery', error, { repository: registration.repository }, { secrets: [registration.secret] })
    }
  }
  // Old failures cannot monopolize recovery while another repository has
  // never received an attempt. Redelivery is safe to repeat: ingestion deduplicates the GUID.
  pending.sort((a, b) => a.attemptedAt - b.attemptedAt)
  for (const { registration, delivery } of pending.slice(0, 5)) {
    if (releaseBackgroundPaused()) break
    signal?.throwIfAborted()
    const claimed = db.prepare(`INSERT INTO github_webhook_redeliveries(endpoint, delivery, attempted_at) VALUES (?, ?, ?)
      ON CONFLICT(endpoint, delivery) DO UPDATE SET attempted_at = excluded.attempted_at
      WHERE github_webhook_redeliveries.attempted_at <= ?`).run(registration.endpoint, delivery.guid, Date.now(), Date.now() - RECOVERY_MS)
    if (!claimed.changes) continue
    try { await call(registration, origin, account, 'redeliver', ['--delivery-id', String(delivery.id)], signal) }
    catch (error) {
      if (signal?.aborted) throw error
      db.prepare('UPDATE github_webhooks SET error = ? WHERE endpoint = ?')
        .run((error instanceof Error ? error.message : String(error)).slice(0, 1000), registration.endpoint)
      diagnosticFailure('github_webhook_redelivery', error, { repository: registration.repository }, { secrets: [registration.secret] })
    }
  }
}

export function startGithubWebhooks(origin: string): void {
  if (timer) return
  controller = new AbortController()
  const run = () => {
    if (recovery || releaseBackgroundPaused()) return
    const finished = trackReleaseBackground()
    recovery = recoverGithubWebhooks(origin, controller?.signal)
      .catch(error => { if (!controller?.signal.aborted) diagnosticFailure('github_webhook_recovery', error) })
      .finally(() => { finished(); recovery = undefined })
  }
  timer = setInterval(run, RECOVERY_MS)
  timer.unref()
  run()
}

export async function stopGithubWebhooks(): Promise<void> {
  clearInterval(timer)
  timer = undefined
  controller?.abort()
  await recovery
  controller = undefined
}
