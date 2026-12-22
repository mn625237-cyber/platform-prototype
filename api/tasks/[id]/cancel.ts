import { getSessionFromRequest } from '../../_lib/auth.js'
import { getTaskForUser, updateTaskStatus } from '../../_lib/tasks.js'
import { cancelPendingBody, resolveCancellation } from '../../_lib/task-cancel.js'
import { probeTaskCommand, stopTaskCommand } from '../../_lib/sandbox-probe.js'
import { json, badRequest, unauthorized, notFound, serverError, originOk } from '../../_lib/http.js'

export const config = { runtime: 'nodejs' as const }

export async function POST(req: Request): Promise<Response> {
if (!originOk(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const url = new URL(req.url)
  const pathMatch = /\/api\/tasks\/([^/]+)\/cancel/.exec(url.pathname)
  const taskId = pathMatch?.[1]
  if (!taskId) return badRequest('Missing task id')

  try {
    const task = await getTaskForUser(taskId, session.sub)
    if (!task) return notFound('Task not found')
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      return json({ ok: true, status: task.status, note: 'already finalized', confirmed: true })
    }

    const outcome = await resolveCancellation(
      { status: task.status, started_at: task.started_at ?? null, checkpoint: task.checkpoint },
      {
        probe: () => probeTaskCommand(task.checkpoint),
        stop: async () => {
          const stopped = await stopTaskCommand(task.checkpoint)
          if (stopped !== 'stopped' && stopped !== 'gone') throw new Error('stop unconfirmed')
        },
        markCancelled: () => updateTaskStatus({ taskId, status: 'cancelled' }),
      },
    )

    if (outcome.ok) return json({ ok: true, status: outcome.status, confirmed: true })
    return json(cancelPendingBody(outcome), { status: 409 })
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Cancel failed')
  }
}
