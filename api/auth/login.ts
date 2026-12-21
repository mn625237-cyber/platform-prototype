import { buildStateCookie, generateState } from '../_lib/oauth-state.js'
import { serverError } from '../_lib/http.js'

export async function GET(_req: Request): Promise<Response> {
  void _req
const clientId = process.env.GITHUB_OAUTH_CLIENT_ID
  if (!clientId) return serverError('GITHUB_OAUTH_CLIENT_ID not configured')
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
  const url = new URL('https://github.com/login/oauth/authorize')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('scope', 'read:user repo')
  url.searchParams.set('state', state)
  url.searchParams.set('allow_signup', 'false')
  return new Response(null, {
    status: 302,
    headers: {
      location: url.toString(),
      'set-cookie': buildStateCookie(state),
      'cache-control': 'no-store',
    },
  })
}
