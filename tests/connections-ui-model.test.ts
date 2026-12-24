import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  CALL_COPY,
  POLICY_COPY,
  RISK_COPY,
  STATUS_COPY,
  accountLine,
  decisionPayload,
  mayRunTools,
  mayTest,
  pendingCalls,
  probeSummary,
  providerCopy,
  relativeTime,
  splitScopes,
  type CallView,
  type ConnectionView,
  type ScopeView,
} from '../src/features/connections/model.ts'

const DECLARED: ScopeView[] = [
  { id: 'deployments:read', risk: 'read', label: 'قراءة عمليات النشر' },
  { id: 'deployments:cancel', risk: 'write', label: 'إلغاء نشر' },
]

function connection(overrides: Partial<ConnectionView> = {}): ConnectionView {
  return {
    id: 'conn-1',
    integrationId: 'vercel',
    projectId: null,
    label: null,
    status: 'connected',
    authKind: 'token',
    grantedScopes: ['deployments:read'],
    approvalPolicy: 'auto_read',
    accountLabel: 'owner',
    lastError: null,
    lastProbeAt: '2026-02-01T00:00:00.000Z',
    hasCredential: true,
    ...overrides,
  }
}

test('every state has an Arabic label, a tone and a hint', () => {
  for (const [status, copy] of Object.entries(STATUS_COPY)) {
    assert.ok(copy.label.length > 0, status)
    assert.match(copy.label, /[\u0600-\u06FF]/, `${status} label must be Arabic`)
    assert.ok(['idle', 'wait', 'ok', 'bad'].includes(copy.tone))
    assert.ok(copy.hint.length > 0)
  }
  assert.equal(STATUS_COPY.connected.tone, 'ok')
  assert.equal(STATUS_COPY.expired.tone, 'bad')
})

test('policies and risks are described, not numbered', () => {
  assert.match(POLICY_COPY.deny_writes.hint, /تُرفض/)
  assert.match(POLICY_COPY.auto_read.hint, /موافقتك/)
  assert.equal(RISK_COPY.deploy, 'نشر')
  assert.equal(CALL_COPY.pending.tone, 'wait')
})

test('the screen splits scopes into granted and missing, and never invents one', () => {
  const split = splitScopes(['deployments:read', 'not:declared'], DECLARED)
  assert.deepEqual(split.granted.map((scope) => scope.id), ['deployments:read'])
  assert.deepEqual(split.missing.map((scope) => scope.id), ['deployments:cancel'])
})

test('actions are offered only where they can mean something', () => {
  assert.equal(mayRunTools(connection()), true)
  assert.equal(mayRunTools(connection({ status: 'expired' })), false)
  assert.equal(mayRunTools(connection({ grantedScopes: [] })), false)
  assert.equal(mayTest(connection()), true)
  assert.equal(mayTest(connection({ hasCredential: false })), false)
  assert.equal(mayTest(connection({ status: 'expired' })), false)
})

test('only pending calls are presented as awaiting a decision', () => {
  const calls: CallView[] = [
    { id: '1', tool: 'a', scope: 's', risk: 'read', status: 'pending', actor: 'agent', createdAt: 'x', decidedBy: null, error: null },
    { id: '2', tool: 'b', scope: 's', risk: 'read', status: 'executed', actor: 'agent', createdAt: 'x', decidedBy: 'me', error: null },
  ]
  assert.deepEqual(pendingCalls(calls).map((call) => call.id), ['1'])
})

test('the account line never hides who is connected', () => {
  assert.match(accountLine(connection()), /owner/)
  assert.match(accountLine(connection({ accountLabel: null })), /غير معروف/)
  assert.match(accountLine(connection({ label: 'الإنتاج' })), /الإنتاج/)
})

test('times read as Arabic relative phrases, including the never-probed case', () => {
  const now = new Date('2026-02-01T12:00:00.000Z')
  assert.equal(relativeTime(null, now), 'لم يُفحص بعد')
  assert.equal(relativeTime('2026-02-01T11:59:30.000Z', now), 'قبل لحظات')
  assert.equal(relativeTime('2026-02-01T11:30:00.000Z', now), 'قبل 30 دقيقة')
  assert.equal(relativeTime('2026-02-01T09:00:00.000Z', now), 'قبل 3 ساعة')
  assert.equal(relativeTime('garbage', now), 'وقت غير معروف')
})

test('each provider states its own way of authorizing', () => {
  assert.equal(providerCopy('vercel').auth, 'oauth')
  assert.equal(providerCopy('neon').auth, 'token')
  assert.match(providerCopy('neon').help, /Neon/)
  assert.equal(providerCopy('unknown').name, 'unknown')
})

test('the stylesheet is RTL by construction and mobile first', () => {
  const css = readFileSync(new URL('../src/features/connections/connections.css', import.meta.url), 'utf8')
  assert.ok(!/margin-left|margin-right|padding-left|padding-right|left:|right:/.test(css), 'use logical properties')
  assert.match(css, /min-inline-size: 0/)
  assert.match(css, /@media \(min-width: 720px\)/)
  assert.match(css, /overflow-wrap: anywhere/)
})

test('a probe result tells the truth about what happened', () => {
  const ok = probeSummary({
    ok: true,
    account: 'mn625237-cyber',
    reason: null,
    auditRecorded: true,
    callId: 'call-1',
    connectionId: 'c1',
  })
  assert.equal(ok.tone, 'ok')
  assert.match(ok.headline, /mn625237-cyber/)
  assert.match(ok.detail, /سجل التدقيق/)

  const unlogged = probeSummary({
    ok: true,
    account: null,
    reason: null,
    auditRecorded: false,
    callId: null,
    connectionId: 'c1',
  })
  assert.match(unlogged.detail, /لم يُثبت تسجيل الفحص/, 'a probe without an audit row is not claimed as audited')

  const rejected = probeSummary({
    ok: false,
    account: null,
    reason: 'credential_rejected',
    auditRecorded: true,
    callId: 'call-2',
    connectionId: 'c1',
  })
  assert.equal(rejected.tone, 'bad')
  assert.match(rejected.headline, /رفض المزوّد/)
  assert.match(rejected.detail, /مسجّلة/)
})

test('a decision always carries the fingerprint of its own operation', () => {
  const call: CallView = {
    id: 'call-1',
    tool: 'vercel.deployment.cancel',
    scope: 'deployments:cancel',
    risk: 'write',
    status: 'pending',
    actor: 'agent',
    createdAt: '2026-02-01T00:00:00.000Z',
    fingerprint: 'a'.repeat(64),
    expiresAt: '2026-02-01T00:15:00.000Z',
    decidedBy: null,
    error: null,
  }
  assert.deepEqual(decisionPayload(call, 'approve'), { decision: 'approve', fingerprint: 'a'.repeat(64) })
  assert.deepEqual(decisionPayload(call, 'reject'), { decision: 'reject', fingerprint: 'a'.repeat(64) })
  assert.equal(CALL_COPY.expired.tone, 'idle')
  assert.equal(CALL_COPY.executing.tone, 'wait')
})
