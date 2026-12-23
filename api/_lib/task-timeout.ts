/** Wall-clock limits and the wording used when a task is stopped by them. */

export const TASK_TIMEOUT_MS = 12 * 60 * 1000
/** Extra time the sandbox gets beyond our own deadline before it SIGKILLs. */
export const SANDBOX_KILL_MARGIN_MS = 60 * 1000
/** The agent's own exec deadline, still short of the sandbox lifetime. */
export const AGENT_EXEC_TIMEOUT_MS = TASK_TIMEOUT_MS + SANDBOX_KILL_MARGIN_MS

export const TIMEOUT_MESSAGE = 'تجاوزت المهمة المهلة المسموحة فأُوقفت العملية.'
export const STOP_UNCONFIRMED_MESSAGE =
  'تجاوزت المهمة المهلة، لكن تعذّر إثبات إيقاف العملية — قد تكون ما زالت تعمل. راجع لوحة Vercel Sandbox.'

export type TimeoutState = { expired: boolean; elapsedMs: number | null }

export function decideTaskTimeout(params: {
  startedAt: string | null | undefined
  now: number
  timeoutMs?: number
}): TimeoutState {
  const timeoutMs = params.timeoutMs ?? TASK_TIMEOUT_MS
  if (!params.startedAt) return { expired: false, elapsedMs: null }
  const started = Date.parse(params.startedAt)
  if (Number.isNaN(started)) return { expired: false, elapsedMs: null }
  const elapsedMs = params.now - started
  return { expired: elapsedMs >= timeoutMs, elapsedMs }
}

export type StopProof = 'stopped' | 'gone' | 'running' | 'unknown'
export type TimeoutOutcome = 'failed' | 'stop_unconfirmed'

/** Only a proven stop may be reported as a finished task. */
export function decideStopOutcome(proof: StopProof): TimeoutOutcome {
  return proof === 'stopped' || proof === 'gone' ? 'failed' : 'stop_unconfirmed'
}
