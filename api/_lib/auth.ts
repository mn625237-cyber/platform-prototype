import { SignJWT, jwtVerify } from 'jose'

export const SESSION_COOKIE = 'platform_session'
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60

const ALG = 'HS256'

export type SessionPayload = {
  sub: number
  login: string
  gh_token: string
}

function getSecret(): Uint8Array {
  const raw = process.env.SESSION_SECRET
  if (!raw || raw.length < 32) {
    throw new Error('SESSION_SECRET must be set and >= 32 chars')
  }
  return new TextEncoder().encode(raw)
}

export async function signSession(payload: SessionPayload): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return await new SignJWT({
    login: payload.login,
    gh_token: payload.gh_token,
  })
    .setProtectedHeader({ alg: ALG })
    .setSubject(String(payload.sub))
    .setIssuedAt(now)
    .setExpirationTime(now + SESSION_TTL_SECONDS)
    .sign(getSecret())
}

export async function verifySession(jwt: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(jwt, getSecret(), { algorithms: [ALG] })
    const subStr = payload.sub
    if (typeof subStr !== 'string') return null
    const sub = Number(subStr)
    if (!Number.isFinite(sub)) return null
    if (typeof payload.login !== 'string') return null
    if (typeof payload.gh_token !== 'string') return null
    if (payload.gh_token.trim().length === 0) return null
    return { sub, login: payload.login, gh_token: payload.gh_token }
  } catch {
    return null
  }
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
  const jwt = cookies[SESSION_COOKIE]
  if (!jwt) return null
  return await verifySession(jwt)
}
