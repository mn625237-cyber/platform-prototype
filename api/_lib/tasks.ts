import { getSql, type Sql } from './db.js'
import { safeMessage } from './redact.js'
import { claimUnconfirmedNotice } from './task-notice.js'
import { CANCEL_STILL_RUNNING_MESSAGE, CANCEL_UNPROVEN_MESSAGE } from './task-cancel.js'
import { probeTaskCommand } from './sandbox-probe.js'
import { indexDefAllowsCancelling } from './task-cancel-flow.js'
import {
  assertNotGenericTerminalWrite,
  createSqlTerminalWriter,
  markTerminal,
  type AttemptClaim,
  type LaunchPhase,
  type LifecycleFacts,
  type MarkTerminalResult,
  type TerminalProof,
  type TerminalTarget,
} from './task-transitions.js'
import {
  createGuardedTask,
  createSqlTaskStore,
  type CreateTaskOutcome,
  type TaskRow,
  type TaskStatus,
} from './task-guard.js'

export {
  ACTIVE_TASK_INDEX_NAME,
  activeTaskConflictBody,
  createGuardedTask,
  createSqlTaskStore,
  duplicateKeyBody,
  guardMissingBody,
  isTerminalStatus,
  needsAttentionBody,
  validateActiveTaskIndexState,
  type CreateTaskOutcome,
  type ActiveTaskIndexState,
  type IndexReadiness,
  type LivenessState,
  type TaskRow,
  type TaskStatus,
  type TaskStore,
} from './task-guard.js'

export async function createTask(params: {
  projectId: string
  goal: string
  idempotencyKey: string
}): Promise<CreateTaskOutcome> {
  return createGuardedTask(params, {
    store: createSqlTaskStore(getSql()),
    probe: (task) => probeTaskCommand(task.checkpoint),
  })
}

export async function getTaskById(taskId: string): Promise<TaskRow | null> {
  const sql = getSql()
  const rows = (await sql`
    SELECT id, idempotency_key, project_id, goal, status, checkpoint, error_message,
           created_at, updated_at, started_at, finished_at
    FROM tasks WHERE id = ${taskId}
    LIMIT 1
  `) as TaskRow[]
  return rows[0] ?? null
}

export async function getTaskForUser(taskId: string, githubUserId: number): Promise<TaskRow | null> {
  const sql = getSql()
  const rows = (await sql`
    SELECT t.id, t.idempotency_key, t.project_id, t.goal, t.status, t.checkpoint, t.error_message,
           t.created_at, t.updated_at, t.started_at, t.finished_at
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
    JOIN users u ON u.id = p.user_id
    WHERE t.id = ${taskId} AND u.github_user_id = ${githubUserId}
    LIMIT 1
  `) as TaskRow[]
  return rows[0] ?? null
}

/**
 * Returns true only when this call performed the transition. Passing
 * `expectedStatuses` makes the update conditional, so two concurrent polls cannot
 * both finalize the task and write the assistant message twice.
 */
export async function updateTaskStatus(params: {
  taskId: string
  status: TaskStatus
  errorMessage?: string | null
  checkpoint?: unknown
  expectedStatuses?: TaskStatus[]
}): Promise<boolean> {
  assertNotGenericTerminalWrite(params.status)
  const sql = getSql()
  const isStart = params.status === 'running'
  const isFinish = params.status === 'completed' || params.status === 'failed' || params.status === 'cancelled'
  const rows = params.expectedStatuses && params.expectedStatuses.length > 0
    ? (await sql`
        UPDATE tasks SET
          status = ${params.status},
          error_message = COALESCE(${params.errorMessage ?? null}, error_message),
          checkpoint = COALESCE(${params.checkpoint ? JSON.stringify(params.checkpoint) : null}::jsonb, checkpoint),
          updated_at = now(),
          started_at = CASE WHEN ${isStart} AND started_at IS NULL THEN now() ELSE started_at END,
          finished_at = CASE WHEN ${isFinish} THEN now() ELSE finished_at END
        WHERE id = ${params.taskId} AND status = ANY(${params.expectedStatuses})
        RETURNING id
      `) as { id: string }[]
    : (await sql`
        UPDATE tasks SET
          status = ${params.status},
          error_message = COALESCE(${params.errorMessage ?? null}, error_message),
          checkpoint = COALESCE(${params.checkpoint ? JSON.stringify(params.checkpoint) : null}::jsonb, checkpoint),
          updated_at = now(),
          started_at = CASE WHEN ${isStart} AND started_at IS NULL THEN now() ELSE started_at END,
          finished_at = CASE WHEN ${isFinish} THEN now() ELSE finished_at END
        WHERE id = ${params.taskId}
        RETURNING id
      `) as { id: string }[]
  return rows.length > 0
}

/** Test-and-set for the "this run could not be confirmed" notice; see task-notice. */
export async function markRunUnconfirmed(params: {
  taskId: string
  errorMessage: string
  checkpoint: unknown
  /** Why reconciliation held the row; stored with the notice. */
  audit?: Record<string, unknown>
  /** Injectable for tests; defaults to the real connection. */
  sql?: Sql
}): Promise<boolean> {
  return claimUnconfirmedNotice(params.sql ?? getSql(), params)
}

