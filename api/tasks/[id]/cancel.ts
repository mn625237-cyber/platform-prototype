import { getSessionFromRequest } from '../../../lib/auth.ts'
import { getTaskById, updateTaskStatus } from '../../../lib/tasks.ts'
import { json, badRequest, unauthorized, notFound, serverError, originOk } from '../../../lib/http.ts'

export const config = { runtime: 'nodejs' as const }

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return badRequest('Method not allowed')
  if (!originOk(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const url = new URL(req.url)
  const pathMatch = /\/api\/tasks\/([^/]+)\/cancel/.exec(url.pathname)
  const taskId = pathMatch?.[1]
  if (!taskId) return badRequest('Missing task id')

  try {
    const task = await getTaskById(taskId)
    if (!task) return notFound('Task not found')
    if (task.status === 'completed' || task.status === 'failed') {
      return json({ ok: true, status: task.status, note: 'already finalized' })
    }
    await updateTaskStatus({ taskId, status: 'cancelled' })
    return json({ ok: true, status: 'cancelled' })
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Cancel failed')
  }
}
