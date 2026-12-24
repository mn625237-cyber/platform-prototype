import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SESSION_COOKIE, signSession } from '../api/_lib/auth.ts'
import { handleConnectionCreate, handleConnectionList } from '../api/_lib/routes/connections.ts'
import { handleConnectionDelete, handleConnectionGet, handleConnectionPatch } from '../api/_lib/routes/connections-id.ts'
import { handleConnectionTest } from '../api/_lib/routes/connections-id-test.ts'
import { handleOAuthStart } from '../api/_lib/routes/oauth-provider-start.ts'
import { handleOAuthCallback } from '../api/_lib/routes/oauth-provider-callback.ts'
import { handleToolRegistry } from '../api/_lib/routes/tools.ts'
import { handleToolRun } from '../api/_lib/routes/tools-run.ts'
import { handleCallList } from '../api/_lib/routes/tools-calls.ts'
import { handleCallDecide } from '../api/_lib/routes/tools-calls-id-decide.ts'
import { credentialAad, sealSecret } from '../api/_lib/connections/crypto.ts'
import type { ConnectionRouteDeps } from '../api/_lib/connections/route-helpers.ts'
import type { SqlLike } from '../api/_lib/connections/types.ts'
import { MemoryConnections } from './helpers/memory-connections-store.ts'

process.env.SESSION_SECRET = 'connections-route-test-secret-long-enough'

const KEY = 'k'.repeat(40)
const TOKEN = 'tok_that_must_not_echo_back'
const NOW = new Date('2026-02-01T00:00:00.000Z')

type Row = Record<string, unknown>

/** Just enough SQL to exercise the oauth_states statements the routes issue. */
function stateSql() {
  const rows = new Map<string, Row>()
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('<>')
    if (text.includes('INSERT INTO oauth_states')) {
      const [state, integration, user, project, sealed, binding, redirect, created, expires] = values as string[]
      rows.set(state, {
        state,
        integration_id: integration,
        user_id: user,
        project_id: project,
        code_verifier_sealed: sealed,
        session_binding: binding,
        redirect_uri: redirect,
        created_at: created,
        expires_at: expires,
        consumed_at: null,
      })
      return []
    }
    if (text.includes('UPDATE oauth_states')) {
      const [now, state, userId, binding] = values as string[]
      const row = rows.get(state)
      if (!row || row.user_id !== userId || row.session_binding !== binding) return []
      if (row.consumed_at || Date.parse(String(row.expires_at)) <= Date.parse(now)) return []
      row.consumed_at = now
      return [{ ...row }]
    }
    return []
  }) as unknown as SqlLike
  return { sql, rows }
}

function providerFetch(log: string[] = []) {
  return async (url: string) => {
    log.push(url)
    if (url.includes('/oauth/access_token')) {
      return { status: 200, json: async () => ({ access_token: TOKEN, scope: '', team_id: 'team_1' }) }
    }
    if (url.includes('/v2/user')) return { status: 200, json: async () => ({ user: { username: 'owner' } }) }
    if (url.includes('/v10/projects')) {
      return { status: 200, json: async () => ({ projects: [{ id: 'prj_1', name: 'platform-prototype' }] }) }
    }
    if (url.includes('/v12/deployments/')) {
      return { status: 200, json: async () => ({ uid: 'dpl_1', readyState: 'CANCELED' }) }
    }
    return { status: 404, json: async () => ({ error: 'not_found' }) }
  }
}

function deps(
  store: MemoryConnections,
  options: { env?: Record<string, string | undefined>; sql?: SqlLike; fetchLog?: string[] } = {},
): ConnectionRouteDeps {
  return {
    sql: () => options.sql ?? (stateSql().sql as SqlLike),
    env: { CONNECTIONS_ENC_KEY: KEY, CONNECTIONS_WRITE_TOOLS: 'on', ...(options.env ?? {}) },
    now: () => NOW,
    fetch: providerFetch(options.fetchLog),
    store,
    userIdFor: async (githubUserId) => (githubUserId === 7 ? 'user-1' : 'user-2'),
  }
}

const sessions = new Map<number, string>()

