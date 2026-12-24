import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, KeyRound, Plug, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import './connections.css'
import { describeApiError, describeNetworkError } from '../../lib/api-errors'
import {
  CALL_COPY,
  CONNECT_RESULT_COPY,
  POLICY_COPY,
  RISK_COPY,
  STATUS_COPY,
  accountLine,
  decisionPayload,
  mayTest,
  pendingCalls,
  probeSummary,
  providerCopy,
  relativeTime,
  splitScopes,
  type CallView,
  type ConnectionView,
  type ProbeResult,
  type ScopeView,
} from './model'

type ProviderView = { id: string; label: string; summary: string; scopes: ScopeView[]; forbidden: string[] }

type Snapshot = {
  connections: ConnectionView[]
  providers: ProviderView[]
  encryptionConfigured: boolean
  calls: CallView[]
}

const EMPTY: Snapshot = { connections: [], providers: [], encryptionConfigured: false, calls: [] }

export function ConnectionsScreen() {
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [probing, setProbing] = useState<string | null>(null)
  const [probe, setProbe] = useState<ProbeResult | null>(null)
  const [openForm, setOpenForm] = useState<string | null>(null)
  const [credential, setCredential] = useState('')
  const [chosenScopes, setChosenScopes] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  // Read once, outside the effect: the callback result is part of the first render.
  const [callbackResult] = useState(() =>
    typeof window === 'undefined' ? null : new URL(window.location.href).searchParams.get('result'),
  )

  const load = useCallback(async () => {
    try {
      const [connectionsRes, callsRes] = await Promise.all([fetch('/api/connections'), fetch('/api/tools/calls?limit=20')])
      if (!connectionsRes.ok || !callsRes.ok) {
        setNotice(describeApiError({ status: connectionsRes.status, error: null, context: 'generic' }))
        setLoading(false)
        return
      }
      const body = (await connectionsRes.json()) as {
        connections?: ConnectionView[]
        providers?: ProviderView[]
        encryptionConfigured?: boolean
      }
      const calls = (await callsRes.json()) as { calls?: CallView[] }
      setSnapshot({
        connections: body.connections ?? [],
        providers: body.providers ?? [],
        encryptionConfigured: Boolean(body.encryptionConfigured),
        calls: calls.calls ?? [],
      })
      setLoading(false)
    } catch {
      setNotice(describeNetworkError('generic'))
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => void load(), 0)
    return () => clearTimeout(timer)
  }, [load])

  const pending = useMemo(() => pendingCalls(snapshot.calls), [snapshot.calls])

  async function send(path: string, method: string, body?: unknown): Promise<Response | null> {
    setBusy(path)
    setNotice(null)
    try {
      return await fetch(path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch {
      setNotice(describeNetworkError('generic'))
      return null
    } finally {
      setBusy(null)
    }
  }

  async function startOAuth(provider: string) {
    const response = await send(`/api/oauth/${provider}/start`, 'POST')
    if (!response) return
    const payload = (await response.json().catch(() => null)) as
      | { authorize_url?: string; error?: string; needs?: string[] }
      | null
    if (response.ok && payload?.authorize_url) {
      window.location.assign(payload.authorize_url)
      return
    }
    setNotice(
      payload?.error === 'oauth_not_configured'
        ? `التفويض عبر OAuth غير مهيأ بعد. المطلوب: ${payload.needs?.join(' و ') ?? ''}.`
        : describeApiError({ status: response.status, error: payload?.error ?? null, context: 'generic' }),
    )
  }

  async function connectWithToken(provider: string) {
    if (!credential.trim()) {
      setNotice('أدخل البيانات أولًا. لن تُحفظ إلا مشفّرة على الخادم.')
      return
    }
    const response = await send('/api/connections', 'POST', {
      integrationId: provider,
      credential,
      scopes: chosenScopes,
    })
    if (!response) return
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { error?: string } | null
      setNotice(describeApiError({ status: response.status, error: payload?.error ?? null, context: 'generic' }))
      return
    }
    setCredential('')
    setChosenScopes([])
    setOpenForm(null)
    setNotice('حُفظت البيانات مشفّرة، والفحص وحده يقول إن الاتصال يعمل.')
    await load()
  }

  async function testConnection(connection: ConnectionView) {
    setProbing(connection.id)
    setProbe(null)
    try {
      const response = await send(`/api/connections/${connection.id}/test`, 'POST')
      if (!response) return
      if (response.status === 429) {
        setNotice('الفحص يعمل الآن. انتظر خمس ثوانٍ قبل المحاولة التالية.')
        return
      }
      const payload = (await response.json().catch(() => null)) as
        | { ok?: boolean; account?: string | null; reason?: string | null; audit_recorded?: boolean; call_id?: string | null }
        | null
      setProbe({
        ok: payload?.ok === true,
        account: payload?.account ?? null,
        reason: payload?.reason ?? null,
        auditRecorded: payload?.audit_recorded === true,
        callId: payload?.call_id ?? null,
        connectionId: connection.id,
      })
      await load()
    } finally {
      setProbing(null)
    }
  }

  async function changePolicy(connection: ConnectionView, policy: ConnectionView['approvalPolicy']) {
    const response = await send(`/api/connections/${connection.id}`, 'PATCH', { approvalPolicy: policy })
    if (response?.ok) await load()
  }

  async function toggleScope(connection: ConnectionView, scope: string) {
    const next = connection.grantedScopes.includes(scope)
      ? connection.grantedScopes.filter((item) => item !== scope)
      : [...connection.grantedScopes, scope]
    const response = await send(`/api/connections/${connection.id}`, 'PATCH', { grantedScopes: next })
    if (response?.ok) await load()
  }

  async function disconnect(connection: ConnectionView) {
    const response = await send(`/api/connections/${connection.id}`, 'DELETE')
    if (response?.ok) {
      setNotice('فُصل الاتصال وحُذفت بياناته المشفّرة.')
      await load()
    }
  }

  async function decide(call: CallView, decision: 'approve' | 'reject') {
    if (!call.fingerprint) {
      setNotice('لا يمكن اتخاذ القرار: بصمة العملية غير متاحة. حدّث القائمة أولًا.')
      return
    }
    const response = await send(`/api/tools/calls/${call.id}/decide`, 'POST', decisionPayload(call, decision))
    if (!response) return
    setNotice(decision === 'approve' ? 'نُفِّذت العملية بعد موافقتك.' : 'رُفضت العملية، ولم يُرسل شيء إلى المزوّد.')
    await load()
  }

  return (
    <section className="connections-screen" aria-busy={loading}>
      <header className="connections-head">
        <h2>مركز الاتصالات</h2>
        <button type="button" className="connections-ghost" onClick={() => void load()} disabled={busy !== null}>
          <RefreshCw size={16} /> تحديث
        </button>
        <p className="connections-intro">
          أنت مالك كل اتصال وصلاحية. الوكيل لا يرى مفاتيحك، ولا يصل إلى أي مزوّد إلا عبر بوابة المنصة، ولن تُنفَّذ
          كتابة دون قرارك.
        </p>
      </header>

      {!snapshot.encryptionConfigured && (
        <p className="connections-notice bad">
          <AlertTriangle size={16} /> التخزين المشفّر غير مهيأ على الخادم، فلن تُقبل بيانات أي مزوّد حتى يضبط المشرف
          المفتاح.
        </p>
      )}
      {notice === null && callbackResult && CONNECT_RESULT_COPY[callbackResult] && (
        <p className="connections-notice info">
          <ShieldCheck size={16} /> {CONNECT_RESULT_COPY[callbackResult]}
        </p>
      )}
      {notice && (
        <p className="connections-notice info">
          <ShieldCheck size={16} /> {notice}
        </p>
      )}

      {snapshot.providers.map((provider) => {
        const connection = snapshot.connections.find((item) => item.integrationId === provider.id)
        const copy = providerCopy(provider.id)
        const scopes = connection ? splitScopes(connection.grantedScopes, provider.scopes) : null
        return (
          <article key={provider.id} className="connections-card">
            <div className="connections-card-head">
              <h3>{provider.label}</h3>
              <span className={`connections-pill ${connection ? STATUS_COPY[connection.status].tone : 'idle'}`}>
                {connection ? STATUS_COPY[connection.status].label : STATUS_COPY.disconnected.label}
              </span>
            </div>
            <p className="connections-hint">{provider.summary}</p>

            {connection ? (
              <>
                <p className="connections-meta">{accountLine(connection)}</p>
                <p className="connections-meta">
                  آخر فحص: {relativeTime(connection.lastProbeAt)}
                  {connection.lastError ? ` — ${connection.lastError}` : ''}
                </p>
                <p className="connections-meta">{POLICY_COPY[connection.approvalPolicy].hint}</p>

                <label className="connections-field">
                  <span>سياسة الموافقة</span>
                  <select
                    value={connection.approvalPolicy}
                    onChange={(event) =>
                      void changePolicy(connection, event.target.value as ConnectionView['approvalPolicy'])
                    }
                  >
                    {(Object.keys(POLICY_COPY) as Array<keyof typeof POLICY_COPY>).map((policy) => (
                      <option key={policy} value={policy}>
                        {POLICY_COPY[policy].label}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="connections-scopes">
                  <h4>الصلاحيات الممنوحة</h4>
                  {scopes && scopes.granted.length === 0 && <p className="connections-meta">لا صلاحية ممنوحة الآن.</p>}
                  {scopes?.granted.map((scope) => (
                    <button
                      key={scope.id}
                      type="button"
                      className="connections-scope granted"
                      onClick={() => void toggleScope(connection, scope.id)}
                    >
                      <CheckCircle2 size={14} /> {scope.label} <em>{RISK_COPY[scope.risk]}</em>
                    </button>
                  ))}
                  {scopes?.missing.map((scope) => (
                    <button
                      key={scope.id}
                      type="button"
                      className="connections-scope"
                      onClick={() => void toggleScope(connection, scope.id)}
                    >
                      <Plug size={14} /> {scope.label} <em>{RISK_COPY[scope.risk]}</em>
                    </button>
                  ))}
                </div>

                {probe?.connectionId === connection.id && (
                  <div className={`connections-probe ${probeSummary(probe).tone}`} role="status">
                    <strong>{probeSummary(probe).headline}</strong>
                    <span>{probeSummary(probe).detail}</span>
                    {probe.callId && <code className="connections-probe-id">سجل التدقيق: {probe.callId.slice(0, 8)}</code>}
                  </div>
                )}

                <div className="connections-actions">
                  <button
                    type="button"
                    className="connections-probe-button"
                    disabled={!mayTest(connection) || busy !== null}
                    onClick={() => void testConnection(connection)}
                  >
                    <RefreshCw size={16} />
                    {probing === connection.id ? 'جارٍ الفحص…' : `فحص اتصال ${providerCopy(connection.integrationId).name}`}
                  </button>
                  <button type="button" className="danger" onClick={() => void disconnect(connection)}>
                    <Trash2 size={16} /> فصل
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="connections-hint">{copy.help}</p>
                {openForm === provider.id ? (
                  <>
                    <label className="connections-field">
                      <span>{copy.credentialLabel}</span>
                      <input
                        type="password"
                        dir="ltr"
                        autoComplete="off"
                        value={credential}
                        onChange={(event) => setCredential(event.target.value)}
                      />
                    </label>
                    <div className="connections-scopes">
                      <h4>الصلاحيات التي تمنحها</h4>
                      {provider.scopes.map((scope) => (
                        <label key={scope.id} className="connections-check">
                          <input
                            type="checkbox"
                            checked={chosenScopes.includes(scope.id)}
                            onChange={(event) =>
                              setChosenScopes((current) =>
                                event.target.checked
                                  ? [...current, scope.id]
                                  : current.filter((item) => item !== scope.id),
                              )
                            }
                          />
                          <span>
                            {scope.label} <em>{RISK_COPY[scope.risk]}</em>
                          </span>
                        </label>
                      ))}
                    </div>
                    <div className="connections-actions">
                      <button type="button" onClick={() => void connectWithToken(provider.id)} disabled={busy !== null}>
                        <KeyRound size={16} /> احفظ وافحص
                      </button>
                      <button type="button" className="ghost" onClick={() => setOpenForm(null)}>
                        إلغاء
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="connections-actions">
                    {copy.auth === 'oauth' && (
                      <button type="button" onClick={() => void startOAuth(provider.id)} disabled={busy !== null}>
                        <Plug size={16} /> ربط عبر OAuth
                      </button>
                    )}
                    <button
                      type="button"
                      className={copy.auth === 'oauth' ? 'ghost' : ''}
                      onClick={() => {
                        setOpenForm(provider.id)
                        setChosenScopes(
                          provider.scopes.filter((scope) => scope.risk === 'read').map((scope) => scope.id),
                        )
                      }}
                    >
                      <KeyRound size={16} /> ربط برمز
                    </button>
                  </div>
                )}
              </>
            )}
          </article>
        )
      })}

      <article className="connections-card">
        <div className="connections-card-head">
          <h3>عمليات تنتظر قرارك</h3>
          <span className="connections-pill wait">{pending.length}</span>
        </div>
        {pending.length === 0 && <p className="connections-meta">لا شيء ينتظرك الآن.</p>}
        {pending.map((call) => (
          <div key={call.id} className="connections-approval">
            <p>
              <strong>{call.tool}</strong> — {RISK_COPY[call.risk]} · طلبها {call.actor}
            </p>
            <p className="connections-meta">{relativeTime(call.createdAt)}</p>
            <div className="connections-actions">
              <button type="button" onClick={() => void decide(call, 'approve')} disabled={busy !== null}>
                <CheckCircle2 size={16} /> موافقة
              </button>
              <button type="button" className="danger" onClick={() => void decide(call, 'reject')} disabled={busy !== null}>
                رفض
              </button>
            </div>
          </div>
        ))}
      </article>

      <article className="connections-card">
        <div className="connections-card-head">
          <h3>سجل استخدام الأدوات</h3>
        </div>
        {snapshot.calls.length === 0 && <p className="connections-meta">لا استخدام بعد.</p>}
        <ul className="connections-log">
          {snapshot.calls.map((call) => (
            <li key={call.id}>
              <span className={`connections-pill ${CALL_COPY[call.status].tone}`}>{CALL_COPY[call.status].label}</span>
              <span className="connections-log-tool">{call.tool}</span>
              <span className="connections-meta">
                {relativeTime(call.createdAt)}
                {call.decidedBy ? ` · قرار: ${call.decidedBy}` : ''}
              </span>
            </li>
          ))}
        </ul>
      </article>
    </section>
  )
}
