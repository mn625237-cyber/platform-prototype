import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildAuthorizeUrl,
  buildTokenExchangeBody,
  readOAuthRedirectUri,
  requestHostMatches,
} from '../api/_lib/oauth-config.ts'

const PREVIEW = 'https://platform-prototype-git-test-aut-9685de-mn625237-cybers-projects.vercel.app'
const PROD = 'https://platform-prototype-ten.vercel.app'
const CALLBACK = '/api/auth/callback'

function withRedirect(value: string | undefined, fn: () => void) {
  const previous = process.env.OAUTH_REDIRECT_URI
  if (value === undefined) delete process.env.OAUTH_REDIRECT_URI
  else process.env.OAUTH_REDIRECT_URI = value
  try {
    fn()
  } finally {
    if (previous === undefined) delete process.env.OAUTH_REDIRECT_URI
    else process.env.OAUTH_REDIRECT_URI = previous
  }
}

test('unset OAUTH_REDIRECT_URI keeps the registered-callback behaviour', () => {
  withRedirect(undefined, () => {
    assert.deepEqual(readOAuthRedirectUri(), { ok: true, value: null })
  })
  withRedirect('   ', () => {
    assert.deepEqual(readOAuthRedirectUri(), { ok: true, value: null })
  })
})

test('valid https callback URL is accepted and normalised', () => {
  withRedirect(`${PREVIEW}${CALLBACK}`, () => {
    assert.deepEqual(readOAuthRedirectUri(), { ok: true, value: `${PREVIEW}${CALLBACK}` })
  })
  withRedirect(`${PROD}${CALLBACK}`, () => {
    assert.deepEqual(readOAuthRedirectUri(), { ok: true, value: `${PROD}${CALLBACK}` })
  })
})

test('non-https, wrong path, query, fragment and relative values are rejected', () => {
  const invalid = [
    'http://platform-prototype-ten.vercel.app/api/auth/callback',
    `${PROD}/api/auth/callback/extra`,
    `${PROD}/callback`,
    `${PROD}${CALLBACK}?next=evil`,
    `${PROD}${CALLBACK}#frag`,
    '/api/auth/callback',
    'not a url',
  ]
  for (const value of invalid) {
    withRedirect(value, () => {
      const result = readOAuthRedirectUri()
      assert.equal(result.ok, false, `expected rejection for ${value}`)
      if (!result.ok) assert.ok(result.error.length > 0)
    })
  }
})

test('requestHostMatches only accepts the configured host', () => {
  assert.equal(requestHostMatches(`${PREVIEW}${CALLBACK}`, `${PREVIEW}${CALLBACK}?code=x&state=y`), true)
  assert.equal(requestHostMatches(`${PROD}${CALLBACK}`, `${PREVIEW}${CALLBACK}?code=x`), false)
  assert.equal(requestHostMatches(`${PROD}${CALLBACK}`, `https://platform-prototype-ten.vercel.app.evil.test${CALLBACK}`), false)
  assert.equal(requestHostMatches(`${PROD}${CALLBACK}`, 'https://platform-prototype-ten.vercel.app:8443/api/auth/callback'), false)
  assert.equal(requestHostMatches(`${PROD}${CALLBACK}`, 'not a url'), false)
})

test('authorize URL carries the redirect_uri from the environment only', () => {
  withRedirect(`${PREVIEW}${CALLBACK}`, () => {
    const parsed = readOAuthRedirectUri()
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    const url = new URL(buildAuthorizeUrl({ clientId: 'client-id', state: 'state-value', redirectUri: parsed.value }))
    assert.equal(url.origin, 'https://github.com')
    assert.equal(url.searchParams.get('redirect_uri'), `${PREVIEW}${CALLBACK}`)
    assert.equal(url.searchParams.get('client_id'), 'client-id')
    assert.equal(url.searchParams.get('state'), 'state-value')
    assert.equal(url.searchParams.get('allow_signup'), 'false')
    assert.equal(url.searchParams.get('scope'), 'read:user repo')
  })
})

test('authorize URL omits redirect_uri when the environment is unset', () => {
  withRedirect(undefined, () => {
    const parsed = readOAuthRedirectUri()
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    const url = new URL(buildAuthorizeUrl({ clientId: 'client-id', state: 'state-value', redirectUri: parsed.value }))
    assert.equal(url.searchParams.has('redirect_uri'), false)
  })
})

test('token exchange sends exactly the same redirect_uri as the authorize request', () => {
  withRedirect(`${PREVIEW}${CALLBACK}`, () => {
    const parsed = readOAuthRedirectUri()
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    const authorize = new URL(buildAuthorizeUrl({ clientId: 'c', state: 's', redirectUri: parsed.value }))
    const exchange = buildTokenExchangeBody({
      clientId: 'c',
      clientSecret: 'secret-placeholder',
      code: 'code-value',
      redirectUri: parsed.value,
    })
    assert.equal(exchange.redirect_uri, authorize.searchParams.get('redirect_uri'))
    assert.equal(exchange.code, 'code-value')
  })
})

test('token exchange omits redirect_uri when the environment is unset', () => {
  withRedirect(undefined, () => {
    const parsed = readOAuthRedirectUri()
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    const exchange = buildTokenExchangeBody({
      clientId: 'c',
      clientSecret: 'secret-placeholder',
      code: 'code-value',
      redirectUri: parsed.value,
    })
    assert.equal('redirect_uri' in exchange, false)
  })
})
