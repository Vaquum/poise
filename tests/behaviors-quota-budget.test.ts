import { createHmac, randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { mocks, pr, HEAD_SHA, loadModules, arrangeCli, recordCompletedInitialReview, fixture } from './behaviors-runtime-fixture'

// Core REST cost of one github-interface call, from the per-command table on
// #488: --requested-changes-addressed without an active request is get_pull +
// list_reviews; --head-sha and each resolve gate read is one REST call.
// --review-activity-since, --merge-candidates and --grey-ci-candidates are
// GraphQL and cost the core bucket nothing.
function coreRestCalls(): number {
  let total = 0
  for (const [command, args] of mocks.runFile.mock.calls) {
    if (command !== 'github-interface') continue
    if (args[0] === '--requested-changes-addressed') {
      const requestIndex = args.indexOf('--requests-json')
      total += 2 * (requestIndex < 0 ? 1 : JSON.parse(args[requestIndex + 1]).length)
    }
    else if (args[0] === '--head-sha') total += 1
    else if (args[0] === '--resolve-nonblocking-conversations-if-ready') total += 3
  }
  return total
}

function cliCalls(flag: string): unknown[][] {
  return mocks.runFile.mock.calls.filter(([, args]) => args[0] === flag)
}

// GitHub prices --review-activity-since at one GraphQL point per PR, batched or not.
function activityReads(): number[] {
  return cliCalls('--review-activity-since').flatMap(([, args]) => {
    const list = args as string[]
    return (JSON.parse(list[list.indexOf('--requests-json') + 1]!) as Array<{ number: number }>).map((request) => request.number)
  })
}

async function deliverThreadWebhook(db: Awaited<ReturnType<typeof loadModules>>['database']): Promise<() => void> {
  const webhooks = await import('../server/github-webhook-store')
  const registration = webhooks.prepareWebhook(pr.repo)
  db.db.prepare('UPDATE github_webhooks SET repository_id = 71 WHERE endpoint = ?').run(registration.endpoint)
  const raw = Buffer.from(JSON.stringify({ repository: { id: 71, full_name: pr.repo }, pull_request: { number: pr.number } }))
  const signature = 'sha256=' + createHmac('sha256', registration.secret).update(raw).digest('hex')
  const delivery = randomUUID()
  return () => { webhooks.receiveGithubWebhook(registration.endpoint, delivery, 'pull_request_review_thread', signature, raw) }
}

async function startApproving() {
  const { database: db, behaviors: runtime } = await loadModules()
  runtime.startBehaviorsRuntime()
  db.setMeta('me', 'poise-user')
  db.setMeta('behavior_approve_prs_enabled', '1')
  return { db, runtime }
}

describe('approve-prs change gate', () => {
  it('skips the REST check while the datastore row is unchanged', async () => {
    arrangeCli(false)
    const { runtime } = await startApproving()

    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('keeps its watermark off the main connection, whose commits wait for the disk', async () => {
    arrangeCli(false)
    const { db, runtime } = await startApproving()
    // A temporary trigger belongs to the main connection alone: it refuses the watermark written through it.
    for (const event of ['INSERT', 'UPDATE']) {
      db.db.exec(`CREATE TEMP TRIGGER main_approve_check_${event.toLowerCase()} BEFORE ${event} ON main.meta
        WHEN new.key LIKE '%approve_prs_check:%' BEGIN SELECT RAISE(ABORT, 'written through the main connection'); END`)
    }
    await runtime.runEnabledBehaviorsOnce()
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('re-checks in the first tick after the datastore row changes', async () => {
    arrangeCli(false)
    const { runtime } = await startApproving()

    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    fixture.listedPrs = [{ ...pr, updated_at: '2026-07-15T12:01:00Z' }]
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(2)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('re-checks an unchanged PR once the staleness ceiling passes', async () => {
    vi.useFakeTimers()
    const start = new Date('2026-07-15T12:00:00.000Z').getTime()
    vi.setSystemTime(start)
    arrangeCli(false)
    const { runtime } = await startApproving()

    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    vi.setSystemTime(start + 19 * 60_000)
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    vi.setSystemTime(start + 21 * 60_000)
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(2)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('re-checks when a completed clean review appears without a datastore change', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-15T12:00:00.000Z'))
    arrangeCli(false)
    mocks.spawnDetached.mockResolvedValue(undefined)
    const { db, runtime } = await startApproving()

    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    recordCompletedInitialReview(db, { completedAt: '2026-07-15T11:50:00.000Z', headSha: HEAD_SHA })
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(2)
  })

  it('uses the completed review receipt to re-arm a parked PR after skipping its in-flight checks', async () => {
    arrangeCli(false)
    const { db, runtime } = await startApproving()

    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    // A review launch starts after the no-op watermark. Its completion
    // lands in the snapshot's local inputs, without reading GitHub while
    // the worker still owns the review.
    const target = `${pr.repo}#${pr.number}`
    const claimId = db.claimSeenOwned('review-new-prs', target)
    expect(claimId).not.toBeNull()
    const marked = db.markBehaviorLaunchIntentOwned({
      key: 'review-new-prs',
      target,
      claimId: claimId!,
      launchBehavior: 'pr_review',
      repo: pr.repo,
      pr: pr.number,
      requestedAt: new Date().toISOString(),
      expectedHead: HEAD_SHA,
      actor: 'review-bot',
      source: 'poise:review-new-prs',
      correlationId: claimId!,
    })
    expect(marked).toBe(true)
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    expect(db.releaseSeenOwned('review-new-prs', target, claimId!)).toBe(true)
    recordCompletedInitialReview(db, { completedAt: new Date().toISOString(), headSha: HEAD_SHA })
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(2)
  })

  it('keeps an active approval worker from causing repeated discovery reads', async () => {
    arrangeCli(true)
    mocks.spawnDetached.mockResolvedValue(undefined)
    const { runtime } = await startApproving()

    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    expect(mocks.spawnDetached).toHaveBeenCalledOnce()
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    expect(mocks.spawnDetached).toHaveBeenCalledOnce()
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('rechecks only the PR named by a signed thread webhook without a datastore update', async () => {
    arrangeCli(false)
    const other = pr.number + 1
    fixture.listedPrs = [pr, { ...pr, number: other, url: `https://github.com/${pr.repo}/pull/${other}` }]
    const { db, runtime } = await startApproving()
    const deliver = await deliverThreadWebhook(db)
    await runtime.runEnabledBehaviorsOnce()
    expect(coreRestCalls()).toBe(4)

    deliver()
    await runtime.runEnabledBehaviorsOnce()
    expect(coreRestCalls()).toBe(6)
    const args = cliCalls('--requested-changes-addressed').at(-1)![1] as string[]
    expect(JSON.parse(args[args.indexOf('--requests-json') + 1])).toEqual([{ repository: pr.repo, number: pr.number }])
    deliver()
    await runtime.runEnabledBehaviorsOnce()
    expect(coreRestCalls()).toBe(6)
  })

  it('retries a held failure on unchanged input instead of gating it', async () => {
    vi.useFakeTimers()
    const start = new Date('2026-07-15T12:00:00.000Z').getTime()
    vi.setSystemTime(start)
    arrangeCli(true, false, {}, { resolved_request_threads: '2', response_count: 3 })
    const { runtime } = await startApproving()

    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(1)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([
      expect.objectContaining({ behavior: 'approve-prs', target: `${pr.repo}#17:check` }),
    ])
    arrangeCli(false)
    vi.setSystemTime(start + 61_000)
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--requested-changes-addressed')).toHaveLength(2)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })
})

describe('resolve-unblocking readiness precheck', () => {
  async function startResolving() {
    const { database: db, behaviors: runtime } = await loadModules()
    runtime.startBehaviorsRuntime()
    db.setMeta('me', 'poise-user')
    db.setMeta('behavior_resolve_unblocking_enabled', '1')
    return { db, runtime }
  }

  it('skips the resolve call while the reviewer has not approved the head', async () => {
    arrangeCli(false, false, { unresolvedConversationCount: 1 })
    const { runtime } = await startResolving()

    await runtime.runEnabledBehaviorsOnce()

    expect(cliCalls('--review-activity-since')).toHaveLength(1)
    expect(cliCalls('--resolve-nonblocking-conversations-if-ready')).toHaveLength(0)
    expect(cliCalls('--head-sha')).toHaveLength(0)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('resolves with the activity head without a separate head lookup', async () => {
    arrangeCli(false, false, {
      unresolvedConversationCount: 1,
      reviewerLatestState: 'APPROVED',
      reviewerLatestCommit: HEAD_SHA,
      headSha: HEAD_SHA,
      activeChangeRequestAuthors: [],
      resolveResolvedCount: 1,
      resolveUnresolvedCount: 0,
    })
    const { runtime } = await startResolving()

    await runtime.runEnabledBehaviorsOnce()

    expect(mocks.runFile).toHaveBeenCalledWith(
      'github-interface',
      [
        '--resolve-nonblocking-conversations-if-ready',
        `#${pr.number}`,
        '--username',
        'review-bot',
        '--expected-head',
        HEAD_SHA,
        '--token-user',
        'review-bot',
      ],
      expect.any(Object),
    )
    expect(cliCalls('--head-sha')).toHaveLength(0)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it.each<[string, Parameters<typeof arrangeCli>[2]]>([
    ['nothing to resolve', {}],
    ['a head without approval', { unresolvedConversationCount: 1 }],
    ['a standing change request', { unresolvedConversationCount: 1, reviewerLatestState: 'APPROVED', reviewerLatestCommit: HEAD_SHA,
      activeChangeRequestAuthors: ['person'] }],
    ['a draft', { unresolvedConversationCount: 1, draft: true }],
  ])('reads an unchanged PR with %s once, and again when its datastore row changes', async (_, activity) => {
    arrangeCli(false, false, activity)
    const { runtime } = await startResolving()

    await runtime.runEnabledBehaviorsOnce()
    await runtime.runEnabledBehaviorsOnce()
    expect(activityReads()).toEqual([pr.number])
    fixture.listedPrs = [{ ...pr, updated_at: '2026-07-15T12:01:00Z' }]
    await runtime.runEnabledBehaviorsOnce()
    expect(activityReads()).toEqual([pr.number, pr.number])
    expect(cliCalls('--resolve-nonblocking-conversations-if-ready')).toHaveLength(0)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('resolves in the first tick after an approval reaches the datastore', async () => {
    arrangeCli(false, false, { unresolvedConversationCount: 1 })
    const { runtime } = await startResolving()
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--resolve-nonblocking-conversations-if-ready')).toHaveLength(0)

    arrangeCli(false, false, { unresolvedConversationCount: 1, reviewerLatestState: 'APPROVED', reviewerLatestCommit: HEAD_SHA,
      resolveResolvedCount: 1, resolveUnresolvedCount: 0 })
    fixture.listedPrs = [{ ...pr, updated_at: '2026-07-15T12:01:00Z' }]
    await runtime.runEnabledBehaviorsOnce()
    expect(cliCalls('--resolve-nonblocking-conversations-if-ready')).toHaveLength(1)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('reads again on every tick while an approved PR still waits for its checks', async () => {
    arrangeCli(false, false, { unresolvedConversationCount: 1, reviewerLatestState: 'APPROVED', reviewerLatestCommit: HEAD_SHA,
      resolveResolvedCount: 0, resolveUnresolvedCount: 1, resolveBlockers: ['checks are not green'] })
    const { runtime } = await startResolving()

    for (let tick = 0; tick < 3; tick++) await runtime.runEnabledBehaviorsOnce()
    expect(activityReads()).toHaveLength(3)
    expect(cliCalls('--resolve-nonblocking-conversations-if-ready')).toHaveLength(3)
  })

  it('reads again after a signed thread webhook without a datastore update', async () => {
    arrangeCli(false)
    const other = pr.number + 1
    fixture.listedPrs = [pr, { ...pr, number: other, url: `https://github.com/${pr.repo}/pull/${other}` }]
    const { db, runtime } = await startResolving()
    const deliver = await deliverThreadWebhook(db)
    await runtime.runEnabledBehaviorsOnce()
    expect(activityReads().sort()).toEqual([pr.number, other])

    deliver()
    await runtime.runEnabledBehaviorsOnce()
    expect(activityReads().slice(2)).toEqual([pr.number])
  })

  it('retries a failed check on unchanged input instead of gating it', async () => {
    vi.useFakeTimers()
    const start = Date.parse('2026-07-15T12:00:00Z')
    vi.setSystemTime(start)
    arrangeCli(false)
    const { runtime } = await startResolving()
    await runtime.runEnabledBehaviorsOnce()
    expect(activityReads()).toHaveLength(1)

    arrangeCli(false, false, { headSha: 'malformed' })
    fixture.listedPrs = [{ ...pr, updated_at: '2026-07-15T12:01:00Z' }]
    await runtime.runEnabledBehaviorsOnce()
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([
      expect.objectContaining({ behavior: 'resolve-unblocking', target: `${pr.repo}#17:check` }),
    ])
    // The row returns to the one the gate last accepted: a failure still wins.
    fixture.listedPrs = [pr]
    arrangeCli(false)
    vi.setSystemTime(start + 61_000)
    await runtime.runEnabledBehaviorsOnce()
    expect(activityReads()).toHaveLength(3)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })
})

describe('hourly core REST budget', () => {
  it('only reads approval discovery once across eight sweeps with 24 ongoing reviews', async () => {
    vi.useFakeTimers()
    const start = Date.parse('2026-07-15T12:00:00Z')
    vi.setSystemTime(start)
    fixture.listedPrs = Array.from({ length: 24 }, (_, index) => {
      const number = pr.number + index
      return { ...pr, number, url: `https://github.com/${pr.repo}/pull/${number}` }
    })
    arrangeCli(false)
    const { db, runtime } = await startApproving()
    await runtime.runEnabledBehaviorsOnce()
    expect(coreRestCalls()).toBe(48)
    for (const row of fixture.listedPrs) {
      const target = `${row.repo}#${row.number}`
      const claimId = db.claimSeenOwned('review-new-prs', target)!
      expect(db.markBehaviorLaunchIntentOwned({
        key: 'review-new-prs', target, claimId, launchBehavior: 'pr_review', repo: row.repo, pr: row.number,
        requestedAt: new Date().toISOString(), expectedHead: HEAD_SHA, actor: 'review-bot',
        source: 'poise:review-new-prs', correlationId: claimId,
      })).toBe(true)
    }

    for (let tick = 1; tick <= 8; tick++) {
      vi.setSystemTime(start + tick * 60_000)
      await runtime.runEnabledBehaviorsOnce()
    }
    expect(coreRestCalls()).toBe(48)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  })

  it('keeps 20 unchanged PRs over 60 ticks under 1,000 core calls', async () => {
    vi.useFakeTimers()
    const start = new Date('2026-07-15T12:00:00.000Z').getTime()
    vi.setSystemTime(start)
    const updatedAt = '2026-07-15T11:59:00Z'
    fixture.listedPrs = Array.from({ length: 20 }, (_, index) => ({
      ...pr,
      number: pr.number + index,
      url: `https://github.com/${pr.repo}/pull/${pr.number + index}`,
      updated_at: updatedAt,
    }))
    arrangeCli(false)
    // Merge and grey-CI discovery are one GraphQL batch per tick; nothing is ready.
    const arranged = mocks.runFile.getMockImplementation()!
    mocks.runFile.mockImplementation(async (command: string, args: string[], options?: { cwd?: string }) => {
      if (command === 'github-interface' && (args[0] === '--merge-candidates' || args[0] === '--grey-ci-candidates')) {
        const requests = JSON.parse(args[args.indexOf('--requests-json') + 1]) as Array<{ repository: string, number: number }>
        const actor = args[args.indexOf('--token-user') + 1]
        return {
          stdout: JSON.stringify({
            action: args[0] === '--merge-candidates' ? 'merge_candidates' : 'grey_ci_candidates',
            actor,
            graphql_cost: 1,
            records: requests.map((request) => ({
              ...request,
              ready: false,
              behind: false,
              head_sha: HEAD_SHA,
              author: 'poise-user',
              approved_at: null,
              queue_entry_id: null,
              runs: [],
              error: null,
            })),
          }),
          stderr: '',
        }
      }
      return arranged(command, args, options)
    })
    const { database: db, behaviors: runtime } = await loadModules()
    runtime.startBehaviorsRuntime()
    db.setMeta('me', 'poise-user')
    for (const behavior of ['review-new-prs', 'approve-prs', 'resolve-unblocking', 'merge-prs', 'rerun-grey-ci'] as const) {
      db.setMeta(`behavior_${behavior.replace(/-/g, '_')}_enabled`, '1')
    }
    // Steady state: every PR already had its initial review, so the
    // review tick has no fresh candidates and only the polling ticks run.
    db.setMeta('behavior_review_new_prs_keyver', '3')
    db.recordSeen('review-new-prs', '__snapshot_v3__')
    db.setMeta('behavior_review_new_prs_snapshot_recovery_v2', '1')
    for (const row of fixture.listedPrs) db.recordSeen('review-new-prs', `${row.repo}#${row.number}`)

    for (let tick = 0; tick < 60; tick++) {
      await runtime.runEnabledBehaviorsOnce()
      vi.setSystemTime(start + (tick + 1) * 60_000)
    }

    expect(coreRestCalls()).toBeLessThanOrEqual(1000)
    // Three reads per PR in the hour, one per staleness ceiling, not sixty.
    expect(activityReads()).toHaveLength(20 * 3)
    expect(runtime.getBehaviorsRuntimeHealth().failures).toEqual([])
  }, 120_000)
})
