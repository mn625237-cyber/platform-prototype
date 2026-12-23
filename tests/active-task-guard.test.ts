import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  activeTaskConflictBody,
  createGuardedTask,
  createSqlTaskStore,
  duplicateKeyBody,
  guardMissingBody,
  isTerminalStatus,
  needsAttentionBody,
  normalizePredicate,
  validateActiveTaskIndexState,
  type ActiveTaskIndexState,
  type LivenessState,
  type TaskRow,
  type TaskStore,
} from '../api/_lib/task-guard.ts'

const REAL_INDEX_DEF =
  "CREATE UNIQUE INDEX uniq_tasks_active_project ON public.tasks USING btree (project_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]))"

// Catalog facts as returned for the correct index (observed on real PostgreSQL
// during the isolated test run).
const REAL_PREDICATE = "(status = ANY (ARRAY['queued'::text, 'running'::text]))"

const HEALTHY_INDEX: ActiveTaskIndexState = {
  found: true,
  isUnique: true,
  isValid: true,
  isReady: true,
  hasPredicate: true,
  columns: ['project_id'],
  predicate: REAL_PREDICATE,
  definition: REAL_INDEX_DEF,
}

function indexState(overrides: Partial<ActiveTaskIndexState>): ActiveTaskIndexState {
  return { ...HEALTHY_INDEX, ...overrides }
}

function makeStore(indexStateValue: ActiveTaskIndexState | null = HEALTHY_INDEX) {
  const tasks: TaskRow[] = []
  let seq = 0
  const now = () => new Date().toISOString()

  const store: TaskStore = {
    async insertQueued({ projectId, goal, idempotencyKey }) {
      // Mirrors one atomic INSERT ... ON CONFLICT DO NOTHING: no await between
      // the uniqueness check and the write.
      if (tasks.some((t) => t.idempotency_key === idempotencyKey)) return null
      if (tasks.some((t) => t.project_id === projectId && !isTerminalStatus(t.status))) return null
      seq += 1
      const row: TaskRow = {
        id: `task-${seq}`,
        idempotency_key: idempotencyKey,
        project_id: projectId,
        goal,
        status: 'queued',
        checkpoint: null,
        error_message: null,
        created_at: now(),
        updated_at: now(),
        started_at: null,
        finished_at: null,
      }
      tasks.push(row)
      return row
    },

    async findByIdempotencyKey(key) {
      return tasks.find((t) => t.idempotency_key === key) ?? null
    },

    async findActive(projectId) {
      return tasks.find((t) => t.project_id === projectId && !isTerminalStatus(t.status)) ?? null
    },

    async markFailed(taskId, reason) {
      const task = tasks.find((t) => t.id === taskId)
      if (!task || isTerminalStatus(task.status)) return
      task.status = 'failed'
      task.error_message = reason
      task.finished_at = now()
    },

    async readActiveTaskIndexState() {
      return indexStateValue
    },
  }

  const setStatus = (taskId: string, status: string) => {
    const task = tasks.find((t) => t.id === taskId)
    assert.ok(task, `task ${taskId} missing`)
    task.status = status
  }

  return { store, tasks, setStatus }
}

const liveness = (state: LivenessState) => async () => state
const noProbe = async (): Promise<LivenessState> => {
  throw new Error('probe must not be called')
}

function deps(store: TaskStore, state: LivenessState = 'running') {
  return { store, probe: liveness(state) }
}

test('the first task for a project is accepted', async () => {
  const { store } = makeStore()
  const outcome = await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  assert.equal(outcome.kind, 'created')
})

test('a second task is refused while the agent is proven running', async () => {
  const { store } = makeStore()
  const first = await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store, 'running'))
  assert.equal(first.kind, 'created')
  const id = first.kind === 'created' ? first.task.id : ''

  const second = await createGuardedTask({ projectId: 'p1', goal: 'second', idempotencyKey: 'k2' }, deps(store, 'running'))
  assert.deepEqual(second, { kind: 'busy', activeTaskId: id })
})

