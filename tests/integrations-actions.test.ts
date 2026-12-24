import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decideAction, requestAction, requiresApproval, type Executor } from '../api/_lib/integrations/actions.ts'
import type { SqlLike } from '../api/_lib/integrations/store.ts'

/**
 * A recorded fake of the two action queries. It is a dependency fake, not a stub
 * of our own code: the gate, the transition rules and the refusal reasons all run
 * for real.
 */

const NOW = '2026-01-01T00:00:00.000Z'
const USER_UUID = '11111111-1111-4111-8111-111111111111'
const GITHUB_ID = 7

type Row = {
  id: string
  integration_id: string
  action: string
  risk: string
  status: string
  actor: string
  requested_by: string | null
  decided_by: string | null
  payload: unknown
  result: unknown
  created_at: string
  decided_at: string | null
  executed_at: string | null
}

function fakeDb() {
  const rows: Row[] = []
  let seq = 0
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('<>')
    if (/INSERT INTO integration_actions/.test(text)) {
      const [integrationId, action, risk, actor, requestedBy, payload] = values
      const row: Row = {
        id: `act-${++seq}`,
        integration_id: String(integrationId),
        action: String(action),
        risk: String(risk),
        status: 'pending',
        actor: String(actor),
        requested_by: requestedBy === null ? null : GITHUB_ID === Number(requestedBy) ? USER_UUID : null,
        decided_by: null,
        payload: JSON.parse(String(payload)),
        result: null,
        created_at: NOW,
        decided_at: null,
        executed_at: null,
      }
      rows.push(row)
      return [row]
    }
    if (/UPDATE integration_actions/.test(text) && /decided_at = <>/.test(text)) {
      const [status, decidedBy, at, id] = values
      const row = rows.find((item) => item.id === id && item.status === 'pending')
      if (!row) return []
      row.status = String(status)
      row.decided_by = String(decidedBy)
      row.decided_at = String(at)
      return [row]
    }
    if (/UPDATE integration_actions/.test(text) && /executed_at = <>/.test(text)) {
      const [status, result, at, id] = values
      const row = rows.find((item) => item.id === id && ['pending', 'approved'].includes(item.status))
      if (!row) return []
      row.status = String(status)
      row.result = JSON.parse(String(result))
      row.executed_at = String(at)
      return [row]
    }
    if (/FROM integration_actions WHERE id/.test(text)) {
      const row = rows.find((item) => item.id === values[0])
      return row ? [row] : []
    }
    if (/integration_actions/.test(text)) return [...rows]
    return []
  }) as SqlLike
  return { sql, rows }
}

const ctx = (executors?: Record<string, Executor>) => ({
  sql: fakeDb().sql,
  now: () => new Date(NOW),
  executors,
})

function withDb(executors?: Record<string, Executor>) {
  const db = fakeDb()
  return { db, ctx: { sql: db.sql, now: () => new Date(NOW), executors } }
}

const readScope = { integrationId: 'vercel', scopeId: 'deployments:read', risk: 'read' as const }
const writeScope = { integrationId: 'github', scopeId: 'contents:write', risk: 'write' as const }

test('anything that changes state needs a human', () => {
  assert.equal(requiresApproval('read'), false)
  assert.equal(requiresApproval('write'), true)
  assert.equal(requiresApproval('deploy'), true)
  assert.equal(requiresApproval('secret'), true)
})

test('a write request waits for approval and executes nothing', async () => {
  let executed = 0
  const { ctx: context } = withDb({
    'contents:write': async () => {
      executed += 1
      return { ok: true, detail: 'should not run' }
    },
  })
  const outcome = await requestAction(context, { ...writeScope, actor: 'agent', requestedBy: '7', payload: { branch: 'x' } })
  assert.ok(outcome.ok)
  assert.equal(outcome.kind, 'pending')
  assert.equal(executed, 0, 'no executor may run before approval')
  if (outcome.kind === 'pending') {
    assert.equal(outcome.action.status, 'pending')
    assert.equal(outcome.action.actor, 'agent')
    assert.equal(outcome.action.requestedBy, USER_UUID, 'the GitHub id is resolved to the user row')
    assert.deepEqual(outcome.action.payload, { branch: 'x' })
  }
})

test('a deploy capability that was never declared is refused before any row is written', async () => {
  const { db, ctx: context } = withDb()
  const outcome = await requestAction(context, {
    integrationId: 'vercel',
    scopeId: 'promote',
    risk: 'deploy',
    actor: 'agent',
    requestedBy: '7',
    payload: null,
  })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.reason, 'scope_not_declared')
  assert.equal(db.rows.length, 0)
})

