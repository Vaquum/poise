import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { quotaHours, quotaRiskTone } from '../src/github-quota'
import type { GithubQuotaAccount } from '../src/github-quota'

const mocks = vi.hoisted(() => ({ runFile: vi.fn() }))
vi.mock('../server/process', async (original) => ({
  ...(await original<typeof import('../server/process')>()), runFile: mocks.runFile,
}))

let root: string
let database: typeof import('../server/db')
let quota: typeof import('../server/github-quota')
let alerts: typeof import('../server/alerts/store')
const T0 = Date.parse('2026-10-17T12:00:00Z')
const reset = T0 / 1000 + 3600
const payload = (used = 100, resets = reset, limit = 5000) => ({ resources: {
  core: { used, remaining: limit - used, limit, reset: resets },
  graphql: { used: 0, remaining: 5000, limit: 5000, reset: resets },
  search: { used: 0, remaining: 30, limit: 30, reset: T0 / 1000 + 60 },
} })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'poise-github-quota-'))
  vi.stubEnv('POISE_DB', join(root, 'cache.db'))
  vi.resetModules()
  database = await import('../server/db')
  quota = await import('../server/github-quota')
  alerts = await import('../server/alerts/store')
  mocks.runFile.mockReset()
  vi.useFakeTimers()
  vi.setSystemTime(T0)
})

