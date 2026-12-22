const CALLBACK_PATH = '/api/auth/callback'
const AUTHORIZE_ENDPOINT = 'https://github.com/login/oauth/authorize'
const SCOPES = 'read:user repo'

export type RedirectConfig = { ok: true; value: string | null } | { ok: false; error: string }

/**
 * The redirect target comes from the server environment only. It is never derived
 * from Host, X-Forwarded-Host, Referer or any other client-controlled input.
 * An unset variable keeps the previous behaviour: GitHub uses the callback URL
 * registered on the OAuth app.
 */
export function readOAuthRedirectUri(): RedirectConfig {
  const raw = process.env.OAUTH_REDIRECT_URI
  if (!raw || raw.trim().length === 0) return { ok: true, value: null }

  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return { ok: false, error: 'OAUTH_REDIRECT_URI must be an absolute URL' }
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'OAUTH_REDIRECT_URI must use https' }
  if (url.pathname !== CALLBACK_PATH) {
    return { ok: false, error: `OAUTH_REDIRECT_URI path must be ${CALLBACK_PATH}` }
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return { ok: false, error: 'OAUTH_REDIRECT_URI must not contain a query or fragment' }
  }
  return { ok: true, value: `${url.origin}${url.pathname}` }
}

export function requestHostMatches(redirectUri: string, requestUrl: string): boolean {
  try {
    return new URL(requestUrl).host === new URL(redirectUri).host
  } catch {
    return false
  }
}

export function buildAuthorizeUrl(input: {
  clientId: string
  state: string
  redirectUri: string | null
}): string {
  const url = new URL(AUTHORIZE_ENDPOINT)
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('scope', SCOPES)
  url.searchParams.set('state', input.state)
  url.searchParams.set('allow_signup', 'false')
  if (input.redirectUri) url.searchParams.set('redirect_uri', input.redirectUri)
  return url.toString()
}

export function buildTokenExchangeBody(input: {
  clientId: string
  clientSecret: string
  code: string
  redirectUri: string | null
}): Record<string, string> {
  const body: Record<string, string> = {
    client_id: input.clientId,
    client_secret: input.clientSecret,
    code: input.code,
  }
  if (input.redirectUri) body.redirect_uri = input.redirectUri
  return body
}
