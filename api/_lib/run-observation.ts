/**
 * What the poll may conclude when it cannot read the agent's exec record.
 *
 * A `running` row is only closed with a reliable stop proof. Three observations
 * qualify, and nothing else:
 *
 * - the command record says the exec exited (`command_exited`);
 * - the sandbox no longer has that command at all, which is authoritative: an
 *   exec that does not exist cannot be running (`command_gone`);
 * - the sandbox itself is stopped (`sandbox_down`).
 *
 * A transport failure, a timeout, or a process that vanished while the SDK still
 * reports it as running proves nothing, so the row keeps `running` — but the
 * caller must tell the user instead of staying silent.
 *
 * Import-free so the rules are exercised directly by the test runner.
 */

export type CommandRead = 'exited' | 'running' | 'absent' | 'unknown'
export type SandboxRead = 'up' | 'down' | 'unknown'

export type RunAction =
  /** The caller has a readable command and continues with its own result path. */
  | { kind: 'settle' }
  /** Nothing is proven yet; the row keeps running and no one needs to be told. */
  | { kind: 'wait' }
  /** A reliable absence proof exists; the caller may fail the row. */
  | { kind: 'fail'; proof: 'command_gone' | 'sandbox_down'; reason: string }
  /** The row keeps running, but the user must be told why nothing closed it. */
  | { kind: 'notice'; reason: 'command_unknown' | 'stop_unconfirmed' }

const ABSENT = /(?:not found|does not exist|no such command|unknown command|\b404\b|gone)/i
/**
 * Wording that means "we could not ask", however much the rest of the message
 * looks like an absence. A timeout must never be read as "the command is gone".
 */
const UNREADABLE = /(?:timeout|timed out|ETIMEDOUT|deadline|abort|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up)/i

/**
 * Distinguishes "the sandbox says this command does not exist" from "we could not
 * ask". Only the first is evidence.
 */
export function classifyCommandLookupError(error: unknown): 'absent' | 'unknown' {
  const message =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null
          ? JSON.stringify(error)
          : String(error)
  const status = (error as { status?: unknown; statusCode?: unknown } | null)?.status
  const code = (error as { status?: unknown; statusCode?: unknown } | null)?.statusCode
  if (status === 404 || code === 404) return 'absent'
  // An explicit non-404 status is the server's own answer, and a transport
  // wording is a failed question: neither may be upgraded to an absence by a
  // substring in the message (a 500 body can quote "not found").
  const explicit = typeof status === 'number' ? status : typeof code === 'number' ? code : null
  if (explicit !== null && explicit !== 404) return 'unknown'
  if (UNREADABLE.test(message)) return 'unknown'
  return ABSENT.test(message) ? 'absent' : 'unknown'
}

/**
 * The one decision the poll makes when the exec record is not readable as an
 * exit. Order matters: an authoritative absence wins over a transport failure.
 */
export function decideRunAction(input: {
  command: CommandRead
  sandbox: SandboxRead
  timeoutExpired: boolean
}): RunAction {
  if (input.command === 'exited') return { kind: 'settle' }
  if (input.command === 'absent') {
    return { kind: 'fail', proof: 'command_gone', reason: 'command-record-gone' }
  }
  if (input.command === 'unknown' && input.sandbox === 'down') {
    return { kind: 'fail', proof: 'sandbox_down', reason: 'sandbox-down' }
  }
  if (input.command === 'unknown') return { kind: 'notice', reason: 'command_unknown' }
  // The SDK still reports the exec as running: only the deadline may speak, and
  // only to say that nothing could be proven.
  return input.timeoutExpired ? { kind: 'notice', reason: 'stop_unconfirmed' } : { kind: 'wait' }
}