/** One login session per user id, unless a test asks for a second login on purpose. */
async function cookie(sub = 7): Promise<string> {
  const cached = sessions.get(sub)
  if (cached) return cached
  const issued = await signSession({ sub, login: sub === 7 ? 'owner' : 'intruder', gh_token: 'gho_session_token_value' })
  sessions.set(sub, issued)
  return issued
}

/** A second device: same account, different login session. */
async function newLogin(sub = 7): Promise<string> {
  return await signSession({ sub, login: sub === 7 ? 'owner' : 'intruder', gh_token: 'gho_session_token_value' })
}

function request(
  path: string,
  init: { session?: string; origin?: boolean; method?: string; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = { host: 'app.test' }
  if (init.session) headers.cookie = `${SESSION_COOKIE}=${init.session}`
  if (init.origin !== false) headers.origin = 'https://app.test'
  let body: string | undefined
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(init.body)
    headers['content-length'] = String(Buffer.byteLength(body))
  }
  return new Request(`https://app.test${path}`, { method: init.method ?? 'GET', headers, body })
}

async function payload(response: Response): Promise<Row> {
  return (await response.json()) as Row
}

async function connected(store: MemoryConnections, scopes = ['deployments:read'], userId = 'user-1') {
  const connection = await store.upsert({
    userId,
    projectId: null,
    integrationId: 'vercel',
    label: null,
    authKind: 'token',
    grantedScopes: [...new Set(['identity:read', ...scopes])],
    accountLabel: null,
    approvalPolicy: 'auto_read',
    status: 'connected',
    now: NOW.toISOString(),
  })
  await store.saveCredential(connection.id, userId, sealSecret(TOKEN, KEY, credentialAad(userId, connection.id)))
  return connection
}

test('every connection route needs a session, and a write needs an origin', async () => {
  const store = new MemoryConnections()
  const d = deps(store)
  assert.equal((await handleConnectionList(request('/api/connections'), d)).status, 401)
  assert.equal(
    (await handleConnectionCreate(request('/api/connections', { method: 'POST', body: {} }), d)).status,
    401,
    'no session is no request, whatever the origin says',
  )
  assert.equal(
    (await handleConnectionCreate(
      request('/api/connections', { method: 'POST', session: await cookie(), origin: false, body: {} }),
      d,
    )).status,
    400,
    'a session with a foreign origin is refused',
  )
  assert.equal((await handleToolRegistry(request('/api/tools'), d)).status, 401)
  assert.equal((await handleCallList(request('/api/tools/calls'), d)).status, 401)
})

test('the list reports emptiness and whether encryption exists, and never a credential', async () => {
  const store = new MemoryConnections()
  const withKey = await handleConnectionList(request('/api/connections', { session: await cookie() }), deps(store))
  assert.equal(withKey.status, 200)
  const body = await payload(withKey)
  assert.deepEqual(body.connections, [])
  assert.equal(body.encryptionConfigured, true)
  assert.ok(!JSON.stringify(body).includes(KEY))

  const withoutKey = await handleConnectionList(
    request('/api/connections', { session: await cookie() }),
    deps(store, { env: { CONNECTIONS_ENC_KEY: undefined } }),
  )
  assert.equal((await payload(withoutKey)).encryptionConfigured, false)
})

test('create refuses an unknown provider, github, a missing credential and an undeclared scope', async () => {
  const d = deps(new MemoryConnections())
  const session = await cookie()
  const cases: Array<[Row, number]> = [
    [{ integrationId: 'nope', credential: 'x', scopes: ['a'] }, 400],
    [{ integrationId: 'github', credential: 'x', scopes: ['contents:read'] }, 400],
    [{ integrationId: 'vercel', credential: '', scopes: ['deployments:read'] }, 400],
    [{ integrationId: 'vercel', credential: 'x', scopes: ['deployments:read', 'root:everything'] }, 400],
    [{ integrationId: 'vercel', credential: 'x', scopes: [] }, 400],
  ]
  for (const [body, status] of cases) {
    const response = await handleConnectionCreate(request('/api/connections', { method: 'POST', session, body }), d)
    assert.equal(response.status, status, JSON.stringify(body))
  }
})

