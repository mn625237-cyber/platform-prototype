import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SignJWT } from 'jose'
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  buildSessionCookie,
  buildLogoutCookie,
  parseCookieHeader,
  readSession,
  signSession,
  verifySession,
} from '../api/_lib/auth.ts'

const SECRET = 'unit-test-session-secret-0123456789abcdef'
const OTHER = 'unit-test-other-secret-0123456789abcdefgh'
const OLD = 'unit-test-retired-secret-0123456789abcde'
const TOKEN = 'gho_unitfixture0123456789abcdefghij'

process.env.SESSION_SECRET = SECRET
delete process.env.SESSION_SECRET_PREVIOUS
delete process.env.SESSION_NOT_BEFORE

function restore(key: 'SESSION_SECRET' | 'SESSION_SECRET_PREVIOUS' | 'SESSION_NOT_BEFORE', value?: string): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

async function legacyToken(payload = { sub: '5', login: 'octo', gh_token: TOKEN }): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(payload.sub)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(SECRET))
}

test('the session cookie no longer contains a readable GitHub token', async () => {
  const jwt = await signSession({ sub: 42, login: 'octocat', gh_token: TOKEN })
  const segments = jwt.split('.')
  assert.equal(segments.length, 5, 'a JWE, not a JWS')
  const decoded = Buffer.from(segments.slice(0, 4).join('.'), 'base64url').toString('binary')
  assert.equal(jwt.includes(TOKEN), false)
  assert.equal(decoded.includes(TOKEN), false)
  assert.equal(decoded.includes('gh_token'), false)
  // The header announces encryption, not just a signature.
  const header = JSON.parse(Buffer.from(segments[0], 'base64url').toString('utf8'))
  assert.equal(header.enc, 'A256GCM')
  assert.equal(header.alg, 'dir')
})

test('an encrypted session round-trips', async () => {
  const session = await verifySession(await signSession({ sub: 7, login: 'octocat', gh_token: TOKEN }))
  assert.deepEqual(session, { sub: 7, login: 'octocat', gh_token: TOKEN })
})

test('a session expires', async () => {
  const expired = await signSession({ sub: 1, login: 'octocat', gh_token: TOKEN }, { ttlSeconds: -5 })
  assert.equal(await verifySession(expired), null)
})

test('tampering and a foreign key are both rejected', async () => {
  const jwt = await signSession({ sub: 1, login: 'octocat', gh_token: TOKEN })
  const parts = jwt.split('.')
  const tampered = [parts[0], parts[1], parts[2], `${parts[3]}x`, parts[4]].join('.')
  assert.equal(await verifySession(tampered), null)
  assert.equal(await verifySession('not-a-token'), null)
  assert.equal(await verifySession(''), null)

  const previous = process.env.SESSION_SECRET
  process.env.SESSION_SECRET = OTHER
  try {
    assert.equal(await verifySession(jwt), null, 'a different secret cannot decrypt')
  } finally {
    process.env.SESSION_SECRET = previous
  }
})

test('a retired secret is accepted only while it is configured', async () => {
  const previous = process.env.SESSION_SECRET
  process.env.SESSION_SECRET = OLD
  const jwt = await signSession({ sub: 3, login: 'octocat', gh_token: TOKEN })
  process.env.SESSION_SECRET = SECRET
  try {
    assert.equal(await verifySession(jwt), null, 'rotation alone ends the session')
    process.env.SESSION_SECRET_PREVIOUS = OLD
    assert.equal((await verifySession(jwt))?.sub, 3, 'grace window while retiring the key')
  } finally {
    restore('SESSION_SECRET_PREVIOUS')
    process.env.SESSION_SECRET = previous
  }
})

test('SESSION_NOT_BEFORE revokes every older session without a database', async () => {
  const jwt = await signSession({ sub: 9, login: 'octocat', gh_token: TOKEN })
  process.env.SESSION_NOT_BEFORE = String(Math.floor(Date.now() / 1000) + 60)
  try {
    assert.equal(await verifySession(jwt), null)
  } finally {
    restore('SESSION_NOT_BEFORE')
  }
  assert.equal((await verifySession(jwt))?.sub, 9)
})

