import { describe, expect, it, vi } from 'vitest'
import { agentLog, arrangeCli, fixture, HEAD_SHA, loadModules, mocks, NEXT_HEAD_SHA, pr, recordCompletedInitialReview, resetLogCache, restartModules } from './behaviors-runtime-fixture'

const model = 'gpt-6-astra-ultra'
const mismatch = 'material review basis changed; saved analysis and repair verifications are invalid'
const yieldedMessage = 'completed the scheduled review units; continue the saved checkpoint'
const ownership = { version: 1, roots: [], errors: [] }
const times = {
  firstStarted: '2026-11-20T10:42:00Z',
  firstEnded: '2026-11-20T10:48:09Z',
  resumeStarted: '2026-11-20T10:49:00Z',
  resumeEnded: '2026-11-20T10:49:12Z',
}

async function interruptReview(behavior: 'review-new-prs' | 'approve-prs' = 'review-new-prs') {
  vi.stubEnv('POISE_NATIVE_CONTROL', 'fixture')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(times.firstStarted))
  arrangeCli(behavior === 'approve-prs', false, { headSha: HEAD_SHA, reviewerReviewIdsSince: [] })
  mocks.spawnDetached.mockResolvedValue(undefined)
  const { database, behaviors } = await loadModules()
  database.setMeta('me', pr.author)
  database.setMeta('models', JSON.stringify({ slots: { primary: model, secondary: 'muse-spark-1.3-contributor-max' },
    places: { pr_review: { slot: 'primary' }, pr_approve: { slot: 'primary' } } }))
  database.setMeta('behavior_review_new_prs_keyver', '3')
  database.setMeta('behavior_' + behavior.replace(/-/g, '_') + '_enabled', '1')
  database.recordSeen('review-new-prs', '__snapshot_v3__')
  if (behavior === 'approve-prs') {
    recordCompletedInitialReview(database, { pull: pr, headSha: 'b'.repeat(40), outcome: 'changes_requested', response: false })
  }
  await behaviors.runEnabledBehaviorsOnce()
  const original = database.listBehaviorLaunchClaims(behavior)[0]
  expect(mocks.spawnDetached).toHaveBeenCalledTimes(1)
  const root = 'a'.repeat(32)
  const link = { root_call: root, generation: 7, basis: '7'.repeat(64), slot: original.launchReviewSlot }
  const checkpoint = { root_call: root, generation: link.generation, basis: link.basis, unit: 6, required_units: 8,
    attempts: 6, spent_ms: 369_000, allowance_ms: 2_826_000, last_progress_at: Date.parse(times.firstEnded), progress_call: root }
  const yielded = agentLog({ id: root, model, repo: pr.repo, pr_id: String(pr.number),
    expected_head: HEAD_SHA, actor: original.launchActor, source: original.launchSource,
    correlation_id: original.launchCorrelationId, behavior: original.launchBehavior, status: 'failed',
    action: 'not_started', outcome: 'incomplete', error_code: 'review_continuation_required', error: yieldedMessage,
    started_at: times.firstStarted, started_at_precise: times.firstStarted, completed_at: times.firstEnded,
    resources_settled_at: times.firstEnded, resource_ownership: ownership,
    artifact: { phase: 'reviewing', review_resume: link, review_checkpoint: checkpoint } })
  fixture.agentLogs.push(yielded)
  vi.setSystemTime(new Date(times.resumeStarted))
  await resetLogCache()
  await behaviors.runEnabledBehaviorsOnce()
  expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
  expect(mocks.spawnDetached.mock.lastCall![1]).toContain(root + ':7')
  const resumed = database.listBehaviorLaunchClaims(behavior)[0]
  const rejection = {
    ...yielded, id: 'b'.repeat(32), correlation_id: resumed.launchCorrelationId,
    started_at: resumed.launchRequestedAt, started_at_precise: resumed.launchRequestedAt, completed_at: times.resumeEnded,
    resources_settled_at: times.resumeEnded, error_code: 'review_continuation_held', error: mismatch,
    diagnostic: { version: 1, source: 'caller', severity: 'error', operation: 'provider.review',
      phase: 'verification', outcome: 'held', submission: 'none' },
    // Caller rejects the incompatible basis before setting review_resume.
    artifact: { phase: 'reviewing' },
  }
  return { database, behaviors, yielded, rejection, resumed, link, checkpoint }
}

