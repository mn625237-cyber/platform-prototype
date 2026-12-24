import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  classifyCommandLookupError,
  decideRunAction,
  type CommandRead,
  type SandboxRead,
} from '../api/_lib/run-observation.ts'
import { decideTerminalWrite, type LifecycleFacts } from '../api/_lib/task-transitions.ts'
import { claimUnconfirmedNotice } from '../api/_lib/task-notice.ts'

const poll = readFileSync(new URL('../api/_lib/routes/tasks-id.ts', import.meta.url), 'utf8')
const create = readFileSync(new URL('../api/_lib/routes/tasks.ts', import.meta.url), 'utf8')

function facts(overrides: Partial<LifecycleFacts> = {}): LifecycleFacts {
  return {
    status: 'running',
    launchId: 'launch-1',
    launchPhase: 'executed',
    stopEpoch: 0,
    stopAttemptToken: null,
    stopAttemptOutcome: null,
    stopAttempts: 0,
    cancelExhausted: false,
    commandId: 'cmd-1',
    ...overrides,
  }
}

test('a run is only closed when the exec is provably over', () => {
  const cases: Array<{ command: CommandRead; sandbox: SandboxRead; timeout: boolean; expected: string }> = [
    { command: 'exited', sandbox: 'up', timeout: false, expected: 'settle' },
    { command: 'running', sandbox: 'up', timeout: false, expected: 'wait' },
    { command: 'running', sandbox: 'up', timeout: true, expected: 'notice' },
    { command: 'absent', sandbox: 'up', timeout: false, expected: 'fail' },
    { command: 'absent', sandbox: 'down', timeout: true, expected: 'fail' },
    { command: 'unknown', sandbox: 'down', timeout: false, expected: 'fail' },
    { command: 'unknown', sandbox: 'up', timeout: false, expected: 'notice' },
    { command: 'unknown', sandbox: 'unknown', timeout: true, expected: 'notice' },
  ]
  for (const c of cases) {
    const action = decideRunAction({ command: c.command, sandbox: c.sandbox, timeoutExpired: c.timeout })
    assert.equal(action.kind, c.expected, `${c.command}/${c.sandbox}/${c.timeout}`)
  }
})

test('a vanished command is a failure proof, an unknown one is not', () => {
  const gone = decideRunAction({ command: 'absent', sandbox: 'up', timeoutExpired: false })
  assert.deepEqual(gone, { kind: 'fail', proof: 'command_gone', reason: 'command-record-gone' })
  const down = decideRunAction({ command: 'unknown', sandbox: 'down', timeoutExpired: false })
  assert.deepEqual(down, { kind: 'fail', proof: 'sandbox_down', reason: 'sandbox-down' })
  const stuck = decideRunAction({ command: 'unknown', sandbox: 'up', timeoutExpired: true })
  assert.deepEqual(stuck, { kind: 'notice', reason: 'command_unknown' })
})

test('only an authoritative "no such command" counts as absence', () => {
  assert.equal(classifyCommandLookupError(Object.assign(new Error('nope'), { status: 404 })), 'absent')
  assert.equal(classifyCommandLookupError(Object.assign(new Error('nope'), { statusCode: 404 })), 'absent')
  assert.equal(classifyCommandLookupError(new Error('Command not found')), 'absent')
  assert.equal(classifyCommandLookupError(new Error('command does not exist')), 'absent')
  // The reported failure mode: the agent's own error, or a transport problem.
  assert.equal(classifyCommandLookupError(new Error('UnknownError: Unexpected server error')), 'unknown')
  assert.equal(classifyCommandLookupError(new Error('fetch failed')), 'unknown')
  assert.equal(classifyCommandLookupError(Object.assign(new Error('boom'), { status: 500 })), 'unknown')
  assert.equal(classifyCommandLookupError(null), 'unknown')
})

