import { EncryptJWT, jwtDecrypt, jwtVerify } from 'jose'
import crypto from 'node:crypto'

export const SESSION_COOKIE = 'platform_session'
/** A week: the cookie carries a GitHub credential, so it must not live for a month. */
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60

const ISSUER = 'platform-prototype'
const AUDIENCE = 'platform-prototype-session'
const LEGACY_ALG = 'HS256'

export type SessionPayload = {
  sub: number
  login: string
  gh_token: string
}

function readSecret(): string | null {
  const raw = process.env.SESSION_SECRET
  if (!raw || raw.length < 32) return null
  return raw
}

function currentSecret(): string {
  const raw = readSecret()
  if (!raw) throw new Error('SESSION_SECRET must be set and >= 32 chars')
  return raw
}

/** Decryption keys: the current secret first, then the retired one during a rotation. */
function candidateSecrets(): string[] {
  const current = readSecret()
  if (!current) throw new Error('SESSION_SECRET must be set and >= 32 chars')
  const previous = process.env.SESSION_SECRET_PREVIOUS
  return previous && previous.length >= 32 && previous !== current ? [current, previous] : [current]
}

/**
 * `dir` + `A256GCM` needs exactly 32 bytes, so the operator's secret is hashed
 * instead of being padded or truncated into a key.
 */
function encryptionKey(secret: string): Uint8Array {
  return new Uint8Array(crypto.createHash('sha256').update(secret).digest())
}

function signingKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret)
}

/**
 * Ops kill switch: a token issued before `SESSION_NOT_BEFORE` (unix seconds) is
 * refused even though its signature is fine. This is how a deployment revokes
 * every session without a database, and it composes with rotation.
 */
function notBeforeFloor(): number {
  const raw = process.env.SESSION_NOT_BEFORE
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function isLegacyToken(token: string): boolean {
  // JWE has five segments, a legacy JWS has three.
  return token.split('.').length === 3
}

function readClaims(payload: Record<string, unknown>, legacy: boolean): SessionPayload | null {
  const subStr = payload.sub
  if (typeof subStr !== 'string') return null
  const sub = Number(subStr)
  if (!Number.isFinite(sub)) return null
  if (typeof payload.login !== 'string') return null
  if (typeof payload.gh_token !== 'string') return null
  if (payload.gh_token.trim().length === 0) return null
  const issuedAt = typeof payload.iat === 'number' ? payload.iat : null
  if (issuedAt === null) return null
  const floor = notBeforeFloor()
  if (floor > 0 && issuedAt < floor) return null
  if (!legacy && payload.iss !== ISSUER) return null
  if (!legacy && payload.aud !== AUDIENCE) return null
  return { sub, login: payload.login, gh_token: payload.gh_token }
}

/**
 * The session is encrypted, not merely signed: a signed JWT is readable by
 * anyone who holds the cookie, which turned a stolen cookie into a GitHub token.
 */
export async function signSession(
  payload: SessionPayload,
  options: { ttlSeconds?: number } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const ttl = options.ttlSeconds ?? SESSION_TTL_SECONDS
  return await new EncryptJWT({ login: payload.login, gh_token: payload.gh_token })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setSubject(String(payload.sub))
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setJti(crypto.randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .encrypt(encryptionKey(currentSecret()))
}

export async function verifySession(token: string): Promise<SessionPayload | null> {
  if (typeof token !== 'string' || token.length === 0) return null
  let secrets: string[]
  try {
    secrets = candidateSecrets()
  } catch {
    return null
  }

  if (!isLegacyToken(token)) {
    for (const secret of secrets) {
      try {
        const { payload } = await jwtDecrypt(token, encryptionKey(secret), {
          issuer: ISSUER,
          audience: AUDIENCE,
          keyManagementAlgorithms: ['dir'],
          contentEncryptionAlgorithms: ['A256GCM'],
        })
        return readClaims(payload as Record<string, unknown>, false)
      } catch {
        // A retired secret is tried next; a wrong key is an ordinary rejection.
      }
    }
    return null
  }

  // Migration path: cookies issued before this change are HS256 JWTs whose
  // payload is readable. They were minted with a 30-day lifetime, so `exp` alone
  // would keep a readable credential alive for a month after this deploy; the
  // age bound is what actually ends the migration. A legacy cookie older than one
  // session lifetime is refused and the user logs in again, while a recent one is
  // upgraded in place by `readSession`.
  for (const secret of secrets) {
    try {
      const { payload } = await jwtVerify(token, signingKey(secret), {
        algorithms: [LEGACY_ALG],
        maxTokenAge: SESSION_TTL_SECONDS,
      })
      return readClaims(payload as Record<string, unknown>, true)
    } catch {
      // Wrong key, or too old to migrate: next candidate.
    }
  }
  return null
}

export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (!k) continue
    try {
      out[k] = decodeURIComponent(v)
    } catch {
      // A malformed percent-escape must not become a 500 on every endpoint:
      // the cookie is simply unusable and verification will reject it.
      out[k] = v
    }
  }
  return out
}

export function buildSessionCookie(jwt: string): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(jwt)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}`
}

export function buildLogoutCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
}

export function reauthRequired(): Response {
  return new Response(JSON.stringify({ error: 'reauth_required' }), {
    status: 401,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': buildLogoutCookie(),
    },
  })
}

export async function getSessionFromRequest(req: Request): Promise<SessionPayload | null> {
  const header = req.headers.get('cookie')
  const cookies = parseCookieHeader(header)
  const token = cookies[SESSION_COOKIE]
  if (!token) return null
  return await verifySession(token)
}

/**
 * Read the session and, when it arrived in the legacy readable format, hand back
 * the encrypted replacement so the caller can upgrade the cookie in place. This
 * is the whole migration: no forced logout, no second login flow.
 */
export async function readSession(
  req: Request,
): Promise<{ session: SessionPayload | null; refreshedCookie: string | null }> {
  const cookies = parseCookieHeader(req.headers.get('cookie'))
  const token = cookies[SESSION_COOKIE]
  if (!token) return { session: null, refreshedCookie: null }
  const session = await verifySession(token)
  if (!session) return { session: null, refreshedCookie: null }
  if (!isLegacyToken(token)) return { session, refreshedCookie: null }
  try {
    return { session, refreshedCookie: buildSessionCookie(await signSession(session)) }
  } catch {
    return { session, refreshedCookie: null }
  }
}
