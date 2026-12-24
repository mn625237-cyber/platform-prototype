/**
 * The connections screen decides nothing on its own: labels, tone and the set of
 * actions it may offer all come from here, so they can be tested without a DOM.
 */

export type ConnectionStatus = 'disconnected' | 'needs_authorization' | 'connected' | 'expired' | 'error'
export type ScopeRisk = 'read' | 'write' | 'deploy' | 'secret'
export type ApprovalPolicy = 'auto_read' | 'always_ask' | 'deny_writes'
export type StatusTone = 'idle' | 'wait' | 'ok' | 'bad'

export type ConnectionView = {
  id: string
  integrationId: string
  projectId: string | null
  label: string | null
  status: ConnectionStatus
  authKind: 'oauth' | 'token'
  grantedScopes: string[]
  approvalPolicy: ApprovalPolicy
  accountLabel: string | null
  lastError: string | null
  lastProbeAt: string | null
  hasCredential: boolean
}

export type ScopeView = { id: string; risk: ScopeRisk; label: string }

export type CallView = {
  id: string
  tool: string
  scope: string
  risk: ScopeRisk
  status: 'pending' | 'executing' | 'executed' | 'rejected' | 'failed' | 'refused' | 'expired'
  actor: string
  createdAt: string
  /** The operation a decision approves: it is sent back with the decision. */
  fingerprint: string
  expiresAt: string | null
  decidedBy: string | null
  error: string | null
}

export const STATUS_COPY: Record<ConnectionStatus, { label: string; tone: StatusTone; hint: string }> = {
  disconnected: { label: 'غير متصل', tone: 'idle', hint: 'لم يُربط بعد.' },
  needs_authorization: { label: 'يحتاج تفويضًا', tone: 'wait', hint: 'البيانات محفوظة، والتفويض ناقص.' },
  connected: { label: 'متصل', tone: 'ok', hint: 'آخر فحص ناجح.' },
  expired: { label: 'منتهي', tone: 'bad', hint: 'رفض المزوّد البيانات. أعد الربط.' },
  error: { label: 'خطأ', tone: 'bad', hint: 'الفحص لم يكتمل.' },
}

export const POLICY_COPY: Record<ApprovalPolicy, { label: string; hint: string }> = {
  auto_read: { label: 'القراءة تلقائية', hint: 'القراءة تُنفَّذ، وأي كتابة تنتظر موافقتك.' },
  always_ask: { label: 'اسألني دائمًا', hint: 'كل عملية، حتى القراءة، تنتظر موافقتك.' },
  deny_writes: { label: 'قراءة فقط', hint: 'أي عملية كتابة أو نشر تُرفض بلا استئذان.' },
}

export const RISK_COPY: Record<ScopeRisk, string> = {
  read: 'قراءة',
  write: 'كتابة',
  deploy: 'نشر',
  secret: 'سرّ',
}

export const CALL_COPY: Record<CallView['status'], { label: string; tone: StatusTone }> = {
  pending: { label: 'ينتظر قرارك', tone: 'wait' },
  executing: { label: 'قيد التنفيذ', tone: 'wait' },
  executed: { label: 'نُفّذت', tone: 'ok' },
  rejected: { label: 'رُفضت', tone: 'idle' },
  failed: { label: 'فشلت', tone: 'bad' },
  refused: { label: 'مُنعت', tone: 'bad' },
  expired: { label: 'انتهت مهلتها', tone: 'idle' },
}

const PROVIDERS: Record<string, { name: string; auth: 'oauth' | 'token'; credentialLabel: string; help: string }> = {
  vercel: {
    name: 'Vercel',
    auth: 'oauth',
    credentialLabel: 'رمز وصول (Access Token)',
    help: 'التفويض عبر OAuth يتم بعد تسجيل عميل OAuth. وبدلًا منه يمكنك لصق رمز وصول محدود الصلاحيات.',
  },
  neon: {
    name: 'Neon',
    auth: 'token',
    credentialLabel: 'مفتاح API (وسلسلة اتصال للقراءة إن أردت SQL)',
    help: 'Neon يُوصَل بمفتاح API. أضف سلسلة اتصال بدور قراءة فقط إن أردت استعلام المخطط.',
  },
}

export type ProbeResult = {
  ok: boolean
  account: string | null
  reason: string | null
  auditRecorded: boolean
  callId: string | null
  connectionId: string
}

