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

export async function readJson<T>(req: Request): Promise<T | null> {
  try {
    const text = await req.text()
    if (!text) return null
    return JSON.parse(text) as T
  } catch {
    return null
  }
}
