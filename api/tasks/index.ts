import { getSessionFromRequest } from '../_lib/auth.js'
import { getSql } from '../_lib/db.js'
import { getSandboxByName, runOpencodeCommand, runShellCapture } from '../_lib/sandbox.js'
import { buildOpencodeArgs, buildReadPrompt, buildWritePrompt, normalizeTaskMode } from '../_lib/opencode.js'
import { buildOpencodeEnv } from '../_lib/opencode-config.js'
import { stopTaskCommand } from '../_lib/sandbox-probe.js'
import { startTaskAgent } from '../_lib/task-start.js'
import { AGENT_EXEC_TIMEOUT_MS, STOP_UNCONFIRMED_MESSAGE } from '../_lib/task-timeout.js'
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
import { buildSnapshotScript, isTreeHash, parseSnapshotTree } from '../_lib/changes.js'
import { READ_UNVERIFIED_MESSAGE } from '../_lib/read-verify.js'
import { isActiveStatus, settledConflictBody } from '../_lib/task-response.js'
import {
  activeTaskConflictBody,
  createTask,
  duplicateKeyBody,
  guardMissingBody,
  needsAttentionBody,
  updateTaskStatus,
  markTerminalTask,
  getTaskForUser,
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

    // Set as soon as exec returns: after this point no proof can show the agent
    // never ran, so the failure path must not finish the row as never_launched.
    let launchedCommandId: string | null = null

    try {

      const sandbox = await getSandboxByName(project.sandbox_name)
      const directory = project.directory || '/workspaces/repo'

      // The agent CLI is not part of every sandbox image; install/verify it
      // before spending the task on a command that would fail instantly.
      const runtimeProbe = await runShellCapture(sandbox, buildAgentRuntimeScript())
      const runtime = parseAgentRuntimeOutput(runtimeProbe.stdout)
      if (!runtime.ready) {
        const msg = agentRuntimeFailureMessage(runtime)
        // Nothing was launched yet, so this is the only proof available here.
        // A cancel that won the race leaves the row untouched.
        const finished = await markTerminalTask({
          taskId,
          target: 'failed',
          proof: { kind: 'never_launched' },
          errorMessage: msg,
        })
        if (!finished.ok) {
          // Only a row that is still active may be reported as the project's
          // active task; a cancel that won the race must free the client.
          const current = await getTaskForUser(taskId, session.sub)
          return json(
            settledConflictBody({
              taskId,
              status: current?.status ?? null,
              mode,
              error: msg,
              activeTaskId: isActiveStatus(current?.status) ? taskId : null,
            }),
            { status: 409 },
          )
        }
        return json({ taskId, status: 'failed', mode, error: msg }, { status: 502 })
      }
      // Baseline must be taken before the agent runs: write tasks need it for the
      // change summary, and read tasks need it to prove the tree was not touched.
      let baselineTree: string | null = null
      try {
        const snapshot = await runShellCapture(sandbox, buildSnapshotScript(directory, `/tmp/pb-base-${taskId}.index`))
        baselineTree = parseSnapshotTree(snapshot.stdout)
      } catch {
        baselineTree = null
      }
      if (mode === 'read' && !isTreeHash(baselineTree)) {
        // Without a baseline a read task can never be verified, so it must not
        // run at all. No command was launched yet, so this proof is valid.
        const msg = READ_UNVERIFIED_MESSAGE['no-baseline']
        const finished = await markTerminalTask({
          taskId,
          target: 'failed',
          proof: { kind: 'never_launched' },
          errorMessage: msg,
        })
        if (!finished.ok) {
          // A concurrent cancel moved the row before this write: report the row
          // as it is and never claim a status this request did not prove.
          const current = await getTaskForUser(taskId, session.sub)
          return json(
            settledConflictBody({
              taskId,
              status: current?.status ?? null,
              mode,
              error: msg,
              activeTaskId: isActiveStatus(current?.status) ? taskId : null,
            }),
            { status: 409 },
          )
        }
        return json({ taskId, status: 'failed', mode, error: msg }, { status: 502 })
      }
      const args = buildOpencodeArgs({
        prompt: mode === 'read' ? buildReadPrompt(body.prompt) : buildWritePrompt(body.prompt),
        sessionId: mode === 'write' ? project.opencode_session_id : null,
        mode,
        model: modelCheck.ok ? modelCheck.cliModel : null,
      })
      const env = mode === 'read' ? { ...key.env, ...buildOpencodeEnv() } : key.env
      const started = await startTaskAgent({
        checkpoint: {
          sandboxName: project.sandbox_name,
          directory,
          mode,
          provider,
          model: modelCheck.ok ? modelCheck.model : null,
          paid: modelCheck.ok ? modelCheck.paid : PROVIDERS[provider].paid,
          baselineTree,
        },
        startAgent: async () => {
          const { commandId, agentPidFile } = await runOpencodeCommand(sandbox, args, directory, env, {
            readOnly: mode === 'read',
            timeoutMs: AGENT_EXEC_TIMEOUT_MS,
          })
          launchedCommandId = commandId
          return { commandId, agentPidFile }
        },
        // Checkpoint and `running` land in one update that only applies while the
        // task is still queued, so a cancel that wins the race wins it for good.
        commitRunning: async (checkpoint) =>
          await updateTaskStatus({
            taskId,
            status: 'running',
            checkpoint,
            expectedStatuses: ['queued'],
          }),
        stopAgent: async (checkpoint) => await stopTaskCommand(checkpoint),
      })

      if (started.kind === 'failed') {
        if (started.stop !== 'stopped' && started.stop !== 'gone') {
          // The agent was started and the row could not record it: keep the
          // original error, but flag that the process may still be alive.
          throw Object.assign(
            started.error instanceof Error ? started.error : new Error('Sandbox run failed'),
            { stopUnconfirmed: true },
          )
        }
        throw started.error
      }

      if (started.kind === 'lost') {
        // A cancel won while the agent was starting; it has been stopped.
        return json({ taskId, status: 'cancelled', mode })
      }

      return json({
        taskId,
        status: 'running',
        mode,
        provider,
        model: modelCheck.ok ? modelCheck.model : null,
        paid: modelCheck.ok ? modelCheck.paid : PROVIDERS[provider].paid,
      })
    } catch (e) {
      const raw = e instanceof Error ? e.message : 'Sandbox run failed'
      const stopUnconfirmed =
        typeof e === 'object' && e !== null && (e as { stopUnconfirmed?: boolean }).stopUnconfirmed === true
      const msg = stopUnconfirmed ? `${raw} ${STOP_UNCONFIRMED_MESSAGE}` : raw
      const secrets = [process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY]
      const redacted = redactSecrets(msg, secrets)
      const redactedUnconfirmed = redactSecrets(`${msg} ${STOP_UNCONFIRMED_MESSAGE}`, secrets)
      try {
        if (launchedCommandId === null) {
          // Nothing was executed, so `never_launched` is the correct proof.
          const finished = await markTerminalTask({
            taskId,
            target: 'failed',
            proof: { kind: 'never_launched' },
            errorMessage: redacted,
          })
          if (!finished.ok) {
            await updateTaskStatus({
              taskId,
              status: 'running',
              errorMessage: redactedUnconfirmed,
              expectedStatuses: ['running'],
            })
          }
        } else {
          // The agent was launched but its checkpoint is missing: nothing proves
          // it stopped, so the row stays active instead of being finalized.
          await updateTaskStatus({
            taskId,
            status: 'running',
            errorMessage: redactedUnconfirmed,
            expectedStatuses: ['queued', 'running'],
          })
        }
      } catch {
        // Losing the status write must never hide the original failure.
      }
      const finalStatus = launchedCommandId === null ? 'failed' : 'running'
      return json({ taskId, status: finalStatus, mode, error: msg }, { status: 502 })
    }
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Task creation failed')
  }
}
