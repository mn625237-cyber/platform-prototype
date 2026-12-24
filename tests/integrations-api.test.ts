import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SESSION_COOKIE, signSession } from '../api/_lib/auth.ts'
import { handleList } from '../api/_lib/routes/integrations.ts'
import { handleVerify } from '../api/_lib/routes/integrations-id-verify.ts'
import { handleActionList, handleActionRequest } from '../api/_lib/routes/integrations-id-actions.ts'
import { handleDecide } from '../api/_lib/routes/integrations-actions-id-decide.ts'
import { handleAudit } from '../api/_lib/routes/integrations-audit.ts'
import { pathParam, type RouteDeps } from '../api/_lib/integrations/route-helpers.ts'
import type { SqlLike } from '../api/_lib/integrations/store.ts'
import type { FetchLike } from '../api/_lib/integrations/verify.ts'

process.env.SESSION_SECRET = 'integration-test-secret-that-is-long-enough'

const NOW = '2026-01-01T00:00:00.000Z'
const USER_UUID = '11111111-1111-4111-8111-111111111111'
const GITHUB_ID = 7

type Row = Record<string, unknown>

/** A recorded fake of the two tables: the routes, the store and the gate all run for real. */
function makeDb() {
  const states: Row[] = []
  const actions: Row[] = []
  let seq = 0

  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('<>')
    if (/FROM integrations ORDER BY id/.test(text)) return states.map((row) => ({ ...row }))
    if (/SELECT status FROM integrations WHERE id/.test(text)) {
      return states.filter((row) => row.id === values[0]).map((row) => ({ status: row.status }))
    }
    if (/FROM integrations WHERE id = <>/.test(text)) {
      return states.filter((row) => row.id === values[0]).map((row) => ({ ...row }))
    }
    if (/INSERT INTO integrations \(id, provider, status, consent, last_probe_at\)/.test(text)) {
      // The probe claim: atomic, and it may create the row the first time.
      // Bound order: id, provider, insert-time, update-time, cutoff.
      const [id, , , now, cutoff] = values as [string, string, string, string, string]
      const existing = states.find((row) => row.id === id)
      if (!existing) {
        states.push({
          id,
          provider: id,
          status: 'disconnected',
          consent: 'none',
          credential_ref: null,
          last_probe_at: now,
          last_probe_ok: null,
          last_detail: null,
          updated_at: now,
        })
        return [{ id }]
      }
      const last = existing.last_probe_at ? Date.parse(String(existing.last_probe_at)) : Number.NaN
      if (Number.isFinite(last) && last > Date.parse(cutoff)) return []
      existing.last_probe_at = now
      return [{ id }]
    }
    if (/INSERT INTO integrations/.test(text)) {
      const [id, provider, status, consent, credentialRef, probeAt, probeOk, probeDetail, updatedAt] = values
      const previous = states.find((item) => item.id === id)
      const row: Row = {
        id,
        provider,
        status,
        consent,
        credential_ref: credentialRef,
        last_probe_at: probeAt ?? previous?.last_probe_at ?? null,
        last_probe_ok: probeOk ?? previous?.last_probe_ok ?? null,
        last_detail: probeDetail ?? previous?.last_detail ?? null,
        updated_at: updatedAt,
      }
      const index = states.findIndex((item) => item.id === id)
      if (index >= 0) states[index] = row
      else states.push(row)
      return []
    }
    if (/INSERT INTO integration_actions/.test(text)) {
      const [integrationId, action, risk, actor, requestedBy, payload] = values
      const row: Row = {
        id: `act-${++seq}`,
        integration_id: integrationId,
        action,
        risk,
        status: 'pending',
        actor,
        requested_by: requestedBy === null ? null : Number(requestedBy) === GITHUB_ID ? USER_UUID : null,
        decided_by: null,
        payload: JSON.parse(String(payload)),
        result: null,
        created_at: NOW,
        decided_at: null,
        executed_at: null,
      }
      actions.push(row)
      return [row]
    }
    if (/UPDATE integration_actions/.test(text) && /decided_at = <>/.test(text)) {
      const [status, decidedBy, at, id] = values
      const row = actions.find((item) => item.id === id && item.status === 'pending')
      if (!row) return []
      row.status = status
      row.decided_by = decidedBy
      row.decided_at = at
      return [row]
    }
    if (/UPDATE integration_actions/.test(text) && /executed_at = <>/.test(text)) {
      const [status, result, at, id] = values
      const row = actions.find((item) => item.id === id && ['pending', 'approved'].includes(String(item.status)))
      if (!row) return []
      row.status = status
      row.result = JSON.parse(String(result))
      row.executed_at = at
      return [row]
    }
    if (/FROM integration_actions WHERE id/.test(text)) {
      return actions.filter((row) => row.id === values[0])
    }
    if (/FROM integration_actions WHERE integration_id/.test(text)) {
      return actions.filter((row) => row.integration_id === values[0])
    }
    if (/FROM integration_actions/.test(text)) return [...actions]
    return []
  }) as SqlLike

  return { sql, states, actions }
}