afterEach(async () => {
  await quota.stopGithubQuotaRuntime()
  database.closeDatabase()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

describe('estimated exhaustion risk', () => {
  it('computes a Poisson tail, including stable large budgets and idle or exhausted budgets', () => {
    expect(quota.exhaustionRisk(1, Math.log(2))).toBe(50)
    expect(quota.exhaustionRisk(10, 10)).toBe(54)
    expect(quota.exhaustionRisk(5000, 10000)).toBe(100)
    expect(quota.exhaustionRisk(5000, 1)).toBe(0)
    expect(quota.exhaustionRisk(5000, 5000)).toBe(50)
    expect(quota.exhaustionRisk(1, 0)).toBe(0)
    expect(quota.exhaustionRisk(0, 0)).toBe(100)
  })

  it('colors only positive risk in the requested thirds', () => {
    expect([null, 0, 1, 33, 34, 66, 67, 100].map(quotaRiskTone)).toEqual(['', '', 'yellow', 'yellow', 'orange', 'orange', 'red', 'red'])
  })

  it('measures recent consumption without assuming an hourly start, and drops old windows', () => {
    const first = quota.quotaBuckets(payload(), 'octocat', T0)
    expect(first[0]).toMatchObject({ perMinute: null, riskPercent: null })
    expect(first[2].resetAt).toBe(new Date(T0 + 60_000).toISOString())
    const second = quota.quotaBuckets(payload(200), 'octocat', T0 + 60_000)
    expect(second[0]).toMatchObject({ perMinute: 100, riskPercent: 100 })
    expect(second[1]).toMatchObject({ perMinute: 0, riskPercent: 0 })
    expect(quota.quotaBuckets(payload(150), 'octocat', T0 + 90_000)[0].perMinute).toBeNull()
    expect(quota.quotaBuckets(payload(0, reset + 3600), 'octocat', T0 + 120_000)[0]).toMatchObject({ perMinute: null, riskPercent: null })
    expect(quota.quotaBuckets(payload(10), 'octocat', T0 + 600_000)[0].perMinute).toBeNull()
    expect(quota.quotaBuckets(payload(5000), 'other', T0)[0].riskPercent).toBe(100)
    expect(quota.quotaBuckets(payload(0, reset, 0), 'disabled', T0)[0].riskPercent).toBeNull()
    expect(quota.quotaBuckets(payload(5000), 'expired', T0 + 3_600_000)[0].riskPercent).toBeNull()
    expect(() => quota.quotaBuckets({ resources: { core: { limit: 5 } } }, 'bad', T0)).toThrow('Invalid GitHub')
  })

  it('follows the GraphQL window that runs out, which the rate-limit endpoint does not report', async () => {
    const { collectGraphqlQuota } = await import('../server/github-graphql-quota')
    const tight = T0 / 1000 + 900
    const charged = (remaining: number, now: number) => collectGraphqlQuota(`POISE_GRAPHQL_QUOTA Octocat 5000 ${remaining} ${tight}\n`, undefined, now)
    charged(1000, T0)
    expect(quota.quotaBuckets(payload(), 'octocat', T0)[1]).toMatchObject({ limit: 5000, used: 4000, remaining: 1000, resetAt: new Date(tight * 1000).toISOString() })
    charged(900, T0 + 60_000)
    const [core, graphql] = quota.quotaBuckets(payload(), 'octocat', T0 + 60_000)
    expect(graphql).toMatchObject({ remaining: 900, perMinute: 100, riskPercent: 100 })
    expect(graphql!.history?.at(-1)).toMatchObject({ used: 4100, remaining: 900 })
    expect(core).toMatchObject({ used: 100, remaining: 4900 })
    // Its reset leaves the endpoint's own window, and a roomier one never hides it.
    expect(quota.quotaBuckets(payload(), 'octocat', tight * 1000)[1]).toMatchObject({ remaining: 5000, resetAt: new Date(reset * 1000).toISOString() })
    collectGraphqlQuota(`POISE_GRAPHQL_QUOTA roomy 5000 4000 ${tight}\n`, undefined, T0)
    const endpoint = payload()
    endpoint.resources.graphql = { used: 4990, remaining: 10, limit: 5000, reset }
    expect(quota.quotaBuckets(endpoint, 'roomy', T0)[1]).toMatchObject({ remaining: 10, resetAt: new Date(reset * 1000).toISOString() })
  })

  it('reports exhaustion while the rate-limit endpoint still shows points left', async () => {
    database.setMeta('me', 'Octocat')
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({ stdout: args[0] === 'auth' ? 'test-token' : JSON.stringify(payload()) }))
    const { collectGraphqlQuota } = await import('../server/github-graphql-quota')
    collectGraphqlQuota(`POISE_GRAPHQL_QUOTA - 5000 0 ${T0 / 1000 + 900}\n`, 'Octocat', T0)
    await quota.readGithubQuota()
    expect(alerts.openAlerts({ now: T0 }).map((alert) => [alert.kind, alert.title])).toEqual([
      ['github_quota_exhausted', 'GitHub GraphQL quota exhausted for Octocat']])
    expect(quota.githubQuotaSnapshots(T0)[0]!.exhausted).toEqual(['graphql'])
    // One credential lookup and one free rate-limit read: seeing it costs no request.
    expect(mocks.runFile).toHaveBeenCalledTimes(2)
  })

  it('can estimate exhaustion inside a one-minute search window', () => {
    quota.quotaBuckets(payload(), 'octocat', T0)
    const next = payload()
    next.resources.search.used = 10
    next.resources.search.remaining = 20
    const search = quota.quotaBuckets(next, 'octocat', T0 + 15_000)[2]
    expect(search.perMinute).toBe(40)
    expect(search.riskPercent).toBeGreaterThan(0)
  })
})

describe('identity-scoped reads', () => {
  it('shares the approval reserve per account between quota observations and releases it after reset', async () => {
    database.setMeta('me', 'Octocat')
    database.setMeta('agentAccount', 'octo-agent')
    mocks.runFile.mockImplementation(async (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => ({
      stdout: args[0] === 'auth' ? args.at(-1) : JSON.stringify(payload(options.env.GH_TOKEN === 'Octocat' ? 4485 : 100)),
    }))
    await quota.readGithubQuota()
    const { reserveApprovalDiscovery } = await import('../server/quota-risk')
    expect(reserveApprovalDiscovery('octocat', 2)).toBe(2)
    expect(reserveApprovalDiscovery('Octocat', 10)).toBe(1)
    expect(reserveApprovalDiscovery('Octocat', 1)).toBe(0)
    expect(reserveApprovalDiscovery('octo-agent', 10)).toBe(10)
    expect(reserveApprovalDiscovery('Octocat', 10, reset * 1000)).toBe(10)
    expect(mocks.runFile).toHaveBeenCalledTimes(4)
  })

  it('pins each request to its stored credential and shares concurrent/cache reads', async () => {
    database.setMeta('me', 'Octocat')
    database.setMeta('agentAccount', 'octo-agent')
    const credentials = new Map([['Octocat', 'token-user'], ['octo-agent', 'token-automation']])
    mocks.runFile.mockImplementation(async (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      if (args[0] === 'auth') {
        const token = credentials.get(args.at(-1)!)
        if (!token) throw new Error('Stored account not found with this casing')
        return { stdout: token }
      }
      expect(options.env.GH_TOKEN).toMatch(/^token-(user|automation)$/)
      return { stdout: JSON.stringify(payload()) }
    })
    const [first, second] = await Promise.all([quota.readGithubQuota(), quota.readGithubQuota()])
    expect(first).toEqual(second)
    expect(first.accounts.map((account) => [account.login, account.roles])).toEqual([['Octocat', ['user']], ['octo-agent', ['automation']]])
    expect(first.accounts.every((account) => account.error === null)).toBe(true)
    expect(mocks.runFile).toHaveBeenCalledTimes(4)
    expect(mocks.runFile.mock.calls[0][2].env).toMatchObject({ GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_ENTERPRISE_TOKEN: undefined })
    await quota.readGithubQuota()
    expect(mocks.runFile).toHaveBeenCalledTimes(4)
    database.setMeta('agentAccount', 'OCTOCAT')
    const shared = await quota.readGithubQuota()
    expect(shared.accounts).toHaveLength(1)
    expect(shared.accounts[0].roles).toEqual(['user', 'automation'])
    expect(mocks.runFile).toHaveBeenCalledTimes(4)
  })

  it('answers the browser from the last observation at once and reads it again behind the answer', async () => {
    database.setMeta('me', 'Octocat')
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({ stdout: args[0] === 'auth' ? 'test-token' : JSON.stringify(payload(100)) }))
    const first = await quota.readGithubQuota()
    expect(mocks.runFile).toHaveBeenCalledTimes(2)
    vi.setSystemTime(T0 + quota.QUOTA_INTERVAL_MS + 1)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => {
      await gate
      return { stdout: args[0] === 'auth' ? 'test-token' : JSON.stringify(payload(200)) }
    })
    // GitHub is held: the answer still comes, from the last observation, with when it was made.
    const stale = await quota.readGithubQuota({ lastObserved: true })
    expect(stale.accounts[0].checkedAt).toBe(first.accounts[0].checkedAt)
    expect(mocks.runFile).toHaveBeenCalledTimes(3)
    release()
    await vi.waitFor(async () => expect((await quota.readGithubQuota({ lastObserved: true })).accounts[0].checkedAt).not.toBe(first.accounts[0].checkedAt))
  })

  it('never writes an older observation back over the monitor’s, even racing it', async () => {
    database.setMeta('me', 'a-user')
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({ stdout: args[0] === 'auth' ? 'token-a' : JSON.stringify(payload(100)) }))
    await quota.readGithubQuota()
    database.setMeta('agentAccount', 'b-agent')
    vi.setSystemTime(T0 + quota.QUOTA_INTERVAL_MS + 1)
    let releaseB!: () => void
    const gateB = new Promise<void>((resolve) => { releaseB = resolve })
    mocks.runFile.mockImplementation(async (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      if (args[0] === 'auth') return { stdout: args.at(-1) === 'b-agent' ? 'token-b' : 'token-a' }
      if (options.env.GH_TOKEN === 'token-b') { await gateB; return { stdout: JSON.stringify(payload(100)) } }
      // a-user's budget is now spent.
      return { stdout: JSON.stringify(payload(5000)) }
    })
    // The monitor reads both fresh; the browser takes a-user's older snapshot and joins b-agent's read.
    const monitor = quota.readGithubQuota()
    const browser = quota.readGithubQuota({ lastObserved: true })
    releaseB()
    await monitor
    expect((await browser).accounts.find((account) => account.login === 'a-user')!.buckets.find((bucket) => bucket.resource === 'core')!.remaining).toBe(4900)
    expect(alerts.openAlerts().map((alert) => alert.kind)).toContain('github_quota_exhausted')
  })

  it('writes a read\'s quota histories and risk windows in one commit each, never one per key', async () => {
    database.setMeta('me', 'Octocat')
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({ stdout: args[0] === 'auth' ? 'test-token' : JSON.stringify(payload()) }))
    const written: boolean[] = []
    const write = database.setMeta
    const spy = vi.spyOn(database, 'setMeta').mockImplementation((key: string, value: string) => { written.push(database.db.inTransaction || database.observationOpen()); return write(key, value) })
    try { await quota.readGithubQuota() } finally { spy.mockRestore() }
    // The core and graphql histories, three resources' samples and their windows: all inside a transaction,
    // the samples in an observation's on the cursor connection.
    expect(written.length).toBeGreaterThanOrEqual(5)
    expect(written.every(Boolean)).toBe(true)
  })

  it('reads an account never observed now, even for the browser', async () => {
    database.setMeta('me', 'Octocat')
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({ stdout: args[0] === 'auth' ? 'test-token' : JSON.stringify(payload()) }))
    const report = await quota.readGithubQuota({ lastObserved: true })
    expect(report.accounts[0].error).toBe(null)
    expect(mocks.runFile).toHaveBeenCalledTimes(2)
  })

  it('expires the cache from request start so CLI latency does not skip the next tick', async () => {
    database.setMeta('me', 'Octocat')
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => {
      vi.setSystemTime(Date.now() + 100)
      return { stdout: args[0] === 'auth' ? 'test-token' : JSON.stringify(payload()) }
    })
    await quota.readGithubQuota()
    expect(Date.now()).toBe(T0 + 200)
    vi.setSystemTime(T0 + 15_000)
    await quota.readGithubQuota()
    expect(mocks.runFile).toHaveBeenCalledTimes(4)
  })

  it('reports account failures without stderr secrets and preserves the other account', async () => {
    database.setMeta('me', 'octocat')
    database.setMeta('agentAccount', 'octo-agent')
    mocks.runFile.mockImplementation(async (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      if (args[0] === 'auth') return { stdout: `token-${args.at(-1)}` }
      if (options.env.GH_TOKEN === 'token-octocat') throw new Error('token-octocat ghp_secret')
      return { stdout: JSON.stringify(payload()) }
    })
    const result = await quota.readGithubQuota()
    expect(result.accounts[0]).toMatchObject({ error: expect.stringContaining('could not be read'), buckets: [] })
    expect(result.accounts[1].error).toBeNull()
    expect(JSON.stringify(result)).not.toMatch(/token-|ghp_secret/)
  })

  it('suppresses issuance when Off is selected during an in-flight quota read and after restart', async () => {
    database.setMeta('me', 'octocat')
    let release: (() => void) | undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'auth') return { stdout: 'test-stored-credential' }
      await held
      return { stdout: JSON.stringify(payload(5000)) }
    })
    const pending = quota.readGithubQuota()
    await Promise.resolve()
    database.setMeta('notification_settings', JSON.stringify({ enabled: false }))
    release!()
    expect((await pending).accounts[0].buckets[0].remaining).toBe(0)
    expect(alerts.openAlerts()).toEqual([])
    await quota.stopGithubQuotaRuntime()
    database.closeDatabase()
    vi.resetModules()
    database = await import('../server/db')
    alerts = await import('../server/alerts/store')
    quota = await import('../server/github-quota')
    quota.startGithubQuotaRuntime()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(mocks.runFile).toHaveBeenCalledTimes(4)
    expect(alerts.openAlerts()).toEqual([])
  })

  it('does not publish results for identities changed during a read', async () => {
    database.setMeta('me', 'octocat')
    mocks.runFile.mockImplementation(async () => {
      database.setMeta('me', 'other')
      return { stdout: JSON.stringify(payload(5000)) }
    })
    await expect(quota.readGithubQuota()).rejects.toThrow('accounts changed')
    expect(alerts.openAlerts()).toEqual([])
  })
})

