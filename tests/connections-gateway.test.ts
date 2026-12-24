import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sealSecret } from '../api/_lib/connections/crypto.ts'
import {
  decideToolCall,
  policyVerdict,
  probeConnection,
  runTool,
  type GatewayDeps,
} from '../api/_lib/connections/gateway.ts'
import { MemoryConnections } from './helpers/memory-connections-store.ts'

const KEY = 'k'.repeat(40)
const NOW = new Date('2026-02-01T00:00:00.000Z')
const USER = 'user-1'
const OTHER = 'user-2'
const TOKEN = 'vercel-token-that-must-never-appear-in-audit'

type Call = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }

function setup(reply: (url: string) => { status: number; body?: unknown } = () => ({ status: 200, body: {} })) {
  const store = new MemoryConnections()
  const calls: Call[] = []
  const deps: GatewayDeps = {
    store,
    env: { CONNECTIONS_ENC_KEY: KEY },
    now: () => NOW,
    fetch: async (url, init) => {
      calls.push({ url, init })
      const result = reply(url)
      return {
        status: result.status,
        json: async () => result.body ?? {},
      }
    },
  }
  return { store, calls, deps }
}

async function connect(
  store: MemoryConnections,
  input: {
    integrationId?: 'vercel' | 'neon'
    scopes?: string[]
    policy?: 'auto_read' | 'always_ask' | 'deny_writes'
    status?: 'connected' | 'expired'
    userId?: string
    credential?: string
  } = {},
) {
  const userId = input.userId ?? USER
  const connection = await store.upsert({
    userId,
    projectId: null,
    integrationId: input.integrationId ?? 'vercel',
    label: null,
    authKind: 'token',
    grantedScopes: input.scopes ?? ['deployments:read'],
    accountLabel: null,
    status: input.status ?? 'connected',
    now: NOW.toISOString(),
  })
  await store.saveCredential(connection.id, userId, sealSecret(input.credential ?? TOKEN, KEY))
  if (input.policy) await store.update(connection.id, userId, { approvalPolicy: input.policy })
  return (await store.get(connection.id, userId))!
}

test('a read runs under auto_read and is recorded as executed', async () => {
  const { store, calls, deps } = setup(() => ({
    status: 200,
    body: { projects: [{ id: 'prj_1', name: 'platform-prototype', framework: 'vite' }] },
  }))
  const connection = await connect(store)
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: { limit: 5 },
    actor: 'user',
    projectId: null,
  })
  assert.equal(outcome.kind, 'executed')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init?.headers?.authorization, `Bearer ${TOKEN}`)
  const audit = await store.listCalls(USER, null, 10)
  assert.equal(audit[0].status, 'executed')
  assert.equal(audit[0].actor, 'user')
  assert.ok(audit[0].executedAt)
})

test('a connection owned by someone else is a refusal, not a lookup', async () => {
  const { store, calls, deps } = setup()
  const connection = await connect(store, { userId: OTHER })
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'agent',
    projectId: null,
  })
  assert.deepEqual(outcome, { kind: 'refused', reason: 'unknown_connection', call: null })
  assert.equal(calls.length, 0, 'no provider call for a connection the user does not own')
  assert.equal((await store.listCalls(USER, null, 10)).length, 0)
})

test('a scope that was not granted refuses, and a dead connection refuses', async () => {
  const { store, deps } = setup()
  const connection = await connect(store, { scopes: ['deployments:read'] })
  const notGranted = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.logs',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
  })
  assert.deepEqual(notGranted, { kind: 'refused', reason: 'scope_not_granted', call: null })

  const expired = await connect(store, { status: 'expired', scopes: ['deployments:read', 'build-logs:read'] })
  const dead = await runTool(deps, {
    userId: USER,
    connectionId: expired.id,
    toolId: 'vercel.deployment.logs',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
  })
  assert.deepEqual(dead, { kind: 'refused', reason: 'not_connected', call: null })
})

test('a write waits for a human, runs once, and cannot be approved twice', async () => {
  const { store, calls, deps } = setup(() => ({ status: 200, body: { uid: 'dpl_1', readyState: 'CANCELED' } }))
  const connection = await connect(store, { scopes: ['deployments:cancel'] })
  const asked = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.cancel',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
  })
  assert.equal(asked.kind, 'pending')
  assert.equal(calls.length, 0, 'nothing is sent before a human says yes')

  const first = await decideToolCall(deps, {
    userId: USER,
    callId: asked.kind === 'pending' ? asked.call.id : '',
    decision: 'approve',
    approver: { id: '7', login: 'mn625237-cyber' },
  })
  assert.equal(first.kind, 'executed')
  assert.equal(calls.length, 1)
  const audit = await store.listCalls(USER, null, 10)
  assert.equal(audit[0].status, 'executed')
  assert.equal(audit[0].decidedBy, 'mn625237-cyber')

  const second = await decideToolCall(deps, {
    userId: USER,
    callId: audit[0].id,
    decision: 'approve',
    approver: { id: '7', login: 'mn625237-cyber' },
  })
  assert.deepEqual(second.kind, 'refused')
  assert.equal(second.reason, 'not_pending')
  assert.equal(calls.length, 1, 'the second approval never reached the provider')
})

