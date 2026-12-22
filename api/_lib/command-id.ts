/**
 * @vercel/sandbox exposes the id as `cmdId`; the other names are kept as
 * fallbacks for older or future SDK shapes so a rename cannot fail a task after
 * the agent has already started.
 */
export function extractCommandId(command: unknown): string | null {
  const candidate = command as { cmdId?: unknown; id?: unknown; commandId?: unknown } | null
  for (const value of [candidate?.cmdId, candidate?.id, candidate?.commandId]) {
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return null
}