test('age alone does not free the project: a still-running task blocks it', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  tasks[0].status = 'running'
  tasks[0].started_at = new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString()

  const second = await createGuardedTask({ projectId: 'p1', goal: 'second', idempotencyKey: 'k2' }, deps(store, 'running'))
  assert.equal(second.kind, 'busy')
  assert.equal(tasks[0].status, 'running', 'a live task must not be marked failed')
})

test('a stuck task with a proven-stopped command is failed and the next task runs', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  tasks[0].status = 'running'
  tasks[0].checkpoint = { commandId: 'cmd-1', sandboxName: 'sb-1' }

  const second = await createGuardedTask({ projectId: 'p1', goal: 'second', idempotencyKey: 'k2' }, deps(store, 'stopped'))
  assert.equal(second.kind, 'created')
  assert.equal(tasks[0].status, 'failed')
  assert.match(String(tasks[0].error_message), /already stopped/)
})

test('a task whose sandbox disappeared is failed and the next task runs', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  tasks[0].status = 'running'
  tasks[0].checkpoint = { commandId: 'cmd-1', sandboxName: 'sb-1' }

  const second = await createGuardedTask({ projectId: 'p1', goal: 'second', idempotencyKey: 'k2' }, deps(store, 'gone'))
  assert.equal(second.kind, 'created')
  assert.match(String(tasks[0].error_message), /Sandbox session ended/)
})

test('without a checkpoint and without proof of stop the project stays reserved', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  tasks[0].status = 'queued'
  tasks[0].created_at = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()

  const second = await createGuardedTask({ projectId: 'p1', goal: 'second', idempotencyKey: 'k2' }, deps(store, 'unknown'))
  assert.deepEqual(second, { kind: 'needs_attention', activeTaskId: tasks[0].id })
  assert.equal(tasks[0].status, 'queued', 'an unprovable task must never be auto-freed')
})

test('concurrent requests cannot both create a task', async () => {
  const { store, tasks } = makeStore()
  const outcomes = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      createGuardedTask({ projectId: 'p1', goal: `g${i}`, idempotencyKey: `k${i}` }, deps(store, 'running')),
    ),
  )
  assert.equal(outcomes.filter((o) => o.kind === 'created').length, 1)
  assert.equal(outcomes.filter((o) => o.kind === 'busy').length, 7)
  assert.equal(tasks.length, 1)
})

test('an active task in one project does not block another project', async () => {
  const { store } = makeStore()
  const first = await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  assert.equal(first.kind, 'created')

  const other = await createGuardedTask({ projectId: 'p2', goal: 'other', idempotencyKey: 'k2' }, deps(store))
  assert.equal(other.kind, 'created')
})

test('retrying the same key of the same active task is a replay, not a second run', async () => {
  const { store, tasks } = makeStore()
  const first = await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  assert.equal(first.kind, 'created')

  const retry = await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  assert.equal(retry.kind, 'replay')
  assert.equal(tasks.length, 1)
})

test('reusing a key that already belongs to a finished task is refused instead of returning 200', async () => {
  const { store, setStatus } = makeStore()
  const first = await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, deps(store))
  assert.equal(first.kind, 'created')
  if (first.kind === 'created') setStatus(first.task.id, 'completed')

  const reuse = await createGuardedTask({ projectId: 'p1', goal: 'again', idempotencyKey: 'k1' }, deps(store))
  assert.deepEqual(reuse, { kind: 'duplicate_key' })
})

test('a key that belongs to another project never reveals that task', async () => {
  const { store } = makeStore()
  const other = await createGuardedTask({ projectId: 'other-project', goal: 'theirs', idempotencyKey: 'shared' }, deps(store))
  assert.equal(other.kind, 'created')

  const outcome = await createGuardedTask({ projectId: 'p1', goal: 'mine', idempotencyKey: 'shared' }, deps(store))
  assert.deepEqual(outcome, { kind: 'duplicate_key' })
  assert.equal(JSON.stringify(outcome).includes('theirs'), false)
})

test('task creation is refused when the guard index is missing', async () => {
  const { store, tasks } = makeStore(null)
  const outcome = await createGuardedTask({ projectId: 'p1', goal: 'x', idempotencyKey: 'k1' }, deps(store))
  assert.equal(outcome.kind, 'guard_missing')
  assert.match(outcome.kind === 'guard_missing' ? outcome.detail : '', /missing/)
  assert.equal(tasks.length, 0)
})

