/**
 * The approval gate. A request that changes anything outside this product waits
 * for a human; a request nobody implemented is refused with that reason instead
 * of being reported as done.
 */

import { findSpec, isDeclared, type IntegrationSpec, type Risk } from './catalog.js'
import { getAction, insertAction, markDecision, markResult, type ActionState, type SqlLike } from './store.js'

export type ExecutorInput = {
  readonly spec: IntegrationSpec
  readonly scopeId: string
  readonly payload: unknown
  readonly now: string
}

export type ExecutorResult = { readonly ok: boolean; readonly detail: string; readonly data?: unknown }
export type Executor = (input: ExecutorInput) => Promise<ExecutorResult>

/** Deliberately empty in this phase: nothing outside this product is executed yet. */
export const EXECUTORS: Readonly<Record<string, Executor>> = {}

export type RequestContext = {
  readonly sql: SqlLike
  readonly now: () => Date
  readonly executors?: Readonly<Record<string, Executor>>
}

export type ActionRequest = {
  readonly integrationId: string
  readonly scopeId: string
  readonly risk: Risk
  readonly actor: string
  /** The GitHub user id from the session; the store resolves it to `users.id`. */
  readonly requestedBy: number | null
  readonly payload: unknown
}

export type Approver = { readonly id: string; readonly login: string }

export type Outcome =
  | { readonly ok: true; readonly kind: 'executed'; readonly action: ActionState; readonly detail: string }
  | { readonly ok: true; readonly kind: 'pending'; readonly action: ActionState }
  | { readonly ok: true; readonly kind: 'refused'; readonly reason: string; readonly action: ActionState | null }
  | { readonly ok: false; readonly reason: string }

/** Anything that is not a read waits for a human, without exception. */
export function requiresApproval(risk: Risk): boolean {
  return risk !== 'read'
}

function executorsOf(ctx: RequestContext): Readonly<Record<string, Executor>> {
  return ctx.executors ?? EXECUTORS
}

export async function requestAction(ctx: RequestContext, request: ActionRequest): Promise<Outcome> {
  const spec = findSpec(request.integrationId)
  if (!spec) return { ok: false, reason: 'unknown_integration' }
  if (!isDeclared(spec, request.scopeId)) return { ok: false, reason: 'scope_not_declared' }
  const declared = spec.scopes.find((scope) => scope.id === request.scopeId)
  if (!declared || declared.risk !== request.risk) return { ok: false, reason: 'risk_mismatch' }

  const at = ctx.now().toISOString()
  const action = await insertAction(ctx.sql, {
    integrationId: request.integrationId,
    action: request.scopeId,
    risk: request.risk,
    actor: request.actor,
    requestedBy: request.requestedBy,
    payload: request.payload,
  })

  if (requiresApproval(request.risk)) return { ok: true, kind: 'pending', action }

  const executor = executorsOf(ctx)[request.scopeId]
  if (!executor) {
    const settled = await markResult(ctx.sql, action.id, 'failed', { reason: 'executor_not_implemented' }, at)
    return { ok: true, kind: 'refused', reason: 'executor_not_implemented', action: settled ?? action }
  }

  let result: ExecutorResult
  try {
    result = await executor({ spec, scopeId: request.scopeId, payload: request.payload, now: at })
  } catch {
    const settled = await markResult(ctx.sql, action.id, 'failed', { reason: 'executor_error' }, at)
    return { ok: true, kind: 'refused', reason: 'executor_error', action: settled ?? action }
  }
  const settled = await markResult(
    ctx.sql,
    action.id,
    result.ok ? 'executed' : 'failed',
    { detail: result.detail, data: result.data ?? null },
    at,
  )
  if (!result.ok) {
    return { ok: true, kind: 'refused', reason: result.detail, action: settled ?? action }
  }
  return { ok: true, kind: 'executed', action: settled ?? action, detail: result.detail }
}

export async function decideAction(
  ctx: RequestContext,
  actionId: string,
  decision: 'approve' | 'reject',
  approver: Approver | null,
): Promise<Outcome> {
  const current = await getAction(ctx.sql, actionId)
  if (!current) return { ok: false, reason: 'unknown_action' }
  if (current.status !== 'pending') return { ok: false, reason: 'not_pending' }
  // A decision is an act with an author, including a rejection: the audit row
  // must name who made it.
  if (!approver || !approver.id) return { ok: false, reason: 'approval_requires_human' }
  // A read never needed a human, so approving one would re-run an action that
  // may already have run. Only actions that were held may be released.
  if (!requiresApproval(current.risk)) return { ok: false, reason: 'approval_not_required' }

  const at = ctx.now().toISOString()

  if (decision === 'reject') {
    const decided = await markDecision(ctx.sql, actionId, 'rejected', approver.login, at)
    if (!decided) return { ok: false, reason: 'not_pending' }
    return { ok: true, kind: 'refused', reason: 'rejected', action: decided }
  }

  const decided = await markDecision(ctx.sql, actionId, 'approved', approver.login, at)
  if (!decided) return { ok: false, reason: 'not_pending' }

  const executor = executorsOf(ctx)[decided.action]
  if (!executor) {
    const settled = await markResult(ctx.sql, actionId, 'failed', { reason: 'executor_not_implemented' }, at)
    return { ok: true, kind: 'refused', reason: 'executor_not_implemented', action: settled ?? decided }
  }

  const spec = findSpec(decided.integrationId)
  if (!spec) return { ok: false, reason: 'unknown_integration' }

  let result: ExecutorResult
  try {
    result = await executor({ spec, scopeId: decided.action, payload: decided.payload, now: at })
  } catch {
    const settled = await markResult(ctx.sql, actionId, 'failed', { reason: 'executor_error' }, at)
    return { ok: true, kind: 'refused', reason: 'executor_error', action: settled ?? decided }
  }
  const settled = await markResult(
    ctx.sql,
    actionId,
    result.ok ? 'executed' : 'failed',
    { detail: result.detail, data: result.data ?? null },
    at,
  )
  if (!result.ok) return { ok: true, kind: 'refused', reason: result.detail, action: settled ?? decided }
  return { ok: true, kind: 'executed', action: settled ?? decided, detail: result.detail }
}
