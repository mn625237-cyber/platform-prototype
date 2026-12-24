import crypto from 'node:crypto'

/**
 * A fingerprint of the exact operation a human is asked to approve. The approval
 * screen shows it, and the decision must present the same one: a decision cannot
 * be re-pointed at different arguments later.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`).join(',')}}`
}

export function callFingerprint(input: {
  userId: string
  connectionId: string
  tool: string
  args: unknown
}): string {
  return crypto
    .createHash('sha256')
    .update(canonicalize({ v: 1, userId: input.userId, connectionId: input.connectionId, tool: input.tool, args: input.args ?? null }))
    .digest('hex')
}

/** Constant-time comparison of two hex fingerprints. */
export function sameFingerprint(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length || left.length === 0) return false
  return crypto.timingSafeEqual(left, right)
}
