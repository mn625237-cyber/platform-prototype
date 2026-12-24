import { getSessionFromRequest } from '../../_lib/auth.js'
import {
  BodyTooLargeError,
  badRequest,
  json,
  notFound,
  originOkStrict,
  readJsonLimited,
  serverError,
  unauthorized,
} from '../../_lib/http.js'
import { safeMessage } from '../../_lib/redact.js'
import { findSpec, listSpecs, type Risk } from '../../_lib/integrations/catalog.js'
import { toActionView } from '../../_lib/integrations/secrets.js'
import { listActions } from '../../_lib/integrations/store.js'
import { liveDeps, pathParam, type RouteDeps } from '../../_lib/integrations/route-helpers.js'
import { requestAction } from '../../_lib/integrations/actions.js'

export const config = { runtime: 'nodejs' as const }

const RISKS: readonly Risk[] = ['read', 'write', 'deploy', 'secret']
const MAX_PAYLOAD_CHARS = 4000
/** Refused before the body is read: a JSON parse of an unbounded upload is the denial. */
const MAX_BODY_BYTES = 8192

type ActionBody = { scopeId?: unknown; risk?: unknown; payload?: unknown; actor?: unknown }

export async function GET(req: Request): Promise<Response> {
  return await handleActionList(req, liveDeps())
}

export async function POST(req: Request): Promise<Response> {
  return await handleActionRequest(req, liveDeps())
}

export async function handleActionList(req: Request, deps: RouteDeps): Promise<Response> {
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const id = pathParam(req, /\/api\/integrations\/([^/]+)\/actions$/)
  if (!id) return badRequest('Missing integration id')
  const spec = findSpec(id)
  if (!spec) return notFound('Unknown integration')

  try {
    const actions = await listActions(deps.sql(), spec.id, 20)
    return json({ actions: actions.map((action) => toActionView(action, deps.env, listSpecs())) })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to read the action log'))
  }
}

export async function handleActionRequest(req: Request, deps: RouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const id = pathParam(req, /\/api\/integrations\/([^/]+)\/actions$/)
  if (!id) return badRequest('Missing integration id')
  const spec = findSpec(id)
  if (!spec) return notFound('Unknown integration')

  const declaredLength = Number(req.headers.get('content-length') ?? 0)
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return json({ error: 'payload_too_large' }, { status: 413 })
  }

  let body: ActionBody | null
  try {
    body = await readJsonLimited<ActionBody>(req, MAX_BODY_BYTES)
  } catch (e) {
    if (e instanceof BodyTooLargeError) return json({ error: 'payload_too_large' }, { status: 413 })
    throw e
  }
  if (!body || typeof body.scopeId !== 'string') return badRequest('Missing scope')
  if (typeof body.risk !== 'string' || !RISKS.includes(body.risk as Risk)) return badRequest('Unknown risk')
  const serialized = JSON.stringify(body.payload ?? null)
  if (serialized.length > MAX_PAYLOAD_CHARS) return badRequest('Payload too large')

  try {
    const outcome = await requestAction(
      { sql: deps.sql(), now: deps.now },
      {
        integrationId: spec.id,
        scopeId: body.scopeId,
        risk: body.risk as Risk,
        actor: body.actor === 'agent' ? 'agent' : 'user',
        requestedBy: session.sub,
        payload: body.payload ?? null,
      },
    )

    if (!outcome.ok) {
      const status = outcome.reason === 'unknown_integration' ? 404 : 400
      return json({ error: outcome.reason }, { status })
    }

    if (outcome.kind === 'pending') {
      return json({ outcome: 'pending', action: toActionView(outcome.action, deps.env, listSpecs()) }, { status: 202 })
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
    return serverError(safeMessage(e, 'Failed to record the action'))
  }
}
