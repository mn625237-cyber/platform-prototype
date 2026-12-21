import { getSessionFromRequest } from '../../_lib/auth.js'
import { listMessages } from '../../_lib/tasks.js'
import { json, badRequest, unauthorized, serverError } from '../../_lib/http.js'

export const config = { runtime: 'nodejs' as const }

export async function GET(req: Request): Promise<Response> {
const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const url = new URL(req.url)
  const pathMatch = /\/api\/projects\/([^/]+)\/messages/.exec(url.pathname)
  const projectId = pathMatch?.[1]
  if (!projectId) return badRequest('Missing project id')

  try {
    const messages = await listMessages(projectId, 200)
    return json({
      projectId,
      messages: messages.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        taskId: m.task_id,
        createdAt: m.created_at,
      })),
    })
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Failed to load messages')
  }
}
