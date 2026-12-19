import { buildStateCookie, generateState } from '../../lib/oauth-state.ts'
import { badRequest, serverError } from '../../lib/http.ts'

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'GET') return badRequest('Method not allowed')
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID
  if (!clientId) return serverError('GITHUB_OAUTH_CLIENT_ID not configured')
  const state = generateState()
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
