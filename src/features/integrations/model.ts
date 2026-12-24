/**
 * Everything the connections screen decides, in one pure module: which label a
 * state gets, and — more importantly — whether the screen is allowed to offer an
 * action at all. A provider that cannot verify has no button, only an explanation.
 */

export type IntegrationStatus = 'disconnected' | 'pending_approval' | 'connected' | 'failed'
export type Availability = 'available' | 'needs_consent' | 'not_implemented'
export type ScopeRisk = 'read' | 'write' | 'deploy' | 'secret'
export type EvidenceReason =
  | 'consent_pending'
  | 'consent_without_credential'
  | 'no_credential'
  | 'never_probed'
  | 'probe_ok'
  | 'probe_failed'

export type ProbeView = { ok: boolean; status: number | null; detail: string; at: string }

export type ScopeView = { id: string; risk: ScopeRisk; label: string }

export type IntegrationView = {
  id: string
  label: string
  summary: string
  authKind: string
  availability: Availability
  docsUrl: string | null
  credentialRef: string | null
  status: IntegrationStatus
  reason: EvidenceReason
  scopes: ScopeView[]
  forbidden: string[]
  lastProbe: ProbeView | null
  updatedAt: string | null
}

export type ActionView = {
  id: string
  integrationId: string
  action: string
  risk: ScopeRisk
  status: 'pending' | 'approved' | 'rejected' | 'executed' | 'failed'
  actor: string
  decidedBy: string | null
  createdAt: string
  decidedAt: string | null
  executedAt: string | null
  result: unknown
}

export type StatusTone = 'idle' | 'wait' | 'ok' | 'bad'

export const STATUS_COPY: Record<IntegrationStatus, { label: string; tone: StatusTone }> = {
  disconnected: { label: 'غير متصل', tone: 'idle' },
  pending_approval: { label: 'ينتظر الموافقة', tone: 'wait' },
  connected: { label: 'متصل', tone: 'ok' },
  failed: { label: 'فشل الاتصال', tone: 'bad' },
}

export const REASON_COPY: Record<EvidenceReason, string> = {
  consent_pending: 'بدأت الموافقة ولم تكتمل، فلا يوجد اعتماد بعد.',
  consent_without_credential: 'تمت الموافقة نظريًا لكن لا اعتماد مخزَّن، فالفحص غير ممكن.',
  no_credential: 'لا يوجد اعتماد لهذا الاتصال، ولم يُطلب منك أي سرّ.',
  never_probed: 'الاعتماد موجود، لكن لم يُنفَّذ فحص قراءة بعد.',
  probe_ok: 'نجح فحص قراءة فعلي عند المزوّد.',
  probe_failed: 'فشل فحص القراءة، فلا يُعدّ الاتصال عاملًا.',
}

export const AVAILABILITY_COPY: Record<
  Availability,
  { label: string; note: string; affordance: 'verify' | 'none' }
> = {
  available: {
    label: 'الربط متاح',
    note: 'يمكن فحص الحالة الآن بنداء قراءة حقيقي.',
    affordance: 'verify',
  },
  needs_consent: {
    label: 'ينتظر موافقتك',
    note: 'لا يبدأ الربط من تلقاء نفسه. الموافقة تُعطى عند المزوّد، ثم يُفحص الاتصال.',
    affordance: 'none',
  },
  not_implemented: {
    label: 'غير منفَّذ',
    note: 'مسار القراءة لم يُبنَ بعد، ولا يوجد زر يوهم بغير ذلك.',
    affordance: 'none',
  },
}

export function statusCopy(status: IntegrationStatus): { label: string; tone: StatusTone } {
  return STATUS_COPY[status]
}

export function reasonCopy(reason: EvidenceReason): string {
  return REASON_COPY[reason]
}

export function availabilityCopy(availability: Availability): { label: string; note: string; affordance: 'verify' | 'none' } {
  return AVAILABILITY_COPY[availability]
}

/** The only justification for showing a verify button is a binding that exists. */
export function canVerify(view: IntegrationView): boolean {
  return availabilityCopy(view.availability).affordance === 'verify'
}

export function riskLabel(risk: ScopeRisk): string {
  switch (risk) {
    case 'read':
      return 'قراءة'
    case 'write':
      return 'كتابة'
    case 'deploy':
      return 'نشر'
    case 'secret':
      return 'أسرار'
  }
}

export function scopeTotals(view: IntegrationView): { read: number; elevated: number } {
  let read = 0
  let elevated = 0
  for (const scope of view.scopes) {
    if (scope.risk === 'read') read += 1
    else elevated += 1
  }
  return { read, elevated }
}

export function probeSummary(probe: ProbeView | null): string {
  if (!probe) return 'لم يُفحص بعد'
  if (probe.ok) return 'نجح الفحص'
  if (probe.detail === 'credential_missing') return 'لا اعتماد للفحص'
  if (probe.detail === 'probe_not_implemented') return 'الفحص غير منفَّذ'
  if (probe.detail === 'network_error') return 'تعذّر الوصول إلى المزوّد'
  if (probe.detail.startsWith('provider_')) return `رفض المزوّد (${probe.detail.slice('provider_'.length)})`
  return 'فشل الفحص'
}

export function pendingActions(actions: readonly ActionView[]): ActionView[] {
  return actions.filter((action) => action.status === 'pending')
}

export function actionStatusLabel(status: ActionView['status']): string {
  switch (status) {
    case 'pending':
      return 'ينتظر الموافقة'
    case 'approved':
      return 'تمت الموافقة'
    case 'rejected':
      return 'مرفوض'
    case 'executed':
      return 'نُفِّذ'
    case 'failed':
      return 'فشل'
  }
}

export function actorLabel(actor: string): string {
  return actor === 'agent' ? 'الوكيل' : 'المستخدم'
}
