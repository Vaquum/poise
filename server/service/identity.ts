// The gateway's identity assertion (docs/Service-architecture.md, "Gateway →
// workspace identity"): a compact JWT signed with Ed25519 in X-Poise-Identity,
// verified with node:crypto alone.

import { verify, type KeyObject } from 'node:crypto'
import { MCP_CONTROL_PATH, MCP_OWNER_PATH, MCP_READ_PATH, isMcpRepository, type McpGrantScope } from '../../gateway/src/mcp-contract'
import { isGithubWebhookPath } from '../../gateway/src/github-webhook-contract'

export const IDENTITY_HEADER = 'x-poise-identity'
export const ASSERTION_ISSUER = 'poise-gateway'
export const ASSERTION_SKEW_SECONDS = 5
export const ASSERTION_MAX_LIFETIME_SECONDS = 120
const MAX_ASSERTION_BYTES = 4096
const ED25519_SIGNATURE_BYTES = 64
const SEGMENT = /^[A-Za-z0-9_-]+$/

export const ASSERTION_SCOPES = ['browser', 'link', 'admin', 'mcp', 'github-webhook'] as const
export type AssertionScope = typeof ASSERTION_SCOPES[number]

export interface IdentityAssertion {
  subject: string
  scope: AssertionScope
  gatewayPort?: number
  mcp?: McpGrantScope
}

export interface AssertionExpectation {
  key: KeyObject
  handle: string
  owner: string
  ownerId?: number
  resource?: string
}

export type AssertionResult =
  | { ok: true, assertion: IdentityAssertion }
  | { ok: false, reason: string }

function segmentJson(segment: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

const refuse = (reason: string): AssertionResult => ({ ok: false, reason })

/** Check one assertion against this workspace at `nowSeconds`. The signature
 *  is verified before any claim is believed. Reasons never repeat the token. */
export function verifyIdentityAssertion(token: string, expected: AssertionExpectation, nowSeconds: number): AssertionResult {
  if (token.length > MAX_ASSERTION_BYTES) return refuse('the identity assertion is malformed')
  const parts = token.split('.')
  if (parts.length !== 3 || !parts.every((part) => SEGMENT.test(part))) return refuse('the identity assertion is malformed')
  const [encodedHeader, encodedClaims, encodedSignature] = parts
  const header = segmentJson(encodedHeader)
  if (!header) return refuse('the identity assertion is malformed')
  if (header.alg !== 'EdDSA') return refuse('the identity assertion must be signed with EdDSA')
  if (header.typ !== undefined && header.typ !== 'JWT') return refuse('the identity assertion is malformed')
  const signature = Buffer.from(encodedSignature, 'base64url')
  if (signature.byteLength !== ED25519_SIGNATURE_BYTES
    || !verify(null, Buffer.from(`${encodedHeader}.${encodedClaims}`, 'ascii'), expected.key, signature)) {
    return refuse('the identity assertion signature does not verify')
  }
  const claims = segmentJson(encodedClaims)
  if (!claims) return refuse('the identity assertion is malformed')
  if (claims.iss !== ASSERTION_ISSUER) return refuse('the identity assertion has the wrong issuer')
  if (claims.aud !== `workspace:${expected.handle}`) return refuse('the identity assertion is for another workspace')
  if (typeof claims.sub !== 'string' || claims.sub.toLowerCase() !== expected.owner.toLowerCase()) {
    return refuse('the identity assertion is for another person')
  }
  if (!ASSERTION_SCOPES.includes(claims.scope as AssertionScope)) return refuse('the identity assertion has an unknown scope')
  const { iat, exp } = claims
  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isFinite(iat) || !Number.isFinite(exp) || exp <= iat) {
    return refuse('the identity assertion has an invalid lifetime')
  }
  if (exp - iat > ASSERTION_MAX_LIFETIME_SECONDS) return refuse('the identity assertion lives longer than 120 seconds')
  if (iat > nowSeconds + ASSERTION_SKEW_SECONDS) return refuse('the identity assertion is issued in the future')
  if (nowSeconds >= exp + ASSERTION_SKEW_SECONDS) return refuse('the identity assertion has expired')
  if (claims.gport !== undefined && (claims.scope !== 'browser' || typeof claims.gport !== 'number' || !Number.isInteger(claims.gport) || claims.gport < 1 || claims.gport > 65535)) return refuse('the identity assertion has an invalid gateway port')
  let mcp: McpGrantScope | undefined
  if (claims.scope === 'mcp') {
    const value = claims.mcp as Partial<McpGrantScope> | undefined
    if (!value || !expected.resource || value.resource !== expected.resource || value.handle !== expected.handle
      || !Number.isSafeInteger(value.ownerId) || Number(value.ownerId) < 1 || value.ownerId !== expected.ownerId || typeof value.grantId !== 'string'
      || !/^[a-f0-9-]{36}$/.test(value.grantId) || (value.chatMetadata !== undefined && value.chatMetadata !== true)
      || (value.chatList !== undefined && (value.chatList !== true || value.chatMetadata !== true))
      || (value.chatTranscript !== undefined && value.chatTranscript !== true)
      || (value.workspaceData !== undefined && (value.workspaceData !== true || value.repository !== undefined))
      || (value.pullDiagnostics !== undefined && value.pullDiagnostics !== true)
      || (value.contentData !== undefined && (value.contentData !== true || value.repository !== undefined))
      || (value.chatArtifacts !== undefined && value.chatArtifacts !== true)
      || (value.managerClientId !== undefined && (typeof value.managerClientId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.managerClientId)))
      || (value.ownerClientId !== undefined && (typeof value.ownerClientId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.ownerClientId)))
      || (value.repository !== undefined && !isMcpRepository(value.repository))) {
      return refuse('the MCP assertion has an invalid grant or resource audience')
    }
    mcp = value as McpGrantScope
  } else if (claims.mcp !== undefined) return refuse('the identity assertion has an invalid MCP grant')
  return { ok: true, assertion: { subject: claims.sub, scope: claims.scope as AssertionScope, ...(mcp ? { mcp } : {}), ...(typeof claims.gport === 'number' ? { gatewayPort: claims.gport } : {}) } }
}

/** MCP reads require their dedicated scope. Ordinary routes retain browser,
 *  Link API and gateway service authority. */
export function scopeAllowsPath(scope: AssertionScope, path: string): boolean {
  if (isGithubWebhookPath(path)) return scope === 'github-webhook'
  if (scope === 'github-webhook') return false
  if (path === MCP_READ_PATH || path === MCP_CONTROL_PATH || path === MCP_OWNER_PATH) return scope === 'mcp'
  if (scope === 'mcp') return false
  if (scope === 'browser') return true
  const prefix = scope === 'link' ? '/api/link/' : '/api/service/'
  // The raw path is what routes match; the resolved one is what dot segments
  // could turn it into. A scoped assertion must stay inside its prefix in both.
  let resolved: string
  try {
    resolved = new URL(path, 'http://workspace.invalid').pathname
  } catch {
    return false
  }
  return path.startsWith(prefix) && resolved.startsWith(prefix)
}
