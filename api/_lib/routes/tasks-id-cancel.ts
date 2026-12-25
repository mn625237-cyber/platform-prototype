import { getSessionFromRequest } from '../auth.js'
import { addMessage, claimStopAttempt, getTaskForUser, markTerminalTask, readLifecycleFacts, recordStopOutcome } from '../tasks.js'
import { cancelPendingBody, type CancelPendingReason } from '../task-cancel.js'
import { attemptStop, readCommandStatus, readSandboxState } from '../sandbox-probe.js'
import {
  MAX_STOP_ATTEMPTS,
  planCancelAfterAttempt,
  planCancelStart,
  type CancelProof,
} from '../task-cancel-flow.js'
import type { TerminalProof } from '../task-transitions.js'
import { buildCancelFailure, type CancelStage } from '../cancel-failure.js'
import { json, badRequest, unauthorized, notFound, originOkStrict } from '../http.js'
import { executionBlockedBody, executionEnvironmentAllowed } from '../deployment-env.js'

export const config = { runtime: 'nodejs' as const }

const CANCELLED_MESSAGE = 'أُلغيت المهمة وتوقف الوكيل.'

function isFinal(status: string | null | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

function isCheckViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '23514'
}

function toTerminalProof(proof: CancelProof, claimToken: string): TerminalProof {
  if (proof.kind === 'signal_verified') {
    return { kind: 'signal_verified', launchId: proof.launchId ?? '', commandId: proof.commandId ?? '' }
  }
  if (proof.kind === 'cancel_exited') {
    return { kind: 'cancel_exited', commandId: proof.commandId ?? '', claimToken }
  }
  return { kind: 'sandbox_down' }
}

/**
 * Cancelling a launched task is a bounded, proof-bound stop:
 *
 * 1. the row is claimed into `cancelling` with a new epoch and token (one writer);
 * 2. a stopped sandbox finalizes it without any signal;
 * 3. otherwise one stop attempt runs: evidence first, group signals only for a
 *    proven group;
 * 4. only a proof bound to this attempt may write `cancelled`. Anything else
 *    keeps the reserve and says why.
 */
