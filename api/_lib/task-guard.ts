export type TaskRow = {
  id: string
  idempotency_key: string
  project_id: string
  goal: string
  status: string
  checkpoint: unknown
  error_message: string | null
  created_at: string
  updated_at: string
  started_at: string | null
  finished_at: string | null
}

/**
 * `cancelling` is an active state: the stop was requested but the agent is not
 * proven stopped yet, so the project stays reserved until a proven transition.
 */
export type TaskStatus = 'queued' | 'running' | 'cancelling' | 'completed' | 'failed' | 'cancelled'

/**
 * Proven answer about a task's command. `unknown` means the platform could not
 * decide, so callers must keep the project reserved instead of guessing.
 */
export type LivenessState = 'running' | 'stopped' | 'gone' | 'unknown'

export const ACTIVE_TASK_INDEX_NAME = 'uniq_tasks_active_project'

const TERMINAL: TaskStatus[] = ['completed', 'failed', 'cancelled']

export function isTerminalStatus(status: string): boolean {
  return (TERMINAL as string[]).includes(status)
}

export type IndexReadiness = { ok: true } | { ok: false; detail: string }

/**
 * Catalog facts about the guard index. Populated by one query so the readiness
 * decision never depends on parsing `pg_get_indexdef` text.
 */
export type ActiveTaskIndexState = {
  found: boolean
  isUnique: boolean
  isValid: boolean
  isReady: boolean
  hasPredicate: boolean
  columns: string[]
  /** pg_get_expr(indpred, indrelid): the predicate PostgreSQL actually stored */
  predicate: string | null
  definition: string | null
}

/**
 * PostgreSQL renders `status IN ('queued','running')` and
 * `status = ANY (ARRAY['queued','running'])` identically, so one canonical form
 * is enough. Verified against real PostgreSQL 19 output.
 *
 * Two predicates are accepted while the guard index is migrated: the current
 * one, and the lifecycle one that also reserves the project while a stop is
 * unproven. Anything else (extra conditions, terminal states) stays rejected.
 */
const LEGACY_PARTIAL_PREDICATE = 'status = any array[queued, running]'
const LIFECYCLE_PARTIAL_PREDICATE = 'status = any array[queued, running, cancelling]'
const ACCEPTED_PARTIAL_PREDICATES = [LEGACY_PARTIAL_PREDICATE, LIFECYCLE_PARTIAL_PREDICATE]

