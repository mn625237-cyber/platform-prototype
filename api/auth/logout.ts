import { buildLogoutCookie } from '../../lib/auth.ts'
import { badRequest } from '../../lib/http.ts'

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return badRequest('Method not allowed')
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': buildLogoutCookie(),
      'cache-control': 'no-store',
    },
  })
}
