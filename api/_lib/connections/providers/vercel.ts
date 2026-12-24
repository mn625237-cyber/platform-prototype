
/**
 * Vercel REST adapter. Every path below appears in Vercel's published OpenAPI
 * document (https://openapi.vercel.sh); nothing here is guessed. Results are
 * shaped on the server: the agent never receives a raw provider body.
 */
import type { HttpFetch } from '../types.js'

const API = 'https://api.vercel.com'

export type ProviderResult = { ok: true; data: unknown } | { ok: false; error: string; status: number | null }

export type ProviderContext = {
  readonly credential: string
  readonly fetch: HttpFetch
}

type Json = Record<string, unknown>

function num(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(parsed)))
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

async function call(
  ctx: ProviderContext,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json | null }> {
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${ctx.credential}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const json = (await response.json?.().catch(() => null)) as Json | null
  return { status: response.status, json }
}

function shapeProject(project: Json): Json {
  return {
    id: str(project.id),
    name: str(project.name),
    framework: project.framework === null ? null : str(project.framework),
    updatedAt: project.updatedAt ?? null,
    live: Boolean(project.latestDeployments ?? false),
  }
}

function shapeDeployment(item: Json): Json {
  return {
    uid: str(item.uid) || str(item.id),
    name: str(item.name),
    url: str(item.url),
    state: str(item.readyState) || str(item.state),
    target: item.target ?? null,
    createdAt: item.createdAt ?? item.created ?? null,
    source: str(item.source),
  }
}

export async function runVercelTool(
  toolId: string,
  args: Record<string, unknown>,
  ctx: ProviderContext,
): Promise<ProviderResult> {
  try {
    switch (toolId) {
      case 'vercel.projects.list': {
        const limit = num(args.limit, 20, 1, 100)
        const { status, json } = await call(ctx, 'GET', `/v10/projects?limit=${limit}`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        const projects = Array.isArray(json.projects) ? (json.projects as Json[]) : []
        return { ok: true, data: { count: projects.length, projects: projects.map(shapeProject) } }
      }
      case 'vercel.project.read': {
        const project = encodeURIComponent(str(args.project))
        const { status, json } = await call(ctx, 'GET', `/v9/projects/${project}`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        return { ok: true, data: shapeProject(json) }
      }
      case 'vercel.deployments.list': {
        const limit = num(args.limit, 20, 1, 100)
        const project = str(args.projectId)
        const query = `limit=${limit}${project ? `&projectId=${encodeURIComponent(project)}` : ''}`
        const { status, json } = await call(ctx, 'GET', `/v7/deployments?${query}`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        const deployments = Array.isArray(json.deployments) ? (json.deployments as Json[]) : []
        return { ok: true, data: { count: deployments.length, deployments: deployments.map(shapeDeployment) } }
      }
      case 'vercel.deployment.read': {
        const deployment = encodeURIComponent(str(args.deployment))
        const { status, json } = await call(ctx, 'GET', `/v13/deployments/${deployment}`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        return {
          ok: true,
          data: {
            ...shapeDeployment(json),
            projectId: str(json.projectId) || null,
            errorMessage: json.errorMessage ?? null,
          },
        }
      }
      case 'vercel.deployment.logs': {
        const deployment = encodeURIComponent(str(args.deployment))
        const limit = num(args.limit, 50, 1, 100)
        const { status, json } = await call(ctx, 'GET', `/v3/deployments/${deployment}/events?limit=${limit}`)
        if (status !== 200 || !Array.isArray(json)) return { ok: false, error: 'provider_rejected', status }
        const events = (json as Json[]).slice(0, limit).map((event) => ({
          type: str(event.type),
          created: event.created ?? null,
          // Text can be long; the gateway trims again, this is the first cut.
          text: str(event.text).slice(0, 400),
        }))
        return { ok: true, data: { count: events.length, events } }
      }
      case 'vercel.env.list': {
        const project = encodeURIComponent(str(args.project))
        const { status, json } = await call(ctx, 'GET', `/v10/projects/${project}/env`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        const envs = Array.isArray(json.envs) ? (json.envs as Json[]) : []
        // Names and targets only: a value never leaves the provider.
        return {
          ok: true,
          data: { count: envs.length, envs: envs.map((item) => ({ key: str(item.key), target: item.target ?? null, type: str(item.type) })) },
        }
      }
      case 'vercel.deployment.cancel': {
        const deployment = encodeURIComponent(str(args.deployment))
        const { status, json } = await call(ctx, 'PATCH', `/v12/deployments/${deployment}/cancel`)
        if (status !== 200 || !json) return { ok: false, error: 'provider_rejected', status }
        return { ok: true, data: { uid: str(json.uid) || null, state: str(json.readyState) || null } }
      }
      case 'vercel.deployment.create': {
        const body: Json = { name: str(args.project) }
        if (str(args.ref)) body.gitSource = { ref: str(args.ref), type: 'branch' }
        const { status, json } = await call(ctx, 'POST', '/v13/deployments', body)
        if (status < 200 || status >= 300 || !json) return { ok: false, error: 'provider_rejected', status }
        return { ok: true, data: shapeDeployment(json) }
      }
      case 'vercel.connection.probe': {
        const probe = await probeVercel(ctx)
        if (probe.ok) return { ok: true, data: { provider: 'vercel', account: probe.account, scope: 'identity:read' } }
        // 401/403 is a rejected credential, not a broken endpoint.
        const rejected = probe.status === 401 || probe.status === 403
        return { ok: false, error: rejected ? 'unauthorized' : 'provider_rejected', status: probe.status }
      }
      case 'vercel.project.promote': {
        const project = encodeURIComponent(str(args.project))
        const deployment = encodeURIComponent(str(args.deployment))
        const { status, json } = await call(ctx, 'POST', `/v10/projects/${project}/promote/${deployment}`)
        if (status < 200 || status >= 300 || !json) return { ok: false, error: 'provider_rejected', status }
        return { ok: true, data: { previousDeployment: json.previousDeployment ?? null } }
      }
      default:
        return { ok: false, error: 'unknown_tool', status: null }
    }
  } catch {
    return { ok: false, error: 'network_error', status: null }
  }
}

export async function probeVercel(ctx: ProviderContext): Promise<{ ok: boolean; status: number | null; account: string | null }> {
  try {
    const { status, json } = await call(ctx, 'GET', '/v2/user')
    if (status !== 200 || !json) return { ok: false, status, account: null }
    const user = (json.user ?? {}) as Json
    return { ok: true, status, account: str(user.username) || str(user.email) || null }
  } catch {
    return { ok: false, status: null, account: null }
  }
}
