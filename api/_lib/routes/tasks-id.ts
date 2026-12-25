import { getSessionFromRequest } from '../auth.js'
import {
  addMessage,
  getTaskForUser,
  listMessages,
  markRunUnconfirmed,
  markTerminalTask,
  updateFinalCheckpoint,
  updateTaskStatus,
} from '../tasks.js'
import { redactSecrets } from '../redact.js'
import { safeMessage } from '../redact.js'
import { classifyAgentResult } from '../agent-result.js'
import { buildRunFailure } from '../agent-diagnostics.js'
import { runExitProof } from '../run-exit.js'
import { parseAgentEvents } from '../opencode-events.js'
import { getSandboxByName, getCommandStatus, runShellCapture } from '../sandbox.js'
import {
  buildSnapshotScript,
  buildTreeDiffScript,
  filterReadOnlyViolations,
  isTreeHash,
  parseSnapshotTree,
  summarizeChanges,
  type ChangeSummary,
} from '../changes.js'
import {
  attemptStop,
  probeTaskCommand,
  readCommandStatus,
  readSandboxState,
  stopTaskCommand,
} from '../sandbox-probe.js'
import { READ_UNVERIFIED_MESSAGE, decideReadVerification, type ReadVerification } from '../read-verify.js'
import {
  STATE_UNVERIFIED_MESSAGE,
  settleActiveClaim,
  settleTerminalClaim,
} from '../task-response.js'
import {
  STOP_UNCONFIRMED_MESSAGE,
  TASK_TIMEOUT_MS,
  TIMEOUT_MESSAGE,
  decideStopOutcome,
  decideTaskTimeout,
} from '../task-timeout.js'
import { planCancelAfterAttempt } from '../task-cancel-flow.js'
import {
  classifyCommandLookupError,
  decideRunAction,
  type CommandRead,
  type ExecBinding,
  type SandboxRead,
} from '../run-observation.js'
import { getSql } from '../db.js'
import { MAX_ARTIFACTS, buildArtifactEmitScript, isSafeRepoPath, parseArtifactEmit } from '../publish.js'
import { json, badRequest, unauthorized, notFound, serverError } from '../http.js'
import { executionBlockedBody, executionEnvironmentAllowed } from '../deployment-env.js'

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
  /** The changed bytes, kept because the sandbox is gone before a human publishes. */
  artifacts?: Array<{ path: string; status: string; contentBase64: string | null }>
}

/**
 * A failure/completion proof for the poll path: the command must be known to
 * have exited. Nothing here may free the project lock on a guess.
 */
function commandExitProofFrom(
  cmdStatus: { exitCode?: number | null; running?: boolean },
  checkpoint: Checkpoint,
): { kind: 'command_exited'; launchId: string | null; commandId: string } | null {
  return runExitProof({
    commandId: checkpoint.commandId ?? null,
    launchId: checkpoint.launchId ?? null,
    exitCode: cmdStatus.exitCode ?? null,
    running: cmdStatus.running,
  })
}

/**
 * The evidence that ties an observed exec to this task.
 *
 * A sandbox command is addressed as `/v2/sandboxes/sessions/<sessionId>/cmd/<cmdId>`,
 * so `commandId` alone identifies nothing across sandboxes: the pair written into
 * the checkpoint at launch is the binding, and a missing half means no binding.
 */
function execBinding(checkpoint: Checkpoint): ExecBinding {
  return checkpoint.sandboxName && checkpoint.commandId ? 'sandbox_command' : 'none'
}

/** Every provider credential the client may echo, for redaction only. */
function providerSecrets(): Array<string | undefined> {
  return [process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY]
}

const redactDiagnostic = (text: string): string => redactSecrets(text, providerSecrets())

const RUN_UNVERIFIED_MESSAGE =
  'توقّفت محاولة الوكيل دون نتيجة مقروءة، لكن تعذّر إثبات إيقاف عملية التنفيذ — المهمة تبقى محجوزة حتى يُثبت الإيقاف.'
const RUN_GONE_MESSAGE =
  'انتهى تنفيذ الوكيل دون إرجاع نتيجة (سجل الأمر لم يعد موجودًا في بيئة التنفيذ)، فأُنهيت المهمة كفاشلة.'
const RUN_SANDBOX_DOWN_MESSAGE =
  'انتهت بيئة التنفيذ قبل أن يُغلق سجل الأمر، فأُنهيت المهمة كفاشلة.'

/**
 * Closes a run that cannot be read, or explains why it stays `running`.
 *
 * Priority is the P0 order: an authoritative absence (the sandbox no longer has
 * the exec, or the sandbox itself is stopped) is a reliable stop proof; a
 * transport failure or a timeout is not, so the row keeps its reservation and the
 * user is told instead of hearing nothing.
 */
type ExecRecord =
  | {
      command: 'exited' | 'running'
      cmdStatus: Awaited<ReturnType<typeof getCommandStatus>>
      sandbox: SandboxRead
      sandboxHandle: Awaited<ReturnType<typeof getSandboxByName>>
    }
  | { command: 'absent' | 'unknown'; sandbox: SandboxRead }

