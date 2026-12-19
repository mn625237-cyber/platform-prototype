import { getSessionFromRequest } from '../../lib/auth.ts'
import { getSql } from '../../lib/db.ts'
import { getSandboxByName, runOpencodeCommand } from '../../lib/sandbox.ts'
import { buildOpencodeArgs, buildReadPrompt } from '../../lib/opencode.ts'
import { createTask, updateTaskStatus, addMessage } from '../../lib/tasks.ts'
import { json, badRequest, unauthorized, serverError, originOk, readJson } from '../../lib/http.ts'

export const config = { runtime: 'nodejs' as const }

type CreateBody = {
  projectId: string
  prompt: string
  idempotencyKey: string
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') return badRequest('Method not allowed')
  if (!originOk(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const body = await readJson<CreateBody>(req)
  if (!body || !body.projectId || !body.prompt || !body.idempotencyKey) {
    return badRequest('projectId, prompt, idempotencyKey are required')
  }
  if (body.prompt.length > 20000) return badRequest('Prompt too long')

  try {
    const sql = getSql()
    const rows = (await sql`
      SELECT id, sandbox_name, directory, opencode_session_id
      FROM projects WHERE id = ${body.projectId} LIMIT 1
    `) as { id: string; sandbox_name: string | null; directory: string | null; opencode_session_id: string | null }[]
    const project = rows[0]
    if (!project) return badRequest('Project not provisioned')
    if (!project.sandbox_name || !project.opencode_session_id) return badRequest('Project missing sandbox or session')

    const createResult = await createTask({
      projectId: body.projectId,
      goal: body.prompt,
      idempotencyKey: body.idempotencyKey,
    })
    if (!createResult.created && createResult.task.status !== 'queued') {
      return json({ taskId: createResult.task.id, status: createResult.task.status, deduplicated: true })
    }

    const taskId = createResult.task.id
    await addMessage({ projectId: body.projectId, taskId, role: 'user', text: body.prompt })

    try {
      const sandbox = await getSandboxByName(project.sandbox_name)
      const args = buildOpencodeArgs({
        prompt: buildReadPrompt(body.prompt),
        sessionId: project.opencode_session_id,
        mode: 'read',
      })
      const { commandId } = await runOpencodeCommand(sandbox, args, project.directory || '/workspaces/repo')
      await sql`
        UPDATE tasks SET
          checkpoint = ${JSON.stringify({ commandId, sandboxName: project.sandbox_name, directory: project.directory })}::jsonb,
          updated_at = now()
        WHERE id = ${taskId}
      `
      await updateTaskStatus({ taskId, status: 'running' })
      return json({ taskId, status: 'running' })
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Sandbox run failed'
      await updateTaskStatus({ taskId, status: 'failed', errorMessage: msg })
      return json({ taskId, status: 'failed', error: msg }, { status: 502 })
    }
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Task creation failed')
  }
}
