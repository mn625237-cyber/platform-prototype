import { buildLogoutCookie } from '../_lib/auth.js'
export async function POST(_req: Request): Promise<Response> {
  void _req
return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': buildLogoutCookie(),
      'cache-control': 'no-store',
    },
  })
}
