import { getSessionFromRequest } from '../../_lib/auth.js'
import { json, serverError, unauthorized } from '../../_lib/http.js'
import { safeMessage } from '../../_lib/redact.js'
import { limitFrom, liveConnectionDeps, requireUser, storeFor, type ConnectionRouteDeps } from '../../_lib/connections/route-helpers.js'

export const config = { runtime: 'nodejs' as const }

/** The audit trail of tool use: who asked, who decided, what ran, and what came back. */
export async function GET(req: Request): Promise<Response> {
  return await handleCallList(req, liveConnectionDeps())
}

export async function handleCallList(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const url = new URL(req.url)
    const limit = limitFrom(url.searchParams.get('limit'), 20, 1, 100)
    const calls = await storeFor(deps).listCalls(user.userId, null, limit)
    return json({ calls })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to read the audit trail'))
  }
}
