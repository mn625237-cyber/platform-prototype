import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createSqlTerminalWriter,
  decideTerminalWrite,
  isTerminalTarget,
  markTerminal,
  type LifecycleFacts,
  type SqlTag,
  type TerminalWrite,
  type TerminalWriter,
} from '../api/_lib/task-transitions.ts'

function facts(overrides: Partial<LifecycleFacts> = {}): LifecycleFacts {
  return {
    status: 'running',
    launchId: 'launch-1',
    launchPhase: 'executed',
    stopEpoch: 4,
    stopAttemptToken: 'tok-1',
    commandId: 'cmd-1',
    ...overrides,
  }
}

const CLAIM = { token: 'tok-1', epoch: 4, launchId: 'launch-1' }

test('only completed, failed and cancelled are terminal', () => {
  assert.equal(isTerminalTarget('completed'), true)
  assert.equal(isTerminalTarget('failed'), true)
  assert.equal(isTerminalTarget('cancelled'), true)
  assert.equal(isTerminalTarget('cancelling'), false)
  assert.equal(isTerminalTarget('running'), false)
  assert.equal(isTerminalTarget('queued'), false)
})

test('never_launched needs a queued row with no intent', () => {
  const queued = facts({ status: 'queued', launchId: null, launchPhase: 'none', commandId: null })
  assert.deepEqual(
    decideTerminalWrite({ target: 'cancelled', facts: queued, proof: { kind: 'never_launched' } }),
    { ok: true, patch: { stopProof: 'never_launched' } },
  )
  // A cancelled task can never be turned into failed.
  assert.deepEqual(
    decideTerminalWrite({
      target: 'failed',
      facts: facts({ status: 'cancelled' }),
      proof: { kind: 'never_launched' },
    }),
    { ok: false, reason: 'never-launched-needs-queued' },
  )
  // A row with a launch intent is not "never launched".
  assert.equal(
    decideTerminalWrite({
      target: 'failed',
      facts: facts({ status: 'queued', launchId: 'launch-1', launchPhase: 'intent' }),
      proof: { kind: 'never_launched' },
    }).ok,
    false,
  )
})

test('never_launched is refused once a command id is recorded', () => {
  // Exec can start before its checkpoint lands: the command id alone proves the
  // agent may be alive, so no never_launched write is allowed.
  for (const target of ['failed', 'cancelled'] as const) {
    const result = decideTerminalWrite({
      target,
      facts: facts({ status: 'queued', launchId: null, launchPhase: 'none', commandId: 'cmd-9' }),
      proof: { kind: 'never_launched' },
    })
    assert.deepEqual(result, { ok: false, reason: 'command-id-present' }, target)
  }
})

test('signal_verified needs the same launch, command, phase and live claim', () => {
  const proof = { kind: 'signal_verified' as const, launchId: 'launch-1', commandId: 'cmd-1' }
  assert.equal(decideTerminalWrite({ target: 'cancelled', facts: facts({ status: 'cancelling' }), proof, claim: CLAIM }).ok, true)
  const base = { status: 'cancelling' as const }
  assert.equal(decideTerminalWrite({ target: 'cancelled', facts: facts({ ...base, commandId: 'cmd-2' }), proof, claim: CLAIM }).ok, false)
  assert.equal(decideTerminalWrite({ target: 'cancelled', facts: facts({ ...base, launchId: 'launch-2' }), proof, claim: CLAIM }).ok, false)
  assert.equal(decideTerminalWrite({ target: 'cancelled', facts: facts({ ...base, launchPhase: 'executing' }), proof, claim: CLAIM }).ok, false)
  assert.equal(decideTerminalWrite({ target: 'cancelled', facts: facts(base), proof }).ok, false, 'a proof needs a claim')
  assert.deepEqual(
    decideTerminalWrite({ target: 'cancelled', facts: facts(base), proof, claim: { ...CLAIM, epoch: 3 } }),
    { ok: false, reason: 'stale-epoch' },
  )
  assert.deepEqual(
    decideTerminalWrite({ target: 'cancelled', facts: facts(base), proof, claim: { ...CLAIM, token: 'tok-9' } }),
    { ok: false, reason: 'stale-attempt' },
  )
  assert.deepEqual(
    decideTerminalWrite({ target: 'cancelled', facts: facts(base), proof, claim: { ...CLAIM, launchId: 'launch-2' } }),
    { ok: false, reason: 'claim-launch-mismatch' },
  )
  assert.equal(
    decideTerminalWrite({ target: 'failed', facts: facts(base), proof, claim: CLAIM }).ok,
    false,
    'a signal proof only cancels',
  )
})

