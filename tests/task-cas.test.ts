import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const tasks = readFileSync('api/_lib/tasks.ts', 'utf8')
const getTask = readFileSync('api/_lib/routes/tasks-id.ts', 'utf8')
const cancel = readFileSync('api/_lib/routes/tasks-id-cancel.ts', 'utf8')

test('the status update is conditional and reports whether it won', () => {
  assert.match(tasks, /expectedStatuses\?: TaskStatus\[\]/)
  assert.match(tasks, /AND status = ANY\(\$\{params\.expectedStatuses\}\)/)
  assert.match(tasks, /RETURNING id/)
  assert.match(tasks, /return rows\.length > 0/)
})

test('the poll finalizes through a proof-bound transition, and only then writes the message', () => {
  assert.match(getTask, /markTerminalTask\(\{ taskId, target: 'completed', proof: exit \}\)/)
  const wonIndex = getTask.indexOf('if (!won) {')
  const messageIndex = getTask.indexOf('INSERT INTO messages')
  assert.ok(wonIndex > 0, 'a lost transition must short-circuit')
  assert.ok(messageIndex > wonIndex, 'the message must be written after the winning transition')
  assert.doesNotMatch(
    getTask,
    /updateTaskStatus\(\{\s*taskId,\s*status: 'completed'/,
    'terminal statuses must never go through updateTaskStatus',
  )
})

test('a timeout stops and re-probes before reporting failure', () => {
  const stop = getTask.indexOf('await stopTaskCommand(task.checkpoint)')
  const probe = getTask.indexOf('await probeTaskCommand(task.checkpoint)')
  const decide = getTask.indexOf("decideStopOutcome(proof) === 'failed'")
  assert.ok(stop > 0 && probe > stop, 'stop must be followed by a fresh probe')
  assert.ok(decide > probe, 'the failure branch must run only after the proof')
  // The notice is a test-and-set, not a read-then-write: only the statement that
  // flips the flag may speak, so concurrent polls cannot post it twice.
  assert.match(getTask, /markRunUnconfirmed\(\{[\s\S]{0,200}?errorMessage: STOP_UNCONFIRMED_MESSAGE/)
  assert.match(getTask, /if \(first\) \{\s*await addMessage\(/)
})

test('cancelling leaves a trace only when a proof closed the task', () => {
  assert.match(cancel, /role: 'system'/)
  assert.match(cancel, /proof: \{ kind: 'never_launched' \}/)
  assert.match(cancel, /cancelPendingBody\(\{/)
  assert.doesNotMatch(cancel, /status: 'cancelled',\s*expectedStatuses/)
})
