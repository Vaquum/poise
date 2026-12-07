// Quota-risk state shared between the monitor that writes it and the readers
// that shed load under it. A leaf module on purpose: readers like the /api/gh
// fan-out must not pull in the monitor's whole graph.
export function quotaRiskKey(login: string, resource: string): string {
  return `github-quota:risk:${login.toLowerCase()}:${resource}`
}

interface RiskWindow { resetAt: string, since: number | null, exhaustedSince?: number | null }

/** True when the monitor flagged this account resource for the live window:
 *  a sustained exhaustion warning, or no budget left until reset. Unknown,
 *  corrupt or expired state is not pressure: shedding load needs evidence. */
export function isRiskPressured(raw: string | null, now = Date.now()): boolean {
  if (!raw) return false
  let state: RiskWindow
  try {
    state = JSON.parse(raw)
  } catch {
    return false
  }
  if (!state || typeof state !== 'object') return false
  if (typeof state.resetAt !== 'string' || !Number.isFinite(Date.parse(state.resetAt)) || Date.parse(state.resetAt) <= now) return false
  return typeof state.since === 'number' || typeof state.exhaustedSince === 'number'
}

/** A quota observation older than this means the monitor has stopped refreshing it. */
export const QUOTA_OBSERVATION_STALE_MS = 5 * 60_000

const reviewBudgets = new Map<string, { checkedAt: number, resetAt: number, available: number }>()

export function observeApprovalDiscovery(login: string, checkedAt: number,
  core: { resetAt: string, remaining: number, limit: number } | undefined): void {
  const key = login.toLowerCase()
  if (!core || core.limit <= 0) {
    reviewBudgets.delete(key)
    return
  }
  const reserve = Math.min(500, Math.ceil(core.limit * 0.1))
  reviewBudgets.set(key, { checkedAt, resetAt: Date.parse(core.resetAt),
    available: Math.max(0, core.remaining - reserve) })
}

/** Leave part of each account's observed REST budget for active reviews and publication. */
export function reserveApprovalDiscovery(login: string, count: number, now = Date.now()): number {
  const budget = reviewBudgets.get(login.toLowerCase())
  if (!budget || budget.resetAt <= now || now - budget.checkedAt >= QUOTA_OBSERVATION_STALE_MS) return count
  // The unpaginated changes-addressed check can use up to five core requests.
  const estimatedCost = 5
  const admitted = Math.min(count, Math.floor(budget.available / estimatedCost))
  budget.available -= admitted * estimatedCost
  return admitted
}
