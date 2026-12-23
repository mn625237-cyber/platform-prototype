/**
 * Turns API and task failures into short Arabic messages.
 *
 * Server responses carry free-form strings (often English exception text), so a
 * raw value is never shown: only a whitelisted code, an already-safe Arabic
 * sentence, or a status-based fallback reaches the user.
 */

export type ApiErrorContext = 'send' | 'provision' | 'cancel' | 'generic'

const CONTEXT_FALLBACK: Record<ApiErrorContext, string> = {
  send: 'تعذّر إرسال المهمة. تحقق من الاتصال ثم أعد المحاولة.',
  provision: 'تعذّر تجهيز المشروع. تحقق من الاتصال ثم أعد المحاولة.',
  cancel: 'تعذّر إلغاء المهمة. أعد المحاولة بعد قليل.',
  generic: 'حدث خطأ غير متوقع. أعد المحاولة بعد قليل.',
}

const STATUS_MESSAGES: Record<number, string> = {
  400: 'الطلب غير صالح. تحقق من المدخلات ثم أعد المحاولة.',
  401: 'انتهت صلاحية الجلسة. أعد تسجيل الدخول للمتابعة.',
  403: 'لا تملك صلاحية لتنفيذ هذا الإجراء.',
  404: 'لم يتم العثور على العنصر المطلوب.',
  405: 'هذا الإجراء غير مدعوم.',
  409: 'هناك مهمة قيد التنفيذ في هذا المشروع. انتظر انتهاءها أو ألغِها أولًا.',
  413: 'الطلب أكبر من الحد المسموح.',
  429: 'عدد الطلبات كبير حاليًا. انتظر قليلًا ثم أعد المحاولة.',
  502: 'تعذّر تشغيل بيئة التنفيذ. أعد المحاولة بعد قليل.',
  503: 'الخدمة غير متاحة مؤقتًا. أعد المحاولة بعد قليل.',
}

const CODE_MESSAGES: Record<string, string> = {
  reauth_required: 'انتهت صلاحية الوصول إلى GitHub. أعد تسجيل الدخول للمتابعة.',
  unauthorized: 'انتهت صلاحية الجلسة. أعد تسجيل الدخول للمتابعة.',
  'invalid origin': 'رُفض الطلب لأنه لم يأت من التطبيق نفسه. أعد تحميل الصفحة ثم حاول.',
  'project not provisioned': 'هذا المشروع غير مجهّز بعد. جهّزه أولًا ثم أعد المحاولة.',
  'project missing sandbox': 'بيئة المشروع غير مكتملة. أعد تجهيز المشروع.',
  'prompt too long': 'النص أطول من الحد المسموح. اختصره ثم أعد المحاولة.',
  'task not found': 'لم يتم العثور على المهمة.',
  'missing task id': 'معرّف المهمة مفقود. أعد تحميل الصفحة ثم حاول.',
  'repository not found': 'لم يتم العثور على المستودع في GitHub.',
  'unsupported repository name': 'اسم المستودع غير مدعوم في هذه المنصة.',
  'cancel_pending': 'لم نتمكن بعد من تأكيد توقف الوكيل، والمهمة ما زالت تحتجز المشروع.',
}

const SECRET_OR_INTERNAL =
  /(sk-|api[_-]?key|authorization|bearer|postgres(ql)?:\/\/|https?:\/\/|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|at\s+\w+\s*\(|\bstack\b|node_modules)/i
const ARABIC = /[\u0600-\u06FF]/

/** True only for a short, Arabic, single-line message with no internals. */
export function isSafeArabicMessage(text: string): boolean {
  const value = text.trim()
  if (!value || value.length > 200) return false
  if (!ARABIC.test(value)) return false
  if (SECRET_OR_INTERNAL.test(value)) return false
  if (/[\n/\\]/.test(value)) return false
  const latinWords = value.match(/[A-Za-z]{3,}/g) ?? []
  return latinWords.length <= 2
}

export function describeApiError(params: {
  status?: number | null
  error?: unknown
  context?: ApiErrorContext
}): string {
  const context = params.context ?? 'generic'
  const raw = typeof params.error === 'string' ? params.error.trim() : ''
  const known = CODE_MESSAGES[raw.toLowerCase()]
  if (known) return known
  if (raw && isSafeArabicMessage(raw)) return raw
  const status = typeof params.status === 'number' ? params.status : null
  if (status !== null && STATUS_MESSAGES[status]) return STATUS_MESSAGES[status]
  if (status !== null && status >= 500) return 'حدث خطأ في الخادم. أعد المحاولة بعد قليل.'
  return CONTEXT_FALLBACK[context]
}

/** A failed fetch never surfaces the browser's own English error text. */
export function describeNetworkError(context: ApiErrorContext = 'generic'): string {
  return CONTEXT_FALLBACK[context]
}

const UNKNOWN_TASK_FAILURE = 'فشلت المهمة لسبب غير معروف. أعد المحاولة أو راجع السجل.'

export function describeTaskError(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return 'لم يصل سبب واضح من بيئة التنفيذ.'
  if (isSafeArabicMessage(text)) return text
  if (/وضع القراءة/.test(text)) return 'أُوقفت المهمة لأنها حاولت تغيير ملفات المشروع في وضع التحليل.'
  const exitCode = /رمز خروج\s*(\d+)/.exec(text)
  if (exitCode) return `توقف الوكيل قبل إكمال المهمة (رمز الخروج ${exitCode[1]}).`
  if (/مهلة|timeout/i.test(text)) return 'أُوقفت المهمة لتجاوز المهلة المسموحة.'
  if (/sandbox|بيئة التنفيذ/i.test(text)) return 'انتهت بيئة التنفيذ قبل اكتمال المهمة. أعد المحاولة.'
  return UNKNOWN_TASK_FAILURE
}

/** 5xx is worth one more attempt; 401/403/404 are answers, not glitches. */
export function isRetryableStatus(status: number): boolean {
  return status >= 500
}
