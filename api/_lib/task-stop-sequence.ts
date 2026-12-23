/**
 * The stop sequence, kept import-free so the signal gate is tested directly.
 *
 * Contract, in this order:
 *
 * 1. read the sandbox state (a reported stop needs no signal at all);
 * 2. collect ownership evidence — this must happen *before* anything that can
 *    change the group, otherwise the evidence would be gone by the time we
 *    decide;
 * 3. kill the one exec through its command id (never a group signal);
 * 4. group signals only for a group proven to be ours, with a fresh ownership
 *    check right before the KILL escalation.
 *
 * `foreign` and `unknown` never produce a group signal.
 */

export type StopLiveness = 'running' | 'stopped' | 'gone' | 'unknown'
export type StopOwnership = 'owned' | 'foreign' | 'unknown'

export type StopDecision = { kind: 'owned' | 'foreign' | 'unknown'; reason?: string }

export type StopSequence<E> = {
  readState: () => Promise<'down' | 'up' | 'unknown'>
  evidence: () => Promise<E | null>
  decide: (evidence: E) => StopDecision
  killCommand: () => Promise<boolean>
  signal: (signal: 'TERM' | 'KILL') => Promise<'sent' | 'not-sent' | 'unknown'>
  probe: () => Promise<StopLiveness>
  hasPidFile: boolean
  sleep?: (ms: number) => Promise<void>
  attempts?: number
  delayMs?: number
  escalateAfter?: number
}

export type StopResult = {
  liveness: StopLiveness
  ownership: StopOwnership
  signalSent: boolean
  commandKilled: boolean
  reason?: string
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function runStopSequence<E>(steps: StopSequence<E>): Promise<StopResult> {
  const sleep = steps.sleep ?? defaultSleep
  const attempts = steps.attempts ?? 10
  const delayMs = steps.delayMs ?? 250
  const escalateAfter = steps.escalateAfter ?? 4

  const state = await steps.readState()
  if (state === 'down') {
    return { liveness: 'stopped', ownership: 'unknown', signalSent: false, commandKilled: false, reason: 'sandbox-down' }
  }
  if (state !== 'up') {
    return {
      liveness: 'unknown',
      ownership: 'unknown',
      signalSent: false,
      commandKilled: false,
      reason: 'sandbox-state-unknown',
    }
  }

  const evidence = await steps.evidence()
  const decision: StopDecision | null = evidence === null ? null : steps.decide(evidence)
  const ownership: StopOwnership = decision === null ? 'unknown' : decision.kind
  const proven = decision?.kind === 'owned'

  // Scoped to one exec id, so it needs no group proof; it is not a group signal.
  const commandKilled = await steps.killCommand()

  if (!proven || !steps.hasPidFile) {
    const liveness: StopLiveness = steps.hasPidFile ? await steps.probe() : 'unknown'
    return {
      liveness,
      ownership,
      signalSent: false,
      commandKilled,
      reason: proven
        ? 'no-pid-file'
        : `ownership-${decision?.kind ?? 'unknown'}${decision?.reason ? `:${decision.reason}` : ''}`,
    }
  }

  if ((await steps.signal('TERM')) !== 'sent') {
    return { liveness: 'unknown', ownership, signalSent: false, commandKilled, reason: 'signal-not-sent' }
  }

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await sleep(delayMs)
    const liveness = await steps.probe()
    if (liveness === 'stopped') return { liveness, ownership, signalSent: true, commandKilled }
    if (liveness === 'unknown') {
      return { liveness, ownership, signalSent: true, commandKilled, reason: 'probe-unreadable' }
    }
    if (attempt === escalateAfter) {
      const recheck = await steps.evidence()
      if (!recheck || steps.decide(recheck).kind !== 'owned') {
        return { liveness: 'unknown', ownership: 'unknown', signalSent: true, commandKilled, reason: 'ownership-lost' }
      }
      if ((await steps.signal('KILL')) !== 'sent') {
        return { liveness: 'unknown', ownership, signalSent: true, commandKilled, reason: 'signal-not-sent' }
      }
    }
  }
  return { liveness: 'running', ownership, signalSent: true, commandKilled }
}
