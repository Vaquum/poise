import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mergeableAnswer, mergeableNumbers } from './mergeable-fixture'

const mocks = vi.hoisted(() => ({
  runFile: vi.fn(),
  meta: {} as Record<string, string>,
  orgs: [
    { login: 'alpha', datastorePath: '/alpha.sqlite', status: 'ready', error: null as string | null },
    { login: 'beta', datastorePath: '/beta.sqlite', status: 'ready', error: null as string | null },
  ],
}))
vi.mock('../server/db', () => ({ getMeta: (key: string) => mocks.meta[key] ?? null, setMeta: vi.fn(), db: { transaction: (fn: (...args: never[]) => unknown) => fn } }))
vi.mock('../server/process', () => ({ runFile: mocks.runFile, MAX_PROCESS_ARG_BYTES: 64 * 1024 }))
vi.mock('../server/organizations', () => ({
  getOrganizations: () => mocks.orgs,
  readyOrganizations: () => mocks.orgs.filter((org) => org.status === 'ready'),
  organizationArgs: (org: { datastorePath: string }, args: string[]) => ['--db', org.datastorePath, ...args],
}))
const { handleGhBody, invalidateRepoListCache, listOrganizationsRepos, listOrgRepos, readInvolvedPullRequests, readOwnPullRequests } = await import('../server/gh')

function record(org: string, number: number, day: number, reviewers?: string[] | null) {
  const date = `2026-09-${String(day).padStart(2, '0')}T00:00:00Z`
  return {
    repo: `${org}/same`, number, status: 'open', author: 'octocat', title: `${org} ${number}`, url: `https://github.com/${org}/same/pull/${number}`,
    created_at: date, updated_at: date, closed_at: null, comments_count: 0,
    ...(reviewers === undefined ? {} : { requested_reviewers: reviewers === null ? null : JSON.stringify(reviewers) }),
  }
}

// A held entry for a --mergeable answer without evidence: no reasons beyond
// what the legacy fields show, no check names, every thread taken as read.
function heldStatic(number: number, reasons: string[]) {
  return { repo: 'alpha/same', number, head: null, held: { reasons, checks: { failing: [], failingCount: 0, runningCount: 0, partial: true }, threadsChecked: true } }
}

// A held entry for a read that failed outright: nothing is known.
function heldUnknown(number: number) {
  return { repo: 'alpha/same', number, head: null, held: { reasons: ['unknown'], checks: { failing: [], failingCount: 0, runningCount: 0, partial: false }, threadsChecked: false } }
}

beforeEach(() => {
  mocks.meta = { me: 'octocat' }
  mocks.runFile.mockReset()
  mocks.orgs.forEach((org) => { org.status = 'ready'; org.error = null })
  invalidateRepoListCache()
  mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({
    stdout: JSON.stringify(args[1] === '/alpha.sqlite' ? [record('alpha', 1, 5), record('alpha', 2, 1)] : [record('beta', 1, 6), record('beta', 2, 3)]), stderr: '',
  }))
})

