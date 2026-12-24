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
import { findSpec } from '../_lib/integrations/catalog.js'
import { isEncryptionConfigured } from '../_lib/connections/crypto.js'
import { connectWithToken } from '../_lib/connections/gateway.js'
import { oauthConfig } from '../_lib/connections/oauth.js'
import {
  gatewayDeps,
  liveConnectionDeps,
  requireUser,
  storeFor,
  type ConnectionRouteDeps,
} from '../_lib/connections/route-helpers.js'
import type { Connection } from '../_lib/connections/types.js'

export const config = { runtime: 'nodejs' as const }

/** Whitelisted on purpose: a credential or its envelope must never reach a response. */
export function toView(connection: Connection) {
  return {
    id: connection.id,
    integrationId: connection.integrationId,
    projectId: connection.projectId,
    label: connection.label,
    status: connection.status,
    authKind: connection.authKind,
    grantedScopes: [...connection.grantedScopes],
    approvalPolicy: connection.approvalPolicy,
    accountLabel: connection.accountLabel,
    lastError: connection.lastError,
    lastProbeAt: connection.lastProbeAt,
    hasCredential: connection.hasCredential,
    updatedAt: connection.updatedAt,
  }
}

export async function GET(req: Request): Promise<Response> {
  return await handleConnectionList(req, liveConnectionDeps())
}

export async function POST(req: Request): Promise<Response> {
  return await handleConnectionCreate(req, liveConnectionDeps())
}

export async function handleConnectionList(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const projectId = new URL(req.url).searchParams.get('projectId')
    const connections = await storeFor(deps).list(user.userId, projectId)
    // The screen renders the declared surface from here, never from its own list.
    const providers = ['vercel', 'neon'].flatMap((id) => {
      const spec = findSpec(id)
      return spec
        ? [{ id: spec.id, label: spec.label, summary: spec.summary, scopes: spec.scopes, forbidden: spec.forbidden }]
        : []
    })
    return json({
      connections: connections.map(toView),
      providers,
      encryptionConfigured: isEncryptionConfigured(deps.env),
      oauth: {
        vercel: oauthConfig(deps.env, 'vercel') ? 'configured' : 'not_configured',
        neon: 'token_only',
      },
    })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to list connections'))
  }
}

export async function handleConnectionCreate(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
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

  const spec = findSpec(typeof body.integrationId === 'string' ? body.integrationId : '')
  if (!spec) return badRequest('Unknown integration')
  if (spec.id === 'github') return badRequest('github_uses_the_app_installation')
  const credential = typeof body.credential === 'string' ? body.credential : ''
  if (!credential.trim()) return badRequest('credential_required')
  const scopes = Array.isArray(body.scopes) ? body.scopes.filter((item): item is string => typeof item === 'string') : []
  const projectId = typeof body.projectId === 'string' && body.projectId ? body.projectId : null
  const label = typeof body.label === 'string' && body.label ? body.label : null

  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response
    const result = await connectWithToken(gatewayDeps(deps), {
      userId: user.userId,
      projectId,
      integrationId: spec.id,
      credential,
      scopes,
      label,
    })
    if (!result.ok) {
      const status = result.reason === 'encryption_not_configured' ? 503 : 400
      return json({ error: result.reason }, { status })
    }
    return json({ connection: toView(result.connection) }, { status: 201 })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to create the connection'))
  }
}
