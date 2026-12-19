export type OpencodeMode = 'read' | 'write'

export function buildOpencodeArgs(params: {
  prompt: string
  sessionId?: string
  mode: OpencodeMode
}): string[] {
  const args: string[] = ['run']
  if (params.sessionId) {
    args.push('--session', params.sessionId)
  }
  if (params.mode === 'read') {
    args.push('--agent', 'plan')
  }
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
