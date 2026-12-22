import { getSessionFromRequest } from '../_lib/auth.js'
import { getSql } from '../_lib/db.js'
import { getSandboxByName, runOpencodeCommand, runShellCapture } from '../_lib/sandbox.js'
import { buildOpencodeArgs, buildReadPrompt, buildWritePrompt, normalizeTaskMode } from '../_lib/opencode.js'
import {
  DEFAULT_PROVIDER,
  PROVIDERS,
  defaultModelFor,
  parseProviderId,
  resolveProviderKey,
  validateAgentModel,
} from '../_lib/agent-model.js'
import { redactSecrets } from '../_lib/redact.js'
import {
  agentRuntimeFailureMessage,
  buildAgentRuntimeScript,
  parseAgentRuntimeOutput,
} from '../_lib/agent-runtime.js'
import { buildSnapshotScript, parseSnapshotTree } from '../_lib/changes.js'
import {
  activeTaskConflictBody,
  createTask,
  duplicateKeyBody,
  guardMissingBody,
  needsAttentionBody,
  updateTaskStatus,
  addMessage,
} from '../_lib/tasks.js'
import { json, badRequest, unauthorized, serverError, originOk, readJson } from '../_lib/http.js'

export const config = { runtime: 'nodejs' as const }

type CreateBody = {
  projectId: string
  prompt: string
  idempotencyKey: string
  mode?: string
  provider?: string
  model?: string
  paidConsent?: boolean
}

export async function POST(req: Request): Promise<Response> {
if (!originOk(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const body = await readJson<CreateBody>(req)
  if (!body || !body.projectId || !body.prompt || !body.idempotencyKey) {
    return badRequest('projectId, prompt, idempotencyKey are required')
  }
  if (body.prompt.length > 20000) return badRequest('Prompt too long')

  const mode = normalizeTaskMode(body.mode)
  if (body.provider !== undefined && !parseProviderId(body.provider)) {
    return badRequest('مزوّد غير معروف. المتاح: openrouter أو deepseek.')
  }
  const provider = parseProviderId(body.provider) ?? DEFAULT_PROVIDER
  const envModel = provider === 'openrouter' ? (process.env.OPENCODE_MODEL ?? '').trim() : ''
  const model = (body.model ?? '').trim() || envModel || defaultModelFor(provider)
  const key = resolveProviderKey(provider, process.env)
  // Consent is per task and never stored: the next DeepSeek run asks again.
  const modelCheck = validateAgentModel({
    mode,
    provider,
    model,
    hasKey: key.hasKey,
    paidConsent: body.paidConsent === true,
  })
  if (!modelCheck.ok) return json({ error: modelCheck.reason }, { status: 400 })

  try {
    const sql = getSql()
    const rows = (await sql`
      SELECT p.id, p.sandbox_name, p.directory, p.opencode_session_id
      FROM projects p
      JOIN users u ON u.id = p.user_id
      WHERE p.id = ${body.projectId} AND u.github_user_id = ${session.sub}
      LIMIT 1
    `) as { id: string; sandbox_name: string | null; directory: string | null; opencode_session_id: string | null }[]
    const project = rows[0]
    if (!project) return badRequest('Project not provisioned')
    if (!project.sandbox_name) return badRequest('Project missing sandbox')

    const createResult = await createTask({
      projectId: body.projectId,
      goal: body.prompt,
      idempotencyKey: body.idempotencyKey,
    })
    switch (createResult.kind) {
      case 'guard_missing':
        return json(guardMissingBody(createResult.detail), { status: 503 })
      case 'duplicate_key':
        return json(duplicateKeyBody(), { status: 409 })
      case 'busy':
        return json(activeTaskConflictBody(createResult.activeTaskId), { status: 409 })
      case 'needs_attention':
        return json(needsAttentionBody(createResult.activeTaskId), { status: 409 })
      case 'replay':
        // Same idempotency key, still active: never launch a second agent run.
        return json({ taskId: createResult.task.id, status: createResult.task.status, deduplicated: true })
      case 'created':
        break
    }

    const taskId = createResult.task.id
    await addMessage({ projectId: body.projectId, taskId, role: 'user', text: body.prompt })

    try {

      const sandbox = await getSandboxByName(project.sandbox_name)
      const directory = project.directory || '/workspaces/repo'

      // The agent CLI is not part of every sandbox image; install/verify it
      // before spending the task on a command that would fail instantly.
      const runtimeProbe = await runShellCapture(sandbox, buildAgentRuntimeScript())
      const runtime = parseAgentRuntimeOutput(runtimeProbe.stdout)
      if (!runtime.ready) {
        const msg = agentRuntimeFailureMessage(runtime)
        await updateTaskStatus({ taskId, status: 'failed', errorMessage: msg })
        return json({ taskId, status: 'failed', mode, error: msg }, { status: 502 })
      }
      // Baseline must be taken before the agent runs so the summary covers this
      // task only, not edits left uncommitted by earlier tasks.
      let baselineTree: string | null = null
      if (mode === 'write') {
        try {
          const snapshot = await runShellCapture(sandbox, buildSnapshotScript(directory, `/tmp/pb-base-${taskId}.index`))
          baselineTree = parseSnapshotTree(snapshot.stdout)
        } catch {
          baselineTree = null
        }
      }
      const args = buildOpencodeArgs({
        prompt: mode === 'read' ? buildReadPrompt(body.prompt) : buildWritePrompt(body.prompt),
        sessionId: project.opencode_session_id,
        mode,
        model: modelCheck.ok ? modelCheck.cliModel : null,
      })
      const { commandId, agentPidFile } = await runOpencodeCommand(sandbox, args, directory, key.env)
      await sql`
        UPDATE tasks SET
          checkpoint = ${JSON.stringify({
            commandId,
            agentPidFile,
            sandboxName: project.sandbox_name,
            directory,
            mode,
            provider,
            model: modelCheck.ok ? modelCheck.model : null,
            paid: modelCheck.ok ? modelCheck.paid : PROVIDERS[provider].paid,
            baselineTree,
          })}::jsonb,
          updated_at = now()
        WHERE id = ${taskId}
      `
      await updateTaskStatus({ taskId, status: 'running' })
      return json({
        taskId,
        status: 'running',
        mode,
        provider,
        model: modelCheck.ok ? modelCheck.model : null,
        paid: modelCheck.ok ? modelCheck.paid : PROVIDERS[provider].paid,
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Sandbox run failed'
      await updateTaskStatus({
        taskId,
        status: 'failed',
        errorMessage: redactSecrets(msg, [process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY]),
      })
      return json({ taskId, status: 'failed', mode, error: msg }, { status: 502 })
    }
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Task creation failed')
  }
}
