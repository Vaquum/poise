import { db, getMeta } from './db'

type PrimaryResource = 'core' | 'graphql'

function cooldownKey(account: string, resource: PrimaryResource | 'shared'): string {
  const prefix = `github_rate_limit:${account.toLowerCase()}`
  // Old cooldowns did not record their resource. Honor them as shared until
  // they expire, along with new secondary and unclassified throttles.
  return resource === 'shared' ? `${prefix}:reset_at` : `${prefix}:${resource}:reset_at`
}

function validReset(at: number): boolean {
  return Number.isSafeInteger(at) && at > 0 && at <= 8.64e15
}

export function githubQuotaCooldownUntil(account: string, resource: PrimaryResource, now = Date.now()): number {
  const primary = Number(getMeta(cooldownKey(account, resource)))
  const shared = Number(getMeta(cooldownKey(account, 'shared')))
  const until = Math.max(validReset(primary) ? primary : 0, validReset(shared) ? shared : 0)
  return until > now ? until : 0
}

export function rememberGithubQuotaCooldown(account: string, resource: PrimaryResource | 'shared', resetAt: number): void {
  if (!validReset(resetAt)) return
  // Concurrent workers may extend a cooldown without shortening it.
  db.prepare(`
    INSERT INTO meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
    WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)
  `).run(cooldownKey(account, resource), String(resetAt))
}
