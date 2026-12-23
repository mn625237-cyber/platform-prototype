import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activeTaskCopy,
  formatElapsed,
  isActiveTaskStatus,
  parseActiveTask,
  shouldApplyRestore,
} from '../src/lib/active-task.ts'

const START = '2026-01-01T10:00:00.000Z'
const at = (seconds: number): number => Date.parse(START) + seconds * 1000

function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'task-1', projectId: 'proj-1', status: 'running', startedAt: START, createdAt: START, mode: 'read', stopUnconfirmed: false, ...overrides }
}

test('a queued task for this project is restorable', () => {
  const task = parseActiveTask(snapshot({ status: 'queued', startedAt: null }), 'proj-1')
  assert.ok(task)
  assert.equal(task?.id, 'task-1')
  assert.equal(task?.status, 'queued')
  assert.equal(task?.startedAt, null)
})

test('a running task is restorable with its start time', () => {
  const task = parseActiveTask(snapshot(), 'proj-1')
  assert.equal(task?.status, 'running')
  assert.equal(task?.startedAt, START)
})

test('a task from another project is never restored', () => {
  assert.equal(parseActiveTask(snapshot({ projectId: 'proj-2' }), 'proj-1'), null)
  assert.equal(parseActiveTask(snapshot({ projectId: undefined }), 'proj-1'), null)
})

test('a finished task is not restored', () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    assert.equal(parseActiveTask(snapshot({ status }), 'proj-1'), null, status)
  }
  assert.equal(parseActiveTask(null, 'proj-1'), null)
  assert.equal(parseActiveTask({ id: '' }, 'proj-1'), null)
})

test('queued, running, cancelling and unknown count as active; terminals do not', () => {
  assert.equal(isActiveTaskStatus('queued'), true)
  assert.equal(isActiveTaskStatus('running'), true)
  assert.equal(isActiveTaskStatus('cancelling'), true)
  assert.equal(isActiveTaskStatus('unknown'), true, 'an undecided task still reserves the project')
  for (const status of ['completed', 'failed', 'cancelled', null, undefined, 'CANCELLING']) {
    assert.equal(isActiveTaskStatus(status), false, String(status))
  }
})

test('a cancelling task is restored so the composer stays closed after a reload', () => {
  const task = parseActiveTask(snapshot({ status: 'cancelling' }), 'proj-1')
  assert.ok(task, 'a cancelling task must be restored, not dropped')
  assert.equal(task?.status, 'cancelling')
  const copy = activeTaskCopy(task!, at(30))
  assert.match(copy.headline, /قيد الإثبات/)
  assert.match(copy.detail, /مقفل/)
  assert.ok(copy.elapsedText)
})

test('elapsed time comes from started_at and is formatted as m:ss', () => {
  assert.equal(formatElapsed(0), '0:00')
  assert.equal(formatElapsed(65_000), '1:05')
  assert.equal(formatElapsed(3_725_000), '1:02:05')
  assert.equal(formatElapsed(-5_000), '0:00', 'clock skew never shows a negative timer')
})

test('a queued task reports waiting time from created_at', () => {
  const task = parseActiveTask(snapshot({ status: 'queued', startedAt: null, createdAt: START }), 'proj-1')
  assert.ok(task)
  const copy = activeTaskCopy(task!, at(90))
  assert.match(copy.headline, /في الانتظار/)
  assert.equal(copy.elapsedText, 'في الانتظار منذ 1:30')
})

test('a running task says the agent is working and the result has not arrived', () => {
  const task = parseActiveTask(snapshot(), 'proj-1')
  const copy = activeTaskCopy(task!, at(125))
  assert.match(copy.headline, /الوكيل يعمل/)
  assert.match(copy.detail, /لم تصل النتيجة بعد/)
  assert.equal(copy.elapsedText, 'يعمل منذ 2:05')
  assert.equal(/%/.test(`${copy.headline}${copy.detail}${copy.elapsedText}`), false, 'no invented percentages')
})

test('an unconfirmed stop is shown as a warning, not a normal run', () => {
  const task = parseActiveTask(snapshot({ stopUnconfirmed: true }), 'proj-1')
  assert.equal(task?.stopUnconfirmed, true)
  const copy = activeTaskCopy(task!, at(30))
  assert.match(copy.headline, /تعذّر تأكيد الإيقاف/)
  assert.match(copy.detail, /قد يكون الوكيل ما زال يعمل/)
})

