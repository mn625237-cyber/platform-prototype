import { buildLogoutCookie } from '../_lib/auth.js'
import { badRequest, originOkStrict } from '../_lib/http.js'

export async function POST(req: Request): Promise<Response> {
  // A cross-site logout cannot read anything, but it can still end a session the
  // user did not end. Same-origin only, like every other state change.
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': buildLogoutCookie(),
      'cache-control': 'no-store',
    },
  })
}
