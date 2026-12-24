import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  claimsTarget,
  isActiveStatus,
  settleActiveClaim,
  settleTerminalClaim,
  settledConflictBody,
} from '../api/_lib/task-response.ts'

const pollRoute = readFileSync('api/_lib/routes/tasks-id.ts', 'utf8')
const createRoute = readFileSync('api/_lib/routes/tasks.ts', 'utf8')

test('a won transition may claim its target status', () => {
  for (const target of ['completed', 'failed', 'cancelled']) {
    const claim = settleTerminalClaim({ won: true, target, actualStatus: null })
    assert.deepEqual(claim, { status: target, claimed: 'target' })
    assert.equal(claimsTarget(claim, target), true)
  }
})

test('a lost CAS due to a concurrent cancel reports cancelled, not the target', () => {
  // (a) The cancel route won while this request was finalizing.
  const claim = settleTerminalClaim({ won: false, target: 'failed', actualStatus: 'cancelled' })
  assert.deepEqual(claim, { status: 'cancelled', claimed: 'actual' })
  assert.equal(claimsTarget(claim, 'failed'), false)
})

test('a lost CAS due to another poll reports that poll result', () => {
  // (b) Another poll finished the task first.
  for (const actual of ['completed', 'failed']) {
    const claim = settleTerminalClaim({ won: false, target: 'completed', actualStatus: actual })
    assert.equal(claim.status, actual)
    assert.equal(claim.claimed, 'actual')
    assert.equal(claimsTarget(claim, 'completed'), false)
  }
})

test('a lost CAS on an active row never invents a terminal status', () => {
  // (c) The row moved (queued -> running, or into cancelling) before the write.
  for (const actual of ['running', 'queued', 'cancelling']) {
    const claim = settleTerminalClaim({ won: false, target: 'failed', actualStatus: actual })
    assert.equal(claim.status, actual)
    assert.equal(claim.claimed, 'actual')
  }
})

test('a lost CAS without a readable row reports unknown, not the target', () => {
  for (const actual of [null, undefined, '']) {
    const claim = settleTerminalClaim({ won: false, target: 'completed', actualStatus: actual })
    assert.deepEqual(claim, { status: 'unknown', claimed: 'unknown' })
  }
})

test('no lost CAS can ever claim the target status', () => {
  const targets = ['completed', 'failed', 'cancelled']
  const actuals = [null, 'queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled', '']
  for (const target of targets) {
    for (const actualStatus of actuals) {
      const claim = settleTerminalClaim({ won: false, target, actualStatus })
      assert.notEqual(claim.claimed, 'target', `${target} <- ${String(actualStatus)}`)
    }
  }
})

test('a lost CAS in the result-failure branch reports cancelling, not running', () => {
  // The result-failure path used to answer `running` for any lost CAS.
  for (const actual of ['cancelling', 'completed', 'failed']) {
    const claim = settleTerminalClaim({ won: false, target: 'failed', actualStatus: actual })
    assert.equal(claim.status, actual, actual)
    assert.notEqual(claim.status, 'running', `${actual} must not be reported as running`)
    assert.equal(claimsTarget(claim, 'failed'), false, actual)
  }
})

test('a non-terminal claim follows the row, so cancelling is never rewritten as running', () => {
  for (const actual of ['cancelling', 'completed', 'failed', 'queued', 'running']) {
    assert.deepEqual(
      settleActiveClaim({ claimed: 'running', actualStatus: actual }),
      { status: actual, verified: true },
      actual,
    )
  }
})

test('a row that cannot be read makes the claim unknown instead of an unverified running', () => {
  for (const missing of [null, undefined, '']) {
    const claim = settleActiveClaim({ claimed: 'running', actualStatus: missing })
    assert.deepEqual(claim, { status: 'unknown', verified: false }, String(missing))
  }
})

