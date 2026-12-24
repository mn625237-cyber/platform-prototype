import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { claimUnconfirmedNotice, type NoticeSql } from '../api/_lib/task-notice.ts'
import {
  decideRunAction,
  reconcileRun,
  type RunObservationKind,
  type RunOwnership,
  type RunStatus,
} from '../api/_lib/run-observation.ts'

const poll = readFileSync(new URL('../api/tasks/[id]/index.ts', import.meta.url), 'utf8')

const base = { hasExecReference: true, ownership: 'unknown' as RunOwnership, timeoutExpired: false }

test('a readable exit settles; the caller classifies it', () => {
  const decision = reconcileRun({ ...base, status: 'running', observation: 'exited', exitCode: 1 })
  assert.equal(decision.action, 'settle')
  assert.equal(decision.proof, 'command_exited')
  assert.equal(decision.reason, 'command_exited')
  assert.equal(decision.audit.exitCode, 1)
})

test('an authoritative absence fails a running row and cancels a cancelling one', () => {
  assert.deepEqual(
    (({ action, target, proof, reason }) => ({ action, target, proof, reason }))(
      reconcileRun({ ...base, status: 'running', observation: 'absent' }),
    ),
    { action: 'finalize', target: 'failed', proof: 'command_gone', reason: 'command_gone' },
  )
  assert.equal(reconcileRun({ ...base, status: 'cancelling', observation: 'absent' }).target, 'cancelled')
  assert.equal(reconcileRun({ ...base, status: 'cancelling', observation: 'absent' }).proof, 'cancel_exited')
})

test('a dead sandbox closes both kinds of rows', () => {
  assert.equal(reconcileRun({ ...base, status: 'running', observation: 'sandbox_down' }).proof, 'sandbox_down')
  assert.equal(reconcileRun({ ...base, status: 'cancelling', observation: 'sandbox_down' }).target, 'cancelled')
})

test('an unreadable record never closes anything, and always tells the user', () => {
  for (const status of ['running', 'cancelling'] as RunStatus[]) {
    for (const timeoutExpired of [false, true]) {
      const decision = reconcileRun({ ...base, status, observation: 'unknown', timeoutExpired })
      assert.equal(decision.action, 'hold', `${status}/${timeoutExpired}`)
      assert.equal(decision.target, null)
      assert.equal(decision.proof, null)
      assert.equal(decision.reason, 'transport_failure')
      assert.equal(decision.notice, 'transport')
    }
  }
})

test('a live exec is held silently, and only the deadline may speak', () => {
  const quiet = reconcileRun({ ...base, status: 'running', observation: 'running' })
  assert.equal(quiet.action, 'hold')
  assert.equal(quiet.notice, 'none')
  assert.equal(quiet.reason, 'still_running')
  const expired = reconcileRun({ ...base, status: 'running', observation: 'running', timeoutExpired: true })
  assert.equal(expired.action, 'hold')
  assert.equal(expired.notice, 'stop_unconfirmed')
  assert.equal(expired.reason, 'timeout_expired')
})

test('cancelling + exited + foreign is a hold, not a cancelled row', () => {
  // The exact ordering bug: a cancel request plus a readable exit used to
  // finalize as `cancelled` before ownership was consulted.
  const foreign = reconcileRun({
    ...base,
    status: 'cancelling',
    observation: 'exited',
    ownership: 'foreign',
  })
  assert.equal(foreign.action, 'hold')
  assert.equal(foreign.target, null)
  assert.equal(foreign.proof, null)
  assert.equal(foreign.reason, 'foreign_process')
  assert.equal(foreign.notice, 'transport')

  // The same facts with a proven ownership do close the row.
  const ours = reconcileRun({ ...base, status: 'cancelling', observation: 'exited', ownership: 'ours' })
  assert.equal(ours.action, 'finalize')
  assert.equal(ours.target, 'cancelled')
  assert.equal(ours.proof, 'cancel_exited')
})

test('an exec whose ownership cannot be proven is never closed', () => {
  for (const observation of ['exited', 'unknown'] as RunObservationKind[]) {
    const decision = reconcileRun({ ...base, status: 'running', observation, ownership: 'foreign' })
    assert.equal(decision.action, 'hold', observation)
    assert.equal(decision.reason, 'foreign_process')
  }
  // Ownership that is ours, or absent knowledge, does not block an exit.
  assert.equal(reconcileRun({ ...base, status: 'running', observation: 'exited', ownership: 'ours' }).action, 'settle')
})

test('a row with no exec reference is held with a notice, never closed', () => {
  const decision = reconcileRun({ ...base, status: 'running', observation: 'unknown', hasExecReference: false })
  assert.equal(decision.action, 'hold')
  assert.equal(decision.reason, 'no_exec_reference')
  assert.equal(decision.notice, 'transport')
})

