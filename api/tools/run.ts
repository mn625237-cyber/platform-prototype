import { getSessionFromRequest } from '../_lib/auth.js'
import {
  BodyTooLargeError,
  badRequest,
  json,
  originOkStrict,
  readJsonLimited,
  serverError,
  unauthorized,
} from '../_lib/http.js'
import { safeMessage } from '../_lib/redact.js'
import { gatewayDeps, liveConnectionDeps, requireUser, storeFor, type ConnectionRouteDeps } from '../_lib/connections/route-helpers.js'
import { runTool } from '../_lib/connections/gateway.js'

export const config = { runtime: 'nodejs' as const }

/** A policy refusal is "forbidden"; a key clash is a conflict the caller must resolve. */
function statusFor(reason: string): number {
  const forbidden = ['policy_blocks_writes', 'write_tools_disabled', 'policy_changed_to_deny_writes']
  if (forbidden.includes(reason)) return 403
  if (reason === 'idempotency_key_conflict' || reason === 'idempotency_in_flight') return 409
  return 409
}

export async function POST(req: Request): Promise<Response> {
  return await handleToolRun(req, liveConnectionDeps())
}

export async function handleToolRun(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  let body: Record<string, unknown> | null
  try {
    body = await readJsonLimited<Record<string, unknown>>(req, 8192)
  } catch (e) {
    if (e instanceof BodyTooLargeError) return json({ error: 'payload_too_large' }, { status: 413 })
    throw e
  }
  if (!body) return badRequest('Invalid body')

  const connectionId = typeof body.connectionId === 'string' ? body.connectionId : ''
  const toolId = typeof body.toolId === 'string' ? body.toolId : ''
  if (!connectionId || !toolId) return badRequest('connection_and_tool_required')

  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const connection = await storeFor(deps).get(connectionId, user.userId)
    if (!connection) return json({ error: 'unknown_connection' }, { status: 404 })

    const outcome = await runTool(gatewayDeps(deps), {
      userId: user.userId,
      connectionId,
      toolId,
      args: body.args ?? {},
      // The screen asks; a conversation would say 'agent'. Same gate either way.
      actor: body.actor === 'agent' ? 'agent' : 'user',
      projectId: connection.projectId,
      idempotencyKey: typeof body.idempotencyKey === 'string' ? body.idempotencyKey.slice(0, 128) : null,
    })
    if (outcome.kind === 'executed') {
      return json({ status: 'executed', call: outcome.call, data: outcome.data, replay: outcome.replay ?? false })
    }
    if (outcome.kind === 'pending') {
      return json({ status: 'pending_approval', call: outcome.call, replay: outcome.replay ?? false }, { status: 202 })
    }
    const status = outcome.reason === 'unknown_connection' ? 404 : statusFor(outcome.reason)
    return json({ status: 'refused', reason: outcome.reason, call: outcome.call }, { status })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to run the tool'))
  }
}
