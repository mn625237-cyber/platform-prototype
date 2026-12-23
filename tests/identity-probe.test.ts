import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseIdentityProbeOutput } from '../api/_lib/agent-process-scripts.ts'
import { decideGroupOwnership } from '../api/_lib/launch-identity.ts'

const line = (pid: number, pgid: number, sid: number, state: string, start: number, marker: string) =>
  `MEMBER=${pid}|${pgid}|${sid}|${state}|${start}|${marker}`

test('a complete member line carries every identity field', () => {
  const probe = parseIdentityProbeOutput(
    ['TARGET=4242', line(4242, 4242, 4242, 'S', 9000, 'launch-1'), line(4243, 4242, 4242, 'S', 9050, ''), 'STATE=READABLE'].join(
      '\n',
    ),
  )
  assert.equal(probe.state, 'READABLE')
  assert.equal(probe.target, 4242)
  assert.equal(probe.members.length, 2)
  assert.deepEqual(probe.members[0], {
    pid: 4242,
    pgid: 4242,
    sessionId: 4242,
    state: 'S',
    startTime: 9000,
    markerReadable: true,
    launchMarker: 'launch-1',
  })
  assert.equal(probe.members[1].markerReadable, false, '/proc/<pid>/environ may not be readable')
})

test('a member line with unreadable /proc fields is not evidence', () => {
  const probe = parseIdentityProbeOutput(['TARGET=4242', line(4242, 4242, 4242, 'S', 9000, 'launch-1'), 'MEMBER=4243|?|?|?|?|?', 'STATE=READABLE'].join('\n'))
  assert.equal(probe.members.length, 1, 'the unreadable member is dropped, never guessed')
  const decision = decideGroupOwnership({
    pgid: 4242,
    launchId: 'launch-1',
    commandId: 'cmd-1',
    intentTime: 8000,
    members: probe.members.map((m) => ({ ...m, pgid: m.pgid })),
  })
  assert.equal(decision.kind, 'owned', 'the leader alone is enough when it carries the marker')
})

test('a missing pid file is reported as such and yields no target', () => {
  const probe = parseIdentityProbeOutput('STATE=NO_PID_FILE\n')
  assert.equal(probe.state, 'NO_PID_FILE')
  assert.equal(probe.target, null)
  assert.equal(probe.members.length, 0)
})

test('a readable probe without a target is not usable', () => {
  assert.equal(parseIdentityProbeOutput('STATE=READABLE\n').state, 'UNREADABLE')
  assert.equal(parseIdentityProbeOutput(null).state, 'UNREADABLE')
})

test('a foreign group is never accepted on membership alone', () => {
  const members = [
    { pid: 4242, pgid: 4242, state: 'S', sessionId: 4242, startTime: 9000, markerReadable: true, launchMarker: 'other-launch' },
  ]
  const decision = decideGroupOwnership({ pgid: 4242, launchId: 'launch-1', commandId: 'cmd-1', intentTime: 8000, members })
  assert.equal(decision.kind, 'foreign', 'a mismatching marker means the group is not ours')
})

test('a leader that started before the intent is foreign', () => {
  const members = [
    { pid: 4242, pgid: 4242, state: 'S', sessionId: 4242, startTime: 1000, markerReadable: true, launchMarker: 'launch-1' },
  ]
  const decision = decideGroupOwnership({ pgid: 4242, launchId: 'launch-1', commandId: 'cmd-1', intentTime: 8000, members })
  assert.equal(decision.kind, 'foreign')
})

test('an unreadable marker is unknown, not owned', () => {
  const members = [
    { pid: 4242, pgid: 4242, state: 'S', sessionId: 4242, startTime: 9000, markerReadable: false, launchMarker: null },
  ]
  const decision = decideGroupOwnership({ pgid: 4242, launchId: 'launch-1', commandId: 'cmd-1', intentTime: 8000, members })
  assert.equal(decision.kind, 'unknown')
})

test('a member outside the group session makes ownership unknown', () => {
  const members = [
    { pid: 4242, pgid: 4242, state: 'S', sessionId: 4242, startTime: 9000, markerReadable: true, launchMarker: 'launch-1' },
    { pid: 4243, pgid: 4242, state: 'S', sessionId: 9999, startTime: 9010, markerReadable: true, launchMarker: 'launch-1' },
  ]
  const decision = decideGroupOwnership({ pgid: 4242, launchId: 'launch-1', commandId: 'cmd-1', intentTime: 8000, members })
  assert.notEqual(decision.kind, 'owned')
})
