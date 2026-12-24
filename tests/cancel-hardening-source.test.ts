import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const probe = read('../api/_lib/sandbox-probe.ts')
const cancel = read('../api/_lib/routes/tasks-id-cancel.ts')
const poll = read('../api/_lib/routes/tasks-id.ts')
const tasks = read('../api/_lib/tasks.ts')
const flow = read('../api/_lib/task-cancel-flow.ts')
const migration = read('../migrations/003_cancelling_state.sql')
const guard = read('../api/_lib/task-guard.ts')
const sandbox = read('../api/_lib/sandbox.ts')
const sequence = read('../api/_lib/task-stop-sequence.ts')
const scripts = read('../api/_lib/agent-process-scripts.ts')

test('group signals are only reachable after ownership is proven', () => {
  const evidenceIndex = sequence.indexOf('const evidence = (await steps.evidence()) as E | null')
  const decisionIndex = sequence.indexOf('const decision: StopDecision | null')
  const gateIndex = sequence.indexOf('if (!proven || evidence === null || !steps.hasPidFile)')
  const termIndex = sequence.indexOf("steps.signal('TERM'")
  const killIndex = sequence.indexOf("steps.signal('KILL'")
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
  const termIndex = sequence.indexOf("steps.signal('TERM'")
  assert.ok(sequenceKill > 0 && sequenceKill < termIndex, 'the scoped kill happens before any group signal')
})

test('the group signal is pinned to the proven pgid and re-verified first', () => {
  // The command carries the pgid proven above, never a fresh pid-file read.
  assert.match(sequence, /steps\.signal\('TERM', pinned\)/)
  assert.match(sequence, /steps\.signal\('KILL', pinned\)/)
  // Ownership is proven again immediately before TERM, and the group id must match.
  const preTerm = sequence.indexOf('const preTerm = (await steps.evidence()) as E | null')
  const term = sequence.indexOf("steps.signal('TERM'")
  assert.ok(preTerm > 0 && preTerm < term, 'a fresh proof precedes the TERM')
  assert.match(sequence, /if \(steps\.groupOf\(preTerm\) !== pinned\)/)
  // The shell script refuses a pid file that no longer names the pinned group.
  assert.match(scripts, /expected=\$\{pinned\}/)
  assert.match(scripts, /if \[ "\$pgid" != "\$expected" \]; then/)
  assert.match(scripts, /echo "RESULT=refused"/)
  assert.match(probe, /buildAgentSignalScript\(pidFile, signal, expectedPgid\)/)
})

test('a partial member picture is never used for ownership', () => {
  // Any member whose /proc line cannot be parsed invalidates the probe.
  assert.match(scripts, /if \(!stat\) return probe/)
  assert.match(scripts, /if \(built\.some\(\(member\) => !member\.markerReadable\)\) return probe/)
  assert.match(scripts, /probe\.members = built/)
  // comm is stripped at the last ")" only.
  assert.match(scripts, /const close = raw\.lastIndexOf\('\) '\)/)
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
  assert.match(flow, /def\.includes\('cancelling'\)/)
  assert.match(tasks, /indexDefAllowsCancelling/)
  assert.match(tasks, /return \{ ok: false, reason: 'unsupported' \}/)
  // A probe that failed is an outage, not a missing migration: it must not be
  // answered with the migration wording, and no signal may be sent.
  assert.match(tasks, /return \{ ok: false, reason: 'state_unverified' \}/)
  assert.match(cancel, /isCheckViolation/)
  assert.match(cancel, /'23514'/)
})

test('the sandbox carries the launch marker into the agent environment', () => {
  assert.match(sandbox, /PB_LAUNCH_ID: opts\.launchId/)
  assert.match(sandbox, /opts\?: \{[^}]*launchId\?: string/)
})