describe('verified replacement of a stale continuation', () => {
  it.each(['review-new-prs', 'approve-prs'] as const)('only restarts a held %s when Caller observes changed inputs', async behavior => {
    const { rejection, link, resumed } = await interruptReview(behavior)
    try {
      const held = { ...rejection, error: 'cumulative review execution attempts exhausted',
        artifact: { phase: 'reviewing', review_resume: { ...link, generation: 8 } } }
      fixture.agentLogs.push(held)
      vi.setSystemTime(new Date(times.resumeEnded))
      const previous = mocks.runFile.getMockImplementation()!
      let changed = false
      const calls = (command: string, flag: string) => mocks.runFile.mock.calls
        .filter(([name, args]) => name === command && (args as string[])[0] === flag).length
      mocks.runFile.mockImplementation(async (command: string, args: string[], options?: { cwd?: string }) => {
        if (command === 'agent-interface' && args[0] === '--probe-held-review') return { stdout: JSON.stringify({
          root: link.root_call, last_call: held.id, generation: 8, basis: link.basis, actor: resumed.launchActor,
          behavior: resumed.launchBehavior, repository: pr.repo, number: String(pr.number), head: HEAD_SHA, model,
          slot: link.slot, source: resumed.launchSource, changed, old_input_sha: 'd'.repeat(64), input_sha: (changed ? 'e' : 'd').repeat(64), basis_available: true,
        }), stderr: '' }
        return previous(command, args, options)
      })
      const { behaviors } = await restartModules()
      await behaviors.runEnabledBehaviorsOnce()
      await behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
      // The answer stands while the pull request is unchanged. A first review
      // reads only its head meanwhile: a held launch is not prepared again.
      const heads = calls('github-interface', '--head-sha')
      const requests = calls('github-interface', '--requested-changes-addressed')
      for (let minute = 0; minute < 30; minute += 10) {
        vi.setSystemTime(Date.now() + 10 * 60_000)
        await resetLogCache()
        await behaviors.runEnabledBehaviorsOnce()
      }
      expect(calls('agent-interface', '--probe-held-review')).toBe(1)
      if (behavior === 'review-new-prs') {
        expect(calls('github-interface', '--head-sha') - heads).toBe(3)
        expect(calls('github-interface', '--requested-changes-addressed')).toBe(requests)
      }
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
      changed = true
      fixture.listedPrs = [{ ...pr, updated_at: '2026-11-20T11:30:00Z' }]
      await resetLogCache()
      await behaviors.runEnabledBehaviorsOnce()
      await behaviors.runEnabledBehaviorsOnce()
      expect(calls('agent-interface', '--probe-held-review')).toBe(2)
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
      expect(mocks.spawnDetached.mock.lastCall![1]).toContain(behavior === 'review-new-prs' ? '--pr-review' : '--pr-approve')
    } finally { vi.unstubAllEnvs() }
  })

  it.each([
    ['continues', 'review-new-prs', 'review_provider_blocked: grok review failed: Grok Build usage balance exhausted', 3],
    ['continues', 'approve-prs', 'review_provider_blocked: grok review failed: Grok Build usage balance exhausted', 3],
    // A stuck provider was saved without its code.
    ['continues', 'review-new-prs', 'Provider rate-limited this run for over a minute (grok)', 3],
    ['continues', 'review-new-prs', 'Provider kept reconnecting for over a minute (grok)', 3],
    ['keeps', 'review-new-prs', 'review_provider_blocked: grok review failed: safeguards flagged this message', 2],
    ['keeps', 'approve-prs', 'review_provider_blocked: grok review failed: safeguards flagged this message', 2],
  ] as const)('%s a %s that an older Caller refused after "%s"', async (_name, behavior, reason, launches) => {
    const { yielded, rejection, link } = await interruptReview(behavior)
    try {
      // The outage cut the first Call off, and Caller kept its review stopped.
      Object.assign(yielded, { error_code: 'review_provider_blocked', error: reason, outcome: 'preflight_failed',
        artifact: { phase: 'reviewing', review_resume: link, review_progress: { phase: 'held', owner: null, generation: link.generation,
          basis: link.basis, last_call: yielded.id, reason } } })
      fixture.agentLogs.push({ ...rejection, diagnostic: null, error: `saved review already exists; resume ${link.root_call}:${link.generation}` })
      vi.setSystemTime(new Date(times.resumeEnded))
      const { behaviors, database } = await restartModules()
      for (let sweep = 0; sweep < 3; sweep++) await behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(launches)
      // Its incident ends with the refusal.
      expect(database.listBehaviorDeadLetters()).toHaveLength(launches === 3 ? 0 : 1)
      if (launches === 3) expect(mocks.spawnDetached.mock.lastCall![1]).not.toContain('--resume-review')
    } finally { vi.unstubAllEnvs() }
  })

  it('restarts an already held review on the same commit and only then admits approval', async () => {
    const { behaviors, database, rejection, resumed } = await interruptReview()
    try {
      const waitingForCleanup = { ...rejection, resources_settled_at: null }
      fixture.agentLogs.push(waitingForCleanup)
      vi.setSystemTime(new Date(times.resumeEnded))
      await resetLogCache()
      await behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)

      fixture.agentLogs[1] = rejection
      database.recordBehaviorDeadLetter(resumed, rejection.error, rejection.id)
      database.setBehaviorLaunchErrorOwned(resumed.key, resumed.target, resumed.claimId, rejection.error)
      expect(database.completeSeenOwned(resumed.key, resumed.target, resumed.claimId)).toBe(true)
      expect(database.getFailedBehaviorLaunch(resumed.key, resumed.target)?.launchCallId).toEqual(rejection.id)
      const restarted = await restartModules()
      await Promise.all([restarted.behaviors.runEnabledBehaviorsOnce(), restarted.behaviors.runEnabledBehaviorsOnce()])
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
      const fresh = mocks.spawnDetached.mock.lastCall![1] as string[]
      expect(fresh).toContain('--pr-review')
      expect(fresh).toContain(HEAD_SHA)
      expect(fresh).not.toContain('--resume-review')
      expect(restarted.database.listBehaviorLaunchClaims('review-new-prs')[0].launchCorrelationId)
        .not.toEqual(resumed.launchCorrelationId)
      expect(mocks.captureOutcome).toHaveBeenCalledWith(expect.objectContaining({
        callId: rejection.id, state: 'superseded', activity: 'settled',
      }))
      await restarted.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)

      restarted.database.setMeta('behavior_approve_prs_enabled', '1')
      await restarted.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
      const replacement = restarted.database.listBehaviorLaunchClaims('review-new-prs')[0]
      vi.setSystemTime(Date.now() + 1_000)
      fixture.agentLogs.push(agentLog({ id: 'c'.repeat(32), model, repo: pr.repo,
        pr_id: String(pr.number), expected_head: HEAD_SHA, actor: replacement.launchActor,
        source: replacement.launchSource, correlation_id: replacement.launchCorrelationId, status: 'completed',
        action: 'reviewed_clean', outcome: 'clean', started_at: replacement.launchRequestedAt,
        started_at_precise: replacement.launchRequestedAt, completed_at: new Date().toISOString(),
        head_sha: HEAD_SHA, resources_settled_at: new Date().toISOString(), resource_ownership: ownership }))
      arrangeCli(false, false, { headSha: HEAD_SHA, requestedReviewers: [replacement.launchActor], reviewerReviewIdsSince: [91] })
      // Settlement and approval admission can complete in adjacent sweeps.
      for (let sweep = 0; sweep < 3 && mocks.spawnDetached.mock.calls.length < 4; sweep++) {
        await resetLogCache()
        await restarted.behaviors.runEnabledBehaviorsOnce()
      }
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(4)
      expect(mocks.spawnDetached.mock.lastCall![1]).toContain('--pr-approve')
    } finally { vi.unstubAllEnvs() }
  })

  it.each(['closed', 'draft'])('does not relaunch when the PR is %s', async (state) => {
    const { rejection } = await interruptReview()
    try {
      fixture.agentLogs.push(rejection)
      vi.setSystemTime(new Date(times.resumeEnded))
      if (state === 'closed') {
        fixture.listedPrs = []
        fixture.closedPrs = [{ ...pr, status: 'closed' }]
      } else {
        fixture.listedPrs = [{ ...pr, draft: 1 }]
      }
      const { behaviors } = await restartModules()
      await behaviors.runEnabledBehaviorsOnce()
      await behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllEnvs() }
  })

  it('resumes work saved after the first edit, then restarts once after a second edit', async () => {
    const { rejection, yielded, link, checkpoint } = await interruptReview()
    try {
      fixture.agentLogs.push(rejection)
      vi.setSystemTime(new Date(times.resumeEnded))
      const recovered = await restartModules()
      await recovered.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
      expect(mocks.spawnDetached.mock.lastCall![1]).not.toContain('--resume-review')

      const fresh = recovered.database.listBehaviorLaunchClaims('review-new-prs')[0]
      const nextRoot = 'd'.repeat(32)
      const nextLink = { ...link, root_call: nextRoot, basis: '8'.repeat(64) }
      vi.setSystemTime(Date.now() + 30_000)
      const now = new Date().toISOString()
      fixture.agentLogs.push({ ...yielded, id: nextRoot, correlation_id: fresh.launchCorrelationId,
        started_at: fresh.launchRequestedAt, started_at_precise: fresh.launchRequestedAt, completed_at: now,
        resources_settled_at: now, artifact: { phase: 'reviewing', review_resume: nextLink,
          review_checkpoint: { ...checkpoint, root_call: nextRoot, basis: nextLink.basis, progress_call: nextRoot, last_progress_at: Date.now() } } })
      await resetLogCache()
      await recovered.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(4)
      expect(mocks.spawnDetached.mock.lastCall![1]).toContain(nextRoot + ':7')

      const resumed = recovered.database.listBehaviorLaunchClaims('review-new-prs')[0]
      vi.setSystemTime(Date.now() + 1_000)
      const ended = new Date().toISOString()
      fixture.agentLogs.push({ ...rejection, id: 'e'.repeat(32), correlation_id: resumed.launchCorrelationId,
        started_at: resumed.launchRequestedAt, started_at_precise: resumed.launchRequestedAt, completed_at: ended,
        resources_settled_at: ended })
      const restarted = await restartModules()
      await restarted.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(5)
      expect(mocks.spawnDetached.mock.lastCall![1]).not.toContain('--resume-review')
      await restarted.behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(5)
    } finally { vi.unstubAllEnvs() }
  })

  it.each([
    ['missing resource release', { resources_settled_at: null }],
    ['missing ownership evidence', { resource_ownership: null }],
    ['different failure reason', { error: 'review continuation checkpoint is missing' }],
    ['changed finalization identity', { error: 'material review basis changed; original finalization identity differs' }],
    ['lost publication acknowledgement', { action: null, artifact: { phase: 'submitting_review' } }],
    ['retained published review', { review_id: 91 }],
    ['retained review response', { artifact: { phase: 'reviewing', review_response: {} } }],
    ['suspicious alternate writer', { actor: 'different-reviewer' }],
    ['unknown diagnostic', { diagnostic: null }],
    ['uncertain publication diagnostic', { diagnostic: { version: 1, source: 'caller', severity: 'error',
      operation: 'provider.review', phase: 'analysis', outcome: 'held', submission: 'uncertain' } }],
  ])('keeps %s fenced after restart', async (_name, overrides) => {
    const { rejection } = await interruptReview()
    try {
      fixture.agentLogs.push({ ...rejection, ...overrides })
      vi.setSystemTime(new Date(times.resumeEnded))
      const { behaviors } = await restartModules()
      await behaviors.runEnabledBehaviorsOnce()
      await behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(2)
      expect(mocks.captureOutcome).not.toHaveBeenCalledWith(expect.objectContaining({ callId: rejection.id, state: 'superseded' }))
    } finally { vi.unstubAllEnvs() }
  })

  it('keeps the approval stage on its normal admission path when its own inputs change', async () => {
    const { rejection } = await interruptReview('approve-prs')
    try {
      fixture.agentLogs.push(rejection)
      vi.setSystemTime(new Date(times.resumeEnded))
      const { behaviors } = await restartModules()
      await behaviors.runEnabledBehaviorsOnce()
      expect(mocks.spawnDetached).toHaveBeenCalledTimes(3)
      expect(mocks.spawnDetached.mock.lastCall![1]).toContain('--pr-approve')
      expect(mocks.spawnDetached.mock.lastCall![1]).not.toContain('--resume-review')
    } finally { vi.unstubAllEnvs() }
  })
})

