import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const probe = read('../api/_lib/sandbox-probe.ts')
const cancel = read('../api/tasks/[id]/cancel.ts')
const poll = read('../api/tasks/[id]/index.ts')
const tasks = read('../api/_lib/tasks.ts')
const migration = read('../migrations/003_cancelling_state.sql')
const guard = read('../api/_lib/task-guard.ts')
const sandbox = read('../api/_lib/sandbox.ts')
const sequence = read('../api/_lib/task-stop-sequence.ts')

test('group signals are only reachable after ownership is proven', () => {
  const evidenceIndex = sequence.indexOf('const evidence = await steps.evidence()')
  const decisionIndex = sequence.indexOf('const decision: StopDecision | null')
  const gateIndex = sequence.indexOf('if (!proven || !steps.hasPidFile)')
  const termIndex = sequence.indexOf("steps.signal('TERM')")
  const killIndex = sequence.indexOf("steps.signal('KILL')")
  assert.ok(evidenceIndex > 0 && decisionIndex > evidenceIndex, 'evidence is collected first')
  assert.ok(gateIndex > decisionIndex, 'the decision gates the signals')
  assert.ok(termIndex > gateIndex, 'TERM is after the gate')
  assert.ok(killIndex > termIndex, 'KILL escalates after TERM')
  assert.match(
    sequence,
    /if \(!recheck \|\| steps\.decide\(recheck\)\.kind !== 'owned'\)/,
    'KILL re-proves ownership right before firing',
  )
  // The sandbox probe must not keep a private path to the signals.
  assert.equal(
    /sendSignal\([^)]*'TERM'\)/.test(probe.slice(probe.indexOf('export async function attemptStop'))),
    false,
    'attemptStop delegates the ordering instead of signalling itself',
  )
  assert.match(probe, /runStopSequence\(\{/)
})

test('the command-scoped kill is separate from the group signal', () => {
  const killScoped = probe.indexOf('async function killCommandScoped')
  assert.ok(killScoped > 0, 'the scoped kill is its own helper')
  assert.match(probe, /sandbox\.getCommand\(commandId\)/, 'it targets one exec id')
  const sequenceKill = sequence.indexOf('const commandKilled = await steps.killCommand()')
  const termIndex = sequence.indexOf("steps.signal('TERM')")
  assert.ok(sequenceKill > 0 && sequenceKill < termIndex, 'the scoped kill happens before any group signal')
})

test('a cancelled row may only be written through a proof', () => {
  const targets = [...cancel.matchAll(/target: 'cancelled'/g)]
  assert.ok(targets.length >= 1)
  assert.equal(
    /updateTaskStatus\(\{[^}]*status: 'cancelled'/.test(cancel),
    false,
    'the route never writes cancelled directly',
  )
  assert.match(cancel, /proof: \{ kind: 'never_launched' \}/)
  assert.match(cancel, /proof: \{ kind: 'sandbox_down' \}/)
  assert.match(cancel, /kind: 'cancel_exited'/)
  assert.match(cancel, /kind: 'signal_verified'/)
})

test('the poll owns cancelling and never finalizes it as success or failure', () => {
  const start = poll.indexOf("if (status === 'cancelling')")
  assert.ok(start > 0, 'the poll handles cancelling')
  const block = poll.slice(start, poll.indexOf("// No path may answer with a status the row no longer has", start))
  assert.equal(/target: 'completed'/.test(block), false)
  assert.equal(/target: 'failed'/.test(block), false)
  assert.match(block, /recoverCancellingTask/)
  const helper = poll.slice(poll.indexOf('async function recoverCancellingTask'))
  const helperBody = helper.slice(0, helper.indexOf('export async function GET'))
  assert.equal(/target: 'failed'/.test(helperBody), false, 'recovery may not fail the task')
})

test('the stop attempt is claimed atomically and bounded', () => {
  assert.match(tasks, /status = 'cancelling'/)
  assert.match(tasks, /'stopEpoch', COALESCE\(NULLIF\(checkpoint->>'stopEpoch', ''\)::int, 0\) \+ 1/)
  assert.match(tasks, /'stopAttemptToken', \$\{token\}/)
  assert.match(tasks, /'stopAttempts', COALESCE\(NULLIF\(checkpoint->>'stopAttempts', ''\)::int, 0\) \+ 1/)
  assert.match(tasks, /AND status IN \('queued', 'running', 'cancelling'\)/)
  assert.match(tasks, /COALESCE\(checkpoint->>'stopAttemptToken', ''\) = ''/)
  assert.match(
    tasks,
    /COALESCE\(checkpoint->>'stopAttemptOutcome', ''\) = 'still_running'/,
    'a retry needs positive still-running evidence',
  )
  assert.match(tasks, /COALESCE\(NULLIF\(checkpoint->>'stopAttempts', ''\)::int, 0\) < \$\{params\.maxAttempts\}/)
})

test('cancelling is refused while the index would not reserve it', () => {
  assert.match(tasks, /pg_get_indexdef\(to_regclass\('public\.uniq_tasks_active_project'\)\)/)
  assert.match(tasks, /def\.includes\('cancelling'\)/)
  assert.match(tasks, /return \{ ok: false, reason: 'unsupported' \}/)
  assert.match(cancel, /isCheckViolation/)
  assert.match(cancel, /'23514'/)
})

test('the sandbox carries the launch marker into the agent environment', () => {
  assert.match(sandbox, /PB_LAUNCH_ID: opts\.launchId/)
  assert.match(sandbox, /opts\?: \{[^}]*launchId\?: string/)
})

test('migration 003 widens the CHECK and keeps the lock over cancelling', () => {
  assert.match(migration, /CHECK \(status IN \('queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled'\)\)/)
  assert.match(
    migration,
    /CREATE UNIQUE INDEX uniq_tasks_active_project\s+ON tasks \(project_id\)\s+WHERE status IN \('queued', 'running', 'cancelling'\)/,
  )
  assert.match(migration, /DROP INDEX IF EXISTS uniq_tasks_active_project/)
  assert.equal(/^\s*(UPDATE|DELETE|INSERT)\s+tasks/im.test(migration), false, 'the migration never touches rows')
  assert.equal(/CREATE INDEX CONCURRENTLY/i.test(migration), false, 'CONCURRENTLY cannot run in a transaction block')
  assert.match(migration, /RAISE EXCEPTION/, 'a missing constraint fails loudly')
  assert.match(migration, /pg_get_indexdef/)
})

test('the create-path failure cannot fail a row that is being cancelled', () => {
  const start = guard.indexOf('async markFailed(taskId, reason)')
  const body = guard.slice(start, start + 1200)
  assert.match(body, /AND status = 'queued'/)
  assert.match(body, /COALESCE\(checkpoint->>'launchPhase', 'none'\) = 'none'/)
  assert.equal(/status = ANY/.test(body), false, 'no cancelled rows are swept in')
})
