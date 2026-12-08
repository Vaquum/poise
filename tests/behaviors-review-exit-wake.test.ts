import { describe, expect, it, vi } from 'vitest'
import type { DetachedSpawnOptions } from '../server/process'
import { agentLog, arrangeCli, fixture, HEAD_SHA, NEXT_HEAD_SHA, launchApprovalBeforeCrash, launchReviewBeforeCrash, mocks, pr, resetLogCache, restartModules } from './behaviors-runtime-fixture'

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

  it('holds an exhausted initial-review fallback across restart until its inputs change', async () => {
    vi.stubEnv('POISE_NATIVE_CONTROL', 'fixture')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const launched = await launchReviewBeforeCrash()
      const key = 'review-new-prs'
      const claim = launched.database.listBehaviorLaunchClaims(key)[0]
      const callId = 'c'.repeat(32)
      const ended = new Date().toISOString()
      const fallbackModel = 'muse-spark-1.3-contributor-max'
      expect(mocks.spawnDetached.mock.calls[0][1]).not.toContain(fallbackModel)
      const error = 'cumulative review time allowance exhausted; Review reached its total time limit; needs attention'
      const review_resume = { root_call: callId, generation: 66, basis: '7'.repeat(64), slot: claim.launchReviewSlot }
      fixture.agentLogs = [agentLog({ id: callId, model: fallbackModel, status: 'failed',
        error_code: 'review_continuation_held', error, action: 'not_started', outcome: 'incomplete',
        actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
        expected_head: HEAD_SHA, started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
        completed_at: ended, resources_settled_at: ended, resource_ownership: { version: 1, roots: [], errors: [] },
        artifact: { phase: 'reviewing', review_resume } })]
      launched.database.linkBehaviorLaunchCallOwned(key, claim.target, claim.claimId, callId)
      launched.database.db.prepare("UPDATE behavior_seen SET claim_id = '', launch_error = ? WHERE key = ? AND target = ?")
        .run(error, key, claim.target)
      launched.database.releasePrOperationOwned(claim.claimId)
      const restarted = await restartModules()
      const held = restarted.database.getFailedBehaviorLaunch(key, claim.target)
      expect(held?.launchCallId).toBe(callId)
      for (let hour = 0; hour < 3; hour++) {
        vi.setSystemTime(Date.now() + 3_600_000)
        await resetLogCache()
        await restarted.behaviors.runEnabledBehaviorsOnce()
        expect(restarted.database.getFailedBehaviorLaunch(key, claim.target)).toEqual(held)
        expect(mocks.spawnDetached).toHaveBeenCalledOnce()
      }
      fixture.listedPrs = [{ ...pr, updated_at: new Date().toISOString() }]
      arrangeCli(false, false, { headSha: NEXT_HEAD_SHA })
      await resetLogCache()
      await restarted.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
      const next = mocks.spawnDetached.mock.calls[1][1]
      expect(next[next.indexOf('--expected-head') + 1]).toBe(NEXT_HEAD_SHA)
    } finally { vi.unstubAllEnvs(); vi.useRealTimers() }
  })

  it.each([
    { error: "error: GitHub 403 rate-limit: {'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '0'}", pending: 0 },
    { error: "error: [{'type': 'RATE_LIMIT', 'code': 'graphql_rate_limit', 'message': 'rate limit already exceeded'}]", pending: 0 },
    { error: "error: [{'type': 'RATE_LIMIT', 'code': 'graphql_rate_limit', 'message': 'rate limit already exceeded'}]", pending: 1 },
  ])('rechecks a quarantined quota hold only after proof of a new head and no pending write ($pending)', async ({ error, pending }) => {
    vi.stubEnv('POISE_NATIVE_CONTROL', 'fixture')
    try {
      const launched = await launchReviewBeforeCrash()
      const key = 'review-new-prs'
      const claim = launched.database.listBehaviorLaunchClaims(key)[0]
      const callId = 'c'.repeat(32)
      const ended = new Date().toISOString()
      const generation = 3
      const basis = '7'.repeat(64)
      const review_resume = { root_call: callId, generation, basis, slot: claim.launchReviewSlot }
      const review_checkpoint = { root_call: callId, generation, basis, unit: 1, required_units: 1, attempts: 2,
        spent_ms: 10_000, allowance_ms: 100_000, last_progress_at: Date.now(), progress_call: callId }
      fixture.agentLogs = [agentLog({ id: callId, status: 'failed', error_code: 'review_continuation_held', error,
        action: 'not_started', outcome: 'incomplete', source: launched.source, actor: launched.actor, correlation_id: launched.correlationId,
        expected_head: HEAD_SHA, started_at: launched.requestedAt, started_at_precise: launched.requestedAt, completed_at: ended,
        resources_settled_at: ended, resource_ownership: { version: 1, roots: [], errors: [] },
        diagnostic: { version: 1, source: 'caller', operation: 'provider.review', phase: 'preparing_packet', outcome: 'held', severity: 'error' },
        artifact: { phase: 'reviewing', review_resume, review_checkpoint, review_response: { head_sha: HEAD_SHA },
          review_progress: { phase: 'held', last_call: callId, generation, basis,
            finalization: { call: callId, slot: review_resume.slot, step: 'ready' } } } })]
      launched.database.linkBehaviorLaunchCallOwned(key, claim.target, claim.claimId, callId)
      launched.database.quarantineBehaviorLaunchOwned(key, claim.target, claim.claimId, 'invalid_result',
        'agent log row quarantined: agent-interface log row 1 lacks its authoritative review continuation evidence', false)
      fixture.listedPrs = [{ ...pr, updated_at: ended }]
      arrangeCli(false, false, { headSha: NEXT_HEAD_SHA, reviewerPendingReviews: pending })
      await resetLogCache()
      await launched.behaviors.runEnabledBehaviorsOnce()
      if (pending) {
        expect(mocks.spawnDetached).toHaveBeenCalledOnce()
        expect(launched.database.listBehaviorLaunchClaims(key)[0].launchCallId).toBe(callId)
      } else {
        expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
        const args = mocks.spawnDetached.mock.calls[1][1]
        expect(args[args.indexOf('--expected-head') + 1]).toBe(NEXT_HEAD_SHA)
        expect(args).not.toContain('--resume-review')
      }
    } finally { vi.unstubAllEnvs() }
  })

  it.each([true, false])('resumes an untyped approval only when the saved and active slots agree (%s)', async (slotMatches) => {
    vi.stubEnv('POISE_NATIVE_CONTROL', 'fixture')
    try {
      const launched = await launchApprovalBeforeCrash()
      const key = 'approve-prs'
      const claim = launched.database.listBehaviorLaunchClaims(key)[0]
      const callId = 'c'.repeat(32)
      const duplicateId = 'e'.repeat(32)
      const args = mocks.spawnDetached.mock.calls[0][1]
      const model = args[args.indexOf('--model') + 1]
      const ended = new Date().toISOString()
      const earlier = new Date(Date.parse(launched.requestedAt) - 5_000).toISOString()
      const generation = 10
      const basis = '7'.repeat(64)
      const review_resume = { root_call: callId, generation, basis, slot: claim.launchReviewSlot }
      const review_checkpoint = { root_call: callId, generation, basis, unit: 1, required_units: 1, attempts: 4,
        spent_ms: 10_000, allowance_ms: 100_000, last_progress_at: Date.now(), progress_call: callId }
      const failure = `saved review already exists; resume ${callId}:${generation}`
      const common = { behavior: 'pr_approve', status: 'failed', actor: launched.actor, source: launched.source, model,
        action: 'not_started', expected_head: HEAD_SHA, completed_at: ended, resources_settled_at: ended,
        resource_ownership: { version: 1, roots: [], errors: [] } }
      fixture.agentLogs = [
        agentLog({ ...common, id: duplicateId, correlation_id: launched.correlationId, started_at: launched.requestedAt,
          started_at_precise: launched.requestedAt, error_code: 'review_continuation_held', error: failure,
          outcome: 'incomplete', artifact: { phase: 'reviewing' } }),
        agentLog({ ...common, id: callId, correlation_id: 'prior-approval', started_at: earlier, started_at_precise: earlier,
          error: 'AgentPreflightError', outcome: 'preflight_failed',
          diagnostic: { version: 1, source: 'caller', operation: 'agent_interface.atoms.packet', phase: 'preparing_packet', severity: 'error' },
          artifact: { phase: 'reviewing', review_resume, review_checkpoint, review_response: { head_sha: HEAD_SHA },
            review_progress: { phase: 'finalizing', last_call: callId, generation, basis,
              finalization: { call: callId, slot: slotMatches ? review_resume.slot : 'another-slot', step: 'ready' } } } }),
      ]
      launched.database.linkBehaviorLaunchCallOwned(key, claim.target, claim.claimId, duplicateId)
      launched.database.db.prepare("UPDATE behavior_seen SET claim_id = '', launch_error = ? WHERE key = ? AND target = ?")
        .run(failure, key, claim.target)
      launched.database.releasePrOperationOwned(claim.claimId)
      const restarted = await restartModules()
      await restarted.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(slotMatches ? 2 : 1)
      if (slotMatches) {
        const recovered = mocks.spawnDetached.mock.calls[1][1]
        expect(recovered[recovered.indexOf('--resume-review') + 1]).toBe(`${callId}:${generation}`)
      }
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['review-new-prs', 'approve-prs'] as const)('resumes %s finalization at the original quota reset', async (behavior) => {
    vi.stubEnv('POISE_NATIVE_CONTROL', 'fixture')
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const approval = behavior === 'approve-prs'
      const launched = await (approval ? launchApprovalBeforeCrash() : launchReviewBeforeCrash())
      const claim = launched.database.listBehaviorLaunchClaims(behavior)[0]
      const callId = 'c'.repeat(32)
      const ended = new Date().toISOString()
      const reset = Date.now() + 300_000
      const link = { root_call: callId, generation: 1, basis: '7'.repeat(64), slot: claim.launchReviewSlot }
      const checkpoint = { root_call: callId, generation: 1, basis: link.basis, unit: 1, required_units: 1,
        attempts: 1, spent_ms: 10_000, allowance_ms: 1_413_000, last_progress_at: Date.now(), progress_call: callId }
      const reviewBehavior = approval ? 'pr_approve' : 'pr_review'
      const originalArgs = mocks.spawnDetached.mock.calls[0][1]
      const model = originalArgs[originalArgs.indexOf('--model') + 1]
      const completed = agentLog({ id: callId, status: 'completed', behavior: reviewBehavior, action: approval ? 'approved' : 'reviewed_clean',
        actor: launched.actor, head_sha: HEAD_SHA, model, completed_at: ended })
      const response = (completed.artifact as { review_response: unknown }).review_response
      fixture.agentLogs = [agentLog({ id: callId, status: 'failed', behavior: reviewBehavior, model,
        error_code: 'review_continuation_required', error: 'GitHub 403 rate-limit: core REST exhausted', action: 'not_started',
        outcome: 'incomplete', actor: launched.actor, source: launched.source, correlation_id: launched.correlationId,
        expected_head: HEAD_SHA, started_at: launched.requestedAt, started_at_precise: launched.requestedAt,
        completed_at: ended, resources_settled_at: ended, resource_ownership: { version: 1, roots: [], errors: [] },
        artifact: { phase: 'reviewing', review_resume: link, review_checkpoint: checkpoint, review_response: response,
          review_finalization_quota_reset_at: reset } })]
      const exit = (mocks.spawnDetached.mock.calls[0][2] as DetachedSpawnOptions).onExit!
      await exit({ code: 1, signal: null })
      await vi.waitFor(() => expect(launched.behaviors.getBehaviorFailureState(behavior, claim.target)?.nextRetryAt)
        .toBe(new Date(reset).toISOString()), { timeout: 5_000, interval: 10 })
      vi.setSystemTime(reset - 1)
      await launched.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledOnce()

      vi.setSystemTime(reset)
      await launched.behaviors.runEnabledBehaviorsOnce()
      await vi.waitFor(() => expect(mocks.spawnDetached).toHaveBeenCalledTimes(2), { timeout: 5_000, interval: 10 })
      const args = mocks.spawnDetached.mock.calls[1][1]
      expect(args[args.indexOf('--resume-review') + 1]).toBe(`${callId}:1`)
    } finally { vi.unstubAllEnvs() }
  })
})