test('command_gone fails a running row and can never complete or cancel one', () => {
  const proof = { kind: 'command_gone' as const, launchId: 'launch-1', commandId: 'cmd-1' }
  assert.equal(decideTerminalWrite({ target: 'failed', facts: facts(), proof }).ok, true)
  for (const target of ['completed', 'cancelled'] as const) {
    const decision = decideTerminalWrite({ target, facts: facts(), proof })
    assert.deepEqual(decision, { ok: false, reason: 'gone-proof-is-failure-only' })
  }
})

test('command_gone is bound to the row it was observed for', () => {
  const proof = { kind: 'command_gone' as const, launchId: 'launch-1', commandId: 'cmd-1' }
  assert.equal(
    decideTerminalWrite({ target: 'failed', facts: facts({ status: 'cancelling' }), proof }).ok,
    false,
  )
  assert.equal(
    decideTerminalWrite({ target: 'failed', facts: facts({ launchId: 'launch-2' }), proof }).ok,
    false,
  )
  assert.equal(
    decideTerminalWrite({ target: 'failed', facts: facts({ commandId: 'cmd-2' }), proof }).ok,
    false,
  )
  assert.equal(
    decideTerminalWrite({ target: 'failed', facts: facts({ launchPhase: 'intent' }), proof }).ok,
    false,
  )
  assert.equal(
    decideTerminalWrite({ target: 'failed', facts: facts({ commandId: null }), proof }).ok,
    false,
  )
})

test('a legacy row without a launch intent may still be closed by its command id', () => {
  const rows = facts({ launchId: null, launchPhase: 'none' })
  const proof = { kind: 'command_gone' as const, launchId: null, commandId: 'cmd-1' }
  assert.equal(decideTerminalWrite({ target: 'failed', facts: rows, proof }).ok, true)
})

test('the poll never leaves an unreadable run in silence', () => {
  // Both the timeout branch and the normal branch route through one rule.
  const uses = poll.match(/settleUnreadableRun\(/g) ?? []
  assert.ok(uses.length >= 3, 'timeout, unreadable record, and post-exit failures all report')
  assert.equal(poll.includes('/not found|does not exist/i.test(msg)'), false, 'the silent catch is gone')
  assert.ok(poll.includes('readExecRecord'), 'absence is classified, not guessed from a message')
  // The helper may only ever fail a row, never complete or cancel it.
  const helper = poll.slice(poll.indexOf('async function settleUnreadableRun'), poll.indexOf('async function recoverCancellingTask'))
  assert.ok(helper.includes("target: 'failed'"))
  assert.equal(helper.includes("target: 'completed'"), false)
  assert.equal(helper.includes("target: 'cancelled'"), false)
})

test('the create path tells the user when the run dies after launch', () => {
  const failure = create.slice(create.indexOf('} catch (e) {'), create.indexOf("return serverError("))
  assert.ok(failure.includes('addMessage'), 'the transcript must not stay empty')
  assert.ok(failure.includes("role: 'system'"))
})

// --- notice atomicity -------------------------------------------------------

/**
 * A fake connection that enforces the predicate the real UPDATE relies on:
 * a row is returned only while `checkpoint->>'stopUnconfirmed'` is not 'true'.
 * Two concurrent polls therefore cannot both be told they were first.
 */
function fakeTasksSql(initial: Record<string, unknown> = {}, status = 'running') {
  let checkpoint = { ...initial }
  const queries: string[] = []
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?')
    queries.push(text)
    if (status !== 'running') return Promise.resolve([])
    if (text.includes("IS DISTINCT FROM 'true'") && checkpoint.stopUnconfirmed === 'true') return Promise.resolve([])
    const patch = JSON.parse(String(values[1])) as Record<string, unknown>
    checkpoint = { ...checkpoint, ...patch }
    // The stored JSON text is what the real predicate compares against.
    if (patch.stopUnconfirmed === true) checkpoint.stopUnconfirmed = 'true'
    return Promise.resolve([{ id: 'task-1' }])
  }
  return { tag, queries, state: () => checkpoint }
}