test('a wrong issuer or audience is rejected', async () => {
  const jwt = await signSession({ sub: 4, login: 'octocat', gh_token: TOKEN })
  assert.ok(await verifySession(jwt))
  // The ciphertext is authentic, so only claim checks can fail here: simulate by
  // signing a JWE with a foreign audience using the same key material.
  const { EncryptJWT } = await import('jose')
  const crypto = await import('node:crypto')
  const key = new Uint8Array(crypto.createHash('sha256').update(SECRET).digest())
  const now = Math.floor(Date.now() / 1000)
  const foreign = await new EncryptJWT({ login: 'x', gh_token: TOKEN })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setSubject('1')
    .setIssuer('platform-prototype')
    .setAudience('someone-else')
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .encrypt(key)
  assert.equal(await verifySession(foreign), null)
})

test('a legacy signed cookie still works and is upgraded in place', async () => {
  const legacy = await legacyToken()
  assert.equal((await verifySession(legacy))?.gh_token, TOKEN)

  const req = new Request('https://app.test/api/auth/me', {
    headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(legacy)}` },
  })
  const { session, refreshedCookie } = await readSession(req)
  assert.equal(session?.gh_token, TOKEN)
  assert.ok(refreshedCookie)
  const upgraded = parseCookieHeader(refreshedCookie)[SESSION_COOKIE]
  assert.equal(upgraded.split('.').length, 5, 'the replacement is encrypted')
  assert.equal(upgraded.includes(TOKEN), false)
  assert.equal((await verifySession(upgraded))?.gh_token, TOKEN)
})

test('an encrypted cookie is not re-issued on every request', async () => {
  const jwt = await signSession({ sub: 8, login: 'octocat', gh_token: TOKEN })
  const req = new Request('https://app.test/api/auth/me', {
    headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(jwt)}` },
  })
  const { session, refreshedCookie } = await readSession(req)
  assert.equal(session?.sub, 8)
  assert.equal(refreshedCookie, null)
})

test('a legacy cookie can be revoked with SESSION_NOT_BEFORE too', async () => {
  const legacy = await legacyToken()
  process.env.SESSION_NOT_BEFORE = String(Math.floor(Date.now() / 1000) + 60)
  try {
    assert.equal(await verifySession(legacy), null)
  } finally {
    restore('SESSION_NOT_BEFORE')
  }
})

test('the cookie carries the shortened lifetime and the same flags', async () => {
  const cookie = buildSessionCookie('x')
  assert.match(cookie, new RegExp(`Max-Age=${SESSION_TTL_SECONDS}`))
  assert.equal(SESSION_TTL_SECONDS, 7 * 24 * 60 * 60)
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /Secure/)
  assert.match(cookie, /SameSite=Lax/)
  assert.match(cookie, /Path=\//)
})

test('a copied cookie is still a working session: encryption is not theft prevention', async () => {
  // The point of this test is honesty, not comfort: JWE hides the token from the
  // client, but whoever copies the cookie value is the user until it expires or is
  // revoked. Two properties are what actually limit a stolen cookie.
  const jwt = await signSession({ sub: 11, login: 'octocat', gh_token: TOKEN })
  assert.equal((await verifySession(jwt))?.sub, 11)
  assert.equal((await verifySession(jwt))?.sub, 11, 'replay within the lifetime is accepted by design')

  process.env.SESSION_NOT_BEFORE = String(Math.floor(Date.now() / 1000) + 60)
  try {
    assert.equal(await verifySession(jwt), null, 'revocation makes every copy useless at once')
  } finally {
    restore('SESSION_NOT_BEFORE')
  }
  assert.equal(SESSION_TTL_SECONDS <= 7 * 24 * 60 * 60, true, 'the exposure window is bounded')
})

test('each session carries a unique jti', async () => {
  const first = await signSession({ sub: 12, login: 'octocat', gh_token: TOKEN })
  const second = await signSession({ sub: 12, login: 'octocat', gh_token: TOKEN })
  assert.notEqual(first, second, 'the ciphertext differs per issue')
  // Both are valid independently: no server-side state is consulted yet.
  assert.equal((await verifySession(first))?.sub, 12)
  assert.equal((await verifySession(second))?.sub, 12)
})

