import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { GITHUB_WEBHOOK_BODY_BYTES } from '../src/github-webhook-contract.js'
import { startHarness, verifyAssertion, workspaceHost, type Harness } from './harness.js'

let h: Harness
const path = `/api/github-webhooks/${randomUUID()}`
const headers = { 'x-hub-signature-256': `sha256=${'a'.repeat(64)}`, 'x-github-delivery': randomUUID(), 'x-github-event': 'issues', 'content-type': 'application/json' }
beforeEach(async () => { h = await startHarness() })
afterEach(async () => { await h.close() })

it('forwards signed delivery bytes without a browser session and uses only delivery scope', async () => {
  await h.openWorkspace('alice')
  h.workspace.requests.length = 0
  const body = '{"message":"Näyttö"}'
  const reply = await h.request({ host: workspaceHost('alice'), path, method: 'POST', headers: {
    ...headers, cookie: 'private=never-forward', authorization: 'Bearer never-forward', 'x-poise-identity': 'forged',
  }, body })
  expect(reply.status).toBe(200)
  const received = h.workspace.requests.at(-1)!
  expect(received.body).toBe(body)
  expect(received.headers.cookie).toBeUndefined()
  expect(received.headers.authorization).toBeUndefined()
  expect(verifyAssertion(String(received.headers['x-poise-identity']), h.keys.publicKeyBase64)).toMatchObject({ scope: 'github-webhook', aud: 'workspace:alice' })
})

it('does not wake a workspace or probe its health for an unsigned request', async () => {
  await h.signIn('alice')
  const before = h.workspace.serviceRequests.length
  expect((await h.request({ host: workspaceHost('alice'), path, method: 'POST', body: '{}' })).status).toBe(401)
  expect(h.workspace.serviceRequests).toHaveLength(before)
  expect(h.workspace.requests).toHaveLength(0)
  expect((await h.request({ host: workspaceHost('nobody'), path, method: 'POST', headers, body: '{}' })).status).toBe(404)
})

it('refuses disabled owners, method changes, traversal and oversized signed bodies', async () => {
  const { workspaceCookie } = await h.openWorkspace('alice')
  expect((await h.request({ host: workspaceHost('alice'), path, method: 'GET', headers })).status).toBe(405)
  expect((await h.request({ host: workspaceHost('alice'), path: `${path}/../settings`, method: 'POST', headers, body: '{}' })).status).toBe(401)
  const large = await h.request({ host: workspaceHost('alice'), path, method: 'POST', headers: { ...headers, 'content-length': String(GITHUB_WEBHOOK_BODY_BYTES + 1) }, body: '{}' })
  expect(large.status).toBe(413)
  h.store.disableUser('alice', 'admin')
  expect((await h.request({ host: workspaceHost('alice'), path, method: 'POST', headers: { ...headers, cookie: workspaceCookie }, body: '{}' })).status).toBe(403)
})
