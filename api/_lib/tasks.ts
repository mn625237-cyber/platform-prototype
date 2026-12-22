import { getSql } from './db.js'
import { probeTaskCommand } from './sandbox-probe.js'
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

export async function updateTaskStatus(params: {
  taskId: string
  status: TaskStatus
  errorMessage?: string | null
  checkpoint?: unknown
}): Promise<void> {
  const sql = getSql()
  const isStart = params.status === 'running'
  const isFinish = params.status === 'completed' || params.status === 'failed' || params.status === 'cancelled'
  await sql`
    UPDATE tasks SET
      status = ${params.status},
      error_message = COALESCE(${params.errorMessage ?? null}, error_message),
      checkpoint = COALESCE(${params.checkpoint ? JSON.stringify(params.checkpoint) : null}::jsonb, checkpoint),
      updated_at = now(),
      started_at = CASE WHEN ${isStart} AND started_at IS NULL THEN now() ELSE started_at END,
      finished_at = CASE WHEN ${isFinish} THEN now() ELSE finished_at END
    WHERE id = ${params.taskId}
  `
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
