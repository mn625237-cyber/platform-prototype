import { getSessionFromRequest } from '../../_lib/auth.js'
import { getSql } from '../../_lib/db.js'
import { listMessages } from '../../_lib/tasks.js'
import { json, badRequest, unauthorized, notFound, serverError } from '../../_lib/http.js'

export const config = { runtime: 'nodejs' as const }

export async function GET(req: Request): Promise<Response> {
const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const url = new URL(req.url)
  const pathMatch = /\/api\/projects\/([^/]+)\/messages/.exec(url.pathname)
  const projectId = pathMatch?.[1]
  if (!projectId) return badRequest('Missing project id')

  try {
    const sql = getSql()
    const owned = (await sql`
      SELECT p.id
      FROM projects p
      JOIN users u ON u.id = p.user_id
      WHERE p.id = ${projectId} AND u.github_user_id = ${session.sub}
      LIMIT 1
    `) as { id: string }[]
    if (owned.length === 0) return notFound('Project not found')

    const messages = await listMessages(projectId, 200)
    const latest = (await sql`
      SELECT checkpoint->'changes' AS changes
      FROM tasks
      WHERE project_id = ${projectId} AND checkpoint ? 'changes'
      ORDER BY created_at DESC
      LIMIT 1
    `) as { changes: unknown }[]

    return json({
      projectId,
      changes: latest[0]?.changes ?? null,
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