describe('quota notifications', () => {
  const account = (used: number, riskPercent: number | null, error: string | null = null): GithubQuotaAccount => ({
    login: 'octocat', roles: ['user'], checkedAt: new Date(T0).toISOString(), error,
    buckets: error ? [] : [{ resource: 'core', label: 'REST API', limit: 5000, used, remaining: 5000 - used, resetAt: new Date(reset * 1000).toISOString(), perMinute: 100, riskPercent }],
  })

  const sample = (accounts: GithubQuotaAccount[], now: number) => quota.syncQuotaAlerts(accounts.map((entry) => ({ ...entry, checkedAt: new Date(now).toISOString() })), now)
  const sustained = (value: GithubQuotaAccount) => { sample([value], T0); sample([value], T0 + 30_000) }

  it('preserves an upgraded warning and its dismissal without risk history until recovery', () => {
    const dedupeKey = `github-quota:octocat:core:${reset * 1000}:warning`
    alerts.raiseAlert({ kind: 'github_quota_warning', dedupeKey, title: 'Existing warning', body: 'Known condition', path: '/' }, T0 - 60_000)
    const before = alerts.openAlerts({ now: T0 })[0]
    alerts.dismissAlert(alerts.alertSeq(before.id)!, T0 - 30_000)
    sample([account(100, 50)], T0)
    sample([account(200, 50)], T0 + 15_000)
    expect(alerts.openAlerts({ now: T0 + 15_000 })).toMatchObject([{ id: before.id, dismissedAt: new Date(T0 - 30_000).toISOString() }])
    sample([account(300, 49)], T0 + 20_000)
    expect(alerts.openAlerts({ now: T0 + 20_000 })).toEqual([])
    sample([account(400, 80)], T0 + 30_000)
    expect(alerts.openAlerts({ now: T0 + 30_000 })).toEqual([])
    sample([account(500, 80)], T0 + 60_000)
    expect(alerts.openAlerts({ now: T0 + 60_000 })[0].id).not.toBe(before.id)
  })

  it('resolves a known recovery while off, then requires a new sustained condition', () => {
    sustained(account(100, 50))
    const old = alerts.openAlerts()[0]
    alerts.dismissAlert(old.seq)
    database.setMeta('notification_settings', JSON.stringify({ enabled: false }))
    sample([account(200, 0)], T0 + 45_000)
    expect(alerts.openAlerts()).toEqual([])
    sample([account(300, 90)], T0 + 60_000)
    database.setMeta('notification_settings', JSON.stringify({ enabled: true }))
    sample([account(400, 90)], T0 + 75_000)
    expect(alerts.openAlerts()).toEqual([])
    sample([account(500, 90)], T0 + 90_000)
    expect(alerts.openAlerts()).toMatchObject([{ dismissedAt: null }])
    expect(alerts.openAlerts()[0].id).not.toBe(old.id)
  })

  it("says when the budget resets on Poise's clock in Settings' zone, naming the zone", () => {
    const resets = () => alerts.openAlerts()[0].body.replace(/^.* Resets at /, 'Resets at ')
    database.setMeta('timezone', 'Europe/Helsinki')
    sustained(account(100, 50))
    expect(resets()).toBe('Resets at 16:00 EEST.')
    database.setMeta('timezone', '')
    sample([account(110, 50)], T0 + 45_000)
    expect(resets()).toBe('Resets at 13:00 UTC.')
    // Settings refuses a zone it does not know; one stored before that reads in UTC, which the body names.
    database.setMeta('timezone', 'Mars/Olympus')
    sample([account(120, 50)], T0 + 60_000)
    expect(resets()).toBe('Resets at 13:00 UTC.')
  })

  it('requires 50 percent risk across distinct observations at least 30 seconds apart', () => {
    sample([account(100, 49)], T0)
    sample([account(200, 80)], T0 + 15_000)
    sample([account(300, 80)], T0 + 30_000)
    expect(alerts.openAlerts()).toEqual([])
    sample([account(400, 49)], T0 + 40_000)
    sample([account(500, 50)], T0 + 45_000)
    quota.syncQuotaAlerts([{ ...account(500, 50), checkedAt: new Date(T0 + 45_000).toISOString() }], T0 + 75_000)
    expect(alerts.openAlerts()).toEqual([])
    sample([account(600, 50)], T0 + 75_000)
    expect(alerts.openAlerts()).toMatchObject([{ kind: 'github_quota_warning' }])
  })

  it('deduplicates, updates risk, escalates after dismissal, and clears on reset or removal', () => {
    sustained(account(100, 50))
    const warning = alerts.openAlerts()[0]
    alerts.dismissAlert(warning.seq)
    sample([account(200, 90)], T0 + 60_000)
    expect(alerts.latestAlertSeq()).toBe(warning.seq)
    expect(alerts.openAlerts()[0].body).toContain('90%')
    expect(alerts.openAlerts()[0].dismissedAt).not.toBeNull()
    sample([account(5000, 100)], T0 + 120_000)
    expect(alerts.openAlerts()).toHaveLength(1)
    expect(alerts.openAlerts()[0]).toMatchObject({ kind: 'github_quota_exhausted', dismissedAt: null })
    sample([account(0, null, 'Network unavailable')], reset * 1000)
    expect(alerts.openAlerts()).toHaveLength(0)
    sample([account(5000, 100)], T0)
    sample([], T0 + 60_000)
    expect(alerts.openAlerts()).toHaveLength(0)
  })

  it('keeps known risk on failed reads, clears recovery, and respects Notifications off', async () => {
    sustained(account(100, 50))
    sample([account(0, null, 'Network unavailable')], T0 + 60_000)
    expect(alerts.openAlerts()).toHaveLength(1)
    sample([account(100, null)], T0 + 90_000)
    expect(alerts.openAlerts()).toHaveLength(1)
    sample([account(100, 0)], T0 + 120_000)
    expect(alerts.openAlerts()).toHaveLength(0)
    database.setMeta('notification_settings', JSON.stringify({ enabled: false }))
    database.setMeta('me', 'octocat')
    sample([account(5000, 100)], T0)
    mocks.runFile.mockResolvedValue({ stdout: JSON.stringify(payload(5000)) })
    quota.startGithubQuotaRuntime()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(mocks.runFile).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(mocks.runFile).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(150_000)
    expect(mocks.runFile).toHaveBeenCalled()
    expect(alerts.openAlerts()).toHaveLength(0)
  })

  it('clears exhaustion on confirmed remaining quota even while the rate is unknown', () => {
    const exhausted = quota.quotaBuckets(payload(5000), 'octocat', T0)[0]
    sample([{ ...account(5000, 100), buckets: [exhausted] }], T0)
    expect(alerts.openAlerts()[0].kind).toBe('github_quota_exhausted')
    const recovered = quota.quotaBuckets(payload(100), 'octocat', T0 + 15_000)[0]
    expect(recovered).toMatchObject({ remaining: 4900, perMinute: null, riskPercent: null })
    sample([{ ...account(100, null), buckets: [recovered] }], T0 + 15_000)
    expect(alerts.openAlerts()).toHaveLength(0)
  })

  it('monitors while Analytics is closed and stops cleanly', async () => {
    database.setMeta('me', 'octocat')
    mocks.runFile.mockResolvedValue({ stdout: JSON.stringify(payload(5000)) })
    quota.startGithubQuotaRuntime()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(alerts.openAlerts()[0].kind).toBe('github_quota_exhausted')
    await quota.stopGithubQuotaRuntime()
    const count = mocks.runFile.mock.calls.length
    await vi.advanceTimersByTimeAsync(180_000)
    expect(mocks.runFile).toHaveBeenCalledTimes(count)
  })
})

