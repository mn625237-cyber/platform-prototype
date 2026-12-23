import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  READ_UNVERIFIED_MESSAGE,
  decideReadVerification,
} from '../api/_lib/read-verify.ts'
import { isTreeHash } from '../api/_lib/changes.ts'

const BASE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const HEAD = '8e29c1f0b6f0a1f2f3d4c5b6a7e8f90123456789'

const input = (overrides: Record<string, unknown> = {}) => ({
  baseline: BASE,
  snapshotOk: true,
  headTree: BASE,
  diffOk: true,
  violations: [] as string[],
  ...overrides,
})

test('an unchanged tree is a verified pass', () => {
  assert.deepEqual(decideReadVerification(input()), { kind: 'ok' })
})

test('a missing baseline is never a pass', () => {
  for (const baseline of [null, undefined, '', 'not-a-tree', 42]) {
    assert.deepEqual(
      decideReadVerification(input({ baseline })),
      { kind: 'unverified', reason: 'no-baseline' },
      String(baseline),
    )
  }
})

test('a failed snapshot is never a pass', () => {
  assert.deepEqual(
    decideReadVerification(input({ snapshotOk: false, headTree: null })),
    { kind: 'unverified', reason: 'snapshot-failed' },
  )
})

test('an unreadable snapshot is never a pass', () => {
  assert.deepEqual(
    decideReadVerification(input({ headTree: null })),
    { kind: 'unverified', reason: 'snapshot-unreadable' },
  )
  assert.deepEqual(
    decideReadVerification(input({ headTree: 'garbage' })),
    { kind: 'unverified', reason: 'snapshot-unreadable' },
  )
})

test('a changed tree without a usable diff is never a pass', () => {
  assert.deepEqual(
    decideReadVerification(input({ headTree: HEAD, diffOk: false })),
    { kind: 'unverified', reason: 'diff-failed' },
  )
})

test('a changed tree with violations fails the task', () => {
  assert.deepEqual(
    decideReadVerification(input({ headTree: HEAD, violations: ['M src/App.tsx'] })),
    { kind: 'violated', files: ['M src/App.tsx'] },
  )
})

test('a changed tree with only allowed paths is still a pass', () => {
  assert.deepEqual(decideReadVerification(input({ headTree: HEAD })), { kind: 'ok' })
})

test('every unverified reason has a non-empty Arabic message', () => {
  for (const reason of ['no-baseline', 'snapshot-failed', 'snapshot-unreadable', 'diff-failed'] as const) {
    const message = READ_UNVERIFIED_MESSAGE[reason]
    assert.equal(typeof message, 'string')
    assert.ok(message.length > 10, reason)
    assert.match(message, /لم تُعدّ ناجحة/, reason)
  }
})

test('the local tree-hash check agrees with changes.isTreeHash', () => {
  const samples = [
    '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
    'A'.repeat(40),
    '',
    'abc',
    'z'.repeat(40),
    '0'.repeat(64),
    '0'.repeat(65),
  ]
  for (const value of samples) {
    const accepted = decideReadVerification({
      baseline: value,
      snapshotOk: true,
      headTree: value,
      diffOk: true,
      violations: [],
    }).kind === 'ok'
    assert.equal(accepted, isTreeHash(value), JSON.stringify(value))
  }
})
