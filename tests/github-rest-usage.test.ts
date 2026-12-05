import { expect, it } from 'vitest'
import { collectGithubRestUsage, githubRestUsage } from '../server/github-rest-usage'

it('retains the original stderr and totals successful core reads by account and command', () => {
  const now = 1_800_000_000_000
  expect(collectGithubRestUsage('--pull-action-state', 'failure\nPOISE_REST_CORE Bot 2\n', now)).toBe('failure\n')
  expect(collectGithubRestUsage('--pull-action-state', 'POISE_REST_CORE bot 3\n', now)).toBe('')
  collectGithubRestUsage('--list-failing-ci', 'POISE_REST_CORE bot 3\n', now)
  expect(githubRestUsage(now).minutes[0]?.operations).toEqual([
    { account: 'bot', operation: 'pull-action-state', requests: 5 },
    { account: 'bot', operation: 'list-failing-ci', requests: 3 },
  ])
  expect(githubRestUsage(now + 11 * 60_000).minutes).toEqual([])
})
