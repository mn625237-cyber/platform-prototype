import { getSessionFromRequest } from '../../_lib/auth.js'
import { addMessage, getTaskForUser, markTerminalTask } from '../../_lib/tasks.js'
import { cancelPendingBody } from '../../_lib/task-cancel.js'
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

    // A task that was never launched is the only one this route may finalize,
    // and only through the proof-bound transition.
    const neverLaunched = await markTerminalTask({
      taskId,
      target: 'cancelled',
      proof: { kind: 'never_launched' },
    })
    if (neverLaunched.ok) {
      await addMessage({
        projectId: task.project_id,
        taskId,
        role: 'system',
        text: 'أُلغيت المهمة قبل بدء الوكيل.',
      })
      return json({ ok: true, status: 'cancelled', confirmed: true })
    }

    // A launched task needs a stop proof bound to its launch id and command id.
    // Until that proof exists the row keeps reserving the project.
    let liveness: 'running' | 'stopped' | 'gone' | 'unknown' = 'unknown'
    try {
      liveness = await probeTaskCommand(task.checkpoint)
      if (liveness === 'running' || liveness === 'unknown') {
        await stopTaskCommand(task.checkpoint)
        liveness = await probeTaskCommand(task.checkpoint)
      }
    } catch {
      liveness = 'unknown'
    }

    const current = await getTaskForUser(taskId, session.sub)
    return json(
      cancelPendingBody({
        reason: liveness === 'running' ? 'stop_unconfirmed' : 'liveness_unknown',
        status: current?.status ?? task.status,
      }),
      { status: 409 },
    )
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Cancel failed')
  }
}
