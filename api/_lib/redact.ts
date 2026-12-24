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
