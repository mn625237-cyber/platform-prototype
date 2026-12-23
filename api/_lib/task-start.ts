import type { LivenessState } from './task-guard.js'

export type StartedAgent = { commandId: string; agentPidFile: string | null }

export type StartOutcome<C> =
  | { kind: 'running'; checkpoint: C }
  | { kind: 'lost'; checkpoint: C; stop: LivenessState }
  | { kind: 'failed'; checkpoint: C; error: unknown; stop: LivenessState }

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
 * One agent start, in the only safe order: the claim to `running` and the
 * checkpoint are a single conditional update that requires `queued`. A cancel
 * that wins that race makes the claim fail, and the agent is stopped before this
 * function returns, so a cancelled task never keeps a live process.
 *
 * A failure to record the checkpoint stops the agent first and then re-surfaces
 * the original error, so the caller neither loses it nor leaves the agent running.
 */
export async function startTaskAgent<T extends Record<string, unknown>>(params: {
  checkpoint: T
  startAgent: () => Promise<StartedAgent>
  commitRunning: (checkpoint: T & StartedAgent) => Promise<boolean>
  stopAgent: (checkpoint: T & StartedAgent) => Promise<LivenessState>
}): Promise<StartOutcome<T & StartedAgent>> {
  const started = await params.startAgent()
  const checkpoint = { ...params.checkpoint, ...started }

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
