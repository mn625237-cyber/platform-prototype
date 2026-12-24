import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createSqlTaskStore, type SqlTag } from '../api/_lib/task-guard.ts'
import { assertNotGenericTerminalWrite } from '../api/_lib/task-transitions.ts'

function recordingSql(rows: unknown[] = [{ id: 't1' }]) {
  const queries: Array<{ text: string; values: unknown[] }> = []
  const tag = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    queries.push({ text: strings.join('?'), values })
    return Promise.resolve(rows)
  }) as SqlTag
  return { sql: tag, queries }
}

test('the active-task lookup now reserves the project while a stop is unproven', async () => {
  const { sql, queries } = recordingSql([])
  const store = createSqlTaskStore(sql)
  await store.findActive('p1')
  assert.equal(queries.length, 1)
  assert.match(queries[0].text, /status IN \('queued', 'running', 'cancelling'\)/)
})

test('the guard never finishes a row that recorded a launch', async () => {
  const { sql, queries } = recordingSql([])
  const store = createSqlTaskStore(sql)
  await store.markFailed('t1', 'probe said stopped')
  assert.equal(queries.length, 1)
  const { text } = queries[0]
  assert.match(text, /status = 'queued'/, 'only a queued row may be finished here')
  assert.match(text, /checkpoint->>'launchId'/, 'a recorded launch id blocks the write')
  assert.match(text, /checkpoint->>'launchPhase'/, 'a recorded phase blocks the write')
  assert.match(text, /checkpoint->>'commandId'/, 'a recorded command id blocks the write')
  assert.match(text, /"stopProof":"never_launched"/, 'the proof is recorded with the row')
})

test('the create route cannot turn a cancelled task into failed', () => {
  const routes = readFileSync('api/_lib/routes/tasks.ts', 'utf8')
  assert.doesNotMatch(
    routes,
    /updateTaskStatus\(\{ taskId, status: 'failed', errorMessage: msg \}\)/,
    'the unconditional failure write must be gone',
  )
  const guardIndex = routes.indexOf("proof: { kind: 'never_launched' }")
  assert.ok(guardIndex > 0, 'the runtime-failure path must use the proof-bound transition')
  assert.match(routes, /settledConflictBody\(\{/, 'it answers with the shared conflict body')
  assert.match(routes, /status: current\?\.status \?\? null/, 'it reports the real status instead of claiming failure')
  assert.match(
    routes,
    /activeTaskId: isActiveStatus\(current\?\.status\) \? taskId : null/,
    'only a row that is still active may lock the client',
  )
})

test('the poll route never writes failed or completed through updateTaskStatus', () => {
  const poll = readFileSync('api/_lib/routes/tasks-id.ts', 'utf8')
  assert.doesNotMatch(poll, /updateTaskStatus\(\{\s*taskId,\s*status: 'failed'/)
  assert.doesNotMatch(poll, /updateTaskStatus\(\{\s*taskId,\s*status: 'completed'/)
  assert.match(poll, /commandExitProofFrom\(cmdStatus, checkpoint\)/)
  assert.match(poll, /markTerminalTask\(\{ taskId, target: 'completed', proof: exit \}\)/)
  assert.match(poll, /markTerminalTask\(\{\s*taskId,\s*target: 'failed'/)
})

test('the cancel route only finalizes a never-launched task', () => {
  const cancel = readFileSync('api/_lib/routes/tasks-id-cancel.ts', 'utf8')
  assert.doesNotMatch(cancel, /resolveCancellation/)
  assert.doesNotMatch(cancel, /status: 'cancelled',\s*expectedStatuses/)
  assert.match(cancel, /proof: \{ kind: 'never_launched' \}/)
  assert.match(cancel, /cancelPendingBody\(/)
})

test('the generic status writer refuses terminal statuses', () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    assert.throws(
      () => assertNotGenericTerminalWrite(status),
      /markTerminalTask/,
      `${status} must go through the proof-bound transition`,
    )
  }
  for (const status of ['queued', 'running', 'cancelling']) {
    assert.doesNotThrow(() => assertNotGenericTerminalWrite(status))
  }
  // And the real writer runs that guard before any query is issued.
  const source = readFileSync('api/_lib/tasks.ts', 'utf8')
  const guard = source.indexOf('assertNotGenericTerminalWrite(params.status)')
  const query = source.indexOf('const sql = getSql()', guard)
  assert.ok(guard > 0 && query > guard, 'the guard must run before the SQL client is created')
})
