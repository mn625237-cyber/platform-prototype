import assert from 'node:assert/strict'
import { test } from 'node:test'
import { credentialAad, sealSecret } from '../api/_lib/connections/crypto.ts'
import {
  APPROVAL_TTL_MS,
  decideToolCall,
  policyVerdict,
  probeConnection,
  runTool,
  writeToolsEnabled,
  type GatewayDeps,
} from '../api/_lib/connections/gateway.ts'
import { MemoryConnections } from './helpers/memory-connections-store.ts'

const KEY = 'k'.repeat(40)
const NOW = new Date('2026-02-01T00:00:00.000Z')
const USER = 'user-1'
const OTHER = 'user-2'
const TOKEN = 'vercel-token-that-must-never-appear-in-audit'
const WRITES_ON = { CONNECTIONS_ENC_KEY: KEY, CONNECTIONS_WRITE_TOOLS: 'on' }
const WRITES_OFF = { CONNECTIONS_ENC_KEY: KEY }

type Call = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }

function setup(
  reply: (url: string) => { status: number; body?: unknown } = () => ({ status: 200, body: {} }),
  env: Record<string, string | undefined> = WRITES_ON,
  clock: { now: Date } = { now: NOW },
) {
  const store = new MemoryConnections()
  const calls: Call[] = []
  const deps: GatewayDeps = {
    store,
    env,
    now: () => clock.now,
    fetch: async (url, init) => {
      calls.push({ url, init })
      const result = reply(url)
      return { status: result.status, json: async () => result.body ?? {} }
    },
  }
  return { store, calls, deps, clock }
}

async function connect(
  store: MemoryConnections,
  input: {
    integrationId?: 'vercel' | 'neon'
    scopes?: string[]
    policy?: 'auto_read' | 'always_ask' | 'deny_writes'
    status?: 'connected' | 'expired' | 'needs_authorization'
    userId?: string
  } = {},
) {
  const userId = input.userId ?? USER
  const connection = await store.upsert({
    userId,
    projectId: null,
    integrationId: input.integrationId ?? 'vercel',
    label: null,
    authKind: 'token',
    grantedScopes: input.scopes ?? ['identity:read', 'deployments:read'],
    accountLabel: null,
    approvalPolicy: input.policy ?? 'auto_read',
    status: input.status ?? 'connected',
    now: NOW.toISOString(),
  })
  await store.saveCredential(
    connection.id,
    userId,
    sealSecret(TOKEN, KEY, credentialAad(userId, connection.id)),
    2,
  )
  return (await store.get(connection.id, userId))!
}

function approveInput(callId: string, fingerprint: string) {
  return {
    userId: USER,
    callId,
    decision: 'approve' as const,
    approver: { id: '7', login: 'mn625237-cyber' },
    fingerprint,
  }
}

test('writes are off unless an operator says otherwise', () => {
  assert.equal(writeToolsEnabled({}), false)
  assert.equal(writeToolsEnabled({ CONNECTIONS_WRITE_TOOLS: 'off' }), false)
  assert.equal(writeToolsEnabled({ CONNECTIONS_WRITE_TOOLS: 'on' }), true)
})

test('a read runs and is recorded as executed, with the provider called once', async () => {
  const { store, calls, deps } = setup(() => ({
    status: 200,
    body: { projects: [{ id: 'prj_1', name: 'platform-prototype' }] },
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
  assert.equal(audit[0].fingerprint.length, 64)
})

test('a credential sealed for another row does not open here', async () => {
  const { store, calls, deps } = setup()
  const first = await connect(store)
  const second = await store.upsert({
    userId: USER,
    projectId: 'project-b',
    integrationId: 'vercel',
    label: null,
    authKind: 'token',
    grantedScopes: ['deployments:read'],
    accountLabel: null,
    approvalPolicy: 'auto_read',
    status: 'connected',
    now: NOW.toISOString(),
  })
  // Copy the envelope across: the binding is authenticated, so it must not open.
  store.credentials.set(second.id, store.credentials.get(first.id) ?? '')
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: second.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'user',
    projectId: null,
  })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'credential_unavailable')
  assert.equal(calls.length, 0, 'nothing is sent with a credential that does not belong here')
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
  assert.equal(calls.length, 0)
})

