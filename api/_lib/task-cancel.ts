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

/** The launch bookkeeping a stop attempt needs, whether or not an exec was recorded. */
export type LaunchRef = {
  sandboxName: string
  commandId: string | null
  agentPidFile: string | null
  launchId: string | null
  /** /proc/uptime ticks at intent, the same clock as /proc/<pid>/stat starttime. */
  launchIntentTicks: number | null
}

export function readLaunchRef(value: unknown): LaunchRef | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const str = (input: unknown): string | null =>
    typeof input === 'string' && input.length > 0 ? input : null
  const sandboxName = str(record.sandboxName)
  if (!sandboxName) return null
  const ticksRaw = record.launchIntentTicks
  const ticks =
    typeof ticksRaw === 'number' && Number.isFinite(ticksRaw)
      ? ticksRaw
      : typeof ticksRaw === 'string' && /^\d+$/.test(ticksRaw)
        ? Number(ticksRaw)
        : null
  return {
    sandboxName,
    commandId: str(record.commandId),
    agentPidFile: str(record.agentPidFile),
    launchId: str(record.launchId),
    launchIntentTicks: ticks,
  }
}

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

/** Wording for a stop that was attempted and cannot be confirmed yet. */
export const CANCEL_STILL_RUNNING_MESSAGE =
  'لم يؤكد الوكيل توقفه بعد، وما زالت المهمة تحتجز المشروع. أعد المحاولة بعد قليل.'

/** Wording for a stop that could not even be attempted safely. */
export const CANCEL_UNPROVEN_MESSAGE =
  'تعذّر إثبات ملكية عملية الوكيل، لذلك لم تُرسل أي إشارة إيقاف وما زالت المهمة تحتجز المشروع. راجع لوحة Vercel Sandbox.'

export type CancelPendingReason =
  | 'stop_unconfirmed'
  | 'liveness_unknown'
  | 'insufficient_data'
  | 'ownership_unproven'
  | 'attempt_in_flight'
  | 'attempts_exhausted'
  | 'state_not_supported'

export type CancelPendingBody = {
  error: 'cancel_pending'
  message: string
  reason: string
  status: string
  /** False once the bounded attempts are spent: a retry cannot signal again. */
  retryable: boolean
  needsAttention: boolean
}

const REASON_MESSAGES: Record<string, string> = {
  attempt_in_flight: 'طلب إلغاء آخر قيد التنفيذ لهذه المهمة، ولم تُرسل أي إشارة جديدة. أعد المحاولة بعد قليل.',
  attempts_exhausted:
    'استُنفدت محاولات الإيقاف المسموحة دون إثبات التوقف، ولم تُرسل أي إشارة جديدة. أوقف الصندوق من لوحة Vercel ثم أعد المحاولة.',
  ownership_unproven: CANCEL_UNPROVEN_MESSAGE,
  state_not_supported: 'حالة الإلغاء الجديدة غير مدعومة في قاعدة البيانات بعد؛ لم تُغيَّر حالة المهمة.',
  stop_unconfirmed: CANCEL_STILL_RUNNING_MESSAGE,
  liveness_unknown: 'تعذّر التحقق من حالة الوكيل الآن، وما زالت المهمة تحتجز المشروع. أعد المحاولة بعد قليل.',
  insufficient_data: 'لا تتوفر بيانات كافية لإثبات توقف الوكيل، وما زالت المهمة تحتجز المشروع.',
}

export function cancelPendingBody(outcome: {
  reason: CancelPendingReason | string
  status: string
  retryable?: boolean
  attemptsLeft?: number
}): CancelPendingBody {
  const reason = outcome.reason
  return {
    error: 'cancel_pending',
    message: REASON_MESSAGES[reason] ?? CANCEL_STILL_RUNNING_MESSAGE,
    reason,
    status: outcome.status,
    retryable: outcome.retryable ?? reason !== 'attempts_exhausted',
    needsAttention: reason === 'attempts_exhausted' || reason === 'ownership_unproven',
    ...(typeof outcome.attemptsLeft === 'number' ? { attemptsLeft: outcome.attemptsLeft } : {}),
  }
}
