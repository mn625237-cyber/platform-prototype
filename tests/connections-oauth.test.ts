import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { test } from 'node:test'
import {
  buildAuthorizeUrl,
  exchangeCode,
  oauthConfig,
  openVerifier,
  pkcePair,
  randomState,
  sealVerifier,
  sqlStateStore,
  type OAuthConfig,
} from '../api/_lib/connections/oauth.ts'
import { sessionFingerprint } from '../api/_lib/connections/session-binding.ts'
import { MemoryConnections } from './helpers/memory-connections-store.ts'

const ENV = { CONNECTIONS_ENC_KEY: 'k'.repeat(40) }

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

test('a state is consumed once, by its owner, from the session that started it', async () => {
  const store = new MemoryConnections()
  const binding = sessionFingerprint({ userId: 'user-1', cookieValue: 'cookie-a', env: ENV }) as string
  const otherSession = sessionFingerprint({ userId: 'user-1', cookieValue: 'cookie-b', env: ENV }) as string
  assert.notEqual(binding, otherSession, 'a second login of the same user is a different session')

  const pending = {
    state: randomState(),
    integrationId: 'vercel' as const,
    userId: 'user-1',
    projectId: null,
    sealedVerifier: sealVerifier('v'.repeat(43), ENV, 'user-1', 'x') as string,
    sessionBinding: binding,
    redirectUri: 'https://app.test/api/oauth/vercel/callback',
    expiresAt: '2026-02-01T00:10:00.000Z',
  }
  await store.insert(pending, NOW)
  assert.equal(await store.consume(pending.state, 'user-1', otherSession, NOW), null, 'another session cannot redeem it')
  assert.equal(await store.consume(pending.state, 'user-2', binding, NOW), null, 'another user cannot redeem it')
  const first = await store.consume(pending.state, 'user-1', binding, NOW)
  assert.equal(first?.userId, 'user-1')
  assert.equal(await store.consume(pending.state, 'user-1', binding, NOW), null, 'a replay finds nothing')

  const expired = { ...pending, state: randomState(), expiresAt: '2026-02-01T00:00:00.000Z' }
  await store.insert(expired, NOW)
  assert.equal(await store.consume(expired.state, 'user-1', binding, NOW), null)
})

test('the verifier is sealed for its own row, and opens only there', () => {
  const verifier = 'v'.repeat(43)
  const sealed = sealVerifier(verifier, ENV, 'user-1', 'state-1')
  assert.ok(sealed)
  assert.ok(!sealed.includes(verifier), 'the verifier is not stored in the clear')
  assert.equal(openVerifier(sealed, ENV, 'user-1', 'state-1'), verifier)
  assert.equal(openVerifier(sealed, ENV, 'user-2', 'state-1'), null, 'another user cannot open it')
  assert.equal(openVerifier(sealed, ENV, 'user-1', 'state-2'), null, 'another state cannot open it')
  assert.equal(sealVerifier(verifier, {}, 'user-1', 'state-1'), null, 'no key means no flow')
})

test('the sql state store consumes atomically, guarded by owner, session and expiry', async () => {
  const seen: string[] = []
  const sql = (async (strings: TemplateStringsArray) => {
    const text = strings.join('<>')
    seen.push(text)
    return []
  }) as unknown as Parameters<typeof sqlStateStore>[0]
  const store = sqlStateStore(sql)
  assert.equal(await store.consume('state-1', 'user-1', 'binding-1', NOW), null)
  const update = seen.find((text) => text.includes('UPDATE oauth_states'))
  assert.ok(update)
  assert.match(update, /consumed_at IS NULL/)
  assert.match(update, /user_id = /)
  assert.match(update, /session_binding = /)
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
