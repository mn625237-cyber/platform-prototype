import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  describeApiError,
  describeNetworkError,
  describeTaskError,
  isRetryableStatus,
  isSafeArabicMessage,
} from '../src/lib/api-errors.ts'
import { parseCancelResult, taskOutcomeNotice } from '../src/lib/task-control.ts'

const ARABIC = /[\u0600-\u06FF]/

test('status codes map to safe Arabic messages', () => {
  for (const status of [400, 401, 403, 404, 405, 409, 413, 429, 502, 503]) {
    const message = describeApiError({ status, error: 'Some internal failure', context: 'send' })
    assert.match(message, ARABIC, `status ${status} must answer in Arabic`)
    assert.equal(message.includes('Some internal failure'), false)
  }
})

test('known server codes win over the status fallback', () => {
  assert.match(describeApiError({ status: 401, error: 'reauth_required' }), /GitHub/)
  assert.match(describeApiError({ status: 400, error: 'Project not provisioned' }), /غير مجهّز/)
  assert.match(describeApiError({ status: 400, error: 'Prompt too long' }), /أطول من الحد/)
  assert.match(describeApiError({ status: 400, error: 'Repository not found' }), /المستودع/)
  assert.match(describeApiError({ status: 409, error: 'cancel_pending', context: 'cancel' }), /تأكيد توقف/)
})

test('an English exception string is never echoed to the user', () => {
  const message = describeApiError({
    status: 500,
    error: 'TypeError: Cannot read properties of undefined (reading project_id) at handler (node_modules/x.js:1)',
    context: 'send',
  })
  assert.equal(message.includes('TypeError'), false)
  assert.equal(message.includes('node_modules'), false)
  assert.match(message, ARABIC)
})

test('secret-bearing server text never reaches the UI', () => {
  const leaks = [
    'connect ECONNREFUSED postgres://user:pass@db.internal:5432/neon',
    'Authorization: Bearer sk-or-v1-abcdef0123456789',
    'OPENROUTER_API_KEY=sk-or-v1-deadbeef',
  ]
  for (const error of leaks) {
    const message = describeApiError({ status: 500, error, context: 'provision' })
    for (const fragment of ['sk-or-v1', 'postgres://', 'Bearer', 'ECONNREFUSED', 'OPENROUTER']) {
      assert.equal(message.includes(fragment), false, `leaked ${fragment} for ${error}`)
    }
    assert.match(message, ARABIC)
  }
})

test('an already-safe Arabic server message is kept', () => {
  const safe = 'مزوّد غير معروف. المتاح: openrouter أو deepseek.'
  assert.equal(describeApiError({ status: 400, error: safe }), safe)
})

test('unknown statuses fall back per context', () => {
  assert.match(describeApiError({ status: 418, context: 'send' }), /تعذّر إرسال المهمة/)
  assert.match(describeApiError({ status: 418, context: 'provision' }), /تعذّر تجهيز المشروع/)
  assert.match(describeApiError({ status: 418, context: 'cancel' }), /تعذّر إلغاء المهمة/)
  assert.match(describeApiError({ error: null }), /حدث خطأ غير متوقع/)
  assert.match(describeApiError({ status: 599 }), /حدث خطأ في الخادم/)
})

test('network failures never surface the browser text', () => {
  for (const context of ['send', 'provision', 'cancel', 'generic'] as const) {
    const message = describeNetworkError(context)
    assert.match(message, ARABIC)
    assert.equal(message.includes('fetch'), false)
  }
})

test('the safe-Arabic gate rejects internals', () => {
  assert.equal(isSafeArabicMessage('تعذّر تجهيز المشروع. تحقق من الاتصال ثم أعد المحاولة.'), true)
  assert.equal(isSafeArabicMessage('انتهت صلاحية الوصول إلى GitHub. أعد تسجيل الدخول للمتابعة.'), true)
  assert.equal(isSafeArabicMessage('Failed to fetch'), false)
  assert.equal(isSafeArabicMessage('خطأ في /workspaces/repo/api/index.ts'), false)
  assert.equal(isSafeArabicMessage('سطر أول\nسطر ثانٍ'), false)
  assert.equal(isSafeArabicMessage('x'.repeat(300)), false)
  assert.equal(isSafeArabicMessage('خطأ في openrouter deepseek anthropic model'), false)
  assert.equal(isSafeArabicMessage(''), false)
})