test('the unverified read branch keeps its reason when the CAS was lost', () => {
  const start = pollRoute.indexOf("if (readVerdict?.kind === 'unverified')")
  const end = pollRoute.indexOf('if (readViolations.length > 0)', start)
  assert.ok(start > 0 && end > start, 'the unverified branch must exist')
  const block = pollRoute.slice(start, end)
  assert.match(block, /errorMessage = won \? reason : \(lost\?\.error_message \?\? reason\)/)
})

test('only an active status may be handed to the client as the project task', () => {
  assert.equal(isActiveStatus('queued'), true)
  assert.equal(isActiveStatus('running'), true)
  assert.equal(isActiveStatus('cancelling'), true)
  for (const status of ['completed', 'failed', 'cancelled', 'unknown', null, undefined]) {
    assert.equal(isActiveStatus(status), false, String(status))
  }
})

test('a lost create CAS answers with the contract the client reads', () => {
  // A still-active row: the client must lock onto this task.
  const active = settledConflictBody({
    taskId: 'task-1',
    status: 'running',
    mode: 'read',
    error: 'تعذّر التحقق من وضع القراءة.',
    activeTaskId: 'task-1',
  })
  assert.equal(active.message, 'تعذّر التحقق من وضع القراءة.', 'the client shows `message`')
  assert.equal(active.activeTaskId, 'task-1', 'the client locks onto `activeTaskId`')
  assert.equal(active.status, 'running')
  assert.equal(active.confirmed, false)

  // A finished row: the project is free, so nothing may be locked.
  for (const status of ['cancelled', 'failed', 'completed']) {
    const finished = settledConflictBody({
      taskId: 'task-1',
      status,
      mode: 'read',
      error: 'تعذّر التحقق من وضع القراءة.',
      activeTaskId: 'task-1',
    })
    assert.equal(finished.status, status)
    assert.equal('activeTaskId' in finished, false, `${status} must not lock the project`)
    assert.equal(typeof finished.message, 'string')
  }

  // An unreadable row: no status may be invented.
  const unknown = settledConflictBody({
    taskId: 'task-1',
    status: null,
    mode: 'read',
    error: 'تعذّر التحقق.',
    activeTaskId: 'task-1',
  })
  assert.equal(unknown.status, 'unknown')
  assert.equal('activeTaskId' in unknown, false)
})

test('the create route builds its 409 from that helper', () => {
  const blocks = createRoute.match(/settledConflictBody\(\{[\s\S]*?\}\)/g) ?? []
  assert.ok(blocks.length >= 1, 'the create route must use the shared body')
  for (const block of blocks) {
    assert.match(block, /activeTaskId: isActiveStatus\(current\?\.status\) \? taskId : null/)
  }
})

test('the result-failure branch settles instead of assuming running', () => {
  const start = pollRoute.indexOf('const finished = exit\n                ? await markTerminalTask({')
  assert.ok(start > 0, 'the result-failure branch must exist')
  const end = pollRoute.indexOf('}', pollRoute.indexOf('errorMessage = lost?.error_message ?? errorMessage', start))
  const block = pollRoute.slice(start, end)
  assert.doesNotMatch(block, /status = finished\.ok \? 'failed' : 'running'/)
  assert.match(block, /const lost = finished\.ok \? null : await getTaskForUser\(taskId, session\.sub\)/)
  assert.match(block, /won: finished\.ok,\s*target: 'failed',\s*actualStatus: lost\?\.status,/)
})

