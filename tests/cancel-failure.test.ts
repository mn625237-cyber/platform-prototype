import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parseCookieHeader } from '../api/_lib/auth.ts'
import {
  buildCancelFailure,
  classifyCancelError,
  scrubDiagnostic,
  signalMayHaveBeenSent,
  type CancelStage,
} from '../api/_lib/cancel-failure.ts'
import { MAX_STOP_ATTEMPTS, indexDefAllowsCancelling, planCancelStart } from '../api/_lib/task-cancel-flow.ts'

const cancelRoute = readFileSync(new URL('../api/_lib/routes/tasks-id-cancel.ts', import.meta.url), 'utf8')

const facts = (overrides: Record<string, unknown> = {}) => ({
  status: 'running',
  launchId: 'launch-1',
  launchPhase: 'executed',
  commandId: 'cmd-1',
  stopAttemptToken: null,
  stopAttemptOutcome: null,
  stopAttempts: 0,
  cancelExhausted: false,
  ...overrides,
})

test('the production row shape reaches the claim step, not a refusal', () => {
  assert.deepEqual(planCancelStart(facts()), { kind: 'claim' })
})

test('a second cancel during an open attempt is refused without a signal', () => {
  const step = planCancelStart(facts({ status: 'cancelling', stopAttemptToken: 'tok', stopAttemptOutcome: null }))
  assert.deepEqual(step, { kind: 'pending', reason: 'attempt_in_flight', retryable: true })
})

test('the attempt budget is exhausted the same way every time', () => {
  const step = planCancelStart(facts({ stopAttempts: MAX_STOP_ATTEMPTS }))
  assert.deepEqual(step, { kind: 'pending', reason: 'attempts_exhausted', retryable: false })
})

test('a database outage is retryable, never "already final"', () => {
  const failure = buildCancelFailure({ stage: 'read_task', error: new Error('DATABASE_URL is not configured') })
  assert.equal(failure.status, 503)
  assert.equal(failure.body.reason, 'cancel_unavailable')
  assert.equal(failure.log.kind, 'not_configured')
  assert.equal(failure.body.signalMayHaveBeenSent, false)
})

test('every failure before the stop sequence says no signal was sent', () => {
  const before: CancelStage[] = ['auth', 'read_task', 'read_facts', 'claim', 'sandbox_state']
  for (const stage of before) {
    const failure = buildCancelFailure({ stage, error: new Error('boom') })
    assert.equal(signalMayHaveBeenSent(stage), false, stage)
    assert.equal(failure.body.signalMayHaveBeenSent, false)
    assert.match(failure.body.error, /لم تُرسل أي إشارة إيقاف/)
  }
})

test('every failure after the stop sequence admits a signal may have been sent', () => {
  const after: CancelStage[] = ['stop', 'command_read', 'finalize', 'record']
  for (const stage of after) {
    const failure = buildCancelFailure({ stage, error: new Error('socket hang up') })
    assert.equal(failure.body.signalMayHaveBeenSent, true, stage)
    assert.doesNotMatch(failure.body.error, /لم تُرسل/)
  }
})

test('the client-visible message is short, Arabic and free of internals', () => {
  for (const stage of ['read_task', 'stop'] as CancelStage[]) {
    const failure = buildCancelFailure({
      stage,
      error: Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:5432'), { code: 'ECONNREFUSED' }),
    })
    const message = failure.body.error
    assert.ok(message.length <= 200)
    assert.doesNotMatch(message, /[A-Za-z]{3,}/)
    assert.doesNotMatch(message, /:\/\/|\/|\\|\n/)
  }
})

test('diagnostics never carry a connection string or a token', () => {
  const scrub = scrubDiagnostic(
    'failed postgresql://user:pass@host/db?sslmode=require while calling https://api.example.com/x with sk-live-abcdef123456 and ghp_abcdefghijklmnopqrst',
  )
  assert.doesNotMatch(scrub, /user:pass|host\/db|api\.example\.com|sk-live|ghp_/)
  assert.match(scrub, /\[redacted-url\]/)
})

test('the raw exception text never reaches the response body', () => {
  const failure = buildCancelFailure({ stage: 'read_facts', error: new Error('relation "tasks" does not exist') })
  assert.doesNotMatch(JSON.stringify(failure.body), /relation|does not exist/)
})

test('a driver error is classified as transport, not as a bad request', () => {
  assert.equal(classifyCancelError(Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' })).kind, 'transport')
  assert.equal(classifyCancelError(new Error('NeonDbError: query failed')).kind, 'transport')
  assert.equal(classifyCancelError(new Error('unexpected')).kind, 'unknown')
  assert.equal(classifyCancelError(null).kind, 'unknown')
})

test('an unreadable index probe is not reported as "migration missing"', () => {
  assert.equal(indexDefAllowsCancelling("CREATE UNIQUE INDEX ... WHERE (status = ANY (ARRAY['queued','running','cancelling']))"), true)
  assert.equal(indexDefAllowsCancelling("CREATE UNIQUE INDEX ... WHERE (status = ANY (ARRAY['queued','running']))"), false)
  assert.equal(indexDefAllowsCancelling(null), false)
  const tasks = readFileSync(new URL('../api/_lib/tasks.ts', import.meta.url), 'utf8')
  const probe = tasks.slice(tasks.indexOf('async function reservingIndex'), tasks.indexOf('export async function claimStopAttempt'))
  assert.match(probe, /return 'unknown'/, 'a failed query must not be answered as unsupported')
  assert.match(probe, /console\.error/, 'the outage must leave a diagnostic line')
})

test('the cancel handler logs a stage-tagged line and never returns a raw 500', () => {
  assert.match(cancelRoute, /let stage: CancelStage = 'read_task'/)
  for (const stage of ['read_facts', 'claim', 'sandbox_state', 'stop', 'command_read', 'finalize', 'record']) {
    assert.ok(cancelRoute.includes(`stage = '${stage}'`), `stage ${stage} must be tracked`)
  }
  assert.match(cancelRoute, /buildCancelFailure\(\{ stage, error: e \}\)/)
  assert.match(cancelRoute, /console\.error\(JSON\.stringify\(/)
  assert.doesNotMatch(cancelRoute, /serverError\(e instanceof Error \? e\.message/)
})

test('a malformed cookie value cannot turn every endpoint into a 500', () => {
  assert.deepEqual(parseCookieHeader('platform_session=%E0%A4%A; other=ok'), {
    platform_session: '%E0%A4%A',
    other: 'ok',
  })
  assert.deepEqual(parseCookieHeader('%zz=1'), { '%zz': '1' })
})
