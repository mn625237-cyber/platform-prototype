/**
 * Cancel decisions, kept import-free so the race rules are exercised directly by
 * the test runner with plain objects.
 *
 * Two questions are answered here, and nowhere else:
 *   - may this request open a stop attempt?  (`planCancelStart`)
 *   - given what the attempt observed, what may the row become? (`planCancelAfterAttempt`)
 *
 * The invariant: a row leaves `cancelling` only for `cancelled`, and only with a
 * proof bound to this attempt's token (and to the launch/command it closes).
 */

export const MAX_STOP_ATTEMPTS = 3

/**
 * The partial unique index must keep `cancelling` inside the project lock, or a
 * cancelling row would free the project while the agent may still be running.
 */
export function indexDefAllowsCancelling(def: string | null | undefined): boolean {
  return typeof def === 'string' && def.includes('cancelling')
}

export type CancelPendingReason =
  | 'stop_unconfirmed'
  | 'liveness_unknown'
  | 'ownership_unproven'
  | 'attempt_in_flight'
  | 'attempts_exhausted'

export type CancelFacts = {
  status: string
  launchId: string | null
  launchPhase: string
  commandId: string | null
  stopAttemptToken: string | null
  stopAttemptOutcome: string | null
  stopAttempts: number
  cancelExhausted: boolean
}

export type CancelStep =
  | { kind: 'already_final'; status: string }
  | { kind: 'never_launched' }
  | { kind: 'claim' }
  | { kind: 'pending'; reason: CancelPendingReason; retryable: boolean }

const ACTIVE = new Set(['queued', 'running', 'cancelling'])

export function planCancelStart(facts: CancelFacts, maxAttempts: number = MAX_STOP_ATTEMPTS): CancelStep {
  if (!ACTIVE.has(facts.status)) return { kind: 'already_final', status: facts.status }

  // Nothing was ever launched: no intent, no launch id, no exec.
  if (
    facts.status === 'queued' &&
    facts.launchPhase === 'none' &&
    facts.launchId === null &&
    facts.commandId === null
  ) {
    return { kind: 'never_launched' }
  }

  const attemptsLeft = Math.max(0, maxAttempts - facts.stopAttempts)
  const openAttempt = facts.stopAttemptToken !== null && facts.stopAttemptOutcome === null
  if (openAttempt) return { kind: 'pending', reason: 'attempt_in_flight', retryable: true }
  if (facts.cancelExhausted || attemptsLeft <= 0) {
    return { kind: 'pending', reason: 'attempts_exhausted', retryable: false }
  }
  return { kind: 'claim' }
}

export type CancelProof = {
  kind: 'signal_verified' | 'cancel_exited' | 'sandbox_down'
  launchId?: string
  commandId?: string
  claimToken?: string
}

export type AfterAttempt =
  | { kind: 'finalize'; proof: CancelProof }
  | { kind: 'pending'; reason: CancelPendingReason; outcome: 'still_running' | 'unknown' }

export function planCancelAfterAttempt(input: {
  /** Facts as re-read after the claim. */
  status: string
  launchId: string | null
  commandId: string | null
  claimToken: string | null
  ownership: 'owned' | 'foreign' | 'unknown'
  signalSent: boolean
  liveness: 'running' | 'stopped' | 'gone' | 'unknown'
  commandKnown: boolean
  commandRunning: boolean | null
}): AfterAttempt {
  // A row that is no longer cancelling is owned by another writer.
  if (input.status !== 'cancelling') return { kind: 'pending', reason: 'attempt_in_flight', outcome: 'unknown' }
  if (input.claimToken === null) return { kind: 'pending', reason: 'attempts_exhausted', outcome: 'unknown' }

  const exited = input.commandKnown && input.commandRunning === false
  const groupEmpty = input.liveness === 'stopped' || input.liveness === 'gone'

  // The strongest proof: our own group, proven ours, now empty, and its exec over.
  if (
    input.signalSent &&
    input.ownership === 'owned' &&
    groupEmpty &&
    exited &&
    input.launchId !== null &&
    input.commandId !== null
  ) {
    return {
      kind: 'finalize',
      proof: {
        kind: 'signal_verified',
        launchId: input.launchId,
        commandId: input.commandId,
        claimToken: input.claimToken,
      },
    }
  }

  // The proof available for launches without a usable pid file: the exec this
  // attempt asked to stop is over.
  if (exited && input.commandId !== null) {
    return {
      kind: 'finalize',
      proof: { kind: 'cancel_exited', commandId: input.commandId, claimToken: input.claimToken },
    }
  }

  if (input.liveness === 'running' && input.commandRunning === true) {
    return { kind: 'pending', reason: 'stop_unconfirmed', outcome: 'still_running' }
  }
  if (input.ownership === 'foreign' || input.ownership === 'unknown') {
    return { kind: 'pending', reason: 'ownership_unproven', outcome: 'unknown' }
  }
  return { kind: 'pending', reason: 'liveness_unknown', outcome: 'unknown' }
}

/**
 * `cancelling` is terminal-bound: no observation may turn it into a success or a
 * failure. Kept as an explicit guard so the poll cannot drift.
 */
export function mayLeaveCancelling(target: string): boolean {
  return target === 'cancelled'
}