test('migration 003 widens the CHECK and keeps the lock over cancelling', () => {
  // The CHECK is re-created through format(), so quotes are doubled in the source.
  assert.match(migration, /ALTER TABLE tasks ADD CONSTRAINT %I CHECK \(status IN /)
  for (const value of ['queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled']) {
    assert.match(migration, new RegExp(`''${value}''`), `the CHECK must list ${value}`)
  }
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

test('migration 003 owns exactly one explicit transaction', () => {
  const begin = migration.split('\n').filter((line) => line.trim() === 'BEGIN;')
  const commit = migration.split('\n').filter((line) => line.trim() === 'COMMIT;')
  assert.equal(begin.length, 1, 'exactly one BEGIN; at statement level')
  assert.equal(commit.length, 1, 'exactly one COMMIT;')
  for (const forbidden of ['ROLLBACK;', 'START TRANSACTION', 'SAVEPOINT']) {
    assert.equal(migration.includes(forbidden), false, `${forbidden} would break the single transaction`)
  }
  const drop = migration.indexOf('DROP INDEX IF EXISTS uniq_tasks_active_project;')
  const create = migration.indexOf('CREATE UNIQUE INDEX uniq_tasks_active_project')
  const beginAt = migration.indexOf('\nBEGIN;')
  const commitAt = migration.indexOf('\nCOMMIT;')
  assert.ok(beginAt < drop && drop < create && create < commitAt, 'drop and create live inside the transaction')
})

test('no migration runner wraps the files in a nested transaction', () => {
  const pkg = JSON.parse(read('../package.json')) as { scripts?: Record<string, string> }
  const scripts = Object.entries(pkg.scripts ?? {})
  assert.equal(
    scripts.some(([name, command]) => /migrat/i.test(name) || /migrat/i.test(command)),
    false,
    'package.json must not define a runner; the file owns its transaction',
  )
  // Nothing in the deployed code reads the migrations directory.
  const offenders: string[] = []
  const walk = (dir: URL) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, dir)
      if (entry.isDirectory()) walk(child)
      else if (/\.(ts|mjs|js)$/.test(entry.name) && readFileSync(child, 'utf8').includes('migrations/')) {
        offenders.push(child.pathname)
      }
    }
  }
  walk(new URL('../api/', import.meta.url))
  if (readFileSync(new URL('../server.mjs', import.meta.url), 'utf8').includes('migrations/')) {
    offenders.push('server.mjs')
  }
  assert.deepEqual(offenders, [], 'no runtime path may apply migrations')
})

test('migration 003 drops only the CHECK constraint on tasks.status', () => {
  // Identified by column attnum, never as "the first CHECK on tasks".
  assert.match(migration, /attname = 'status' AND NOT attisdropped/)
  assert.match(migration, /c\.conkey = ARRAY\[status_attnum\]/)
  assert.match(migration, /c\.contype = 'c'/)
  assert.equal(/LIMIT 1/.test(migration), false, 'no arbitrary first-match pick')
  // Missing or ambiguous constraints abort the migration with a clear message.
  assert.match(migration, /no CHECK constraint on tasks\(status\) found; refusing to migrate/)
  assert.match(migration, /ambiguous CHECK constraints on tasks\(status\)/)
  assert.match(migration, /unexpected definition/)
  // The new constraint reuses the original name, and only that one is dropped.
  assert.match(migration, /EXECUTE format\('ALTER TABLE tasks DROP CONSTRAINT %I', chosen_name\)/)
  assert.equal(
    (migration.match(/DROP CONSTRAINT/g) ?? []).length,
    1,
    'exactly one DROP CONSTRAINT, the identified one',
  )
})

test('the create-path failure cannot fail a row that is being cancelled', () => {
  const start = guard.indexOf('async markFailed(taskId, reason)')
  const body = guard.slice(start, start + 1200)
  assert.match(body, /AND status = 'queued'/)
  assert.match(body, /COALESCE\(checkpoint->>'launchPhase', 'none'\) = 'none'/)
  assert.equal(/status = ANY/.test(body), false, 'no cancelled rows are swept in')
})