/** What the phone says after a probe: the real account, or the honest reason. */
export function probeSummary(result: ProbeResult): { tone: StatusTone; headline: string; detail: string } {
  if (result.ok) {
    return {
      tone: 'ok',
      headline: result.account ? `متصل بحساب ${result.account}` : 'اتصل، والتعريف غير معلن',
      detail: result.auditRecorded
        ? 'سُجّل الفحص في سجل التدقيق.'
        : 'اتصل، لكن لم يُثبت تسجيل الفحص في سجل التدقيق.',
    }
  }
  return {
    tone: 'bad',
    headline: PROBE_REASON_COPY[result.reason ?? ''] ?? 'لم يثبت الاتصال.',
    detail: result.auditRecorded ? 'المحاولة مسجّلة في سجل التدقيق.' : 'لم تُسجَّل محاولة.',
  }
}

export const PROBE_REASON_COPY: Record<string, string> = {
  credential_rejected: 'رفض المزوّد البيانات: الاتصال منتهٍ ويحتاج رمزًا جديدًا.',
  credential_unavailable: 'البيانات المشفّرة غير قابلة للفتح على الخادم.',
  scope_not_granted: 'الصلاحية المطلوبة للفحص غير ممنوحة.',
  not_connected: 'الاتصال غير مهيّأ بعد.',
  probe_failed: 'تعذّر إكمال الفحص مع المزوّد.',
  network_error: 'تعذّر الوصول إلى المزوّد.',
}

export function providerCopy(integrationId: string) {
  return (
    PROVIDERS[integrationId] ?? {
      name: integrationId,
      auth: 'token' as const,
      credentialLabel: 'بيانات الاعتماد',
      help: 'مزوّد غير معروف في هذه الواجهة.',
    }
  )
}

/** A scope is shown as granted only when it is both held and declared. */
export function splitScopes(
  granted: readonly string[],
  declared: readonly ScopeView[],
): { granted: ScopeView[]; missing: ScopeView[] } {
  const held = new Set(granted)
  return {
    granted: declared.filter((scope) => held.has(scope.id)),
    missing: declared.filter((scope) => !held.has(scope.id)),
  }
}

/** Writes are only offered when the connection is alive; nothing else is a button. */
/** A decision is a decision on one operation: both fields come from the same row. */
export function decisionPayload(call: CallView, decision: 'approve' | 'reject') {
  return { decision, fingerprint: call.fingerprint }
}

export function mayRunTools(connection: ConnectionView): boolean {
  return connection.status === 'connected' && connection.grantedScopes.length > 0
}

export function mayTest(connection: ConnectionView): boolean {
  return connection.hasCredential && connection.status !== 'expired'
}

export function pendingCalls(calls: readonly CallView[]): CallView[] {
  return calls.filter((call) => call.status === 'pending')
}

export function toneOf(status: ConnectionStatus): StatusTone {
  return STATUS_COPY[status].tone
}

export function accountLine(connection: ConnectionView): string {
  const account = connection.accountLabel ? `الحساب: ${connection.accountLabel}` : 'الحساب غير معروف بعد'
  const label = connection.label ? `${connection.label} — ` : ''
  return `${label}${account}`
}

export function relativeTime(iso: string | null, now: Date = new Date()): string {
  if (!iso) return 'لم يُفحص بعد'
  const then = Date.parse(iso)
  if (!Number.isFinite(then)) return 'وقت غير معروف'
  const seconds = Math.max(0, Math.round((now.getTime() - then) / 1000))
  if (seconds < 60) return 'قبل لحظات'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `قبل ${minutes} دقيقة`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `قبل ${hours} ساعة`
  const days = Math.round(hours / 24)
  return `قبل ${days} يوم`
}

export const CONNECT_RESULT_COPY: Record<string, string> = {
  connected: 'تم الربط وأثبته فحص حقيقي.',
  denied: 'أُلغي التفويض من المزوّد.',
  state_replayed_or_expired: 'انتهت صلاحية المحاولة أو أُعيد استخدامها. ابدأ من جديد.',
  state_mismatch: 'المحاولة لا تنتمي لهذا المزوّد.',
  state_owner_mismatch: 'المحاولة لا تنتمي لهذا الحساب.',
  token_endpoint_rejected: 'رفض المزوّد تبادل الرمز.',
  credential_rejected: 'رفض المزوّد البيانات.',
  probe_failed: 'تعذر التحقق من الاتصال.',
  state_session_mismatch: 'المحاولة بدأت من جلسة أخرى. ابدأ من جديد.',
  verifier_unavailable: 'تعذر فتح بيانات المحاولة. راجع مفتاح التشفير.',
  session_unbound: 'تعذر ربط المحاولة بجلستك. أعد تسجيل الدخول.',
}
