export type AgentResult =
  | { ok: true }
  | { ok: false; reason: string }

const ERROR_LINE = /^\s*(?:Error|error):\s*(.+)$/m
/**
 * OpenCode 1.19.6 warns on stdout and keeps going with the default agent when
 * `--agent` is unknown or names a subagent, exiting 0. Treating that as success
 * would record a task as completed while a different, writable agent ran.
 *
 * The pattern tolerates ANSI styling around the warning and a wrapped line, but
 * still requires the agent-name form so ordinary model prose cannot trip it.
 */
const FELL_BACK = /agent "[^"]+" (?:not found|is a subagent)[\s\S]{0,200}?Falling back to default agent/
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')

function detectedFallback(stream: string): boolean {
  if (!stream) return false
  return FELL_BACK.test(stream.replace(ANSI, ''))
}

/**
 * The CLI can exit 0 after printing an error (an unsupported model does this),
 * which would otherwise mark a task completed with nothing done.
 */
export function classifyAgentResult(input: {
  exitCode: number | null
  stdout: string
  stderr: string
  /** Errors decoded from `--format json` events by parseAgentEvents. */
  eventErrors?: string[]
}): AgentResult {
  if (input.exitCode === null) return { ok: false, reason: 'لم يصل رمز خروج من الوكيل.' }
  if (input.exitCode !== 0) return { ok: false, reason: `انتهى الوكيل برمز خروج ${input.exitCode}.` }
  if (detectedFallback(input.stderr) || detectedFallback(input.stdout)) {
    return { ok: false, reason: 'لم يُشغَّل وكيل القراءة، فرجع OpenCode إلى الوكيل الافتراضي — أوقفت النتيجة.' }
  }
  const eventError = input.eventErrors?.find((message) => message.trim().length > 0)
  if (eventError) return { ok: false, reason: `أبلغ الوكيل عن خطأ: ${eventError.trim().slice(0, 300)}` }
  const match = ERROR_LINE.exec(input.stderr) ?? ERROR_LINE.exec(input.stdout)
  if (match) return { ok: false, reason: `أبلغ الوكيل عن خطأ: ${match[1].trim().slice(0, 300)}` }
  return { ok: true }
}
