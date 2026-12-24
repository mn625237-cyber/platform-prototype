import { SESSION_COOKIE, getSessionFromRequest } from '../../_lib/auth.js'
import { badRequest, json, originOkStrict, serverError, unauthorized } from '../../_lib/http.js'
import { safeMessage } from '../../_lib/redact.js'
import { findSpec, type IntegrationId } from '../../_lib/integrations/catalog.js'
import {
  buildAuthorizeUrl,
  oauthConfig,
  pkcePair,
  randomState,
  sealVerifier,
  sqlStateStore,
  STATE_TTL_SECONDS,
} from '../../_lib/connections/oauth.js'
import { sessionCookieValue, sessionFingerprint } from '../../_lib/connections/session-binding.js'
import { appOrigin, liveConnectionDeps, pathParam, requireUser, type ConnectionRouteDeps } from '../../_lib/connections/route-helpers.js'

export const config = { runtime: 'nodejs' as const }

export async function POST(req: Request): Promise<Response> {
  return await handleOAuthStart(req, liveConnectionDeps())
}

export async function handleOAuthStart(req: Request, deps: ConnectionRouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()
  const provider = pathParam(req, /\/api\/oauth\/([^/]+)\/start$/)
  const spec = findSpec(provider ?? '')
  if (!spec) return badRequest('Unknown integration')
  if (spec.id === 'github') return badRequest('github_uses_the_app_installation')

  try {
    const sql = deps.sql()
    const user = await requireUser(deps, session)
    if (!user.ok) return user.response

    const config = oauthConfig(deps.env, spec.id as IntegrationId)
    if (!config) {
      return json(
        {
          error: 'oauth_not_configured',
          // What the operator must supply, by name only.
          needs: ['VERCEL_OAUTH_CLIENT_ID', 'VERCEL_OAUTH_CLIENT_SECRET'],
          note: 'An OAuth client must be registered with the provider; nothing is guessed at runtime.',
        },
        { status: 503 },
      )
    }

    const binding = sessionFingerprint({
      userId: user.userId,
      cookieValue: sessionCookieValue(req, SESSION_COOKIE),
      env: deps.env,
    })
    if (!binding) {
      return json(
        { error: 'encryption_not_configured', note: 'The verifier is sealed with CONNECTIONS_ENC_KEY.' },
        { status: 503 },
      )
    }

    const origin = appOrigin(deps, req)
    const redirectUri = `${origin}/api/oauth/${spec.id}/callback`
    const state = randomState()
    const pkce = pkcePair()
    const sealedVerifier = sealVerifier(pkce.verifier, deps.env, user.userId, state)
    if (!sealedVerifier) return json({ error: 'encryption_not_configured' }, { status: 503 })
    const now = deps.now()
    await sqlStateStore(sql).insert(
      {
        state,
        integrationId: spec.id,
        userId: user.userId,
        projectId: null,
        sealedVerifier,
        sessionBinding: binding,
        redirectUri,
        expiresAt: new Date(now.getTime() + STATE_TTL_SECONDS * 1000).toISOString(),
      },
      now.toISOString(),
    )
    return json({
      authorize_url: buildAuthorizeUrl(config, { state, redirectUri, challenge: pkce.challenge }),
      expires_in_seconds: STATE_TTL_SECONDS,
    })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to start the authorization'))
  }
}
