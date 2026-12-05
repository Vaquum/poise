const WINDOW_MINUTES = 10
const MINUTE_MS = 60_000
const startedAt = Date.now()
const usage = new Map<number, Map<string, { account: string, operation: string, requests: number }>>()

/** Strip the opt-in CLI accounting line before matching or logging stderr. */
export function collectGithubRestUsage(operation: string, stderr: string, now = Date.now()): string {
  const marker = /^POISE_REST_CORE ([a-z0-9][a-z0-9-]{0,38}) ([1-9][0-9]{0,5})\r?\n/gim
  const minute = Math.floor(now / MINUTE_MS)
  if (!/^--[a-z][a-z-]{0,60}$/.test(operation)) return stderr
  const name = operation.slice(2)
  return stderr.replace(marker, (_line, login: string, count: string) => {
    const account = login.toLowerCase()
    const key = `${account}/${name}`
    let rows = usage.get(minute)
    if (!rows) {
      rows = new Map()
      usage.set(minute, rows)
      for (const previous of usage.keys()) if (previous < minute - WINDOW_MINUTES) usage.delete(previous)
    }
    const row = rows.get(key) ?? { account, operation: name, requests: 0 }
    row.requests += Number(count)
    rows.set(key, row)
    return ''
  })
}

export function githubRestUsage(now = Date.now()) {
  const minute = Math.floor(now / MINUTE_MS)
  return {
    startedAt: new Date(startedAt).toISOString(),
    source: 'workspace github-interface subprocesses',
    minutes: [...usage].filter(([at]) => at >= minute - WINDOW_MINUTES && at <= minute)
      .map(([at, rows]) => ({ at: new Date(at * MINUTE_MS).toISOString(), operations: [...rows.values()] })),
  }
}
