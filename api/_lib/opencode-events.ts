/**
 * Real stream captured from `opencode run --format json` (v1.19.6): one JSON
 * object per line, each carrying `sessionID` as `ses_<id>`. Failure lines look
 * like {"type":"error","sessionID":"ses_…","error":{"data":{"message":"…"}}}.
 */
const SESSION_ID = /^ses_[A-Za-z0-9]{6,}$/

export function isOpencodeSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value)
}

export type ParsedAgentEvents = {
  sessionId: string | null
  errors: string[]
  text: string
}

function readError(object: Record<string, unknown>): string {
  const error = object.error
  if (typeof error === 'string' && error.trim()) return error.trim()
  if (typeof error === 'object' && error !== null) {
    const bag = error as Record<string, unknown>
    const data = bag.data
    if (typeof data === 'object' && data !== null) {
      const message = (data as Record<string, unknown>).message
      if (typeof message === 'string' && message.trim()) return message.trim()
    }
    const message = bag.message
    if (typeof message === 'string' && message.trim()) return message.trim()
    const name = bag.name
    if (typeof name === 'string' && name.trim()) return name.trim()
  }
  return 'أبلغ الوكيل عن خطأ دون تفاصيل.'
}

/**
 * Best effort on purpose: session id and errors come from fields observed in a
 * real stream. Assistant text is only taken from explicit text events, so an
 * unknown event shape yields no text instead of invented output.
 */
export function parseAgentEvents(stdout: string | null | undefined): ParsedAgentEvents {
  let sessionId: string | null = null
  const errors: string[] = []
  const texts: string[] = []

  for (const line of (stdout ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event: unknown
    try {
      event = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (typeof event !== 'object' || event === null) continue
    const object = event as Record<string, unknown>

    if (!sessionId && isOpencodeSessionId(object.sessionID)) sessionId = object.sessionID
    if (object.type === 'error') errors.push(readError(object))

    // Only real string fields of the stream become assistant text, and events
    // that belong to the user turn are skipped so the prompt is not echoed.
    const type = typeof object.type === 'string' ? object.type.toLowerCase() : ''
    if (type.includes('user')) continue
    const part = object.part
    const partText = typeof part === 'object' && part !== null ? (part as Record<string, unknown>).text : undefined
    const candidate = typeof object.text === 'string' ? object.text : typeof partText === 'string' ? partText : ''
    const trimmedText = candidate.trim()
    if (trimmedText && texts[texts.length - 1] !== trimmedText) texts.push(trimmedText)
  }

  return { sessionId, errors, text: texts.join('\n\n').trim() }
}
