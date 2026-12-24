import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { safeMessage } from '../api/_lib/redact.ts'

const DB_URL = 'postgresql://user:sup3rsecret@ep-cool-123.eu-central-1.aws.neon.tech/neondb'
process.env.DATABASE_URL = DB_URL
process.env.OPENROUTER_API_KEY = 'sk-or-v1-fixture0123456789abcdef'

test('a database error never carries the connection string to the client', () => {
  const message = safeMessage(
    new Error(`connect failed for ${DB_URL}: password authentication failed`),
    'تعذّر الاتصال بقاعدة البيانات',
  )
  assert.equal(message.includes('sup3rsecret'), false)
  assert.equal(message.includes(DB_URL), false)
  assert.match(message, /connect failed/)
})

test('provider keys are stripped from any thrown text', () => {
  const message = safeMessage(new Error('401 from provider with key sk-or-v1-fixture0123456789abcdef'), 'فشل المزوّد')
  assert.equal(message.includes('sk-or-v1-fixture0123456789abcdef'), false)
})

test('a missing or useless error falls back instead of returning empty text', () => {
  assert.equal(safeMessage(null, 'فشل غير معروف'), 'فشل غير معروف')
  assert.equal(safeMessage(undefined, 'فشل غير معروف'), 'فشل غير معروف')
  assert.equal(safeMessage(new Error('   '), 'فشل غير معروف'), 'فشل غير معروف')
  assert.equal(safeMessage(42, 'فشل غير معروف'), 'فشل غير معروف')
})

test('the message is capped so a driver cannot dump a page of SQL', () => {
  const long = safeMessage(new Error('x'.repeat(5000)), 'فشل')
  assert.equal(long.length, 300)
})

test('every route that used to echo a raw error now uses the helper', () => {
  const routes = [
    '../api/_lib/routes/tasks.ts',
    '../api/_lib/routes/tasks-id.ts',
    '../api/_lib/routes/projects.ts',
    '../api/_lib/routes/projects-id-messages.ts',
  ]
  for (const file of routes) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    // A raw message may still be read, but never handed to the client unredacted.
    assert.equal(
      source.includes('serverError(e instanceof Error ? e.message'),
      false,
      `${file} still echoes a raw error`,
    )
  }
  for (const file of routes) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.match(source, /safeMessage\(/, file)
  }
})
