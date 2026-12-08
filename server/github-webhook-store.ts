import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { db, getMeta } from './db'
import { HttpError } from './http'
import { GITHUB_WEBHOOK_EVENTS } from '../gateway/src/github-webhook-contract'

export interface GithubWebhook {
  repository: string
  endpoint: string
  secret: string
  repository_id: number | null
  hook_id: number | null
  enabled: number
  create_attempted: number
  verified_at: number | null
  reconciled_at: number
  error: string | null
}

db.exec(`
  CREATE TABLE IF NOT EXISTS github_webhooks (
    repository TEXT PRIMARY KEY COLLATE NOCASE,
    endpoint TEXT NOT NULL UNIQUE,
    secret TEXT NOT NULL,
    repository_id INTEGER,
    hook_id INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    create_attempted INTEGER NOT NULL DEFAULT 0,
    verified_at INTEGER,
    reconciled_at INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS github_webhook_deliveries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT NOT NULL,
    delivery TEXT NOT NULL,
    digest TEXT NOT NULL,
    event TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    UNIQUE(endpoint, delivery)
  );
  CREATE TABLE IF NOT EXISTS github_webhook_hints (
    seq INTEGER NOT NULL REFERENCES github_webhook_deliveries(seq),
    repository TEXT NOT NULL COLLATE NOCASE,
    pull_number INTEGER NOT NULL,
    issue_number INTEGER,
    PRIMARY KEY(seq, pull_number)
  );
  CREATE INDEX IF NOT EXISTS github_webhook_hint_target ON github_webhook_hints(repository, pull_number, seq);
  CREATE TABLE IF NOT EXISTS github_webhook_seed_hints (
    repository TEXT NOT NULL COLLATE NOCASE,
    issue_number INTEGER NOT NULL,
    seq INTEGER NOT NULL REFERENCES github_webhook_deliveries(seq) ON DELETE CASCADE,
    PRIMARY KEY (repository, issue_number, seq)
  );
  CREATE INDEX IF NOT EXISTS github_webhook_seed_delivery ON github_webhook_seed_hints(seq);
  CREATE INDEX IF NOT EXISTS github_webhook_delivery_age ON github_webhook_deliveries(received_at);
  CREATE INDEX IF NOT EXISTS github_webhook_delivery_endpoint ON github_webhook_deliveries(endpoint, seq);
  CREATE TABLE IF NOT EXISTS github_webhook_redeliveries (
    endpoint TEXT NOT NULL,
    delivery TEXT NOT NULL,
    attempted_at INTEGER NOT NULL,
    PRIMARY KEY(endpoint, delivery)
  );
`)

export function pruneWebhookDeliveries(): void {
  const before = Date.now() - 14 * 24 * 60 * 60_000
  db.transaction(() => {
    db.prepare('DELETE FROM github_webhook_hints WHERE seq IN (SELECT seq FROM github_webhook_deliveries WHERE received_at < ?)').run(before)
    db.prepare('DELETE FROM github_webhook_deliveries WHERE received_at < ?').run(before)
    db.prepare('DELETE FROM github_webhook_redeliveries WHERE attempted_at < ?').run(before)
  }).immediate()
}

export function webhookSyncSequence(login: string): number {
  const row = db.prepare(`SELECT max(d.seq) AS seq FROM github_webhook_deliveries d JOIN github_webhooks h ON h.endpoint = d.endpoint
    WHERE h.enabled = 1 AND h.repository LIKE ? AND d.event <> 'ping'`).get(`${login}/%`) as { seq: number | null }
  return row.seq ?? 0
}

