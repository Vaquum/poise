import { describe, expect, it, vi } from 'vitest'
import type { DetachedSpawnOptions } from '../server/process'
import { agentLog, arrangeCli, fixture, HEAD_SHA, NEXT_HEAD_SHA, launchApprovalBeforeCrash, launchReviewBeforeCrash, mocks, pr } from './behaviors-runtime-fixture'

describe('review exit wake', () => {
  it.each(['review-new-prs', 'approve-prs'] as const)('immediately rechecks %s after its Caller is superseded', async (behavior) => {
    const launched = await (behavior === 'approve-prs' ? launchApprovalBeforeCrash() : launchReviewBeforeCrash())
    const old = agentLog({
      id: 'd'.repeat(32), behavior: behavior === 'approve-prs' ? 'pr_approve' : 'pr_review',
      status: 'superseded', outcome: 'superseded', action: null, head_sha: NEXT_HEAD_SHA,
      expected_head: HEAD_SHA, actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
      started_at: launched.requestedAt, started_at_precise: launched.requestedAt, completed_at: new Date().toISOString(),
    })
    fixture.agentLogs = [old]
    const other = pr.number + 1
    fixture.listedPrs = [pr, { ...pr, number: other, url: `https://github.com/${pr.repo}/pull/${other}` }]
    arrangeCli(behavior === 'approve-prs', false, { headSha: NEXT_HEAD_SHA })
    mocks.runFile.mockClear()
    const exit = (mocks.spawnDetached.mock.calls[0][2] as DetachedSpawnOptions).onExit!
    await exit({ code: 0, signal: null })
    // No clock advance or scheduler tick: this also exercises the fresh-log
    // read, since the previous sweep cached the old running state.
    await vi.waitFor(() => expect(mocks.spawnDetached).toHaveBeenCalledTimes(2), { timeout: 5_000, interval: 10 })
    const args = mocks.spawnDetached.mock.calls[1][1]
    expect(args[args.indexOf('--expected-head') + 1]).toBe(NEXT_HEAD_SHA)
    const checks = mocks.runFile.mock.calls.filter(([, command]) => command[0] === '--requested-changes-addressed')
    expect(checks.length).toBeGreaterThan(0)
    for (const [, command] of checks) {
      const batch = command.indexOf('--requests-json')
      if (batch < 0) expect(command[1]).toBe(`#${pr.number}`)
      else expect(JSON.parse(command[batch + 1])).toEqual([{ repository: pr.repo, number: pr.number }])
    }
    expect(launched.database.listBehaviorDeadLetters()).toEqual([])
  })

  it('does not turn an uncertain publication into a retry', async () => {
    const launched = await launchReviewBeforeCrash()
    fixture.agentLogs = [agentLog({
      id: 'd'.repeat(32), status: 'superseded', outcome: 'superseded', action: 'reviewed_clean',
      head_sha: NEXT_HEAD_SHA, expected_head: HEAD_SHA, actor: launched.actor, source: launched.source,
      correlation_id: launched.correlationId, started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      completed_at: new Date().toISOString(), review_id: 91,
    })]
    arrangeCli(false, false, { headSha: NEXT_HEAD_SHA })
    const exit = (mocks.spawnDetached.mock.calls[0][2] as DetachedSpawnOptions).onExit!
    await exit({ code: 0, signal: null })
    await vi.waitFor(() => expect(launched.database.listBehaviorDeadLetters()).toHaveLength(1), { timeout: 5_000, interval: 10 })
    expect(mocks.spawnDetached).toHaveBeenCalledOnce()
  })

  it.each([false, true])('requires the original native resource receipt (settled=%s)', async (settled) => {
    vi.stubEnv('POISE_NATIVE_CONTROL', 'fixture')
    try {
      const launched = await launchApprovalBeforeCrash()
      const claim = launched.database.listBehaviorLaunchClaims('approve-prs')[0]
      expect(claim.launchReviewSlot).toBeTruthy()
      const ended = new Date().toISOString()
      fixture.agentLogs = [agentLog({
        id: 'd'.repeat(32), behavior: 'pr_approve', status: 'superseded', outcome: 'superseded', action: null,
        head_sha: NEXT_HEAD_SHA, expected_head: HEAD_SHA, actor: launched.actor, source: launched.source,
        correlation_id: launched.correlationId, started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
        completed_at: ended, resource_ownership: { version: 1, roots: [], errors: [] },
        resources_settled_at: settled ? ended : null,
      })]
      arrangeCli(true, false, { headSha: NEXT_HEAD_SHA })
      const exit = (mocks.spawnDetached.mock.calls[0][2] as DetachedSpawnOptions).onExit!
      await exit({ code: 0, signal: null })
      if (settled) {
        await vi.waitFor(() => expect(mocks.spawnDetached).toHaveBeenCalledTimes(2), { timeout: 5_000, interval: 10 })
        const args = mocks.spawnDetached.mock.calls[1][1]
        expect(args[args.indexOf('--expected-head') + 1]).toBe(NEXT_HEAD_SHA)
      } else {
        await vi.waitFor(() => expect(launched.database.listBehaviorLaunchClaims('approve-prs')[0]?.launchCallId)
          .toBe('d'.repeat(32)), { timeout: 5_000, interval: 10 })
        expect(launched.database.listBehaviorLaunchClaims('approve-prs')[0].launchError)
          .toContain('awaiting its original Caller resource receipt')
        expect(mocks.spawnDetached).toHaveBeenCalledOnce()
        expect(launched.behaviors.getBehaviorCheckSlots().stats().behaviorRunning).toBe(1)
      }
    } finally { vi.unstubAllEnvs() }
  })

  it('restarts again if the replacement is also superseded', async () => {
    const launched = await launchApprovalBeforeCrash()
    const nextHead = 'e'.repeat(40)
    const first = agentLog({ id: '1'.repeat(32), behavior: 'pr_approve', status: 'superseded', outcome: 'superseded',
      action: null, head_sha: NEXT_HEAD_SHA, expected_head: HEAD_SHA, actor: launched.actor, source: launched.source,
      correlation_id: launched.correlationId, started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      completed_at: new Date().toISOString() })
    fixture.agentLogs = [first]
    arrangeCli(true, false, { headSha: NEXT_HEAD_SHA })
    await (mocks.spawnDetached.mock.calls[0][2] as DetachedSpawnOptions).onExit!({ code: 0, signal: null })
    await vi.waitFor(() => expect(mocks.spawnDetached).toHaveBeenCalledTimes(2), { timeout: 5_000, interval: 10 })
    const secondClaim = launched.database.listBehaviorLaunchClaims('approve-prs')[0]
    fixture.agentLogs.push(agentLog({ id: '2'.repeat(32), behavior: 'pr_approve', status: 'superseded', outcome: 'superseded',
      action: null, head_sha: nextHead, expected_head: NEXT_HEAD_SHA, actor: secondClaim.launchActor, source: secondClaim.launchSource,
      correlation_id: secondClaim.claimId, started_at: secondClaim.launchRequestedAt, started_at_precise: secondClaim.launchRequestedAt,
      completed_at: new Date().toISOString() }))
    arrangeCli(true, false, { headSha: nextHead })
    await (mocks.spawnDetached.mock.calls[1][2] as DetachedSpawnOptions).onExit!({ code: 0, signal: null })
    await vi.waitFor(() => expect(mocks.spawnDetached).toHaveBeenCalledTimes(3), { timeout: 5_000, interval: 10 })
    const args = mocks.spawnDetached.mock.calls[2][1]
    expect(args[args.indexOf('--expected-head') + 1]).toBe(nextHead)
  })

  it('reconciles a paused approval without starting a replacement', async () => {
    const launched = await launchApprovalBeforeCrash()
    const ended = new Date().toISOString()
    fixture.agentLogs = [agentLog({ id: '3'.repeat(32), behavior: 'pr_approve', status: 'superseded', outcome: 'superseded',
      action: null, head_sha: NEXT_HEAD_SHA, expected_head: HEAD_SHA, actor: launched.actor, source: launched.source,
      correlation_id: launched.correlationId, started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
      completed_at: ended })]
    launched.database.setMeta('behavior_approve_prs_paused_until', new Date(Date.now() + 60_000).toISOString())
    arrangeCli(true, false, { headSha: NEXT_HEAD_SHA })
    await (mocks.spawnDetached.mock.calls[0][2] as DetachedSpawnOptions).onExit!({ code: 0, signal: null })
    await vi.waitFor(() => expect(launched.database.listBehaviorLaunchClaims('approve-prs')).toHaveLength(0), { timeout: 5_000, interval: 10 })
    expect(mocks.spawnDetached).toHaveBeenCalledOnce()
  })

  it('immediately restarts a settled same-head continuation when its review inputs changed', async () => {
    vi.stubEnv('POISE_NATIVE_CONTROL', 'fixture')
    try {
      const launched = await launchReviewBeforeCrash()
      const claim = launched.database.listBehaviorLaunchClaims('review-new-prs')[0]
      expect(claim.launchReviewSlot).toBeTruthy()
      const callId = '4'.repeat(32)
      const ended = new Date().toISOString()
      const link = { root_call: callId, generation: 10, basis: '7'.repeat(64), slot: claim.launchReviewSlot }
      const checkpoint = { root_call: callId, generation: 10, basis: link.basis, unit: 8, required_units: 8,
        attempts: 6, spent_ms: 408_000, allowance_ms: 2_826_000, last_progress_at: Date.now(), progress_call: callId }
      fixture.agentLogs = [agentLog({ id: callId, status: 'failed', error_code: 'review_continuation_held',
        error: 'material review basis changed before submission; inspect the current review inputs', action: 'not_started',
        outcome: 'incomplete', actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
        expected_head: HEAD_SHA, started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
        completed_at: ended, resources_settled_at: ended, resource_ownership: { version: 1, roots: [], errors: [] },
        artifact: { phase: 'reviewing', review_resume: link, review_checkpoint: checkpoint } })]
      const exit = (mocks.spawnDetached.mock.calls[0][2] as DetachedSpawnOptions).onExit!
      await exit({ code: 1, signal: null })
      await vi.waitFor(() => expect(mocks.spawnDetached).toHaveBeenCalledTimes(2), { timeout: 5_000, interval: 10 })
      const args = mocks.spawnDetached.mock.calls[1][1]
      expect(args[args.indexOf('--expected-head') + 1]).toBe(HEAD_SHA)
      expect(args).not.toContain('--resume-review')
      expect(launched.database.listBehaviorLaunchClaims('review-new-prs')[0].claimId).not.toBe(claim.claimId)
    } finally { vi.unstubAllEnvs() }
  })
})
