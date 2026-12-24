import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyIntegration, type FetchLike } from '../api/_lib/integrations/verify.ts'

const now = () => new Date('2026-01-01T00:00:00.000Z')

type Call = { url: string; headers: Record<string, string> }

function recorder(status: number | 'throw'): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = []
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers })
    if (status === 'throw') throw new Error('socket hang up')
    return { status }
  }
  return { fetch, calls }
}

function base(overrides: Partial<Parameters<typeof verifyIntegration>[0]> = {}) {
  return {
    integrationId: 'github',
    consent: 'none' as const,
    sessionToken: null,
    env: {},
    fetch: recorder(200).fetch,
    now,
    ...overrides,
  }
}

test('GitHub with a session token and a 200 is the only path to connected', async () => {
  const { fetch, calls } = recorder(200)
  const outcome = await verifyIntegration(base({ sessionToken: 'gho_test_token_value', fetch }))
  assert.equal(outcome.ok, true)
  assert.ok(outcome.ok)
  assert.equal(outcome.status, 'connected')
  assert.equal(outcome.probe.detail, 'probe_ok')
  assert.equal(outcome.probe.at, '2026-01-01T00:00:00.000Z')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.github.com/user')
  assert.equal(calls[0].headers.authorization, 'Bearer gho_test_token_value')
})

test('a provider rejection is a failure with its status, not a connection', async () => {
  const outcome = await verifyIntegration(base({ sessionToken: 'gho_test_token_value', fetch: recorder(401).fetch }))
  assert.ok(outcome.ok)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.probe.detail, 'provider_401')
})

test('a network error is a failure, never a silent success', async () => {
  const outcome = await verifyIntegration(base({ sessionToken: 'gho_test_token_value', fetch: recorder('throw').fetch }))
  assert.ok(outcome.ok)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.probe.detail, 'network_error')
  assert.equal(outcome.probe.status, null)
})

test('no credential means no request and no connection', async () => {
  const { fetch, calls } = recorder(200)
  const outcome = await verifyIntegration(base({ sessionToken: null, fetch }))
  assert.ok(outcome.ok)
  assert.equal(outcome.status, 'disconnected')
  assert.equal(outcome.probe.detail, 'credential_missing')
  assert.equal(calls.length, 0, 'a missing credential must not produce a call')
})

test('Vercel is disconnected until a read credential exists', async () => {
  const { fetch, calls } = recorder(200)
  const outcome = await verifyIntegration(base({ integrationId: 'vercel', env: {}, fetch }))
  assert.ok(outcome.ok)
  assert.equal(outcome.status, 'disconnected')
  assert.equal(outcome.probe.detail, 'credential_missing')
  assert.equal(calls.length, 0)
})

test('Vercel with a read credential is proven by the read call itself', async () => {
  const { fetch, calls } = recorder(200)
  const outcome = await verifyIntegration(
    base({ integrationId: 'vercel', env: { VERCEL_READ_TOKEN: 'vercel-read-value-123' }, fetch }),
  )
  assert.ok(outcome.ok)
  assert.equal(outcome.status, 'connected')
  assert.equal(calls[0].url, 'https://api.vercel.com/v2/user')
  assert.equal(JSON.stringify(calls[0]).includes('vercel-read-value-123'), true, 'the call carries the credential')
})

test('Vercel 403 stays a failure and never reads as connected', async () => {
  const outcome = await verifyIntegration(
    base({ integrationId: 'vercel', env: { VERCEL_READ_TOKEN: 'vercel-read-value-123' }, fetch: recorder(403).fetch }),
  )
  assert.ok(outcome.ok)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.probe.detail, 'provider_403')
})

test('Neon has no probe yet, so it cannot report connected even with a credential', async () => {
  const outcome = await verifyIntegration(
    base({ integrationId: 'neon', env: { NEON_READONLY_URL: 'postgresql://reader:pass@host/db' } }),
  )
  assert.ok(outcome.ok)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.probe.detail, 'probe_not_implemented')
  assert.notEqual(outcome.status, 'connected')
})

test('an integration the catalog does not know is refused, not defaulted', async () => {
  const outcome = await verifyIntegration(base({ integrationId: 'aws' }))
  assert.equal(outcome.ok, false)
})