test('create stores a ciphertext, probes the provider and answers without the secret', async () => {
  const store = new MemoryConnections()
  const log: string[] = []
  const response = await handleConnectionCreate(
    request('/api/connections', {
      method: 'POST',
      session: await cookie(),
      body: { integrationId: 'vercel', credential: TOKEN, scopes: ['deployments:read'], label: 'فيرسل' },
    }),
    deps(store, { fetchLog: log }),
  )
  assert.equal(response.status, 201)
  const text = await response.text()
  assert.ok(!text.includes(TOKEN), 'the response never carries the credential')
  const body = JSON.parse(text) as Row
  assert.equal((body.connection as Row).status, 'connected')
  assert.equal((body.connection as Row).accountLabel, 'owner')
  assert.equal((body.connection as Row).label, 'فيرسل')
  assert.ok(!JSON.stringify(body).includes('envelope'))
  const connectionId = String((body.connection as Row).id)
  assert.match(store.credentials.get(connectionId) ?? '', /^v2\./)
  assert.ok(log.some((url) => url.includes('/v2/user')))
})

test('create without an encryption key refuses instead of storing a plaintext', async () => {
  const store = new MemoryConnections()
  const response = await handleConnectionCreate(
    request('/api/connections', {
      method: 'POST',
      session: await cookie(),
      body: { integrationId: 'vercel', credential: TOKEN, scopes: ['deployments:read'] },
    }),
    deps(store, { env: { CONNECTIONS_ENC_KEY: undefined } }),
  )
  assert.equal(response.status, 503)
  assert.equal((await payload(response)).error, 'encryption_not_configured')
  assert.equal(store.credentials.size, 0)
})

test('a connection belonging to another user is not found, not forbidden-with-details', async () => {
  const store = new MemoryConnections()
  const other = await connected(store, ['deployments:read'], 'user-2')
  const intruder = await cookie(7)
  const d = deps(store)
  assert.equal((await handleConnectionGet(request(`/api/connections/${other.id}`, { session: intruder }), d)).status, 404)
  const patched = await handleConnectionPatch(
    request(`/api/connections/${other.id}`, { method: 'PATCH', session: intruder, body: { label: 'x' } }),
    d,
  )
  assert.equal(patched.status, 404)
  const deleted = await handleConnectionDelete(
    request(`/api/connections/${other.id}`, { method: 'DELETE', session: intruder }),
    d,
  )
  assert.equal(deleted.status, 404)
})

test('a connection can be read, narrowed, re-policied and disconnected', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['deployments:read', 'deployments:cancel'])
  const session = await cookie()
  const d = deps(store)

  const read = await handleConnectionGet(request(`/api/connections/${connection.id}`, { session }), d)
  assert.equal(read.status, 200)
  const view = await payload(read)
  assert.ok((view.tools as Row[]).length > 0)
  assert.equal((view.tools as Row[]).some((tool) => tool.granted === true), true)

  const narrowed = await handleConnectionPatch(
    request(`/api/connections/${connection.id}`, {
      method: 'PATCH',
      session,
      body: { grantedScopes: ['deployments:read'], approvalPolicy: 'deny_writes' },
    }),
    d,
  )
  assert.equal(narrowed.status, 200)
  const afterNarrow = (await payload(narrowed)).connection as Row
  assert.deepEqual(afterNarrow.grantedScopes, ['deployments:read'])
  assert.equal(afterNarrow.approvalPolicy, 'deny_writes')

  const widened = await handleConnectionPatch(
    request(`/api/connections/${connection.id}`, {
      method: 'PATCH',
      session,
      body: { grantedScopes: ['deployments:read', 'someone:elses:scope'] },
    }),
    d,
  )
  assert.equal(widened.status, 400)

  const revoked = await handleConnectionPatch(
    request(`/api/connections/${connection.id}`, { method: 'PATCH', session, body: { grantedScopes: [] } }),
    d,
  )
  assert.equal(((await payload(revoked)).connection as Row).status, 'needs_authorization')

  const removed = await handleConnectionDelete(
    request(`/api/connections/${connection.id}`, { method: 'DELETE', session }),
    d,
  )
  assert.equal(removed.status, 200)
  assert.equal(store.credentials.has(connection.id), false, 'a disconnect takes the credential with it')
  const again = await handleConnectionDelete(
    request(`/api/connections/${connection.id}`, { method: 'DELETE', session }),
    d,
  )
  assert.equal(again.status, 404)
})

