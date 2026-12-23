import { getSessionFromRequest } from '../../_lib/auth.js'
import {
  addMessage,
  getTaskForUser,
  listMessages,
  markTerminalTask,
  updateFinalCheckpoint,
  updateTaskStatus,
} from '../../_lib/tasks.js'
import { redactSecrets } from '../../_lib/redact.js'
import { classifyAgentResult } from '../../_lib/agent-result.js'
import { parseAgentEvents } from '../../_lib/opencode-events.js'
import { getSandboxByName, getCommandStatus, runShellCapture } from '../../_lib/sandbox.js'
import {
  buildSnapshotScript,
  buildTreeDiffScript,
  filterReadOnlyViolations,
  isTreeHash,
  parseSnapshotTree,
  summarizeChanges,
  type ChangeSummary,
} from '../../_lib/changes.js'
import {
  attemptStop,
  probeTaskCommand,
  readCommandStatus,
  readSandboxState,
  stopTaskCommand,
} from '../../_lib/sandbox-probe.js'
import { READ_UNVERIFIED_MESSAGE, decideReadVerification, type ReadVerification } from '../../_lib/read-verify.js'
import {
  STATE_UNVERIFIED_MESSAGE,
  settleActiveClaim,
  settleTerminalClaim,
} from '../../_lib/task-response.js'
import {
  STOP_UNCONFIRMED_MESSAGE,
  TASK_TIMEOUT_MS,
  TIMEOUT_MESSAGE,
  decideStopOutcome,
  decideTaskTimeout,
} from '../../_lib/task-timeout.js'
import { planCancelAfterAttempt } from '../../_lib/task-cancel-flow.js'
import { getSql } from '../../_lib/db.js'
import { json, badRequest, unauthorized, notFound, serverError } from '../../_lib/http.js'

export const config = { runtime: 'nodejs' as const }

type Checkpoint = {
  stopAttemptToken?: string
  stopEpoch?: number
  commandId?: string
  launchId?: string | null
  sandboxName?: string
  directory?: string
  mode?: string
  provider?: string
  model?: string | null
  paid?: boolean
  baselineTree?: string | null
  changes?: ChangeSummary
  stopUnconfirmed?: boolean
}

/**
 * A failure/completion proof for the poll path: the command must be known to
 * have exited. Nothing here may free the project lock on a guess.
 */
function commandExitProofFrom(
  cmdStatus: { exitCode?: number | null },
  checkpoint: Checkpoint,
): { kind: 'command_exited'; launchId: string | null; commandId: string } | null {
  if (!checkpoint.commandId) return null
  if (cmdStatus.exitCode === undefined || cmdStatus.exitCode === null) return null
  return { kind: 'command_exited', launchId: checkpoint.launchId ?? null, commandId: checkpoint.commandId }
}

async function commandExitProof(
  commandId: string,
  checkpoint: Checkpoint,
): Promise<{ kind: 'command_exited'; launchId: string | null; commandId: string } | null> {
  if (!checkpoint.sandboxName) return null
  try {
    const sandbox = await getSandboxByName(checkpoint.sandboxName)
    const cmdStatus = await getCommandStatus(sandbox, commandId)
    return commandExitProofFrom(cmdStatus, checkpoint)
  } catch {
    return null
  }
}

/**
 * Request-driven recovery for a row left in `cancelling` (the cancel request was
 * answered, dropped, or the page closed). Bounded and proof-bound: it never
 * signals on its own, and never leaves `cancelling` for anything but `cancelled`.
 */
