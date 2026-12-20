import { getSessionFromRequest } from '../../lib/auth.js'
import { json, badRequest, unauthorized } from '../../lib/http.js'

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'GET') return badRequest('Method not allowed')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  return json({ user: { id: session.sub, login: session.login } })
}