test('the readiness check rejects every weaker or unverifiable index', async () => {
  const weak: [string, ActiveTaskIndexState | null][] = [
    ['missing index', { ...HEALTHY_INDEX, found: false }],
    ['non-unique index', indexState({ isUnique: false })],
    ['wrong key column', indexState({ columns: ['status'] })],
    ['two key columns', indexState({ columns: ['project_id', 'started_at'] })],
    ['index not valid', indexState({ isValid: false })],
    ['index not ready', indexState({ isReady: false })],
    ['no partial predicate', indexState({ hasPredicate: false, predicate: null })],
    [
      'predicate excludes queued rows (started_at extra condition)',
      indexState({
        predicate: "((status = ANY (ARRAY['queued'::text, 'running'::text])) AND (started_at IS NOT NULL))",
      }),
    ],
    [
      'predicate also covers terminal rows',
      indexState({ predicate: "(status = ANY (ARRAY['queued'::text, 'running'::text, 'failed'::text]))" }),
    ],
    ['predicate covers only one status', indexState({ predicate: "(status = 'queued'::text)" })],
    ['predicate unreadable', indexState({ predicate: null })],
    [
      'predicate negated',
      indexState({ predicate: "(NOT (status = ANY (ARRAY['queued'::text, 'running'::text])))" }),
    ],
  ]

  for (const [label, state] of weak) {
    const verdict = validateActiveTaskIndexState(state)
    assert.equal(verdict.ok, false, label)

    const { store, tasks } = makeStore(state)
    const outcome = await createGuardedTask({ projectId: 'p1', goal: 'x', idempotencyKey: 'k1' }, deps(store))
    assert.equal(outcome.kind, 'guard_missing', label)
    assert.equal(tasks.length, 0, label)
  }

  assert.deepEqual(validateActiveTaskIndexState(HEALTHY_INDEX), { ok: true })
})

test('the lifecycle predicate that reserves cancelling is accepted during migration', () => {
  const lifecycle = indexState({
    predicate: "(status = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text]))",
  })
  assert.deepEqual(validateActiveTaskIndexState(lifecycle), { ok: true })

  // Still fail-closed for anything else, including terminal states.
  const withFailed = indexState({
    predicate:
      "(status = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text, 'failed'::text]))",
  })
  assert.equal(validateActiveTaskIndexState(withFailed).ok, false)
  const missingCancelling = indexState({
    predicate: "(status = ANY (ARRAY['queued'::text, 'cancelling'::text]))",
  })
  assert.equal(validateActiveTaskIndexState(missingCancelling).ok, false)
})

test('the canonical predicate matching accepts equivalent spellings only', () => {
  const real = "(status = ANY (ARRAY['queued'::text, 'running'::text]))"
  const anySpelling = "(status = ANY (ARRAY['queued'::text, 'running'::text]))"
  assert.equal(normalizePredicate(real), normalizePredicate(anySpelling))
  assert.equal(
    normalizePredicate(real),
    normalizePredicate("WHERE (status = ANY (ARRAY['queued'::text, 'running'::text])))".replace('WHERE ', '')),
  )
  assert.notEqual(
    normalizePredicate(real),
    normalizePredicate("((status = ANY (ARRAY['queued'::text, 'running'::text])) AND (started_at IS NOT NULL))"),
  )
  assert.equal(normalizePredicate(null), '')
})

test('a readiness query that fails is treated as not ready', async () => {
  const { store, tasks } = makeStore()
  store.readActiveTaskIndexState = async () => {
    throw new Error('column "started_at" does not exist')
  }
  const outcome = await createGuardedTask({ projectId: 'p1', goal: 'x', idempotencyKey: 'k1' }, deps(store))
  assert.equal(outcome.kind, 'guard_missing')
  assert.match(outcome.kind === 'guard_missing' ? outcome.detail : '', /readiness check failed/)
  assert.equal(tasks.length, 0)
})

