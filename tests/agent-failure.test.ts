import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { buildRunFailure } from '../api/_lib/agent-diagnostics.ts'
import { classifyAgentResult } from '../api/_lib/agent-result.ts'
import { redactSecrets } from '../api/_lib/redact.ts'
import { runExitProof } from '../api/_lib/run-exit.ts'

const poll = readFileSync(new URL('../api/_lib/routes/tasks-id.ts', import.meta.url), 'utf8')
const SECRET = 'or-v1-9f8e7d6c5b4a39281706'
const redact = (text: string) => redactSecrets(text, [SECRET])

test('exit code 1 is recorded and answered, not left silent', () => {
  const reason = classifyAgentResult({ exitCode: 1, stdout: '', stderr: '' })
  assert.equal(reason.ok, false)
  const failure = buildRunFailure({
    reason: reason.ok ? '' : reason.reason,
    exitCode: 1,
    stdout: '',
    stderr: 'Error: provider unreachable\n',
    redact,
  })
  assert.match(failure.errorMessage, /رمز خروج 1/)
  assert.equal(failure.diagnostics.exitCode, 1)
  assert.match(failure.assistantText, /تعذّر إكمال المهمة/)
  assert.match(failure.assistantText, /provider unreachable/)
})

test('the assistant reply is never empty, even with no output at all', () => {
  const failure = buildRunFailure({ reason: 'انتهى الوكيل برمز خروج 1.', exitCode: 1, redact })
  assert.ok(failure.assistantText.trim().length > 0)
  assert.match(failure.assistantText, /رمز خروج 1/)
  assert.equal(failure.diagnostics.stderrTail, '')
  assert.deepEqual(failure.diagnostics.eventErrors, [])
})

test('stderr is kept but every credential in it is redacted', () => {
  const failure = buildRunFailure({
    reason: 'انتهى الوكيل برمز خروج 1.',
    exitCode: 1,
    stderr: `auth failed for ${SECRET} and sk-live-abcdef123456\nSee https://gateway.test/v1?key=${SECRET}`,
    stdout: `stdout echoes ${SECRET}`,
    redact,
  })
  const everything = `${failure.assistantText}\n${failure.diagnostics.stderrTail}\n${failure.diagnostics.stdoutTail}`
  assert.doesNotMatch(everything, new RegExp(SECRET))
  assert.doesNotMatch(everything, /sk-live-abcdef123456/)
  assert.match(everything, /\[redacted\]/)
  assert.match(failure.diagnostics.stderrTail, /auth failed/)
})

test('a provider failure event reaches the user verbatim once redacted', () => {
  const failure = buildRunFailure({
    reason: 'انتهى الوكيل برمز خروج 1.',
    exitCode: 1,
    eventErrors: [`provider 429 for key ${SECRET}`, '', 'second error'],
    redact,
  })
  assert.equal(failure.diagnostics.eventErrors.length, 2)
  assert.match(failure.assistantText, /أبلغ الوكيل عن:/)
  assert.match(failure.assistantText, /provider 429/)
  assert.doesNotMatch(failure.assistantText, new RegExp(SECRET))
})

test('diagnostics keep the end of a long log and stay small', () => {
  const stderr = `${'x'.repeat(5000)}REAL-REASON-AT-END`
  const failure = buildRunFailure({ reason: 'boom', exitCode: 1, stderr, redact })
  assert.ok(failure.diagnostics.stderrTail.length <= 800)
  assert.match(failure.diagnostics.stderrTail, /REAL-REASON-AT-END/)
})

test('a run whose exec is over cannot stay running without an exit code', () => {
  // The sandbox says the command is finished but reports no exit code: the old
  // gate refused the proof and the row stayed `running` forever.
  const verdict = classifyAgentResult({ exitCode: null, stdout: '', stderr: '' })
  assert.equal(verdict.ok, false)
  assert.deepEqual(runExitProof({ commandId: 'cmd-1', launchId: 'l-1', exitCode: null, running: false }), {
    kind: 'command_exited',
    launchId: 'l-1',
    commandId: 'cmd-1',
  })
})

test('the exit proof is bound to the command it was read from', () => {
  assert.equal(runExitProof({ commandId: null, exitCode: 1, running: false }), null)
  assert.equal(runExitProof({ commandId: 'cmd-1', exitCode: null, running: true }), null)
  assert.equal(runExitProof({ commandId: 'cmd-1', exitCode: null }), null)
  assert.deepEqual(runExitProof({ commandId: 'cmd-1', exitCode: 1, running: true }), {
    kind: 'command_exited',
    launchId: null,
    commandId: 'cmd-1',
  })
})

test('the poll answers a failed run with an assistant message and diagnostics', () => {
  const branch = poll.slice(
    poll.indexOf('const failure = buildRunFailure({'),
    poll.indexOf("if (status === 'cancelling')"),
  )
  assert.match(branch, /role: 'assistant'/)
  assert.match(branch, /checkpointPatch: \{ diagnostics: failure\.diagnostics \}/)
  assert.match(branch, /redact: redactDiagnostic/)
  // The agent's own words are preserved, not just its exit code.
  assert.match(branch, /agentText: events\.text/)
  assert.match(branch, /eventErrors: events\.errors/)
  // Nothing may echo the raw stream into storage any more.
  assert.doesNotMatch(poll, /cmdStatus\.stderr\.slice\(0, 1000\)/)
})

test('a failure that loses the row still tells the user once', () => {
  const branch = poll.slice(
    poll.indexOf('const failure = buildRunFailure({'),
    poll.indexOf("if (status === 'cancelling')"),
  )
  assert.match(branch, /if \(lost\?\.status === 'running'\) \{/)
  assert.match(branch, /markRunUnconfirmed\(\{ taskId, errorMessage, checkpoint \}\)/)
  assert.match(branch, /if \(first\) \{[\s\S]{0,220}role: 'assistant'/)
})
