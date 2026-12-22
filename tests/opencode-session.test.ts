import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyAgentResult } from '../api/_lib/agent-result.ts'
import { buildOpencodeArgs, isSessionId } from '../api/_lib/opencode.ts'
import { isOpencodeSessionId, parseAgentEvents } from '../api/_lib/opencode-events.ts'

// Captured from the real CLI (opencode-ai 1.19.6) with `--format json`.
const REAL_ERROR_LINE = '{"type":"error","timestamp":1797968494807,"sessionID":"ses_d60ba04bdffeWQuu8wUxoJqitF","error":{"name":"APIError","data":{"message":"The requested model is not supported.","statusCode":400,"isRetryable":false}}}'
const REAL_SESSION = 'ses_d60ba04bdffeWQuu8wUxoJqitF'
const LEGACY_UUID = 'e9fc2675-0b2f-46b0-b00c-397b8cf8b43f'

test('only real ses_ ids are accepted as sessions', () => {
  assert.equal(isOpencodeSessionId(REAL_SESSION), true)
  assert.equal(isOpencodeSessionId(LEGACY_UUID), false)
  assert.equal(isOpencodeSessionId('ses_'), false)
  assert.equal(isOpencodeSessionId('ses_short'), false)
  assert.equal(isOpencodeSessionId('SES_abc123def456'), false)
  assert.equal(isOpencodeSessionId(null), false)
  assert.equal(isOpencodeSessionId(undefined), false)
  assert.equal(isOpencodeSessionId(''), false)
})

test('the first task of a project runs without --session', () => {
  for (const sessionId of [null, undefined, '', LEGACY_UUID]) {
    const args = buildOpencodeArgs({ prompt: 'p', sessionId, mode: 'write' })
    assert.equal(args.includes('--session'), false, `${String(sessionId)} must not become --session`)
    assert.deepEqual(args, ['run', '--auto', '--format', 'json', 'p'])
  }
})

test('a captured ses_ id continues the same session', () => {
  const args = buildOpencodeArgs({ prompt: 'p', sessionId: REAL_SESSION, mode: 'write' })
  assert.deepEqual(args, ['run', '--session', REAL_SESSION, '--auto', '--format', 'json', 'p'])
})

test('the session id is persisted from a real event stream', () => {
  const events = parseAgentEvents(`${REAL_ERROR_LINE}\n`)
  assert.equal(events.sessionId, REAL_SESSION)
  assert.deepEqual(events.errors, ['The requested model is not supported.'])
})

test('the id is found among several events, including non-JSON noise', () => {
  const stdout = [
    '> plan · claude-sonnet-4.6',
    '{"type":"session.created","sessionID":"ses_abcdef123456"}',
    'not json at all',
    '{"type":"text","text":"تم" ,"sessionID":"ses_abcdef123456"}',
  ].join('\n')
  const events = parseAgentEvents(stdout)
  assert.equal(events.sessionId, 'ses_abcdef123456')
  assert.equal(events.text, 'تم')
  assert.deepEqual(events.errors, [])
})

test('a legacy UUID in the stream is not mistaken for a session', () => {
  const events = parseAgentEvents(`{"type":"step","sessionID":"${LEGACY_UUID}"}`)
  assert.equal(events.sessionId, null)
})

test('broken JSON and unknown shapes yield nothing instead of guesses', () => {
  assert.deepEqual(parseAgentEvents(''), { sessionId: null, errors: [], text: '' })
  assert.deepEqual(parseAgentEvents(null), { sessionId: null, errors: [], text: '' })
  assert.deepEqual(parseAgentEvents('{"broken": '), { sessionId: null, errors: [], text: '' })
  assert.deepEqual(parseAgentEvents('[1,2,3]'), { sessionId: null, errors: [], text: '' })
  assert.deepEqual(parseAgentEvents('{"type":"step","part":{"unknown":true}}'), {
    sessionId: null,
    errors: [],
    text: '',
  })
})

test('a JSON error event marks the task failed even when the exit code is 0', () => {
  const events = parseAgentEvents(`${REAL_ERROR_LINE}\n`)
  const result = classifyAgentResult({ exitCode: 0, stdout: REAL_ERROR_LINE, stderr: '', eventErrors: events.errors })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /requested model is not supported/)
})

test('a clean stream with a session is a completed run', () => {
  const stdout = `{"type":"text","sessionID":"${REAL_SESSION}","text":"تم التعديل"}`
  const events = parseAgentEvents(stdout)
  const result = classifyAgentResult({ exitCode: 0, stdout, stderr: '', eventErrors: events.errors })
  assert.deepEqual(result, { ok: true })
  assert.equal(events.sessionId, REAL_SESSION)
  assert.equal(events.text, 'تم التعديل')
})

test('an error message without details still fails with a readable reason', () => {
  const events = parseAgentEvents('{"type":"error","sessionID":"ses_abcdef123456"}')
  assert.deepEqual(events.errors, ['أبلغ الوكيل عن خطأ دون تفاصيل.'])
  const result = classifyAgentResult({ exitCode: 1, stdout: '', stderr: '', eventErrors: events.errors })
  assert.equal(result.ok, false)
})

test('both session-id checks agree on every shape', () => {
  for (const value of [REAL_SESSION, LEGACY_UUID, 'ses_', 'ses_short', 'SES_abc123def456', '', null, undefined]) {
    assert.equal(isSessionId(value), isOpencodeSessionId(value), `disagreement on ${String(value)}`)
  }
})
