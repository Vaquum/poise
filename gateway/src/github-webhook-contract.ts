export const GITHUB_WEBHOOK_PREFIX = '/api/github-webhooks/'
export const GITHUB_WEBHOOK_BODY_BYTES = 2 * 1024 * 1024
export const GITHUB_WEBHOOK_EVENTS = ['pull_request', 'issues', 'issue_comment', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread'] as const

/** Match the raw request target too: a scoped delivery may reach only this route. */
export function isGithubWebhookPath(path: string): boolean {
  return /^\/api\/github-webhooks\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(path)
}
