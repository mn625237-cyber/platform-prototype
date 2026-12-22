export type ChatRole = 'user' | 'assistant'

export type ChatMessage = {
  id: string
  role: ChatRole
  text: string
}

const CHAT_ROLES: readonly ChatRole[] = ['user', 'assistant']

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function normalize(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

// `type` is a payload discriminator in some APIs (e.g. "text"), so it is only
// accepted when it literally names a chat role.
function pickRole(record: Record<string, unknown>, info: Record<string, unknown>): ChatRole | null {
  for (const candidate of [info.role, record.role, record.type]) {
    const role = normalize(candidate)
    if ((CHAT_ROLES as readonly string[]).includes(role)) return role as ChatRole
  }
  return null
}

function pickText(record: Record<string, unknown>): string {
  if (typeof record.text === 'string') return record.text
  const blocks = Array.isArray(record.content)
    ? record.content
    : Array.isArray(record.parts)
      ? record.parts
      : []
  return blocks
    .map((block) => {
      const entry = asRecord(block)
      return entry && entry.type === 'text' && typeof entry.text === 'string' ? entry.text : ''
    })
    .filter(Boolean)
    .join('\n')
}

// Items without an explicit user/assistant role are dropped rather than
// guessed, so roles are never inverted.
export function parseChatMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return []

  const messages: ChatMessage[] = []
  value.forEach((item, index) => {
    const record = asRecord(item)
    if (!record) return

    const info = asRecord(record.info) ?? {}
    const role = pickRole(record, info)
    if (!role) return

    const text = pickText(record)
    if (!text.trim()) return

    messages.push({ id: String(info.id ?? record.id ?? index), role, text })
  })
  return messages
}
