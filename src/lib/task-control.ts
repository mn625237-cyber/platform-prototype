export type CancelOutcome =
  | { kind: 'cancelled'; status: string }
  | { kind: 'pending'; message: string; status: string | null }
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
    return {
      kind: 'pending',
      status,
      message: readMessage(payload) ?? 'لم نتمكن بعد من تأكيد توقف الوكيل، والمهمة ما زالت تحتجز المشروع.',
    }
  }
  return { kind: 'error', message: readMessage(payload) ?? `تعذّر إيقاف المهمة (رمز ${httpStatus}).` }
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
  } catch (error) {
    return { kind: 'error', message: error instanceof Error ? error.message : 'تعذّر الاتصال بالخادم.' }
  }
}

export type TaskOutcome = { status: string | null; error?: string | null }

/** Terminal statuses must explain themselves; a silent failure is not a result. */
export function taskOutcomeNotice(task: TaskOutcome): string {
  if (task.status === 'failed') {
    const reason = typeof task.error === 'string' ? task.error.trim() : ''
    return `فشلت المهمة: ${reason || 'لم يصل سبب واضح من بيئة التنفيذ.'}`
  }
  if (task.status === 'cancelled') return 'أُلغيت المهمة وتوقف الوكيل.'
  return ''
}
