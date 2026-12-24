import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  actionStatusLabel,
  actorLabel,
  availabilityCopy,
  canVerify,
  pendingActions,
  probeSummary,
  reasonCopy,
  riskLabel,
  scopeTotals,
  statusCopy,
  type ActionView,
  type IntegrationView,
} from '../src/features/integrations/model.ts'

function view(overrides: Partial<IntegrationView> = {}): IntegrationView {
  return {
    id: 'vercel',
    label: 'Vercel',
    summary: '',
    authKind: 'oauth_mcp',
    availability: 'needs_consent',
    docsUrl: null,
    credentialRef: null,
    status: 'disconnected',
    reason: 'no_credential',
    scopes: [],
    forbidden: [],
    lastProbe: null,
    updatedAt: null,
    ...overrides,
  }
}

function action(overrides: Partial<ActionView> = {}): ActionView {
  return {
    id: 'a1',
    integrationId: 'github',
    action: 'contents:write',
    risk: 'write',
    status: 'pending',
    actor: 'agent',
    decidedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    decidedAt: null,
    executedAt: null,
    result: null,
    ...overrides,
  }
}

test('the four states each have an Arabic label and a tone', () => {
  assert.equal(statusCopy('disconnected').label, 'غير متصل')
  assert.equal(statusCopy('pending_approval').label, 'ينتظر الموافقة')
  assert.equal(statusCopy('connected').label, 'متصل')
  assert.equal(statusCopy('failed').label, 'فشل الاتصال')
  assert.equal(statusCopy('connected').tone, 'ok')
  assert.equal(statusCopy('failed').tone, 'bad')
})

test('a reason always explains itself in a sentence, never in a bare code', () => {
  const reasons = [
    'consent_pending',
    'consent_without_credential',
    'no_credential',
    'never_probed',
    'probe_ok',
    'probe_failed',
  ] as const
  for (const reason of reasons) {
    const text = reasonCopy(reason)
    assert.ok(text.length > 10, `${reason} needs a real sentence`)
    assert.equal(/^[a-z_]+$/.test(text), false, `${reason} must not surface as a machine token`)
  }
})

test('only a binding that exists may offer a verify button', () => {
  assert.equal(canVerify(view({ availability: 'available' })), true)
  assert.equal(canVerify(view({ availability: 'needs_consent' })), false)
  assert.equal(canVerify(view({ availability: 'not_implemented' })), false)
  assert.equal(availabilityCopy('needs_consent').affordance, 'none')
  assert.equal(availabilityCopy('not_implemented').affordance, 'none')
})

test('probe summaries say what happened, including "not checked"', () => {
  assert.equal(probeSummary(null), 'لم يُفحص بعد')
  assert.equal(probeSummary({ ok: true, status: 200, detail: 'probe_ok', at: 'x' }), 'نجح الفحص')
  assert.equal(probeSummary({ ok: false, status: null, detail: 'credential_missing', at: 'x' }), 'لا اعتماد للفحص')
  assert.equal(probeSummary({ ok: false, status: null, detail: 'probe_not_implemented', at: 'x' }), 'الفحص غير منفَّذ')
  assert.equal(probeSummary({ ok: false, status: 401, detail: 'provider_401', at: 'x' }), 'رفض المزوّد (401)')
  assert.equal(probeSummary({ ok: false, status: null, detail: 'network_error', at: 'x' }), 'تعذّر الوصول إلى المزوّد')
})

test('scope totals separate reading from anything higher', () => {
  const totals = scopeTotals(
    view({
      scopes: [
        { id: 'a:read', risk: 'read', label: 'أ' },
        { id: 'b:write', risk: 'write', label: 'ب' },
        { id: 'c:deploy', risk: 'deploy', label: 'ج' },
      ],
    }),
  )
  assert.deepEqual(totals, { read: 1, elevated: 2 })
})

test('risk and status labels are Arabic, not raw enums', () => {
  assert.equal(riskLabel('read'), 'قراءة')
  assert.equal(riskLabel('write'), 'كتابة')
  assert.equal(riskLabel('deploy'), 'نشر')
  assert.equal(riskLabel('secret'), 'أسرار')
  assert.equal(actionStatusLabel('pending'), 'ينتظر الموافقة')
  assert.equal(actionStatusLabel('rejected'), 'مرفوض')
  assert.equal(actorLabel('agent'), 'الوكيل')
  assert.equal(actorLabel('user'), 'المستخدم')
})

test('only pending actions reach the approval list', () => {
  const list = [
    action({ id: 'a', status: 'pending' }),
    action({ id: 'b', status: 'executed' }),
    action({ id: 'c', status: 'rejected' }),
  ]
  assert.deepEqual(pendingActions(list).map((item) => item.id), ['a'])
})

test('the stylesheet is RTL-logical and touch-sized', () => {
  const css = readFileSync('src/features/integrations/integrations.css', 'utf8')
  assert.match(css, /border-inline-start/)
  assert.match(css, /margin-block/)
  assert.match(css, /min-height: 44px/)
  assert.match(css, /@media \(min-width: 720px\)/)
  const physical = css.match(/(margin|padding|border)-(left|right)\b/g) ?? []
  assert.deepEqual(physical, [], 'no physical side properties: the layout must mirror by direction')
})

test('the screen offers no action it cannot honour', () => {
  const source = readFileSync('src/features/integrations/IntegrationsScreen.tsx', 'utf8')
  assert.match(source, /canVerify\(view\)/)
  assert.match(source, /الفحص غير متاح بعد/)
  assert.equal(source.includes('اتصال الآن'), false, 'no connect button that does nothing')
  assert.equal(/localStorage/.test(source), false, 'no credential is parked in the browser')
})

test('the tools tab now renders the connections screen, not a placeholder', () => {
  const app = readFileSync('src/App.tsx', 'utf8')
  assert.match(app, /import \{ ConnectionsScreen \} from '\.\/features\/connections\/ConnectionsScreen'/)
  assert.match(app, /<ConnectionsScreen \/>/)
  assert.match(app, /import \{ IntegrationsScreen \} from '\.\/features\/integrations\/IntegrationsScreen'/)
  assert.equal(app.includes('هذا القسم قيد التخطيط'), false)
})
