import { getSessionFromRequest } from '../../_lib/auth.js'
import { badRequest, json, notFound, originOkStrict, serverError, unauthorized } from '../../_lib/http.js'
import { safeMessage } from '../../_lib/redact.js'
import { findSpec } from '../../_lib/integrations/catalog.js'
import { emptyState } from '../../_lib/integrations/state.js'
import { toView } from '../../_lib/integrations/secrets.js'
import { IllegalTransitionError, getState, saveState } from '../../_lib/integrations/store.js'
import { liveDeps, pathParam, type RouteDeps } from '../../_lib/integrations/route-helpers.js'
import { verifyIntegration } from '../../_lib/integrations/verify.js'

export const config = { runtime: 'nodejs' as const }

/** A probe is an outbound call to the provider: a click loop must not hammer it. */
const PROBE_MIN_INTERVAL_MS = 5000

export async function POST(req: Request): Promise<Response> {
  return await handleVerify(req, liveDeps())
}

export async function handleVerify(req: Request, deps: RouteDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const id = pathParam(req, /\/api\/integrations\/([^/]+)\/verify$/)
  if (!id) return badRequest('Missing integration id')
  const spec = findSpec(id)
  if (!spec) return notFound('Unknown integration')

  try {
    const sql = deps.sql()
    const stored = await getState(sql, spec.id)
    const lastProbeAt = stored?.lastProbe ? Date.parse(stored.lastProbe.at) : Number.NaN
    if (Number.isFinite(lastProbeAt)) {
      const elapsed = deps.now().getTime() - lastProbeAt
      if (elapsed < PROBE_MIN_INTERVAL_MS) {
        return json(
          {
            error: 'probe_throttled',
            retry_after_seconds: Math.max(1, Math.ceil((PROBE_MIN_INTERVAL_MS - elapsed) / 1000)),
          },
          { status: 429 },
        )
      }
    }
    const consent = stored ? stored.consent : 'none'
    const outcome = await verifyIntegration({
      integrationId: spec.id,
      consent,
      sessionToken: session.gh_token ?? null,
      env: deps.env,
      fetch: deps.fetch,
      now: deps.now,
    })
    if (!outcome.ok) return notFound('Unknown integration')

    try {
      await saveState(sql, {
        id: spec.id,
        status: outcome.status,
        consent,
        credentialRef: spec.credentialEnv,
        probe: outcome.probe,
        updatedAt: outcome.probe.at,
      })
    } catch (e) {
      // An illegal edge is a caller bug, not a provider failure: say so instead of
      // reporting a state the table would never allow.
      if (e instanceof IllegalTransitionError) return serverError('Integration state transition refused')
      throw e
    }

    const after = await getState(sql, spec.id)
    return json({
      integration: toView({
        spec,
        state: after ?? emptyState(spec.id),
        credentialPresent: outcome.credentialPresent,
      }),
    })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to verify the integration'))
  }
}