test('every auth route is wired to the encrypted session', () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8')
  const callback = read('../api/_lib/routes/auth-callback.ts')
  const me = read('../api/_lib/routes/auth-me.ts')
  const logout = read('../api/_lib/routes/auth-logout.ts')

  assert.match(callback, /signSession\(/, 'login issues the session')
  assert.match(callback, /buildSessionCookie\(/)
  assert.match(me, /readSession\(/, 'the read path upgrades a legacy cookie')
  assert.match(me, /set-cookie/)
  assert.match(logout, /buildLogoutCookie\(/)
  assert.match(buildLogoutCookie(), /Max-Age=0/, 'logout clears the cookie')
  // Nothing may read the raw payload without verifying the signature/encryption.
  for (const [name, source] of Object.entries({ callback, me, logout })) {
    assert.equal(source.includes('jwtDecode'), false, name)
  }
})

/** A legacy cookie minted `ageDays` ago with the original 30-day lifetime. */
async function legacyTokenAged(ageDays: number, secret = SECRET): Promise<string> {
  const issued = Math.floor(Date.now() / 1000) - Math.round(ageDays * 24 * 60 * 60)
  return await new SignJWT({ sub: '5', login: 'octo', gh_token: TOKEN })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('5')
    .setIssuedAt(issued)
    .setExpirationTime(issued + 30 * 24 * 60 * 60)
    .sign(new TextEncoder().encode(secret))
}

test('a readable legacy cookie stops working after one session lifetime', async () => {
  // The old lifetime was 30 days, so `exp` alone would keep a readable credential
  // alive for a month after this deploy. The age bound is what ends it.
  const fresh = await legacyTokenAged(2)
  assert.equal((await verifySession(fresh))?.gh_token, TOKEN, 'a recent cookie still migrates')

  const stale = await legacyTokenAged(10)
  assert.equal(await verifySession(stale), null, 'a 10-day-old readable cookie is refused')

  const ancient = await legacyTokenAged(29)
  assert.equal(await verifySession(ancient), null)
})

test('the age bound applies to a legacy cookie signed with the retired secret too', async () => {
  process.env.SESSION_SECRET_PREVIOUS = OLD
  try {
    assert.equal((await verifySession(await legacyTokenAged(1, OLD)))?.login, 'octo')
    assert.equal(await verifySession(await legacyTokenAged(12, OLD)), null)
  } finally {
    delete process.env.SESSION_SECRET_PREVIOUS
  }
})

test('an encrypted session lives exactly one week and is not extra-bounded', async () => {
  const jwt = await signSession({ sub: 7, login: 'octo', gh_token: TOKEN })
  const sixDays = await signSession({ sub: 7, login: 'octo', gh_token: TOKEN }, { ttlSeconds: 6 * 24 * 60 * 60 })
  assert.equal((await verifySession(sixDays))?.sub, 7)
  assert.equal((await verifySession(jwt))?.sub, 7)
  assert.equal(SESSION_TTL_SECONDS, 7 * 24 * 60 * 60)
  // The bound is a week, so a token minted with a longer life is still rejected
  // by the legacy age rule but a JWE's own `exp` is what governs it.
  const longLived = await signSession({ sub: 7, login: 'octo', gh_token: TOKEN }, { ttlSeconds: 30 * 24 * 60 * 60 })
  assert.equal((await verifySession(longLived))?.sub, 7, 'a JWE is governed by its exp, not by token age')
})

test('SESSION_NOT_BEFORE is disabled by a value that is not a positive number', async () => {
  const legacy = await legacyToken()
  for (const value of ['', '0', 'abc', 'NaN', '-5']) {
    process.env.SESSION_NOT_BEFORE = value
    assert.equal((await verifySession(legacy))?.login, 'octo', `value=${value}`)
  }
  const now = Math.floor(Date.now() / 1000)
  process.env.SESSION_NOT_BEFORE = String(now + 60)
  assert.equal(await verifySession(legacy), null, 'a floor in the future revokes everything issued before it')
  process.env.SESSION_NOT_BEFORE = String(now - 60)
  assert.equal((await verifySession(legacy))?.login, 'octo', 'a floor in the past revokes nothing new')
  delete process.env.SESSION_NOT_BEFORE
})

test('rotation accepts the retired key but only signs with the current one', async () => {
  const source = readFileSync(new URL('../api/_lib/auth.ts', import.meta.url), 'utf8')
  // Decryption candidates in order, signing from `currentSecret()` only.
  assert.match(source, /return previous && previous\.length >= 32 && previous !== current \? \[current, previous\] : \[current\]/)
  assert.match(source, /\.encrypt\(encryptionKey\(currentSecret\(\)\)\)/)
  assert.match(source, /maxTokenAge: SESSION_TTL_SECONDS/)
})
