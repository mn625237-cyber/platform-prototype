export type AgentResult =
  | { ok: true }
  | { ok: false; reason: string }

const ERROR_LINE = /^\s*(?:Error|error):\s*(.+)$/m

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
  const eventError = input.eventErrors?.find((message) => message.trim().length > 0)
  if (eventError) return { ok: false, reason: `أبلغ الوكيل عن خطأ: ${eventError.trim().slice(0, 300)}` }
  const match = ERROR_LINE.exec(input.stderr) ?? ERROR_LINE.exec(input.stdout)
  if (match) return { ok: false, reason: `أبلغ الوكيل عن خطأ: ${match[1].trim().slice(0, 300)}` }
  return { ok: true }
}
