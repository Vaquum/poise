import { beforeEach, expect, it, vi } from 'vitest'

const NOW = 1_800_000_000_000
const SOON = NOW / 1000 + 600
const LATER = NOW / 1000 + 3000
let quota: typeof import('../server/github-graphql-quota')

beforeEach(async () => {
  vi.resetModules()
  quota = await import('../server/github-graphql-quota')
})

it('keeps the original stderr and finds the window with the fewest points left', () => {
  const stderr = `failure\nPOISE_GRAPHQL_QUOTA Bot 5000 4734 ${LATER}\nPOISE_GRAPHQL_QUOTA Bot 5000 12 ${SOON}\nlast\n`
  expect(quota.collectGraphqlQuota(stderr, undefined, NOW)).toBe('failure\nlast\n')
  expect(quota.tightestGraphqlWindow('bot', NOW)).toEqual({ limit: 5000, remaining: 12, reset: SOON })
  // The tight window ends; the other one is still running down.
  expect(quota.tightestGraphqlWindow('BOT', SOON * 1000)).toEqual({ limit: 5000, remaining: 4734, reset: LATER })
  expect(quota.tightestGraphqlWindow('bot', LATER * 1000)).toBeNull()
  expect(quota.tightestGraphqlWindow('someone-else', NOW)).toBeNull()
})

it('keeps the lower count when concurrent runs report out of order', () => {
  for (const remaining of [900, 700, 800]) quota.collectGraphqlQuota(`POISE_GRAPHQL_QUOTA bot 5000 ${remaining} ${SOON}\n`, undefined, NOW)
  expect(quota.tightestGraphqlWindow('bot', NOW)?.remaining).toBe(700)
})

it('attributes a run that knows only its token to the account named for it', () => {
  const line = `POISE_GRAPHQL_QUOTA - 5000 30 ${SOON}\n`
  expect(quota.collectGraphqlQuota(line, undefined, NOW)).toBe('')
  expect(quota.tightestGraphqlWindow('-', NOW)).toBeNull()
  quota.collectGraphqlQuota(line, 'Octocat', NOW)
  expect(quota.tightestGraphqlWindow('octocat', NOW)?.remaining).toBe(30)
})

it('ignores a window that already reset or cannot be right', () => {
  quota.collectGraphqlQuota(`POISE_GRAPHQL_QUOTA bot 5000 0 ${NOW / 1000}\nPOISE_GRAPHQL_QUOTA bot 10 11 ${SOON}\n`, undefined, NOW)
  expect(quota.tightestGraphqlWindow('bot', NOW)).toBeNull()
})
