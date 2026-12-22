const TOKEN_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{16,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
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
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, '[redacted]')
  return out
}
