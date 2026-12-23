import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseIdentityProbeOutput, parseProcStat } from '../api/_lib/agent-process-scripts.ts'
import { decideGroupOwnership } from '../api/_lib/launch-identity.ts'

/** A realistic /proc/<pid>/stat tail: state, ppid, pgrp, session, ... starttime. */
const statLine = (pid: number, comm: string, state: string, pgid: number, sid: number, start: number) =>
  `${pid} (${comm}) ${state} 1 ${pgid} ${sid} 0 -1 4194304 100 0 0 0 1 1 0 0 20 0 1 0 ${start} 123456 789 0 0 0`

const probeOf = (parts: string[]) => parseIdentityProbeOutput(['TARGET=4242', ...parts, 'STATE=READABLE'].join('\n'))

test('fields are read after the last ")" so a comm with ") " cannot shift them', () => {
  const raw = statLine(4242, 'opencode) server', 'S', 4242, 4242, 9000)
  const parsed = parseProcStat(raw)
  assert.deepEqual(parsed, { state: 'S', pgid: 4242, sessionId: 4242, startTime: 9000 })
})

test('a comm with spaces and parentheses still parses', () => {
  assert.deepEqual(parseProcStat(statLine(9, 'a) b) c', 'R', 9, 9, 77)), {
    state: 'R',
    pgid: 9,
    sessionId: 9,
    startTime: 77,
  })
})

test('an unparsable stat line yields null instead of guessed fields', () => {
  assert.equal(parseProcStat(''), null)
  assert.equal(parseProcStat('4242 (x) S 1 4242'), null)
  assert.equal(parseProcStat('4242 (x) S 1 not-a-number 4242 0'), null)
})

test('a complete member line carries every identity field', () => {
  const probe = probeOf([
    `STAT=4242 ${statLine(4242, 'opencode) worker', 'S', 4242, 4242, 9000)}`,
    'ENV=4242 launch-1',
    `STAT=4243 ${statLine(4243, 'node', 'S', 4242, 4242, 9050)}`,
    'ENV=4243 launch-1',
  ])
  assert.equal(probe.state, 'READABLE')
  assert.equal(probe.target, 4242)
  assert.deepEqual(probe.members[0], {
    pid: 4242,
    pgid: 4242,
    sessionId: 4242,
    state: 'S',
    startTime: 9000,
    markerReadable: true,
    launchMarker: 'launch-1',
  })
  const decision = decideGroupOwnership({
    pgid: probe.target!,
    launchId: 'launch-1',
    commandId: 'cmd-1',
    intentTime: 8000,
    members: probe.members,
  })
  assert.equal(decision.kind, 'owned')
})

test('one unreadable member makes the whole probe unusable for ownership', () => {
  const probe = probeOf([
    `STAT=4242 ${statLine(4242, 'opencode', 'S', 4242, 4242, 9000)}`,
    'ENV=4242 launch-1',
    // ps listed this pid, but /proc/<pid>/stat could not be read.
    'STAT=4243 ',
    'ENV=4243 launch-1',
  ])
  assert.equal(probe.state, 'UNREADABLE')
  assert.deepEqual(probe.members, [], 'no partial member list may be handed to the decider')
})

test('a member without a readable marker also invalidates the probe', () => {
  const probe = probeOf([
    `STAT=4242 ${statLine(4242, 'opencode', 'S', 4242, 4242, 9000)}`,
    'ENV=4242 launch-1',
    `STAT=4243 ${statLine(4243, 'node', 'S', 4242, 4242, 9050)}`,
    'ENV=4243 ',
  ])
  assert.equal(probe.state, 'UNREADABLE')
})

test('a member outside the target group invalidates the probe', () => {
  const probe = probeOf([
    `STAT=4242 ${statLine(4242, 'opencode', 'S', 4242, 4242, 9000)}`,
    'ENV=4242 launch-1',
    `STAT=4300 ${statLine(4300, 'node', 'S', 4300, 4300, 9050)}`,
    'ENV=4300 launch-1',
  ])
  assert.equal(probe.state, 'UNREADABLE')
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

test('a member outside the group session makes ownership unknown', () => {
  const members = [
    { pid: 4242, pgid: 4242, state: 'S', sessionId: 4242, startTime: 9000, markerReadable: true, launchMarker: 'launch-1' },
    { pid: 4243, pgid: 4242, state: 'S', sessionId: 9999, startTime: 9010, markerReadable: true, launchMarker: 'launch-1' },
  ]
  const decision = decideGroupOwnership({ pgid: 4242, launchId: 'launch-1', commandId: 'cmd-1', intentTime: 8000, members })
  assert.notEqual(decision.kind, 'owned')
})