test('a missing scope or a dead connection refuses before anything is sent', async () => {
  const { store, deps } = setup()
  const connection = await connect(store, { scopes: ['identity:read'] })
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

test('a write is refused and recorded while writes are off', async () => {
  const { store, calls, deps } = setup(undefined, { CONNECTIONS_ENC_KEY: KEY })
  const connection = await connect(store, { scopes: ['deployments:cancel'], policy: 'auto_read' })
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.cancel',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
  })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'write_tools_disabled')
  assert.equal(calls.length, 0)
  const audit = await store.listCalls(USER, null, 5)
  assert.equal(audit[0].status, 'refused')
  assert.equal(audit[0].tool, 'vercel.deployment.cancel')
})

test('with writes on, a write waits for a human and a decision runs it once', async () => {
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
  if (asked.kind !== 'pending') return
  assert.ok(asked.call.expiresAt, 'an approval carries a deadline')
  assert.equal(Date.parse(asked.call.expiresAt as string) - NOW.getTime(), APPROVAL_TTL_MS)

  const first = await decideToolCall(deps, approveInput(asked.call.id, asked.call.fingerprint))
  assert.equal(first.kind, 'executed')
  assert.equal(calls.length, 1)
  const audit = await store.listCalls(USER, null, 10)
  assert.equal(audit[0].decidedBy, 'mn625237-cyber')

  const second = await decideToolCall(deps, approveInput(asked.call.id, asked.call.fingerprint))
  assert.equal(second.kind, 'refused')
  assert.equal(second.reason, 'not_pending')
  assert.equal(calls.length, 1, 'the second approval never reached the provider')
})

test('a decision that presents the wrong fingerprint is refused untouched', async () => {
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
  if (asked.kind !== 'pending') return
  const outcome = await decideToolCall(deps, approveInput(asked.call.id, 'f'.repeat(64)))
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'fingerprint_mismatch')
  assert.equal(calls.length, 0)
  const still = await store.getCall(asked.call.id, USER)
  assert.equal(still?.status, 'pending', 'a bad decision leaves the row as it was')
})

test('an approval that outlived its deadline is expired, not executed', async () => {
  const { store, calls, deps, clock } = setup()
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
  if (asked.kind !== 'pending') return
  clock.now = new Date(NOW.getTime() + APPROVAL_TTL_MS + 1000)
  const outcome = await decideToolCall(deps, approveInput(asked.call.id, asked.call.fingerprint))
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'approval_expired')
  assert.equal(calls.length, 0)
  assert.equal((await store.getCall(asked.call.id, USER))?.status, 'expired')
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
  if (asked.kind !== 'pending') return
  const rejected = await decideToolCall(deps, {
    ...approveInput(asked.call.id, asked.call.fingerprint),
    decision: 'reject',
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
  if (asked.kind !== 'pending') return
  const outcome = await decideToolCall(deps, { ...approveInput(asked.call.id, asked.call.fingerprint), approver: null })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'approval_requires_human')
})

test('an idempotency key recorded once is replayed, never run twice', async () => {
  const { store, calls, deps } = setup(() => ({ status: 200, body: { projects: [] } }))
  const connection = await connect(store)
  const first = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'user',
    projectId: null,
    idempotencyKey: 'k-1',
  })
  assert.equal(first.kind, 'executed')
  const second = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'user',
    projectId: null,
    idempotencyKey: 'k-1',
  })
  assert.equal(second.kind, 'executed')
  assert.equal(second.kind === 'executed' ? second.replay : false, true)
  assert.equal(calls.length, 1, 'the provider saw one request, not two')
  assert.equal((await store.listCalls(USER, null, 10)).length, 1)
})

test('a duplicated write key returns the pending row instead of a second ask', async () => {
  const { store, deps } = setup()
  const connection = await connect(store, { scopes: ['deployments:cancel'] })
  const first = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.cancel',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
    idempotencyKey: 'k-w',
  })
  const second = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.cancel',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
    idempotencyKey: 'k-w',
  })
  assert.equal(first.kind, 'pending')
  assert.equal(second.kind, 'pending')
  const rows = await store.listCalls(USER, null, 10)
  assert.equal(rows.length, 1)
})