describe('organization data aggregation', () => {
  it('lets an identical list read join one already running, and reads afresh once it settles', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const answer = mocks.runFile.getMockImplementation()!
    mocks.runFile.mockImplementation(async (...args: Parameters<typeof answer>) => { await gate; return answer(...args) })
    const body = { operation: 'list', record_type: 'pull_request' }
    const first = handleGhBody({ ...body })
    const joined = handleGhBody({ ...body })
    const other = handleGhBody({ ...body, org: 'alpha' })
    release()
    // The identical read is the same answer; another selection is its own.
    expect(await joined).toBe(await first)
    expect(await other).not.toBe(await first)
    // Identical datastore reads in flight are shared below the list (runCli), so
    // the other selection's one view joins the first read's.
    expect(mocks.runFile).toHaveBeenCalledTimes(2)
    expect(await handleGhBody({ ...body })).not.toBe(await first)
    expect(mocks.runFile).toHaveBeenCalledTimes(4)
  })

  it('never joins a read started before the accounts or an organization changed', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const answer = mocks.runFile.getMockImplementation()!
    mocks.runFile.mockImplementation(async (...args: Parameters<typeof answer>) => { await gate; return answer(...args) })
    const body = { operation: 'list', record_type: 'pull_request' }
    const before = handleGhBody({ ...body })
    mocks.meta.agentAccount = 'automation'
    const afterAccount = handleGhBody({ ...body })
    mocks.orgs[1]!.status = 'initializing'
    const afterOrganization = handleGhBody({ ...body })
    release()
    const [read, accountRead, organizationRead] = await Promise.all([before, afterAccount, afterOrganization])
    // Each is its own list read, never the answer of one started before the change.
    expect(accountRead).not.toBe(read)
    expect(organizationRead).not.toBe(accountRead)
    expect((read.body as { records: Array<{ repo: string }> }).records.some((r) => r.repo.startsWith('beta/'))).toBe(true)
    expect((organizationRead.body as { records: Array<{ repo: string }> }).records.every((r) => r.repo.startsWith('alpha/'))).toBe(true)
    // Identical datastore reads in flight are shared below the list (runCli):
    // two organizations; then only the automation account's two are new.
    expect(mocks.runFile).toHaveBeenCalledTimes(2 + 2)
  })

  it('keeps same repository names and issue numbers distinct, and paginates the combined order', async () => {
    const result = await handleGhBody({ operation: 'list', record_type: 'pull_request', offset: 1, limit: 2 })
    expect((result.body as any).records.map((r: any) => `${r.repo}#${r.number}`)).toEqual(['alpha/same#1', 'beta/same#2'])
    // Organizations are read at once, so their calls may start in either order.
    expect(mocks.runFile.mock.calls.map((call) => call[1].slice(0, 2)).sort()).toEqual([['--db', '/alpha.sqlite'], ['--db', '/beta.sqlite']])
    for (const call of mocks.runFile.mock.calls) expect(call[1]).toEqual(expect.arrayContaining(['--limit', '3']))
  })

  it('only queries the selected organization and rejects unknown selections', async () => {
    const result = await handleGhBody({ operation: 'list', record_type: 'issue', org: 'BETA' })
    expect((result.body as any).records.every((r: any) => r.repo === 'beta/same')).toBe(true)
    expect(mocks.runFile).toHaveBeenCalledTimes(1)
    await expect(handleGhBody({ operation: 'list', org: 'outside' })).rejects.toThrow('not configured')
  })

  it('does not truncate counts or searches before applying their filters', async () => {
    const result = await handleGhBody({ operation: 'list', record_type: 'issue', count_only: true, q: 'beta' })
    expect(result.body).toEqual({ count: 2, errors: [] })
    for (const call of mocks.runFile.mock.calls) expect(call[1]).not.toContain('--limit')
  })

  it('retains healthy organizations and explicitly reports an unavailable one', async () => {
    mocks.runFile.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[1] === '/beta.sqlite') throw new Error('offline')
      return { stdout: JSON.stringify([record('alpha', 1, 5)]), stderr: '' }
    })
    const result = await handleGhBody({ operation: 'list', record_type: 'issue' })
    expect((result.body as any).records).toHaveLength(1)
    expect((result.body as any).errors).toEqual([{ org: 'beta', error: 'offline' }])
    await expect(handleGhBody({ operation: 'list', record_type: 'issue', org: 'beta' })).rejects.toThrow('offline')
  })

  it('reports a failed sync even when its cached records are still readable', async () => {
    mocks.orgs[1].error = 'Synchronization failed'
    const result = await handleGhBody({ operation: 'list', record_type: 'issue' })
    expect((result.body as any).records).toHaveLength(4)
    expect((result.body as any).errors).toEqual([{ org: 'beta', error: 'Synchronization failed' }])
  })

  it('rejects a database that contains another owner rather than exposing it', async () => {
    mocks.runFile.mockResolvedValue({ stdout: JSON.stringify([record('outside', 1, 5)]), stderr: '' })
    await expect(handleGhBody({ operation: 'list', record_type: 'issue' })).rejects.toThrow('outside alpha')
  })

  it('excludes initializing databases and rejects writes to unconfigured owners', async () => {
    mocks.orgs[1].status = 'initializing'
    await handleGhBody({ operation: 'list', record_type: 'issue' })
    expect(mocks.runFile).toHaveBeenCalledTimes(1)
    mocks.runFile.mockClear()
    const result = await handleGhBody({ operation: 'open_issue', repository_full_name: 'beta/same', title: 'Must not post' })
    expect(result.status).toBe(400)
    expect(mocks.runFile).not.toHaveBeenCalled()
  })
})

