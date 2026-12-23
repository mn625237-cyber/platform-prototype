import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_STOP_ATTEMPTS,
  mayLeaveCancelling,
  planCancelAfterAttempt,
  planCancelStart,
  type CancelFacts,
} from '../api/_lib/task-cancel-flow.ts'
import { decideStopProof } from '../api/_lib/task-proof.ts'

const facts = (overrides: Partial<CancelFacts> = {}): CancelFacts => ({
  status: 'running',
  launchId: 'launch-1',
  launchPhase: 'executed',
  commandId: 'cmd-1',
  stopAttemptToken: null,
  stopAttemptOutcome: null,
  stopAttempts: 0,
  cancelExhausted: false,
  ...overrides,
})

test('a queued row with no intent and no ids is cancelled without any probe', () => {
  const step = planCancelStart(facts({ status: 'queued', launchPhase: 'none', launchId: null, commandId: null }))
  assert.deepEqual(step, { kind: 'never_launched' })
})

test('a missing pid file or intent is never treated as "nothing ran"', () => {
  // Intent recorded, exec id not stored: the row may still hide a live agent.
  const step = planCancelStart(
    facts({ status: 'queued', launchPhase: 'intent', launchId: 'launch-1', commandId: null }),
  )
  assert.deepEqual(step, { kind: 'claim' }, 'it must claim and try to prove, not finalize')
})

test('a launched task claims exactly one stop attempt', () => {
  assert.deepEqual(planCancelStart(facts()), { kind: 'claim' })
  assert.deepEqual(planCancelStart(facts({ status: 'cancelling', stopAttempts: 1 })), { kind: 'claim' })
})

test('two concurrent requests cannot both open an attempt', () => {
  // The first claim left an open token; the second one must be refused.
  const afterFirstClaim = facts({ status: 'cancelling', stopAttemptToken: 'tok-1', stopAttempts: 1 })
  assert.deepEqual(planCancelStart(afterFirstClaim), {
    kind: 'pending',
    reason: 'attempt_in_flight',
    retryable: true,
  })
})

test('a re-claim is allowed only after a proven still-running attempt', () => {
  const stillRunning = facts({
    status: 'cancelling',
    stopAttemptToken: 'tok-1',
    stopAttemptOutcome: 'still_running',
    stopAttempts: 1,
  })
  assert.deepEqual(planCancelStart(stillRunning), { kind: 'claim' })

  // After an unproven attempt a retry may open a new epoch, but the retry still
  // has to prove ownership before it can signal (see the fake-sandbox test).
  const unproven = facts({
    status: 'cancelling',
    stopAttemptToken: 'tok-1',
    stopAttemptOutcome: 'unknown',
    stopAttempts: 1,
  })
  assert.deepEqual(planCancelStart(unproven), { kind: 'claim' })
})

test('the attempt budget is bounded and surfaced as needs-attention', () => {
  const spent = facts({ status: 'cancelling', stopAttemptToken: 'tok-3', stopAttemptOutcome: 'unknown', stopAttempts: 3 })
  assert.deepEqual(planCancelStart(spent), { kind: 'pending', reason: 'attempts_exhausted', retryable: false })
  const parked = facts({ status: 'cancelling', cancelExhausted: true, stopAttempts: 1 })
  assert.deepEqual(planCancelStart(parked), { kind: 'pending', reason: 'attempts_exhausted', retryable: false })
  assert.equal(MAX_STOP_ATTEMPTS, 3)
})

test('a final row is reported as such and never re-claimed', () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    assert.deepEqual(planCancelStart(facts({ status })), { kind: 'already_final', status })
  }
})

const after = (overrides: Partial<Parameters<typeof planCancelAfterAttempt>[0]> = {}) =>
  planCancelAfterAttempt({
    status: 'cancelling',
    launchId: 'launch-1',
    commandId: 'cmd-1',
    claimToken: 'tok-1',
    ownership: 'owned',
    signalSent: true,
    liveness: 'stopped',
    commandKnown: true,
    commandRunning: false,
    ...overrides,
  })

