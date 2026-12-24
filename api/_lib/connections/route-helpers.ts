import { getSql } from '../db.js'
import { json } from '../http.js'
import type { GatewayDeps } from './gateway.js'
import { sqlConnectionsStore } from './sql-store.js'
import type { ConnectionsStore, HttpFetch, SqlLike } from './types.js'

export type ConnectionRouteDeps = {
  readonly sql: () => SqlLike
  readonly env: Record<string, string | undefined>
  readonly now: () => Date
  readonly fetch: HttpFetch
  readonly query?: (dsn: string, text: string, limit: number) => Promise<unknown>
  /** Injected by tests; production always derives the SQL store from `sql()`. */
  readonly store?: ConnectionsStore
  readonly userIdFor?: (githubUserId: number) => Promise<string | null>
}

export function storeFor(deps: ConnectionRouteDeps): ConnectionsStore {
  return deps.store ?? sqlConnectionsStore(deps.sql())
}

export function liveConnectionDeps(): ConnectionRouteDeps {
  return {
    sql: () => getSql() as unknown as SqlLike,
    env: process.env as Record<string, string | undefined>,
    now: () => new Date(),
    fetch: globalThis.fetch as unknown as HttpFetch,
    query: async (dsn, text, limit) => {
      const { neon } = await import('@neondatabase/serverless')
      const client = neon(dsn)
      const rows = (await client.query(text)) as unknown[]
      return { count: rows.length, rows: rows.slice(0, limit) }
    },
  }
}

export function gatewayDeps(deps: ConnectionRouteDeps): GatewayDeps {
  return {
    store: storeFor(deps),
    env: deps.env,
    now: deps.now,
    fetch: deps.fetch,
    ...(deps.query ? { query: deps.query } : {}),
  }
}

/** The session carries a GitHub id; every row is keyed by the user row's UUID. */
export async function resolveUserId(sql: SqlLike, githubUserId: number): Promise<string | null> {
  const rows = (await sql`
    SELECT id FROM users WHERE github_user_id = ${githubUserId} LIMIT 1
  `) as Array<{ id: string }>
  return rows[0]?.id ?? null
}

export async function requireUser(
  deps: ConnectionRouteDeps,
  session: { sub: number },
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const userId = deps.userIdFor ? await deps.userIdFor(session.sub) : await resolveUserId(deps.sql(), session.sub)
  if (!userId) return { ok: false, response: json({ error: 'user_not_provisioned' }, { status: 403 }) }
  return { ok: true, userId }
}

export function pathParam(req: Request, pattern: RegExp): string | null {
  const match = pattern.exec(new URL(req.url).pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

/**
 * The public origin of the app. A configured value wins over the request host, so
 * a forged Host header can never steer a redirect or a redirect_uri.
 */
export function appOrigin(deps: ConnectionRouteDeps, req: Request): string {
  const configured = (deps.env.APP_ORIGIN ?? '').trim()
  if (configured) return configured.replace(/\/+$/, '')
  return new URL(req.url).origin
}

export function limitFrom(value: string | null, fallback: number, min: number, max: number): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(parsed)))
}
