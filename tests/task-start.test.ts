import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startTaskAgent } from '../api/_lib/task-start.ts'
import { AGENT_EXEC_TIMEOUT_MS, TASK_TIMEOUT_MS, SANDBOX_KILL_MARGIN_MS } from '../api/_lib/task-timeout.ts'

/**
 * Store stand-in with real CAS semantics: the transition applies only while the
 * task is still queued, exactly like `UPDATE ... AND status = 'queued'`.
 */
function fakeStore(initial: 'queued' | 'running' | 'cancelled' = 'queued') {
  const state = { status: initial as string, checkpoint: null as Record<string, unknown> | null }
  const history: string[] = [initial]
  return {
    state,
    history,
    cancel: () => {
      if (state.status === 'queued' || state.status === 'running') {
        state.status = 'cancelled'
        history.push('cancelled')
      }
    },
    commitRunning: async (checkpoint: Record<string, unknown>) => {
      if (state.status !== 'queued') return false
      state.status = 'running'
      state.checkpoint = checkpoint
      history.push('running')
      return true
    },
  }
}

const BASE = { sandboxName: 'sb-1', directory: '/workspaces/repo', mode: 'read' }

function started(overrides: Partial<{ commandId: string; agentPidFile: string | null }> = {}) {
  return { commandId: 'cmd-1', agentPidFile: '/tmp/agent.pid', ...overrides }
}

test('a clean start claims running once and stops nothing', async () => {
  const store = fakeStore()
  const stops: unknown[] = []
  const outcome = await startTaskAgent({
    checkpoint: BASE,
    startAgent: async () => started(),
    commitRunning: store.commitRunning,
    stopAgent: async (checkpoint) => {
      stops.push(checkpoint)
      return 'stopped'
    },
  })

  assert.equal(outcome.kind, 'running')
  assert.deepEqual(store.history, ['queued', 'running'])
  assert.equal(stops.length, 0)
  assert.equal(store.state.checkpoint?.commandId, 'cmd-1')
  assert.equal(store.state.checkpoint?.sandboxName, 'sb-1')
})

test('a cancel that lands while the agent starts wins: it is stopped and never marked running', async () => {
  const store = fakeStore()
  const stops: Record<string, unknown>[] = []

  const outcome = await startTaskAgent({
    checkpoint: BASE,
    startAgent: async () => {
      // The user cancels between the exec and the claim.
      store.cancel()
      return started()
    },
    commitRunning: store.commitRunning,
    stopAgent: async (checkpoint) => {
      stops.push(checkpoint)
      return 'stopped'
    },
  })

  assert.equal(outcome.kind, 'lost')
  assert.equal(outcome.kind === 'lost' ? outcome.stop : null, 'stopped')
  assert.deepEqual(store.history, ['queued', 'cancelled'], 'running must never be written')
  assert.equal(store.state.status, 'cancelled')
  assert.equal(stops.length, 1, 'the started agent must be stopped exactly once')
  assert.equal(stops[0].commandId, 'cmd-1')
  assert.equal(stops[0].sandboxName, 'sb-1')
})

test('running is never stored without the checkpoint a cancel needs', async () => {
  const store = fakeStore()
  const snaps: { status: string; hasIds: boolean }[] = []

  const outcome = await startTaskAgent({
    checkpoint: BASE,
    startAgent: async () => started(),
    commitRunning: async (checkpoint) => {
      const won = await store.commitRunning(checkpoint)
      snaps.push({
        status: store.state.status,
        hasIds: typeof store.state.checkpoint?.commandId === 'string',
      })
      return won
    },
    stopAgent: async () => 'stopped',
  })

  assert.equal(outcome.kind, 'running')
  assert.deepEqual(snaps, [{ status: 'running', hasIds: true }], 'one atomic write, ids included')

  // A cancel that arrives after the claim finds the ids, so it can prove the stop.
  store.cancel()
  assert.equal(store.state.status, 'cancelled')
  assert.equal(store.state.checkpoint?.commandId, 'cmd-1')
})

test('a failed checkpoint write stops the agent and keeps the original error', async () => {
  const store = fakeStore()
  const boom = new Error('connection reset by peer')
  let stops = 0

  const outcome = await startTaskAgent({
    checkpoint: BASE,
    startAgent: async () => started(),
    commitRunning: async () => {
      throw boom
    },
    stopAgent: async () => {
      stops += 1
      return 'stopped'
    },
  })

  assert.equal(outcome.kind, 'failed')
  assert.equal(outcome.kind === 'failed' ? outcome.error : null, boom, 'the original error is preserved')
  assert.equal(stops, 1, 'the agent must not survive a failed checkpoint')
  assert.deepEqual(store.history, ['queued'], 'no running write happened')
  assert.equal(store.state.status, 'queued')
})

test('an unproven stop is reported instead of being hidden', async () => {
  const store = fakeStore()
  const outcome = await startTaskAgent({
    checkpoint: BASE,
    startAgent: async () => started(),
    commitRunning: async () => {
      throw new Error('db down')
    },
    stopAgent: async () => 'running',
  })

  assert.equal(outcome.kind, 'failed')
  assert.equal(outcome.kind === 'failed' ? outcome.stop : null, 'running')
  assert.equal(store.state.status, 'queued')
})

test('a throwing stop still yields the lost outcome', async () => {
  const store = fakeStore()
  store.cancel()

  const outcome = await startTaskAgent({
    checkpoint: BASE,
    startAgent: async () => started(),
    commitRunning: store.commitRunning,
    stopAgent: async () => {
      throw new Error('sandbox api exploded')
    },
  })

  assert.equal(outcome.kind, 'lost')
  assert.equal(outcome.kind === 'lost' ? outcome.stop : null, 'unknown')
  assert.equal(store.state.status, 'cancelled')
})

test('a failed exec starts nothing to stop and propagates', async () => {
  const store = fakeStore()
  const boom = new Error('command id missing')
  let stops = 0

  await assert.rejects(
    () =>
      startTaskAgent({
        checkpoint: BASE,
        startAgent: async () => {
          throw boom
        },
        commitRunning: store.commitRunning,
        stopAgent: async () => {
          stops += 1
          return 'stopped'
        },
      }),
    (error) => error === boom,
  )

  assert.equal(stops, 0, 'nothing was started, so nothing is stopped')
  assert.deepEqual(store.history, ['queued'])
})

test('the agent exec deadline keeps a margin inside the sandbox lifetime', () => {
  assert.equal(AGENT_EXEC_TIMEOUT_MS, 13 * 60 * 1000)
  assert.equal(AGENT_EXEC_TIMEOUT_MS, TASK_TIMEOUT_MS + SANDBOX_KILL_MARGIN_MS)
  assert.ok(AGENT_EXEC_TIMEOUT_MS < 45 * 60 * 1000, 'well inside the provisioned sandbox lifetime')
})
