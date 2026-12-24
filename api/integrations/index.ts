import { getSessionFromRequest } from '../_lib/auth.js'
import { json, serverError, unauthorized } from '../_lib/http.js'
import { safeMessage } from '../_lib/redact.js'
import { listSpecs } from '../_lib/integrations/catalog.js'
import { emptyState } from '../_lib/integrations/state.js'
import { hasSecret, toView } from '../_lib/integrations/secrets.js'
import { listStates } from '../_lib/integrations/store.js'
import { liveDeps, type RouteDeps } from '../_lib/integrations/route-helpers.js'

export const config = { runtime: 'nodejs' as const }

export async function GET(req: Request): Promise<Response> {
  return await handleList(req, liveDeps())
}

export async function handleList(req: Request, deps: RouteDeps): Promise<Response> {
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  try {
    const states = await listStates(deps.sql())
    const byId = new Map(states.map((state) => [state.id, state]))
    const integrations = listSpecs().map((spec) => {
      const state = byId.get(spec.id) ?? emptyState(spec.id)
      const credentialPresent =
        spec.id === 'github' ? Boolean(session.gh_token) : hasSecret(deps.env, spec.credentialEnv)
      return toView({ spec, state, credentialPresent })
    })
    return json({ integrations })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to read integrations'))
  }
}