test('command_exited is the only path to failed or completed', () => {
  const proof = { kind: 'command_exited' as const, launchId: 'launch-1', commandId: 'cmd-1' }
  assert.equal(decideTerminalWrite({ target: 'completed', facts: facts(), proof }).ok, true)
  assert.equal(decideTerminalWrite({ target: 'failed', facts: facts(), proof }).ok, true)
  assert.equal(decideTerminalWrite({ target: 'cancelled', facts: facts({ status: 'cancelling' }), proof }).ok, false)
  assert.equal(decideTerminalWrite({ target: 'completed', facts: facts({ commandId: 'cmd-2' }), proof }).ok, false)
  assert.equal(decideTerminalWrite({ target: 'completed', facts: facts({ status: 'cancelled' }), proof }).ok, false)
  assert.equal(
    decideTerminalWrite({ target: 'completed', facts: facts({ launchId: 'launch-2' }), proof }).ok,
    false,
    'a newer launch cannot be closed by an older proof',
  )
})

test('pre-intent rows (no launch id) may finish on their command identity alone', () => {
  const legacy = facts({ launchId: null, launchPhase: 'none', stopEpoch: 0, stopAttemptToken: null })
  const proof = { kind: 'command_exited' as const, launchId: null, commandId: 'cmd-1' }
  assert.equal(decideTerminalWrite({ target: 'completed', facts: legacy, proof }).ok, true)
  // But a launch id in the row cannot be closed by a null-launch proof.
  assert.equal(decideTerminalWrite({ target: 'completed', facts: facts(), proof }).ok, false)
})

test('a refused decision never reaches the writer', async () => {
  let writes = 0
  const writer: TerminalWriter = {
    async write() {
      writes += 1
      return true
    },
  }
  const result = await markTerminal(writer, {
    taskId: 't1',
    target: 'failed',
    facts: facts({ status: 'cancelled' }),
    proof: { kind: 'never_launched' },
  })
  assert.equal(result.ok, false)
  assert.equal(writes, 0)
})

test('two workers, one stale epoch: only the current one writes', async () => {
  // Row stand-in: the writer is conditional on the observed facts.
  let row: { status: string; epoch: number; token: string | null; commandId: string } = {
    status: 'cancelling',
    epoch: 4,
    token: 'tok-1',
    commandId: 'cmd-1',
  }
  const writer: TerminalWriter = {
    async write(input) {
      if (row.status !== input.facts.status) return false
      if (row.epoch !== input.facts.stopEpoch) return false
      if (row.token !== (input.claim ? input.claim.token : row.token)) return false
      if (row.commandId !== input.facts.commandId) return false
      row = { ...row, status: input.target }
      return true
    },
  }
  const proof = { kind: 'signal_verified' as const, launchId: 'launch-1', commandId: 'cmd-1' }
  const stale = await markTerminal(writer, {
    taskId: 't1',
    target: 'cancelled',
    facts: facts({ status: 'cancelling', stopEpoch: 3, stopAttemptToken: 'tok-0' }),
    proof,
    claim: { token: 'tok-0', epoch: 3, launchId: 'launch-1' },
  })
  assert.equal(stale.ok, false, 'the stale worker must not free the lock')

  const current = await markTerminal(writer, {
    taskId: 't1',
    target: 'cancelled',
    facts: facts({ status: 'cancelling' }),
    proof,
    claim: CLAIM,
  })
  assert.equal(current.ok, true)
  assert.equal(row.status, 'cancelled')
})

test('the writer sends one conditional statement with every lifecycle condition', async () => {
  const queries: Array<{ text: string; values: unknown[] }> = []
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    queries.push({ text: strings.join('?'), values })
    return Promise.resolve([{ id: 't1' }])
  }) as SqlTag
  const writer = createSqlTerminalWriter(sql)
  const input: TerminalWrite = {
    taskId: 't1',
    target: 'cancelled',
    facts: facts({ status: 'cancelling' }),
    proof: { kind: 'signal_verified', launchId: 'launch-1', commandId: 'cmd-1' },
    claim: CLAIM,
  }
  assert.equal(await writer.write(input), true)

  assert.equal(queries.length, 1, 'one statement, no read-then-write')
  const { text, values } = queries[0]
  for (const clause of [
    "status = ?",
    "status = ?\n",
    "checkpoint->>'launchId'",
    "checkpoint->>'launchPhase'",
    "checkpoint->>'stopEpoch'",
    "checkpoint->>'stopAttemptToken'",
    "checkpoint->>'commandId'",
    'RETURNING id',
  ]) {
    assert.ok(text.includes(clause), `missing clause: ${clause}`)
  }
  assert.ok(values.includes('launch-1'), 'the launch id is a bound value')
  assert.ok(values.includes('cancelling'), 'the expected status is a bound value')
  assert.ok(values.includes('tok-1'), 'the attempt token is a bound value')
  assert.ok(values.includes('4'), 'the epoch is bound as text')
})
