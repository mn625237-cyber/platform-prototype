/**
 * The persistence half of the registry. Every function takes the `sql` tag as a
 * parameter so a test can drive the real logic over a recorded fake, and every
 * JSONB parameter carries an explicit cast.
 */

import type { IntegrationId, Risk } from './catalog.js'
import {
  canTransition,
  type Consent,
  type IntegrationState,
  type IntegrationStatus,
  type Probe,
} from './state.js'

export type SqlLike = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>

/**
 * Take the probe window in one statement. Two requests that arrive together
 * both run this UPDATE; the database evaluates the predicate, so exactly one of
 * them can win and the other must wait instead of racing a read.
 */
export async function claimProbe(
  sql: SqlLike,
  integrationId: IntegrationId,
  now: Date,
  minIntervalMs: number,
): Promise<boolean> {
  const cutoff = new Date(now.getTime() - minIntervalMs).toISOString()
  const rows = (await sql`
    INSERT INTO integrations (id, provider, status, consent, last_probe_at)
    VALUES (${integrationId}, ${integrationId}, 'disconnected', 'none', ${now.toISOString()})
    ON CONFLICT (id) DO UPDATE
      SET last_probe_at = ${now.toISOString()}
      WHERE integrations.last_probe_at IS NULL OR integrations.last_probe_at <= ${cutoff}
    RETURNING id
  `) as Array<{ id: string }>
  return rows.length > 0
}

export type ActionStatus = 'pending' | 'approved' | 'rejected' | 'executed' | 'failed'

export type ActionState = {
  readonly id: string
  readonly integrationId: string
  readonly action: string
  readonly risk: Risk
  readonly status: ActionStatus
  readonly actor: string
  readonly requestedBy: string | null
  readonly decidedBy: string | null
  readonly payload: unknown
  readonly result: unknown
  readonly createdAt: string
  readonly decidedAt: string | null
  readonly executedAt: string | null
}

export class IllegalTransitionError extends Error {
  constructor(from: IntegrationStatus, to: IntegrationStatus) {
    super(`illegal integration transition ${from} -> ${to}`)
    this.name = 'IllegalTransitionError'
  }
}

type StateRow = {
  id: string
  status: string
  consent: string
  credential_ref: string | null
  last_probe_at: string | null
  last_probe_ok: boolean | null
  last_detail: string | null
  updated_at: string | null
}

type ActionRow = {
  id: string
  integration_id: string
  action: string
  risk: string
  status: string
  actor: string
  requested_by: string | null
  decided_by: string | null
  payload: unknown
  result: unknown
  created_at: string
  decided_at: string | null
  executed_at: string | null
}

function toProbe(row: StateRow): Probe | null {
  if (!row.last_probe_at) return null
  return { ok: row.last_probe_ok === true, status: null, detail: row.last_detail ?? 'unknown', at: row.last_probe_at }
}

function toState(row: StateRow): IntegrationState {
  return {
    id: row.id as IntegrationId,
    consent: row.consent as Consent,
    credentialRef: row.credential_ref,
    lastProbe: toProbe(row),
    updatedAt: row.updated_at,
  }
}

function toAction(row: ActionRow): ActionState {
  return {
    id: row.id,
    integrationId: row.integration_id,
    action: row.action,
    risk: row.risk as Risk,
    status: row.status as ActionStatus,
    actor: row.actor,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    payload: row.payload ?? null,
    result: row.result ?? null,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    executedAt: row.executed_at,
  }
}

export async function listStates(sql: SqlLike): Promise<IntegrationState[]> {
  const rows = (await sql`
    SELECT id, status, consent, credential_ref, last_probe_at, last_probe_ok, last_detail, updated_at
    FROM integrations ORDER BY id
  `) as StateRow[]
  return rows.map(toState)
}

export async function getState(sql: SqlLike, id: IntegrationId): Promise<IntegrationState | null> {
  const rows = (await sql`
    SELECT id, status, consent, credential_ref, last_probe_at, last_probe_ok, last_detail, updated_at
    FROM integrations WHERE id = ${id} LIMIT 1
  `) as StateRow[]
  return rows.length > 0 ? toState(rows[0]) : null
}

async function readStatus(sql: SqlLike, id: IntegrationId): Promise<IntegrationStatus | null> {
  const rows = (await sql`SELECT status FROM integrations WHERE id = ${id} LIMIT 1`) as Array<{ status: string }>
  return rows.length > 0 ? (rows[0].status as IntegrationStatus) : null
}

export type StateUpdate = {
  readonly id: IntegrationId
  readonly status: IntegrationStatus
  readonly consent: Consent
  readonly credentialRef: string | null
  readonly probe: Probe | null
  readonly updatedAt: string
}

