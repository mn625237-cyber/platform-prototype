/**
 * What a failed run leaves behind: a short safe diagnostic, and an assistant
 * reply the user can read.
 *
 * A run that exits non-zero used to be recorded with only the exit code: the
 * agent's own output was dropped and no assistant message was stored, so the
 * chat showed nothing. Everything here is redacted by the caller's `redact`
 * (the one redactor in the app) and truncated, because stderr can echo the
 * provider environment.
 *
 * Import-free on purpose: the runner loads this module directly, and the
 * redaction rule stays in redact.ts instead of being copied here.
 */

export type RunDiagnostics = {
  exitCode: number | null
  stderrTail: string
  stdoutTail: string
  eventErrors: string[]
}

export type RunFailure = {
  errorMessage: string
  diagnostics: RunDiagnostics
  assistantText: string
}

const STDERR_LIMIT = 800
const STDOUT_LIMIT = 800
const AGENT_TEXT_LIMIT = 4000
const EVENT_ERROR_LIMIT = 3
const EVENT_ERROR_CHARS = 200
const ASSISTANT_LIMIT = 20000

function tail(text: string | undefined | null, limit: number): string {
  const value = typeof text === 'string' ? text.trim() : ''
  if (value.length <= limit) return value
  // Keep the end: a CLI writes its reason last.
  return value.slice(value.length - limit).trim()
}

export function buildRunFailure(input: {
  reason: string
  exitCode?: number | null
  stdout?: string | null
  stderr?: string | null
  agentText?: string | null
  eventErrors?: string[]
  redact: (text: string) => string
}): RunFailure {
  const redact = input.redact
  const reason = input.reason.trim() || 'انتهى تشغيل الوكيل دون نتيجة.'
  const stderrTail = tail(redact(tail(input.stderr, STDERR_LIMIT)), STDERR_LIMIT)
  const stdoutTail = tail(redact(tail(input.stdout, STDOUT_LIMIT)), STDOUT_LIMIT)
  const agentText = tail(redact(tail(input.agentText, AGENT_TEXT_LIMIT)), AGENT_TEXT_LIMIT)
  const eventErrors = (input.eventErrors ?? [])
    .map((message) => redact(String(message)).trim())
    .filter((message) => message.length > 0)
    .slice(0, EVENT_ERROR_LIMIT)
    .map((message) => message.slice(0, EVENT_ERROR_CHARS))

  const parts: string[] = ['تعذّر إكمال المهمة.', `السبب: ${reason}`]
  if (eventErrors.length > 0) {
    parts.push(['أبلغ الوكيل عن:', ...eventErrors.map((message) => `- ${message}`)].join('\n'))
  }
  if (stderrTail) parts.push(['آخر ما كتبه الوكيل:', stderrTail].join('\n'))
  if (agentText) parts.push(agentText)

  return {
    errorMessage: reason,
    diagnostics: {
      exitCode: input.exitCode ?? null,
      stderrTail,
      stdoutTail,
      eventErrors,
    },
    assistantText: parts.join('\n\n').slice(0, ASSISTANT_LIMIT),
  }
}