export function normalizePredicate(predicate: string | null | undefined): string {
  if (typeof predicate !== 'string') return ''
  return predicate
    .toLowerCase()
    .replace(/::[a-z_ ]+\]/g, ']')
    .replace(/::[a-z_ ]+/g, ' ')
    .replace(/[()'"]/g, ' ')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ', ')
    .trim()
}

/**
 * Fail closed: anything that cannot be proven (missing index, wrong columns,
 * not UNIQUE, invalid/not-ready, unreadable predicate, or a predicate that
 * misses `queued`/`running` or covers terminal states) is not ready.
 */
export function validateActiveTaskIndexState(state: ActiveTaskIndexState | null): IndexReadiness {
  if (!state || !state.found) return { ok: false, detail: `index "${ACTIVE_TASK_INDEX_NAME}" is missing` }

  const problems: string[] = []
  if (!state.isUnique) problems.push('not UNIQUE')
  if (!state.isValid) problems.push('indisvalid = false')
  if (!state.isReady) problems.push('indisready = false')
  if (state.columns.length !== 1 || state.columns[0] !== 'project_id') {
    problems.push(`key columns ${JSON.stringify(state.columns)} instead of ["project_id"]`)
  }
  if (!state.hasPredicate) {
    problems.push('not a partial index')
  } else if (!ACCEPTED_PARTIAL_PREDICATES.includes(normalizePredicate(state.predicate))) {
    problems.push(
      "partial predicate must be exactly status IN ('queued','running') or status IN ('queued','running','cancelling') with no extra conditions",
    )
  }

  if (problems.length === 0) return { ok: true }
  const detail = `index "${ACTIVE_TASK_INDEX_NAME}" is not usable: ${problems.join('; ')}`
  return { ok: false, detail: state.definition ? `${detail} [${state.definition.slice(0, 160)}]` : detail }
}

export type SqlTag = {
  (strings: TemplateStringsArray, ...values: unknown[]): PromiseLike<unknown>
  unsafe?: (rawSQL: string) => unknown
}

const TASK_COLUMNS = `id, idempotency_key, project_id, goal, status, checkpoint, error_message,
           created_at, updated_at, started_at, finished_at`


/**
 * Storage seam for the active-task guard. `insertQueued` must be one statement
 * that either inserts or reports a conflict, so uniqueness is decided by the
 * database (uniq_tasks_active_project) instead of by a read-then-write.
 */
export type TaskStore = {
  insertQueued(input: { projectId: string; goal: string; idempotencyKey: string }): Promise<TaskRow | null>
  findByIdempotencyKey(key: string): Promise<TaskRow | null>
  findActive(projectId: string): Promise<TaskRow | null>
  markFailed(taskId: string, reason: string): Promise<void>
  readActiveTaskIndexState(): Promise<ActiveTaskIndexState | null>
}

export function createSqlTaskStore(sql: SqlTag): TaskStore {
  const columns = (): unknown => (sql.unsafe ? sql.unsafe(TASK_COLUMNS) : TASK_COLUMNS)

  return {
    async insertQueued({ projectId, goal, idempotencyKey }) {
      // Bare ON CONFLICT DO NOTHING covers both unique indexes: the idempotency
      // key and uniq_tasks_active_project (one queued/running task per project).
      const rows = (await sql`
        INSERT INTO tasks (project_id, goal, idempotency_key, status)
        VALUES (${projectId}, ${goal}, ${idempotencyKey}, 'queued')
        ON CONFLICT DO NOTHING
        RETURNING ${columns()}
      `) as TaskRow[]
      return rows[0] ?? null
    },

    async findByIdempotencyKey(key) {
      const rows = (await sql`
        SELECT ${columns()}
        FROM tasks WHERE idempotency_key = ${key}
        LIMIT 1
      `) as TaskRow[]
      return rows[0] ?? null
    },

    async findActive(projectId) {
      const rows = (await sql`
        SELECT ${columns()}
        FROM tasks
        WHERE project_id = ${projectId} AND status IN ('queued', 'running', 'cancelling')
        LIMIT 1
      `) as TaskRow[]
      return rows[0] ?? null
    },

    async markFailed(taskId, reason) {
      // Only rows with no recorded launch can be finished here: the probe this
      // path relies on is not bound to a launch id, so it can never prove that a
      // launched agent is gone. A row being cancelled is never touched either:
      // leaving `cancelling` requires a stop proof, not a liveness guess.
      await sql`
        UPDATE tasks SET
          status = 'failed',
          error_message = ${reason},
          checkpoint = COALESCE(checkpoint, '{}'::jsonb) || '{"stopProof":"never_launched"}'::jsonb,
          updated_at = now(),
          finished_at = COALESCE(finished_at, now())
        WHERE id = ${taskId}
          AND status = 'queued'
          AND COALESCE(checkpoint->>'launchId', '') = ''
          AND COALESCE(checkpoint->>'launchPhase', 'none') = 'none'
          AND COALESCE(checkpoint->>'commandId', '') = ''
      `
    },

    async readActiveTaskIndexState() {
      // One query returning catalog facts plus the predicate text PostgreSQL
      // itself stored. Uniqueness, validity, readiness and key columns come from
      // pg_index (not from parsing DDL), and the predicate is compared against
      // PostgreSQL's own canonical rendering of status IN ('queued','running').
      const rows = (await sql`
        SELECT
          (i.indexrelid IS NOT NULL) AS found,
          COALESCE(i.indisunique, false) AS is_unique,
          COALESCE(i.indisvalid, false) AS is_valid,
          COALESCE(i.indisready, false) AS is_ready,
          (i.indpred IS NOT NULL) AS has_predicate,
          pg_get_indexdef(i.indexrelid) AS definition,
          pg_get_expr(i.indpred, i.indrelid) AS predicate,
          i.indnkeyatts AS key_count,
          (SELECT a.attname
             FROM pg_attribute a
            WHERE a.attrelid = i.indrelid AND a.attnum = i.indkey[0]) AS first_key_column
        FROM (SELECT to_regclass(${'public.' + ACTIVE_TASK_INDEX_NAME}::text) AS oid) ref
        LEFT JOIN pg_index i ON i.indexrelid = ref.oid
      `) as {
        found: boolean
        is_unique: boolean
        is_valid: boolean
        is_ready: boolean
        has_predicate: boolean
        definition: string | null
        predicate: string | null
        key_count: number | null
        first_key_column: string | null
      }[]

      const row = rows[0]
      if (!row) return null
      const keyCount = Number(row.key_count ?? 0)
      const columns = keyCount === 1 && row.first_key_column
        ? [row.first_key_column]
        : Array.from({ length: keyCount }, (_, index) => `(column ${index + 1})`)

      return {
        found: row.found === true,
        isUnique: row.is_unique === true,
        isValid: row.is_valid === true,
        isReady: row.is_ready === true,
        hasPredicate: row.has_predicate === true,
        columns,
        predicate: row.predicate ?? null,
        definition: row.definition ?? null,
      }
    },
  }
}

export type CreateTaskOutcome =
  | { kind: 'created'; task: TaskRow }
  | { kind: 'replay'; task: TaskRow }
  | { kind: 'busy'; activeTaskId: string }
  | { kind: 'needs_attention'; activeTaskId: string | null }
  | { kind: 'duplicate_key' }
  | { kind: 'guard_missing'; detail: string }

export async function createGuardedTask(
  params: { projectId: string; goal: string; idempotencyKey: string },
  deps: { store: TaskStore; probe: (task: TaskRow) => Promise<LivenessState> },
): Promise<CreateTaskOutcome> {
  // Without the partial unique index the INSERT below cannot conflict, so the
  // guard would fail silently. Refuse to create tasks instead.
  let readiness: IndexReadiness
  try {
    readiness = validateActiveTaskIndexState(await deps.store.readActiveTaskIndexState())
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'guard_missing', detail: `readiness check failed: ${message}` }
  }
  if (!readiness.ok) return { kind: 'guard_missing', detail: readiness.detail }

  // A key already used by another project (or by a finished task) must never be
  // reported as "this request was accepted", and must never expose that task id.
  const replay = await deps.store.findByIdempotencyKey(params.idempotencyKey)
  if (replay) {
    if (replay.project_id !== params.projectId) return { kind: 'duplicate_key' }
    if (!isTerminalStatus(replay.status)) return { kind: 'replay', task: replay }
    return { kind: 'duplicate_key' }
  }

  const active = await deps.store.findActive(params.projectId)
  if (active) {
    const liveness = await deps.probe(active)
    if (liveness === 'stopped' || liveness === 'gone') {
      await deps.store.markFailed(
        active.id,
        liveness === 'gone'
          ? 'Sandbox session ended before the task reported a result'
          : 'Task command had already stopped when a new task was requested',
      )
    } else if (liveness === 'running') {
      return { kind: 'busy', activeTaskId: active.id }
    } else {
      // Cannot prove the agent is gone: keep the project reserved.
      return { kind: 'needs_attention', activeTaskId: active.id }
    }
  }

  const inserted = await deps.store.insertQueued(params)
  if (inserted) return { kind: 'created', task: inserted }

  // Lost the atomic race against a concurrent insert.
  const stillActive = await deps.store.findActive(params.projectId)
  if (stillActive) return { kind: 'busy', activeTaskId: stillActive.id }
  return { kind: 'needs_attention', activeTaskId: null }
}