test('a rejection is final, recorded, and sends nothing', async () => {
  const { store, calls, deps } = setup()
  const connection = await connect(store, { scopes: ['deployments:create'] })
  const asked = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.create',
    args: { project: 'platform-prototype' },
    actor: 'agent',
    projectId: null,
  })
  assert.equal(asked.kind, 'pending')
  const rejected = await decideToolCall(deps, {
    userId: USER,
    callId: asked.kind === 'pending' ? asked.call.id : '',
    decision: 'reject',
    approver: { id: '7', login: 'mn625237-cyber' },
  })
  assert.equal(rejected.kind, 'refused')
  assert.equal(rejected.reason, 'rejected')
  assert.equal(calls.length, 0)
  assert.equal((await store.listCalls(USER, null, 5))[0].status, 'rejected')
})

test('a decision without an author is refused', async () => {
  const { store, deps } = setup()
  const connection = await connect(store, { scopes: ['deployments:create'] })
  const asked = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.create',
    args: { project: 'p' },
    actor: 'agent',
    projectId: null,
  })
  assert.equal(asked.kind, 'pending')
  const outcome = await decideToolCall(deps, {
    userId: USER,
    callId: asked.kind === 'pending' ? asked.call.id : '',
    decision: 'approve',
    approver: null,
  })
  assert.deepEqual(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'approval_requires_human')
})

test('deny_writes refuses a write before a call is even offered for approval', async () => {
  const { store, calls, deps } = setup()
  const connection = await connect(store, { scopes: ['deployments:cancel'], policy: 'deny_writes' })
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.cancel',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
  })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'policy_blocks_writes')
  assert.equal(calls.length, 0)
  const audit = await store.listCalls(USER, null, 5)
  assert.equal(audit[0].status, 'refused')
})

test('always_ask makes even a read wait', async () => {
  const { store, deps } = setup()
  const connection = await connect(store, { policy: 'always_ask' })
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'agent',
    projectId: null,
  })
  assert.equal(outcome.kind, 'pending')
  assert.deepEqual(policyVerdict('auto_read', 'read'), 'run')
  assert.deepEqual(policyVerdict('auto_read', 'deploy'), 'ask')
  assert.deepEqual(policyVerdict('deny_writes', 'deploy'), 'refuse')
})

test('a provider failure is recorded as failed, never as success', async () => {
  const { store, deps } = setup(() => ({ status: 500, body: { error: 'boom' } }))
  const connection = await connect(store)
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'user',
    projectId: null,
  })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'provider_rejected')
  const audit = await store.listCalls(USER, null, 5)
  assert.equal(audit[0].status, 'failed')
  assert.equal(audit[0].error, 'provider_rejected')
})

test('a missing or unreadable credential fails closed', async () => {
  const { store, deps } = setup()
  const connection = await connect(store)
  store.credentials.delete(connection.id)
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'user',
    projectId: null,
  })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'credential_unavailable')

  const wrongKey = setup()
  const other = await connect(wrongKey.store)
  wrongKey.store.credentials.set(other.id, sealSecret('token', 'z'.repeat(40)))
  const refused = await runTool(wrongKey.deps, {
    userId: USER,
    connectionId: other.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'user',
    projectId: null,
  })
  assert.equal(refused.kind, 'refused')
  assert.equal(refused.reason, 'credential_unavailable')
})

test('the credential never reaches the audit row or the result', async () => {
  const { store, deps } = setup(() => ({ status: 200, body: { projects: [{ id: 'p', name: 'n' }] } }))
  const connection = await connect(store)
  await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: { limit: 1 },
    actor: 'user',
    projectId: null,
  })
  const audit = await store.listCalls(USER, null, 5)
  assert.ok(!JSON.stringify(audit).includes(TOKEN))
  assert.ok(!JSON.stringify(await store.credentialEnvelope(connection.id, USER)).includes('eyJ'))
  const envelope = store.credentials.get(connection.id) ?? ''
  assert.ok(!envelope.includes(TOKEN), 'the stored envelope is ciphertext')
})

test('arguments are reduced to the declared ones before anything is stored', async () => {
  const { store, deps } = setup(() => ({ status: 200, body: { id: 'p', name: 'platform-prototype' } }))
  const connection = await connect(store)
  await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.project.read',
    args: { project: 'platform-prototype', token: 'smuggled', shell: 'rm -rf /' },
    actor: 'agent',
    projectId: null,
  })
  const audit = await store.listCalls(USER, null, 5)
  assert.deepEqual(audit[0].args, { project: 'platform-prototype' })
})

test('a probe is claimed once, and a rejected credential marks the connection expired', async () => {
  const { store, deps } = setup(() => ({ status: 401, body: { error: 'invalidToken' } }))
  const connection = await connect(store)
  const first = await probeConnection(deps, connection.id, USER)
  assert.equal(first.ok, false)
  assert.equal(first.reason, 'credential_rejected')
  assert.equal((await store.get(connection.id, USER))?.status, 'expired')

  const again = await probeConnection(deps, connection.id, USER)
  assert.equal(again.reason, 'throttled', 'the window is claimed, a double click cannot probe twice')
})

test('approving after a scope was revoked does not execute', async () => {
  const { store, calls, deps } = setup()
  const connection = await connect(store, { scopes: ['deployments:cancel'] })
  const asked = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.cancel',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
  })
  assert.equal(asked.kind, 'pending')
  await store.update(connection.id, USER, { grantedScopes: [] })
  const outcome = await decideToolCall(deps, {
    userId: USER,
    callId: asked.kind === 'pending' ? asked.call.id : '',
    decision: 'approve',
    approver: { id: '7', login: 'mn625237-cyber' },
  })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'scope_revoked')
  assert.equal(calls.length, 0)
})
