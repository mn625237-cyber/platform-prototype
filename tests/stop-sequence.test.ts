import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runStopSequence, type StopSequence } from '../api/_lib/task-stop-sequence.ts'

type Evidence = { pgid: number; launchId: string }

function harness(overrides: Partial<StopSequence<Evidence>> & {
  decision?: 'owned' | 'foreign' | 'unknown'
  liveness?: ('running' | 'stopped' | 'unknown')[]
} = {}) {
  const signals: ('TERM' | 'KILL')[] = []
  const order: string[] = []
  let probeCall = 0
  const livenesses = overrides.liveness ?? ['stopped']
  let decision = overrides.decision ?? 'owned'
  const steps: StopSequence<Evidence> = {
    hasPidFile: true,
    readState: async () => {
      order.push('state')
      return 'up'
    },
    evidence: async () => {
      order.push('evidence')
      return { pgid: 4242, launchId: 'launch-1' }
    },
    decide: () => {
      order.push(`decide:${decision}`)
      return { kind: decision }
    },
    killCommand: async () => {
      order.push('kill-command')
      return true
    },
    signal: async (signal) => {
      order.push(`signal:${signal}`)
      signals.push(signal)
      return 'sent'
    },
    probe: async () => {
      order.push('probe')
      const value = livenesses[Math.min(probeCall, livenesses.length - 1)]
      probeCall += 1
      return value
    },
    sleep: async () => {},
    attempts: 6,
    escalateAfter: 2,
    ...overrides,
  }
  return {
    steps,
    signals,
    order,
    setDecision: (value: 'owned' | 'foreign' | 'unknown') => {
      decision = value
    },
  }
}

test('a foreign group receives no signal even though its members are alive', async () => {
  const h = harness({ decision: 'foreign', liveness: ['running', 'running'] })
  const result = await runStopSequence(h.steps)
  assert.deepEqual(h.signals, [], 'no TERM and no KILL for a group that is not ours')
  assert.equal(result.ownership, 'foreign')
  assert.equal(result.signalSent, false)
  assert.equal(result.liveness, 'running')
  assert.equal(result.reason, 'ownership-foreign')
})

test('an unknown ownership receives no signal at all', async () => {
  const h = harness({
    decision: 'unknown',
    evidence: async () => null,
  })
  const result = await runStopSequence(h.steps)
  assert.deepEqual(h.signals, [])
  assert.equal(result.ownership, 'unknown')
  assert.equal(result.signalSent, false)
})

test('evidence is read before anything that can change the group', async () => {
  const h = harness({ liveness: ['stopped'] })
  await runStopSequence(h.steps)
  assert.deepEqual(h.order.slice(0, 4), ['state', 'evidence', 'decide:owned', 'kill-command'])
  assert.ok(h.order.indexOf('signal:TERM') > h.order.indexOf('kill-command'))
})

test('an owned group gets one TERM and no KILL when it stops', async () => {
  const h = harness({ liveness: ['running', 'stopped'] })
  const result = await runStopSequence(h.steps)
  assert.deepEqual(h.signals, ['TERM'])
  assert.equal(result.liveness, 'stopped')
  assert.equal(result.signalSent, true)
})

test('a stubborn group is escalated to KILL exactly once', async () => {
  const h = harness({ liveness: ['running', 'running', 'running', 'running', 'stopped'] })
  const result = await runStopSequence(h.steps)
  assert.deepEqual(h.signals, ['TERM', 'KILL'])
  assert.equal(result.liveness, 'stopped')
})

test('KILL is withheld when ownership is lost during escalation', async () => {
  const h = harness({ liveness: ['running', 'running', 'running', 'running'] })
  const originalEvidence = h.steps.evidence
  let calls = 0
  h.steps.evidence = async () => {
    calls += 1
    if (calls === 1) return await originalEvidence()
    return { pgid: 4242, launchId: 'someone-else' }
  }
  h.steps.decide = (evidence) => ({ kind: evidence.launchId === 'launch-1' ? 'owned' : 'foreign' })
  const result = await runStopSequence(h.steps)
  assert.deepEqual(h.signals, ['TERM'], 'the KILL must not fire once the group is no longer ours')
  assert.equal(result.reason, 'ownership-lost')
  assert.equal(result.liveness, 'unknown')
})

test('a stopped sandbox finalizes without any signal or probe', async () => {
  const h = harness()
  h.steps.readState = async () => 'down'
  const result = await runStopSequence(h.steps)
  assert.deepEqual(h.signals, [])
  assert.equal(result.liveness, 'stopped')
  assert.equal(result.reason, 'sandbox-down')
  assert.deepEqual(h.order, [], 'nothing else is consulted')
})

test('an unreachable sandbox is unknown, never stopped', async () => {
  const h = harness()
  h.steps.readState = async () => 'unknown'
  const result = await runStopSequence(h.steps)
  assert.equal(result.liveness, 'unknown')
  assert.equal(result.reason, 'sandbox-state-unknown')
  assert.deepEqual(h.signals, [])
})

test('a launch without a pid file is never signalled', async () => {
  const h = harness({ liveness: ['running'] })
  h.steps.hasPidFile = false
  const result = await runStopSequence(h.steps)
  assert.deepEqual(h.signals, [])
  assert.equal(result.reason, 'no-pid-file')
  assert.equal(result.commandKilled, true, 'the scoped kill still runs')
  assert.equal(result.liveness, 'unknown')
})

test('an unreadable probe stops the wait loop instead of guessing', async () => {
  const h = harness({ liveness: ['unknown'] })
  const result = await runStopSequence(h.steps)
  assert.deepEqual(h.signals, ['TERM'])
  assert.equal(result.liveness, 'unknown')
  assert.equal(result.reason, 'probe-unreadable')
})

test('a signal that could not be delivered is not reported as sent', async () => {
  const h = harness({ liveness: ['running'] })
  h.steps.signal = async () => 'not-sent'
  const result = await runStopSequence(h.steps)
  assert.equal(result.signalSent, false)
  assert.equal(result.reason, 'signal-not-sent')
})
