import type { TaskStatus } from './task-guard.js'

/**
 * The only sanctioned way to move a task into a terminal status.
 *
 * A terminal status removes the row from `uniq_tasks_active_project`, so it
 * releases the project lock. That may only happen with a proof bound to the
 * launch it is closing, and only if the lifecycle facts are exactly the ones the
 * caller observed (a single conditional statement, never a read-then-write).
 *
 * Pending migration 003 the facts live in the `checkpoint` JSONB, which already
 * exists, so no schema change is required for these conditions to be atomic.
 */

export type LaunchPhase = 'none' | 'intent' | 'prepared' | 'executing' | 'executed'
export type TerminalTarget = 'cancelled' | 'failed' | 'completed'

export type TerminalProof =
  /** Nothing was ever launched: no intent, no launch id. */
  | { kind: 'never_launched' }
  /**
   * This very code path knows it never asked the sandbox to run anything: the
   * read-only gate or the launcher install failed before `runCommand`. A missing
   * pid file or a missing command id is never proof on its own.
   */
  | { kind: 'no_exec_call'; launchToken: string }
  /** The launch's group was proven empty after a signal bound to it. */
  | { kind: 'signal_verified'; launchId: string; commandId: string }
  /**
   * The exec this attempt asked to stop is known to have exited, proven by its
   * own command id plus the attempt token that claimed the stop. This is the only
   * proof available for launches without a pid file.
   */
  | { kind: 'cancel_exited'; commandId: string; claimToken: string }
  /**
   * The sandbox itself is stopped, so no process of any launch can be running.
   * Only a reported sandbox state may produce this proof; a failed connection is
   * not a stopped sandbox.
   */
  | { kind: 'sandbox_down' }
  /**
   * The launch's own command is known to have exited. `launchId` is null only
   * for rows created before launch intents existed; the command id is still the
   * identity of that exec.
   */
  | { kind: 'command_exited'; launchId: string | null; commandId: string }
  /**
   * The sandbox's own registry no longer holds this launch's exec: it answers
   * "no such command" for the command id we recorded. An exec that does not
   * exist cannot be running, and the proof is bound to the same launch id and
   * command id, so it can only ever close the row it was created for. A
   * transport failure or a timeout is *not* this proof.
   */
  | { kind: 'command_gone'; launchId: string | null; commandId: string }

export type AttemptClaim = { token: string; epoch: number; launchId: string }

export type StopAttemptOutcome = 'proved' | 'still_running' | 'unknown'

export type LifecycleFacts = {
  status: TaskStatus
  launchId: string | null
  launchPhase: LaunchPhase
  stopEpoch: number
  stopAttemptToken: string | null
  stopAttemptOutcome: StopAttemptOutcome | null
  stopAttempts: number
  cancelExhausted: boolean
  commandId: string | null
}

export type TerminalDecision =
  | { ok: true; patch: { stopProof: TerminalProof['kind'] } }
  | { ok: false; reason: string }

const TERMINAL_ANY = new Set(['completed', 'failed', 'cancelled'])
const ACTIVE_OR_CANCELLING = new Set(['queued', 'running', 'cancelling'])

export function isTerminalTarget(status: string): boolean {
  return TERMINAL_ANY.has(status)
}

/**
 * Guard for the generic status writer: terminal statuses release the project
 * lock, so they may only be written by the proof-bound transition.
 */
export function assertNotGenericTerminalWrite(status: string): void {
  if (isTerminalTarget(status)) {
    throw new Error(
      `updateTaskStatus cannot write terminal status "${status}": use markTerminalTask with a proof`,
    )
  }
}

/**
 * Decides whether this terminal write is allowed, given the observed facts.
 * Everything that is not explicitly proven is refused.
 */
