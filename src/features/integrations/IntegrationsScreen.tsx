import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Info, Plug, RefreshCw, ShieldAlert } from 'lucide-react'
import './integrations.css'
import { describeApiError, describeNetworkError } from '../../lib/api-errors'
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
} from './model'

type LoadState = 'loading' | 'ready' | 'error'

type ReadResult =
  | { ok: true; integrations: IntegrationView[]; entries: ActionView[] }
  | { ok: false; status: number | null; error: string | null }

async function readIntegrations(): Promise<ReadResult> {
  try {
    const [listRes, auditRes] = await Promise.all([
      fetch('/api/integrations'),
      fetch('/api/integrations/audit?limit=20'),
    ])
    if (!listRes.ok || !auditRes.ok) {
      const payload = (await listRes.json().catch(() => null)) as { error?: string } | null
      return { ok: false, status: listRes.status, error: payload?.error ?? null }
    }
    const list = (await listRes.json()) as { integrations?: IntegrationView[] }
    const audit = (await auditRes.json()) as { entries?: ActionView[] }
    return { ok: true, integrations: list.integrations ?? [], entries: audit.entries ?? [] }
  } catch {
    return { ok: false, status: null, error: null }
  }
}

export function IntegrationsScreen() {
  const [integrations, setIntegrations] = useState<IntegrationView[]>([])
  const [entries, setEntries] = useState<ActionView[]>([])
  const [loadState, setLoadState] = useState<LoadState>('loading')
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    async function load() {
      const result = await readIntegrations()
      if (!active) return
      if (!result.ok) {
        setNotice(
          result.status === null
            ? describeNetworkError('generic')
            : describeApiError({ status: result.status, error: result.error, context: 'generic' }),
        )
        setLoadState('error')
        return
      }
      setIntegrations(result.integrations)
      setEntries(result.entries)
      setLoadState('ready')
    }
    void load()
    return () => {
      active = false
    }
  }, [])

  async function refresh() {
    setNotice(null)
    const result = await readIntegrations()
    if (!result.ok) {
      setNotice(
        result.status === null
          ? describeNetworkError('generic')
          : describeApiError({ status: result.status, error: result.error, context: 'generic' }),
      )
      return
    }
    setIntegrations(result.integrations)
    setEntries(result.entries)
    setLoadState('ready')
  }

  async function verify(id: string) {
    setBusy(id)
    setNotice(null)
    try {
      const res = await fetch(`/api/integrations/${id}/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      const payload = (await res.json().catch(() => null)) as { integration?: IntegrationView; error?: string } | null
      if (!res.ok || !payload?.integration) {
        setNotice(describeApiError({ status: res.status, error: payload?.error, context: 'generic' }))
        return
      }
      const updated = payload.integration
      setIntegrations((current) => current.map((item) => (item.id === updated.id ? updated : item)))
    } catch {
      setNotice(describeNetworkError('generic'))
    } finally {
      setBusy(null)
    }
  }

  async function decide(actionId: string, decision: 'approve' | 'reject') {
    setBusy(actionId)
    setNotice(null)
    try {
      const res = await fetch(`/api/integrations/actions/${actionId}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision }),
      })
      const payload = (await res.json().catch(() => null)) as { error?: string } | null
      if (!res.ok) {
        setNotice(describeApiError({ status: res.status, error: payload?.error, context: 'generic' }))
        return
      }
      await refresh()
    } catch {
      setNotice(describeNetworkError('generic'))
    } finally {
      setBusy(null)
    }
  }

  const waiting = pendingActions(entries)

  return (
    <section className="integrations-screen">
      <div className="screen-header">
        <h1>الاتصالات والتكاملات</h1>
        <button className="btn-secondary" onClick={() => void refresh()} disabled={busy !== null}>
          <RefreshCw size={16} /> تحديث
        </button>
      </div>

      <p className="integrations-intro">
        كل اتصال هنا يعرض حالته الحقيقية. لا يوجد زر «اتصال» لا ينفّذ شيئًا، ولا يُعدّ الاتصال عاملًا قبل
        نجاح فحص قراءة فعلي.
      </p>

      {notice && (
        <div className="integrations-notice" role="status">
          <AlertTriangle size={16} /> {notice}
        </div>
      )}

      {loadState === 'loading' && <p className="integrations-muted">جارٍ التحميل…</p>}

      {loadState === 'ready' && integrations.length === 0 && (
        <p className="integrations-muted">لا توجد اتصالات مسجّلة بعد.</p>
      )}

      <div className="integrations-list">
        {integrations.map((view) => {
          const status = statusCopy(view.status)
          const availability = availabilityCopy(view.availability)
          const totals = scopeTotals(view)
          return (
            <article key={view.id} className={`integration-card tone-${status.tone}`}>
              <header className="integration-head">
                <div>
                  <h2>{view.label}</h2>
                  <p className="integration-summary">{view.summary}</p>
                </div>
                <span className={`integration-badge tone-${status.tone}`}>{status.label}</span>
              </header>

              <p className="integration-reason">{reasonCopy(view.reason)}</p>

              <dl className="integration-meta">
                <div>
                  <dt>الفحص</dt>
                  <dd>{probeSummary(view.lastProbe)}</dd>
                </div>
                <div>
                  <dt>الاعتماد</dt>
                  <dd>{view.credentialRef ? view.credentialRef : 'لا يوجد متغيّر مخصّص'}</dd>
                </div>
                <div>
                  <dt>النطاقات</dt>
                  <dd>
                    {totals.read} قراءة · {totals.elevated} أعلى من القراءة
                  </dd>
                </div>
              </dl>

              <div className="integration-scopes">
                {view.scopes.map((scope) => (
                  <span key={scope.id} className={`scope-chip risk-${scope.risk}`}>
                    {scope.label} · {riskLabel(scope.risk)}
                  </span>
                ))}
              </div>

              <div className="integration-forbidden">
                <ShieldAlert size={14} />
                <span>غير ممنوح:</span>
                <code>{view.forbidden.join(' · ')}</code>
              </div>

              <div className="integration-availability">
                <Info size={14} />
                <span>
                  <strong>{availability.label}</strong> — {availability.note}
                </span>
              </div>

              <div className="integration-actions">
                {canVerify(view) ? (
                  <button className="btn-primary" onClick={() => void verify(view.id)} disabled={busy === view.id}>
                    {busy === view.id ? 'جارٍ الفحص…' : 'فحص الحالة'}
                  </button>
                ) : (
                  <button className="btn-secondary" disabled>
                    الفحص غير متاح بعد
                  </button>
                )}
                {view.docsUrl && (
                  <a className="integration-doc" href={view.docsUrl} target="_blank" rel="noreferrer noopener">
                    وثائق المزوّد
                  </a>
                )}
              </div>
            </article>
          )
        })}
      </div>

      <section className="integrations-approvals">
        <h2>
          <Plug size={16} /> إجراءات تنتظر موافقتك
        </h2>
        {waiting.length === 0 ? (
          <p className="integrations-muted">لا يوجد إجراء ينتظر موافقة.</p>
        ) : (
          <ul className="approval-list">
            {waiting.map((action) => (
              <li key={action.id} className="approval-row">
                <div>
                  <strong>{action.action}</strong>
                  <span className="approval-meta">
                    {action.integrationId} · {riskLabel(action.risk)} · طلبه {actorLabel(action.actor)}
                  </span>
                </div>
                <div className="approval-buttons">
                  <button
                    className="btn-primary"
                    onClick={() => void decide(action.id, 'approve')}
                    disabled={busy === action.id}
                  >
                    <CheckCircle2 size={16} /> موافقة
                  </button>
                  <button
                    className="btn-secondary"
                    onClick={() => void decide(action.id, 'reject')}
                    disabled={busy === action.id}
                  >
                    رفض
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="integrations-audit">
        <h2>سجل التدقيق</h2>
        {entries.length === 0 ? (
          <p className="integrations-muted">لا توجد إجراءات مسجّلة بعد.</p>
        ) : (
          <ul className="audit-list">
            {entries.map((entry) => (
              <li key={entry.id} className="audit-row">
                <span className={`audit-status status-${entry.status}`}>{actionStatusLabel(entry.status)}</span>
                <span className="audit-action">{entry.action}</span>
                <span className="audit-meta">
                  {entry.integrationId} · {actorLabel(entry.actor)}
                  {entry.decidedBy ? ` · قرّره ${entry.decidedBy}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </section>
  )
}
