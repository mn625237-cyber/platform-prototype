/**
 * What a failed cancel request is allowed to say.
 *
 * The handler used to answer every unexpected throw with 500 and the raw
 * exception text: the user saw a generic "server error", nothing was logged, and
 * no one could tell whether a stop signal had been sent. A failure before the
 * stop sequence provably sent nothing; a failure after it must say so instead of
 * pretending. Neither may echo the driver's message.
 *
 * No imports: the rules are exercised directly by the test runner.
 */

export type CancelStage =
  | 'auth'
  | 'read_task'
  | 'read_facts'
  | 'claim'
  | 'sandbox_state'
  | 'stop'
  | 'command_read'
  | 'finalize'
  | 'record'

export type CancelFailureKind = 'not_configured' | 'transport' | 'unknown'

export type CancelFailure = {
  status: 503
  body: {
    error: string
    reason: 'cancel_unavailable'
    stage: CancelStage
    signalMayHaveBeenSent: boolean
  }
  log: {
    where: 'tasks/cancel'
    stage: CancelStage
    kind: CancelFailureKind
    name: string
    code: string | null
    message: string
  }
}

/** Every stage at or after the stop sequence may have signalled a process. */
const SIGNAL_STAGES: CancelStage[] = ['stop', 'command_read', 'finalize', 'record']

export function signalMayHaveBeenSent(stage: CancelStage): boolean {
  return SIGNAL_STAGES.includes(stage)
}

const MESSAGE_BEFORE_STOP =
  'تعذّر بدء طلب الإيقاف على الخادم، ولم تُرسل أي إشارة إيقاف. أعد المحاولة بعد قليل.'
const MESSAGE_AFTER_STOP =
  'انقطع طلب الإيقاف بعد محاولة الإرسال. تحقّق من حالة المهمة قبل إعادة المحاولة.'

/** Diagnostics without credentials, connection strings or query text. */
export function scrubDiagnostic(text: string): string {
  return text
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted-url]')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240)
}

export function classifyCancelError(error: unknown): {
  kind: CancelFailureKind
  name: string
  code: string | null
  message: string
} {
  if (typeof error !== 'object' || error === null) {
    return { kind: 'unknown', name: typeof error, code: null, message: String(error) }
  }
  const record = error as { name?: unknown; message?: unknown; code?: unknown }
  const name = typeof record.name === 'string' ? record.name : 'Error'
  const message = typeof record.message === 'string' ? record.message : ''
  const code = typeof record.code === 'string' ? record.code : null
  if (/DATABASE_URL|SESSION_SECRET|not configured|must be set/i.test(message)) {
    return { kind: 'not_configured', name, code, message }
  }
  if (
    /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|socket hang up|network|timeout|timed out|NeonDbError|database/i.test(
      message,
    ) ||
    code !== null
  ) {
    return { kind: 'transport', name, code, message }
  }
  return { kind: 'unknown', name, code, message }
}

export function buildCancelFailure(params: {
  stage: CancelStage
  error: unknown
}): CancelFailure {
  const classified = classifyCancelError(params.error)
  const signal = signalMayHaveBeenSent(params.stage)
  return {
    status: 503,
    body: {
      error: signal ? MESSAGE_AFTER_STOP : MESSAGE_BEFORE_STOP,
      reason: 'cancel_unavailable',
      stage: params.stage,
      signalMayHaveBeenSent: signal,
    },
    log: {
      where: 'tasks/cancel',
      stage: params.stage,
      kind: classified.kind,
      name: classified.name,
      code: classified.code,
      message: scrubDiagnostic(classified.message),
    },
  }
}
