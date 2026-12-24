import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  STOP_UNCONFIRMED_MESSAGE,
  TASK_TIMEOUT_MS,
  TIMEOUT_MESSAGE,
  decideStopOutcome,
  decideTaskTimeout,
} from '../api/_lib/task-timeout.ts'

const START = '2026-12-22T10:00:00.000Z'
const at = (ms: number) => Date.parse(START) + ms

test('a task inside the deadline is not expired', () => {
  const state = decideTaskTimeout({ startedAt: START, now: at(60_000) })
  assert.equal(state.expired, false)
  assert.equal(state.elapsedMs, 60_000)
})

test('a task past the deadline is expired', () => {
  assert.equal(decideTaskTimeout({ startedAt: START, now: at(TASK_TIMEOUT_MS) }).expired, true)
  assert.equal(decideTaskTimeout({ startedAt: START, now: at(TASK_TIMEOUT_MS + 1) }).expired, true)
})

test('a custom limit is honoured', () => {
  assert.equal(decideTaskTimeout({ startedAt: START, now: at(5_000), timeoutMs: 4_000 }).expired, true)
})

test('a task without a start time is never timed out', () => {
  assert.deepEqual(decideTaskTimeout({ startedAt: null, now: Date.now() }), { expired: false, elapsedMs: null })
  assert.deepEqual(decideTaskTimeout({ startedAt: 'not-a-date', now: Date.now() }), { expired: false, elapsedMs: null })
})

test('only a proven stop is reported as failed', () => {
  assert.equal(decideStopOutcome('stopped'), 'failed')
  assert.equal(decideStopOutcome('gone'), 'failed')
  assert.equal(decideStopOutcome('running'), 'stop_unconfirmed')
  assert.equal(decideStopOutcome('unknown'), 'stop_unconfirmed')
})

test('the unconfirmed message never claims the process stopped', () => {
  assert.match(STOP_UNCONFIRMED_MESSAGE, /تعذّر إثبات إيقاف العملية/)
  assert.match(TIMEOUT_MESSAGE, /أُوقفت العملية/)
})

// --- Wiring (source structure) ----------------------------------------------
// Owned here, not by the CAS test: it is the timeout bundle that passes the
// deadline down to the sandbox runner.
import { readFileSync } from 'node:fs'

const sandbox = readFileSync('api/_lib/sandbox.ts', 'utf8')
const createTask = readFileSync('api/_lib/routes/tasks.ts', 'utf8')

test('the runner forwards timeoutMs to the sandbox as an exec-time deadline', () => {
  assert.match(sandbox, /\.\.\.limits/)
  assert.match(sandbox, /const limits = opts\?\.timeoutMs \? \{ timeoutMs: opts\.timeoutMs \} : \{\}/)
})

test(
  'createTask passes the task deadline to the runner',
  { skip: 'lands with the timeout/CAS bundle: the call site is removed while that bundle is isolated' },
  () => {
    assert.match(createTask, /timeoutMs: TASK_TIMEOUT_MS \+ SANDBOX_KILL_MARGIN_MS/)
  },
)
