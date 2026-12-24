const TOKEN_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  // A credential in a URL (`https://user:secret@host/...`) or as a git remote
  // userinfo (`x-access-token:secret@`): the shape that leaked in provisioning.
  /x-access-token:[^\s@"'`]+/gi,
  /(https?:\/\/)[^\s/@:'"`]+:[^\s/@'"`]+@/g,
  // Proxy/basic authorization headers echoed by a CLI on failure.
  /\bBasic\s+[A-Za-z0-9+/=]{16,}/g,
]

/**
 * Removes provider credentials from anything persisted or shown: agent stderr
 * can echo its environment, and task errors are stored and rendered in the UI.
 */
export function redactSecrets(text: string, secrets: Array<string | undefined> = []): string {
  let out = text
  for (const secret of secrets) {
    const value = (secret ?? '').trim()
    if (value.length >= 8) out = out.split(value).join('[redacted]')
  }
  // The URL rule keeps the scheme so the message still reads as a URL.
  out = out.replace(TOKEN_PATTERNS[4], '$1[redacted]@')
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, '[redacted]')
  return out
}

/**
 * Redaction for anything that leaves the process as a structure: an API body, a
 * checkpoint patch, a log line. Deep on purpose, because a secret hides in the
 * third string of a nested error payload just as easily as at the top level.
 */
export function redactValue<T>(value: T, secrets: Array<string | undefined> = []): T {
  if (typeof value === 'string') return redactSecrets(value, secrets) as unknown as T
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets)) as unknown as T
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(item, secrets)
    }
    return out as unknown as T
  }
  return value
}

/**
 * The environment values that must never reach a client, read at call time so a
 * rotated key is covered without a restart.
 */
function envSecrets(): string[] {
  const values = [
    process.env.DATABASE_URL,
    process.env.GITHUB_OAUTH_CLIENT_SECRET,
    process.env.SESSION_SECRET,
    process.env.SESSION_SECRET_PREVIOUS,
    process.env.OPENROUTER_API_KEY,
    process.env.DEEPSEEK_API_KEY,
    process.env.VERCEL_TOKEN,
    process.env.GITHUB_TOKEN,
  ]
  return values.filter((value): value is string => typeof value === 'string' && value.length >= 8)
}

const MAX_CLIENT_MESSAGE = 300

/**
 * One way to turn a thrown value into client text.
 *
 * A database driver quotes the connection string in its errors and an SDK quotes
 * the request URL, so the message is capped, stripped of every known secret, and
 * replaced by the caller's message when nothing usable remains.
 */
export function safeMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const text = raw.trim().slice(0, MAX_CLIENT_MESSAGE)
  if (!text) return fallback
  const redacted = redactSecrets(text, envSecrets()).trim()
  return redacted.length > 0 ? redacted : fallback
}