describe('repository lists kept across restarts', () => {
  it('answers a picker from the list kept before a restart and reads it again behind; validation and older lists wait for GitHub', async () => {
    let names = ['alpha/fresh']
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    mocks.runFile.mockImplementation(async () => { await gate; return { stdout: JSON.stringify({ repos: names.map((full_name) => ({ full_name })) }), stderr: '' } })
    // Kept by an earlier process, after the organizations last changed here.
    mocks.meta['repo_list:octocat:alpha'] = JSON.stringify({ repos: ['alpha/kept'], at: Date.now() + 1 })
    expect((await listOrganizationsRepos('alpha', true)).repos).toEqual(['alpha/kept'])
    expect(mocks.runFile).toHaveBeenCalledTimes(1)
    release()
    await vi.waitFor(async () => expect((await listOrganizationsRepos('alpha', true)).repos).toEqual(['alpha/fresh']))
    // A changed list is kept for the next restart; an unchanged one is not written again.
    const setMeta = (await import('../server/db')).setMeta as unknown as ReturnType<typeof vi.fn>
    expect(setMeta).toHaveBeenCalledWith('repo_list:octocat:alpha', expect.stringContaining('"repos":["alpha/fresh"]'))
    // A list kept before the organizations changed here, or outside the organization, is never shown.
    invalidateRepoListCache()
    mocks.meta['repo_list:octocat:alpha'] = JSON.stringify({ repos: ['alpha/old'], at: Date.now() - 1 })
    names = ['alpha/fresh', 'alpha/new']
    expect((await listOrganizationsRepos('alpha', true)).repos).toEqual(['alpha/fresh', 'alpha/new'])
    invalidateRepoListCache()
    mocks.meta['repo_list:octocat:alpha'] = JSON.stringify({ repos: ['beta/other'], at: Date.now() + 1 })
    expect((await listOrganizationsRepos('alpha', true)).repos).toEqual(['alpha/fresh', 'alpha/new'])
    // Validation never takes a kept list.
    invalidateRepoListCache()
    mocks.meta['repo_list:octocat:alpha'] = JSON.stringify({ repos: ['alpha/kept'], at: Date.now() + 1 })
    expect(await listOrgRepos('alpha')).toEqual(['alpha/fresh', 'alpha/new'])
  })
})