function deps(options: { env?: Record<string, string | undefined>; fetch?: FetchLike } = {}): RouteDeps {
  const db = makeDb()
  return {
    sql: () => db.sql,
    now: () => new Date(NOW),
    env: options.env ?? {},
    fetch: options.fetch ?? (async () => ({ status: 200 })),
  }
}

async function cookie(): Promise<string> {
  return await signSession({ sub: 7, login: 'mn625237-cyber', gh_token: 'gho_session_token_value' })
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

async function payload(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

test('listing integrations needs a session', async () => {
  const response = await handleList(request('/api/integrations'), deps())
  assert.equal(response.status, 401)
})

test('nothing is reported as connected just because a credential exists', async () => {
  const response = await handleList(request('/api/integrations', { session: await cookie() }), deps())
  assert.equal(response.status, 200)
  const body = await payload(response)
  const integrations = body.integrations as Array<Record<string, unknown>>
  assert.equal(integrations.length, 3)
  for (const item of integrations) {
    assert.notEqual(item.status, 'connected', `${item.id} must not claim a connection it never proved`)
  }
  const vercel = integrations.find((item) => item.id === 'vercel')
  assert.ok(vercel)
  assert.equal(vercel.availability, 'needs_consent')
  assert.equal(vercel.credentialRef, 'VERCEL_READ_TOKEN')
  assert.equal(JSON.stringify(body).includes('gho_session_token_value'), false, 'no session token in the payload')
})

test('verify refuses a foreign origin before it touches the database', async () => {
  const response = await handleVerify(
    request('/api/integrations/vercel/verify', { method: 'POST', origin: false, body: {} }),
    deps(),
  )
  assert.equal(response.status, 400)
  assert.match(String((await payload(response)).error), /origin/i)
})

test('verify needs a session', async () => {
  const response = await handleVerify(request('/api/integrations/vercel/verify', { method: 'POST', body: {} }), deps())
  assert.equal(response.status, 401)
})

test('verify refuses an integration the product does not know', async () => {
  const response = await handleVerify(
    request('/api/integrations/aws/verify', { method: 'POST', session: await cookie(), body: {} }),
    deps(),
  )
  assert.equal(response.status, 404)
})

test('verifying Vercel without a credential records an honest disconnected state', async () => {
  const response = await handleVerify(
    request('/api/integrations/vercel/verify', { method: 'POST', session: await cookie(), body: {} }),
    deps({ env: {} }),
  )
  assert.equal(response.status, 200)
  const integration = (await payload(response)).integration as Record<string, unknown>
  assert.equal(integration.status, 'disconnected')
  assert.equal(integration.reason, 'no_credential')
  assert.equal((integration.lastProbe as Record<string, unknown>).detail, 'credential_missing')
})

test('verifying GitHub with a live session proves the connection', async () => {
  const response = await handleVerify(
    request('/api/integrations/github/verify', { method: 'POST', session: await cookie(), body: {} }),
    deps({ fetch: async () => ({ status: 200 }) }),
  )
  assert.equal(response.status, 200)
  const integration = (await payload(response)).integration as Record<string, unknown>
  assert.equal(integration.status, 'connected')
  assert.equal(integration.reason, 'probe_ok')
})

test('a rejected Vercel token yields failed, never connected', async () => {
  const response = await handleVerify(
    request('/api/integrations/vercel/verify', { method: 'POST', session: await cookie(), body: {} }),
    deps({ env: { VERCEL_READ_TOKEN: 'vercel-read-value-123' }, fetch: async () => ({ status: 403 }) }),
  )
  assert.equal(response.status, 200)
  const integration = (await payload(response)).integration as Record<string, unknown>
  assert.equal(integration.status, 'failed')
  assert.equal((integration.lastProbe as Record<string, unknown>).detail, 'provider_403')
})

test('an action request needs a session and a same origin', async () => {
  const foreignOrigin = await handleActionRequest(
    request('/api/integrations/github/actions', {
      method: 'POST',
      origin: false,
      session: await cookie(),
      body: { scopeId: 'contents:write', risk: 'write' },
    }),
    deps(),
  )
  assert.equal(foreignOrigin.status, 400)
  const noSession = await handleActionRequest(
    request('/api/integrations/github/actions', { method: 'POST', body: { scopeId: 'contents:write', risk: 'write' } }),
    deps(),
  )
  assert.equal(noSession.status, 401)
})

test('an undeclared capability is refused by name', async () => {
  const response = await handleActionRequest(
    request('/api/integrations/vercel/actions', {
      method: 'POST',
      session: await cookie(),
      body: { scopeId: 'promote', risk: 'deploy' },
    }),
    deps(),
  )
  assert.equal(response.status, 400)
  assert.equal((await payload(response)).error, 'scope_not_declared')
})

test('an unknown risk and an oversized payload are refused', async () => {
  const badRisk = await handleActionRequest(
    request('/api/integrations/github/actions', {
      method: 'POST',
      session: await cookie(),
      body: { scopeId: 'contents:write', risk: 'root' },
    }),
    deps(),
  )
  assert.equal(badRisk.status, 400)
  const huge = await handleActionRequest(
    request('/api/integrations/github/actions', {
      method: 'POST',
      session: await cookie(),
      body: { scopeId: 'contents:write', risk: 'write', payload: { text: 'x'.repeat(5000) } },
    }),
    deps(),
  )
  assert.equal(huge.status, 400)
})

test('a write becomes a pending approval, and the log hides the payload', async () => {
  const shared = deps()
  const created = await handleActionRequest(
    request('/api/integrations/github/actions', {
      method: 'POST',
      session: await cookie(),
      body: { scopeId: 'contents:write', risk: 'write', actor: 'agent', payload: { branch: 'feat/x' } },
    }),
    shared,
  )
  assert.equal(created.status, 202)
  const body = await payload(created)
  assert.equal(body.outcome, 'pending')

  const listed = await handleActionList(
    request('/api/integrations/github/actions', { session: await cookie() }),
    shared,
  )
  assert.equal(listed.status, 200)
  const actions = (await payload(listed)).actions as Array<Record<string, unknown>>
  assert.equal(actions.length, 1)
  assert.equal(actions[0].status, 'pending')
  assert.equal(actions[0].actor, 'agent')
  assert.equal(actions[0].requestedBy, USER_UUID, 'the requester is the user row, not the GitHub id')
  assert.equal('payload' in actions[0], false, 'the request payload is not exposed')
})

test('deciding needs a session, a same origin and a known decision', async () => {
  const foreignOrigin = await handleDecide(
    request('/api/integrations/actions/act-1/decide', {
      method: 'POST',
      origin: false,
      session: await cookie(),
      body: { decision: 'approve' },
    }),
    deps(),
  )
  assert.equal(foreignOrigin.status, 400)
  const badDecision = await handleDecide(
    request('/api/integrations/actions/act-1/decide', { method: 'POST', session: await cookie(), body: { decision: 'maybe' } }),
    deps(),
  )
  assert.equal(badDecision.status, 400)
  const unknown = await handleDecide(
    request('/api/integrations/actions/missing/decide', { method: 'POST', session: await cookie(), body: { decision: 'approve' } }),
    deps(),
  )
  assert.equal(unknown.status, 404)
})

test('the audit log needs a session and returns an empty list, not an error', async () => {
  const unauthorizedResponse = await handleAudit(request('/api/integrations/audit'), deps())
  assert.equal(unauthorizedResponse.status, 401)
  const response = await handleAudit(request('/api/integrations/audit?limit=5', { session: await cookie() }), deps())
  assert.equal(response.status, 200)
  assert.deepEqual((await payload(response)).entries, [])
})

test('every mutating route checks the origin, and no route reads the database URL itself', () => {
  const routes = [
    'api/_lib/routes/integrations-id-verify.ts',
    'api/_lib/routes/integrations-id-actions.ts',
    'api/_lib/routes/integrations-actions-id-decide.ts',
  ]
  for (const route of routes) {
    const source = readFileSync(route, 'utf8')
    assert.match(source, /originOkStrict\(req\)/, `${route} must check the origin`)
    assert.equal(/process\.env\.DATABASE_URL/.test(source), false, `${route} must not read DATABASE_URL`)
    assert.equal(/sandbox/i.test(source), false, `${route} must not touch the sandbox`)
  }
  const listRoute = readFileSync('api/_lib/routes/integrations.ts', 'utf8')
  const auditRoute = readFileSync('api/_lib/routes/integrations-audit.ts', 'utf8')
  for (const source of [listRoute, auditRoute]) {
    assert.equal(/process\.env\.DATABASE_URL/.test(source), false)
    assert.match(source, /getSessionFromRequest/)
  }
})

test('a second probe inside the cooldown is refused instead of hammering the provider', async () => {
  const shared = deps({ env: {} })
  const first = await handleVerify(
    request('/api/integrations/vercel/verify', { method: 'POST', session: await cookie(), body: {} }),
    shared,
  )
  assert.equal(first.status, 200)
  const second = await handleVerify(
    request('/api/integrations/vercel/verify', { method: 'POST', session: await cookie(), body: {} }),
    shared,
  )
  assert.equal(second.status, 429)
  const body = await payload(second)
  assert.equal(body.error, 'probe_throttled')
  assert.ok(Number(body.retry_after_seconds) >= 1)
})

test('an oversized body is refused before it is parsed', async () => {
  const response = await handleActionRequest(
    request('/api/integrations/github/actions', {
      method: 'POST',
      session: await cookie(),
      body: { scopeId: 'contents:write', risk: 'write', payload: { text: 'x'.repeat(9000) } },
    }),
    deps(),
  )
  assert.equal(response.status, 413)
  assert.equal((await payload(response)).error, 'payload_too_large')
})

test('a malformed percent-escape in the path is a bad request, not a server error', async () => {
  const response = await handleVerify(
    new Request('https://app.test/api/integrations/%E0%A4%A/verify', {
      method: 'POST',
      headers: { host: 'app.test', origin: 'https://app.test', cookie: `${SESSION_COOKIE}=${await cookie()}` },
      body: '{}',
    }),
    deps(),
  )
  assert.equal(response.status, 400)
})

test('pathParam refuses a broken escape instead of throwing', () => {
  const broken = new Request('https://app.test/api/integrations/%zz/verify', { method: 'POST' })
  assert.equal(pathParam(broken, /\/api\/integrations\/([^/]+)\/verify$/), null)
  const good = new Request('https://app.test/api/integrations/vercel/verify', { method: 'POST' })
  assert.equal(pathParam(good, /\/api\/integrations\/([^/]+)\/verify$/), 'vercel')
})

function streamOf(text: string, chunkSize = 4096): ReadableStream<Uint8Array> {
  const bytes = Buffer.from(text)
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close()
        return
      }
      controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + chunkSize)))
      offset += chunkSize
    },
  })
}