test('a proven owned, empty group with an exited exec is signal_verified', () => {
  const step = after()
  assert.equal(step.kind, 'finalize')
  assert.equal(step.kind === 'finalize' ? step.proof.kind : null, 'signal_verified')
})

test('an exited exec closes the task even when the group could not be proven (no pid file)', () => {
  const step = after({ ownership: 'unknown', signalSent: false, liveness: 'unknown' })
  assert.equal(step.kind, 'finalize')
  assert.equal(step.kind === 'finalize' ? step.proof.kind : null, 'cancel_exited')
})

test('a lost command id keeps the task cancelling: no proof, no terminal write', () => {
  const step = after({ commandId: null, commandKnown: false, commandRunning: null, liveness: 'unknown' })
  assert.equal(step.kind, 'pending')
  assert.equal(step.kind === 'pending' ? step.reason : null, 'liveness_unknown')
  assert.equal(step.kind === 'pending' ? step.outcome : null, 'unknown')
})

test('a live group stays cancelling and reports why', () => {
  const still = after({ liveness: 'running', commandRunning: true })
  assert.deepEqual(still, { kind: 'pending', reason: 'stop_unconfirmed', outcome: 'still_running' })

  const unproven = after({
    ownership: 'foreign',
    signalSent: false,
    liveness: 'unknown',
    commandKnown: true,
    commandRunning: true,
  })
  assert.deepEqual(unproven, { kind: 'pending', reason: 'ownership_unproven', outcome: 'unknown' })
})

test('a row that is no longer cancelling is never finalized by a stale attempt', () => {
  const step = after({ status: 'running' })
  assert.deepEqual(step, { kind: 'pending', reason: 'attempt_in_flight', outcome: 'unknown' })
})

test('an attempt without a token cannot finalize', () => {
  const step = after({ claimToken: null })
  assert.equal(step.kind, 'pending')
})

test('the flow agrees with decideStopProof on the shared matrix', () => {
  const cases: {
    ownership: 'owned' | 'foreign' | 'unknown'
    signalSent: boolean
    liveness: 'running' | 'stopped' | 'gone' | 'unknown'
    known: boolean
    running: boolean | null
  }[] = []
  for (const ownership of ['owned', 'foreign', 'unknown'] as const) {
    for (const signalSent of [true, false]) {
      for (const liveness of ['running', 'stopped', 'gone', 'unknown'] as const) {
        for (const [known, running] of [[true, false], [true, true], [false, null]] as const) {
          cases.push({ ownership, signalSent, liveness, known, running })
        }
      }
    }
  }
  for (const input of cases) {
    const expected = decideStopProof({
      signalSent: input.signalSent,
      ownership: { kind: input.ownership } as never,
      command: { known: input.known, running: input.running } as never,
      probe: { readable: input.liveness !== 'unknown', alive: input.liveness === 'running' ? 1 : 0 } as never,
      attempt: { token: 'tok-1', currentToken: 'tok-1', epoch: 1, currentEpoch: 1 } as never,
    })
    const flow = planCancelAfterAttempt({
      status: 'cancelling',
      launchId: 'launch-1',
      commandId: 'cmd-1',
      claimToken: 'tok-1',
      ownership: input.ownership,
      signalSent: input.signalSent,
      liveness: input.liveness,
      commandKnown: input.known,
      commandRunning: input.running,
    })
    const flowVerified = flow.kind === 'finalize' && flow.proof.kind === 'signal_verified'
    assert.equal(
      flowVerified,
      expected.kind === 'signal_verified',
      `signal_verified disagreement for ${JSON.stringify(input)}`,
    )
  }
})

test('cancelling only ever leaves for cancelled', () => {
  assert.equal(mayLeaveCancelling('cancelled'), true)
  for (const target of ['completed', 'failed', 'running', 'queued', 'cancelling', 'unknown']) {
    assert.equal(mayLeaveCancelling(target), false, `${target} must not be reachable from cancelling`)
  }
})