export function webhookDeliverySequence(): number {
  return (db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM github_webhook_deliveries').get() as { seq: number }).seq
}

const pendingPull = (repository: string, pull: string, issue: string, after: string) => `
  EXISTS (SELECT 1 FROM github_webhooks WHERE enabled = 1 AND repository = ${repository})
  AND (EXISTS (SELECT 1 FROM github_webhook_hints
    WHERE repository = ${repository} AND pull_number = ${pull} AND seq > ${after})
  OR EXISTS (SELECT 1 FROM github_webhook_seed_hints
    WHERE repository = ${repository} AND issue_number = ${issue} AND seq > ${after}))`

export function closedPullWebhookPending(repository: string, pull: number | null, issue: number, after: number): boolean {
  return !!db.prepare(`SELECT 1 WHERE ${pendingPull('@repository', '@pull', '@issue', '@after')}`)
    .get({ repository, pull, issue, after })
}

export function latestPullWebhookSequence(repository: string, pull: number): number {
  const row = db.prepare(`SELECT max(seq) AS seq FROM github_webhook_hints
    WHERE repository = ? AND pull_number = ? AND issue_number IS NULL`).get(repository.toLowerCase(), pull) as { seq: number | null }
  return row.seq ?? 0
}

/** Parked held chains may be outside the scheduler's normal due page. */
export function heldClosedPullWebhookIds(organization: string, after: string): string[] {
  const prefix = `${organization.toLowerCase()}/%`
  if (!db.prepare('SELECT 1 FROM github_webhooks WHERE enabled = 1 AND repository LIKE ? LIMIT 1').get(prefix)) return []
  const pending = pendingPull("json_extract(state, '$.repository')", "json_extract(state, '$.observation.pull.number')",
    "json_extract(state, '$.issue')", "coalesce(json_extract(state, '$.observation.githubWebhookSequence'), 0)")
  const rows = db.prepare(`SELECT chain_id FROM behavior_chain_current WHERE merged = 0 AND chain_id > ?
    AND chain_id LIKE ? AND json_extract(state, '$.held') IS NOT NULL
    AND json_extract(state, '$.supersession') IS NULL
    AND json_extract(state, '$.observation.pull.state') = 'closed'
    AND json_extract(state, '$.observation.pull.merged') = 0
    AND ${pending} ORDER BY chain_id LIMIT 100`).all(after, prefix) as Array<{ chain_id: string }>
  return rows.map(row => row.chain_id)
}

export function webhookSyncPending(login: string): boolean {
  return webhookSyncSequence(login) > Number(getMeta(`github_webhook_synced:${login.toLowerCase()}`) ?? 0)
}

export function acknowledgeWebhookSync(login: string, sequence: number): void {
  db.prepare(`INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
    WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`).run(`github_webhook_synced:${login.toLowerCase()}`, String(sequence))
}

export function webhookRegistrations(): GithubWebhook[] {
  return db.prepare('SELECT * FROM github_webhooks ORDER BY repository').all() as GithubWebhook[]
}

export function webhookRegistration(repository: string): GithubWebhook | undefined {
  return db.prepare('SELECT * FROM github_webhooks WHERE repository = ?').get(repository) as GithubWebhook | undefined
}

export function prepareWebhook(repository: string): GithubWebhook {
  db.prepare(`INSERT INTO github_webhooks(repository, endpoint, secret) VALUES (?, ?, ?)
    ON CONFLICT(repository) DO UPDATE SET enabled = 1`).run(repository, randomUUID(), randomBytes(32).toString('hex'))
  return webhookRegistration(repository)!
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0 }

function projectHints(repository: string, event: string, payload: Record<string, unknown>): Array<{ pull: number, issue: number | null }> {
  const pull = record(payload.pull_request)
  if (event.startsWith('pull_request') && positive(pull.number)) return [{ pull: pull.number, issue: null }]
  const issue = record(payload.issue)
  if (!positive(issue.number)) throw new HttpError(400, 'webhook issue or pull request number is missing')
  if (issue.pull_request) return [{ pull: issue.number, issue: null }]
  // Edits can remove the link. Include the old body, and never trust delivery order.
  const bodies = [issue.body, record(record(payload.changes).body).from]
  const escaped = repository.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const link = new RegExp(`https://github\\.com/${escaped}/pull/(\\d+)(?![0-9])`, 'gi')
  const pulls = new Set<number>()
  for (const body of bodies) {
    if (typeof body !== 'string') continue
    for (const match of body.matchAll(link)) if (positive(Number(match[1]))) pulls.add(Number(match[1]))
  }
  if (pulls.size > 100) throw new HttpError(413, 'webhook refers to too many pull requests')
  return [...pulls].map(number => ({ pull: number, issue: issue.number as number }))
}

const persistDelivery = db.transaction((registration: GithubWebhook, delivery: string, digest: string, event: string,
  hints: Array<{ pull: number, issue: number | null }>, seedIssue: number | null, now: number): boolean => {
  const previous = db.prepare('SELECT digest, event FROM github_webhook_deliveries WHERE endpoint = ? AND delivery = ?')
    .get(registration.endpoint, delivery) as { digest: string, event: string } | undefined
  if (previous) {
    if (previous.digest !== digest || previous.event !== event) throw new HttpError(409, 'webhook delivery identity was reused with different content')
    return false
  }
  const result = db.prepare('INSERT INTO github_webhook_deliveries(endpoint, delivery, digest, event, received_at) VALUES (?, ?, ?, ?, ?)')
    .run(registration.endpoint, delivery, digest, event, now)
  const insert = db.prepare('INSERT INTO github_webhook_hints(seq, repository, pull_number, issue_number) VALUES (?, ?, ?, ?)')
  for (const hint of hints) insert.run(result.lastInsertRowid, registration.repository, hint.pull, hint.issue)
  if (seedIssue !== null) db.prepare('INSERT INTO github_webhook_seed_hints(repository, issue_number, seq) VALUES (?, ?, ?)')
    .run(registration.repository, seedIssue, result.lastInsertRowid)
  db.prepare('UPDATE github_webhooks SET verified_at = ?, error = NULL WHERE endpoint = ? AND enabled = 1').run(now, registration.endpoint)
  return true
})

/** Authenticate the exact bytes before parsing, then durably acknowledge only the small invalidation. */
export function receiveGithubWebhook(endpoint: string, delivery: string, event: string, signature: string, raw: Buffer): { fresh: boolean, repository: string } {
  const registration = db.prepare('SELECT * FROM github_webhooks WHERE endpoint = ? AND enabled = 1').get(endpoint) as GithubWebhook | undefined
  if (!registration || !registration.repository_id) throw new HttpError(404, 'webhook is not registered')
  if (!/^[a-f0-9-]{36}$/.test(delivery) || !/^sha256=[a-f0-9]{64}$/.test(signature)) throw new HttpError(401, 'signed GitHub delivery required')
  const expected = createHmac('sha256', registration.secret).update(raw).digest()
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) throw new HttpError(401, 'webhook signature does not verify')
  let value: unknown
  try { value = JSON.parse(raw.toString('utf8')) } catch { throw new HttpError(400, 'invalid webhook JSON') }
  const payload = record(value)
  const repository = record(payload.repository)
  if (repository.id !== registration.repository_id || typeof repository.full_name !== 'string'
    || repository.full_name.toLowerCase() !== registration.repository.toLowerCase()) throw new HttpError(403, 'webhook belongs to another repository')
  if (event !== 'ping' && !GITHUB_WEBHOOK_EVENTS.some(name => name === event)) throw new HttpError(400, 'unsupported GitHub event')
  const hints = event === 'ping' ? [] : projectHints(registration.repository, event, payload)
  const issue = record(payload.issue)
  const seedIssue = (event === 'issues' || event === 'issue_comment') && !issue.pull_request && positive(issue.number) ? issue.number as number : null
  return { fresh: persistDelivery.immediate(registration, delivery, createHash('sha256').update(raw).digest('hex'), event, hints, seedIssue, Date.now()),
    repository: registration.repository }
}
