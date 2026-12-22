import { buildStateCookie, generateState } from '../_lib/oauth-state.js'
import { buildAuthorizeUrl, readOAuthRedirectUri, requestHostMatches } from '../_lib/oauth-config.js'
import { serverError } from '../_lib/http.js'

export async function GET(req: Request): Promise<Response> {
const clientId = process.env.GITHUB_OAUTH_CLIENT_ID
  if (!clientId) return serverError('GITHUB_OAUTH_CLIENT_ID not configured')
  const redirect = readOAuthRedirectUri()
  if (!redirect.ok) return serverError(redirect.error)
  if (redirect.value && !requestHostMatches(redirect.value, req.url)) {
    return serverError('OAUTH_REDIRECT_URI does not match the request host')
  }
  const state = generateState()
  {
    const cookieBuilt = buildStateCookie(state)
    const cookieBuilderOk =
      cookieBuilt.includes('oauth_state=') &&
      cookieBuilt.includes('HttpOnly') &&
      cookieBuilt.includes('SameSite=Lax') &&
      cookieBuilt.includes('Secure') &&
      cookieBuilt.includes('Path=/')
    console.log(JSON.stringify({
      where: 'auth/login',
      stateLen: state.length,
      cookieBuilderOk,
      ts: Date.now(),
    }))
  }
  return new Response(null, {
    status: 302,
    headers: {
      location: buildAuthorizeUrl({ clientId, state, redirectUri: redirect.value }),
      'set-cookie': buildStateCookie(state),
      'cache-control': 'no-store',
    },
  })
}