test('the shared response aligns a running claim with the row', () => {
  const start = pollRoute.indexOf('let stateUnverified = false')
  assert.ok(start > 0, 'the tail alignment block must exist')
  const block = pollRoute.slice(start, pollRoute.indexOf('const messages = await listMessages', start))
  assert.match(block, /const current = await getTaskForUser\(taskId, session\.sub\)/)
  assert.match(block, /const settled = settleActiveClaim\(\{ claimed: status, actualStatus: current\?\.status \}\)/)
  assert.match(block, /stateUnverified = !settled\.verified/)
  assert.match(block, /if \(settled\.status !== status\) \{\s*status = settled\.status/)
})

test('the violated-read branch reads the row before claiming failed', () => {
  const start = pollRoute.indexOf('if (readViolations.length > 0)')
  const end = pollRoute.indexOf('const messages = await listMessages', start)
  assert.ok(start > 0 && end > start, 'the violated branch must exist')
  const block = pollRoute.slice(start, end)
  assert.match(block, /const lost = won \? null : await getTaskForUser\(taskId, session\.sub\)/)
  assert.match(block, /settleTerminalClaim\(\{ won, target: 'failed', actualStatus: lost\?\.status \}\)/)
  assert.doesNotMatch(block, /\bstatus = 'failed'/, 'failed must not be claimed unconditionally')
})

test('the completed branch settles the claim before any completion side effect', () => {
  const start = pollRoute.indexOf('if (!won) {', pollRoute.indexOf('target: \'completed\''))
  const block = pollRoute.slice(start, pollRoute.indexOf("status = 'completed'", start))
  assert.match(block, /getTaskForUser\(taskId, session\.sub\)/)
  assert.match(block, /settleTerminalClaim\(\{ won, target: 'completed', actualStatus: lost\?\.status \}\)/)
  assert.match(block, /error: lost\?\.error_message \?\? null/)
  assert.doesNotMatch(block, /status: 'completed'/, 'the loss payload must not claim completed')
  // The winning path sets the status only after the loss branch has returned.
  const wonAt = pollRoute.indexOf("status = 'completed'")
  assert.ok(wonAt > start, 'status = completed must follow the loss branch')
  assert.ok(
    pollRoute.indexOf('updateFinalCheckpoint({ taskId, status: \'completed\'') > wonAt,
    'completion side effects must follow the proven transition',
  )
})

test('the missing-baseline branch reports the row status when its write loses', () => {
  const start = createRoute.indexOf("if (mode === 'read' && !isTreeHash(baselineTree))")
  const block = createRoute.slice(start, createRoute.indexOf('const args = buildOpencodeArgs', start))
  assert.match(block, /const finished = await markTerminalTask\(\{/)
  assert.match(block, /if \(!finished\.ok\) \{/)
  assert.match(block, /const current = await getTaskForUser\(taskId, session\.sub\)/)
  assert.match(block, /settledConflictBody\(\{/)
  assert.match(block, /status: current\?\.status \?\? null/)
  const lostBlock = block.slice(block.indexOf('if (!finished.ok) {'), block.indexOf('return json({ taskId, status: \'failed\''))
  assert.doesNotMatch(lostBlock, /status: 'failed'/, 'a lost write must not claim failed')
})

test('a lost CAS never writes running over a cancelling row', () => {
  const calls = pollRoute.match(/updateTaskStatus\(\{[\s\S]*?\}\)/g) ?? []
  assert.ok(calls.length > 0)
  for (const call of calls) {
    const expected = call.match(/expectedStatuses: \[([^\]]*)\]/)
    assert.ok(expected, `every write must be conditional: ${call.slice(0, 60)}`)
    assert.doesNotMatch(expected![1], /cancelling/, 'cancelling must never be rewritten as running')
  }
})

test('the tail state read is best effort: a failure keeps the last active status', () => {
  const start = pollRoute.indexOf('let stateUnverified = false')
  const end = pollRoute.indexOf('const messages = await listMessages', start)
  assert.ok(start > 0 && end > start, 'the tail alignment block must exist')
  const block = pollRoute.slice(start, end)
  assert.match(block, /try \{/, 'the read must be guarded')
  assert.match(block, /\} catch \{/, 'a failed read must not fail the poll')
  assert.match(block, /stateUnverified = true/)
  assert.match(block, /errorMessage = errorMessage \?\? STATE_UNVERIFIED_MESSAGE/)
  assert.doesNotMatch(block, /status = 'failed'|status = 'completed'/, 'no status may be invented')
})

test('the response tells the client when the state was not re-checked', () => {
  assert.match(pollRoute, /stateUnverified: stateUnverified \|\| status === 'unknown'/)
})
