import { json } from './_lib/http.js'
import * as authCallback from './_lib/routes/auth-callback.js'
import * as authLogin from './_lib/routes/auth-login.js'
import * as authLogout from './_lib/routes/auth-logout.js'
import * as authMe from './_lib/routes/auth-me.js'
import * as connections from './_lib/routes/connections.js'
import * as connectionsId from './_lib/routes/connections-id.js'
import * as connectionsIdTest from './_lib/routes/connections-id-test.js'
import * as integrations from './_lib/routes/integrations.js'
import * as integrationsAudit from './_lib/routes/integrations-audit.js'
import * as integrationsIdActions from './_lib/routes/integrations-id-actions.js'
import * as integrationsIdVerify from './_lib/routes/integrations-id-verify.js'
import * as integrationsActionDecide from './_lib/routes/integrations-actions-id-decide.js'
import * as oauthProviderCallback from './_lib/routes/oauth-provider-callback.js'
import * as oauthProviderStart from './_lib/routes/oauth-provider-start.js'
import * as projects from './_lib/routes/projects.js'
import * as projectsIdMessages from './_lib/routes/projects-id-messages.js'
import * as projectsIdProvision from './_lib/routes/projects-id-provision.js'
import * as tasks from './_lib/routes/tasks.js'
import * as tasksId from './_lib/routes/tasks-id.js'
import * as tasksIdCancel from './_lib/routes/tasks-id-cancel.js'
import * as tasksIdPublish from './_lib/routes/tasks-id-publish.js'
import * as tools from './_lib/routes/tools.js'
import * as toolsRun from './_lib/routes/tools-run.js'
import * as toolsCalls from './_lib/routes/tools-calls.js'
import * as toolsCallsIdDecide from './_lib/routes/tools-calls-id-decide.js'

export const config = { runtime: 'nodejs' as const }

export type Handler = (request: Request) => Promise<Response> | Response

/** A route is a path pattern plus the methods its module exports. `:` marks a parameter. */
export type RouteEntry = { pattern: string; module: Record<string, unknown> }

/**
 * The whole HTTP surface in one table, so the deployment stays inside the plan's
 * function limit. The handlers are unchanged; only where they are mounted moved.
 */
export const ROUTES: RouteEntry[] = [
  { pattern: 'auth/login', module: authLogin },
  { pattern: 'auth/callback', module: authCallback },
  { pattern: 'auth/logout', module: authLogout },
  { pattern: 'auth/me', module: authMe },
  { pattern: 'projects', module: projects },
  { pattern: 'projects/:id/messages', module: projectsIdMessages },
  { pattern: 'projects/:id/provision', module: projectsIdProvision },
  { pattern: 'tasks', module: tasks },
  { pattern: 'tasks/:id', module: tasksId },
  { pattern: 'tasks/:id/cancel', module: tasksIdCancel },
  { pattern: 'tasks/:id/publish', module: tasksIdPublish },
  { pattern: 'integrations', module: integrations },
  { pattern: 'integrations/audit', module: integrationsAudit },
  { pattern: 'integrations/:id/actions', module: integrationsIdActions },
  { pattern: 'integrations/:id/verify', module: integrationsIdVerify },
  { pattern: 'integrations/actions/:actionId/decide', module: integrationsActionDecide },
  { pattern: 'connections', module: connections },
  { pattern: 'connections/:id', module: connectionsId },
  { pattern: 'connections/:id/test', module: connectionsIdTest },
  { pattern: 'oauth/:provider/start', module: oauthProviderStart },
  { pattern: 'oauth/:provider/callback', module: oauthProviderCallback },
  { pattern: 'tools', module: tools },
  { pattern: 'tools/run', module: toolsRun },
  { pattern: 'tools/calls', module: toolsCalls },
  { pattern: 'tools/calls/:id/decide', module: toolsCallsIdDecide },
]

/** The path after `/api`, split and decoded; query string is left to the handler. */
export function segmentsOf(url: string): string[] {
  const path = new URL(url, 'http://localhost').pathname.replace(/^\/api(?=\/|$)/, '')
  return path.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment))
}

export type Match = { kind: 'handler'; handler: Handler } | { kind: 'method_not_allowed' } | { kind: 'not_found' }

/** Static segments win over parameters, so `tools/calls` never reads `:id` as `calls`. */
export function matchRoute(table: RouteEntry[], method: string, segments: string[]): Match {
  let pathFound = false
  for (const entry of table) {
    const parts = entry.pattern.split('/')
    if (parts.length !== segments.length) continue
    const fits = parts.every((part, index) => part.startsWith(':') || part === segments[index])
    if (!fits) continue
    pathFound = true
    const candidate = entry.module[method.toUpperCase()]
    if (typeof candidate === 'function') return { kind: 'handler', handler: candidate as Handler }
  }
  return pathFound ? { kind: 'method_not_allowed' } : { kind: 'not_found' }
}

export async function handleApiRequest(request: Request): Promise<Response> {
  const match = matchRoute(ROUTES, request.method, segmentsOf(request.url))
  if (match.kind === 'not_found') return json({ error: 'not_found' }, { status: 404 })
  if (match.kind === 'method_not_allowed') return json({ error: 'method_not_allowed' }, { status: 405 })
  return await match.handler(request)
}

export const GET = handleApiRequest
export const POST = handleApiRequest
export const PUT = handleApiRequest
export const PATCH = handleApiRequest
export const DELETE = handleApiRequest
export default handleApiRequest