describe('the accounts GitHub is read as', () => {
  it('answers a picker from the last repository list once it is old and reads it again behind; validation waits for a fresh one', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-13T05:00:00Z'), toFake: ['Date'] })
    try {
      let names = ['alpha/one']
      mocks.runFile.mockImplementation(async () => ({ stdout: JSON.stringify({ repos: names.map((full_name) => ({ full_name })) }), stderr: '' }))
      expect((await listOrganizationsRepos('alpha', true)).repos).toEqual(['alpha/one'])
      // Past the list's five minutes: the picker has the last list at once, and it is read again behind.
      names = ['alpha/one', 'alpha/two']
      vi.setSystemTime(Date.parse('2026-11-13T05:06:00Z'))
      expect((await listOrganizationsRepos('alpha', true)).repos).toEqual(['alpha/one'])
      await vi.waitFor(() => expect(mocks.runFile).toHaveBeenCalledTimes(2))
      await vi.waitFor(async () => expect((await listOrganizationsRepos('alpha', true)).repos).toEqual(['alpha/one', 'alpha/two']))
      expect(mocks.runFile).toHaveBeenCalledTimes(2)
      // A read again that fails leaves the last list, shown with why it is not newer, until one succeeds.
      vi.setSystemTime(Date.parse('2026-11-13T05:12:00Z'))
      mocks.runFile.mockImplementation(async () => { throw new Error('GitHub rate limit') })
      expect((await listOrganizationsRepos('alpha', true)).repos).toEqual(['alpha/one', 'alpha/two'])
      await vi.waitFor(async () => expect(await listOrganizationsRepos('alpha', true)).toEqual({
        repos: ['alpha/one', 'alpha/two'], errors: [{ org: 'alpha', error: 'GitHub rate limit; showing the list read before' }] }))
      mocks.runFile.mockImplementation(async () => ({ stdout: JSON.stringify({ repos: names.map((full_name) => ({ full_name })) }), stderr: '' }))
      await vi.waitFor(async () => expect(await listOrganizationsRepos('alpha', true)).toEqual({ repos: ['alpha/one', 'alpha/two'], errors: [] }))
      // Validation never takes a list past its time: it waits for the fresh one.
      names = ['alpha/one', 'alpha/three', 'alpha/two']
      vi.setSystemTime(Date.parse('2026-11-13T05:24:00Z'))
      const before = mocks.runFile.mock.calls.length
      expect(await listOrgRepos('alpha')).toEqual(['alpha/one', 'alpha/three', 'alpha/two'])
      expect(mocks.runFile).toHaveBeenCalledTimes(before + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keys repository discovery by identity even when the owner stays unchanged', async () => {
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({
      stdout: JSON.stringify({ repos: [{ full_name: `${args[1]}/${args[3]}` }] }), stderr: '',
    }))
    expect(await listOrgRepos('alpha')).toEqual(['alpha/octocat'])
    mocks.meta.me = 'another-person'
    expect(await listOrgRepos('alpha')).toEqual(['alpha/another-person'])
    expect(mocks.runFile).toHaveBeenCalledTimes(2)
    mocks.meta.me = ''
    await expect(listOrgRepos('alpha')).rejects.toThrow('Set your GitHub account')
  })

  it('lists repositories as your own account and not without it', async () => {
    mocks.runFile.mockImplementation(async (_cmd: string, args: string[]) => ({ stdout: JSON.stringify({ repos: [{ full_name: `${args[1]}/same` }] }), stderr: '' }))
    await listOrgRepos()
    expect(mocks.runFile.mock.calls.map(([command, args]) => [command, ...args])).toEqual([
      ['github-interface', '--view-repos', 'alpha', '--token-user', 'octocat'],
      ['github-interface', '--view-repos', 'beta', '--token-user', 'octocat'],
    ])
    invalidateRepoListCache()
    mocks.runFile.mockClear()
    mocks.meta = {}
    await expect(listOrgRepos()).rejects.toThrow('Set your GitHub account in Settings → General to list repositories')
    expect(mocks.runFile).not.toHaveBeenCalled()
  })

  it('checks which pull requests are green as the agent account', async () => {
    mocks.meta = { me: 'octocat', agentAccount: 'review-bot' }
    mocks.runFile.mockImplementation(async (command: string, args: string[]) => command === 'github-interface'
      ? mergeableAnswer(args, () => ({ status: 'green' }))
      : { stdout: JSON.stringify(args[1] === '/alpha.sqlite' ? [record('alpha', 1, 5)] : []), stderr: '' })
    const result = await handleGhBody({ operation: 'green_pr' })
    expect(result.body).toEqual({ records: [{ repo: 'alpha/same', number: 1, status: 'green' }], held: [heldStatic(1, [])], errors: [] })
    const checks = mocks.runFile.mock.calls.filter(([command]) => command === 'github-interface')
    expect(checks.map(([, args]) => args)).toEqual([[
      '--mergeable', '--requests-json', JSON.stringify([{ repository: 'alpha/same', number: 1 }]), '--token-user', 'review-bot',
    ]])
  })

  it('passes on each pull request\'s colour: yellow while a check or a conversation is not done', async () => {
    mocks.meta = { me: 'octocat', agentAccount: 'review-bot' }
    const colours: Record<number, unknown> = { 2: { mergeable: true, status: 'yellow' }, 3: { mergeable: false, status: null } }
    mocks.runFile.mockImplementation(async (command: string, args: string[]) => command === 'github-interface'
      ? mergeableAnswer(args, (number) => colours[number])
      : { stdout: JSON.stringify(args[1] === '/alpha.sqlite' ? [record('alpha', 2, 5), record('alpha', 3, 4)] : []), stderr: '' })
    const result = await handleGhBody({ operation: 'green_pr' })
    expect(result.body).toEqual({ records: [{ repo: 'alpha/same', number: 2, status: 'yellow' }], held: [heldStatic(2, []), heldStatic(3, [])], errors: [] })
  })

  it('reads your own open pull requests, and leaves one GitHub is still working out unknown', async () => {
    mocks.meta = { me: 'octocat', agentAccount: 'review-bot' }
    const answers: Record<number, unknown> = {
      7: { action: 'mergeable', mergeable: true, github_mergeable: true, github_mergeable_state: 'clean', state: 'open', status: 'green' },
      8: { action: 'mergeable', mergeable: false, github_mergeable: null, github_mergeable_state: 'unknown', state: 'open', status: null },
      9: { action: 'mergeable', mergeable: false, github_mergeable: true, github_mergeable_state: 'blocked', state: 'open', status: null },
    }
    const pull = (number: number, author: string) => ({ ...record('alpha', number, 5), author })
    mocks.runFile.mockImplementation(async (command: string, args: string[]) => command === 'github-interface'
      ? mergeableAnswer(args, (number) => answers[number])
      : { stdout: JSON.stringify(args[1] === '/alpha.sqlite' ? [pull(7, 'octocat'), pull(8, 'review-bot'), pull(9, 'octocat'), pull(10, 'someone-else')] : []), stderr: '' })
    expect(await readOwnPullRequests()).toEqual({
      pullRequests: [
        { repo: 'alpha/same', number: 7, title: 'alpha 7', status: 'green', held: { reasons: [], checks: { failing: [], failingCount: 0, runningCount: 0, partial: true }, threadsChecked: true } },
        { repo: 'alpha/same', number: 8, title: 'alpha 8', status: undefined, held: { reasons: ['unknown'], checks: { failing: [], failingCount: 0, runningCount: 0, partial: true }, threadsChecked: true } },
        { repo: 'alpha/same', number: 9, title: 'alpha 9', status: null, held: { reasons: ['blocked'], checks: { failing: [], failingCount: 0, runningCount: 0, partial: true }, threadsChecked: true } },
      ],
      read: ['alpha', 'beta'],
      tracked: ['alpha', 'beta'],
    })
    // Someone else's pull request is not asked about. One read covers the rest.
    const asked = mocks.runFile.mock.calls.filter(([command]) => command === 'github-interface').map(([, args]) => mergeableNumbers(args))
    expect(asked).toEqual([[7, 8, 9]])
    // Current colours only what is known. The held list covers every checked
    // pull request: the computing one is unknown, the blocked one with no
    // other evidence is blocked, and the datastore row the CLI never
    // answered is unknown with nothing known.
    expect((await handleGhBody({ operation: 'green_pr' })).body).toEqual({
      records: [{ repo: 'alpha/same', number: 7, status: 'green' }],
      held: [heldStatic(7, []), heldStatic(8, ['unknown']), heldStatic(9, ['blocked']), heldUnknown(10)],
      errors: [],
    })
  })

  it('reads no pull requests of yours until both GitHub accounts are set', async () => {
    mocks.meta = { me: 'octocat' }
    expect(await readOwnPullRequests()).toEqual({ pullRequests: [], read: [], tracked: [] })
    expect(mocks.runFile).not.toHaveBeenCalled()
  })

  it('says the agent account is missing instead of reporting nothing green', async () => {
    await expect(handleGhBody({ operation: 'green_pr' })).rejects.toThrow('No agent account is set')
    expect(mocks.runFile).not.toHaveBeenCalled()
  })

  it('opens an issue only as your own account, never as gh\'s active one', async () => {
    mocks.meta = {}
    const result = await handleGhBody({ operation: 'open_issue', repository_full_name: 'alpha/same', title: 'Mine' })
    expect(result).toEqual({ status: 400, body: { error: 'Set your GitHub account in Settings → General before creating issues' } })
    expect(mocks.runFile).not.toHaveBeenCalled()
  })
})

