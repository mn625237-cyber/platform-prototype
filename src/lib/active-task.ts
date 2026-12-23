/**
 * Restores an in-flight task after a reload.
 *
 * Only what the server actually knows is shown: status, when it started, and a
 * plain "the agent is working" line. No percentages or invented steps.
 */

/**
 * `unknown` is a reservation, not a status: the server keeps the project busy but
 * could not confirm the row, so nothing about the run may be claimed.
 */
export type ActiveTaskStatus = 'queued' | 'running' | 'cancelling' | 'unknown'

export type ActiveTask = {
  id: string
  projectId: string
  status: ActiveTaskStatus
  startedAt: string | null
  createdAt: string | null
  mode: 'read' | 'write' | null
  stopUnconfirmed: boolean
  stateUnverified: boolean
}

export type ActiveTaskCopy = {
  headline: string
  detail: string
  elapsedText: string | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

export function isActiveTaskStatus(value: unknown): value is ActiveTaskStatus {
  return value === 'queued' || value === 'running' || value === 'cancelling' || value === 'unknown'
}

/**
 * A task is restorable only when it is active *and* belongs to the project the
 * user is looking at, so switching projects can never resurrect a foreign task.
 */
export function parseActiveTask(payload: unknown, projectId: string): ActiveTask | null {
  const record = asRecord(payload)
  if (!record) return null
  if (typeof record.id !== 'string' || !record.id) return null
  if (!isActiveTaskStatus(record.status)) return null
  if (record.projectId !== projectId) return null

  const mode = record.mode === 'read' || record.mode === 'write' ? record.mode : null
  return {
    id: record.id,
    projectId,
    status: record.status,
    startedAt: typeof record.startedAt === 'string' ? record.startedAt : null,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : null,
    mode,
    stopUnconfirmed: record.stopUnconfirmed === true,
    stateUnverified: record.stateUnverified === true,
  }
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const seconds = total % 60
  const minutes = Math.floor(total / 60)
  const pad = (value: number): string => String(value).padStart(2, '0')
  if (minutes >= 60) return `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(seconds)}`
  return `${minutes}:${pad(seconds)}`
}

function elapsedSince(iso: string | null, nowMs: number): string | null {
  if (!iso) return null
  const started = Date.parse(iso)
  if (!Number.isFinite(started)) return null
  return formatElapsed(nowMs - started)
}

/** Describes an active task using only server facts. */
export function activeTaskCopy(task: ActiveTask, nowMs: number): ActiveTaskCopy {
  const runningFor = elapsedSince(task.startedAt ?? task.createdAt, nowMs)

  if (task.stopUnconfirmed) {
    return {
      headline: 'الوكيل يعمل — تعذّر تأكيد الإيقاف',
      detail: 'تجاوزت المهمة المهلة ولم نتمكن من إثبات توقف العملية. قد يكون الوكيل ما زال يعمل؛ ألغِ المهمة قبل إرسال غيرها.',
      elapsedText: runningFor ? `يعمل منذ ${runningFor}` : null,
    }
  }

  if (task.status === 'unknown' || task.stateUnverified) {
    // The server keeps the project reserved but could not confirm the row, so
    // neither "running" nor "finished" may be shown while it is re-checked.
    return {
      headline: 'جارٍ التحقق من حالة المهمة',
      detail:
        'لم نتمكن من تأكيد الحالة الحالية للمهمة بعد. يبقى المشروع مقفلًا حتى تُحسم الحالة وتُعاد المحاولة تلقائيًا؛ لا يمكن إرسال مهمة جديدة قبل ذلك.',
      elapsedText: null,
    }
  }

  if (task.status === 'cancelling') {
    // The stop was requested but not yet proven: the project stays reserved, so
    // the composer must stay closed and the task must keep being polled.
    return {
      headline: 'الإيقاف قيد الإثبات',
      detail: 'طُلب إيقاف الوكيل ولم يُثبت توقفه بعد. يبقى المشروع مقفلًا حتى يثبت التوقف؛ لا يمكن إرسال مهمة جديدة قبل ذلك.',
      elapsedText: runningFor ? `منذ ${runningFor}` : null,
    }
  }

  if (task.status === 'queued') {
    const waitingFor = elapsedSince(task.createdAt, nowMs)
    return {
      headline: 'المهمة في الانتظار',
      detail: 'لم يبدأ الوكيل بعد، وستبدأ المهمة تلقائيًا. لا حاجة لإعادة الإرسال.',
      elapsedText: waitingFor ? `في الانتظار منذ ${waitingFor}` : null,
    }
  }

  return {
    headline: 'الوكيل يعمل الآن',
    detail: 'لم تصل النتيجة بعد. ستظهر هنا فور اكتمال المهمة.',
    elapsedText: runningFor ? `يعمل منذ ${runningFor}` : null,
  }
}

/**
 * Decides whether a restore response may replace the task the UI is tracking.
 *
 * A response that started before a newer task was submitted must not win, yet the
 * same task may be re-applied (the 60s refresh does exactly that). Tasks already
 * observed as finished are retired, so a late response cannot resurrect them.
 */
export function shouldApplyRestore(
  currentTaskId: string | null,
  restored: ActiveTask | null,
  retiredTaskIds?: ReadonlySet<string>,
): restored is ActiveTask {
  if (!restored) return false
  if (retiredTaskIds?.has(restored.id)) return false
  if (!currentTaskId) return true
  return currentTaskId === restored.id
}