test('a risk that does not match the declared scope is refused', async () => {
  const { db, ctx: context } = withDb()
  const outcome = await requestAction(context, {
    integrationId: 'vercel',
    scopeId: 'deployments:read',
    risk: 'write',
    actor: 'agent',
    requestedBy: '7',
    payload: null,
  })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) assert.equal(outcome.reason, 'risk_mismatch')
  assert.equal(db.rows.length, 0)
})

test('a read without an executor is refused with that reason, not reported as done', async () => {
  const { db, ctx: context } = withDb()
  const outcome = await requestAction(context, { ...readScope, actor: 'agent', requestedBy: '7', payload: null })
  assert.ok(outcome.ok)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind === 'refused') assert.equal(outcome.reason, 'executor_not_implemented')
  assert.equal(db.rows[0].status, 'failed')
  assert.deepEqual(db.rows[0].result, { reason: 'executor_not_implemented' })
})

test('a read with an executor runs once and records the result', async () => {
  let calls = 0
  const { db, ctx: context } = withDb({
    'deployments:read': async () => {
      calls += 1
      return { ok: true, detail: 'ok', data: { deployments: 3 } }
    },
  })
  const outcome = await requestAction(context, { ...readScope, actor: 'user', requestedBy: '7', payload: null })
  assert.ok(outcome.ok)
  assert.equal(outcome.kind, 'executed')
  assert.equal(calls, 1)
  assert.equal(db.rows[0].status, 'executed')
  assert.deepEqual(db.rows[0].result, { detail: 'ok', data: { deployments: 3 } })
})

test('approval without an executor fails the row and says why', async () => {
  const { db, ctx: context } = withDb()
  const requested = await requestAction(context, { ...writeScope, actor: 'agent', requestedBy: '7', payload: null })
  assert.ok(requested.ok && requested.kind === 'pending')
  const actionId = requested.kind === 'pending' ? requested.action.id : ''
  const decided = await decideAction(context, actionId, 'approve', { id: '7', login: 'mn625237-cyber' })
  assert.ok(decided.ok)
  assert.equal(decided.kind, 'refused')
  if (decided.kind === 'refused') assert.equal(decided.reason, 'executor_not_implemented')
  assert.equal(db.rows[0].status, 'failed')
  assert.equal(db.rows[0].decided_by, 'mn625237-cyber')
})

test('approval runs the executor exactly once and records the approver', async () => {
  let calls = 0
  const { db, ctx: context } = withDb({
    'contents:write': async () => {
      calls += 1
      return { ok: true, detail: 'pushed' }
    },
  })
  const requested = await requestAction(context, { ...writeScope, actor: 'agent', requestedBy: '7', payload: null })
  const actionId = requested.ok && requested.kind === 'pending' ? requested.action.id : ''
  const decided = await decideAction(context, actionId, 'approve', { id: '7', login: 'mn625237-cyber' })
  assert.ok(decided.ok)
  assert.equal(decided.kind, 'executed')
  assert.equal(calls, 1)
  assert.equal(db.rows[0].status, 'executed')
  assert.equal(db.rows[0].decided_by, 'mn625237-cyber')
})

test('a rejection never executes anything', async () => {
  let calls = 0
  const { db, ctx: context } = withDb({
    'contents:write': async () => {
      calls += 1
      return { ok: true, detail: 'pushed' }
    },
  })
  const requested = await requestAction(context, { ...writeScope, actor: 'agent', requestedBy: '7', payload: null })
  const actionId = requested.ok && requested.kind === 'pending' ? requested.action.id : ''
  const decided = await decideAction(context, actionId, 'reject', { id: '7', login: 'mn625237-cyber' })
  assert.ok(decided.ok)
  assert.equal(decided.kind, 'refused')
  if (decided.kind === 'refused') assert.equal(decided.reason, 'rejected')
  assert.equal(calls, 0)
  assert.equal(db.rows[0].status, 'rejected')
})

test('a decision on an already decided action is refused', async () => {
  const { ctx: context } = withDb()
  const requested = await requestAction(context, { ...writeScope, actor: 'agent', requestedBy: '7', payload: null })
  const actionId = requested.ok && requested.kind === 'pending' ? requested.action.id : ''
  await decideAction(context, actionId, 'reject', { id: '7', login: 'mn' })
  const again = await decideAction(context, actionId, 'approve', { id: '7', login: 'mn' })
  assert.equal(again.ok, false)
  if (!again.ok) assert.equal(again.reason, 'not_pending')
})

