import crypto from 'node:crypto'
import { encryptionSecrets } from './crypto.js'

/**
 * A per-login binding for an authorization attempt.
 *
 * The session cookie is an encrypted JWT with a fresh `jti`, so its hash is
 * stable for one login session and different for another. Binding the stored
 * verifier to it means a `state` stolen from one session cannot be completed from
 * another, even by the same user on another device.
 */
export function sessionFingerprint(input: {
  userId: string
  cookieValue: string | null
  env: Record<string, string | undefined>
}): string | null {
  const secrets = encryptionSecrets(input.env)
  if (secrets.length === 0 || !input.cookieValue) return null
  const cookieHash = crypto.createHash('sha256').update(input.cookieValue, 'utf8').digest('base64url')
  return crypto
    .createHmac('sha256', secrets[0])
    .update(`oauth-session:v1:${input.userId}:${cookieHash}`)
    .digest('base64url')
}

export function sameBinding(a: string | null, b: string | null): boolean {
  if (!a || !b) return false
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return crypto.timingSafeEqual(left, right)
}

/** The raw value of the session cookie on this request, or null. */
export function sessionCookieValue(req: Request, cookieName: string): string | null {
  const header = req.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === cookieName) {
      const raw = rest.join('=')
      try {
        return decodeURIComponent(raw)
      } catch {
        return raw
      }
    }
  }
  return null
}