/** Updates only the checkpoint of an already-final row (no status change). */
export async function updateFinalCheckpoint(params: {
  taskId: string
  status: TaskStatus
  checkpoint: unknown
}): Promise<boolean> {
  const sql = getSql()
  const rows = (await sql`
    UPDATE tasks SET checkpoint = ${JSON.stringify(params.checkpoint)}::jsonb, updated_at = now()
    WHERE id = ${params.taskId} AND status = ${params.status}
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/**
 * The lifecycle facts a terminal write is conditional on. Until migration 003
 * adds dedicated columns they live in the checkpoint JSONB.
 */
export async function readLifecycleFacts(taskId: string): Promise<LifecycleFacts | null> {
  const sql = getSql()
  const rows = (await sql`
    SELECT status, checkpoint FROM tasks WHERE id = ${taskId} LIMIT 1
  `) as { status: string; checkpoint: unknown }[]
  const row = rows[0]
  if (!row) return null
  const checkpoint = (typeof row.checkpoint === 'object' && row.checkpoint !== null
    ? (row.checkpoint as Record<string, unknown>)
    : {}) as Record<string, unknown>
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value.length > 0 ? value : null
  const phase = text(checkpoint.launchPhase)
  const epochRaw = checkpoint.stopEpoch
  const epoch = typeof epochRaw === 'number' && Number.isFinite(epochRaw)
    ? epochRaw
    : typeof epochRaw === 'string' && /^\d+$/.test(epochRaw)
      ? Number(epochRaw)
      : 0
  const outcome = text(checkpoint.stopAttemptOutcome)
  const attemptsRaw = checkpoint.stopAttempts
  const attempts =
    typeof attemptsRaw === 'number' && Number.isFinite(attemptsRaw)
      ? attemptsRaw
      : typeof attemptsRaw === 'string' && /^\d+$/.test(attemptsRaw)
        ? Number(attemptsRaw)
        : 0
  return {
    status: row.status as TaskStatus,
    launchId: text(checkpoint.launchId),
    launchPhase: (phase ?? 'none') as LaunchPhase,
    stopEpoch: epoch,
    stopAttemptToken: text(checkpoint.stopAttemptToken),
    stopAttemptOutcome:
      outcome === 'proved' || outcome === 'still_running' || outcome === 'unknown' ? outcome : null,
    stopAttempts: attempts,
    cancelExhausted: checkpoint.cancelExhausted === true,
    commandId: text(checkpoint.commandId),
  }
}

export type StopClaimResult =
  | { ok: true; epoch: number; token: string }
  | { ok: false; reason: 'closed' | 'exhausted' | 'unsupported' | 'state_unverified' }

let indexReservesCancelling = false

/**
 * `cancelling` must stay inside the partial unique index, otherwise moving a row
 * there releases the project lock while the agent may still run. Until migration
 * 003 is applied the cancel path refuses to claim instead of opening that window.
 *
 * A failed probe is not the same answer as "not migrated": the first is an
 * infrastructure fault (retryable, reported as such), the second is a known state
 * of the database. Conflating them hides real outages behind a migration message.
 */
async function reservingIndex(): Promise<'ready' | 'unsupported' | 'unknown'> {
  if (indexReservesCancelling) return 'ready'
  try {
    const rows = (await getSql()`
      SELECT pg_get_indexdef(to_regclass('public.uniq_tasks_active_project')) AS def
    `) as { def: string | null }[]
    if (!indexDefAllowsCancelling(rows[0]?.def)) return 'unsupported'
    indexReservesCancelling = true
    return 'ready'
  } catch (e) {
    console.error(
      JSON.stringify({
        where: 'tasks/claim-stop',
        kind: 'index_probe_failed',
        name: e instanceof Error ? e.name : typeof e,
        // Retained logs are a distribution channel too: a driver message can quote
        // the connection string.
        message: safeMessage(e, '').slice(0, 160),
        ts: Date.now(),
      }),
    )
    return 'unknown'
  }
}

/**
 * Claims the single open stop attempt for a task, atomically.
 *
 * The row moves to `cancelling` and gains a new epoch and token in the same
 * statement, so two concurrent cancels can never both signal: the second one
 * sees the open token and is refused. Re-claiming is only allowed after the
 * previous attempt reported `still_running` (positive evidence the group is
 * still ours), never after `unknown`.
 */
export async function claimStopAttempt(params: {
  taskId: string
  maxAttempts: number
}): Promise<StopClaimResult> {
  const index = await reservingIndex()
  if (index === 'unsupported') return { ok: false, reason: 'unsupported' }
  if (index === 'unknown') return { ok: false, reason: 'state_unverified' }
  const sql = getSql()
  const token = crypto.randomUUID()
  const rows = (await sql`
    UPDATE tasks SET
      status = 'cancelling',
      checkpoint = COALESCE(checkpoint, '{}'::jsonb) || jsonb_build_object(
        'stopEpoch', COALESCE(NULLIF(checkpoint->>'stopEpoch', '')::int, 0) + 1,
        -- jsonb_build_object takes "any", so a bare parameter has no type context
        -- and PostgreSQL rejects it with 42P18. Every placeholder is cast.
        'stopAttemptToken', ${token}::text,
        'stopAttemptOutcome', NULL::text,
        'stopAttempts', COALESCE(NULLIF(checkpoint->>'stopAttempts', '')::int, 0) + 1,
        'cancelExhausted', false::boolean
      ),
      updated_at = now()
    WHERE id = ${params.taskId}
      AND status IN ('queued', 'running', 'cancelling')
      AND COALESCE(checkpoint->>'cancelExhausted', 'false') <> 'true'
      AND COALESCE(NULLIF(checkpoint->>'stopAttempts', '')::int, 0) < ${params.maxAttempts}::int
      AND (
        COALESCE(checkpoint->>'stopAttemptToken', '') = ''
        OR COALESCE(checkpoint->>'stopAttemptOutcome', '') = 'still_running'
      )
    RETURNING (checkpoint->>'stopEpoch') AS epoch, (checkpoint->>'stopAttemptToken') AS token
  `) as { epoch: string; token: string }[]
  const row = rows[0]
  if (!row) {
    const facts = await readLifecycleFacts(params.taskId)
    if (!facts) return { ok: false, reason: 'closed' }
    if (facts.status !== 'queued' && facts.status !== 'running' && facts.status !== 'cancelling') {
      return { ok: false, reason: 'closed' }
    }
    return { ok: false, reason: 'exhausted' }
  }
  return { ok: true, epoch: Number(row.epoch), token: row.token }
}

/** Updates the visible error without touching the status (never un-reserves). */
export async function setTaskNotice(params: {
  taskId: string
  errorMessage: string
  expectedStatuses: TaskStatus[]
}): Promise<boolean> {
  const sql = getSql()
  const rows = (await sql`
    UPDATE tasks SET error_message = ${params.errorMessage}, updated_at = now()
    WHERE id = ${params.taskId} AND status = ANY(${params.expectedStatuses})
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}

/** Records how an attempt ended, and parks the row once the budget is spent. */
export async function recordStopOutcome(params: {
  taskId: string
  token: string
  outcome: 'proved' | 'still_running' | 'unknown'
  maxAttempts: number
}): Promise<void> {
  const sql = getSql()
  await sql`
    UPDATE tasks SET
      checkpoint = COALESCE(checkpoint, '{}'::jsonb) || jsonb_build_object(
        'stopAttemptOutcome', ${params.outcome}::text,
        'cancelExhausted',
          ${params.outcome}::text <> 'proved'
          AND COALESCE(NULLIF(checkpoint->>'stopAttempts', '')::int, 0) >= ${params.maxAttempts}::int
      ),
      error_message = CASE
        WHEN ${params.outcome}::text = 'proved' THEN error_message
        ELSE ${params.outcome === 'still_running' ? CANCEL_STILL_RUNNING_MESSAGE : CANCEL_UNPROVEN_MESSAGE}::text
      END,
      updated_at = now()
    WHERE id = ${params.taskId}
      AND status = 'cancelling'
      AND checkpoint->>'stopAttemptToken' = ${params.token}::text
  `
}

/**
 * The only way to finish a task. The decision is made against the facts the
 * caller observed, and the write is a single conditional statement.
 */
export async function markTerminalTask(params: {
  taskId: string
  target: TerminalTarget
  proof: TerminalProof
  claim?: AttemptClaim
  errorMessage?: string | null
  checkpointPatch?: Record<string, unknown>
}): Promise<MarkTerminalResult> {
  const facts = await readLifecycleFacts(params.taskId)
  if (!facts) return { ok: false, reason: 'task-missing' }
  return await markTerminal(createSqlTerminalWriter(getSql()), {
    taskId: params.taskId,
    target: params.target,
    facts,
    proof: params.proof,
    ...(params.claim ? { claim: params.claim } : {}),
    ...(params.errorMessage === undefined ? {} : { errorMessage: params.errorMessage }),
    ...(params.checkpointPatch ? { checkpointPatch: params.checkpointPatch } : {}),
  })
}

export async function addMessage(params: {
  projectId: string
  taskId?: string | null
  role: 'user' | 'assistant' | 'system'
  text: string
  opencodeMessageId?: string | null
}): Promise<void> {
  const sql = getSql()
  await sql`
    INSERT INTO messages (project_id, task_id, role, text, opencode_message_id)
    VALUES (${params.projectId}, ${params.taskId ?? null}, ${params.role}, ${params.text}, ${params.opencodeMessageId ?? null})
  `
}

export type MessageRow = {
  id: string
  role: string
  text: string
  task_id: string | null
  created_at: string
}

export async function listMessages(projectId: string, limit = 200): Promise<MessageRow[]> {
  const sql = getSql()
  const rows = (await sql`
    SELECT id, role, text, task_id, created_at
    FROM messages
    WHERE project_id = ${projectId}
    ORDER BY created_at ASC
    LIMIT ${limit}
  `) as MessageRow[]
  return rows
}
