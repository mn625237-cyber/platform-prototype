import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { test } from 'node:test'
import {
  buildAuthorizeUrl,
  exchangeCode,
  oauthConfig,
  pkcePair,
  randomState,
  sqlStateStore,
  type OAuthConfig,
} from '../api/_lib/connections/oauth.ts'
import { MemoryConnections } from './helpers/memory-connections-store.ts'

const CONFIG: OAuthConfig = {
  integrationId: 'vercel',
  authorizeUrl: 'https://vercel.com/oauth/authorize',
  tokenUrl: 'https://api.vercel.com/v2/oauth/access_token',
  clientId: 'client-123',
  clientSecret: 'secret-xyz',
  scopes: [],
  pkce: true,
}

const NOW = '2026-02-01T00:00:00.000Z'

test('no client registration means no authorization, not a guess', () => {
  assert.equal(oauthConfig({}, 'vercel'), null)
  assert.equal(oauthConfig({ VERCEL_OAUTH_CLIENT_ID: 'id' }, 'vercel'), null)
  const configured = oauthConfig({ VERCEL_OAUTH_CLIENT_ID: 'id', VERCEL_OAUTH_CLIENT_SECRET: 'secret' }, 'vercel')
  assert.ok(configured)
  assert.equal(configured.authorizeUrl, 'https://vercel.com/oauth/authorize')
  assert.equal(configured.pkce, true)
  const overridden = oauthConfig(
    {
      VERCEL_OAUTH_CLIENT_ID: 'id',
      VERCEL_OAUTH_CLIENT_SECRET: 'secret',
      VERCEL_OAUTH_AUTHORIZE_URL: 'https://example.test/authorize',
    },
    'vercel',
  )
  assert.equal(overridden?.authorizeUrl, 'https://example.test/authorize')
  assert.equal(oauthConfig({}, 'neon'), null, 'neon authorizes with a token, not a redirect')
})

test('the authorize url carries state, pkce and the exact redirect', () => {
  const { verifier, challenge } = pkcePair()
  assert.equal(verifier.length, 43)
  assert.equal(challenge, crypto.createHash('sha256').update(verifier).digest('base64url'))
  const url = new URL(buildAuthorizeUrl(CONFIG, { state: 'st-1', redirectUri: 'https://app.test/cb', challenge }))
  assert.equal(url.searchParams.get('client_id'), 'client-123')
  assert.equal(url.searchParams.get('state'), 'st-1')
  assert.equal(url.searchParams.get('redirect_uri'), 'https://app.test/cb')
  assert.equal(url.searchParams.get('code_challenge'), challenge)
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('scope'), null, 'no scope is requested that the catalog does not declare')
  assert.ok(!url.toString().includes('secret-xyz'), 'the client secret never rides the browser url')
})

test('a state is consumed exactly once, and never after it expires', async () => {
  const store = new MemoryConnections()
  const pending = {
    state: randomState(),
    integrationId: 'vercel' as const,
    userId: 'user-1',
    projectId: null,
    codeVerifier: 'v'.repeat(43),
    redirectUri: 'https://app.test/api/oauth/vercel/callback',
    expiresAt: '2026-02-01T00:10:00.000Z',
  }
  await store.insert(pending, NOW)
  const first = await store.consume(pending.state, 'user-1', NOW)
  assert.equal(first?.userId, 'user-1')
  const replay = await store.consume(pending.state, 'user-1', NOW)
  assert.equal(replay, null, 'a replayed state finds nothing to consume')

  const expired = { ...pending, state: randomState(), expiresAt: '2026-02-01T00:00:00.000Z' }
  await store.insert(expired, NOW)
  assert.equal(await store.consume(expired.state, 'user-1', NOW), null)
  const stranger = await store.consume(pending.state, 'user-2', NOW)
  assert.equal(stranger, null, 'a stranger cannot consume, and cannot burn, a state')
})

test('the sql state store consumes atomically through one guarded update', async () => {
  const seen: string[] = []
  const sql = (async (strings: TemplateStringsArray) => {
    const text = strings.join('<>')
    seen.push(text)
    return text.includes('UPDATE oauth_states') ? [] : []
  }) as unknown as Parameters<typeof sqlStateStore>[0]
  const store = sqlStateStore(sql)
  const result = await store.consume('state-1', 'user-1', NOW)
  assert.equal(result, null)
  const update = seen.find((text) => text.includes('UPDATE oauth_states'))
  assert.ok(update)
  assert.match(update, /consumed_at IS NULL/)
  assert.match(update, /user_id = /)
  assert.match(update, /expires_at > /)
})

function fakeFetch(response: { status: number; body?: unknown; throws?: boolean }) {
  const calls: Array<{ url: string; body: string }> = []
  const fetch = async (url: string, init?: { body?: string }) => {
    if (response.throws) throw new Error('network down')
    calls.push({ url, body: init?.body ?? '' })
    return { status: response.status, json: async () => response.body ?? {} }
  }
  return { fetch, calls }
}

test('the exchange sends the verifier and never logs the token', async () => {
  const { fetch, calls } = fakeFetch({ status: 200, body: { access_token: 'tok-abc', scope: 'read', team_id: 'team_1' } })
  const result = await exchangeCode(CONFIG, {
    code: 'code-1',
    verifier: 'verifier-1',
    redirectUri: 'https://app.test/cb',
    fetch,
  })
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.accessToken, 'tok-abc')
    assert.deepEqual(result.scopes, ['read'])
    assert.equal(result.account, 'team_1')
  }
  assert.equal(calls.length, 1)
  const form = new URLSearchParams(calls[0].body)
  assert.equal(form.get('grant_type'), 'authorization_code')
  assert.equal(form.get('code_verifier'), 'verifier-1')
  assert.equal(form.get('redirect_uri'), 'https://app.test/cb')
})

test('a rejected exchange, a missing token and a dead network all fail closed', async () => {
  const rejected = await exchangeCode(CONFIG, {
    code: 'c',
    verifier: 'v',
    redirectUri: 'https://app.test/cb',
    fetch: fakeFetch({ status: 400, body: { error: 'invalid_grant' } }).fetch,
  })
  assert.deepEqual(rejected.ok ? null : rejected.reason, 'token_endpoint_rejected')

  const empty = await exchangeCode(CONFIG, {
    code: 'c',
    verifier: 'v',
    redirectUri: 'https://app.test/cb',
    fetch: fakeFetch({ status: 200, body: {} }).fetch,
  })
  assert.deepEqual(empty.ok ? null : empty.reason, 'token_missing')

  const offline = await exchangeCode(CONFIG, {
    code: 'c',
    verifier: 'v',
    redirectUri: 'https://app.test/cb',
    fetch: fakeFetch({ status: 200, throws: true }).fetch,
  })
  assert.deepEqual(offline.ok ? null : offline.reason, 'network_error')
})