describe('quota chart observations', () => {
  it('persists one latest snapshot per hour across resets and restarts without extra upstream reads', async () => {
    quota.quotaBuckets(payload(100), 'octocat', T0)
    quota.quotaBuckets(payload(300), 'octocat', T0 + 60_000)
    let bucket = quota.quotaBuckets(payload(40, reset + 3600), 'octocat', T0 + 3_600_000)[0]
    expect(bucket.history?.map((sample) => sample.used)).toEqual([300, 40])
    vi.resetModules()
    quota = await import('../server/github-quota')
    database = await import('../server/db')
    bucket = quota.quotaBuckets(payload(50, reset + 7200), 'octocat', T0 + 7_200_000)[0]
    expect(bucket.history?.map((sample) => sample.used)).toEqual([300, 40, 50])
    expect(mocks.runFile).not.toHaveBeenCalled()
    bucket = quota.quotaBuckets(payload(20, reset + 8 * 86_400), 'octocat', T0 + 8 * 86_400_000)[0]
    expect(bucket.history).toHaveLength(1)
    expect(bucket.history?.[0].used).toBe(20)
  })

  it('gives exactly 24 slots and leaves unobserved hours unknown', () => {
    const samples = [{ at: T0, used: 100, remaining: 4900, limit: 5000 }]
    const hours = quotaHours(samples, T0 + 3_600_000)
    expect(hours).toHaveLength(24)
    expect(hours.filter(Boolean)).toEqual(samples)
    expect(hours[22]).toEqual(samples[0])
    expect(hours[23]).toBeNull()
  })
})