test('the production store gates on a single INSERT and reads the index definition', async () => {
  const texts: string[] = []
  // readiness -> idempotency lookup -> active lookup -> the INSERT itself
  const responses: unknown[][] = [
    [{
      found: true,
      is_unique: true,
      is_valid: true,
      is_ready: true,
      has_predicate: true,
      definition: REAL_INDEX_DEF,
      predicate: REAL_PREDICATE,
      key_count: 1,
      first_key_column: 'project_id',
    }],
    [],
    [],
    [{ ...makeRow() }],
  ]
  const sql = ((strings: TemplateStringsArray) => {
    texts.push(strings.join('?'))
    return Promise.resolve(responses[texts.length - 1] ?? [])
  }) as unknown as Parameters<typeof createSqlTaskStore>[0]
  ;(sql as unknown as { unsafe: (value: string) => string }).unsafe = (value: string) => value

  const outcome = await createGuardedTask(
    { projectId: 'p1', goal: 'g', idempotencyKey: 'k1' },
    { store: createSqlTaskStore(sql), probe: noProbe },
  )

  assert.equal(outcome.kind, 'created')
  assert.equal(texts.length, 4)
  assert.match(texts[0], /pg_get_indexdef/)
  assert.match(texts[0], /indisvalid/)
  assert.match(texts[0], /pg_get_expr/)
  assert.match(texts[1], /FROM tasks WHERE idempotency_key/, 'classification query, not a lock')
  assert.match(texts[2], /status IN \('queued', 'running', 'cancelling'\)/)
  assert.match(texts[3], /INSERT INTO tasks/)
  assert.match(texts[3], /ON CONFLICT DO NOTHING/, 'the INSERT is the only gate')
  assert.equal(texts.slice(1, 3).some((text) => /INSERT|UPDATE/.test(text)), false, 'lookups never write')
})

function makeRow(overrides: Partial<TaskRow> = {}): TaskRow {
  const now = new Date().toISOString()
  return {
    id: 'task-1',
    idempotency_key: 'k1',
    project_id: 'p1',
    goal: 'g',
    status: 'queued',
    checkpoint: null,
    error_message: null,
    created_at: now,
    updated_at: now,
    started_at: null,
    finished_at: null,
    ...overrides,
  }
}

test('the migration never cancels running tasks with SQL and validates the real definition', () => {
  const migration = readFileSync(new URL('../migrations/002_one_active_task_per_project.sql', import.meta.url), 'utf8')
  assert.match(migration, /CREATE UNIQUE INDEX uniq_tasks_active_project/)
  assert.match(migration, /WHERE status IN \('queued', 'running'\)/)
  assert.match(migration, /pg_get_indexdef/)
  assert.match(migration, /RAISE EXCEPTION/)
  assert.equal(
    /CREATE\s+(UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS/i.test(migration),
    false,
    'a wrong same-named index must not be hidden by IF NOT EXISTS',
  )
  assert.equal(/^\s*UPDATE\s+tasks/im.test(migration), false, 'migration must not modify task rows')
})

test('conflict and guard bodies carry Arabic messages and machine-readable codes', () => {
  const arabic = /[\u0600-\u06FF]/
  assert.equal(activeTaskConflictBody('t1').error, 'project_busy')
  assert.match(activeTaskConflictBody('t1').message, arabic)
  assert.equal(needsAttentionBody(null).error, 'task_needs_attention')
  assert.match(needsAttentionBody('t1').message, arabic)
  assert.equal(duplicateKeyBody().error, 'idempotency_key_reused')
  assert.match(duplicateKeyBody().message, arabic)
  assert.equal(guardMissingBody('why').error, 'active_task_guard_missing')
  assert.match(guardMissingBody('why').message, arabic)
})

test('the index verified on Neon Production is recognised as ready', () => {
  // Definition reported by pg_get_indexdef on the production database after
  // migration 002 was applied.
  const definition = "CREATE UNIQUE INDEX uniq_tasks_active_project ON public.tasks USING btree (project_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]))"
  const readiness = validateActiveTaskIndexState({
    found: true,
    isUnique: true,
    isValid: true,
    isReady: true,
    hasPredicate: true,
    columns: ['project_id'],
    predicate: "(status = ANY (ARRAY['queued'::text, 'running'::text]))",
    definition,
  })
  assert.deepEqual(readiness, { ok: true })
})