describe('organization repository discovery', () => {
  it('caches by organization and keeps full identities in combined pickers', async () => {
    mocks.runFile.mockImplementation(async (_cmd: string, args: string[]) => ({ stdout: JSON.stringify({ repos: [{ full_name: `${args[1]}/same` }] }), stderr: '' }))
    expect(await listOrgRepos()).toEqual(['alpha/same', 'beta/same'])
    expect(await listOrgRepos('beta')).toEqual(['beta/same'])
    expect(mocks.runFile).toHaveBeenCalledTimes(2)
  })

  it('returns partial discovery with an error, but refuses incomplete validation', async () => {
    mocks.runFile.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[1] === 'beta') throw new Error('permission denied')
      return { stdout: JSON.stringify({ repos: [{ full_name: 'alpha/same' }] }), stderr: '' }
    })
    expect(await listOrganizationsRepos()).toEqual({ repos: ['alpha/same'], errors: [{ org: 'beta', error: 'permission denied' }] })
    await expect(listOrgRepos()).rejects.toThrow('permission denied')
  })

  it('does not repopulate cache with an old request after invalidation', async () => {
    let finish!: (value: { stdout: string, stderr: string }) => void
    mocks.runFile.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const pending = listOrgRepos('alpha')
    invalidateRepoListCache()
    finish({ stdout: JSON.stringify({ repos: [{ full_name: 'alpha/old' }] }), stderr: '' })
    await pending
    mocks.runFile.mockResolvedValueOnce({ stdout: JSON.stringify({ repos: [{ full_name: 'alpha/new' }] }), stderr: '' })
    expect(await listOrgRepos('alpha')).toEqual(['alpha/new'])
  })
})