export function decideTerminalWrite(input: {
  target: TerminalTarget
  facts: LifecycleFacts
  proof: TerminalProof
  claim?: AttemptClaim
}): TerminalDecision {
  const { target, facts, proof, claim } = input

  switch (proof.kind) {
    case 'never_launched': {
      if (facts.status !== 'queued') return { ok: false, reason: 'never-launched-needs-queued' }
      if (facts.launchId !== null) return { ok: false, reason: 'launch-id-present' }
      if (facts.launchPhase !== 'none') return { ok: false, reason: 'phase-not-none' }
      // An exec may have started before its checkpoint was recorded, so a
      // recorded command id means the agent could be running: never finish here.
      if (facts.commandId !== null) return { ok: false, reason: 'command-id-present' }
      return { ok: true, patch: { stopProof: 'never_launched' } }
    }
    case 'no_exec_call': {
      if (target === 'completed') return { ok: false, reason: 'exec-proof-never-completes' }
      if (facts.status !== 'queued') return { ok: false, reason: 'no-exec-needs-queued' }
      if (facts.launchId === null || facts.launchId !== proof.launchToken) {
        return { ok: false, reason: 'launch-id-mismatch' }
      }
      if (facts.launchPhase !== 'intent') return { ok: false, reason: 'phase-not-intent' }
      // A recorded command id means an exec may exist whatever the caller thinks.
      if (facts.commandId !== null) return { ok: false, reason: 'command-id-present' }
      return { ok: true, patch: { stopProof: 'no_exec_call' } }
    }
    case 'signal_verified': {
      if (target !== 'cancelled') return { ok: false, reason: 'signal-proof-is-cancel-only' }
      if (facts.status !== 'cancelling') return { ok: false, reason: 'needs-cancelling' }
      if (facts.launchId === null || facts.launchId !== proof.launchId) {
        return { ok: false, reason: 'launch-id-mismatch' }
      }
      if (facts.commandId === null || facts.commandId !== proof.commandId) {
        return { ok: false, reason: 'command-id-mismatch' }
      }
      if (facts.launchPhase !== 'executed') return { ok: false, reason: 'phase-not-executed' }
      if (!claim) return { ok: false, reason: 'missing-claim' }
      if (claim.launchId !== proof.launchId) return { ok: false, reason: 'claim-launch-mismatch' }
      if (facts.stopAttemptToken !== claim.token) return { ok: false, reason: 'stale-attempt' }
      if (facts.stopEpoch !== claim.epoch) return { ok: false, reason: 'stale-epoch' }
      return { ok: true, patch: { stopProof: 'signal_verified' } }
    }
    case 'cancel_exited': {
      if (target !== 'cancelled') return { ok: false, reason: 'cancel-proof-is-cancel-only' }
      if (facts.status !== 'cancelling') return { ok: false, reason: 'needs-cancelling' }
      if (facts.commandId === null || facts.commandId !== proof.commandId) {
        return { ok: false, reason: 'command-id-mismatch' }
      }
      if (facts.stopAttemptToken === null || facts.stopAttemptToken !== proof.claimToken) {
        return { ok: false, reason: 'stale-attempt' }
      }
      return { ok: true, patch: { stopProof: 'cancel_exited' } }
    }
    case 'sandbox_down': {
      if (target === 'completed') return { ok: false, reason: 'down-proof-never-completes' }
      if (!ACTIVE_OR_CANCELLING.has(facts.status)) return { ok: false, reason: 'already-final' }
      return { ok: true, patch: { stopProof: 'sandbox_down' } }
    }
    case 'command_exited': {
      if (target === 'cancelled') return { ok: false, reason: 'exited-proof-never-cancels' }
      if (facts.status !== 'running') return { ok: false, reason: 'needs-running' }
      if (facts.launchId !== proof.launchId) return { ok: false, reason: 'launch-id-mismatch' }
      if (facts.commandId === null || facts.commandId !== proof.commandId) {
        return { ok: false, reason: 'command-id-mismatch' }
      }
      // Rows from before launch intents carry no phase; only they may skip it.
      const legacy = proof.launchId === null && facts.launchPhase === 'none'
      if (facts.launchPhase !== 'executed' && !legacy) {
        return { ok: false, reason: 'phase-not-executed' }
      }
      return { ok: true, patch: { stopProof: 'command_exited' } }
    }
    case 'command_gone': {
      // Only a failure: "the exec no longer exists" says nothing about success,
      // and cancellation has its own attempt-bound proofs.
      if (target !== 'failed') return { ok: false, reason: 'gone-proof-is-failure-only' }
      if (facts.status !== 'running') return { ok: false, reason: 'needs-running' }
      if (facts.launchId !== proof.launchId) return { ok: false, reason: 'launch-id-mismatch' }
      if (facts.commandId === null || facts.commandId !== proof.commandId) {
        return { ok: false, reason: 'command-id-mismatch' }
      }
      const legacy = proof.launchId === null && facts.launchPhase === 'none'
      if (facts.launchPhase !== 'executed' && !legacy) {
        return { ok: false, reason: 'phase-not-executed' }
      }
      return { ok: true, patch: { stopProof: 'command_gone' } }
    }
  }
}

export type TerminalWrite = {
  taskId: string
  target: TerminalTarget
  /** Facts the caller observed; the write is conditional on all of them. */
  facts: LifecycleFacts
  proof: TerminalProof
  claim?: AttemptClaim
  errorMessage?: string | null
  checkpointPatch?: Record<string, unknown>
}

export type TerminalWriter = {
  /** True only when this call performed the transition. */
  write(input: TerminalWrite): Promise<boolean>
}

export type SqlTag = {
  (strings: TemplateStringsArray, ...values: unknown[]): PromiseLike<unknown>
  unsafe?: (rawSQL: string) => unknown
}

/**
 * One statement, all conditions: status, launch id, phase, epoch, attempt token
 * and command id. A stale or unbound observation can never win this update.
 */
export function createSqlTerminalWriter(sql: SqlTag): TerminalWriter {
  return {
    async write(input) {
      const patch = {
        ...(input.checkpointPatch ?? {}),
        stopProof: input.proof.kind,
      }
      const token = input.claim ? input.claim.token : (input.facts.stopAttemptToken ?? '')
      const rows = (await sql`
        UPDATE tasks SET
          status = ${input.target},
          error_message = COALESCE(${input.errorMessage ?? null}, error_message),
          checkpoint = COALESCE(checkpoint, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb,
          updated_at = now(),
          finished_at = now()
        WHERE id = ${input.taskId}
          AND status = ${input.facts.status}
          AND COALESCE(checkpoint->>'launchId', '') = ${input.facts.launchId ?? ''}
          AND COALESCE(checkpoint->>'launchPhase', 'none') = ${input.facts.launchPhase}
          AND COALESCE(checkpoint->>'stopEpoch', '0') = ${String(input.facts.stopEpoch)}
          AND COALESCE(checkpoint->>'stopAttemptToken', '') = ${token}
          AND COALESCE(checkpoint->>'commandId', '') = ${input.facts.commandId ?? ''}
        RETURNING id
      `) as { id: string }[]
      return rows.length > 0
    },
  }
}

export type MarkTerminalResult = { ok: true } | { ok: false; reason: string }

/** Decide first, then write once. A refusal never touches the database. */
export async function markTerminal(
  writer: TerminalWriter,
  input: TerminalWrite,
): Promise<MarkTerminalResult> {
  const decision = decideTerminalWrite({
    target: input.target,
    facts: input.facts,
    proof: input.proof,
    ...(input.claim ? { claim: input.claim } : {}),
  })
  if (!decision.ok) return decision
  const won = await writer.write(input)
  return won ? { ok: true } : { ok: false, reason: 'cas-lost' }
}