test('deny_writes refuses a write before a call is offered for approval', async () => {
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
  assert.deepEqual(policyVerdict('auto_read', 'read'), 'run')
  assert.deepEqual(policyVerdict('auto_read', 'deploy'), 'ask')
  assert.deepEqual(policyVerdict('deny_writes', 'deploy'), 'refuse')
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

  const wrongKey = setup(undefined, { CONNECTIONS_ENC_KEY: 'z'.repeat(40) })
  const other = await connect(wrongKey.store)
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

test('the credential never reaches the audit row or a response', async () => {
  const { store, deps } = setup(() => ({ status: 200, body: { projects: [{ id: 'p', name: 'n' }] } }))
  const connection = await connect(store)
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: { limit: 1 },
    actor: 'user',
    projectId: null,
  })
  const audit = await store.listCalls(USER, null, 5)
  assert.ok(!JSON.stringify(audit).includes(TOKEN))
  assert.ok(!JSON.stringify(outcome).includes(TOKEN))
  assert.match(store.credentials.get(connection.id) ?? '', /^v2\./)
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

test('a probe is audited, names the real account, and marks a rejected credential expired', async () => {
  const ok = setup(() => ({ status: 200, body: { user: { username: 'mn625237-cyber', email: 'x@y.z' } } }))
  const connection = await connect(ok.store, { scopes: ['identity:read'] })
  const first = await probeConnection(ok.deps, connection.id, USER)
  assert.equal(first.ok, true)
  assert.equal(first.account, 'mn625237-cyber')
  assert.ok(first.callId, 'the probe wrote an audit row')
  const audit = await ok.store.listCalls(USER, null, 10)
  assert.equal(audit[0].tool, 'vercel.connection.probe')
  assert.equal(audit[0].status, 'executed')
  assert.equal((await ok.store.get(connection.id, USER))?.status, 'connected')
  assert.equal((await ok.store.get(connection.id, USER))?.accountLabel, 'mn625237-cyber')

  const second = await probeConnection(ok.deps, connection.id, USER)
  assert.equal(second.reason, 'throttled', 'the window is claimed: a double tap probes once')
})

test('a probe that meets 401 expires the connection and records why', async () => {
  const denied = setup(() => ({ status: 401, body: { error: 'invalidToken' } }))
  const connection = await connect(denied.store, { scopes: ['identity:read'] })
  const result = await probeConnection(denied.deps, connection.id, USER)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'credential_rejected')
  assert.equal((await denied.store.get(connection.id, USER))?.status, 'expired')
  const audit = await denied.store.listCalls(USER, null, 5)
  assert.equal(audit[0].status, 'failed')
  assert.equal(audit[0].error, 'unauthorized')
})

test('a probe without a key or without the scope never leaves the server', async () => {
  const noKey = setup(undefined, {})
  const keyed = await connect(noKey.store, { scopes: ['identity:read'] })
  const withoutKey = await probeConnection(noKey.deps, keyed.id, USER)
  assert.equal(withoutKey.ok, false)
  assert.equal(withoutKey.reason, 'credential_unavailable')

  const noScope = setup(undefined, WRITES_ON)
  const connection = await connect(noScope.store, { scopes: ['deployments:read'] })
  const withoutScope = await probeConnection(noScope.deps, connection.id, USER)
  assert.equal(withoutScope.ok, false)
  assert.equal(withoutScope.reason, 'scope_not_granted')
})

test('disconnecting keeps the audit trail and detaches it from the connection', async () => {
  const { store, deps } = setup(() => ({ status: 200, body: { projects: [] } }))
  const connection = await connect(store)
  await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'user',
    projectId: null,
  })
  assert.equal(await store.remove(connection.id, USER), true)
  const audit = await store.listCalls(USER, null, 10)
  assert.equal(audit.length, 1, 'the history outlives the connection')
  assert.equal(audit[0].connectionId, null)
  assert.equal(audit[0].integrationId, 'vercel')
  assert.equal(store.credentials.has(connection.id), false, 'the secret does not outlive it')
})

test('narrowing the policy after the request refuses the approval, and sends nothing', async () => {
  const { store, calls, deps } = setup()
  const connection = await connect(store, { scopes: ['deployments:cancel'], policy: 'auto_read' })
  const asked = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.cancel',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
  })
  assert.equal(asked.kind, 'pending')
  if (asked.kind !== 'pending') return

  // The owner changes their mind while the approval is on screen.
  await store.update(connection.id, USER, { approvalPolicy: 'deny_writes' })

  const outcome = await decideToolCall(deps, approveInput(asked.call.id, asked.call.fingerprint))
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.reason, 'policy_changed_to_deny_writes')
  assert.equal(calls.length, 0, 'the old approval cannot outlive the new policy')
  const row = await store.getCall(asked.call.id, USER)
  assert.equal(row?.status, 'refused')
  assert.equal(row?.error, 'policy_deny_writes')
})

test('a read approved under always_ask still needs its fingerprint, and policy does not block reads', async () => {
  const { store, deps } = setup(() => ({ status: 200, body: { projects: [] } }))
  const connection = await connect(store, { policy: 'always_ask' })
  const asked = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'agent',
    projectId: null,
  })
  assert.equal(asked.kind, 'pending')
  if (asked.kind !== 'pending') return
  await store.update(connection.id, USER, { approvalPolicy: 'deny_writes' })
  const outcome = await decideToolCall(deps, approveInput(asked.call.id, asked.call.fingerprint))
  assert.equal(outcome.kind, 'executed', 'deny_writes blocks writes, not reads')
})

