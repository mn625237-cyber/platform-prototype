import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decideFailureAllowed, decideStopProof, type CommandStatus } from '../api/_lib/task-proof.ts'

const ATTEMPT = { token: 'tok-1', epoch: 4, currentToken: 'tok-1', currentEpoch: 4 }
const OWNED = { kind: 'owned' as const }
const EXITED: CommandStatus = { known: true, running: false }

function proof(overrides: {
  signalSent?: boolean
  ownership?: { kind: 'owned' } | { kind: 'foreign'; reason: string } | { kind: 'unknown'; reason: string }
  command?: CommandStatus
  probe?: { readable: boolean; alive: number; total: number }
  attempt?: typeof ATTEMPT
} = {}) {
  return decideStopProof({
    signalSent: overrides.signalSent ?? true,
    ownership: overrides.ownership ?? OWNED,
    command: overrides.command ?? EXITED,
    probe: overrides.probe ?? { readable: true, alive: 0, total: 2 },
    attempt: overrides.attempt ?? ATTEMPT,
  })
}

test('a delivered signal plus an empty group plus an exited command proves the stop', () => {
  assert.deepEqual(proof(), { kind: 'signal_verified' })
})

test('sending a signal is not proof on its own', () => {
  assert.deepEqual(proof({ signalSent: false }), { kind: 'unknown', reason: 'no-signal' })
})

test('a live member with our command still running means the stop did not happen', () => {
  assert.deepEqual(
    proof({ probe: { readable: true, alive: 2, total: 2 }, command: { known: true, running: true } }),
    { kind: 'still_running' },
  )
})

test('a live member next to an exited command is unclassifiable, never still_running', () => {
  assert.deepEqual(proof({ probe: { readable: true, alive: 2, total: 2 } }), {
    kind: 'unknown',
    reason: 'member-alive-command-exited',
  })
  assert.deepEqual(
    proof({ probe: { readable: true, alive: 2, total: 2 }, command: { known: false, running: null } }),
    { kind: 'unknown', reason: 'command-unknown' },
  )
})

test('a proven stop is reachable: ownership outlives the command it launched', () => {
  const exitedCommand = { known: true, running: false } as const
  assert.deepEqual(proof({ command: exitedCommand, probe: { readable: true, alive: 0, total: 2 } }), {
    kind: 'signal_verified',
  })
})

test('an empty group without a proven exited command is not proof', () => {
  assert.deepEqual(proof({ command: { known: false, running: null } }), {
    kind: 'unknown',
    reason: 'command-unknown',
  })
  assert.deepEqual(proof({ command: { known: true, running: null } }), {
    kind: 'unknown',
    reason: 'command-not-exited',
  })
  assert.deepEqual(proof({ command: { known: true, running: true } }), {
    kind: 'unknown',
    reason: 'command-not-exited',
  })
})

test('an unreadable probe is never proof', () => {
  assert.deepEqual(proof({ probe: { readable: false, alive: 0, total: 0 } }), {
    kind: 'unknown',
    reason: 'probe-unreadable',
  })
})

test('ownership must be proven', () => {
  assert.deepEqual(proof({ ownership: { kind: 'foreign', reason: 'leader-marker-mismatch' } }), {
    kind: 'unknown',
    reason: 'ownership-foreign',
  })
  assert.deepEqual(proof({ ownership: { kind: 'unknown', reason: 'no-members' } }), {
    kind: 'unknown',
    reason: 'ownership-unknown',
  })
})

test('a stale attempt cannot claim a proof', () => {
  assert.deepEqual(proof({ attempt: { ...ATTEMPT, currentToken: 'tok-2' } }), {
    kind: 'unknown',
    reason: 'stale-attempt',
  })
  assert.deepEqual(proof({ attempt: { ...ATTEMPT, currentEpoch: 5 } }), {
    kind: 'unknown',
    reason: 'stale-epoch',
  })
})

test('failed needs a command known to have exited', () => {
  assert.equal(decideFailureAllowed(EXITED), true)
  assert.equal(decideFailureAllowed({ known: true, running: true }), false)
  assert.equal(decideFailureAllowed({ known: true, running: null }), false)
  assert.equal(decideFailureAllowed({ known: false, running: false }), false)
})
