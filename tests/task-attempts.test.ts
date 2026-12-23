import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_STOP_ATTEMPTS,
  claimStopAttempt,
  closeStopAttempt,
  decideClaim,
  decideClose,
  decideOwnership,
  stillOwnsAttempt,
  type AttemptRecord,
  type AttemptStore,
  type StopAttemptOutcome,
} from '../api/_lib/task-attempts.ts'

function record(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    token: null,
    state: null,
    outcome: null,
    epoch: 0,
    attempts: 0,
    launchId: 'launch-1',
    ...overrides,
  }
}

/**
 * Store stand-in with the same contract as the SQL: `claim` applies
 * `decideClaim` and bumps epoch/attempts, `close` only writes the outcome.
 */
function fakeStore(initial: AttemptRecord = record()) {
  let current = { ...initial }
  let claims = 0
  let closes = 0
  const store: AttemptStore = {
    async read() {
      return { ...current }
    },
    async claim({ token, maxAttempts }) {
      claims += 1
      const decision = decideClaim(current, maxAttempts)
      if (!decision.ok) return null
      current = {
        ...current,
        token,
        state: 'in_flight',
        outcome: null,
        epoch: current.epoch + 1,
        attempts: current.attempts + 1,
      }
      return { ...current }
    },
    async close({ token, outcome }) {
      closes += 1
      if (current.state !== 'in_flight' || current.token !== token) return false
      current = { ...current, state: 'done', outcome }
      return true
    },
  }
  return { store, snapshot: () => ({ ...current }), claims: () => claims, closes: () => closes }
}

test('an open attempt blocks every other claim', () => {
  const open = record({ token: 'tok-old', state: 'in_flight', epoch: 1, attempts: 1 })
  assert.deepEqual(decideClaim(open), { ok: false, reason: 'in-flight' })
})

test('closing an attempt is not permission to stop again', () => {
  const unresolved = record({ token: 'tok-old', state: 'done', outcome: 'unknown', attempts: 1 })
  assert.deepEqual(decideClaim(unresolved), { ok: false, reason: 'unresolved' })
})

test('a proven stop is never retried', () => {
  const proved = record({ token: 'tok-old', state: 'done', outcome: 'proved', attempts: 1 })
  assert.deepEqual(decideClaim(proved), { ok: false, reason: 'already-proved' })
})

test('only positive evidence allows a retry, and it is bounded', () => {
  const stillRunning = record({ token: 'tok-old', state: 'done', outcome: 'still_running', attempts: 1 })
  assert.deepEqual(decideClaim(stillRunning), { ok: true })
  const exhausted = record({
    token: 'tok-old',
    state: 'done',
    outcome: 'still_running',
    attempts: MAX_STOP_ATTEMPTS,
  })
  assert.deepEqual(decideClaim(exhausted), { ok: false, reason: 'attempts-exhausted' })
})

test('closing needs an open attempt with the same token', () => {
  assert.deepEqual(decideClose(record(), 'tok-1'), { ok: false, reason: 'no-attempt' })
  assert.deepEqual(
    decideClose(record({ state: 'in_flight', token: 'tok-1' }), 'tok-2'),
    { ok: false, reason: 'stale-token' },
  )
  assert.deepEqual(decideClose(record({ state: 'in_flight', token: 'tok-1' }), 'tok-1'), {
    ok: true,
  })
})

test('ownership requires the same open token, epoch and launch', () => {
  const open = record({ state: 'in_flight', token: 'tok-1', epoch: 3 })
  const claim = { token: 'tok-1', epoch: 3, launchId: 'launch-1' }
  assert.equal(decideOwnership(open, claim), true)
  assert.equal(decideOwnership(open, { ...claim, epoch: 2 }), false)
  assert.equal(decideOwnership(open, { ...claim, token: 'tok-9' }), false)
  assert.equal(decideOwnership(open, { ...claim, launchId: 'launch-2' }), false)
  assert.equal(decideOwnership({ ...open, state: 'done' }, claim), false)
})

test('a missing row is reported, not treated as claimable', async () => {
  const empty: AttemptStore = {
    read: async () => null,
    claim: async () => {
      throw new Error('must not be called')
    },
    close: async () => false,
  }
  assert.deepEqual(await claimStopAttempt(empty, { token: 'tok-1' }), {
    ok: false,
    reason: 'missing',
  })
})