async function recoverCancellingTask(params: {
  taskId: string
  projectId: string
  checkpoint: Checkpoint
  userId: number
}): Promise<string> {
  const token = typeof params.checkpoint.stopAttemptToken === 'string' ? params.checkpoint.stopAttemptToken : null
  if (!token) return 'cancelling'

  if ((await readSandboxState(params.checkpoint)) === 'down') {
    const finished = await markTerminalTask({
      taskId: params.taskId,
      target: 'cancelled',
      proof: { kind: 'sandbox_down' },
    })
    if (finished.ok) {
      await addMessage({
        projectId: params.projectId,
        taskId: params.taskId,
        role: 'system',
        text: 'أُلغيت المهمة بعد توقف بيئة التنفيذ.',
      })
      return 'cancelled'
    }
    const current = await getTaskForUser(params.taskId, params.userId)
    return current?.status ?? 'cancelling'
  }

  const command = await readCommandStatus(params.checkpoint)
  if (command.known && command.running === false && params.checkpoint.commandId) {
    const finished = await markTerminalTask({
      taskId: params.taskId,
      target: 'cancelled',
      proof: { kind: 'cancel_exited', commandId: params.checkpoint.commandId, claimToken: token },
    })
    if (finished.ok) {
      await addMessage({
        projectId: params.projectId,
        taskId: params.taskId,
        role: 'system',
        text: 'أُلغيت المهمة وتوقف الوكيل.',
      })
      return 'cancelled'
    }
    const current = await getTaskForUser(params.taskId, params.userId)
    return current?.status ?? 'cancelling'
  }

  const attempt = await attemptStop(params.checkpoint)
  const decision = planCancelAfterAttempt({
    status: 'cancelling',
    launchId: params.checkpoint.launchId ?? null,
    commandId: params.checkpoint.commandId ?? null,
    claimToken: token,
    ownership: attempt.ownership,
    signalSent: attempt.signalSent,
    liveness: attempt.liveness,
    commandKnown: command.known,
    commandRunning: command.running,
  })
  if (decision.kind === 'finalize') {
    const launchId = params.checkpoint.launchId ?? ''
    const epoch = typeof params.checkpoint.stopEpoch === 'number' ? params.checkpoint.stopEpoch : 0
    const finished = await markTerminalTask({
      taskId: params.taskId,
      target: 'cancelled',
      proof:
        decision.proof.kind === 'signal_verified'
          ? {
              kind: 'signal_verified',
              launchId: decision.proof.launchId ?? '',
              commandId: decision.proof.commandId ?? '',
            }
          : {
              kind: 'cancel_exited',
              commandId: decision.proof.commandId ?? '',
              claimToken: token,
            },
      // A signal-verified close is bound to the attempt that produced it.
      ...(decision.proof.kind === 'signal_verified' ? { claim: { token, epoch, launchId } } : {}),
    })
    if (finished.ok) {
      await addMessage({
        projectId: params.projectId,
        taskId: params.taskId,
        role: 'system',
        text: 'أُلغيت المهمة وتوقف الوكيل.',
      })
      return 'cancelled'
    }
  }
  return 'cancelling'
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
      const timeout = decideTaskTimeout({ startedAt: task.started_at, now: Date.now(), timeoutMs: TASK_TIMEOUT_MS })
      if (timeout.expired) {
        // A task is only reported as failed once the agent process is proven
        // stopped; otherwise the row keeps `running` and says so explicitly.
        let proof: Awaited<ReturnType<typeof probeTaskCommand>> = 'unknown'
        try {
          const stopped = await stopTaskCommand(task.checkpoint)
          proof = stopped === 'stopped' || stopped === 'gone' ? stopped : await probeTaskCommand(task.checkpoint)
        } catch {
          proof = 'unknown'
        }
        if (decideStopOutcome(proof) === 'failed' && checkpoint.commandId) {
          // The stop is only a failure once the command itself is known to have
          // exited; a proven empty probe alone is not enough.
          const exit = await commandExitProof(checkpoint.commandId, checkpoint)
          const finished = exit
            ? await markTerminalTask({
                taskId,
                target: 'failed',
                proof: exit,
                errorMessage: TIMEOUT_MESSAGE,
              })
            : { ok: false as const, reason: 'command-not-exited' }
          if (finished.ok) {
            await addMessage({ projectId: task.project_id, taskId, role: 'system', text: TIMEOUT_MESSAGE })
            status = 'failed'
            errorMessage = TIMEOUT_MESSAGE
          } else {
            await updateTaskStatus({
              taskId,
              status: 'running',
              errorMessage: STOP_UNCONFIRMED_MESSAGE,
              checkpoint: { ...checkpoint, stopUnconfirmed: true },
              expectedStatuses: ['running'],
            })
            errorMessage = STOP_UNCONFIRMED_MESSAGE
          }
        } else {
          await updateTaskStatus({
            taskId,
            status: 'running',
            errorMessage: STOP_UNCONFIRMED_MESSAGE,
            checkpoint: { ...checkpoint, stopUnconfirmed: true },
            expectedStatuses: ['running'],
          })
          errorMessage = STOP_UNCONFIRMED_MESSAGE
        }
      } else if (checkpoint.commandId && checkpoint.sandboxName) {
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
              // A read task is only successful when its tree is proven unchanged.
              // A missing baseline or a failed snapshot/diff is never a pass.
              let readVerdict: ReadVerification | null = null
              if (checkpoint.mode !== 'write') {
                const directory = checkpoint.directory || '/workspaces/repo'
                let snapshotOk = false
                let headTree: string | null = null
                try {
                  const after = await runShellCapture(
                    sandbox,
                    buildSnapshotScript(directory, `/tmp/pb-read-${taskId}.index`),
                  )
                  headTree = parseSnapshotTree(after.stdout)
                  snapshotOk = true
                } catch {
                  snapshotOk = false
                }
                let diffOk = true
                let violations: string[] = []
                if (isTreeHash(checkpoint.baselineTree) && headTree && headTree !== checkpoint.baselineTree) {
                  try {
                    const diff = await runShellCapture(
                      sandbox,
                      buildTreeDiffScript({
                        directory,
                        baseTree: checkpoint.baselineTree,
                        headTree,
                        format: 'name-status',
                      }),
                    )
                    violations = filterReadOnlyViolations(diff.stdout)
                  } catch {
                    diffOk = false
                  }
                }
                readVerdict = decideReadVerification({
                  baseline: checkpoint.baselineTree,
                  snapshotOk,
                  headTree,
                  diffOk,
                  violations,
                })
              }
              const readViolations = readVerdict?.kind === 'violated' ? readVerdict.files : []
              if (readVerdict?.kind === 'unverified') {
                const reason = READ_UNVERIFIED_MESSAGE[readVerdict.reason]
                const exit = commandExitProofFrom(cmdStatus, checkpoint)
                const won = exit
                  ? (await markTerminalTask({ taskId, target: 'failed', proof: exit, errorMessage: reason })).ok
                  : false
                const lost = won ? null : await getTaskForUser(taskId, session.sub)
                status = settleTerminalClaim({ won, target: 'failed', actualStatus: lost?.status }).status
                // The row status wins, but the verification reason must survive.
                errorMessage = won ? reason : (lost?.error_message ?? reason)
                if (won) {
                  await addMessage({ projectId: task.project_id, taskId, role: 'user', text: reason })
                } else if (lost?.status === 'running') {
                  // Still ours and still active: record why, never touch cancelling.
                  await updateTaskStatus({
                    taskId,
                    status: 'running',
                    errorMessage: reason,
                    expectedStatuses: ['running'],
                  })
                }
                const messages = await listMessages(task.project_id, 200)
                return json({
                  task: {
                    id: task.id,
                    projectId: task.project_id,
                    goal: task.goal,
                    status,
                    mode: 'read',
                    provider: checkpoint.provider ?? null,
                    model: checkpoint.model ?? null,
                    paid: checkpoint.paid === true,
                    changes: null,
                    error: errorMessage,
                    stopUnconfirmed: false,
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
              }
              if (readViolations.length > 0) {
                const files = readViolations.slice(0, 10).join('، ')
                const reason = `خالفت المهمة وضع القراءة: تغيّرت ملفات (${files}). لم تُعدّ ناجحة.`
                const exit = commandExitProofFrom(cmdStatus, checkpoint)
                const won = exit
                  ? (await markTerminalTask({ taskId, target: 'failed', proof: exit, errorMessage: reason })).ok
                  : false
                if (won) {
                  const assistantText = [events.text, ...events.errors, reason].filter(Boolean).join('\n\n')
                  await addMessage({
                    projectId: task.project_id,
                    taskId,
                    role: 'assistant',
                    text: assistantText.slice(0, 20000),
                  })
                }
                // A lost CAS means another writer owns the row (cancel or poll):
                // report the row as it is, not the status this request wanted.
                const lost = won ? null : await getTaskForUser(taskId, session.sub)
                status = settleTerminalClaim({ won, target: 'failed', actualStatus: lost?.status }).status
                errorMessage = won ? reason : (lost?.error_message ?? null)
                const messages = await listMessages(task.project_id, 200)
                return json({
                  task: {
                    id: task.id,
                    projectId: task.project_id,
                    goal: task.goal,
                    status,
                    mode: 'read',
                    provider: checkpoint.provider ?? null,
                    model: checkpoint.model ?? null,
                    paid: checkpoint.paid === true,
                    changes: null,
                    error: errorMessage,
                    stopUnconfirmed: false,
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
              }
              const exit = commandExitProofFrom(cmdStatus, checkpoint)
              const won = exit
                ? (await markTerminalTask({ taskId, target: 'completed', proof: exit })).ok
                : false
              if (!won) {
                // Another writer already owns this row; report its real state and
                // repeat none of the completion side effects.
                const lost = await getTaskForUser(taskId, session.sub)
                const lostCheckpoint = (lost?.checkpoint as Checkpoint | null) ?? null
                const messages = await listMessages(task.project_id, 200)
                return json({
                  task: {
                    id: task.id,
                    projectId: task.project_id,
                    goal: task.goal,
                    status: settleTerminalClaim({ won, target: 'completed', actualStatus: lost?.status }).status,
                    mode: checkpoint.mode === 'write' ? 'write' : 'read',
                    provider: checkpoint.provider ?? null,
                    model: checkpoint.model ?? null,
                    paid: checkpoint.paid === true,
                    changes: lostCheckpoint?.changes ?? null,
                    error: lost?.error_message ?? null,
                    createdAt: task.created_at,
                    startedAt: task.started_at,
                    finishedAt: lost?.finished_at ?? task.finished_at,
                  },
                  messages: messages.map((m) => ({
                    id: m.id,
                    role: m.role,
                    text: m.text,
                    taskId: m.task_id,
                    createdAt: m.created_at,
                  })),
                })
              }
              status = 'completed'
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
                    await updateFinalCheckpoint({ taskId, status: 'completed', checkpoint })
                  }
                } catch {
                  // Change collection is best-effort; the task itself already succeeded.
                }
              }
            } else {
              errorMessage = redactSecrets(agentResult.reason, [process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY])
              const exit = commandExitProofFrom(cmdStatus, checkpoint)
              const finished = exit
                ? await markTerminalTask({
                    taskId,
                    target: 'failed',
                    proof: exit,
                    errorMessage,
                    checkpointPatch: {
                      stderr: redactSecrets(cmdStatus.stderr.slice(0, 1000), [
                        process.env.OPENROUTER_API_KEY,
                        process.env.DEEPSEEK_API_KEY,
                      ]),
                    },
                  })
                : { ok: false as const, reason: 'command-not-exited' }
              // A lost CAS means a cancel or another poll owns the row: report the
              // row as it is, never a status this request did not prove.
              const lost = finished.ok ? null : await getTaskForUser(taskId, session.sub)
              status = settleTerminalClaim({
                won: finished.ok,
                target: 'failed',
                actualStatus: lost?.status,
              }).status
              if (!finished.ok) {
                errorMessage = lost?.error_message ?? errorMessage
              }
            }
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Sandbox check failed'
          if (/not found|does not exist/i.test(msg)) {
            errorMessage = 'Sandbox session ended'
            // The sandbox is unreadable: nothing can be proven about the agent,
            // so the row keeps its active status and the message says so.
            await updateTaskStatus({
              taskId,
              status: 'running',
              errorMessage,
              checkpoint: { ...checkpoint, stopUnconfirmed: true },
              expectedStatuses: ['running'],
            })
          }
        }
      }
    }

    if (status === 'cancelling') {
      // Terminal-bound: a cancelling row may only become `cancelled`, and only
      // with a proof. Nothing here may write completed or failed.
      status = await recoverCancellingTask({
        taskId,
        projectId: task.project_id,
        checkpoint,
        userId: session.sub,
      })
    }

    // No path may answer with a status the row no longer has: a cancel that won
    // while this request was probing must be reflected, not overwritten.
    let stateUnverified = false
    if (status === 'running') {
      try {
        const current = await getTaskForUser(taskId, session.sub)
        const settled = settleActiveClaim({ claimed: status, actualStatus: current?.status })
        stateUnverified = !settled.verified
        if (settled.status !== status) {
          status = settled.status
          errorMessage =
            current?.error_message ?? (settled.verified ? errorMessage : STATE_UNVERIFIED_MESSAGE)
        }
      } catch {
        // A transient read failure must neither fail the poll nor invent a status:
        // keep the last known active state and say it was not re-checked.
        stateUnverified = true
        errorMessage = errorMessage ?? STATE_UNVERIFIED_MESSAGE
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
        stopUnconfirmed: checkpoint.stopUnconfirmed === true,
        stateUnverified: stateUnverified || status === 'unknown',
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
