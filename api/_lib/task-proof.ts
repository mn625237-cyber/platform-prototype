import type { Ownership } from './launch-identity.js'

/**
 * Turns observations into one of three answers. Only `signal_verified` may
 * release the project lock, and it needs all of: a proven ownership, a readable
 * probe, no live member, and a command the SDK says has exited.
 */
export type CommandStatus = {
  /** False when the SDK could not read the command at all. */
  known: boolean
  /** True while running, false once exited, null when unknown. */
  running: boolean | null
}

export type ProbeSnapshot = {
  /** False when ps or /proc could not be read. */
  readable: boolean
  /** Live (non-zombie) members in the target group. */
  alive: number
  /** All members in the target group, zombies included. */
  total: number
}

export type AttemptFacts = {
  /** Wallet held by this worker. */
  token: string
  epoch: number
  /** Wallet recorded in the row. */
  currentToken: string | null
  currentEpoch: number
}

export type ProofDecision =
  | { kind: 'signal_verified' }
  | { kind: 'still_running' }
  | { kind: 'unknown'; reason: string }

export function decideStopProof(input: {
  /** True only when a signal was actually delivered. */
  signalSent: boolean
  ownership: Ownership
  command: CommandStatus
  probe: ProbeSnapshot
  attempt: AttemptFacts
}): ProofDecision {
  if (input.attempt.currentToken !== input.attempt.token) {
    return { kind: 'unknown', reason: 'stale-attempt' }
  }
  if (input.attempt.currentEpoch !== input.attempt.epoch) {
    return { kind: 'unknown', reason: 'stale-epoch' }
  }
  if (!input.signalSent) return { kind: 'unknown', reason: 'no-signal' }
  if (input.ownership.kind !== 'owned') {
    return { kind: 'unknown', reason: `ownership-${input.ownership.kind}` }
  }
  if (!input.probe.readable) return { kind: 'unknown', reason: 'probe-unreadable' }
  if (!input.command.known) return { kind: 'unknown', reason: 'command-unknown' }
  if (input.probe.alive > 0) {
    // A retry is only justified when our own command is still running: a live
    // member next to an exited command is a leftover we cannot classify.
    return input.command.running === true
      ? { kind: 'still_running' }
      : { kind: 'unknown', reason: 'member-alive-command-exited' }
  }
  if (input.command.running !== false) return { kind: 'unknown', reason: 'command-not-exited' }
  return { kind: 'signal_verified' }
}

/**
 * `failed` is terminal and frees the project, so it needs the same standard:
 * the command must be known to have exited. Anything else stays in the active
 * state instead of guessing.
 */
export function decideFailureAllowed(command: CommandStatus): boolean {
  return command.known && command.running === false
}
