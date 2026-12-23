/**
 * Durable stop-attempt ledger.
 *
 * At most one worker may stop a launch at a time, and closing an attempt is not
 * a permission to stop again or to release the project: only a positive
 * observation (`still_running`, meaning the previous call returned while the
 * group was still ours) allows a bounded retry. `unknown` parks the task in an
 * active state on purpose — a stuck project is safer than a second agent.
 *
 * No imports: the rules are exercised with fake stores, never a database.
 */

export type StopAttemptState = 'in_flight' | 'done'
export type StopAttemptOutcome = 'proved' | 'still_running' | 'unknown'
export type StopProofKind =
  | 'never_launched'
  | 'signal_verified'
  | 'command_exited'
  | 'unconfirmed'

export const MAX_STOP_ATTEMPTS = 3

export type AttemptRecord = {
  /** Token of the attempt that owns the stop, when one is open. */
  token: string | null
  state: StopAttemptState | null
  outcome: StopAttemptOutcome | null
  /** Monotonic fencing token, bumped by every successful claim. */
  epoch: number
  attempts: number
  /** The launch this attempt belongs to. */
  launchId: string | null
}

export type ClaimRejection =
  | 'missing'
  | 'in-flight'
  | 'unresolved'
  | 'attempts-exhausted'
  | 'already-proved'
  | 'raced'

export type ClaimDecision = { ok: true } | { ok: false; reason: ClaimRejection }

/**
 * A closed attempt only says the previous call returned. A retry needs positive
 * evidence that the group is still ours, and even then it is bounded.
 */
export function decideClaim(
  record: AttemptRecord,
  maxAttempts: number = MAX_STOP_ATTEMPTS,
): ClaimDecision {
  if (record.state === 'in_flight') return { ok: false, reason: 'in-flight' }
  if (record.outcome === 'proved') return { ok: false, reason: 'already-proved' }
  if (record.outcome === 'unknown') return { ok: false, reason: 'unresolved' }
  if (record.attempts >= maxAttempts) return { ok: false, reason: 'attempts-exhausted' }
  return { ok: true }
}

export function decideClose(
  record: AttemptRecord,
  token: string,
): { ok: true } | { ok: false; reason: 'no-attempt' | 'stale-token' } {
  if (record.state !== 'in_flight') return { ok: false, reason: 'no-attempt' }
  if (record.token !== token) return { ok: false, reason: 'stale-token' }
  return { ok: true }
}

export function decideOwnership(
  record: AttemptRecord,
  claim: { token: string; epoch: number; launchId: string | null },
): boolean {
  return (
    record.state === 'in_flight' &&
    record.token === claim.token &&
    record.epoch === claim.epoch &&
    record.launchId === claim.launchId
  )
}

/**
 * Storage seam. `claim` must apply `decideClaim` and bump `epoch`/`attempts` in
 * one conditional statement; `close` must only write the outcome.
 */
export type AttemptStore = {
  read(): Promise<AttemptRecord | null>
  claim(input: { token: string; maxAttempts: number }): Promise<AttemptRecord | null>
  close(input: { token: string; outcome: StopAttemptOutcome }): Promise<boolean>
}

export type ClaimResult =
  | { ok: true; epoch: number; token: string }
  | { ok: false; reason: ClaimRejection }

export async function claimStopAttempt(
  store: AttemptStore,
  params: { token: string; maxAttempts?: number },
): Promise<ClaimResult> {
  const record = await store.read()
  if (!record) return { ok: false, reason: 'missing' }

  // Fast pre-check for a clear rejection; the store's statement is authoritative.
  const decision = decideClaim(record, params.maxAttempts ?? MAX_STOP_ATTEMPTS)
  if (!decision.ok) return decision

  const claimed = await store.claim({
    token: params.token,
    maxAttempts: params.maxAttempts ?? MAX_STOP_ATTEMPTS,
  })
  if (!claimed) return { ok: false, reason: 'raced' }
  return { ok: true, epoch: claimed.epoch, token: params.token }
}

export async function closeStopAttempt(
  store: AttemptStore,
  params: { token: string; outcome: StopAttemptOutcome },
): Promise<boolean> {
  const record = await store.read()
  if (!record) return false
  const decision = decideClose(record, params.token)
  if (!decision.ok) return false
  return await store.close({ token: params.token, outcome: params.outcome })
}

export async function stillOwnsAttempt(
  store: AttemptStore,
  claim: { token: string; epoch: number; launchId: string | null },
): Promise<boolean> {
  const record = await store.read()
  if (!record) return false
  return decideOwnership(record, claim)
}
