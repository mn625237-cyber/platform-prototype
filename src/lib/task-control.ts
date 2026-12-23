import { describeApiError, describeNetworkError, describeTaskError } from './api-errors.ts'

export type CancelOutcome =
  | { kind: 'cancelled'; status: string }
  | {
      kind: 'pending'
      message: string
      status: string | null
      reason: string | null
      retryable: boolean
      needsAttention: boolean
    }
  | { kind: 'error'; message: string }

const FINISHED_STATUSES = new Set(['completed', 'failed', 'cancelled'])

export function canCancelTask(status: string | null | undefined): boolean {
  return typeof status !== 'string' || !FINISHED_STATUSES.has(status)
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function readMessage(payload: unknown): string | null {
  const message = asRecord(payload).message
  return typeof message === 'string' && message.trim().length > 0 ? message : null
}

/**
 * The cancel endpoint either confirms the stop (2xx) or keeps the task active
 * (409 cancel_pending) because the agent could not be proven stopped yet.
 */
export function parseCancelResult(httpStatus: number, payload: unknown): CancelOutcome {
  const body = asRecord(payload)
  const status = typeof body.status === 'string' ? body.status : null

  if (httpStatus >= 200 && httpStatus < 300) {
    return { kind: 'cancelled', status: status ?? 'cancelled' }
  }
  if (httpStatus === 409 && body.error === 'cancel_pending') {
    const message = readMessage(payload)
    const reason = typeof body.reason === 'string' ? body.reason : null
    return {
      kind: 'pending',
      status,
      reason,
      // The server owns the budget: a retry may only be offered when it says so.
      retryable: body.retryable !== false,
      needsAttention: body.needsAttention === true,
      message: message
        ? describeApiError({ status: httpStatus, error: message, context: 'cancel' })
        : 'لم نتمكن بعد من تأكيد توقف الوكيل، والمهمة ما زالت تحتجز المشروع.',
    }
  }
  return { kind: 'error', message: describeApiError({ status: httpStatus, error: readMessage(payload), context: 'cancel' }) }
}

type CancelFetch = (
  input: string,
  init?: { method?: string },
) => Promise<{ status: number; json?: () => Promise<unknown> }>

export async function requestTaskCancel(taskId: string, fetchImpl: CancelFetch = fetch): Promise<CancelOutcome> {
  try {
    const res = await fetchImpl(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' })
    const payload = typeof res.json === 'function' ? await res.json().catch(() => null) : null
    return parseCancelResult(res.status, payload)
  } catch {
    return { kind: 'error', message: describeNetworkError('cancel') }
  }
}

export type TaskOutcome = { status: string | null; error?: string | null }

/** Terminal statuses must explain themselves; a silent failure is not a result. */
export function taskOutcomeNotice(task: TaskOutcome): string {
  if (task.status === 'failed') {
    return `فشلت المهمة: ${describeTaskError(task.error)}`
  }
  if (task.status === 'cancelled') return 'أُلغيت المهمة وتوقف الوكيل.'
  return ''
}
