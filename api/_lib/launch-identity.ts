/**
 * Ownership proof for a process group before any signal is sent.
 *
 * A pid/pgid is only a number: the kernel reuses it. So the group is signalled
 * only when every member is shown to belong to the same launch, and anything
 * that cannot be read is `unknown` — the caller must not signal then.
 *
 * Import-free so the rules can be exercised with fake evidence.
 */

export type ProcessFacts = {
  pid: number
  pgid: number
  /** ps state column; a `Z` member is dead but still counted as a member. */
  state: string
  /** /proc/<pid>/stat field 6 (session id), or null when unreadable. */
  sessionId: number | null
  /** /proc/<pid>/stat field 22 (start time, clock ticks), or null when unreadable. */
  startTime: number | null
  /** True when /proc/<pid>/environ could be read. */
  markerReadable: boolean
  /** PB_LAUNCH_ID from the environment, when readable. */
  launchMarker: string | null
}

export type GroupEvidence = {
  /** The group id read from this launch's pid file. */
  pgid: number
  launchId: string
  /**
   * Command id recorded for this launch. Required so a group is never judged
   * without knowing which exec it belongs to; its liveness is judged separately
   * by the stop proof, because a proven stop means the command has exited.
   */
  commandId: string | null
  /** Launch intent time in the same unit as ProcessFacts.startTime. */
  intentTime: number | null
  /** Every process whose pgid equals `pgid`, straight from ps. */
  members: ProcessFacts[]
}

export type Ownership =
  | { kind: 'owned' }
  | { kind: 'foreign'; reason: string }
  | { kind: 'unknown'; reason: string }

const foreign = (reason: string): Ownership => ({ kind: 'foreign', reason })
const unknown = (reason: string): Ownership => ({ kind: 'unknown', reason })

/**
 * The group is ours only when the whole group is proven to belong to this
 * launch: a marker-verified leader, one session created for it, and no member
 * older than the leader or the launch intent.
 */
export function decideGroupOwnership(evidence: GroupEvidence): Ownership {
  const { pgid, launchId, members } = evidence

  if (!Number.isInteger(pgid) || pgid <= 1) return foreign('unsafe-pgid')
  if (members.length === 0) return unknown('no-members')
  if (!evidence.commandId) return unknown('no-command-id')
  if (evidence.intentTime === null) return unknown('no-intent-time')

  const leader = members.find((member) => member.pid === pgid && member.pgid === pgid)
  if (!leader) return foreign('leader-missing')
  if (!leader.markerReadable) return unknown('leader-marker-unreadable')
  if (leader.launchMarker !== launchId) return foreign('leader-marker-mismatch')
  if (leader.startTime === null) return unknown('leader-starttime-unreadable')
  if (leader.startTime < evidence.intentTime) return foreign('leader-predates-intent')

  for (const member of members) {
    if (member.pgid !== pgid) return foreign(`member-outside-group:${member.pid}`)
    if (member.sessionId === null) return unknown(`session-unreadable:${member.pid}`)
    // One session per launch: a member from another session cannot be ours.
    if (member.sessionId !== pgid) return foreign(`session-mismatch:${member.pid}`)
    if (member.startTime === null) return unknown(`starttime-unreadable:${member.pid}`)
    if (member.startTime < leader.startTime) return foreign(`member-predates-leader:${member.pid}`)
  }

  return { kind: 'owned' }
}