test('a test is throttled once the window is taken', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store)
  const session = await cookie()
  const d = deps(store)
  const first = await handleConnectionTest(
    request(`/api/connections/${connection.id}/test`, { method: 'POST', session }),
    d,
  )
  assert.equal(first.status, 200)
  assert.equal((await payload(first)).ok, true)
  const second = await handleConnectionTest(
    request(`/api/connections/${connection.id}/test`, { method: 'POST', session }),
    d,
  )
  assert.equal(second.status, 429)
})

test('the tool registry marks a tool usable only through a connected grant', async () => {
  const store = new MemoryConnections()
  await connected(store, ['deployments:read'])
  const response = await handleToolRegistry(request('/api/tools', { session: await cookie() }), deps(store))
  assert.equal(response.status, 200)
  const tools = (await payload(response)).tools as Row[]
  const read = tools.find((tool) => tool.id === 'vercel.projects.list')
  const write = tools.find((tool) => tool.id === 'vercel.deployment.cancel')
  assert.equal(read?.usable, true)
  assert.equal(write?.usable, false)
  assert.equal(tools.every((tool) => tool.declared === true), true)
})

test('run executes a read, parks a write, and refuses a policy that forbids it', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['deployments:read', 'deployments:cancel'])
  const session = await cookie()
  const d = deps(store)

  const read = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.projects.list', args: { limit: 1 }, actor: 'agent' },
    }),
    d,
  )
  assert.equal(read.status, 200)
  assert.equal((await payload(read)).status, 'executed')

  const write = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.deployment.cancel', args: { deployment: 'dpl_1' } },
    }),
    d,
  )
  assert.equal(write.status, 202)
  assert.equal((await payload(write)).status, 'pending_approval')

  await store.update(connection.id, 'user-1', { approvalPolicy: 'deny_writes' })
  const refused = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.deployment.cancel', args: { deployment: 'dpl_1' } },
    }),
    d,
  )
  assert.equal(refused.status, 403)
  assert.equal((await payload(refused)).reason, 'policy_blocks_writes')

  const unknownTool = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.root.everything', args: {} },
    }),
    d,
  )
  assert.equal(unknownTool.status, 409)

  const unknownConnection = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: 'nope', toolId: 'vercel.projects.list', args: {} },
    }),
    d,
  )
  assert.equal(unknownConnection.status, 404)
})

test('a decision is made once, by the session, and audited with its author', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['deployments:cancel'])
  const session = await cookie()
  const d = deps(store)
  const asked = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.deployment.cancel', args: { deployment: 'dpl_1' } },
    }),
    d,
  )
  assert.equal(asked.status, 202)
  const pending = (await payload(asked)).call as Row
  const callId = String(pending.id)
  const fingerprint = String(pending.fingerprint)
  assert.equal(fingerprint.length, 64)

  const noPrint = await handleCallDecide(
    request(`/api/tools/calls/${callId}/decide`, { method: 'POST', session, body: { decision: 'approve' } }),
    d,
  )
  assert.equal(noPrint.status, 400, 'an approval without the fingerprint of the operation is refused')
  assert.equal((await payload(noPrint)).error, 'fingerprint_required')

  const wrongPrint = await handleCallDecide(
    request(`/api/tools/calls/${callId}/decide`, {
      method: 'POST',
      session,
      body: { decision: 'approve', fingerprint: 'f'.repeat(64) },
    }),
    d,
  )
  assert.equal(wrongPrint.status, 400)
  assert.equal((await payload(wrongPrint)).reason, 'fingerprint_mismatch')

  const approved = await handleCallDecide(
    request(`/api/tools/calls/${callId}/decide`, { method: 'POST', session, body: { decision: 'approve', fingerprint } }),
    d,
  )
  assert.equal(approved.status, 200)
  const body = await payload(approved)
  assert.equal(body.status, 'executed')
  assert.equal((body.call as Row).decidedBy, 'owner')

  const twice = await handleCallDecide(
    request(`/api/tools/calls/${callId}/decide`, { method: 'POST', session, body: { decision: 'approve', fingerprint } }),
    d,
  )
  assert.equal(twice.status, 409)
  assert.equal((await payload(twice)).reason, 'not_pending')

  const bad = await handleCallDecide(
    request(`/api/tools/calls/${callId}/decide`, { method: 'POST', session, body: { decision: 'maybe', fingerprint } }),
    d,
  )
  assert.equal(bad.status, 400)
})

