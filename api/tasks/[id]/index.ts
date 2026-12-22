import { getSessionFromRequest } from '../../_lib/auth.js'
import { getTaskForUser, listMessages, updateTaskStatus } from '../../_lib/tasks.js'
import { redactSecrets } from '../../_lib/redact.js'
import { classifyAgentResult } from '../../_lib/agent-result.js'
import { parseAgentEvents } from '../../_lib/opencode-events.js'
import { getSandboxByName, getCommandStatus, runShellCapture } from '../../_lib/sandbox.js'
import {
  buildSnapshotScript,
  buildTreeDiffScript,
  isTreeHash,
  parseSnapshotTree,
  summarizeChanges,
  type ChangeSummary,
} from '../../_lib/changes.js'
import { getSql } from '../../_lib/db.js'
import { json, badRequest, unauthorized, notFound, serverError } from '../../_lib/http.js'

export const config = { runtime: 'nodejs' as const }

type Checkpoint = {
  commandId?: string
  sandboxName?: string
  directory?: string
  mode?: string
  provider?: string
  model?: string | null
  paid?: boolean
  baselineTree?: string | null
  changes?: ChangeSummary
}

export async function GET(req: Request): Promise<Response> {
const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const url = new URL(req.url)
  const pathMatch = /\/api\/tasks\/([^/]+)(?:\/|$)/.exec(url.pathname)
  const taskId = pathMatch?.[1]
  if (!taskId) return badRequest('Missing task id')

  try {
    const task = await getTaskForUser(taskId, session.sub)
    if (!task) return notFound('Task not found')

    const checkpoint = (task.checkpoint || {}) as Checkpoint
    let status = task.status
    let errorMessage = task.error_message

    if (status === 'running') {
      if (checkpoint.commandId && checkpoint.sandboxName) {
        try {
          const sandbox = await getSandboxByName(checkpoint.sandboxName)
          const cmdStatus = await getCommandStatus(sandbox, checkpoint.commandId)
          if (!cmdStatus.running) {
            const events = parseAgentEvents(cmdStatus.stdout)
            const agentResult = classifyAgentResult({
              exitCode: cmdStatus.exitCode,
              stdout: cmdStatus.stdout,
              stderr: cmdStatus.stderr,
              eventErrors: events.errors,
            })
            if (agentResult.ok) {
              status = 'completed'
              await updateTaskStatus({ taskId, status: 'completed' })
              const sql = getSql()
              if (events.sessionId) {
                // Keep the real session so the next task continues the same one.
                await sql`
                  UPDATE projects SET opencode_session_id = ${events.sessionId}, updated_at = now()
                  WHERE id = ${task.project_id}
                `
              } else {
                const stored = (await sql`
                  SELECT opencode_session_id FROM projects WHERE id = ${task.project_id}
                `) as { opencode_session_id: string | null }[]
                if (!stored[0]?.opencode_session_id) {
                  events.errors.push('لم نتمكن من استخراج معرّف جلسة OpenCode من مخرجات المهمة؛ ستبدأ المهمة التالية بجلسة جديدة.')
                }
              }
              const assistantText = [events.text, ...events.errors].filter(Boolean).join('\n\n')
              if (assistantText) {
                await sql`
                  INSERT INTO messages (project_id, task_id, role, text)
                  VALUES (${task.project_id}, ${taskId}, 'assistant', ${assistantText.slice(0, 20000)})
                `
              }
              if (checkpoint.mode === 'write' && isTreeHash(checkpoint.baselineTree)) {
                try {
                  const directory = checkpoint.directory || '/workspaces/repo'
                  const snapshot = await runShellCapture(
                    sandbox,
                    buildSnapshotScript(directory, `/tmp/pb-after-${taskId}.index`),
                  )
                  const headTree = parseSnapshotTree(snapshot.stdout)
                  if (headTree) {
                    const nameStatus = await runShellCapture(
                      sandbox,
                      buildTreeDiffScript({ directory, baseTree: checkpoint.baselineTree, headTree, format: 'name-status' }),
                    )
                    const numStat = await runShellCapture(
                      sandbox,
                      buildTreeDiffScript({ directory, baseTree: checkpoint.baselineTree, headTree, format: 'numstat' }),
                    )
                    checkpoint.changes = summarizeChanges({
                      nameStatusText: nameStatus.stdout,
                      numStatText: numStat.stdout,
                    })
                    await updateTaskStatus({ taskId, status: 'completed', checkpoint })
                  }
                } catch {
                  // Change collection is best-effort; the task itself already succeeded.
                }
              }
            } else {
              status = 'failed'
              errorMessage = redactSecrets(agentResult.reason, [process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY])
              await updateTaskStatus({
                taskId,
                status: 'failed',
                errorMessage,
                checkpoint: {
                  ...checkpoint,
                  stderr: redactSecrets(cmdStatus.stderr.slice(0, 1000), [
                    process.env.OPENROUTER_API_KEY,
                    process.env.DEEPSEEK_API_KEY,
                  ]),
                },
              })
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
        mode: checkpoint.mode === 'write' ? 'write' : 'read',
        provider: checkpoint.provider ?? null,
        model: checkpoint.model ?? null,
        paid: checkpoint.paid === true,
        changes: checkpoint.changes ?? null,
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