test('a missing start time still produces copy without a timer', () => {
  const task = parseActiveTask(snapshot({ startedAt: null, createdAt: null }), 'proj-1')
  const copy = activeTaskCopy(task!, at(10))
  assert.equal(copy.elapsedText, null)
  assert.ok(copy.headline.length > 0)
})

test('a restore applies when no task is being tracked', () => {
  const restored = parseActiveTask(snapshot(), 'proj-1')
  assert.equal(shouldApplyRestore(null, restored), true)
})

test('a restore of the same task re-applies (the periodic refresh path)', () => {
  const restored = parseActiveTask(snapshot(), 'proj-1')
  assert.equal(shouldApplyRestore('task-1', restored), true)
})

test('a stale restore never replaces a newer tracked task', () => {
  const restored = parseActiveTask(snapshot(), 'proj-1')
  assert.equal(shouldApplyRestore('task-newer', restored), false)
})

test('a restore without an active task is never applied', () => {
  assert.equal(shouldApplyRestore(null, null), false)
  assert.equal(shouldApplyRestore('task-1', null), false)
})

test('retired ids are refused even when the id matches the tracked task', () => {
  const restored = parseActiveTask(snapshot(), 'proj-1')
  assert.ok(restored)
  const retired = new Set(['task-1'])
  assert.equal(shouldApplyRestore('task-1', restored, retired), false)
  assert.equal(shouldApplyRestore(null, restored, retired), false)
  assert.equal(shouldApplyRestore('task-1', restored, new Set()), true)
  assert.equal(shouldApplyRestore(null, restored, new Set()), true)
  assert.equal(shouldApplyRestore(null, restored), true, 'the retired set is optional')
})

test('an undecided (unknown) task is still restored so the composer stays closed', () => {
  const task = parseActiveTask(snapshot({ status: 'unknown' }), 'proj-1')
  assert.ok(task, 'unknown must not be dropped as if the task had finished')
  assert.equal(task?.status, 'unknown')
  const copy = activeTaskCopy(task!, at(30))
  assert.match(copy.headline, /التحقق/)
  assert.match(copy.detail, /مقفل/)
  // Nothing about the run may be claimed while the state is undecided.
  assert.doesNotMatch(copy.headline, /يعمل/)
  assert.doesNotMatch(copy.detail, /يعمل الآن|اكتملت|انتهت/)
  assert.equal(copy.elapsedText, null, 'no elapsed claim without a confirmed start')
})

test('an unknown task from another project is still rejected', () => {
  assert.equal(parseActiveTask(snapshot({ status: 'unknown', projectId: 'proj-2' }), 'proj-1'), null)
})

test('a task whose state could not be re-checked shows the verifying copy, not running', () => {
  const task = parseActiveTask(snapshot({ status: 'running', stateUnverified: true }), 'proj-1')
  assert.ok(task)
  assert.equal(task?.stateUnverified, true)
  const copy = activeTaskCopy(task!, at(30))
  assert.match(copy.headline, /التحقق/)
  assert.doesNotMatch(copy.headline, /يعمل الآن/)
})

test('stateUnverified is only true when the server says so', () => {
  for (const value of [undefined, null, 'true', 1, false]) {
    assert.equal(parseActiveTask(snapshot({ stateUnverified: value }), 'proj-1')?.stateUnverified, false, String(value))
  }
  assert.equal(parseActiveTask(snapshot(), 'proj-1')?.stateUnverified, false)
})

test('a confirmed active task keeps its normal copy', () => {
  const task = parseActiveTask(snapshot({ status: 'running', stateUnverified: false }), 'proj-1')
  const copy = activeTaskCopy(task!, at(30))
  assert.match(copy.headline, /يعمل الآن/)
  assert.equal(copy.elapsedText, 'يعمل منذ 0:30')
})

test('an unknown restored task is applied only for the same task id', () => {
  const restored = parseActiveTask(snapshot({ status: 'unknown' }), 'proj-1')
  assert.ok(restored)
  assert.equal(shouldApplyRestore(null, restored), true)
  assert.equal(shouldApplyRestore('task-1', restored), true)
  assert.equal(shouldApplyRestore('task-2', restored), false)
  assert.equal(shouldApplyRestore('task-1', restored, new Set(['task-1'])), false)
})