test('the audit list is bounded and never leaks a credential', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store)
  const session = await cookie()
  const d = deps(store)
  await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.projects.list', args: {} },
    }),
    d,
  )
  const response = await handleCallList(request('/api/tools/calls?limit=9999', { session }), d)
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.ok(!text.includes(TOKEN))
  assert.equal((JSON.parse(text) as Row).calls instanceof Array, true)
})

test('oauth start explains exactly what is missing instead of redirecting nowhere', async () => {
  const store = new MemoryConnections()
  const response = await handleOAuthStart(
    request('/api/oauth/vercel/start', { method: 'POST', session: await cookie() }),
    deps(store, { env: { VERCEL_OAUTH_CLIENT_ID: undefined, VERCEL_OAUTH_CLIENT_SECRET: undefined } }),
  )
  assert.equal(response.status, 503)
  const body = await payload(response)
  assert.equal(body.error, 'oauth_not_configured')
  assert.deepEqual(body.needs, ['VERCEL_OAUTH_CLIENT_ID', 'VERCEL_OAUTH_CLIENT_SECRET'])
})

test('a configured public origin beats a forged host header', async () => {
  const store = new MemoryConnections()
  const { sql } = stateSql()
  const response = await handleOAuthStart(
    request('/api/oauth/vercel/start', { method: 'POST', session: await cookie() }),
    deps(store, {
      sql,
      env: {
        VERCEL_OAUTH_CLIENT_ID: 'id',
        VERCEL_OAUTH_CLIENT_SECRET: 'client_secret_value',
        APP_ORIGIN: 'https://app.example/',
      },
    }),
  )
  assert.equal(response.status, 200)
  const url = new URL(String((await payload(response)).authorize_url))
  assert.equal(url.searchParams.get('redirect_uri'), 'https://app.example/api/oauth/vercel/callback')
})

test('oauth start builds a pkce url and remembers exactly one state', async () => {
  const store = new MemoryConnections()
  const { sql, rows } = stateSql()
  const response = await handleOAuthStart(
    request('/api/oauth/vercel/start', { method: 'POST', session: await cookie() }),
    deps(store, {
      sql,
      env: { VERCEL_OAUTH_CLIENT_ID: 'id', VERCEL_OAUTH_CLIENT_SECRET: 'client_secret_value' },
    }),
  )
  assert.equal(response.status, 200)
  const url = new URL(String((await payload(response)).authorize_url))
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.ok(url.searchParams.get('code_challenge'))
  assert.equal(rows.size, 1)
  const stored = [...rows.values()][0]
  assert.equal(stored.user_id, 'user-1')
  assert.match(String(stored.code_verifier_sealed), /^v2\./, 'the verifier is sealed, not stored in the clear')
  assert.ok(String(stored.session_binding).length > 10, 'the state is bound to the login session')
})

test('a replayed callback is refused, and a callback from another session is refused', async () => {
  const store = new MemoryConnections()
  const { sql, rows } = stateSql()
  const d = deps(store, {
    sql,
    env: { VERCEL_OAUTH_CLIENT_ID: 'id', VERCEL_OAUTH_CLIENT_SECRET: 'client_secret_value' },
  })
  const started = await handleOAuthStart(
    request('/api/oauth/vercel/start', { method: 'POST', session: await cookie() }),
    d,
  )
  const state = new URL(String((await payload(started)).authorize_url)).searchParams.get('state') as string

  const sameAccountOtherLogin = await handleOAuthCallback(
    request(`/api/oauth/vercel/callback?code=c&state=${state}`, { session: await newLogin(7) }),
    d,
  )
  assert.equal(sameAccountOtherLogin.status, 302)
  assert.match(
    String(sameAccountOtherLogin.headers.get('location')),
    /result=state_replayed_or_expired/,
    'the same account from another session cannot redeem it',
  )

  const stolen = await handleOAuthCallback(
    request(`/api/oauth/vercel/callback?code=c&state=${state}`, { session: await cookie(8) }),
    d,
  )
  assert.equal(stolen.status, 302)
  // The consume is owner bound, so a stranger matches no row at all.
  assert.match(String(stolen.headers.get('location')), /result=state_replayed_or_expired/)
  assert.equal(rows.get(state)?.consumed_at, null, 'a stranger cannot burn the state the owner still needs')

  const first = await handleOAuthCallback(
    request(`/api/oauth/vercel/callback?code=c&state=${state}`, { session: await cookie() }),
    d,
  )
  assert.equal(first.status, 302)
  assert.match(String(first.headers.get('location')), /result=connected/)

  const replay = await handleOAuthCallback(
    request(`/api/oauth/vercel/callback?code=c&state=${state}`, { session: await cookie() }),
    d,
  )
  assert.match(String(replay.headers.get('location')), /result=state_replayed_or_expired/)
  const connection = (await store.list('user-1', null))[0]
  assert.equal(connection.authKind, 'oauth')
  assert.equal(connection.status, 'connected')
  assert.match(store.credentials.get(connection.id) ?? '', /^v2\./)
})

