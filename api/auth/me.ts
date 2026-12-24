import { readSession } from '../_lib/auth.js'
import { json, unauthorized } from '../_lib/http.js'

export async function GET(req: Request): Promise<Response> {
  const { session, refreshedCookie } = await readSession(req)
  if (!session) return unauthorized()
  // A cookie issued before encryption is replaced on this first request, so the
  // readable token never has to survive another visit.
  const init = refreshedCookie ? { headers: { 'set-cookie': refreshedCookie } } : undefined
  return json({ user: { id: session.sub, login: session.login } }, init)
}
