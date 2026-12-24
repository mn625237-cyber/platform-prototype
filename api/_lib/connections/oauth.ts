import crypto from 'node:crypto'
import type { IntegrationId } from '../integrations/catalog.js'
import { encryptionSecrets, openSecret, sealSecret, verifierAad } from './crypto.js'
import type { HttpFetch } from './types.js'

/**
 * The authorization half of a connection: a single-use state, PKCE where the
 * provider supports it, and a token exchange that never puts the code or the
 * token in a log line.
 */
export type OAuthConfig = {
  readonly integrationId: IntegrationId
  readonly authorizeUrl: string
  readonly tokenUrl: string
  readonly clientId: string
  readonly clientSecret: string
  readonly scopes: readonly string[]
  readonly pkce: boolean
}

export type PendingState = {
  readonly state: string
  readonly integrationId: IntegrationId
  readonly userId: string
  readonly projectId: string | null
  /** Sealed with AES-256-GCM and bound to (user, state): never stored in the clear. */
  readonly sealedVerifier: string
  /** Fingerprint of the login session that started the flow. */
  readonly sessionBinding: string
  readonly redirectUri: string
  readonly expiresAt: string
}

/** The verifier is secret material: it is sealed for the row it belongs to. */
export function sealVerifier(
  verifier: string,
  env: Record<string, string | undefined>,
  userId: string,
  state: string,
): string | null {
  const secrets = encryptionSecrets(env)
  if (secrets.length === 0) return null
  return sealSecret(verifier, secrets[0], verifierAad(userId, state))
}

export function openVerifier(
  sealed: string,
  env: Record<string, string | undefined>,
  userId: string,
  state: string,
): string | null {
  return openSecret(sealed, encryptionSecrets(env), verifierAad(userId, state))
}

export interface AuthStateStore {
  insert(pending: PendingState, now: string): Promise<void>
  /**
   * Atomic and owner bound: returns the row exactly once, and never after it
   * expires. A stranger's attempt matches no row, so it neither succeeds nor
   * burns the state the real session is still using.
   */
  consume(state: string, userId: string, sessionBinding: string, now: string): Promise<PendingState | null>
}

export const STATE_TTL_SECONDS = 10 * 60

const VERCEL_AUTHORIZE = 'https://vercel.com/oauth/authorize'
const VERCEL_TOKEN = 'https://api.vercel.com/v2/oauth/access_token'

function env(record: Record<string, string | undefined>, key: string, fallback = ''): string {
  return (record[key] ?? fallback).trim()
}

/**
 * Vercel's OAuth endpoints are documented, but the client registration is the
 * operator's, so nothing is authorized until the id and secret exist. The URLs
 * are overridable so a change on their side is configuration, not a patch.
 */
export function oauthConfig(
  environment: Record<string, string | undefined>,
  integrationId: IntegrationId,
): OAuthConfig | null {
  if (integrationId === 'vercel') {
    const clientId = env(environment, 'VERCEL_OAUTH_CLIENT_ID')
    const clientSecret = env(environment, 'VERCEL_OAUTH_CLIENT_SECRET')
    if (!clientId || !clientSecret) return null
    return {
      integrationId,
      authorizeUrl: env(environment, 'VERCEL_OAUTH_AUTHORIZE_URL', VERCEL_AUTHORIZE),
      tokenUrl: env(environment, 'VERCEL_OAUTH_TOKEN_URL', VERCEL_TOKEN),
      clientId,
      clientSecret,
      // No scope is requested that the catalog does not declare.
      scopes: [],
      pkce: true,
    }
  }
  // Neon authorizes with an API key, not with a browser redirect.
  return null
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

export function randomState(): string {
  return crypto.randomBytes(32).toString('base64url')
}

export function buildAuthorizeUrl(
  config: OAuthConfig,
  input: { state: string; redirectUri: string; challenge: string },
): string {
  const url = new URL(config.authorizeUrl)
  url.searchParams.set('client_id', config.clientId)
  url.searchParams.set('redirect_uri', input.redirectUri)
  url.searchParams.set('state', input.state)
  url.searchParams.set('response_type', 'code')
  if (config.scopes.length > 0) url.searchParams.set('scope', config.scopes.join(' '))
  if (config.pkce) {
    url.searchParams.set('code_challenge', input.challenge)
    url.searchParams.set('code_challenge_method', 'S256')
  }
  return url.toString()
}

export type ExchangeResult =
  | { ok: true; accessToken: string; scopes: string[]; account: string | null }
  | { ok: false; reason: 'token_endpoint_rejected' | 'token_missing' | 'network_error'; status: number | null }

export async function exchangeCode(
  config: OAuthConfig,
  input: { code: string; verifier: string; redirectUri: string; fetch: HttpFetch },
): Promise<ExchangeResult> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: input.redirectUri,
  })
  if (config.pkce) form.set('code_verifier', input.verifier)

  let response: { status: number; json?: () => Promise<unknown> }
  try {
    response = await input.fetch(config.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    })
  } catch {
    return { ok: false, reason: 'network_error', status: null }
  }
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, reason: 'token_endpoint_rejected', status: response.status }
  }
  const body = (await response.json?.().catch(() => null)) as Record<string, unknown> | null
  const token = body && typeof body.access_token === 'string' ? body.access_token : ''
  if (!token) return { ok: false, reason: 'token_missing', status: response.status }
  const scopeText = body && typeof body.scope === 'string' ? body.scope : ''
  const scopes = scopeText.split(/[\s,]+/).filter((item) => item.length > 0)
  const account =
    body && typeof body.team_id === 'string'
      ? body.team_id
      : body && typeof body.user_id === 'string'
        ? body.user_id
        : null
  return { ok: true, accessToken: token, scopes, account }
}

export function sqlStateStore(sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>): AuthStateStore {
  return {
    async insert(pending, now) {
      await sql`
        INSERT INTO oauth_states (state, integration_id, user_id, project_id, code_verifier_sealed,
                                  session_binding, redirect_uri, created_at, expires_at)
        VALUES (${pending.state}, ${pending.integrationId}, ${pending.userId}, ${pending.projectId},
                ${pending.sealedVerifier}, ${pending.sessionBinding}, ${pending.redirectUri}, ${now}, ${pending.expiresAt})
      `
    },
    async consume(state, userId, sessionBinding, now) {
      const rows = (await sql`
        UPDATE oauth_states SET consumed_at = ${now}
        WHERE state = ${state} AND user_id = ${userId} AND session_binding = ${sessionBinding}
          AND consumed_at IS NULL AND expires_at > ${now}
        RETURNING state, integration_id, user_id, project_id, code_verifier_sealed, session_binding,
                  redirect_uri, expires_at
      `) as Array<Record<string, unknown>>
      const row = rows[0]
      if (!row) return null
      return {
        state: String(row.state),
        integrationId: row.integration_id as IntegrationId,
        userId: String(row.user_id),
        projectId: (row.project_id as string | null) ?? null,
        sealedVerifier: String(row.code_verifier_sealed),
        sessionBinding: String(row.session_binding),
        redirectUri: String(row.redirect_uri),
        expiresAt: String(row.expires_at),
      }
    },
  }
}