test('an approval without an identified human is refused', async () => {
  const { ctx: context } = withDb({ 'contents:write': async () => ({ ok: true, detail: 'pushed' }) })
  const requested = await requestAction(context, { ...writeScope, actor: 'agent', requestedBy: '7', payload: null })
  const actionId = requested.ok && requested.kind === 'pending' ? requested.action.id : ''
  const decided = await decideAction(context, actionId, 'approve', null)
  assert.equal(decided.ok, false)
  if (!decided.ok) assert.equal(decided.reason, 'approval_requires_human')
})

test('an unknown action id or integration is refused', async () => {
  const { ctx: context } = withDb()
  const missing = await decideAction(context, 'nope', 'approve', { id: '7', login: 'mn' })
  assert.equal(missing.ok, false)
  const unknown = await requestAction(context, {
    integrationId: 'aws',
    scopeId: 'anything:read',
    risk: 'read',
    actor: 'agent',
    requestedBy: null,
    payload: null,
  })
  assert.equal(unknown.ok, false)
  if (!unknown.ok) assert.equal(unknown.reason, 'unknown_integration')
})

test('the gate ships with no executor at all in this phase', async () => {
  const outcome = await requestAction(ctx(), { ...readScope, actor: 'agent', requestedBy: null, payload: null })
  assert.ok(outcome.ok)
  assert.equal(outcome.kind, 'refused')
})

test('a GitHub id with no user row records a null requester instead of failing the insert', async () => {
  const { db, ctx: context } = withDb()
  const outcome = await requestAction(context, {
    ...writeScope,
    actor: 'agent',
    requestedBy: 999999,
    payload: null,
  })
  assert.ok(outcome.ok && outcome.kind === 'pending')
  assert.equal(db.rows[0].requested_by, null)
})

test('an executor that throws is recorded as a failure, not left pending', async () => {
  const { db, ctx: context } = withDb({
    'contents:write': async () => {
      throw new Error('provider exploded')
    },
  })
  const requested = await requestAction(context, { ...writeScope, actor: 'agent', requestedBy: GITHUB_ID, payload: null })
  const actionId = requested.ok && requested.kind === 'pending' ? requested.action.id : ''
  const decided = await decideAction(context, actionId, 'approve', { id: 'u1', login: 'mn625237-cyber' })
  assert.ok(decided.ok)
  assert.equal(decided.kind, 'refused')
  if (decided.kind === 'refused') assert.equal(decided.reason, 'executor_error')
  assert.equal(db.rows[0].status, 'failed')
  assert.deepEqual(db.rows[0].result, { reason: 'executor_error' })
})

test('approving a read is refused: a read never needed a human, and re-running one is not an approval', async () => {
  let calls = 0
  const { db, ctx: context } = withDb({
    'deployments:read': async () => {
      calls += 1
      return { ok: true, detail: 'ok' }
    },
  })
  // Force a stuck read row, as if the process died between the call and the write.
  db.rows.push({
    id: 'stuck-read',
    integration_id: 'vercel',
    action: 'deployments:read',
    risk: 'read',
    status: 'pending',
    actor: 'agent',
    requested_by: null,
    decided_by: null,
    payload: null,
    result: null,
    created_at: NOW,
    decided_at: null,
    executed_at: null,
  })
  const decided = await decideAction(context, 'stuck-read', 'approve', { id: 'u1', login: 'mn' })
  assert.equal(decided.ok, false)
  if (!decided.ok) assert.equal(decided.reason, 'approval_not_required')
  assert.equal(calls, 0)
  assert.equal(db.rows[0].status, 'pending')
})

test('a rejection without an identified human is refused, because the audit row needs an author', async () => {
  const { ctx: context } = withDb()
  const requested = await requestAction(context, { ...writeScope, actor: 'agent', requestedBy: GITHUB_ID, payload: null })
  const actionId = requested.ok && requested.kind === 'pending' ? requested.action.id : ''
  const decided = await decideAction(context, actionId, 'reject', null)
  assert.equal(decided.ok, false)
  if (!decided.ok) assert.equal(decided.reason, 'approval_requires_human')
})

test('a held action whose integration left the catalog is refused, not crashed on', async () => {
  const { db, ctx: context } = withDb({ 'contents:write': async () => ({ ok: true, detail: 'pushed' }) })
  db.rows.push({
    id: 'orphan',
    integration_id: 'aws',
    action: 'contents:write',
    risk: 'write',
    status: 'pending',
    actor: 'agent',
    requested_by: null,
    decided_by: null,
    payload: null,
    result: null,
    created_at: NOW,
    decided_at: null,
    executed_at: null,
  })
  const decided = await decideAction(context, 'orphan', 'approve', { id: 'u1', login: 'mn' })
  assert.equal(decided.ok, false)
  if (!decided.ok) assert.equal(decided.reason, 'unknown_integration')
})