describe('concurrent pull request status reads', () => {
  function statusCalls() {
    return mocks.runFile.mock.calls.filter(([command, args]) => command === 'github-interface' && args[0] === '--mergeable')
  }

  function datastoreResult(args: string[], number: number) {
    return { stdout: JSON.stringify(args[1] === '/alpha.sqlite' ? [record('alpha', number, 5)] : []), stderr: '' }
  }

  it('shares one GitHub read between simultaneous Current and ready-PR notification requests', async () => {
    mocks.meta = { me: 'octocat', agentAccount: 'review-bot' }
    mocks.runFile.mockImplementation(async (command: string, args: string[]) => command === 'github-interface'
      ? mergeableAnswer(args, () => ({ status: 'green' }))
      : datastoreResult(args, 21))

    const [current, notices, otherCurrent] = await Promise.all([
      handleGhBody({ operation: 'green_pr', org: 'alpha' }),
      readOwnPullRequests(),
      handleGhBody({ operation: 'green_pr', org: 'alpha' }),
    ])

    expect(current.body).toEqual({ records: [{ repo: 'alpha/same', number: 21, status: 'green' }], held: [heldStatic(21, [])], errors: [] })
    expect(otherCurrent).toEqual(current)
    expect(notices.pullRequests).toEqual([{ repo: 'alpha/same', number: 21, title: 'alpha 21', status: 'green', held: { reasons: [], checks: { failing: [], failingCount: 0, runningCount: 0, partial: true }, threadsChecked: true } }])
    expect(statusCalls()).toHaveLength(1)
    await handleGhBody({ operation: 'green_pr', org: 'alpha' })
    expect(statusCalls()).toHaveLength(1)
  })

  it('keeps concurrent reads and cached results separate for different authenticated accounts', async () => {
    mocks.meta = { me: 'octocat', agentAccount: 'first-bot' }
    mocks.runFile.mockImplementation(async (command: string, args: string[]) => command === 'github-interface'
      ? mergeableAnswer(args, () => ({ status: args[4] === 'first-bot' ? 'green' : 'yellow' }))
      : datastoreResult(args, 22))

    const first = handleGhBody({ operation: 'green_pr', org: 'alpha' })
    mocks.meta.agentAccount = 'second-bot'
    const second = handleGhBody({ operation: 'green_pr', org: 'alpha' })
    const [firstResult, secondResult] = await Promise.all([first, second])

    expect(firstResult.body).toEqual({ records: [{ repo: 'alpha/same', number: 22, status: 'green' }], held: [heldStatic(22, [])], errors: [] })
    expect(secondResult.body).toEqual({ records: [{ repo: 'alpha/same', number: 22, status: 'yellow' }], held: [heldStatic(22, [])], errors: [] })
    expect(statusCalls().map(([, args]) => args[4]).sort()).toEqual(['first-bot', 'second-bot'])
    expect(await handleGhBody({ operation: 'green_pr', org: 'alpha' })).toEqual(secondResult)
    mocks.meta.agentAccount = 'first-bot'
    expect(await handleGhBody({ operation: 'green_pr', org: 'alpha' })).toEqual(firstResult)
    expect(statusCalls()).toHaveLength(2)
  })

  it.each(['transport', 'parse'] as const)('shares %s failures, keeps their existing cache duration, and retries after expiry', async (failure) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    const number = failure === 'transport' ? 23 : 24
    mocks.meta = { me: 'octocat', agentAccount: 'review-bot' }
    let failed = true
    mocks.runFile.mockImplementation(async (command: string, args: string[]) => {
      if (command !== 'github-interface') return datastoreResult(args, number)
      if (failed && failure === 'transport') throw new Error('GitHub unavailable')
      return failed ? { stdout: 'invalid JSON', stderr: '' } : mergeableAnswer(args, () => ({ status: 'green' }))
    })

    const [current, notices] = await Promise.all([
      handleGhBody({ operation: 'green_pr', org: 'alpha' }),
      readOwnPullRequests(),
    ])
    expect(current.body).toEqual({ records: [], held: [heldUnknown(number)], errors: [] })
    expect(notices.pullRequests).toEqual([{ repo: 'alpha/same', number, title: `alpha ${number}`, status: undefined, held: { reasons: ['unknown'], checks: { failing: [], failingCount: 0, runningCount: 0, partial: false }, threadsChecked: false } }])
    expect(statusCalls()).toHaveLength(1)

    failed = false
    clock.mockReturnValue(1_800_000_059_999)
    expect((await handleGhBody({ operation: 'green_pr', org: 'alpha' })).body).toEqual({ records: [], held: [heldUnknown(number)], errors: [] })
    expect(statusCalls()).toHaveLength(1)
    clock.mockReturnValue(1_800_000_060_000)
    const [retried, retriedNotices] = await Promise.all([
      handleGhBody({ operation: 'green_pr', org: 'alpha' }),
      readOwnPullRequests(),
    ])
    // green_pr answers with the expired failure at once and retries behind
    // it; the notices' read waits for that same retry.
    expect(retried.body).toEqual({ records: [], held: [heldUnknown(number)], errors: [] })
    expect(retriedNotices.pullRequests[0].status).toBe('green')
    expect(statusCalls()).toHaveLength(2)
    expect((await handleGhBody({ operation: 'green_pr', org: 'alpha' })).body)
      .toEqual({ records: [{ repo: 'alpha/same', number, status: 'green' }], held: [heldStatic(number, [])], errors: [] })
    expect(statusCalls()).toHaveLength(2)
  })
})

