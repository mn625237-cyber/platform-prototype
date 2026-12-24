import { getSessionFromRequest } from '../auth.js'
import { badRequest, json, notFound, originOkStrict, serverError, unauthorized } from '../http.js'
import { safeMessage } from '../redact.js'
import { gatewayDeps, liveConnectionDeps, pathParam, requireUser, storeFor, type ConnectionRouteDeps } from '../connections/route-helpers.js'
import { probeConnection, revokeConnection } from '../connections/gateway.js'
import { toView } from './connections.js'

export const config = { runtime: 'nodejs' as const }

export async function POST(req: Request): Promise<Response> {
  return await handleConnectionTest(req, liveConnectionDeps())
}

export async function handleConnectionTest(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const id = pathParam(req, /\/api\/connections\/([^/]+)\/test$/)
  if (!id) return badRequest('Missing connection id')
  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const store = storeFor(deps)
    if (!(await store.get(id, user.userId))) return notFound('Unknown connection')

    const result = await probeConnection(gatewayDeps(deps), id, user.userId)
    const after = await store.get(id, user.userId)
    if (result.reason === 'throttled') {
      return json({ error: 'probe_throttled', retry_after_seconds: 5 }, { status: 429 })
    }
    // The answer is a claim about a real call: it names the account and the audit
    // row that proves the call happened.
    const body = {
      ok: result.ok,
      provider_status: result.status,
      account: result.account,
      reason: result.reason ?? null,
      audit_recorded: Boolean(result.callId),
      call_id: result.callId ?? null,
      connection: after ? toView(after) : null,
    }
    if (result.reason === 'scope_not_granted') return json(body, { status: 403 })
    if (result.reason === 'write_tools_disabled') return json(body, { status: 403 })
    return json(body)
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to test the connection'))
  }
}

export { revokeConnection }
