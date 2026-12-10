import { createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ runFile: vi.fn() }))
vi.mock('../server/process', () => ({ runFile: mocks.runFile }))
vi.mock('../server/gh', () => ({ requireConfiguredRepository: vi.fn() }))

let root: string
let database: typeof import('../server/db')
let store: typeof import('../server/github-webhook-store')
let runtime: typeof import('../server/github-webhooks')
let registration: import('../server/github-webhook-store').GithubWebhook
const origin = 'https://alice.poise.example.test'

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'poise-webhook-test-'))
  vi.stubEnv('POISE_DB', join(root, 'cache.db'))
  vi.resetModules()
  mocks.runFile.mockReset()
  database = await import('../server/db')
  store = await import('../server/github-webhook-store')
  runtime = await import('../server/github-webhooks')
  database.setMeta('me', 'alice')
  registration = store.prepareWebhook('o/r')
  database.db.prepare('UPDATE github_webhooks SET repository_id = 7 WHERE repository = ?').run('o/r')
})

afterEach(async () => {
  await runtime.stopGithubWebhooks()
  database.closeDatabase()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function receive(payload: unknown, event = 'issues', delivery = randomUUID(), signature?: string): boolean {
  const raw = Buffer.from(JSON.stringify(payload))
  return store.receiveGithubWebhook(registration.endpoint, delivery, event,
    signature ?? `sha256=${createHmac('sha256', registration.secret).update(raw).digest('hex')}`, raw).fresh
}
const issue = (number = 3, body = 'https://github.com/o/r/pull/12') => ({ repository: { id: 7, full_name: 'o/r' }, issue: { number, body } })
const result = (hook: number | null = 11, deliveries: unknown[] = []) => ({ stdout: JSON.stringify({ repository_id: 7, hook_id: hook, deliveries }) })

it('authenticates UTF-8 bytes, binds the immutable repository and retains only identifiers', () => {
  expect(receive(issue(3, 'Näyttö: https://github.com/o/r/pull/12'))).toBe(true)
  const rows = database.db.prepare('SELECT repository, pull_number, issue_number FROM github_webhook_hints').all()
  expect(rows).toEqual([{ repository: 'o/r', pull_number: 12, issue_number: 3 }])
  const delivery = database.db.prepare('SELECT * FROM github_webhook_deliveries').get()
  expect(JSON.stringify(delivery)).not.toContain('Näyttö')
  expect(store.webhookRegistration('o/r')?.verified_at).toBeTypeOf('number')
  expect(JSON.stringify(runtime.githubWebhookStatus())).not.toContain(registration.secret)
})

it('rejects forged, missing, foreign, disabled and malformed deliveries before creating hints', () => {
  for (const signature of ['', 'sha256=' + '0'.repeat(64), 'sha1=' + 'a'.repeat(40)]) {
    expect(() => receive(issue(), 'issues', randomUUID(), signature)).toThrow(/signed|signature/)
  }
  expect(() => receive({ ...issue(), repository: { id: 8, full_name: 'o/r' } })).toThrow(/another repository/)
  expect(() => receive({ ...issue(), repository: { id: 7, full_name: 'another/repo' } })).toThrow(/another repository/)
  expect(() => receive({ repository: { id: 7, full_name: 'o/r' } })).toThrow(/number is missing/)
  database.db.prepare('UPDATE github_webhooks SET enabled = 0').run()
  expect(() => receive(issue())).toThrow(/not registered/)
  expect(database.db.prepare('SELECT count(*) AS n FROM github_webhook_deliveries').get()).toEqual({ n: 0 })
})

it('deduplicates across module restarts and refuses reused delivery IDs with different bytes', async () => {
  const id = randomUUID()
  expect(receive(issue(), 'issues', id)).toBe(true)
  vi.resetModules()
  const reopened = await import('../server/github-webhook-store')
  const raw = Buffer.from(JSON.stringify(issue()))
  expect(reopened.receiveGithubWebhook(registration.endpoint, id, 'issues',
    `sha256=${createHmac('sha256', registration.secret).update(raw).digest('hex')}`, raw).fresh).toBe(false)
  expect(() => receive(issue(4), 'issues', id)).toThrow(/reused/)
  expect(database.db.prepare('SELECT count(*) AS n FROM github_webhook_hints').get()).toEqual({ n: 1 })
  const reopenedDatabase = await import('../server/db')
  reopenedDatabase.closeDatabase()
})

it('retains removed links and out-of-order changes, and routes every PR event directly', () => {
  receive({ ...issue(3, ''), changes: { body: { from: 'https://github.com/o/r/pull/12' } } })
  receive(issue())
  for (const event of ['pull_request', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread']) {
    receive({ repository: { id: 7, full_name: 'o/r' }, pull_request: { number: 12 } }, event)
  }
  receive({ ...issue(12), issue: { number: 12, pull_request: {} } }, 'issue_comment')
  expect(database.db.prepare('SELECT count(*) AS n FROM github_webhook_hints WHERE pull_number = 12').get()).toEqual({ n: 7 })
})

it('wakes only the bound PR or seed issue of a settled closed chain', async () => {
  const { BehaviorChainJournal } = await import('../server/behavior-chain-store')
  const journal = new BehaviorChainJournal(database.db)
  const chain = journal.append('o/r#3', 'seed', 0, {
    type: 'chain.admitted', repository: 'o/r', issue: 3, branch: 'poise/issue-3', author: 'alice', reviewer: 'bot',
  })
  const observed = journal.append(chain.id, 'observe', chain.sequence, {
    type: 'chain.observed', observation: { pull: { number: 12, state: 'closed', merged: false },
      githubWebhookSequence: store.webhookDeliverySequence() },
  })
  journal.append(chain.id, 'hold', observed.sequence, { type: 'chain.held', reason: 'operator hold' })
  receive(issue(4, ''))
  expect(store.heldClosedPullWebhookIds('o', '')).toEqual([])
  receive(issue(3, ''))
  expect(store.heldClosedPullWebhookIds('different', '')).toEqual([])
  expect(store.heldClosedPullWebhookIds('o', '')).toEqual([chain.id])
  const seen = store.webhookDeliverySequence()
  expect(store.closedPullWebhookPending('o/r', 12, 3, seen)).toBe(false)
  receive({ repository: { id: 7, full_name: 'o/r' }, action: 'reopened', pull_request: { number: 12 } }, 'pull_request')
  expect(store.closedPullWebhookPending('o/r', 12, 3, seen)).toBe(true)
  expect(store.closedPullWebhookPending('o/r', 11, 4, seen)).toBe(false)
  database.db.prepare('UPDATE github_webhooks SET enabled = 0').run()
  expect(store.heldClosedPullWebhookIds('o', '')).toEqual([])
})

it('never blindly repeats an uncertain hook creation and keeps the secret out of CLI arguments', async () => {
  mocks.runFile.mockImplementation(async (_command: string, args: string[]) => {
    expect(args.join(' ')).not.toContain(registration.secret)
    if (args.includes('inspect')) return result(null)
    const config = args[args.indexOf('--config-file') + 1]
    expect((await stat(config)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(config, 'utf8'))).toEqual({ secret: registration.secret })
    throw new Error('response lost after creation')
  })
  await expect(runtime.configureGithubWebhook('o/r', true, origin)).rejects.toThrow('response lost')
  await expect(runtime.configureGithubWebhook('o/r', true, origin)).rejects.toThrow(/unknown outcome/)
  expect(mocks.runFile.mock.calls.filter(([, args]) => args.includes('create'))).toHaveLength(1)
  mocks.runFile.mockResolvedValue(result(11))
  await runtime.configureGithubWebhook('o/r', true, origin)
  expect(store.webhookRegistration('o/r')?.hook_id).toBe(11)
  expect(runtime.githubWebhookStatus()[0].receiving).toBe(false)
})

it('shares quota cooldown and preserves independent repositories when one recovery fails', async () => {
  const { githubQuotaCooldownUntil, rememberGithubQuotaCooldown } = await import('../server/github-quota-cooldown')
  store.prepareWebhook('o/other')
  database.db.prepare('UPDATE github_webhooks SET repository_id = 7, hook_id = 11').run()
  mocks.runFile.mockImplementation(async (_command: string, args: string[]) => {
    if (args[1] === 'o/other') throw new Error('one repository is unavailable')
    return result(11)
  })
  const graphReset = Date.now() + 30_000
  rememberGithubQuotaCooldown('alice', 'graphql', graphReset)
  await runtime.recoverGithubWebhooks(origin)
  expect(store.webhookRegistration('o/r')?.reconciled_at).toBeGreaterThan(0)
  expect(store.webhookRegistration('o/other')?.error).toContain('unavailable')
  expect(githubQuotaCooldownUntil('alice', 'graphql')).toBe(graphReset)
  mocks.runFile.mockRejectedValue(Object.assign(new Error('rate limited'), { stderr: "GitHub 429 rate-limit: {'retry-after': '120'}" }))
  await expect(runtime.configureGithubWebhook('o/r', true, origin)).rejects.toThrow('rate limited')
  const calls = mocks.runFile.mock.calls.length
  await expect(runtime.configureGithubWebhook('o/r', true, origin)).rejects.toThrow('cooling down')
  expect(mocks.runFile).toHaveBeenCalledTimes(calls)
  expect(githubQuotaCooldownUntil('alice', 'graphql')).toBeGreaterThan(graphReset)
})

it('defers REST webhook recovery on core exhaustion without deferring GraphQL', async () => {
  const reset = Math.ceil(Date.now() / 1000) + 3600
  mocks.runFile.mockRejectedValue(Object.assign(new Error('REST quota exhausted'), {
    stderr: `GitHub 403 rate-limit: {'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '${reset}'}`,
  }))
  await expect(runtime.configureGithubWebhook('o/r', true, origin)).rejects.toThrow('REST quota exhausted')
  await expect(runtime.configureGithubWebhook('o/r', true, origin)).rejects.toThrow('cooling down')
  expect(mocks.runFile).toHaveBeenCalledTimes(1)
  const { githubQuotaCooldownUntil } = await import('../server/github-quota-cooldown')
  expect(githubQuotaCooldownUntil('alice', 'core')).toBe(reset * 1000)
  expect(githubQuotaCooldownUntil('alice', 'graphql')).toBe(0)
})

it('does not turn a repository permission refusal into an account-wide quota outage', async () => {
  mocks.runFile.mockRejectedValue(Object.assign(new Error('permission denied'), {
    stderr: `GitHub 403 rate-limit: {'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '${Math.ceil(Date.now() / 1000) + 3600}'} body=Resource not accessible`,
  }))
  await expect(runtime.configureGithubWebhook('o/r', true, origin)).rejects.toThrow('permission denied')
  const { githubQuotaCooldownUntil } = await import('../server/github-quota-cooldown')
  expect(githubQuotaCooldownUntil('alice', 'core')).toBe(0)
  expect(githubQuotaCooldownUntil('alice', 'graphql')).toBe(0)
})

it('can disable local delivery after the GitHub identity or followed organization is removed', async () => {
  database.db.prepare("DELETE FROM meta WHERE key = 'me'").run()
  await runtime.configureGithubWebhook('o/r', false, origin)
  expect(store.webhookRegistration('o/r')?.enabled).toBe(0)
  expect(store.webhookRegistration('o/r')?.error).toContain('disabled locally')
  expect(mocks.runFile).not.toHaveBeenCalled()
})

it('bounds failed-delivery recovery and does not repeat an ambiguous redelivery', async () => {
  database.db.prepare('UPDATE github_webhooks SET hook_id = 11').run()
  const deliveries = Array.from({ length: 10 }, (_, n) => ({ id: n + 1, guid: randomUUID(),
    status_code: 503, delivered_at: new Date(Date.now() - 120_000).toISOString(), redelivery: false }))
  mocks.runFile.mockResolvedValue(result(11, deliveries))
  await runtime.recoverGithubWebhooks(origin)
  expect(mocks.runFile.mock.calls.filter(([, args]) => args.includes('redeliver'))).toHaveLength(5)
  database.db.prepare('UPDATE github_webhooks SET reconciled_at = 0').run()
  await runtime.recoverGithubWebhooks(origin)
  expect(database.db.prepare('SELECT count(*) AS n FROM github_webhook_redeliveries').get()).toEqual({ n: 10 })
})
