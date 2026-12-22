import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cancelPendingBody, readCheckpoint, resolveCancellation } from '../api/_lib/task-cancel.ts'
import {
  createGuardedTask,
  isTerminalStatus,
  type ActiveTaskIndexState,
  type LivenessState,
  type TaskRow,
  type TaskStore,
} from '../api/_lib/task-guard.ts'

const REAL_INDEX_DEF =
  "CREATE UNIQUE INDEX uniq_tasks_active_project ON public.tasks USING btree (project_id) WHERE (status = ANY (ARRAY['queued'::text, 'running'::text]))"

const HEALTHY_INDEX: ActiveTaskIndexState = {
  found: true,
  isUnique: true,
  isValid: true,
  isReady: true,
  hasPredicate: true,
  columns: ['project_id'],
  predicate: "(status = ANY (ARRAY['queued'::text, 'running'::text]))",
  definition: REAL_INDEX_DEF,
}

const CHECKPOINT = { commandId: 'cmd-1', sandboxName: 'sb-1', agentPidFile: '/tmp/pb-agent-x.pid' }
const LEGACY_CHECKPOINT = { commandId: 'cmd-1', sandboxName: 'sb-1' }

function makeStore() {
  const tasks: TaskRow[] = []
  let seq = 0
  const now = () => new Date().toISOString()

  const store: TaskStore = {
    async insertQueued({ projectId, goal, idempotencyKey }) {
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
      return HEALTHY_INDEX
    },
  }

  return { store, tasks }
}

function scriptedProbe(states: LivenessState[]) {
  let index = 0
  return async () => {
    const state = states[Math.min(index, states.length - 1)]
    index += 1
    return state
  }
}

test('readCheckpoint only accepts a complete checkpoint', () => {
  assert.deepEqual(readCheckpoint(CHECKPOINT), CHECKPOINT)
  assert.deepEqual(readCheckpoint(LEGACY_CHECKPOINT), { ...LEGACY_CHECKPOINT, agentPidFile: null })
  assert.equal(readCheckpoint(null), null)
  assert.equal(readCheckpoint({}), null)
  assert.equal(readCheckpoint({ commandId: 'cmd-1' }), null)
  assert.equal(readCheckpoint({ sandboxName: 'sb-1' }), null)
  assert.equal(readCheckpoint({ commandId: '', sandboxName: 'sb-1' }), null)
})

test('a queued task that never started is cancelled immediately without probing', async () => {
  const marks: string[] = []
  const outcome = await resolveCancellation(
    { status: 'queued', started_at: null, checkpoint: null },
    {
      probe: async () => {
        throw new Error('must not probe a task that never launched')
      },
      stop: async () => {
        throw new Error('must not stop a task that never launched')
      },
      markCancelled: async () => {
        marks.push('cancelled')
      },
    },
  )
  assert.deepEqual(outcome, { ok: true, status: 'cancelled' })
  assert.equal(marks.length, 1)
})

test('cancel is refused while the agent is still running and the stop cannot be proven', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, { store, probe: async () => 'running' })
  tasks[0].status = 'running'
  tasks[0].checkpoint = CHECKPOINT

  let marked = false
  const outcome = await resolveCancellation(
    { status: tasks[0].status, started_at: tasks[0].started_at, checkpoint: tasks[0].checkpoint },
    {
      probe: scriptedProbe(['running', 'running']),
      stop: async () => undefined,
      markCancelled: async () => {
        marked = true
        tasks[0].status = 'cancelled'
      },
    },
  )

  assert.deepEqual(outcome, { ok: false, confirmed: false, reason: 'stop_unconfirmed', status: 'running' })
  assert.equal(marked, false, 'a task must not be marked cancelled while the agent runs')
  assert.equal(isTerminalStatus(tasks[0].status), false, 'the project must stay reserved')
  assert.ok(await store.findActive('p1'), 'the task still holds the project')
})

test('the stop attempt failing keeps the task active', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, { store, probe: async () => 'running' })
  tasks[0].status = 'running'
  tasks[0].checkpoint = CHECKPOINT

  const outcome = await resolveCancellation(
    { status: 'running', started_at: new Date().toISOString(), checkpoint: CHECKPOINT },
    {
      probe: async () => 'running',
      stop: async () => {
        throw new Error('kill failed')
      },
      markCancelled: async () => {
        tasks[0].status = 'cancelled'
      },
    },
  )

  assert.equal(outcome.ok, false)
  assert.equal(outcome.ok === false && outcome.reason, 'stop_unconfirmed')
  assert.equal(tasks[0].status, 'running')
})

test('cancel succeeds only after the command is proven stopped', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, { store, probe: async () => 'running' })
  tasks[0].status = 'running'
  tasks[0].checkpoint = CHECKPOINT

  let stopped = false
  const outcome = await resolveCancellation(
    { status: 'running', started_at: new Date().toISOString(), checkpoint: CHECKPOINT },
    {
      probe: scriptedProbe(['running', 'stopped']),
      stop: async () => {
        stopped = true
      },
      markCancelled: async () => {
        tasks[0].status = 'cancelled'
      },
    },
  )

  assert.equal(stopped, true)
  assert.deepEqual(outcome, { ok: true, status: 'cancelled' })
  assert.equal(tasks[0].status, 'cancelled')
  assert.equal(await store.findActive('p1'), null, 'the project is free only after the proven stop')
})