describe('requested reviews', () => {
  it('marks the pull requests that ask your account to review them', async () => {
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({
      stdout: JSON.stringify(args[1] === '/alpha.sqlite'
        ? [record('alpha', 1, 5, ['OctoCat']), record('alpha', 2, 4, ['hubot']), record('alpha', 3, 3, []), record('alpha', 4, 2, null), record('alpha', 5, 1)]
        : []),
      stderr: '',
    }))
    const result = await handleGhBody({ operation: 'list', record_type: 'pull_request', org: 'alpha' })
    expect((result.body as any).records.map((r: any) => [r.number, r.reviewRequested])).toEqual([
      [1, true], [2, false], [3, false], [4, null], [5, null],
    ])
  })

  it('leaves issues and rows without your account unknown', async () => {
    mocks.runFile.mockImplementation(async (_command: string, args: string[]) => ({
      stdout: JSON.stringify(args[1] === '/alpha.sqlite' ? [record('alpha', 1, 5, ['octocat'])] : []),
      stderr: '',
    }))
    const issues = await handleGhBody({ operation: 'list', record_type: 'issue', org: 'alpha' })
    expect((issues.body as any).records.map((r: any) => r.reviewRequested)).toEqual([null])
    mocks.meta = {}
    const anonymous = await handleGhBody({ operation: 'list', record_type: 'pull_request', org: 'alpha' })
    expect((anonymous.body as any).records.map((r: any) => r.reviewRequested)).toEqual([null])
  })

  it('reads every involved open pull request with its review state and nothing else', async () => {
    mocks.runFile.mockImplementation(async (command: string, args: string[]) => {
      if (command === 'github-interface') throw new Error('must not ask GitHub')
      return { stdout: JSON.stringify(args[1] === '/alpha.sqlite' ? [record('alpha', 1, 5, ['octocat']), record('alpha', 2, 4, [])] : []), stderr: '' }
    })
    expect(await readInvolvedPullRequests()).toEqual({
      pullRequests: [
        { repo: 'alpha/same', number: 1, title: 'alpha 1', reviewRequested: true },
        { repo: 'alpha/same', number: 2, title: 'alpha 2', reviewRequested: false },
      ],
      read: ['alpha', 'beta'],
      tracked: ['alpha', 'beta'],
    })
    mocks.meta = {}
    expect(await readInvolvedPullRequests()).toEqual({ pullRequests: [], read: [], tracked: [] })
  })
})