test('reconciliation never restarts a task and never completes one', () => {
  const statuses: RunStatus[] = ['running', 'cancelling']
  const observations: RunObservationKind[] = ['exited', 'absent', 'sandbox_down', 'unknown', 'running']
  const ownerships: RunOwnership[] = ['ours', 'foreign', 'unknown']
  for (const status of statuses) {
    for (const observation of observations) {
      for (const ownership of ownerships) {
        for (const timeoutExpired of [false, true]) {
          for (const hasExecReference of [true, false]) {
            const decision = reconcileRun({ status, observation, ownership, timeoutExpired, hasExecReference })
            assert.notEqual(decision.target, 'completed' as never)
            assert.ok(['settle', 'finalize', 'hold'].includes(decision.action))
            if (decision.action === 'hold') assert.equal(decision.target, null, 'a hold never changes status')
            if (ownership === 'foreign' && observation !== 'absent' && observation !== 'sandbox_down') {
              // Foreign ownership blocks every conclusion drawn from the exec itself.
              assert.equal(decision.action, 'hold', `${status}/${observation}/foreign`)
            }
            // Deterministic: the same facts always produce the same decision.
            assert.deepEqual(
              reconcileRun({ status, observation, ownership, timeoutExpired, hasExecReference }),
              decision,
            )
          }
        }
      }
    }
  }
})

test('the poll adapter and the table agree on every combination', () => {
  const cases = [
    { command: 'exited' as const, sandbox: 'up' as const },
    { command: 'absent' as const, sandbox: 'up' as const },
    { command: 'unknown' as const, sandbox: 'down' as const },
    { command: 'unknown' as const, sandbox: 'unknown' as const },
    { command: 'unknown' as const, sandbox: 'up' as const },
    { command: 'running' as const, sandbox: 'up' as const },
  ]
  for (const c of cases) {
    for (const timeoutExpired of [false, true]) {
      const adapter = decideRunAction({ ...c, timeoutExpired })
      const observation: RunObservationKind =
        c.command === 'exited'
          ? 'exited'
          : c.command === 'absent'
            ? 'absent'
            : c.command === 'running'
              ? 'running'
              : c.sandbox === 'down'
                ? 'sandbox_down'
                : 'unknown'
      const table = reconcileRun({ ...base, status: 'running', observation, timeoutExpired })
      const expected =
        table.action === 'settle'
          ? 'settle'
          : table.action === 'finalize'
            ? 'fail'
            : table.notice === 'none'
              ? 'wait'
              : 'notice'
      assert.equal(adapter.kind, expected, `${c.command}/${c.sandbox}/${timeoutExpired}`)
    }
  }
})

test('the notice writer stores the audit record inside the same CAS update', async () => {
  const calls: Array<{ text: string; values: unknown[] }> = []
  const sql: NoticeSql = (strings, ...values) => {
    calls.push({ text: strings.join('?'), values })
    return Promise.resolve([{ id: 'task-1' }])
  }
  const first = await claimUnconfirmedNotice(sql, {
    taskId: 'task-1',
    errorMessage: 'held',
    checkpoint: { commandId: 'cmd-1' },
    audit: { reason: 'transport_failure', observed: 'unknown', at: '2026-01-01T00:00:00.000Z' },
  })
  assert.equal(first, true)
  assert.equal(calls.length, 1)
  const written = JSON.parse(String(calls[0].values[1])) as Record<string, unknown>
  assert.equal(written.stopUnconfirmed, true)
  assert.equal(written.commandId, 'cmd-1')
  assert.deepEqual(written.reconcile, {
    reason: 'transport_failure',
    observed: 'unknown',
    at: '2026-01-01T00:00:00.000Z',
  })
  // The flag is still the predicate, so a second poll cannot speak twice.
  assert.match(calls[0].text, /stopUnconfirmed/) 
  assert.match(calls[0].text, /status = 'running'/)
})

test('the poll records what it observed with every notice', () => {
  assert.match(poll, /audit: \{\s*reason: action\.reason,\s*observed: params\.command,\s*sandbox: params\.sandbox,/)
  assert.match(poll, /markRunUnconfirmed\(\{\s*taskId,\s*errorMessage: STOP_UNCONFIRMED_MESSAGE,\s*checkpoint,\s*audit:/)
})

test('the poll never restarts a run and never releases the project on its own', () => {
  // Reconciliation is read-only about execution: no launch, no retry, no unlock.
  for (const forbidden of ['runOpencodeCommand', 'createGuardedTask', 'startTask', 'retryTask', 'DELETE FROM tasks']) {
    assert.equal(poll.includes(forbidden), false, forbidden)
  }
  assert.match(poll, /settleUnreadableRun\(/)
})
