import { getSql } from './db.ts'

export type TaskRow = {
  id: string
  idempotency_key: string
  project_id: string
  goal: string
  status: string
  checkpoint: unknown
  error_message: string | null
  created_at: string
  updated_at: string
  started_at: string | null
  finished_at: string | null
}

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type CreateTaskResult =
  | { created: true; task: TaskRow }
  | { created: false; task: TaskRow }

export async function createTask(params: {
  projectId: string
  goal: string
  idempotencyKey: string
}): Promise<CreateTaskResult> {
  const sql = getSql()
  const inserted = (await sql`
    INSERT INTO tasks (project_id, goal, idempotency_key, status)
    VALUES (${params.projectId}, ${params.goal}, ${params.idempotencyKey}, 'queued')
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id, idempotency_key, project_id, goal, status, checkpoint, error_message,
              created_at, updated_at, started_at, finished_at
  `) as TaskRow[]
  if (inserted.length === 1) return { created: true, task: inserted[0] }
  const existing = (await sql`
    SELECT id, idempotency_key, project_id, goal, status, checkpoint, error_message,
           created_at, updated_at, started_at, finished_at
    FROM tasks WHERE idempotency_key = ${params.idempotencyKey}
    LIMIT 1
  `) as TaskRow[]
  if (existing.length === 0) throw new Error('Task vanished after conflict')
  return { created: false, task: existing[0] }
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
