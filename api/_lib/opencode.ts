export type OpencodeMode = 'read' | 'write'

// Mirrors READONLY_AGENT in opencode-config.ts; both modules stay import-free so
// the test runner can load them directly, and a test asserts the two agree.
export const READONLY_AGENT = 'readonly'

// Same contract as isOpencodeSessionId in opencode-events.ts, kept local so this
// module stays import-free (the test runner loads these files as plain .ts).
const SESSION_ID = /^ses_[A-Za-z0-9]{6,}$/

export function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value)
}

export function normalizeTaskMode(value: unknown): OpencodeMode {
  return typeof value === 'string' && value.trim().toLowerCase() === 'write' ? 'write' : 'read'
}

export function buildOpencodeArgs(params: {
  prompt: string
  sessionId?: string | null
  mode: OpencodeMode
  model?: string | null
}): string[] {
  const args: string[] = ['run']
  // Detached runs cannot reach another server, and a read task must not inherit
  // an earlier session anyway, so only write tasks continue one.
  if (params.mode === 'write' && isSessionId(params.sessionId)) {
    args.push('--session', params.sessionId)
  }
  if (params.mode === 'read') {
    // No `--auto`: approvals nobody can answer would hang the run, and the
    // agent already denies the tools it must not use.
    args.push('--agent', READONLY_AGENT)
  } else {
    // Nobody is at the keyboard in a detached run; without this the agent
    // waits for edit/bash approvals that can never arrive.
    args.push('--auto')
  }
  if (params.model) {
    args.push('--model', params.model)
  }
  // JSON events carry the real session id, which the next task needs.
  args.push('--format', 'json')
  args.push(params.prompt)
  return args
}

export function buildReadPrompt(userPrompt: string): string {
  return [
    'اقرأ وحلّل فقط. لا تعدّل أي ملف. لا تشغّل أوامر كتابة أو git commit/push.',
    'إن احتجت تشغيل اختبارات، استخدم فقط أوامر قراءة/اختبار آمنة.',
    '',
    userPrompt,
  ].join('\n')
}

export function buildWritePrompt(userPrompt: string): string {
  return [
    'نفّذ المهمة داخل مجلد المشروع الحالي. يمكنك تعديل الملفات وإنشاء ملفات جديدة.',
    'قيود إلزامية: لا تنفّذ git commit أو git push أو أي دفع للمستودع البعيد.',
    'لا تلمس أي ملف خارج مجلد المشروع، ولا تقرأ أو تطبع ملفات الأسرار مثل .env.',
    'بعد التعديل، شغّل اختبارات المشروع إن وُجدت وأصلح ما تكسره.',
    'اجعل التغييرات بأقل قدر لازم، ثم اذكر ملخصًا قصيرًا لما غيّرته.',
    '',
    userPrompt,
  ].join('\n')
}
