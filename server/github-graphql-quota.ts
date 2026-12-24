export interface GraphqlWindow { limit: number, remaining: number, reset: number }

// GitHub charges an account's GraphQL points to more than one hourly window,
// and GET /rate_limit reports only one of them: it can show thousands of
// points left while another window refuses every query. Caller reports the
// windows its own answers were charged to, so the quota monitor sees the one
// that runs out without asking GitHub anything.
const windows = new Map<string, Map<number, GraphqlWindow>>()

/** Strip Caller's quota lines from stderr before anything matches or logs it.
 *  A run that knows its account only by token names it "-": the caller of the
 *  run supplies `account`. */
export function collectGraphqlQuota(stderr: string, account?: string, now = Date.now()): string {
  const marker = /^POISE_GRAPHQL_QUOTA (-|[a-z0-9][a-z0-9-]{0,38}) ([0-9]{1,7}) ([0-9]{1,7}) ([0-9]{1,11})\r?\n/gim
  return stderr.replace(marker, (_line, login: string, limit: string, remaining: string, reset: string) => {
    const owner = login === '-' ? account : login
    if (owner) observe(owner.toLowerCase(), { limit: Number(limit), remaining: Number(remaining), reset: Number(reset) }, now)
    return ''
  })
}

function observe(owner: string, window: GraphqlWindow, now: number): void {
  if (window.remaining > window.limit || window.reset * 1000 <= now) return
  const live = windows.get(owner) ?? new Map<number, GraphqlWindow>()
  for (const reset of live.keys()) if (reset * 1000 <= now) live.delete(reset)
  // Points only run down within a window, so a lower count is the later one
  // whichever order concurrent runs finish in.
  if ((live.get(window.reset)?.remaining ?? Infinity) > window.remaining) live.set(window.reset, window)
  windows.set(owner, live)
}

/** The live window with the fewest points left, or null when none was seen. */
export function tightestGraphqlWindow(login: string, now = Date.now()): GraphqlWindow | null {
  let tightest: GraphqlWindow | null = null
  for (const window of windows.get(login.toLowerCase())?.values() ?? []) {
    if (window.reset * 1000 > now && (!tightest || window.remaining < tightest.remaining)) tightest = window
  }
  return tightest
}
