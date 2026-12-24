import { SESSION_COOKIE, getSessionFromRequest } from '../../_lib/auth.js'
import { badRequest, json, serverError, unauthorized } from '../../_lib/http.js'
import { safeMessage } from '../../_lib/redact.js'
import { findSpec, type IntegrationId } from '../../_lib/integrations/catalog.js'
import { credentialAad, encryptionSecrets, isEncryptionConfigured, keyVersionOf, sealSecret } from '../../_lib/connections/crypto.js'
import { probeConnection } from '../../_lib/connections/gateway.js'
import { exchangeCode, oauthConfig, openVerifier, sqlStateStore } from '../../_lib/connections/oauth.js'
import { sameBinding, sessionCookieValue, sessionFingerprint } from '../../_lib/connections/session-binding.js'
import { appOrigin, gatewayDeps, liveConnectionDeps, pathParam, requireUser, storeFor, type ConnectionRouteDeps } from '../../_lib/connections/route-helpers.js'

export const config = { runtime: 'nodejs' as const }

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } })
}

export async function GET(req: Request): Promise<Response> {
  return await handleOAuthCallback(req, liveConnectionDeps())
}

export async function handleOAuthCallback(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const provider = pathParam(req, /\/api\/oauth\/([^/]+)\/callback$/)
  const spec = findSpec(provider ?? '')
  if (!spec) return badRequest('Unknown integration')

  const url = new URL(req.url)
  const code = url.searchParams.get('code') ?? ''
  const state = url.searchParams.get('state') ?? ''
  const denied = url.searchParams.get('error') ?? ''
  const home = `${appOrigin(deps, req)}/?connection=${spec.id}`
  if (denied) return redirect(`${home}&result=denied`)
  if (!code || !state) return redirect(`${home}&result=invalid_callback`)

  try {
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response

    const config = oauthConfig(deps.env, spec.id as IntegrationId)
    if (!config) return json({ error: 'oauth_not_configured' }, { status: 503 })
    if (!isEncryptionConfigured(deps.env)) return json({ error: 'encryption_not_configured' }, { status: 503 })

    // Single use, and only from the login session that started it: the consume
    // matches on the session binding, so a replay and a stolen state both fail.
    const binding = sessionFingerprint({
      userId: user.userId,
      cookieValue: sessionCookieValue(req, SESSION_COOKIE),
      env: deps.env,
    })
    if (!binding) return redirect(`${home}&result=session_unbound`)
    const pending = await sqlStateStore(deps.sql()).consume(state, user.userId, binding, deps.now().toISOString())
    if (!pending) return redirect(`${home}&result=state_replayed_or_expired`)
    if (pending.integrationId !== spec.id) return redirect(`${home}&result=state_mismatch`)
    if (pending.userId !== user.userId) return redirect(`${home}&result=state_owner_mismatch`)
    if (!sameBinding(pending.sessionBinding, binding)) return redirect(`${home}&result=state_session_mismatch`)

    const verifier = openVerifier(pending.sealedVerifier, deps.env, user.userId, state)
    if (!verifier) return redirect(`${home}&result=verifier_unavailable`)

    const exchanged = await exchangeCode(config, {
      code,
      verifier,
      redirectUri: pending.redirectUri,
      fetch: deps.fetch,
    })
    if (!exchanged.ok) return redirect(`${home}&result=${exchanged.reason}`)

    const declared = new Set(spec.scopes.map((scope) => scope.id))
    const granted = exchanged.scopes.filter((scope) => declared.has(scope))
    // An OAuth provider may not report scopes; the declared read surface is the floor.
    const scopes = granted.length > 0 ? granted : spec.scopes.filter((scope) => scope.risk === 'read').map((scope) => scope.id)

    const store = storeFor(deps)
    const secrets = encryptionSecrets(deps.env)
    const connection = await store.upsert({
      userId: user.userId,
      projectId: pending.projectId,
      integrationId: spec.id,
      label: null,
      authKind: 'oauth',
      grantedScopes: scopes,
      accountLabel: exchanged.account,
      // Nothing wide is granted by an authorization: a new connection is read-only.
      approvalPolicy: 'deny_writes',
      status: 'needs_authorization',
      now: deps.now().toISOString(),
    })
    const envelope = sealSecret(exchanged.accessToken, secrets[0], credentialAad(user.userId, connection.id))
    await store.saveCredential(connection.id, user.userId, envelope, keyVersionOf(envelope))
    const probe = await probeConnection(gatewayDeps(deps), connection.id, user.userId)
    return redirect(`${home}&result=${probe.ok ? 'connected' : (probe.reason ?? 'probe_failed')}`)
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to complete the authorization'))
  }
}
