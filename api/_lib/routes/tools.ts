import { getSessionFromRequest } from '../auth.js'
import { json, serverError, unauthorized } from '../http.js'
import { safeMessage } from '../redact.js'
import { liveConnectionDeps, requireUser, storeFor, type ConnectionRouteDeps } from '../connections/route-helpers.js'
import { TOOLS, toolIsDeclared } from '../connections/registry.js'

export const config = { runtime: 'nodejs' as const }

export async function GET(req: Request): Promise<Response> {
  return await handleToolRegistry(req, liveConnectionDeps())
}

export async function handleToolRegistry(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const connections = await storeFor(deps).list(user.userId, null)
    return json({
      tools: TOOLS.map((tool) => ({
        id: tool.id,
        integrationId: tool.integrationId,
        title: tool.title,
        scope: tool.scope,
        risk: tool.risk,
        args: tool.args,
        declared: toolIsDeclared(tool),
        usable: connections.some(
          (connection) =>
            connection.integrationId === tool.integrationId &&
            connection.status === 'connected' &&
            connection.grantedScopes.includes(tool.scope),
        ),
      })),
    })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to read the tool registry'))
  }
}