test('a rejected pre-check never reaches the store', async () => {
  const { store, claims } = fakeStore(
    record({ token: 'tok-old', state: 'in_flight', epoch: 1, attempts: 1 }),
  )
  const result = await claimStopAttempt(store, { token: 'tok-new' })
  assert.deepEqual(result, { ok: false, reason: 'in-flight' })
  assert.equal(claims(), 0)
})

test('two workers claiming together: exactly one wins', async () => {
  const { store, snapshot, claims } = fakeStore()
  const [first, second] = await Promise.all([
    claimStopAttempt(store, { token: 'tok-a' }),
    claimStopAttempt(store, { token: 'tok-b' }),
  ])

  const winners = [first, second].filter((result) => result.ok)
  assert.equal(winners.length, 1, 'only one stop writer may exist')
  assert.equal(claims(), 2, 'both asked, one was refused by the contract')
  assert.equal(snapshot().state, 'in_flight')
  assert.equal(snapshot().epoch, 1)
  assert.equal(snapshot().attempts, 1)
})

test('a closing worker cannot be followed by a fresh stop when the outcome is unknown', async () => {
  const { store, snapshot } = fakeStore()
  const claimed = await claimStopAttempt(store, { token: 'tok-1' })
  assert.equal(claimed.ok, true)
  assert.equal(await closeStopAttempt(store, { token: 'tok-1', outcome: 'unknown' }), true)
  assert.equal(snapshot().state, 'done')
  assert.equal(snapshot().outcome, 'unknown')

  const again = await claimStopAttempt(store, { token: 'tok-2' })
  assert.deepEqual(again, { ok: false, reason: 'unresolved' })
  assert.equal(snapshot().token, 'tok-1', 'the ledger is untouched by the refused claim')
})

test('a still_running close allows exactly one more attempt', async () => {
  const { store, snapshot } = fakeStore()
  assert.equal((await claimStopAttempt(store, { token: 'tok-1' })).ok, true)
  assert.equal(await closeStopAttempt(store, { token: 'tok-1', outcome: 'still_running' }), true)
  assert.equal((await claimStopAttempt(store, { token: 'tok-2' })).ok, true)
  assert.equal(snapshot().epoch, 2)
  assert.equal(snapshot().attempts, 2)
  assert.equal((await claimStopAttempt(store, { token: 'tok-3' })).ok, false, 'bound by the open attempt')
})

test('a stale worker cannot close or keep acting after losing its claim', async () => {
  const { store, snapshot } = fakeStore()
  assert.equal((await claimStopAttempt(store, { token: 'tok-1' })).ok, true)
  assert.equal(await closeStopAttempt(store, { token: 'tok-1', outcome: 'still_running' }), true)
  const second = await claimStopAttempt(store, { token: 'tok-2' })
  assert.equal(second.ok, true)
  const epoch = second.ok ? second.epoch : -1

  // The old worker wakes up: it must neither close nor act any more.
  assert.equal(await closeStopAttempt(store, { token: 'tok-1', outcome: 'proved' }), false)
  assert.equal(await stillOwnsAttempt(store, { token: 'tok-1', epoch: 1, launchId: 'launch-1' }), false)
  assert.equal(await stillOwnsAttempt(store, { token: 'tok-2', epoch, launchId: 'launch-1' }), true)
  assert.equal(await stillOwnsAttempt(store, { token: 'tok-2', epoch, launchId: 'launch-9' }), false)
  assert.equal(snapshot().outcome, null, 'the stale close wrote nothing')
})

test('closing only records the outcome, never a proof or a status', async () => {
  const { store, snapshot } = fakeStore()
  await claimStopAttempt(store, { token: 'tok-1' })
  await closeStopAttempt(store, { token: 'tok-1', outcome: 'proved' as StopAttemptOutcome })
  const after = snapshot() as AttemptRecord & Record<string, unknown>
  assert.equal(after.outcome, 'proved')
  assert.equal('status' in after, false)
  assert.equal('stopProof' in after, false)
})
