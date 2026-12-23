// Mirrors TREE_HASH in changes.ts. This module stays import-free so tests can run
// it directly under node; tests/read-verify.test.ts asserts both agree.
const TREE_HASH = /^[0-9a-f]{40,64}$/

function isTreeHash(value: unknown): value is string {
  return typeof value === 'string' && TREE_HASH.test(value)
}

/**
 * Verdict for a read-only task. "Cannot verify" is a first-class outcome: a
 * missing baseline or a failed snapshot/diff must never be reported as success.
 */
export type ReadVerification =
  | { kind: 'ok' }
  | { kind: 'violated'; files: string[] }
  | {
      kind: 'unverified'
      reason: 'no-baseline' | 'snapshot-failed' | 'snapshot-unreadable' | 'diff-failed'
    }

export const READ_UNVERIFIED_MESSAGE: Record<
  Extract<ReadVerification, { kind: 'unverified' }>['reason'],
  string
> = {
  'no-baseline': 'تعذّر التحقق من وضع القراءة: لا يوجد خط أساس مسجّل لهذه المهمة. لم تُعدّ ناجحة.',
  'snapshot-failed': 'تعذّر التحقق من وضع القراءة: فشل أخذ لقطة لشجرة المشروع. لم تُعدّ ناجحة.',
  'snapshot-unreadable': 'تعذّر التحقق من وضع القراءة: لقطة الشجرة غير قابلة للقراءة. لم تُعدّ ناجحة.',
  'diff-failed': 'تعذّر التحقق من وضع القراءة: فشل حساب الفرق عن خط الأساس. لم تُعدّ ناجحة.',
}

export function decideReadVerification(input: {
  baseline: unknown
  snapshotOk: boolean
  headTree: string | null
  diffOk: boolean
  violations: string[]
}): ReadVerification {
  if (!isTreeHash(input.baseline)) return { kind: 'unverified', reason: 'no-baseline' }
  if (!input.snapshotOk) return { kind: 'unverified', reason: 'snapshot-failed' }
  if (!isTreeHash(input.headTree)) return { kind: 'unverified', reason: 'snapshot-unreadable' }
  if (input.headTree === input.baseline) return { kind: 'ok' }
  if (!input.diffOk) return { kind: 'unverified', reason: 'diff-failed' }
  if (input.violations.length > 0) return { kind: 'violated', files: input.violations }
  return { kind: 'ok' }
}