it('retains exactly 168 hourly slots including this hour after a full week', () => {
  const now = T0 + 30 * 60_000
  const history = Array.from({ length: 169 }, (_, i) => ({ at: now - (168 - i) * 3_600_000, used: i, remaining: 5000 - i, limit: 5000 }))
  database.setMeta('github-quota:hours:octocat:core', JSON.stringify(history))
  const bucket = quota.quotaBuckets(payload(200), 'octocat', now)[0]
  expect(bucket.history).toHaveLength(168)
  expect(bucket.history?.[0].at).toBe(now - 167 * 3_600_000)
  expect(bucket.history?.at(-1)?.used).toBe(200)
})

describe('cached snapshots for health', () => {
  it('reads unobserved accounts as null without running any subprocess', () => {
    expect(quota.githubQuotaSnapshots()).toEqual([])
    database.setMeta('me', 'Octocat')
    database.setMeta('agentAccount', 'octo-agent')
    expect(quota.githubQuotaSnapshots()).toEqual([
      { login: 'Octocat', roles: ['user'], checkedAt: null, observationAgeMs: null, exhausted: [], error: null },
      { login: 'octo-agent', roles: ['automation'], checkedAt: null, observationAgeMs: null, exhausted: [], error: null },
    ])
    expect(mocks.runFile).not.toHaveBeenCalled()
  })

  it('projects the monitor cache, flagging only live exhausted budgets', async () => {
    database.setMeta('me', 'octocat')
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => {
      if (args[0] === 'auth') return { stdout: 'test-token' }
      return { stdout: JSON.stringify({ resources: {
        core: { used: 5000, remaining: 0, limit: 5000, reset },
        graphql: { used: 0, remaining: 0, limit: 0, reset },
        search: { used: 30, remaining: 0, limit: 30, reset: T0 / 1000 - 60 },
      } }) }
    })
    await quota.readGithubQuota()
    const calls = mocks.runFile.mock.calls.length
    expect(quota.githubQuotaSnapshots()).toEqual([{
      login: 'octocat', roles: ['user'], checkedAt: new Date(T0).toISOString(),
      observationAgeMs: 0, exhausted: ['core'], error: null,
    }])
    expect(mocks.runFile.mock.calls.length).toBe(calls)
  })

  it('reports the monitor failure and clears it on the next success', async () => {
    database.setMeta('me', 'octocat')
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      // Identities changed mid-read: the whole pass fails instead of
      // publishing a mixed result, and health carries the failure.
      mocks.runFile.mockImplementation(async () => {
        database.setMeta('me', 'other')
        return { stdout: JSON.stringify(payload()) }
      })
      quota.checkGithubQuota()
      await quota.stopGithubQuotaRuntime()
      expect(quota.githubQuotaSnapshots()).toEqual([{
        login: 'other', roles: ['user'], checkedAt: null, observationAgeMs: null,
        exhausted: [], error: 'GitHub accounts changed while reading quota; retry.',
      }])
      mocks.runFile.mockImplementation(async (_command: string, args: string[]) => (
        { stdout: args[0] === 'auth' ? 'test-token' : JSON.stringify(payload()) }))
      quota.checkGithubQuota()
      await quota.stopGithubQuotaRuntime()
      expect(quota.githubQuotaSnapshots()).toEqual([{
        login: 'other', roles: ['user'], checkedAt: new Date(T0).toISOString(),
        observationAgeMs: 0, exhausted: [], error: null,
      }])
    } finally {
      error.mockRestore()
    }
  })
})
