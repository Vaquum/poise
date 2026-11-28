import { describe, expect, it, vi } from 'vitest'
import { agentLog, arrangeCli, fixture, HEAD_SHA, NEXT_HEAD_SHA, launchReviewBeforeCrash, mocks, pr, recordCompletedInitialReview, resetLogCache } from './behaviors-runtime-fixture'

function advancePrUpdate(minute = '01') {
  fixture.listedPrs = fixture.listedPrs.map((pull) => ({ ...pull, updated_at: `2026-07-15T12:${minute}:00Z` }))
}

describe('incomplete initial review', () => {
  it('reconsiders a new head without retrying the unchanged head', async () => {
    const launched = await launchReviewBeforeCrash()
    fixture.agentLogs = [agentLog({ id: '4018b91486c04dbf83b44a0cc8900c0e',
      started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
      status: 'completed', action: 'reviewed_clean', outcome: 'incomplete', head_sha: HEAD_SHA,
      review_id: 91, artifact: { review_response: { coverage: 'incomplete' } } })]
    await resetLogCache()
    await launched.behaviors.runEnabledBehaviorsOnce()
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledOnce()
    advancePrUpdate()
    arrangeCli(false, false, { headSha: NEXT_HEAD_SHA })
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    const args = mocks.spawnDetached.mock.calls[1][1]
    expect(args[args.indexOf('--expected-head') + 1]).toBe(NEXT_HEAD_SHA)
    expect(launched.database.db.prepare('SELECT launch_call_id, launch_outcome FROM behavior_seen WHERE launch_call_id = ?')
      .get('4018b91486c04dbf83b44a0cc8900c0e')).toMatchObject({ launch_outcome: 'incomplete' })
    expect(launched.database.countReviewRounds('Vaquum/poise-test', 17)).toBe(1)
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
  })

  it.each(['complete', 'different actor', 'quarantined', 'change request', 'already approved', 'pending review', 'closed PR'] as const)
  ('does not readmit %s evidence', async (condition) => {
    const launched = await launchReviewBeforeCrash()
    const incomplete = condition !== 'complete'
    fixture.agentLogs = [agentLog({
      started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
      status: 'completed', action: 'reviewed_clean', outcome: incomplete ? 'incomplete' : 'clean', head_sha: HEAD_SHA,
      review_id: 91, ...(incomplete ? { artifact: { review_response: { coverage: 'incomplete' } } } : {}),
    })]
    await resetLogCache()
    await launched.behaviors.runEnabledBehaviorsOnce()
    if (condition === 'different actor') launched.database.db.prepare('UPDATE behavior_seen SET launch_actor = ? WHERE target = ?').run('other-reviewer', launched.target)
    if (condition === 'quarantined') launched.database.db.prepare('UPDATE behavior_seen SET launch_quarantine = ? WHERE target = ?').run('invalid_result', launched.target)
    advancePrUpdate()
    arrangeCli(condition === 'change request', false, {
      headSha: NEXT_HEAD_SHA,
      ...(condition === 'already approved' ? { reviewerLatestState: 'APPROVED', reviewerLatestCommit: NEXT_HEAD_SHA } : {}),
      ...(condition === 'pending review' ? { reviewerPendingReviews: 1 } : {}),
      ...(condition === 'closed PR' ? { state: 'CLOSED' } : {}),
    })
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledOnce()
    const row = launched.database.db.prepare('SELECT launch_outcome, claim_id FROM behavior_seen WHERE key = ? AND target = ?')
      .get('review-new-prs', launched.target)
    expect(row).toMatchObject({ launch_outcome: incomplete ? 'incomplete' : 'clean', claim_id: '' })
  })

  it('reconsiders successive incomplete results once per new head', async () => {
    const launched = await launchReviewBeforeCrash()
    const old = agentLog({ id: '1'.repeat(32), started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
      status: 'completed', action: 'reviewed_clean', outcome: 'incomplete', head_sha: HEAD_SHA,
      review_id: 91, artifact: { review_response: { coverage: 'incomplete' } } })
    fixture.agentLogs = [old]
    await resetLogCache()
    await launched.behaviors.runEnabledBehaviorsOnce()
    advancePrUpdate()
    arrangeCli(false, false, { headSha: NEXT_HEAD_SHA })
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    const next = launched.database.listBehaviorLaunchClaims('review-new-prs')[0]
    fixture.agentLogs.push(agentLog({ id: '2'.repeat(32), started_at: next.launchRequestedAt,
      started_at_precise: next.launchRequestedAt, actor: next.launchActor, source: next.launchSource,
      correlation_id: next.launchCorrelationId, expected_head: NEXT_HEAD_SHA,
      status: 'completed', action: 'reviewed_clean', outcome: 'incomplete', head_sha: NEXT_HEAD_SHA,
      review_id: 92, artifact: { review_response: { coverage: 'incomplete' } } }))
    await resetLogCache()
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    const thirdHead = 'e'.repeat(40)
    advancePrUpdate('02')
    arrangeCli(false, false, { headSha: thirdHead })
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
    expect(launched.database.countReviewRounds('Vaquum/poise-test', 17)).toBe(2)
    const args = mocks.spawnDetached.mock.calls[2][1]
    expect(args[args.indexOf('--expected-head') + 1]).toBe(thirdHead)
  })

  it('does not block a different PR while the incomplete head is unchanged', async () => {
    const launched = await launchReviewBeforeCrash()
    fixture.agentLogs = [agentLog({ started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
      status: 'completed', action: 'reviewed_clean', outcome: 'incomplete', head_sha: HEAD_SHA,
      review_id: 91, artifact: { review_response: { coverage: 'incomplete' } } })]
    await resetLogCache()
    await launched.behaviors.runEnabledBehaviorsOnce()
    fixture.listedPrs = [pr, { ...pr, number: 18, url: pr.url.replace(/17$/, '18') }]
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    expect(mocks.spawnDetached.mock.calls[1][1][1]).toBe('#18')
  })

  it('admits only one replacement when two sweeps overlap', async () => {
    const launched = await launchReviewBeforeCrash()
    fixture.agentLogs = [agentLog({ started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
      status: 'completed', action: 'reviewed_clean', outcome: 'incomplete', head_sha: HEAD_SHA,
      review_id: 91, artifact: { review_response: { coverage: 'incomplete' } } })]
    await resetLogCache()
    await launched.behaviors.runEnabledBehaviorsOnce()
    advancePrUpdate()
    arrangeCli(false, false, { headSha: NEXT_HEAD_SHA })
    await Promise.all([launched.behaviors.runEnabledBehaviorsOnce(), launched.behaviors.runEnabledBehaviorsOnce()])
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
  })

  it('bounds head checks for unchanged incomplete PRs and rechecks when the datastore changes', async () => {
    const launched = await launchReviewBeforeCrash()
    fixture.agentLogs = [agentLog({ started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
      status: 'completed', action: 'reviewed_clean', outcome: 'incomplete', head_sha: HEAD_SHA,
      review_id: 91, artifact: { review_response: { coverage: 'incomplete' } } })]
    await resetLogCache()
    await launched.behaviors.runEnabledBehaviorsOnce()
    const heads = () => mocks.runFile.mock.calls.filter(([command, args]) => command === 'github-interface' && args[0] === '--head-sha').length
    const first = heads()
    await launched.behaviors.runEnabledBehaviorsOnce()
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(heads()).toBe(first)
    advancePrUpdate()
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(heads()).toBe(first + 1)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1)
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(heads()).toBe(first + 2)
    expect(mocks.spawnDetached).toHaveBeenCalledOnce()
  })

  it('rechecks a capped review as soon as the cap is raised', async () => {
    const launched = await launchReviewBeforeCrash()
    fixture.agentLogs = [agentLog({ started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
      status: 'completed', action: 'reviewed_clean', outcome: 'incomplete', head_sha: HEAD_SHA,
      review_id: 91, artifact: { review_response: { coverage: 'incomplete' } } })]
    await resetLogCache()
    await launched.behaviors.runEnabledBehaviorsOnce()
    recordCompletedInitialReview(launched.database, { target: `${launched.target}@older`, headSha: 'b'.repeat(40), response: false })
    launched.behaviors.setReviewCap(2)
    advancePrUpdate()
    arrangeCli(false, false, { headSha: NEXT_HEAD_SHA })
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledOnce()
    launched.behaviors.setReviewCap(3)
    await launched.behaviors.runEnabledBehaviorsOnce()
    expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
  })
})
