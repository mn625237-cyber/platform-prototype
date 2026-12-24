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
  const forwarded = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  const proto = forwarded === 'http' ? 'http' : 'https'
  try {
    return new URL(`${proto}://${host}`).origin
  } catch {
    return null
  }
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
