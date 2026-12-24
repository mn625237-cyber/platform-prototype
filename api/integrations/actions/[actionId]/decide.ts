import { getSessionFromRequest } from '../../../_lib/auth.js'
import { badRequest, json, originOkStrict, readJson, serverError, unauthorized } from '../../../_lib/http.js'
import { safeMessage } from '../../../_lib/redact.js'
import { listSpecs } from '../../../_lib/integrations/catalog.js'
import { toActionView } from '../../../_lib/integrations/secrets.js'
import { liveDeps, pathParam, type RouteDeps } from '../../../_lib/integrations/route-helpers.js'
import { decideAction } from '../../../_lib/integrations/actions.js'

export const config = { runtime: 'nodejs' as const }

type DecisionBody = { decision?: unknown }

export async function POST(req: Request): Promise<Response> {
  return await handleDecide(req, liveDeps())
}

export async function handleDecide(req: Request, deps: RouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const actionId = pathParam(req, /\/api\/integrations\/actions\/([^/]+)\/decide$/)
  if (!actionId) return badRequest('Missing action id')

  const body = await readJson<DecisionBody>(req)
  const decision = body?.decision
  if (decision !== 'approve' && decision !== 'reject') return badRequest('Unknown decision')

  try {
    const outcome = await decideAction({ sql: deps.sql(), now: deps.now }, actionId, decision, {
      id: String(session.sub),
      login: session.login,
    })
    if (!outcome.ok) {
      const status = outcome.reason === 'unknown_action' ? 404 : 409
      return json({ error: outcome.reason }, { status })
    }
    if (outcome.kind === 'pending') {
      return json({ outcome: 'pending', action: toActionView(outcome.action, deps.env, listSpecs()) })
    }
    if (outcome.kind === 'refused') {
      return json({
        outcome: 'refused',
        reason: outcome.reason,
        action: outcome.action ? toActionView(outcome.action, deps.env, listSpecs()) : null,
      })
    }
    return json({ outcome: 'executed', action: toActionView(outcome.action, deps.env, listSpecs()) })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to record the decision'))
  }
}
