import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decideTerminalWrite, type LifecycleFacts, type TerminalProof } from '../api/_lib/task-transitions.ts'

const facts = (overrides: Partial<LifecycleFacts> = {}): LifecycleFacts => ({
  status: 'queued',
  launchId: null,
  launchPhase: 'none',
  stopEpoch: 0,
  stopAttemptToken: null,
  stopAttemptOutcome: null,
  stopAttempts: 0,
  cancelExhausted: false,
  commandId: null,
  ...overrides,
})

const write = (
  target: 'cancelled' | 'failed' | 'completed',
  proof: TerminalProof,
  f: LifecycleFacts,
  claim?: { token: string; epoch: number; launchId: string },
) => decideTerminalWrite({ target, proof, facts: f, ...(claim ? { claim } : {}) })

test('no_exec_call needs a recorded intent, a matching token and no command id', () => {
  const intent = facts({ launchId: 'launch-1', launchPhase: 'intent' })
  assert.equal(write('failed', { kind: 'no_exec_call', launchToken: 'launch-1' }, intent).ok, true)
  assert.equal(write('cancelled', { kind: 'no_exec_call', launchToken: 'launch-1' }, intent).ok, true)

  assert.deepEqual(
    write('failed', { kind: 'no_exec_call', launchToken: 'other' }, intent),
    { ok: false, reason: 'launch-id-mismatch' },
  )
  assert.deepEqual(
    write('failed', { kind: 'no_exec_call', launchToken: 'launch-1' }, facts({ launchId: 'launch-1', launchPhase: 'executed', commandId: 'cmd-1' })),
    { ok: false, reason: 'phase-not-intent' },
    'an exec id means the exec may exist',
  )
  assert.deepEqual(
    write('failed', { kind: 'no_exec_call', launchToken: 'launch-1' }, facts({ launchId: 'launch-1', launchPhase: 'intent', commandId: 'cmd-1' })),
    { ok: false, reason: 'command-id-present' },
  )
  assert.equal(
    write('completed', { kind: 'no_exec_call', launchToken: 'launch-1' }, intent).ok,
    false,
    'a non-exec may never be reported as a success',
  )
  assert.equal(
    write('failed', { kind: 'no_exec_call', launchToken: 'launch-1' }, facts({ status: 'running', launchId: 'launch-1', launchPhase: 'intent' })).ok,
    false,
    'only a queued row can claim this proof',
  )
})

test('cancel_exited is bound to the attempt token and the command id', () => {
  const cancelling = facts({
    status: 'cancelling',
    launchId: 'launch-1',
    launchPhase: 'executed',
    commandId: 'cmd-1',
    stopAttemptToken: 'tok-1',
    stopAttempts: 1,
  })
  assert.equal(write('cancelled', { kind: 'cancel_exited', commandId: 'cmd-1', claimToken: 'tok-1' }, cancelling).ok, true)
  assert.deepEqual(
    write('cancelled', { kind: 'cancel_exited', commandId: 'cmd-1', claimToken: 'tok-2' }, cancelling),
    { ok: false, reason: 'stale-attempt' },
  )
  assert.deepEqual(
    write('cancelled', { kind: 'cancel_exited', commandId: 'cmd-2', claimToken: 'tok-1' }, cancelling),
    { ok: false, reason: 'command-id-mismatch' },
  )
  assert.equal(
    write('cancelled', { kind: 'cancel_exited', commandId: 'cmd-1', claimToken: 'tok-1' }, facts({ status: 'running', commandId: 'cmd-1', stopAttemptToken: 'tok-1' })).ok,
    false,
    'a running row is not cancellable this way',
  )
  assert.equal(
    write('failed', { kind: 'cancel_exited', commandId: 'cmd-1', claimToken: 'tok-1' }, cancelling).ok,
    false,
    'this proof is cancel-only',
  )
})

test('sandbox_down may close any active row but never marks a success', () => {
  for (const status of ['queued', 'running', 'cancelling']) {
    assert.equal(write('cancelled', { kind: 'sandbox_down' }, facts({ status: status as never })).ok, true)
    assert.equal(write('failed', { kind: 'sandbox_down' }, facts({ status: status as never })).ok, true)
  }
  assert.equal(write('completed', { kind: 'sandbox_down' }, facts({ status: 'running' })).ok, false)
  assert.equal(
    write('cancelled', { kind: 'sandbox_down' }, facts({ status: 'cancelled' })).ok,
    false,
    'final rows are never rewritten',
  )
})

test('cancelling may not become completed or failed through command_exited', () => {
  const cancelling = facts({
    status: 'cancelling',
    launchId: 'launch-1',
    launchPhase: 'executed',
    commandId: 'cmd-1',
    stopAttemptToken: 'tok-1',
  })
  assert.equal(write('completed', { kind: 'command_exited', launchId: 'launch-1', commandId: 'cmd-1' }, cancelling).ok, false)
  assert.equal(write('failed', { kind: 'command_exited', launchId: 'launch-1', commandId: 'cmd-1' }, cancelling).ok, false)
  assert.equal(write('cancelled', { kind: 'command_exited', launchId: 'launch-1', commandId: 'cmd-1' }, cancelling).ok, false)
})

test('never_launched still only applies to a row that never got an intent', () => {
  assert.equal(write('cancelled', { kind: 'never_launched' }, facts()).ok, true)
  assert.equal(
    write('cancelled', { kind: 'never_launched' }, facts({ launchPhase: 'intent', launchId: 'launch-1' })).ok,
    false,
    'a recorded intent must never be finalized as never launched',
  )
})

test('signal_verified keeps requiring a matching launch, command and attempt', () => {
  const running = facts({
    status: 'cancelling',
    launchId: 'launch-1',
    launchPhase: 'executed',
    commandId: 'cmd-1',
    stopEpoch: 2,
    stopAttemptToken: 'tok-2',
  })
  const claim = { token: 'tok-2', epoch: 2, launchId: 'launch-1' }
  const proof = { kind: 'signal_verified' as const, launchId: 'launch-1', commandId: 'cmd-1' }
  assert.equal(write('cancelled', proof, running, claim).ok, true)
  assert.equal(
    write('cancelled', proof, { ...running, stopAttemptToken: 'tok-1' }, claim).ok,
    false,
    'a stale token cannot close the row',
  )
  assert.equal(
    write('cancelled', proof, running, { ...claim, epoch: 1 }).ok,
    false,
    'a stale epoch cannot close the row',
  )
  assert.equal(
    write('cancelled', proof, running).ok,
    false,
    'the attempt claim is required, never implied',
  )
})