function streamedRequest(path: string, session: string, body: string, declaredLength?: number): Request {
  const headers: Record<string, string> = {
    host: 'app.test',
    origin: 'https://app.test',
    cookie: `${SESSION_COOKIE}=${session}`,
    'content-type': 'application/json',
  }
  if (declaredLength !== undefined) headers['content-length'] = String(declaredLength)
  return new Request(`https://app.test${path}`, {
    method: 'POST',
    headers,
    body: streamOf(body),
    duplex: 'half',
  } as RequestInit & { duplex: 'half' })
}

test('a large body is refused even when no content-length is declared', async () => {
  const body = JSON.stringify({ scopeId: 'contents:write', risk: 'write', payload: { text: 'x'.repeat(200_000) } })
  const response = await handleActionRequest(
    streamedRequest('/api/integrations/github/actions', await cookie(), body),
    deps(),
  )
  assert.equal(response.status, 413)
  assert.equal((await payload(response)).error, 'payload_too_large')
})

test('a large body is refused even when content-length lies about its size', async () => {
  const body = JSON.stringify({ scopeId: 'contents:write', risk: 'write', payload: { text: 'x'.repeat(200_000) } })
  const response = await handleActionRequest(
    streamedRequest('/api/integrations/github/actions', await cookie(), body, 12),
    deps(),
  )
  assert.equal(response.status, 413, 'the declared length is a hint, the bytes are the fact')
})

test('a body just under the cap is still read normally', async () => {
  const body = JSON.stringify({ scopeId: 'deployments:read', risk: 'read', payload: { take: 1 } })
  const response = await handleActionRequest(
    streamedRequest('/api/integrations/vercel/actions', await cookie(), body),
    deps(),
  )
  assert.notEqual(response.status, 413)
})

test('two probes that arrive together: exactly one runs', async () => {
  const shared = deps({ env: {} })
  const session = await cookie()
  const [first, second] = await Promise.all([
    handleVerify(request('/api/integrations/vercel/verify', { method: 'POST', session, body: {} }), shared),
    handleVerify(request('/api/integrations/vercel/verify', { method: 'POST', session, body: {} }), shared),
  ])
  const statuses = [first.status, second.status].sort((a, b) => a - b)
  assert.deepEqual(statuses, [200, 429], 'the claim is atomic: one window, one probe')
})