test('a task whose sandbox is gone is cancelled', async () => {
  const { tasks } = makeStore()
  tasks.push({
    id: 'task-9',
    idempotency_key: 'k9',
    project_id: 'p1',
    goal: 'g',
    status: 'running',
    checkpoint: CHECKPOINT,
    error_message: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    started_at: null,
    finished_at: null,
  })

  const outcome = await resolveCancellation(
    { status: 'running', started_at: new Date().toISOString(), checkpoint: CHECKPOINT },
    {
      probe: async () => 'gone',
      stop: async () => {
        throw new Error('nothing to stop')
      },
      markCancelled: async () => {
        tasks[0].status = 'cancelled'
      },
    },
  )

  assert.deepEqual(outcome, { ok: true, status: 'cancelled' })
  assert.equal(tasks[0].status, 'cancelled')
})

test('an unknown liveness keeps the project reserved and reports it', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, { store, probe: async () => 'running' })
  tasks[0].status = 'running'
  tasks[0].checkpoint = CHECKPOINT

  const outcome = await resolveCancellation(
    { status: 'running', started_at: new Date().toISOString(), checkpoint: CHECKPOINT },
    {
      probe: async () => 'unknown',
      stop: async () => {
        throw new Error('must not try to stop when liveness is unknown')
      },
      markCancelled: async () => {
        tasks[0].status = 'cancelled'
      },
    },
  )

  assert.deepEqual(outcome, { ok: false, confirmed: false, reason: 'liveness_unknown', status: 'running' })
  assert.equal(tasks[0].status, 'running')
  const body = cancelPendingBody({ reason: 'liveness_unknown', status: 'running' })
  assert.equal(body.error, 'cancel_pending')
  assert.match(body.message, /[\u0600-\u06FF]/)
  assert.equal(body.status, 'running')
})

test('a denied cancel keeps the project blocked for the next task', async () => {
  const { store, tasks } = makeStore()
  await createGuardedTask({ projectId: 'p1', goal: 'first', idempotencyKey: 'k1' }, { store, probe: async () => 'running' })
  tasks[0].status = 'running'
  tasks[0].checkpoint = CHECKPOINT

  await resolveCancellation(
    { status: 'running', started_at: new Date().toISOString(), checkpoint: CHECKPOINT },
    { probe: scriptedProbe(['running', 'running']), stop: async () => undefined, markCancelled: async () => undefined },
  )

  const blocked = await createGuardedTask({ projectId: 'p1', goal: 'second', idempotencyKey: 'k2' }, { store, probe: async () => 'running' })
  assert.equal(blocked.kind, 'busy')

  const other = await createGuardedTask({ projectId: 'p2', goal: 'other', idempotencyKey: 'k3' }, { store, probe: async () => 'running' })
  assert.equal(other.kind, 'created', 'another project is unaffected')
})

test('a terminal task is reported as already finished', async () => {
  const outcome = await resolveCancellation(
    { status: 'completed', started_at: new Date().toISOString(), checkpoint: CHECKPOINT },
    {
      probe: async () => {
        throw new Error('must not probe a terminal task')
      },
      stop: async () => {
        throw new Error('must not stop a terminal task')
      },
      markCancelled: async () => {
        throw new Error('must not rewrite a terminal task')
      },
    },
  )
  assert.deepEqual(outcome, { ok: true, status: 'cancelled' })
})

test('a missing checkpoint on a started task is inconsistent data, not "never started"', async () => {
  let marked = false
  const outcome = await resolveCancellation(
    { status: 'running', started_at: new Date().toISOString(), checkpoint: null },
    {
      probe: async () => {
        throw new Error('must not guess without a checkpoint')
      },
      stop: async () => {
        throw new Error('must not guess without a checkpoint')
      },
      markCancelled: async () => {
        marked = true
      },
    },
  )
  assert.deepEqual(outcome, { ok: false, confirmed: false, reason: 'insufficient_data', status: 'running' })
  assert.equal(marked, false, 'the project must stay reserved')
})

test('a started task without scoped process tracking cannot be cancelled blindly', async () => {
  const { tasks } = makeStore()
  tasks.push({
    id: 'legacy-1',
    idempotency_key: 'k-legacy',
    project_id: 'p1',
    goal: 'g',
    status: 'running',
    checkpoint: LEGACY_CHECKPOINT,
    error_message: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    finished_at: null,
  })

  const outcome = await resolveCancellation(
    { status: 'running', started_at: tasks[0].started_at, checkpoint: tasks[0].checkpoint },
    {
      probe: async () => {
        throw new Error('legacy checkpoints cannot be probed safely')
      },
      stop: async () => {
        throw new Error('legacy checkpoints cannot be stopped safely')
      },
      markCancelled: async () => {
        tasks[0].status = 'cancelled'
      },
    },
  )

  assert.deepEqual(outcome, { ok: false, confirmed: false, reason: 'insufficient_data', status: 'running' })
  assert.equal(tasks[0].status, 'running')
})
