import { getSessionFromRequest } from '../_lib/auth.js'
import { json, serverError, unauthorized } from '../_lib/http.js'
import { safeMessage } from '../_lib/redact.js'
import { listSpecs } from '../_lib/integrations/catalog.js'
import { toActionView } from '../_lib/integrations/secrets.js'
import { listActions } from '../_lib/integrations/store.js'
import { liveDeps, type RouteDeps } from '../_lib/integrations/route-helpers.js'

export const config = { runtime: 'nodejs' as const }

const DEFAULT_LIMIT = 20

function parseLimit(raw: string | null): number {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LIMIT
  return Math.min(100, Math.trunc(value))
}

export async function GET(req: Request): Promise<Response> {
  return await handleAudit(req, liveDeps())
}

export async function handleAudit(req: Request, deps: RouteDeps): Promise<Response> {
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  try {
    const limit = parseLimit(new URL(req.url).searchParams.get('limit'))
    const actions = await listActions(deps.sql(), null, limit)
    return json({ entries: actions.map((action) => toActionView(action, deps.env, listSpecs())) })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to read the audit log'))
  }
}