/**
 * Reads the one record that decides the run, keeping "the sandbox says it does
 * not exist" apart from "the sandbox could not answer".
 */
async function readExecRecord(checkpoint: Checkpoint): Promise<ExecRecord> {
  if (!checkpoint.sandboxName || !checkpoint.commandId) return { command: 'unknown', sandbox: 'unknown' }
  let sandbox: Awaited<ReturnType<typeof getSandboxByName>>
  try {
    sandbox = await getSandboxByName(checkpoint.sandboxName)
  } catch (e) {
    return { command: 'unknown', sandbox: classifyCommandLookupError(e) === 'absent' ? 'down' : 'unknown' }
  }
  try {
    const cmdStatus = await getCommandStatus(sandbox, checkpoint.commandId)
    return {
      command: cmdStatus.running ? 'running' : 'exited',
      cmdStatus,
      sandbox: 'up',
      sandboxHandle: sandbox,
    }
  } catch (e) {
    return { command: classifyCommandLookupError(e) === 'absent' ? 'absent' : 'unknown', sandbox: 'up' }
  }
}

async function settleUnreadableRun(params: {
  taskId: string
  projectId: string
  userId: number
  checkpoint: Checkpoint
  command: CommandRead
  sandbox: SandboxRead
  timeoutExpired: boolean
}): Promise<{ status: string | null; errorMessage: string | null }> {
  const action = decideRunAction({
    command: params.command,
    sandbox: params.sandbox,
    // The binding is the pair recorded at launch: the sandbox that minted the
    // command and the command itself. One without the other binds nothing.
    binding: execBinding(params.checkpoint),
    timeoutExpired: params.timeoutExpired,
  })

  if (action.kind === 'fail' && params.checkpoint.commandId) {
    const message = action.proof === 'sandbox_down' ? RUN_SANDBOX_DOWN_MESSAGE : RUN_GONE_MESSAGE
    const finished = await markTerminalTask({
      taskId: params.taskId,
      target: 'failed',
      proof:
        action.proof === 'sandbox_down'
          ? { kind: 'sandbox_down' }
          : {
              kind: 'command_gone',
              launchId: params.checkpoint.launchId ?? null,
              commandId: params.checkpoint.commandId,
            },
      errorMessage: message,
    })
    if (finished.ok) {
      await addMessage({ projectId: params.projectId, taskId: params.taskId, role: 'system', text: message })
      return { status: 'failed', errorMessage: message }
    }
    const current = await getTaskForUser(params.taskId, params.userId)
    return { status: current?.status ?? null, errorMessage: current?.error_message ?? null }
  }

  if (action.kind === 'notice') {
    const message = action.reason === 'stop_unconfirmed' ? STOP_UNCONFIRMED_MESSAGE : RUN_UNVERIFIED_MESSAGE
    // The flag flips inside the UPDATE, so of two concurrent polls only one is
    // told it was first: the chat gets exactly one notice per run.
    const first = await markRunUnconfirmed({
      taskId: params.taskId,
      errorMessage: message,
      checkpoint: params.checkpoint,
      // An auditable record of what was observed and why nothing closed the row.
      audit: {
        reason: action.reason,
        observed: params.command,
        sandbox: params.sandbox,
        timeoutExpired: params.timeoutExpired,
        at: new Date().toISOString(),
      },
    })
    if (first) {
      await addMessage({ projectId: params.projectId, taskId: params.taskId, role: 'system', text: message })
    }
    return { status: 'running', errorMessage: message }
  }

  return { status: null, errorMessage: null }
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

  // Preview deployments may look at the platform; they may never touch a real sandbox.
  if (!executionEnvironmentAllowed()) return json(executionBlockedBody(), { status: 503 })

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
          // The stop is only a failure once the exec itself is known to be over:
          // an exited command, a command the sandbox no longer has, or a stopped
          // sandbox. A proven empty probe next to a phantom command is not enough.
          const record = await readExecRecord(checkpoint)
          if (record.command === 'exited') {
            const exit = commandExitProofFrom(record.cmdStatus, checkpoint)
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
              const settled = await settleUnreadableRun({
                taskId,
                projectId: task.project_id,
                userId: session.sub,
                checkpoint,
                command: 'unknown',
                sandbox: 'up',
                timeoutExpired: true,
              })
              if (settled.status !== null) status = settled.status
              if (settled.errorMessage !== null) errorMessage = settled.errorMessage
            }
          } else {
            const settled = await settleUnreadableRun({
              taskId,
              projectId: task.project_id,
              userId: session.sub,
              checkpoint,
              command: record.command,
              sandbox: record.sandbox,
              timeoutExpired: true,
            })
            if (settled.status !== null) status = settled.status
            if (settled.errorMessage !== null) errorMessage = settled.errorMessage
          }
        } else {
          // The stop could not be proven: the row keeps its reservation, and the
          // user is told once instead of watching a silent `running` forever.
          const first = await markRunUnconfirmed({
            taskId,
            errorMessage: STOP_UNCONFIRMED_MESSAGE,
            checkpoint,
            audit: { reason: 'timeout_expired', observed: 'unknown', sandbox: 'unknown', at: new Date().toISOString() },
          })
          errorMessage = STOP_UNCONFIRMED_MESSAGE
          if (first) {
            await addMessage({
              projectId: task.project_id,
              taskId,
              role: 'system',
              text: STOP_UNCONFIRMED_MESSAGE,
            })
          }
        }
      } else if (!checkpoint.commandId || !checkpoint.sandboxName) {
        // No exec reference to read: nothing can be proven, so the row keeps its
        // reservation and says so once instead of polling in silence.
        const settled = await settleUnreadableRun({
          taskId,
          projectId: task.project_id,
          userId: session.sub,
          checkpoint,
          command: 'unknown',
          sandbox: 'unknown',
          timeoutExpired: false,
        })
        if (settled.status !== null) status = settled.status
        if (settled.errorMessage !== null) errorMessage = settled.errorMessage
      } else if (checkpoint.commandId && checkpoint.sandboxName) {
        const record = await readExecRecord(checkpoint)
        const readable = record.command === 'exited' || record.command === 'running' ? record : null
        if (!readable) {
          // Nothing readable: the helper either proves an absence (and fails the
          // row) or keeps it running with a visible reason.
          const settled = await settleUnreadableRun({
            taskId,
            projectId: task.project_id,
            userId: session.sub,
            checkpoint,
            command: record.command,
            sandbox: record.sandbox,
            timeoutExpired: timeout.expired,
          })
          if (settled.status !== null) status = settled.status
          if (settled.errorMessage !== null) errorMessage = settled.errorMessage
        } else {
        const sandbox = readable.sandboxHandle
        const cmdStatus = readable.cmdStatus
        try {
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
                    // The sandbox is gone by the time a human presses "publish", so the
                    // changed bytes are captured now, bounded, and never truncated.
                    const files = checkpoint.changes.files.filter((file) => !file.status.startsWith('D'))
                    const paths = files.map((file) => file.path).filter(isSafeRepoPath).slice(0, MAX_ARTIFACTS)
                    const statuses = Object.fromEntries(files.map((file) => [file.path, file.status]))
                    const emitted = await runShellCapture(
                      sandbox,
                      buildArtifactEmitScript({ directory, headTree, paths }),
                    )
                    const parsed = parseArtifactEmit(emitted.stdout, statuses)
                    checkpoint.artifacts = parsed.ok ? parsed.artifacts : []
                    await updateFinalCheckpoint({ taskId, status: 'completed', checkpoint })
                  }
                } catch {
                  // Change collection is best-effort; the task itself already succeeded.
                }
              }
            } else {
              // The run failed. Its own output is the only explanation the user
              // has, so it is redacted, kept as diagnostics, and always answered
              // with an assistant message instead of an empty chat.
              const failure = buildRunFailure({
                reason: agentResult.reason,
                exitCode: cmdStatus.exitCode ?? null,
                stdout: cmdStatus.stdout,
                stderr: cmdStatus.stderr,
                agentText: events.text,
                eventErrors: events.errors,
                redact: redactDiagnostic,
              })
              errorMessage = failure.errorMessage
              const exit = commandExitProofFrom(cmdStatus, checkpoint)
              const finished = exit
                ? await markTerminalTask({
                    taskId,
                    target: 'failed',
                    proof: exit,
                    errorMessage,
                    checkpointPatch: { diagnostics: failure.diagnostics },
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
              if (finished.ok) {
                await addMessage({
                  projectId: task.project_id,
                  taskId,
                  role: 'assistant',
                  text: failure.assistantText,
                })
              } else {
                errorMessage = lost?.error_message ?? errorMessage
                if (lost?.status === 'running') {
                  // Still ours and still active: the reason is stored once so the
                  // row never sits silent, and never yields to `cancelling`.
                  const first = await markRunUnconfirmed({ taskId, errorMessage, checkpoint })
                  if (first) {
                    await addMessage({
                      projectId: task.project_id,
                      taskId,
                      role: 'assistant',
                      text: failure.assistantText,
                    })
                  }
                }
              }
            }
          }
        } catch {
          // The record was readable but something after it was not (a snapshot,
          // a diff, a message write). Nothing about the agent changed, so the
          // row is never failed here — and the user is told, never left silent.
          const settled = await settleUnreadableRun({
            taskId,
            projectId: task.project_id,
            userId: session.sub,
            checkpoint,
            command: 'unknown',
            sandbox: 'up',
            timeoutExpired: timeout.expired,
          })
          if (settled.status !== null) status = settled.status
          if (settled.errorMessage !== null) errorMessage = settled.errorMessage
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
    return serverError(safeMessage(e, 'Task fetch failed'))
  }
}