test('the run route answers 409 when one key is reused for another operation', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['deployments:read'])
  const log: string[] = []
  const d = deps(store, { fetchLog: log })
  const session = await cookie()
  const first = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.projects.list', args: { limit: 5 }, idempotencyKey: 'k' },
    }),
    d,
  )
  assert.equal(first.status, 200)
  const reused = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.projects.list', args: { limit: 50 }, idempotencyKey: 'k' },
    }),
    d,
  )
  assert.equal(reused.status, 409)
  assert.equal((await payload(reused)).reason, 'idempotency_key_conflict')
  assert.equal(log.filter((url) => url.includes('/v10/projects')).length, 1)
})

test('the decide route refuses an approval after the policy was narrowed', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['deployments:cancel'])
  const log: string[] = []
  const d = deps(store, { fetchLog: log })
  const session = await cookie()
  const asked = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.deployment.cancel', args: { deployment: 'dpl_1' } },
    }),
    d,
  )
  assert.equal(asked.status, 202)
  const pending = (await payload(asked)).call as Row
  await store.update(connection.id, 'user-1', { approvalPolicy: 'deny_writes' })

  const decided = await handleCallDecide(
    request(`/api/tools/calls/${String(pending.id)}/decide`, {
      method: 'POST',
      session,
      body: { decision: 'approve', fingerprint: String(pending.fingerprint) },
    }),
    d,
  )
  assert.equal(decided.status, 409)
  assert.equal((await payload(decided)).reason, 'policy_changed_to_deny_writes')
  assert.equal(log.filter((url) => url.includes('/v12/deployments/')).length, 0)
})
/** A connection that approves everything by hand, so the test proves consent, not defaults. */
async function connectedAsking(store: MemoryConnections, scopes = ['deployments:read', 'deployments:cancel']) {
  const connection = await connected(store, scopes)
  return (await store.update(connection.id, 'user-1', { approvalPolicy: 'always_ask' })) ?? connection
}

test('a read approved under always_ask runs once through the routes while writes are switched off', async () => {
  const store = new MemoryConnections()
  const log: string[] = []
  const d = deps(store, { env: { CONNECTIONS_WRITE_TOOLS: undefined }, fetchLog: log })
  const connection = await connectedAsking(store)
  const session = await cookie()

  const asked = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.projects.list', args: { limit: 5 } },
    }),
    d,
  )
  assert.equal(asked.status, 202, 'a read under always_ask waits for a human, not for the write switch')
  const pending = await payload(asked)
  const call = pending.call as Row

  const decided = await handleCallDecide(
    request(`/api/tools/calls/${String(call.id)}/decide`, {
      method: 'POST',
      session,
      body: { decision: 'approve', fingerprint: call.fingerprint },
    }),
    d,
  )
  assert.equal(decided.status, 200)
  assert.equal((await payload(decided)).status, 'executed')
  assert.equal(log.filter((url) => url.includes('/v10/projects')).length, 1, 'the provider was called exactly once')
})