test('the same key for a different operation is a conflict, not a replay', async () => {
  const { store, calls, deps } = setup(() => ({ status: 200, body: { projects: [] } }))
  const connection = await connect(store, { scopes: ['deployments:read'] })
  const first = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: { limit: 5 },
    actor: 'user',
    projectId: null,
    idempotencyKey: 'shared',
  })
  assert.equal(first.kind, 'executed')

  const otherArgs = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: { limit: 50 },
    actor: 'user',
    projectId: null,
    idempotencyKey: 'shared',
  })
  assert.equal(otherArgs.kind, 'refused')
  assert.equal(otherArgs.reason, 'idempotency_key_conflict')

  const otherTool = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployments.list',
    args: {},
    actor: 'user',
    projectId: null,
    idempotencyKey: 'shared',
  })
  assert.equal(otherTool.kind, 'refused')
  assert.equal(otherTool.reason, 'idempotency_key_conflict')

  assert.equal(calls.length, 1, 'neither the second nor the third request reached the provider')
  assert.equal((await store.listCalls(USER, null, 10)).length, 1, 'and neither wrote a row')
})

test('parallel requests with one key run once', async () => {
  const { store, calls, deps } = setup(() => ({ status: 200, body: { projects: [] } }))
  const connection = await connect(store, { scopes: ['deployments:read'] })
  const fire = () =>
    runTool(deps, {
      userId: USER,
      connectionId: connection.id,
      toolId: 'vercel.projects.list',
      args: {},
      actor: 'user',
      projectId: null,
      idempotencyKey: 'race',
    })
  const outcomes = await Promise.all([fire(), fire(), fire(), fire(), fire()])
  const executed = outcomes.filter((outcome) => outcome.kind === 'executed')
  const inFlight = outcomes.filter((outcome) => outcome.kind === 'refused' && outcome.reason === 'idempotency_in_flight')
  assert.equal(executed.length, 1, 'exactly one request runs')
  assert.equal(inFlight.length, 4, 'the losers are told the first run is in flight, not given a wrong answer')
  assert.equal(calls.length, 1, 'the provider saw one request')
  assert.equal((await store.listCalls(USER, null, 10)).length, 1, 'and one row exists')
})

test('a read approved under always_ask still runs while writes are switched off', async () => {
  const { store, calls, deps } = setup(() => ({ status: 200, body: { projects: [{ id: 'prj_1' }] } }), WRITES_OFF)
  const connection = await connect(store, { policy: 'always_ask' })
  const asked = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    actor: 'agent',
    projectId: null,
  })
  assert.equal(asked.kind, 'pending')
  if (asked.kind !== 'pending') return

  const outcome = await decideToolCall(deps, approveInput(asked.call.id, asked.call.fingerprint))
  assert.equal(outcome.kind, 'executed', 'consent for a read is not the write switch')
  assert.equal(calls.filter((call) => call.url.includes('/v10/projects')).length, 1)
  assert.equal((await store.getCall(asked.call.id, USER))?.status, 'executed')
})

test('a write approved while writes are switched off runs nothing at all', async () => {
  const { store, calls, deps } = setup(undefined, WRITES_OFF)
  const connection = await connect(store, { scopes: ['deployments:cancel'], policy: 'always_ask' })
  const asked = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.deployment.cancel',
    args: { deployment: 'dpl_1' },
    actor: 'agent',
    projectId: null,
  })
  assert.equal(asked.kind, 'refused', 'a write is refused at request time while the switch is off')
  if (asked.kind !== 'refused') return
  assert.equal(asked.reason, 'write_tools_disabled')
  assert.equal(calls.length, 0)
  assert.equal((await store.listCalls(USER, null, 10))[0].status, 'refused')
})

test('a tool the server registry does not know is refused, whatever the client calls it', async () => {
  const { store, calls, deps } = setup(undefined, WRITES_ON)
  const connection = await connect(store)
  const outcome = await runTool(deps, {
    userId: USER,
    connectionId: connection.id,
    toolId: 'vercel.projects.nuke',
    args: {},
    actor: 'user',
    projectId: null,
  })
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.reason, 'unknown_tool')
  assert.equal(outcome.call, null, 'nothing is even recorded: there is no scope or risk to record')
  assert.equal(calls.length, 0)
})
