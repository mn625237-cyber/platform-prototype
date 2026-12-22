import {
  buildSessionCookie,
  signSession,
} from '../_lib/auth.js'
import {
  buildClearStateCookie,
  readStateFromRequest,
} from '../_lib/oauth-state.js'
import { getAuthenticatedUser } from '../_lib/github.js'
import { buildTokenExchangeBody, readOAuthRedirectUri, requestHostMatches } from '../_lib/oauth-config.js'
import { badRequest, serverError } from '../_lib/http.js'

type TokenResponse = {
  access_token?: string
  token_type?: string
  scope?: string
  error?: string
  error_description?: string
}

export async function GET(req: Request): Promise<Response> {
const url = new URL(req.url)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const stateCookie = readStateFromRequest(req)

  {
    const cookieHeader = req.headers.get('cookie') || ''
    const statePresent = typeof state === 'string' && state.length > 0
    const cookieHeaderPresent = cookieHeader.length > 0
    const cookiePresent = typeof stateCookie === 'string' && stateCookie.length > 0
    const stateMatches = statePresent && cookiePresent && state === stateCookie
    let requestHost: string | null = null
    try { requestHost = new URL(req.url).host } catch { /* ignore */ }
    console.log(JSON.stringify({
      where: 'auth/callback',
      statePresent,
      stateLen: state?.length ?? 0,
      cookieHeaderPresent,
      cookieHeaderLen: cookieHeader.length,
      cookiePresent,
      cookieLen: stateCookie?.length ?? 0,
      stateMatches,
      requestMethod: req.method,
      requestHost,
      ts: Date.now(),
    }))
  }

  if (!code) return badRequest('Missing code')
  if (!state || !stateCookie || state !== stateCookie) return badRequest('Invalid state')

  const redirect = readOAuthRedirectUri()
  if (!redirect.ok) return serverError(redirect.error)
  if (redirect.value && !requestHostMatches(redirect.value, url.toString())) {
    return badRequest('Redirect host mismatch')
  }

  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID
  const clientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET
  const allowedId = Number(process.env.ALLOWED_GITHUB_USER_ID || '')
  if (!clientId || !clientSecret) return serverError('OAuth not configured')
  if (!Number.isFinite(allowedId) || allowedId <= 0) return serverError('ALLOWED_GITHUB_USER_ID not configured')

  const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(buildTokenExchangeBody({ clientId, clientSecret, code, redirectUri: redirect.value })),
  })
  if (!tokenRes.ok) return serverError('Token exchange failed')
  const tokenJson = (await tokenRes.json()) as TokenResponse
  if (!tokenJson.access_token) return serverError(tokenJson.error || 'No token returned')

  const user = await getAuthenticatedUser(tokenJson.access_token)
  if (user.id !== allowedId) return badRequest('Not authorized')

  const jwt = await signSession({ sub: user.id, login: user.login, gh_token: tokenJson.access_token })
  const headers = new Headers()
  headers.append('set-cookie', buildSessionCookie(jwt))
  headers.append('set-cookie', buildClearStateCookie())
  headers.set('location', '/')
  headers.set('cache-control', 'no-store')
  return new Response(null, { status: 302, headers })
}
