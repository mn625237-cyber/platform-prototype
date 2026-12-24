/**
 * The one place that may announce "this run could not be confirmed".
 *
 * Two polls can land in the same second. Reading the flag and writing it after
 * lets both callers believe they are first and post the message twice, so the
 * flag is part of the UPDATE predicate: only the statement that flips it sees a
 * row, and only that caller speaks. The predicate compares JSON text rather than
 * casting to boolean, so an unexpected legacy value can never abort the write.
 *
 * No imports beyond a structural SQL type: the rule is exercised with a fake
 * connection by the test runner.
 */

export type NoticeSql = (strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown>

export type NoticeClaim = {
  taskId: string
  errorMessage: string
  checkpoint: unknown
  /** Why reconciliation held the row; written with the notice for auditing. */
  audit?: Record<string, unknown>
}

export async function claimUnconfirmedNotice(sql: NoticeSql, params: NoticeClaim): Promise<boolean> {
  const checkpoint = {
    ...(params.checkpoint as Record<string, unknown>),
    stopUnconfirmed: true,
    ...(params.audit ? { reconcile: params.audit } : {}),
  }
  const rows = (await sql`
    UPDATE tasks SET
      error_message = ${params.errorMessage},
      checkpoint = ${JSON.stringify(checkpoint)}::jsonb,
      updated_at = now()
    WHERE id = ${params.taskId}
      AND status = 'running'
      AND (checkpoint->>'stopUnconfirmed') IS DISTINCT FROM 'true'
    RETURNING id
  `) as { id: string }[]
  return rows.length > 0
}
