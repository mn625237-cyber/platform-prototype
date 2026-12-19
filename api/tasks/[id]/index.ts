import { getSessionFromRequest } from '../../../lib/auth.ts'
import { getTaskById, listMessages, updateTaskStatus } from '../../../lib/tasks.ts'
import { getSandboxByName, getCommandStatus } from '../../../lib/sandbox.ts'
import { getSql } from '../../../lib/db.ts'
import { json, badRequest, unauthorized, notFound, serverError } from '../../../lib/http.ts'

export const config = { runtime: 'nodejs' as const }

type Checkpoint = { commandId?: string; sandboxName?: string; directory?: string }

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'GET') return badRequest('Method not allowed')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const url = new URL(req.url)
  const pathMatch = /\/api\/tasks\/([^/]+)(?:\/|$)/.exec(url.pathname)
  const taskId = pathMatch?.[1]
  if (!taskId) return badRequest('Missing task id')

  try {
    const task = await getTaskById(taskId)
    if (!task) return notFound('Task not found')

    let status = task.status
    let errorMessage = task.error_message

    if (status === 'running') {
      const cp = (task.checkpoint || {}) as Checkpoint
      if (cp.commandId && cp.sandboxName) {
        try {
          const sandbox = await getSandboxByName(cp.sandboxName)
          const cmdStatus = await getCommandStatus(sandbox, cp.commandId)
          if (!cmdStatus.running) {
            if (cmdStatus.exitCode === 0) {
              status = 'completed'
              await updateTaskStatus({ taskId, status: 'completed' })
              if (cmdStatus.stdout.trim()) {
                const sql = getSql()
                await sql`
                  INSERT INTO messages (project_id, task_id, role, text)
                  VALUES (${task.project_id}, ${taskId}, 'assistant', ${cmdStatus.stdout.slice(0, 20000)})
                `
              }
            } else {
              status = 'failed'
              errorMessage = `Command exited with code ${cmdStatus.exitCode}`
              await updateTaskStatus({ taskId, status: 'failed', errorMessage, checkpoint: { stderr: cmdStatus.stderr.slice(0, 1000) } })
            }
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Sandbox check failed'
          if (/not found|does not exist/i.test(msg)) {
            status = 'failed'
            errorMessage = 'Sandbox session ended'
            await updateTaskStatus({ taskId, status: 'failed', errorMessage })
          }
        }
      }
    }

    const messages = await listMessages(task.project_id, 200)
    return json({
      task: {
        id: task.id,
        projectId: task.project_id,
        goal: task.goal,
        status,
        error: errorMessage,
        createdAt: task.created_at,
        startedAt: task.started_at,
        finishedAt: task.finished_at,
      },
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        taskId: m.task_id,
        createdAt: m.created_at,
      })),
    })
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Task fetch failed')
  }
}
