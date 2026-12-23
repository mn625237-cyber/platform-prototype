import { getSql } from './db.js'
import { probeTaskCommand } from './sandbox-probe.js'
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
  return {
    status: row.status as TaskStatus,
    launchId: text(checkpoint.launchId),
    launchPhase: (phase ?? 'none') as LaunchPhase,
    stopEpoch: epoch,
    stopAttemptToken: text(checkpoint.stopAttemptToken),
    commandId: text(checkpoint.commandId),
  }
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
