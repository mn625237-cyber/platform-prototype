/**
 * Shown when the row could not be re-read, so the response keeps the last known
 * active status instead of guessing or failing the poll.
 */
export const STATE_UNVERIFIED_MESSAGE =
  'تعذّر التحقق من الحالة الحالية للمهمة الآن؛ أُبقيت آخر حالة معروفة وسيُعاد التحقق تلقائيًا.'

export type ClaimedStatus = {
  status: string
  claimed: 'target' | 'actual' | 'unknown'
}

/**
 * What a response may claim after a terminal write.
 *
 * A lost compare-and-swap means another writer owns the row (a concurrent
 * cancel, or a poll that finalized it first), so the only truthful answer is the
 * row as it is now. Claiming the target status would make the API contradict the
 * database.
 */
export function settleTerminalClaim(input: {
  won: boolean
  target: string
  actualStatus: string | null | undefined
}): ClaimedStatus {
  if (input.won) return { status: input.target, claimed: 'target' }
  if (typeof input.actualStatus === 'string' && input.actualStatus.length > 0) {
    return { status: input.actualStatus, claimed: 'actual' }
  }
  return { status: 'unknown', claimed: 'unknown' }
}

/** True only when the response is backed by a successful transition. */
export function claimsTarget(claim: ClaimedStatus, target: string): boolean {
  return claim.claimed === 'target' && claim.status === target
}

/**
 * A non-terminal claim (usually `running`) is only truthful while the row still
 * says so. A concurrent cancel can move it to `cancelling` (or a poll can finish
 * it) while this request is working, so the row wins. A row that cannot be read
 * confirms nothing, so the claim becomes `unknown` instead of an unverified
 * `running`.
 */
export function settleActiveClaim(input: {
  claimed: string
  actualStatus: string | null | undefined
}): { status: string; verified: boolean } {
  if (typeof input.actualStatus === 'string' && input.actualStatus.length > 0) {
    return { status: input.actualStatus, verified: true }
  }
  return { status: 'unknown', verified: false }
}

/** Statuses that keep the project reserved (mirrors the tasks.status CHECK). */
export function isActiveStatus(status: string | null | undefined): boolean {
  return status === 'queued' || status === 'running' || status === 'cancelling'
}

/**
 * Body for a 409 whose bound write lost its compare-and-swap on the create path.
 *
 * The client locks the project from `activeTaskId` and shows `message`, so both
 * are present only when the project is really reserved: a task that already
 * finished must never be handed back as the active one.
 */
export function settledConflictBody(input: {
  taskId: string
  status: string | null | undefined
  mode: string
  error: string
  activeTaskId?: string | null
}): Record<string, unknown> {
  const status = typeof input.status === 'string' && input.status.length > 0 ? input.status : 'unknown'
  const body: Record<string, unknown> = {
    taskId: input.taskId,
    status,
    mode: input.mode,
    error: input.error,
    message: input.error,
    confirmed: false,
  }
  if (isActiveStatus(status) && input.activeTaskId) body.activeTaskId = input.activeTaskId
  return body
}