export function activeTaskConflictBody(activeTaskId: string): {
  error: 'project_busy'
  message: string
  activeTaskId: string
} {
  return {
    error: 'project_busy',
    message: 'يوجد مهمة نشطة لهذا المشروع. انتظر انتهاءها ثم أعد المحاولة.',
    activeTaskId,
  }
}

export function needsAttentionBody(activeTaskId: string | null): {
  error: 'task_needs_attention'
  message: string
  activeTaskId: string | null
} {
  return {
    error: 'task_needs_attention',
    message:
      'تعذّر التأكد من توقف مهمة سابقة، لذلك ما زال المشروع محجوزًا لحماية ملفاتك. ألغِ المهمة السابقة أولًا ثم أعد المحاولة.',
    activeTaskId,
  }
}

export function duplicateKeyBody(): { error: 'idempotency_key_reused'; message: string } {
  return {
    error: 'idempotency_key_reused',
    message: 'مفتاح هذا الطلب مستخدم من قبل لطلب آخر. أعد المحاولة بطلب جديد.',
  }
}

export function guardMissingBody(detail: string): {
  error: 'active_task_guard_missing'
  message: string
  detail: string
} {
  return {
    error: 'active_task_guard_missing',
    message: 'حماية المشروع من تداخل المهام غير مهيأة في قاعدة البيانات، لذلك أُوقف إنشاء المهام مؤقتًا.',
    detail,
  }
}
