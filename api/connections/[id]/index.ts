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
import { findSpec } from '../../_lib/integrations/catalog.js'
import {
  gatewayDeps,
  liveConnectionDeps,
  pathParam,
  requireUser,
  storeFor,
  type ConnectionRouteDeps,
} from '../../_lib/connections/route-helpers.js'
import { isEncryptionConfigured } from '../../_lib/connections/crypto.js'
import { revokeConnection } from '../../_lib/connections/gateway.js'
import { TOOLS } from '../../_lib/connections/registry.js'
import { toView } from '../index.js'

export const config = { runtime: 'nodejs' as const }

const CONNECTION_PATH = /\/api\/connections\/([^/]+)$/

export async function GET(req: Request): Promise<Response> {
  return await handleConnectionGet(req, liveConnectionDeps())
}

export async function PATCH(req: Request): Promise<Response> {
  return await handleConnectionPatch(req, liveConnectionDeps())
}

export async function DELETE(req: Request): Promise<Response> {
  return await handleConnectionDelete(req, liveConnectionDeps())
}

export async function handleConnectionGet(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const id = pathParam(req, CONNECTION_PATH)
  if (!id) return badRequest('Missing connection id')
  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const connection = await storeFor(deps).get(id, user.userId)
    if (!connection) return notFound('Unknown connection')
    const spec = findSpec(connection.integrationId)
    return json({
      connection: toView(connection),
      tools: TOOLS.filter((tool) => tool.integrationId === connection.integrationId).map((tool) => ({
        id: tool.id,
        title: tool.title,
        scope: tool.scope,
        risk: tool.risk,
        granted: connection.grantedScopes.includes(tool.scope),
      })),
      declaredScopes: spec ? spec.scopes : [],
    })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to read the connection'))
  }
}

export async function handleConnectionPatch(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const id = pathParam(req, CONNECTION_PATH)
  if (!id) return badRequest('Missing connection id')

  let body: Record<string, unknown> | null
  try {
    body = await readJsonLimited<Record<string, unknown>>(req, 8192)
  } catch (e) {
    if (e instanceof BodyTooLargeError) return json({ error: 'payload_too_large' }, { status: 413 })
    throw e
  }
  if (!body) return badRequest('Invalid body')

  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const store = storeFor(deps)
    const current = await store.get(id, user.userId)
    if (!current) return notFound('Unknown connection')

    const patch: { -readonly [K in keyof Parameters<typeof store.update>[2]]: Parameters<typeof store.update>[2][K] } = {}
    if (typeof body.approvalPolicy === 'string') {
      if (!['auto_read', 'always_ask', 'deny_writes'].includes(body.approvalPolicy)) {
        return badRequest('unknown_policy')
      }
      patch.approvalPolicy = body.approvalPolicy as 'auto_read' | 'always_ask' | 'deny_writes'
    }
    if (Array.isArray(body.grantedScopes)) {
      const spec = findSpec(current.integrationId)
      const declared = new Set(spec ? spec.scopes.map((scope) => scope.id) : [])
      const requested = body.grantedScopes.filter((item): item is string => typeof item === 'string')
      // Narrowing is always allowed; widening beyond the declaration never is.
      if (requested.some((scope) => !declared.has(scope))) return badRequest('undeclared_scope')
      patch.grantedScopes = requested
      if (requested.length === 0) patch.status = 'needs_authorization'
    }
    if (typeof body.label === 'string') patch.label = body.label
    if (body.label === null) patch.label = null

    const updated = await store.update(id, user.userId, patch)
    if (!updated) return notFound('Unknown connection')
    const withCredential = await store.get(id, user.userId)
    return json({ connection: toView(withCredential ?? updated), encryptionConfigured: isEncryptionConfigured(deps.env) })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to update the connection'))
  }
}

export async function handleConnectionDelete(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const id = pathParam(req, CONNECTION_PATH)
  if (!id) return badRequest('Missing connection id')
  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const removed = await revokeConnection(gatewayDeps(deps), { userId: user.userId, connectionId: id })
    if (!removed) return notFound('Unknown connection')
    return json({ disconnected: true })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to disconnect'))
  }
}
