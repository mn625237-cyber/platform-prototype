import { getSessionFromRequest } from '../_lib/auth.js'
import { json, unauthorized } from '../_lib/http.js'

export async function GET(req: Request): Promise<Response> {
const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  return json({ user: { id: session.sub, login: session.login } })
}
