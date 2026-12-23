import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decideGroupOwnership,
  type GroupEvidence,
  type ProcessFacts,
} from '../api/_lib/launch-identity.ts'

const LAUNCH = 'launch-1'

function member(overrides: Partial<ProcessFacts> = {}): ProcessFacts {
  return {
    pid: 101,
    pgid: 100,
    state: 'S',
    sessionId: 100,
    startTime: 11,
    markerReadable: true,
    launchMarker: LAUNCH,
    ...overrides,
  }
}

function evidence(overrides: Partial<GroupEvidence> = {}): GroupEvidence {
  return {
    pgid: 100,
    launchId: LAUNCH,
    commandId: 'cmd-1',
    intentTime: 9,
    members: [
      member({ pid: 100, startTime: 10 }),
      member({ pid: 101, startTime: 11 }),
      member({ pid: 102, startTime: 12 }),
    ],
    ...overrides,
  }
}

test('a fully verified group is owned', () => {
  assert.deepEqual(decideGroupOwnership(evidence()), { kind: 'owned' })
})

test('children do not need the marker: the session proves the group', () => {
  const group = evidence()
  group.members = [
    member({ pid: 100, startTime: 10 }),
    member({ pid: 101, markerReadable: false, launchMarker: null, startTime: 11 }),
  ]
  assert.deepEqual(decideGroupOwnership(group), { kind: 'owned' })
})

test('unsafe group ids are foreign', () => {
  assert.equal(decideGroupOwnership(evidence({ pgid: 1 })).kind, 'foreign')
  assert.equal(decideGroupOwnership(evidence({ pgid: 0 })).kind, 'foreign')
})

test('an empty group is unknown, never owned', () => {
  assert.deepEqual(decideGroupOwnership(evidence({ members: [] })), {
    kind: 'unknown',
    reason: 'no-members',
  })
})

test('ownership needs a command id to bind the group to one exec', () => {
  assert.deepEqual(decideGroupOwnership(evidence({ commandId: null })), {
    kind: 'unknown',
    reason: 'no-command-id',
  })
})

test('without a launch intent time ownership is unknown', () => {
  assert.deepEqual(decideGroupOwnership(evidence({ intentTime: null })), {
    kind: 'unknown',
    reason: 'no-intent-time',
  })
})

test('a missing leader is foreign', () => {
  assert.deepEqual(
    decideGroupOwnership(evidence({ members: [member({ pid: 101 }), member({ pid: 102 })] })),
    { kind: 'foreign', reason: 'leader-missing' },
  )
})

test('an unreadable leader marker is unknown, a wrong one is foreign', () => {
  assert.deepEqual(
    decideGroupOwnership(
      evidence({ members: [member({ pid: 100, markerReadable: false, launchMarker: null })] }),
    ),
    { kind: 'unknown', reason: 'leader-marker-unreadable' },
  )
  assert.deepEqual(
    decideGroupOwnership(
      evidence({ members: [member({ pid: 100, launchMarker: 'other-launch' })] }),
    ),
    { kind: 'foreign', reason: 'leader-marker-mismatch' },
  )
})

test('a reused group id is caught by the start time', () => {
  const reused = evidence({
    members: [member({ pid: 100, startTime: 5 })],
    intentTime: 9,
  })
  assert.deepEqual(decideGroupOwnership(reused), {
    kind: 'foreign',
    reason: 'leader-predates-intent',
  })
})

test('a member from another session or older than the leader is foreign', () => {
  const otherSession = evidence()
  otherSession.members = [member({ pid: 100, startTime: 10 }), member({ pid: 101, sessionId: 999 })]
  assert.equal(decideGroupOwnership(otherSession).kind, 'foreign')

  const older = evidence()
  older.members = [
    member({ pid: 100, startTime: 10 }),
    member({ pid: 101, startTime: 4, sessionId: 100 }),
  ]
  assert.deepEqual(decideGroupOwnership(older), {
    kind: 'foreign',
    reason: 'member-predates-leader:101',
  })
})

test('a member outside the target group is foreign', () => {
  const stray = evidence()
  stray.members = [member({ pid: 100, startTime: 10 }), member({ pid: 101, pgid: 555 })]
  assert.equal(decideGroupOwnership(stray).kind, 'foreign')
})

test('unreadable session or start time stays unknown instead of guessing', () => {
  const noSession = evidence()
  noSession.members = [member({ pid: 100, startTime: 10 }), member({ pid: 101, sessionId: null })]
  assert.deepEqual(decideGroupOwnership(noSession), {
    kind: 'unknown',
    reason: 'session-unreadable:101',
  })

  const noStart = evidence()
  noStart.members = [member({ pid: 100, startTime: 10 }), member({ pid: 101, startTime: null })]
  assert.deepEqual(decideGroupOwnership(noStart), {
    kind: 'unknown',
    reason: 'starttime-unreadable:101',
  })

  const noLeaderStart = evidence()
  noLeaderStart.members = [member({ pid: 100, startTime: null })]
  assert.deepEqual(decideGroupOwnership(noLeaderStart), {
    kind: 'unknown',
    reason: 'leader-starttime-unreadable',
  })
})

test('a zombie member does not make the group foreign', () => {
  const zombie = evidence()
  zombie.members = [member({ pid: 100, startTime: 10 }), member({ pid: 101, state: 'Z' })]
  assert.deepEqual(decideGroupOwnership(zombie), { kind: 'owned' })
})
