export function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(init?.headers || {}),
    },
  })
}

export function badRequest(message: string): Response {
  return json({ error: message }, { status: 400 })
}

export function unauthorized(): Response {
  return json({ error: 'Unauthorized' }, { status: 401 })
}

export function notFound(message = 'Not found'): Response {
  return json({ error: message }, { status: 404 })
}

export function serverError(message: string): Response {
  return json({ error: message }, { status: 500 })
}

export function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: 'Method not allowed' }), {
    status: 405,
    headers: { 'content-type': 'application/json; charset=utf-8', allow },
  })
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function originOk(req: Request): boolean {
  const origin = req.headers.get('origin')
  const host = req.headers.get('host')
  if (!origin || !host) return true
  try {
    const u = new URL(origin)
    return u.host === host
  } catch {
    return false
  }
}

/**
 * The origin this request was addressed to, as the deployment sees it.
 * `x-forwarded-proto` is what the platform sets in front of the function; without
 * it the deployment is assumed to be HTTPS.
 */
export function expectedOrigin(req: Request): string | null {
  const host = req.headers.get('host')
  if (!host) return null
  const proto = forwardedProto(req)
  if (!proto) return null
  try {
    return new URL(`${proto}://${host}`).origin
  } catch {
    return null
  }
}

/**
 * The scheme the deployment terminated, from `x-forwarded-proto`.
 *
 * Vercel sets this header itself, so a client cannot choose the scheme of a
 * request that reaches the function. When the value is a chain, an `https` entry
 * wins: a forged `http` can then only make the caller's own request fail, never
 * downgrade the comparison. A chain that is neither `http` nor `https` is
 * unreadable and refuses the request instead of guessing.
 */
function forwardedProto(req: Request): 'http' | 'https' | null {
  const raw = req.headers.get('x-forwarded-proto')
  if (!raw) return 'https'
  const values = raw
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0)
  if (values.length === 0) return 'https'
  if (values.includes('https')) return 'https'
  if (values.every((value) => value === 'http')) return 'http'
  return null
}

/**
 * Full-origin comparison for state-changing requests: scheme, host and port.
 *
 * A missing `Origin` is only accepted for safe methods, `http` on an `https`
 * deployment is a mismatch even on the same host, and a different port is a
 * different origin. `originOk` stays permissive for reads.
 */
export function originOkStrict(req: Request): boolean {
  const expected = expectedOrigin(req)
  if (!expected) return false
  const origin = req.headers.get('origin')
  if (!origin) return SAFE_METHODS.has(req.method.toUpperCase())
  try {
    return new URL(origin).origin === expected
  } catch {
    return false
  }
}

export async function readJson<T>(req: Request): Promise<T | null> {
  try {
    const text = await req.text()
    if (!text) return null
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

/** Thrown by `readJsonLimited` when a body exceeds the cap, whatever it claims. */
export class BodyTooLargeError extends Error {
  readonly limit: number

  constructor(limit: number) {
    super('body too large')
    this.name = 'BodyTooLargeError'
    this.limit = limit
  }
}

/**
 * Read a JSON body with a hard byte cap that is enforced on the bytes that
 * arrive. A declared `content-length` is a hint an attacker controls, so the
 * loop counts what it actually receives and stops as soon as the cap is passed.
 */
export async function readJsonLimited<T>(req: Request, maxBytes: number): Promise<T | null> {
  const stream = req.body
  if (!stream) return null
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new BodyTooLargeError(maxBytes)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T
  } catch {
    return null
  }
}