/** Writes a state only along an edge of the transition table. */
export async function saveState(sql: SqlLike, next: StateUpdate): Promise<void> {
  const current = await readStatus(sql, next.id)
  if (current && current !== next.status && !canTransition(current, next.status)) {
    throw new IllegalTransitionError(current, next.status)
  }
  const probeAt = next.probe ? next.probe.at : null
  const probeOk = next.probe ? next.probe.ok : null
  const probeDetail = next.probe ? next.probe.detail : null
  await sql`
    INSERT INTO integrations (id, provider, status, consent, credential_ref, last_probe_at, last_probe_ok, last_detail, updated_at)
    VALUES (${next.id}, ${next.id}, ${next.status}, ${next.consent}, ${next.credentialRef}, ${probeAt}, ${probeOk}, ${probeDetail}, ${next.updatedAt})
    ON CONFLICT (id) DO UPDATE SET
      status = EXCLUDED.status,
      consent = EXCLUDED.consent,
      credential_ref = EXCLUDED.credential_ref,
      -- A write that ran no probe must not erase the record of the last one, and
      -- must not erase the claim that keeps the next click waiting.
      last_probe_at = COALESCE(EXCLUDED.last_probe_at, integrations.last_probe_at),
      last_probe_ok = COALESCE(EXCLUDED.last_probe_ok, integrations.last_probe_ok),
      last_detail = COALESCE(EXCLUDED.last_detail, integrations.last_detail),
      updated_at = EXCLUDED.updated_at
  `
}

export type NewAction = {
  readonly integrationId: string
  readonly action: string
  readonly risk: Risk
  readonly actor: string
  /** The GitHub user id from the session. Resolved to `users.id` inside the insert. */
  readonly requestedBy: number | null
  readonly payload: unknown
}

export async function insertAction(sql: SqlLike, input: NewAction): Promise<ActionState> {
  const rows = (await sql`
    INSERT INTO integration_actions (integration_id, action, risk, actor, requested_by, payload, status)
    VALUES (
      ${input.integrationId}, ${input.action}, ${input.risk}, ${input.actor},
      (SELECT id FROM users WHERE github_user_id = ${input.requestedBy} LIMIT 1),
      ${JSON.stringify(input.payload ?? null)}::jsonb, 'pending'
    )
    RETURNING id, integration_id, action, risk, status, actor, requested_by, decided_by, payload, result, created_at, decided_at, executed_at
  `) as ActionRow[]
  return toAction(rows[0])
}

export async function getAction(sql: SqlLike, id: string): Promise<ActionState | null> {
  const rows = (await sql`
    SELECT id, integration_id, action, risk, status, actor, requested_by, decided_by, payload, result, created_at, decided_at, executed_at
    FROM integration_actions WHERE id = ${id} LIMIT 1
  `) as ActionRow[]
  return rows.length > 0 ? toAction(rows[0]) : null
}

export async function markDecision(
  sql: SqlLike,
  id: string,
  decision: 'approved' | 'rejected',
  decidedBy: string,
  at: string,
): Promise<ActionState | null> {
  const rows = (await sql`
    UPDATE integration_actions
    SET status = ${decision}, decided_by = ${decidedBy}, decided_at = ${at}
    WHERE id = ${id} AND status = 'pending'
    RETURNING id, integration_id, action, risk, status, actor, requested_by, decided_by, payload, result, created_at, decided_at, executed_at
  `) as ActionRow[]
  return rows.length > 0 ? toAction(rows[0]) : null
}

export async function markResult(
  sql: SqlLike,
  id: string,
  status: 'executed' | 'failed',
  result: unknown,
  at: string,
): Promise<ActionState | null> {
  const rows = (await sql`
    UPDATE integration_actions
    SET status = ${status}, result = ${JSON.stringify(result ?? null)}::jsonb, executed_at = ${at}
    WHERE id = ${id} AND status IN ('pending', 'approved')
    RETURNING id, integration_id, action, risk, status, actor, requested_by, decided_by, payload, result, created_at, decided_at, executed_at
  `) as ActionRow[]
  return rows.length > 0 ? toAction(rows[0]) : null
}

export async function listActions(
  sql: SqlLike,
  integrationId: string | null,
  limit: number,
): Promise<ActionState[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)))
  const rows = (integrationId
    ? await sql`
        SELECT id, integration_id, action, risk, status, actor, requested_by, decided_by, payload, result, created_at, decided_at, executed_at
        FROM integration_actions WHERE integration_id = ${integrationId}
        ORDER BY created_at DESC LIMIT ${safeLimit}
      `
    : await sql`
        SELECT id, integration_id, action, risk, status, actor, requested_by, decided_by, payload, result, created_at, decided_at, executed_at
        FROM integration_actions
        ORDER BY created_at DESC LIMIT ${safeLimit}
      `) as ActionRow[]
  return rows.map(toAction)
}