export async function POST(req: Request): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  // Preview deployments may look at the platform; they may never touch a real sandbox.
  if (!executionEnvironmentAllowed()) return json(executionBlockedBody(), { status: 503 })

  const url = new URL(req.url)
  const pathMatch = /\/api\/tasks\/([^/]+)\/cancel/.exec(url.pathname)
  const taskId = pathMatch?.[1]
  if (!taskId) return badRequest('Missing task id')

  // Tracked so an unexpected throw can name the step it died in, and so the
  // answer can say whether a signal could already have been sent.
  let stage: CancelStage = 'read_task'
  try {
    const task = await getTaskForUser(taskId, session.sub)
    if (!task) return notFound('Task not found')

    stage = 'read_facts'
    const facts = await readLifecycleFacts(taskId)
    if (!facts) return notFound('Task not found')

    const start = planCancelStart({
      status: facts.status,
      launchId: facts.launchId,
      launchPhase: facts.launchPhase,
      commandId: facts.commandId,
      stopAttemptToken: facts.stopAttemptToken,
      stopAttemptOutcome: facts.stopAttemptOutcome,
      stopAttempts: facts.stopAttempts,
      cancelExhausted: facts.cancelExhausted,
    })

    if (start.kind === 'already_final') {
      return json({ ok: true, status: start.status, note: 'already finalized', confirmed: true })
    }

    if (start.kind === 'never_launched') {
      const finished = await markTerminalTask({ taskId, target: 'cancelled', proof: { kind: 'never_launched' } })
      if (finished.ok) {
        await addMessage({
          projectId: task.project_id,
          taskId,
          role: 'system',
          text: 'أُلغيت المهمة قبل بدء الوكيل.',
        })
        return json({ ok: true, status: 'cancelled', confirmed: true })
      }
      const current = await getTaskForUser(taskId, session.sub)
      return json(
        cancelPendingBody({ reason: 'attempt_in_flight', status: current?.status ?? facts.status }),
        { status: 409 },
      )
    }

    if (start.kind === 'pending') {
      return json(cancelPendingBody({ reason: start.reason, status: facts.status }), { status: 409 })
    }

    stage = 'claim'
    let claim: Awaited<ReturnType<typeof claimStopAttempt>>
    try {
      claim = await claimStopAttempt({ taskId, maxAttempts: MAX_STOP_ATTEMPTS })
    } catch (error) {
      if (isCheckViolation(error)) {
        // The database has not been migrated to allow `cancelling` yet.
        return json(cancelPendingBody({ reason: 'state_not_supported', status: facts.status }), { status: 409 })
      }
      throw error
    }
    if (!claim.ok) {
      if (claim.reason === 'state_unverified') {
        // The database could not be asked whether the lock still covers
        // `cancelling`. No signal was sent and nothing was written.
        const failure = buildCancelFailure({
          stage: 'claim',
          error: new Error('database unavailable while verifying the active-task index'),
        })
        console.error(JSON.stringify({ ...failure.log, taskId, ts: Date.now() }))
        return json(failure.body, { status: failure.status })
      }
      const current = await getTaskForUser(taskId, session.sub)
      const reason: CancelPendingReason =
        claim.reason === 'unsupported'
          ? 'state_not_supported'
          : claim.reason === 'exhausted'
            ? 'attempts_exhausted'
            : 'attempt_in_flight'
      return json(cancelPendingBody({ reason, status: current?.status ?? facts.status }), { status: 409 })
    }

    stage = 'sandbox_state'
    // A reported stopped sandbox cannot host any process: no signal is needed.
    if ((await readSandboxState(task.checkpoint)) === 'down') {
      const finished = await markTerminalTask({ taskId, target: 'cancelled', proof: { kind: 'sandbox_down' } })
      if (finished.ok) {
        await addMessage({ projectId: task.project_id, taskId, role: 'system', text: CANCELLED_MESSAGE })
        return json({ ok: true, status: 'cancelled', confirmed: true, proof: 'sandbox_down' })
      }
      const afterDown = await getTaskForUser(taskId, session.sub)
      if (afterDown && isFinal(afterDown.status)) {
        return json({ ok: true, status: afterDown.status, confirmed: true })
      }
    }

    stage = 'stop'
    const attempt = await attemptStop(task.checkpoint)
    stage = 'command_read'
    const command = await readCommandStatus(task.checkpoint)
    const claimed = await readLifecycleFacts(taskId)

    const decision = planCancelAfterAttempt({
      status: claimed?.status ?? facts.status,
      launchId: claimed?.launchId ?? facts.launchId,
      commandId: claimed?.commandId ?? facts.commandId,
      claimToken: claimed?.stopAttemptToken ?? null,
      ownership: attempt.ownership,
      signalSent: attempt.signalSent,
      liveness: attempt.liveness,
      commandKnown: command.known,
      commandRunning: command.running,
    })

    if (decision.kind === 'finalize') {
      stage = 'finalize'
      const finished = await markTerminalTask({
        taskId,
        target: 'cancelled',
        proof: toTerminalProof(decision.proof, claim.token),
        claim: {
          token: claim.token,
          epoch: claim.epoch,
          launchId: claimed?.launchId ?? facts.launchId ?? '',
        },
      })
      if (finished.ok) {
        await addMessage({ projectId: task.project_id, taskId, role: 'system', text: CANCELLED_MESSAGE })
        return json({ ok: true, status: 'cancelled', confirmed: true, proof: decision.proof.kind })
      }
      const current = await getTaskForUser(taskId, session.sub)
      if (current && isFinal(current.status)) {
        // Another writer (the poll) closed the same row first: report the truth.
        return json({ ok: true, status: current.status, confirmed: true })
      }
      return json(
        cancelPendingBody({ reason: 'attempt_in_flight', status: current?.status ?? 'cancelling' }),
        { status: 409 },
      )
    }

    stage = 'record'
    await recordStopOutcome({
      taskId,
      token: claim.token,
      outcome: decision.outcome,
      maxAttempts: MAX_STOP_ATTEMPTS,
    })
    const current = await getTaskForUser(taskId, session.sub)
    return json(cancelPendingBody({ reason: decision.reason, status: current?.status ?? 'cancelling' }), {
      status: 409,
    })
  } catch (e) {
    // One safe answer, one diagnostic line, and never the driver's text: the
    // request must not claim a signal was or was not sent beyond what it knows.
    const failure = buildCancelFailure({ stage, error: e })
    console.error(JSON.stringify({ ...failure.log, taskId, ts: Date.now() }))
    return json(failure.body, { status: failure.status })
  }
}
