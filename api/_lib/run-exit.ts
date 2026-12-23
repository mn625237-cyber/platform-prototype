/**
 * When may a run be closed?
 *
 * The sandbox's exec record is the only authority: it says either that the
 * process is still running or that it is over. An exit code is additional
 * detail, not the proof of an exit — a run that ended without one used to keep
 * its row `running` forever, which is exactly the stuck state this closes.
 *
 * Kept import-free so the rule is exercised directly by the test runner.
 */

export type RunExitInput = {
  commandId?: string | null
  launchId?: string | null
  exitCode?: number | null
  /** The sandbox's own answer for this exec; `false` means it is over. */
  running?: boolean
}

export type RunExitProof = { kind: 'command_exited'; launchId: string | null; commandId: string }

export function runExitProof(input: RunExitInput): RunExitProof | null {
  if (!input.commandId) return null
  // The proof is the exec's own state, so it is bound to this command id only.
  if (input.running === false) {
    return { kind: 'command_exited', launchId: input.launchId ?? null, commandId: input.commandId }
  }
  if (input.exitCode === undefined || input.exitCode === null) return null
  return { kind: 'command_exited', launchId: input.launchId ?? null, commandId: input.commandId }
}
