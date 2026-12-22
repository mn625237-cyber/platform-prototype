import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyAgentResult } from '../api/_lib/agent-result.ts'

test('a clean exit with no error line is a completed run', () => {
  assert.deepEqual(classifyAgentResult({ exitCode: 0, stdout: 'تم التعديل\n', stderr: '' }), { ok: true })
})

test('a non-zero exit is reported with its code', () => {
  const result = classifyAgentResult({ exitCode: 1, stdout: '', stderr: '' })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /1/)
})

test('a missing exit code is never treated as success', () => {
  const result = classifyAgentResult({ exitCode: null, stdout: 'x', stderr: '' })
  assert.equal(result.ok, false)
})

// Observed with the real CLI: an unsupported model prints an error and exits 0.
test('exit 0 with an Error line is a failure, not a silent success', () => {
  const result = classifyAgentResult({
    exitCode: 0,
    stdout: '\n> plan · claude-sonnet-4.6\n\nError: The requested model is not supported.\n',
    stderr: '',
  })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /requested model is not supported/)
})

test('errors on stderr are detected too', () => {
  const result = classifyAgentResult({ exitCode: 0, stdout: '', stderr: 'Error: invalid x-api-key\n' })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /invalid x-api-key/)
})

test('long error messages are truncated', () => {
  const result = classifyAgentResult({ exitCode: 0, stdout: `Error: ${'x'.repeat(500)}`, stderr: '' })
  assert.equal(result.ok, false)
  assert.ok((result.ok === false ? result.reason : '').length < 340)
})