test('concurrent polls post the unconfirmed notice exactly once', async () => {
  const fake = fakeTasksSql()
  const results = await Promise.all([
    claimUnconfirmedNotice(fake.tag, { taskId: 't1', errorMessage: 'x', checkpoint: {} }),
    claimUnconfirmedNotice(fake.tag, { taskId: 't1', errorMessage: 'x', checkpoint: {} }),
  ])
  assert.equal(results.filter(Boolean).length, 1, 'only one caller may speak')
  const messages = results.filter(Boolean).length
  assert.equal(messages, 1)
})

test('a repeated poll never resets the flag and never speaks again', async () => {
  const fake = fakeTasksSql({ stopUnconfirmed: 'true' })
  assert.equal(await claimUnconfirmedNotice(fake.tag, { taskId: 't1', errorMessage: 'x', checkpoint: {} }), false)
  assert.equal(await claimUnconfirmedNotice(fake.tag, { taskId: 't1', errorMessage: 'x', checkpoint: {} }), false)
})

test('the notice predicate is part of the UPDATE, not a prior read', () => {
  const tasks = readFileSync(new URL('../api/_lib/task-notice.ts', import.meta.url), 'utf8')
  const fn = tasks.slice(tasks.indexOf('export async function claimUnconfirmedNotice'))
  const sql = fn.slice(0, fn.indexOf('return rows.length > 0'))
  assert.match(sql, /WHERE id = \$\{params\.taskId\}/)
  assert.match(sql, /AND status = 'running'/)
  assert.match(sql, /\(checkpoint->>'stopUnconfirmed'\) IS DISTINCT FROM 'true'/)
  assert.match(sql, /RETURNING id/)
  assert.doesNotMatch(sql, /::boolean/, 'a legacy value must never abort the statement')
})

// --- command_gone is the only proof this path may create --------------------

test('only an authoritative 404 can create command_gone', () => {
  const absent = [
    Object.assign(new Error('Command not found'), { status: 404 }),
    Object.assign(new Error('nope'), { statusCode: 404 }),
  ]
  for (const error of absent) {
    assert.equal(classifyCommandLookupError(error), 'absent')
    assert.equal(decideRunAction({ command: 'absent', sandbox: 'up', timeoutExpired: false }).kind, 'fail')
  }
})

test('500, server errors, fetch failures and timeouts never create command_gone', () => {
  const unreadable = [
    Object.assign(new Error('Unexpected server error'), { status: 500 }),
    // A 500 body that quotes "not found" is still a server error.
    Object.assign(new Error('Command not found in upstream'), { status: 500 }),
    Object.assign(new Error('UnknownError: Unexpected server error'), {}),
    new Error('fetch failed'),
    new Error('request timed out'),
    new Error('Command not found') as Error & { timeout?: boolean },
  ]
  unreadable[5].message = 'timeout while resolving command: not found'
  for (const error of unreadable) {
    assert.equal(classifyCommandLookupError(error), 'unknown', error.message)
    const action = decideRunAction({
      command: classifyCommandLookupError(error) === 'absent' ? 'absent' : 'unknown',
      sandbox: 'up',
      timeoutExpired: true,
    })
    assert.notEqual(action.kind, 'fail', `${error.message} must never fail the row`)
  }
})

test('a missing command id can never be an absence proof', () => {
  const action = decideRunAction({ command: 'unknown', sandbox: 'unknown', timeoutExpired: false })
  assert.equal(action.kind, 'notice')
  const transitions = readFileSync(new URL('../api/_lib/task-transitions.ts', import.meta.url), 'utf8')
  const gone = transitions.slice(transitions.indexOf("case 'command_gone'"))
  assert.match(gone.slice(0, 900), /facts\.commandId === null \|\| facts\.commandId !== proof\.commandId/)
})

test('a cancel that won the row first keeps the poll from writing a notice', async () => {
  // The poll announces an unconfirmed run only while the row is still running;
  // once a cancel moved it to `cancelling`, the poll must stay out of the way.
  for (const status of ['cancelling', 'cancelled', 'completed', 'failed']) {
    const fake = fakeTasksSql({}, status)
    assert.equal(
      await claimUnconfirmedNotice(fake.tag, { taskId: 't1', errorMessage: 'x', checkpoint: {} }),
      false,
      status,
    )
  }
})
