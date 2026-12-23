import type { LivenessState, TaskRow } from './task-guard.js'

/**
 * Stop-attempt ledger types live with the ledger itself; re-exported here because
 * cancellation is where they are consumed.
 */
export type {
  AttemptRecord,
  StopAttemptOutcome,
  StopAttemptState,
  StopProofKind,
} from './task-attempts.js'

// Mirrors the tasks.status CHECK constraint; kept local so this module stays
// free of runtime imports and can be exercised directly by the test runner.
const FINISHED = new Set(['completed', 'failed', 'cancelled'])

export type TaskCheckpoint = { commandId: string; sandboxName: string; agentPidFile: string | null }

export function readCheckpoint(value: unknown): TaskCheckpoint | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const commandId = typeof record.commandId === 'string' && record.commandId.length > 0 ? record.commandId : null
  const sandboxName = typeof record.sandboxName === 'string' && record.sandboxName.length > 0 ? record.sandboxName : null
  const agentPidFile = typeof record.agentPidFile === 'string' && record.agentPidFile.length > 0 ? record.agentPidFile : null
  return commandId && sandboxName ? { commandId, sandboxName, agentPidFile } : null
}

export type CancelOutcome =
  | { ok: true; status: 'cancelled' }
  | {
      ok: false
      confirmed: false
      reason: 'stop_unconfirmed' | 'liveness_unknown' | 'insufficient_data'
      status: string
    }

/**
 * Cancelling is only allowed to free the project once the agent command is
 * proven stopped. A task that never launched (no checkpoint) can be cancelled
 * straight away; anything else keeps its status until the proof exists.
 */
export async function resolveCancellation(
  task: Pick<TaskRow, 'status' | 'started_at'> & { checkpoint: unknown },
  deps: {
    probe: () => Promise<LivenessState>
    stop: () => Promise<void>
    markCancelled: () => Promise<void>
  },
): Promise<CancelOutcome> {
  if (FINISHED.has(task.status)) return { ok: true, status: 'cancelled' }

  const ref = readCheckpoint(task.checkpoint)
  if (!ref) {
    // A task is only safe to cancel without probing when it provably never
    // started. A missing checkpoint on a started task is inconsistent data:
    // keep the project reserved and ask for review instead of guessing.
    if (task.started_at === null) {
      await deps.markCancelled()
      return { ok: true, status: 'cancelled' }
    }
    return { ok: false, confirmed: false, reason: 'insufficient_data', status: task.status }
  }
  if (!ref.agentPidFile) {
    // Started before scoped process tracking existed: the stop cannot be proven.
    return { ok: false, confirmed: false, reason: 'insufficient_data', status: task.status }
  }

  let liveness = await deps.probe()
  if (liveness === 'running') {
    try {
      await deps.stop()
    } catch {
      return { ok: false, confirmed: false, reason: 'stop_unconfirmed', status: task.status }
    }
    liveness = await deps.probe()
  }

  if (liveness === 'stopped' || liveness === 'gone') {
    await deps.markCancelled()
    return { ok: true, status: 'cancelled' }
  }

  return {
    ok: false,
    confirmed: false,
    reason: liveness === 'running' ? 'stop_unconfirmed' : 'liveness_unknown',
    status: task.status,
  }
}

export function cancelPendingBody(outcome: { reason: string; status: string }): {
  error: 'cancel_pending'
  message: string
  reason: string
  status: string
} {
  return {
    error: 'cancel_pending',
    message:
      'لم نتمكن بعد من تأكيد توقف الوكيل، لذلك ما زالت المهمة تحتجز المشروع. أعد المحاولة بعد قليل.',
    reason: outcome.reason,
    status: outcome.status,
  }
}
