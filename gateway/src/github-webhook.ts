import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from './context.js'
import { GITHUB_WEBHOOK_BODY_BYTES } from './github-webhook-contract.js'
import { sendJson } from './http.js'
import { errorMessage } from './log.js'
import { forwardHeaders, proxyRequest, RequestTooLargeError } from './proxy.js'
import type { User } from './store.js'

/** GitHub authenticates to the workspace with its delivery HMAC, never a browser session. */
export function githubWebhook(ctx: Context, req: IncomingMessage, res: ServerResponse, owner: User): void {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' })
  if (!ctx.isAllowed(owner)) return sendJson(res, 403, { error: 'access_removed' })
  if (!/^sha256=[a-f0-9]{64}$/.test(String(req.headers['x-hub-signature-256'] ?? ''))
    || !/^[a-f0-9-]{36}$/.test(String(req.headers['x-github-delivery'] ?? ''))) {
    return sendJson(res, 401, { error: 'signed_github_delivery_required' })
  }
  if (Number(req.headers['content-length'] ?? 0) > GITHUB_WEBHOOK_BODY_BYTES) return sendJson(res, 413, { error: 'payload_too_large' })
  // Proxy only: an unauthenticated caller never starts a workspace or runs a health probe.
  const headers = forwardHeaders(req, { assertion: ctx.assertion(owner, 'github-webhook'), proto: ctx.scheme, dropAuthorization: true })
  proxyRequest(req, res, ctx.deps.upstream(owner.handle), headers, ctx.agent, error => {
    ctx.deps.log.warn('github.webhook.delivery.failed', { handle: owner.handle, error: errorMessage(error) })
    sendJson(res, error instanceof RequestTooLargeError ? 413 : 503, { error: 'webhook_delivery_failed' })
  }, undefined, GITHUB_WEBHOOK_BODY_BYTES)
}
