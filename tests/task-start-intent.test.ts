import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LAUNCH_INTENT_LOST, startTaskAgent } from '../api/_lib/task-start.ts'

const BASE = { sandboxName: 'sb-1', directory: '/workspaces/repo', mode: 'read' }
const LAUNCH = { id: 'launch-1', intentTicks: 9000 }

function execNotCalledError(message = 'read-only gate refused'): Error {
  return Object.assign(new Error(message), { execNotCalled: true })
}

test('the intent is written before any exec is requested', async () => {
  const order: string[] = []
  const outcome = await startTaskAgent({
    checkpoint: BASE,
    launch: LAUNCH,
    recordIntent: async (checkpoint) => {
      order.push(`intent:${checkpoint.launchPhase}`)
      assert.equal(checkpoint.launchId, 'launch-1')
      assert.equal(checkpoint.launchIntentTicks, 9000)
      return true
    },
    startAgent: async () => {
      order.push('exec')
      return { commandId: 'cmd-1', agentPidFile: '/tmp/a.pid' }
    },
    commitRunning: async (checkpoint) => {
      order.push(`running:${checkpoint.launchPhase}`)
      return true
    },
    stopAgent: async () => 'stopped',
  })

  assert.equal(outcome.kind, 'running')
  assert.deepEqual(order, ['intent:intent', 'exec', 'running:executed'])
})

test('executed is only ever written together with the command id', async () => {
  let seen: Record<string, unknown> | null = null
  await startTaskAgent({
    checkpoint: BASE,
    launch: LAUNCH,
    recordIntent: async () => true,
    startAgent: async () => ({ commandId: 'cmd-9', agentPidFile: null }),
    commitRunning: async (checkpoint) => {
      seen = checkpoint as Record<string, unknown>
      return true
    },
    stopAgent: async () => 'stopped',
  })
  assert.equal(seen?.launchPhase, 'executed')
  assert.equal(seen?.commandId, 'cmd-9')
})

test('a lost intent claim launches nothing at all', async () => {
  let execs = 0
  const outcome = await startTaskAgent({
    checkpoint: BASE,
    launch: LAUNCH,
    recordIntent: async () => false,
    startAgent: async () => {
      execs += 1
      return { commandId: 'cmd-1', agentPidFile: null }
    },
    commitRunning: async () => true,
    stopAgent: async () => 'stopped',
  })
  assert.equal(execs, 0, 'no process may be created once the row moved')
  assert.equal(outcome.kind, 'not_started')
  assert.equal((outcome.error as { code?: string }).code, LAUNCH_INTENT_LOST)
  assert.equal(outcome.checkpoint.launchPhase, 'intent', 'the recorded intent stays visible')
})

test('a pre-exec failure is reported as not_started (no exec was called)', async () => {
  const outcome = await startTaskAgent({
    checkpoint: BASE,
    launch: LAUNCH,
    recordIntent: async () => true,
    startAgent: async () => {
      throw execNotCalledError()
    },
    commitRunning: async () => true,
    stopAgent: async () => 'stopped',
  })
  assert.equal(outcome.kind, 'not_started')
  assert.equal(outcome.checkpoint.launchPhase, 'intent')
})

test('an untagged start failure is never claimed as no-exec', async () => {
  const outcome = await startTaskAgent({
    checkpoint: BASE,
    launch: LAUNCH,
    recordIntent: async () => true,
    startAgent: async () => {
      // A network failure may or may not have created the exec.
      throw new Error('socket hang up')
    },
    commitRunning: async () => true,
    stopAgent: async () => 'stopped',
  })
  assert.equal(outcome.kind, 'started_unknown')
  assert.equal(outcome.checkpoint.launchPhase, 'intent')
})

test('a start failure without an intent still propagates (legacy path)', async () => {
  await assert.rejects(
    () =>
      startTaskAgent({
        checkpoint: BASE,
        startAgent: async () => {
          throw new Error('boom')
        },
        commitRunning: async () => true,
        stopAgent: async () => 'stopped',
      }),
    /boom/,
  )
})

test('a cancel that wins after the exec stops the agent and records no running', async () => {
  const stops: unknown[] = []
  const outcome = await startTaskAgent({
    checkpoint: BASE,
    launch: LAUNCH,
    recordIntent: async () => true,
    startAgent: async () => ({ commandId: 'cmd-1', agentPidFile: '/tmp/a.pid' }),
    commitRunning: async () => false,
    stopAgent: async (checkpoint) => {
      stops.push(checkpoint)
      return 'stopped'
    },
  })
  assert.equal(outcome.kind, 'lost')
  assert.equal(stops.length, 1)
  assert.deepEqual(
    (stops[0] as Record<string, unknown>).launchId,
    'launch-1',
    'the stop carries the in-memory launch id for ownership evidence',
  )
})
