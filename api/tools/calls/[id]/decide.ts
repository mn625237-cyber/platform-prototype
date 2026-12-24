import { getSessionFromRequest } from '../../../_lib/auth.js'
import { badRequest, json, notFound, originOkStrict, serverError, unauthorized } from '../../../_lib/http.js'
import { safeMessage } from '../../../_lib/redact.js'
import { gatewayDeps, liveConnectionDeps, pathParam, requireUser, type ConnectionRouteDeps } from '../../../_lib/connections/route-helpers.js'
import { decideToolCall } from '../../../_lib/connections/gateway.js'

export const config = { runtime: 'nodejs' as const }

export async function POST(req: Request): Promise<Response> {
  return await handleCallDecide(req, liveConnectionDeps())
}

/** A decision carries the fingerprint of the exact operation it approves. */
async function decisionFromBody(req: Request): Promise<{ decision: string | null; fingerprint: string | null }> {
  try {
    const text = await req.text()
    if (!text) return { decision: null, fingerprint: null }
    const body = JSON.parse(text) as Record<string, unknown>
    return {
      decision: typeof body.decision === 'string' ? body.decision : null,
      fingerprint: typeof body.fingerprint === 'string' ? body.fingerprint : null,
    }
  } catch {
    return { decision: null, fingerprint: null }
  }
}

export async function handleCallDecide(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const id = pathParam(req, /\/api\/tools\/calls\/([^/]+)\/decide$/)
  if (!id) return badRequest('Missing call id')

  const fromBody = await decisionFromBody(req)
  const query = new URL(req.url).searchParams
  const chosen = fromBody.decision ?? query.get('decision') ?? ''
  // The fingerprint has no query-string form: a link cannot approve an operation.
  const fingerprint = fromBody.fingerprint ?? ''
  if (chosen !== 'approve' && chosen !== 'reject') return badRequest('decision_must_be_approve_or_reject')
  if (!fingerprint) return badRequest('fingerprint_required')

  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const outcome = await decideToolCall(gatewayDeps(deps), {
      userId: user.userId,
      callId: id,
      decision: chosen,
      // The approver is the session: a decision without a human author is refused inside.
      approver: { id: String(session.sub), login: session.login },
      fingerprint,
    })
    if (outcome.kind === 'executed') return json({ status: 'executed', call: outcome.call, data: outcome.data })
    if (outcome.kind === 'pending') return json({ status: 'pending_approval', call: outcome.call }, { status: 202 })
    if (outcome.reason === 'unknown_call') return notFound('Unknown call')
    const status =
      outcome.reason === 'fingerprint_mismatch' || outcome.reason === 'approval_requires_human' ? 400 : 409
    return json({ status: 'refused', reason: outcome.reason, call: outcome.call }, { status })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to record the decision'))
  }
}
