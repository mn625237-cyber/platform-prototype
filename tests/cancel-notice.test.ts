import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseCancelResult, taskOutcomeNotice } from '../src/lib/task-control.ts'

const app = readFileSync('src/App.tsx', 'utf8')

/**
 * The cancel route answers 2xx for a task that was already finalized, carrying
 * the real status. These are the two building blocks the App notice is made of.
 */
function noticeFor(outcome: ReturnType<typeof parseCancelResult>): string {
  assert.equal(outcome.kind, 'cancelled')
  const status = outcome.kind === 'cancelled' ? outcome.status : 'cancelled'
  const finalized = status === 'completed' || status === 'failed' ? status : 'cancelled'
  if (finalized === 'cancelled') return 'أُلغيت المهمة وتوقف الوكيل.'
  return taskOutcomeNotice({ status: finalized }) || 'انتهت المهمة قبل وصول طلب الإلغاء؛ لم يُلغَ شيء.'
}

test('2xx with cancelled is reported as a confirmed stop', () => {
  const outcome = parseCancelResult(200, { ok: true, status: 'cancelled', confirmed: true })
  assert.deepEqual(outcome, { kind: 'cancelled', status: 'cancelled' })
  assert.match(noticeFor(outcome), /أُلغيت المهمة وتوقف الوكيل/)
})

test('2xx with completed does not claim a cancellation', () => {
  const outcome = parseCancelResult(200, { ok: true, status: 'completed', note: 'already finalized' })
  assert.deepEqual(outcome, { kind: 'cancelled', status: 'completed' })
  const notice = noticeFor(outcome)
  assert.doesNotMatch(notice, /أُلغيت|توقف الوكيل/)
  assert.match(notice, /انتهت المهمة قبل وصول طلب الإلغاء/)
})

test('2xx with failed reports the failure, never a cancellation', () => {
  const outcome = parseCancelResult(200, { ok: true, status: 'failed', note: 'already finalized' })
  assert.deepEqual(outcome, { kind: 'cancelled', status: 'failed' })
  const notice = noticeFor(outcome)
  assert.match(notice, /فشلت المهمة/)
  assert.doesNotMatch(notice, /أُلغيت|توقف الوكيل/)
})

test('a 2xx without a status is treated as a confirmed stop', () => {
  const outcome = parseCancelResult(200, { ok: true })
  assert.deepEqual(outcome, { kind: 'cancelled', status: 'cancelled' })
  assert.match(noticeFor(outcome), /أُلغيت المهمة وتوقف الوكيل/)
})

test('the App cancel branch reads the real status before showing a notice', () => {
  const start = app.indexOf("if (outcome.kind === 'cancelled') {")
  assert.ok(start > 0, 'the cancel branch must exist')
  const block = app.slice(start, app.indexOf('// Still running', start))
  assert.match(block, /outcome\.status === 'completed' \|\| outcome\.status === 'failed'/)
  assert.match(block, /taskOutcomeNotice\(\{ status: finalized \}\)/)
  assert.match(block, /finalized === 'cancelled'\s*\? 'أُلغيت المهمة وتوقف الوكيل\.'/)
  assert.doesNotMatch(block, /^\s*setTaskNotice\('أُلغيت المهمة وتوقف الوكيل\.'\)$/m, 'the claim must be conditional')
  // The task still stops being tracked and the messages/changes are refreshed.
  assert.match(block, /retireTaskId\(taskId\)/)
  assert.match(block, /setMessagesVersion\(\(value\) => value \+ 1\)/)
})
