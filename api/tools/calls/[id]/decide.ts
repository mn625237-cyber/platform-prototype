import { getSessionFromRequest } from '../../../_lib/auth.js'
import { badRequest, json, notFound, originOkStrict, serverError, unauthorized } from '../../../_lib/http.js'
import { safeMessage } from '../../../_lib/redact.js'
import { gatewayDeps, liveConnectionDeps, pathParam, requireUser, type ConnectionRouteDeps } from '../../../_lib/connections/route-helpers.js'
import { decideToolCall } from '../../../_lib/connections/gateway.js'

export const config = { runtime: 'nodejs' as const }

export async function POST(req: Request): Promise<Response> {
  return await handleCallDecide(req, liveConnectionDeps())
}

/** A body is optional here: the query string carries the same field for a plain link. */
async function decisionFromBody(req: Request): Promise<string | null> {
  try {
    const text = await req.text()
    if (!text) return null
    const body = JSON.parse(text) as Record<string, unknown>
    return typeof body.decision === 'string' ? body.decision : null
  } catch {
    return null
  }
}

export async function handleCallDecide(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const id = pathParam(req, /\/api\/tools\/calls\/([^/]+)\/decide$/)
  if (!id) return badRequest('Missing call id')

  const decision = new URL(req.url).searchParams.get('decision')
  const chosen = (await decisionFromBody(req)) ?? decision ?? ''
  if (chosen !== 'approve' && chosen !== 'reject') return badRequest('decision_must_be_approve_or_reject')

  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const outcome = await decideToolCall(gatewayDeps(deps), {
      userId: user.userId,
      callId: id,
      decision: chosen,
      // The approver is the session: a decision without a human author is refused inside.
      approver: { id: String(session.sub), login: session.login },
    })
    if (outcome.kind === 'executed') return json({ status: 'executed', call: outcome.call, data: outcome.data })
    if (outcome.kind === 'pending') return json({ status: 'pending_approval', call: outcome.call }, { status: 202 })
    if (outcome.reason === 'unknown_call') return notFound('Unknown call')
    return json({ status: 'refused', reason: outcome.reason, call: outcome.call }, { status: 409 })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to record the decision'))
  }
}
