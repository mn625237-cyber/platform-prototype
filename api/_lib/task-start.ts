import type { LivenessState } from './task-guard.js'

/**
 * The module stays import-free so it can be exercised with fakes; the tag is
 * read structurally instead of importing its producer.
 */
function isExecNotCalled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { execNotCalled?: unknown }).execNotCalled === true
  )
}

export type StartedAgent = { commandId: string; agentPidFile: string | null }

export type LaunchIntent = {
  id: string
  /** /proc/uptime ticks captured in the sandbox before the exec was requested. */
  intentTicks: number | null
}

export const LAUNCH_INTENT_LOST = 'launch-intent-lost'

export type StartOutcome<C> =
  | { kind: 'running'; checkpoint: C }
  | { kind: 'lost'; checkpoint: C; stop: LivenessState }
  | { kind: 'failed'; checkpoint: C; error: unknown; stop: LivenessState }
  /** Proven that no exec was requested: nothing exists to stop. */
  | { kind: 'not_started'; checkpoint: C; error: unknown }
  /** The exec may exist but its id was never obtained: never finalized here. */
  | { kind: 'started_unknown'; checkpoint: C; error: unknown }

async function safeStop<C>(
  stopAgent: (checkpoint: C) => Promise<LivenessState>,
  checkpoint: C,
): Promise<LivenessState> {
  try {
    return await stopAgent(checkpoint)
  } catch {
    return 'unknown'
  }
}

/**
 * One agent start, in the only safe order:
 *
 * 1. the launch intent is recorded while the row is still `queued`, so a crash
 *    between the exec and its bookkeeping is visible as an intent without a
 *    command id (and can never be mistaken for "nothing ran");
 * 2. `exec` is requested;
 * 3. `running` and `executed` are written in a single conditional update that
 *    also stores the command id, so a terminal write can never precede it.
 *
 * A cancel that wins the claim race makes step 3 fail; the agent is stopped
 * before this function returns, so a cancelled task never keeps a live process.
 */
export async function startTaskAgent<T extends Record<string, unknown>>(params: {
  checkpoint: T
  launch?: LaunchIntent
  recordIntent?: (checkpoint: T & { launchId: string; launchIntentTicks: number | null; launchPhase: 'intent' }) => Promise<boolean>
  startAgent: () => Promise<StartedAgent>
  commitRunning: (checkpoint: T & StartedAgent) => Promise<boolean>
  stopAgent: (checkpoint: T & StartedAgent) => Promise<LivenessState>
}): Promise<StartOutcome<T & StartedAgent>> {
  const launch = params.launch
  const intentCheckpoint = (
    launch
      ? { ...params.checkpoint, launchId: launch.id, launchIntentTicks: launch.intentTicks, launchPhase: 'intent' as const }
      : params.checkpoint
  ) as T & { launchId?: string; launchIntentTicks?: number | null; launchPhase?: 'intent' }

  if (launch) {
    if (!params.recordIntent) throw new Error('recordIntent is required when a launch id is provided')
    const recorded = await params.recordIntent(
      intentCheckpoint as T & { launchId: string; launchIntentTicks: number | null; launchPhase: 'intent' },
    )
    if (!recorded) {
      // The row moved before any exec was requested: launch nothing at all.
      return {
        kind: 'not_started',
        checkpoint: intentCheckpoint as T & StartedAgent,
        error: Object.assign(new Error(LAUNCH_INTENT_LOST), { code: LAUNCH_INTENT_LOST }),
      }
    }
  }

  let started: StartedAgent
  try {
    started = await params.startAgent()
  } catch (error) {
    if (!launch) throw error
    // `no_exec_call` is only claimed when this very path never reached `exec`.
    if (isExecNotCalled(error)) {
      return { kind: 'not_started', checkpoint: intentCheckpoint as T & StartedAgent, error }
    }
    return { kind: 'started_unknown', checkpoint: intentCheckpoint as T & StartedAgent, error }
  }

  const checkpoint = {
    ...intentCheckpoint,
    ...started,
    // `executed` is only ever written together with the command id.
    ...(launch ? { launchPhase: 'executed' as const } : {}),
  } as T & StartedAgent

  let claimed: boolean
  try {
    claimed = await params.commitRunning(checkpoint)
  } catch (error) {
    return {
      kind: 'failed',
      checkpoint,
      error,
      stop: await safeStop(params.stopAgent, checkpoint),
    }
  }

  if (!claimed) {
    return { kind: 'lost', checkpoint, stop: await safeStop(params.stopAgent, checkpoint) }
  }

  return { kind: 'running', checkpoint }
}
