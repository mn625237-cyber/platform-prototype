import type { ProviderResult, ProviderContext } from './vercel.js'

/**
 * Neon adapter. Management calls use the documented API v2 paths; the SQL tools
 * use a connection string the user supplies, so reading a schema never requires
 * an API key to hold database rights.
 */
const API = 'https://console.neon.tech/api/v2'

export type NeonCredential = { apiKey: string; dsn: string }

export function parseNeonCredential(raw: string): NeonCredential | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const apiKey = typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : ''
    const dsn = typeof parsed.dsn === 'string' ? parsed.dsn.trim() : ''
    if (!apiKey && !dsn) return null
    return { apiKey, dsn }
  } catch {
    // A bare string is treated as an API key: the form asks for one field at a time.
    const trimmed = raw.trim()
    return trimmed ? { apiKey: trimmed, dsn: '' } : null
  }
}

type Json = Record<string, unknown>

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(parsed)))
}

async function call(
  credential: NeonCredential,
  ctx: ProviderContext,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json | null }> {
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${credential.apiKey}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const json = (await response.json?.().catch(() => null)) as Json | null
  return { status: response.status, json }
}

const READ_ONLY = /^\s*(select|with|show|explain)\b/i

export function isReadOnlySql(text: string): boolean {
  const trimmed = text.trim().replace(/;\s*$/, '')
  if (trimmed.includes(';')) return false
  if (!READ_ONLY.test(trimmed)) return false
  // `select ... into` writes a table, `for update` takes locks, `call` runs a procedure.
  return !/\b(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|into|call|vacuum)\b/i.test(trimmed)
    && !/\bfor\s+(update|share)\b/i.test(trimmed)
}

export async function runNeonTool(
  toolId: string,
  args: Record<string, unknown>,
  ctx: ProviderContext & { query?: (dsn: string, text: string, limit: number) => Promise<unknown> },
): Promise<ProviderResult> {
  const credential = parseNeonCredential(ctx.credential)
  if (!credential) return { ok: false, error: 'credential_unreadable', status: null }
  try {
    switch (toolId) {
      case 'neon.projects.list': {
        const limit = num(args.limit, 20, 1, 100)
        const { status, json } = await call(credential, ctx, 'GET', `/projects?limit=${limit}`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        const projects = Array.isArray(json.projects) ? (json.projects as Json[]) : []
        return {
          ok: true,
          data: {
            count: projects.length,
            projects: projects.map((project) => ({
              id: str(project.id),
              name: str(project.name),
              region: str(project.region_id) || null,
              createdAt: project.created_at ?? null,
            })),
          },
        }
      }
      case 'neon.branches.list': {
        const projectId = encodeURIComponent(str(args.projectId))
        const { status, json } = await call(credential, ctx, 'GET', `/projects/${projectId}/branches`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        const branches = Array.isArray(json.branches) ? (json.branches as Json[]) : []
        return {
          ok: true,
          data: {
            count: branches.length,
            branches: branches.map((branch) => ({
              id: str(branch.id),
              name: str(branch.name),
              primary: Boolean(branch.primary),
              createdAt: branch.created_at ?? null,
            })),
          },
        }
      }
      case 'neon.databases.list': {
        const projectId = encodeURIComponent(str(args.projectId))
        const branchId = encodeURIComponent(str(args.branchId))
        const { status, json } = await call(credential, ctx, 'GET', `/projects/${projectId}/branches/${branchId}/databases`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        const databases = Array.isArray(json.databases) ? (json.databases as Json[]) : []
        return {
          ok: true,
          data: {
            count: databases.length,
            databases: databases.map((database) => ({
              id: str(database.id),
              name: str(database.name),
              owner: str(database.owner_name) || null,
            })),
          },
        }
      }
      case 'neon.operations.list': {
        const projectId = encodeURIComponent(str(args.projectId))
        const limit = num(args.limit, 20, 1, 100)
        const { status, json } = await call(credential, ctx, 'GET', `/projects/${projectId}/operations?limit=${limit}`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        const operations = Array.isArray(json.operations) ? (json.operations as Json[]) : []
        return {
          ok: true,
          data: {
            count: operations.length,
            operations: operations.map((operation) => ({
              id: str(operation.id),
              action: str(operation.action),
              status: str(operation.status),
            })),
          },
        }
      }
      case 'neon.branch.create': {
        const projectId = encodeURIComponent(str(args.projectId))
        const body = str(args.name) ? { branch: { name: str(args.name) } } : {}
        const { status, json } = await call(credential, ctx, 'POST', `/projects/${projectId}/branches`, body)
        if (status < 200 || status >= 300 || !json) return { ok: false, error: 'provider_rejected', status }
        const branch = (json.branch ?? {}) as Json
        return { ok: true, data: { id: str(branch.id), name: str(branch.name) } }
      }
      case 'neon.sql.read':
      case 'neon.sql.write': {
        const sqlText = str(args.sql)
        if (!sqlText) return { ok: false, error: 'missing_sql', status: null }
        if (toolId === 'neon.sql.read' && !isReadOnlySql(sqlText)) {
          return { ok: false, error: 'not_read_only', status: null }
        }
        if (!credential.dsn) return { ok: false, error: 'no_database_dsn', status: null }
        if (!ctx.query) return { ok: false, error: 'no_query_runtime', status: null }
        const limit = toolId === 'neon.sql.read' ? 50 : 1
        const rows = await ctx.query(credential.dsn, sqlText, limit)
        return { ok: true, data: rows }
      }
      case 'neon.connection.probe': {
        const probe = await probeNeon(ctx)
        if (probe.ok) return { ok: true, data: { provider: 'neon', account: probe.account, scope: 'identity:read' } }
        const rejected = probe.status === 401 || probe.status === 403
        return { ok: false, error: rejected ? 'unauthorized' : 'provider_rejected', status: probe.status }
      }
      default:
        return { ok: false, error: 'unknown_tool', status: null }
    }
  } catch {
    return { ok: false, error: 'network_error', status: null }
  }
}

export async function probeNeon(
  ctx: ProviderContext,
): Promise<{ ok: boolean; status: number | null; account: string | null }> {
  const credential = parseNeonCredential(ctx.credential)
  if (!credential || !credential.apiKey) return { ok: false, status: null, account: null }
  try {
    const { status, json } = await call(credential, ctx, 'GET', '/projects?limit=1')
    if (status !== 200 || !json) return { ok: false, status, account: null }
    const projects = Array.isArray(json.projects) ? (json.projects as Json[]) : []
    return { ok: true, status, account: projects.length > 0 ? str((projects[0] as Json).name) || null : null }
  } catch {
    return { ok: false, status: null, account: null }
  }
}