describe('a stopped first review', () => {
  const other = 'muse-spark-1.3-contributor-max'
  const noProgress = 'same immutable review unit made no validated advancement in two attempts'
  const outage = 'review_provider_exit: codex review failed: exit status 1'
  const launches = () => mocks.spawnDetached.mock.calls.map(([, args]) => (args as string[])[(args as string[]).indexOf('--model') + 1])

  async function start() {
    vi.stubEnv('POISE_NATIVE_CONTROL', 'fixture')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(times.firstStarted))
    arrangeCli(false, false, { headSha: HEAD_SHA, reviewerReviewIdsSince: [] })
    mocks.spawnDetached.mockResolvedValue(undefined)
    const { database, behaviors } = await loadModules()
    database.setMeta('me', pr.author)
    database.setMeta('models', JSON.stringify({ slots: { primary: model, secondary: other },
      places: { pr_review: { slot: 'primary' }, pr_approve: { slot: 'primary' } } }))
    database.setMeta('behavior_review_new_prs_keyver', '3')
    database.setMeta('behavior_review_new_prs_enabled', '1')
    database.recordSeen('review-new-prs', '__snapshot_v3__')
    const sweep = async (minutes = 0) => {
      vi.setSystemTime(Date.now() + minutes * 60_000)
      await resetLogCache()
      await behaviors.runEnabledBehaviorsOnce()
    }
    // Ends the running review the way Caller does when it stops one and keeps it.
    const stop = (id: string, call: Record<string, unknown>, progress: Record<string, unknown> = {}) => {
      const claim = database.listBehaviorLaunchClaims('review-new-prs')[0]
      vi.setSystemTime(Date.now() + 1_000)
      const ended = new Date().toISOString()
      const link = { root_call: id, generation: 3, basis: id.slice(0, 1).repeat(64), slot: claim.launchReviewSlot }
      const row = agentLog({ id, model: launches().at(-1), correlation_id: claim.launchCorrelationId, actor: claim.launchActor,
        source: claim.launchSource, status: 'failed', action: 'not_started', outcome: 'incomplete',
        started_at: claim.launchRequestedAt, started_at_precise: claim.launchRequestedAt, completed_at: ended,
        resources_settled_at: ended, resource_ownership: ownership, ...call,
        artifact: { phase: 'reviewing', review_resume: link, review_progress: { phase: 'held', owner: null, generation: 3,
          basis: link.basis, last_call: id, reason: call.error, ...progress } } })
      fixture.agentLogs.push(row)
      return row
    }
    // Another pull request's review failed at the first reviewer's provider.
    const pause = () => database.setMeta(`behavior_review_new_prs_failure:reviewer:${model}`, JSON.stringify({ kind: 'operation',
      consecutiveFailures: 1, lastFailureAtMs: Date.now(), nextRetryAtMs: Date.now() + 60_000, error: 'its provider failed before the verdict' }))
    return { database, behaviors, sweep, stop, pause }
  }

  // The first reviewer's review stops and its provider fails elsewhere, the
  // second one's review stops, and then the first is due for its recovery probe.
  async function alternate(progress?: Record<string, unknown>) {
    const run = await start()
    await run.sweep()
    const first = run.stop('a'.repeat(32), { error_code: 'review_continuation_held', error: noProgress }, progress)
    run.pause()
    await run.sweep()
    await run.sweep()
    expect(launches()).toEqual([model, other])
    run.stop('b'.repeat(32), { error_code: 'review_continuation_held', error: noProgress })
    await run.sweep()
    let changed = false
    const probes: string[] = []
    const previous = mocks.runFile.getMockImplementation()!
    mocks.runFile.mockImplementation(async (command: string, args: string[], options?: { cwd?: string }) => {
      if (command !== 'agent-interface' || args[0] !== '--probe-held-review') return previous(command, args, options)
      const held = fixture.agentLogs.find(row => row.id === args[args.indexOf('--root') + 1])!
      const link = (held.artifact as { review_resume: Record<string, unknown> }).review_resume
      probes.push(String(held.model))
      return { stdout: JSON.stringify({ root: held.id, last_call: held.id, generation: link.generation, basis: link.basis, slot: link.slot,
        actor: held.actor, behavior: held.behavior, repository: held.repo, number: held.pr_id, head: HEAD_SHA, model: held.model,
        source: held.source, changed, old_input_sha: 'd'.repeat(64), input_sha: (changed ? 'e' : 'd').repeat(64), basis_available: true }), stderr: '' }
    })
    return { ...run, first, probes, change: () => { changed = true } }
  }

  it('is not launched again on the same inputs when another reviewer comes due', async () => {
    const { database, sweep, probes } = await alternate()
    try {
      await sweep(5)
      for (let minute = 0; minute < 25; minute += 5) await sweep(5)
      expect(launches()).toEqual([model, other])
      expect(probes).toEqual([model])
      expect(database.getFailedBehaviorLaunch('review-new-prs', `${pr.repo}#${pr.number}`)?.launchCallId).toBe('b'.repeat(32))
      // An updated pull request is checked at once, an untouched one every hour.
      fixture.listedPrs = [{ ...pr, updated_at: '2026-11-20T11:30:00Z' }]
      await sweep(1)
      expect(probes).toHaveLength(2)
      await sweep(1)
      expect(probes).toHaveLength(2)
      await sweep(61)
      expect(probes).toHaveLength(3)
      expect(launches()).toEqual([model, other])
    } finally { vi.unstubAllEnvs() }
  })

  it('starts fresh once when its inputs changed', async () => {
    const { sweep, change } = await alternate()
    try {
      change()
      await sweep(5)
      await sweep()
      await sweep()
      expect(launches()).toEqual([model, other, model])
      expect(mocks.spawnDetached.mock.lastCall![1]).not.toContain('--resume-review')
    } finally { vi.unstubAllEnvs() }
  })

  it('starts fresh on a new commit without waiting for the input check', async () => {
    const { sweep } = await alternate()
    try {
      const previous = mocks.runFile.getMockImplementation()!
      arrangeCli(false, false, { headSha: NEXT_HEAD_SHA, reviewerReviewIdsSince: [] })
      const pushed = mocks.runFile.getMockImplementation()!
      mocks.runFile.mockImplementation((command: string, args: string[], options?: { cwd?: string }) =>
        args[0] === '--probe-held-review' ? previous(command, args, options) : pushed(command, args, options))
      await sweep(5)
      await sweep()
      expect(launches()).toEqual([model, other, model])
      expect(mocks.spawnDetached.mock.lastCall![1]).toContain(NEXT_HEAD_SHA)
    } finally { vi.unstubAllEnvs() }
  })

  it.each([
    ['kept no review', { phase: 'analyzing', owner: 'a'.repeat(32) }],
    ['may still be publishing', { phase: 'finalizing', owner: 'a'.repeat(32), finalization: { step: 'ready' } }],
    ['can continue on the same inputs', { reason: 'material review basis changed before submission; inspect the current review inputs' }],
    ['was only cut off by its provider', { reason: outage }],
  ])('leaves a reviewer that %s to its own launch', async (_name, progress) => {
    const { sweep, probes } = await alternate(progress)
    try {
      await sweep(5)
      await sweep()
      expect(launches()).toEqual([model, other, model])
      expect(probes).toEqual([])
    } finally { vi.unstubAllEnvs() }
  })

  it('goes back on hold, without a launch, each time the reviewer that can continue fails', async () => {
    const { database, sweep, stop } = await alternate({ reason: outage })
    try {
      const incidents = database.listBehaviorDeadLetters().length
      for (const [index, id] of ['c', 'd'].entries()) {
        await sweep(5)
        await sweep()
        expect(launches()).toEqual([model, other, ...Array(index + 1).fill(model)])
        stop(id.repeat(32), { outcome: 'preflight_failed', error_code: 'review_provider_exit', error: 'codex review failed: exit status 1' },
          { phase: 'paused', reason: outage })
        for (let again = 0; again < 4; again++) await sweep()
        // Caller would refuse the second reviewer, whose own review stopped.
        expect(launches()).toEqual([model, other, ...Array(index + 1).fill(model)])
        expect(database.getFailedBehaviorLaunch('review-new-prs', `${pr.repo}#${pr.number}`)?.launchCallId).toBe('b'.repeat(32))
      }
      expect(database.listBehaviorDeadLetters()).toHaveLength(incidents)
    } finally { vi.unstubAllEnvs() }
  })

  it('leaves the recovery probe to a pull request that can use it', async () => {
    const { database, sweep, stop, pause } = await start()
    try {
      await sweep()
      stop('a'.repeat(32), { error_code: 'review_continuation_held', error: noProgress })
      await sweep()
      pause()
      fixture.listedPrs = [pr, { ...pr, number: 18, url: 'https://github.com/Vaquum/poise-test/pull/18' }]
      // The held pull request is prepared first, so it is also claimed first.
      const previous = mocks.runFile.getMockImplementation()!
      let ready = () => {}
      const held = new Promise<void>(resolve => { ready = resolve })
      mocks.runFile.mockImplementation(async (command: string, args: string[], options?: { cwd?: string }) => {
        if (args[0] === '--head-sha' && String(args[1]).endsWith('18')) await Promise.race([held, new Promise(resolve => setTimeout(resolve, 2_000))])
        const result = await previous(command, args, options)
        if (args[0] === '--requested-changes-addressed') ready()
        return result
      })
      await sweep(2)
      expect(launches()).toEqual([model, model])
      expect(database.listBehaviorLaunchClaims('review-new-prs')[0].launchPr).toBe(18)
    } finally { vi.unstubAllEnvs() }
  })

  it('is finished by a replay from whichever reviewer runs it', async () => {
    const { database, sweep, stop } = await start()
    try {
      await sweep()
      const held = stop('a'.repeat(32), { error_code: 'review_continuation_held', error: noProgress })
      await sweep()
      expect(database.listBehaviorDeadLetters()).toHaveLength(1)
      vi.setSystemTime(Date.now() + 60_000)
      const now = new Date().toISOString()
      fixture.agentLogs.push(agentLog({ id: 'c'.repeat(32), model: other, actor: held.actor, status: 'completed', action: 'reviewed_clean',
        outcome: 'clean', head_sha: HEAD_SHA, source: 'poise:replay', correlation_id: 'explicit-replay', review_id: 91,
        started_at: now, started_at_precise: now, completed_at: now }))
      arrangeCli(false, false, { headSha: HEAD_SHA, reviewerReviewIdsSince: [91] })
      await sweep()
      expect(database.getFailedBehaviorLaunch('review-new-prs', `${pr.repo}#${pr.number}`)).toBeNull()
      expect(database.latestApprovalBasisLaunch(pr.repo, pr.number)).toMatchObject({ callId: 'c'.repeat(32), headSha: HEAD_SHA })
      expect(database.listBehaviorDeadLetters()).toEqual([])
      expect(launches()).toEqual([model])
    } finally { vi.unstubAllEnvs() }
  })
})
