import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SignJWT } from 'jose'
import {
  SESSION_TTL_SECONDS,
  getSessionFromRequest,
  parseCookieHeader,
  signSession,
  verifySession,
} from '../api/_lib/auth.ts'

/**
 * Negative cases for the session layer: rotation, the revocation floor, the
 * legacy-cookie migration window, and the difference between encrypted and
 * merely signed.
 */

const CURRENT = 'current-secret-that-is-long-enough-0001'
const RETIRED = 'retired-secret-that-is-long-enough-0002'
const STRANGER = 'stranger-secret-that-is-long-enough-0003'

function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key]
    if (values[key] === undefined) delete process.env[key]
    else process.env[key] = values[key]
  }
  return run().finally(() => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
}

function signingKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret)
}

async function legacyToken(secret: string, issuedAt: number, lifetimeSeconds = 30 * 24 * 3600): Promise<string> {
  return await new SignJWT({ login: 'mn625237-cyber', gh_token: 'gho_legacy_token_value' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('7')
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + lifetimeSeconds)
    .sign(signingKey(secret))
}

test('the cookie is encrypted: the GitHub token is not readable from it', async () => {
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: undefined }, async () => {
    const token = await signSession({ sub: 7, login: 'mn625237-cyber', gh_token: 'gho_secret_in_cookie' })
    assert.equal(token.split('.').length, 5, 'a JWE has five segments')
    assert.equal(token.includes('gho_secret_in_cookie'), false)
    assert.equal(token.includes(Buffer.from('gho_secret_in_cookie').toString('base64url')), false)
    assert.equal(token.includes('mn625237-cyber'), false, 'even the login is inside the ciphertext')
    const payload = await verifySession(token)
    assert.equal(payload?.gh_token, 'gho_secret_in_cookie')
  })
})

test('a token minted with a retired secret still verifies during a rotation', async () => {
  const retiredToken = await withEnv({ SESSION_SECRET: RETIRED, SESSION_SECRET_PREVIOUS: undefined }, async () =>
    signSession({ sub: 7, login: 'mn625237-cyber', gh_token: 'gho_rotating' }),
  )
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: RETIRED }, async () => {
    const payload = await verifySession(retiredToken)
    assert.equal(payload?.gh_token, 'gho_rotating')
  })
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: undefined }, async () => {
    assert.equal(await verifySession(retiredToken), null, 'without the previous secret it is simply rejected')
  })
})

test('a secret nobody configured never verifies anything', async () => {
  const stranger = await withEnv({ SESSION_SECRET: STRANGER, SESSION_SECRET_PREVIOUS: undefined }, async () =>
    signSession({ sub: 7, login: 'mn625237-cyber', gh_token: 'gho_stranger' }),
  )
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: RETIRED }, async () => {
    assert.equal(await verifySession(stranger), null)
  })
})

test('the revocation floor refuses every token issued before it', async () => {
  const token = await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: undefined }, async () =>
    signSession({ sub: 7, login: 'mn625237-cyber', gh_token: 'gho_floor' }),
  )
  const nowSeconds = Math.floor(Date.now() / 1000)
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_NOT_BEFORE: String(nowSeconds + 3600) }, async () => {
    assert.equal(await verifySession(token), null, 'issued before the floor')
  })
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_NOT_BEFORE: String(nowSeconds - 3600) }, async () => {
    assert.equal((await verifySession(token))?.gh_token, 'gho_floor', 'issued after the floor')
  })
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_NOT_BEFORE: 'not-a-number' }, async () => {
    assert.equal((await verifySession(token))?.gh_token, 'gho_floor', 'a broken floor is ignored, not fatal')
  })
})

test('an expired session is refused', async () => {
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: undefined }, async () => {
    const token = await signSession({ sub: 7, login: 'mn625237-cyber', gh_token: 'gho_short' }, { ttlSeconds: -60 })
    assert.equal(await verifySession(token), null)
  })
})

test('a legacy readable cookie migrates only inside one session lifetime', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000)
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: undefined }, async () => {
    const fresh = await legacyToken(CURRENT, nowSeconds - 60)
    const migrated = await verifySession(fresh)
    assert.equal(migrated?.gh_token, 'gho_legacy_token_value')

    const stale = await legacyToken(CURRENT, nowSeconds - (SESSION_TTL_SECONDS + 3600))
    assert.equal(await verifySession(stale), null, 'the migration window is closed by age, not by exp')
  })
})

test('a legacy cookie signed by the wrong key is refused', async () => {
  const nowSeconds = Math.floor(Date.now() / 1000)
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: undefined }, async () => {
    const forged = await legacyToken(STRANGER, nowSeconds - 60)
    assert.equal(await verifySession(forged), null)
  })
})

test('a tampered ciphertext and a truncated token are refused', async () => {
  await withEnv({ SESSION_SECRET: CURRENT, SESSION_SECRET_PREVIOUS: undefined }, async () => {
    const token = await signSession({ sub: 7, login: 'mn625237-cyber', gh_token: 'gho_tamper' })
    const parts = token.split('.')
    const flipped = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA')
    assert.equal(await verifySession([parts[0], parts[1], parts[2], flipped, parts[4]].join('.')), null)
    assert.equal(await verifySession(parts.slice(0, 3).join('.')), null)
    assert.equal(await verifySession('not.a.token'), null)
    assert.equal(await verifySession(''), null)
  })
})

test('a cookie header that is malformed cannot make a request fail', async () => {
  assert.deepEqual(parseCookieHeader(null), {})
  assert.deepEqual(parseCookieHeader(''), {})
  assert.deepEqual(parseCookieHeader('a=1; b'), { a: '1' })
  assert.deepEqual(parseCookieHeader('platform_session=%E0%A4%A'), { platform_session: '%E0%A4%A' })

  await withEnv({ SESSION_SECRET: CURRENT }, async () => {
    const request = new Request('https://app.test/api/integrations', {
      headers: { cookie: 'platform_session=%E0%A4%A; other=1' },
    })
    assert.equal(await getSessionFromRequest(request), null)
  })
})

test('without a configured secret, a session is refused rather than trusted', async () => {
  await withEnv({ SESSION_SECRET: undefined }, async () => {
    assert.equal(await verifySession('anything'), null)
    const request = new Request('https://app.test/api/integrations', { headers: { cookie: 'platform_session=x' } })
    assert.equal(await getSessionFromRequest(request), null)
  })
})