test('a write under always_ask is refused while writes are switched off, with no provider call', async () => {
  const store = new MemoryConnections()
  const log: string[] = []
  const d = deps(store, { env: { CONNECTIONS_WRITE_TOOLS: undefined }, fetchLog: log })
  const connection = await connectedAsking(store)
  const session = await cookie()

  const refused = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session,
      body: { connectionId: connection.id, toolId: 'vercel.deployment.cancel', args: { deployment: 'dpl_1' } },
    }),
    d,
  )
  assert.equal(refused.status, 403)
  const body = await payload(refused)
  assert.equal(body.status, 'refused')
  assert.equal(body.reason, 'write_tools_disabled')
  assert.equal((body.call as Row).status, 'refused', 'the refusal is recorded, not swallowed')
  assert.equal(log.filter((url) => url.includes('/v12/deployments/')).length, 0, 'no write request left the server')
})
test('the probe route answers with the real account and the audit row it wrote', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['identity:read'])
  const log: string[] = []
  const session = await cookie()
  const response = await handleConnectionTest(
    request(`/api/connections/${connection.id}/test`, { method: 'POST', session }),
    deps(store, { fetchLog: log }),
  )
  assert.equal(response.status, 200)
  const body = (await payload(response)) as Row
  assert.equal(body.ok, true)
  assert.equal(body.account, 'owner')
  assert.equal(body.audit_recorded, true)
  assert.ok(String(body.call_id).length > 0)
  assert.equal(log.filter((url) => url.includes('/v2/user')).length, 1)

  const audit = await store.listCalls('user-1', null, 5)
  assert.equal(audit[0].id, String(body.call_id))
  assert.equal(audit[0].tool, 'vercel.connection.probe')
  assert.equal(audit[0].status, 'executed')
  assert.equal((body.connection as Row).accountLabel, 'owner')
  assert.equal((body.connection as Row).status, 'connected')
})

test('the probe route reports a rejected credential and marks the connection expired', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['identity:read'])
  const d = deps(store)
  d.fetch = async () => ({ status: 401, json: async () => ({ error: 'invalidToken' }) })
  const response = await handleConnectionTest(
    request(`/api/connections/${connection.id}/test`, { method: 'POST', session: await cookie() }),
    d,
  )
  const body = (await payload(response)) as Row
  assert.equal(body.ok, false)
  assert.equal(body.reason, 'credential_rejected')
  assert.equal((body.connection as Row).status, 'expired')
  const audit = await store.listCalls('user-1', null, 5)
  assert.equal(audit[0].status, 'failed')
  assert.equal(audit[0].error, 'unauthorized')
})

test('the probe route refuses without the identity scope, and nothing reaches the provider', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['deployments:read'])
  // The helper always adds identity:read; remove it to model a narrowed grant.
  await store.update(connection.id, 'user-1', { grantedScopes: ['deployments:read'] })
  const log: string[] = []
  const response = await handleConnectionTest(
    request(`/api/connections/${connection.id}/test`, { method: 'POST', session: await cookie() }),
    deps(store, { fetchLog: log }),
  )
  assert.equal(response.status, 403)
  assert.equal(((await payload(response)) as Row).reason, 'scope_not_granted')
  assert.equal(log.length, 0)
})

test('the run route replays an idempotency key instead of calling the provider twice', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['deployments:read'])
  const log: string[] = []
  const d = deps(store, { fetchLog: log })
  const session = await cookie()
  const body = {
    connectionId: connection.id,
    toolId: 'vercel.projects.list',
    args: {},
    idempotencyKey: 'run-1',
  }
  const first = await handleToolRun(request('/api/tools/run', { method: 'POST', session, body }), d)
  const second = await handleToolRun(request('/api/tools/run', { method: 'POST', session, body }), d)
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal((await payload(first)).replay, false)
  assert.equal((await payload(second)).replay, true)
  assert.equal(log.filter((url) => url.includes('/v10/projects')).length, 1)
})

test('the run route refuses a write while writes are off, and says so', async () => {
  const store = new MemoryConnections()
  const connection = await connected(store, ['deployments:cancel'])
  const log: string[] = []
  const response = await handleToolRun(
    request('/api/tools/run', {
      method: 'POST',
      session: await cookie(),
      body: { connectionId: connection.id, toolId: 'vercel.deployment.cancel', args: { deployment: 'dpl_1' } },
    }),
    deps(store, { fetchLog: log, env: { CONNECTIONS_WRITE_TOOLS: '' } }),
  )
  assert.equal(response.status, 403)
  assert.equal((await payload(response)).reason, 'write_tools_disabled')
  assert.equal(log.length, 0)
  assert.equal((await store.listCalls('user-1', null, 5))[0].status, 'refused')
})
