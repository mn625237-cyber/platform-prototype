import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  canCancelTask,
  parseCancelResult,
  requestTaskCancel,
  taskOutcomeNotice,
} from '../src/lib/task-control.ts'

test('only unfinished tasks are offered for cancellation', () => {
  assert.equal(canCancelTask('queued'), true)
  assert.equal(canCancelTask('running'), true)
  assert.equal(canCancelTask(null), true, 'an unknown status may still be cancelled')
  assert.equal(canCancelTask(undefined), true)
  assert.equal(canCancelTask('completed'), false)
  assert.equal(canCancelTask('failed'), false)
  assert.equal(canCancelTask('cancelled'), false)
})

test('a confirmed stop is reported as cancelled', () => {
  assert.deepEqual(parseCancelResult(200, { ok: true, status: 'cancelled', confirmed: true }), {
    kind: 'cancelled',
    status: 'cancelled',
  })
  assert.deepEqual(parseCancelResult(200, { ok: true, status: 'completed' }), {
    kind: 'cancelled',
    status: 'completed',
  })
})

test('an unproven stop stays pending with the server message', () => {
  const outcome = parseCancelResult(409, {
    error: 'cancel_pending',
    status: 'running',
    reason: 'stop_unconfirmed',
    message: 'لم نتمكن بعد من تأكيد توقف الوكيل، لذلك ما زالت المهمة تحتجز المشروع.',
  })
  assert.equal(outcome.kind, 'pending')
  assert.equal(outcome.kind === 'pending' && outcome.status, 'running')
  assert.match(outcome.kind === 'pending' ? outcome.message : '', /تأكيد توقف الوكيل/)
})

test('a pending stop without a message still tells the user what happened', () => {
  const outcome = parseCancelResult(409, { error: 'cancel_pending' })
  assert.equal(outcome.kind, 'pending')
  assert.match(outcome.kind === 'pending' ? outcome.message : '', /لم نتمكن بعد/)
})

test('other failures become errors with a readable message', () => {
  // 401 is answered with the session message, never a bare status code.
  assert.deepEqual(parseCancelResult(401, null), {
    kind: 'error',
    message: 'انتهت صلاحية الجلسة. أعد تسجيل الدخول للمتابعة.',
  })
  // A safe Arabic server message is kept; an English one is replaced.
  assert.deepEqual(parseCancelResult(500, { error: 'boom', message: 'خطأ داخلي' }), {
    kind: 'error',
    message: 'خطأ داخلي',
  })
  const english = parseCancelResult(500, { error: 'boom', message: 'Internal error at node_modules/x.js' })
  assert.equal(english.kind, 'error')
  if (english.kind === 'error') assert.equal(english.message.includes('node_modules'), false)
})

test('requestTaskCancel posts to the task cancel route and parses the answer', async () => {
  const calls: { url: string; method?: string }[] = []
  const outcome = await requestTaskCancel('task-1', async (url, init) => {
    calls.push({ url, method: init?.method })
    return { status: 200, json: async () => ({ ok: true, status: 'cancelled' }) }
  })
  assert.equal(outcome.kind, 'cancelled')
  assert.deepEqual(calls, [{ url: '/api/tasks/task-1/cancel', method: 'POST' }])
})

test('requestTaskCancel escapes the task id and survives a broken response', async () => {
  const urls: string[] = []
  const broken = await requestTaskCancel('a/b c', async (url) => {
    urls.push(url)
    return {
      status: 200,
      json: async () => {
        throw new Error('not json')
      },
    }
  })
  assert.deepEqual(urls, ['/api/tasks/a%2Fb%20c/cancel'])
  assert.equal(broken.kind, 'cancelled')

  const offline = await requestTaskCancel('t', async () => {
    throw new Error('network down')
  })
  assert.deepEqual(offline, { kind: 'error', message: 'تعذّر إلغاء المهمة. أعد المحاولة بعد قليل.' })
})

test('terminal outcomes always produce an explanation', () => {
  assert.equal(taskOutcomeNotice({ status: 'completed' }), '')
  assert.match(taskOutcomeNotice({ status: 'cancelled' }), /أُلغيت المهمة/)
  // The raw English reason is replaced by a safe Arabic explanation.
  const failed = taskOutcomeNotice({ status: 'failed', error: 'Sandbox session ended' })
  assert.equal(failed.includes('Sandbox session ended'), false)
  assert.match(failed, /انتهت بيئة التنفيذ/)
  assert.match(taskOutcomeNotice({ status: 'failed', error: null }), /لم يصل سبب واضح/)
  assert.match(taskOutcomeNotice({ status: 'failed', error: '   ' }), /لم يصل سبب واضح/)
})