test('task failures are explained without internal detail', () => {
  assert.match(describeTaskError('Sandbox session ended'), /انتهت بيئة التنفيذ/)
  assert.match(describeTaskError('تجاوزت المهمة المهلة المسموحة فأُوقفت العملية.'), /المهلة/)
  assert.match(
    describeTaskError('خالفت المهمة وضع القراءة: تغيّرت ملفات (src/App.tsx). لم تُعدّ ناجحة.'),
    /وضع التحليل/,
  )
  assert.equal(
    describeTaskError('خالفت المهمة وضع القراءة: تغيّرت ملفات (src/App.tsx)').includes('src/App.tsx'),
    false,
    'file paths must not leak',
  )
  assert.match(describeTaskError('انتهى الوكيل برمز خروج 1.'), /رمز خروج 1/)
  assert.match(describeTaskError('Agent exited with code 1'), /سبب غير معروف/)
  assert.match(describeTaskError('boom: unhandled at node_modules/x.js'), /سبب غير معروف/)
  assert.match(describeTaskError(null), /لم يصل سبب واضح/)
})

test('an unconfirmed stop keeps its warning instead of a success claim', () => {
  const warning =
    'تجاوزت المهمة المهلة، لكن تعذّر إثبات إيقاف العملية — قد تكون ما زالت تعمل. راجع لوحة Vercel Sandbox.'
  assert.equal(describeTaskError(warning), warning)
  assert.match(taskOutcomeNotice({ status: 'failed', error: warning }), /تعذّر إثبات إيقاف العملية/)
})

test('the failure notice hides the raw English reason', () => {
  const notice = taskOutcomeNotice({ status: 'failed', error: 'Sandbox session ended' })
  assert.equal(notice.includes('Sandbox session ended'), false)
  assert.match(notice, /فشلت المهمة/)
})

test('cancel results are sanitized for pending and error states', () => {
  const pending = parseCancelResult(409, { error: 'cancel_pending', status: 'running', message: 'Agent still running' })
  assert.equal(pending.kind, 'pending')
  if (pending.kind === 'pending') assert.equal(pending.message.includes('Agent still running'), false)

  const failed = parseCancelResult(500, { error: 'Cannot read properties of undefined' })
  assert.equal(failed.kind, 'error')
  if (failed.kind === 'error') {
    assert.equal(failed.message.includes('Cannot read'), false)
    assert.match(failed.message, ARABIC)
  }

  assert.equal(parseCancelResult(200, { status: 'cancelled' }).kind, 'cancelled')
})

test('the chat UI never renders a raw API error field', () => {
  const app = readFileSync('src/App.tsx', 'utf8')
  assert.equal(/setChatError\(\s*data\.error/.test(app), false)
  assert.equal(/setChatError\(\s*data\.message/.test(app), false)
  assert.equal(/setProvisionError\(\s*data\.error/.test(app), false)
  assert.equal(app.includes("'Send failed'"), false)
  assert.equal(app.includes('provision rejected'), false)
  assert.match(app, /describeApiError\(\{ status: res\.status, error: data\?\.error, context: 'send' \}\)/)
  assert.match(app, /describeApiError\(\{ status: res\.status, error: data\?\.error, context: 'provision' \}\)/)
})

test('transient server statuses are worth a retry, client answers are not', () => {
  for (const status of [500, 502, 503, 504]) {
    assert.equal(isRetryableStatus(status), true, `${status} must be retryable`)
  }
  for (const status of [400, 401, 403, 404, 409, 429, 200]) {
    assert.equal(isRetryableStatus(status), false, `${status} must not be retried`)
  }
})
