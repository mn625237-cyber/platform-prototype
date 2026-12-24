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

export type RunStatus = 'running' | 'cancelling'
export type RunObservationKind = 'exited' | 'absent' | 'sandbox_down' | 'unknown' | 'running'

/**
 * What ties the observed exec to this task.
 *
 * A `commandId` on its own is not a key: the sandbox API addresses a command as
 * `/v2/sandboxes/sessions/<sessionId>/cmd/<cmdId>`, so the id is only meaningful
 * inside the sandbox session that minted it. The binding is therefore the pair
 * `(sandboxName, commandId)` recorded in the task checkpoint at launch, and
 * `sandbox_command` may only be claimed when both are present and the read came
 * from that sandbox. Without the pair nothing is bound and nothing is closed.
 */
export type ExecBinding = 'sandbox_command' | 'none'

/**
 * Process-group evidence for the *signal* path, never for a plain poll.
 *
 * Only `runStopSequence` can prove a group is ours (launch marker in the
 * environment, one session, start times). A poll has no such evidence, so it
 * reports `unproven` — it must not borrow an ownership value it never observed.
 */
export type GroupEvidence = 'ours' | 'foreign' | 'unproven'

export type ReconcileReason =
  | 'command_exited'
  | 'command_gone'
  | 'sandbox_down'
  | 'cancelled_exited'
  | 'cancelled_sandbox_down'
  | 'no_exec_reference'
  | 'still_running'
  | 'timeout_expired'
  | 'transport_failure'
  | 'foreign_process'

export type ReconcileProof = 'command_exited' | 'command_gone' | 'sandbox_down' | 'cancel_exited' | null

export type ReconcileDecision = {
  action: 'settle' | 'finalize' | 'hold'
  target: 'failed' | 'cancelled' | null
  proof: ReconcileProof
  reason: ReconcileReason
  notice: 'none' | 'transport' | 'stop_unconfirmed'
  /** Everything the caller records so the decision can be audited later. */
  audit: {
    status: RunStatus
    observed: RunObservationKind
    binding: ExecBinding
    group: GroupEvidence
    exitCode: number | null
    reason: ReconcileReason
  }
}

/**
 * One table for one question: what may happen to a run nobody can read?
 *
 * The poll, the deadline and the cancel recovery all ask it, and every answer is
 * explicit: `settle` (a readable exit the caller classifies), `finalize` (a proof
 * exists, close the row) or `hold` (nothing is proven: keep the row, never free
 * the project lock, optionally tell the user once). Reasons are codes so the
 * decision is auditable without reading prose.
 *
 * No branch here restarts a task: reconciliation only closes or waits.
 */
export function reconcileRun(input: {
  status: RunStatus
  observation: RunObservationKind
  binding: ExecBinding
  group: GroupEvidence
  timeoutExpired: boolean
  exitCode?: number | null
}): ReconcileDecision {
  const base = {
    status: input.status,
    observed: input.observation,
    binding: input.binding,
    group: input.group,
    exitCode: input.exitCode ?? null,
  }
  const decide = (
    action: ReconcileDecision['action'],
    target: ReconcileDecision['target'],
    proof: ReconcileProof,
    reason: ReconcileReason,
    notice: ReconcileDecision['notice'] = 'none',
  ): ReconcileDecision => ({ action, target, proof, reason, notice, audit: { ...base, reason } })

  // No bound exec to reason about: a row is never closed on a guess about what it owns.
  if (input.binding === 'none') return decide('hold', null, null, 'no_exec_reference', 'transport')

  if (input.observation === 'exited') {
    // Group evidence is checked before any target: an exec that belongs to
    // someone else must not close this row, not even as `cancelled`.
    if (input.group === 'foreign') return decide('hold', null, null, 'foreign_process', 'transport')
    if (input.status === 'cancelling') return decide('finalize', 'cancelled', 'cancel_exited', 'cancelled_exited')
    return decide('settle', null, 'command_exited', 'command_exited')
  }

  if (input.observation === 'absent') {
    // An exec the sandbox does not have cannot be running: authoritative absence.
    return input.status === 'cancelling'
      ? decide('finalize', 'cancelled', 'cancel_exited', 'cancelled_exited')
      : decide('finalize', 'failed', 'command_gone', 'command_gone')
  }

  if (input.observation === 'sandbox_down') {
    return input.status === 'cancelling'
      ? decide('finalize', 'cancelled', 'sandbox_down', 'cancelled_sandbox_down')
      : decide('finalize', 'failed', 'sandbox_down', 'sandbox_down')
  }

  if (input.observation === 'running') {
    // The exec is alive; only the deadline may speak, and only to say so.
    return input.timeoutExpired
      ? decide('hold', null, null, 'timeout_expired', 'stop_unconfirmed')
      : decide('hold', null, null, 'still_running')
  }

  // `unknown`: the question failed. Never an exit, never a released lock, and the
  // deadline does not turn a failed question into a stop proof — the notice says
  // the record could not be read, which is what actually happened.
  if (input.group === 'foreign') return decide('hold', null, null, 'foreign_process', 'transport')
  return decide('hold', null, null, 'transport_failure', 'transport')
}

function observationOf(input: { command: CommandRead; sandbox: SandboxRead }): RunObservationKind {
  if (input.command === 'exited') return 'exited'
  if (input.command === 'absent') return 'absent'
  if (input.command === 'running') return 'running'
  return input.sandbox === 'down' ? 'sandbox_down' : 'unknown'
}

/**
 * The adapter the poll speaks: same shape, and the table above is the only
 * place that decides.
 */
export function decideRunAction(input: {
  command: CommandRead
  sandbox: SandboxRead
  binding: ExecBinding
  timeoutExpired: boolean
}): RunAction {
  const decision = reconcileRun({
    status: 'running',
    observation: observationOf(input),
    binding: input.binding,
    // A poll reads no process group, so it cannot claim more than this.
    group: 'unproven',
    timeoutExpired: input.timeoutExpired,
  })
  if (decision.action === 'settle') return { kind: 'settle' }
  if (decision.action === 'finalize') {
    return decision.proof === 'sandbox_down'
      ? { kind: 'fail', proof: 'sandbox_down', reason: 'sandbox-down' }
      : { kind: 'fail', proof: 'command_gone', reason: 'command-record-gone' }
  }
  if (decision.notice === 'stop_unconfirmed') return { kind: 'notice', reason: 'stop_unconfirmed' }
  if (decision.notice === 'transport') return { kind: 'notice', reason: 'command_unknown' }
  return { kind: 'wait' }
}
