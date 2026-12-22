export type TaskChangeFile = { path: string; status: string }

export type TaskChanges = {
  files: TaskChangeFile[]
  filesChanged: number
  insertions: number | null
  deletions: number | null
  truncated: boolean
}

const STATUS_LABELS: Record<string, string> = {
  new: 'جديد',
  added: 'مضاف',
  modified: 'معدّل',
  deleted: 'محذوف',
  renamed: 'منقول',
  changed: 'متغيّر',
}

export function changeStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? STATUS_LABELS.changed
}

function filesWord(count: number): string {
  if (count === 1) return 'ملفًا واحدًا'
  if (count === 2) return 'ملفين'
  if (count <= 10) return `${count} ملفات`
  return `${count} ملفًا`
}

export function changeHeadline(changes: TaskChanges): string {
  if (changes.filesChanged === 0) return 'لم يغيّر الوكيل أي ملف في هذه المهمة.'
  return `غيّر الوكيل ${filesWord(changes.filesChanged)}`
}

export function changeTotals(changes: TaskChanges): string {
  const parts: string[] = []
  if (changes.insertions !== null) parts.push(`+${changes.insertions}`)
  if (changes.deletions !== null) parts.push(`-${changes.deletions}`)
  return parts.join(' / ')
}

export function asTaskChanges(value: unknown): TaskChanges | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.files) || typeof record.filesChanged !== 'number') return null

  const files: TaskChangeFile[] = []
  for (const entry of record.files) {
    if (typeof entry !== 'object' || entry === null) continue
    const file = entry as Record<string, unknown>
    if (typeof file.path === 'string' && typeof file.status === 'string') {
      files.push({ path: file.path, status: file.status })
    }
  }

  return {
    files,
    filesChanged: record.filesChanged,
    insertions: typeof record.insertions === 'number' ? record.insertions : null,
    deletions: typeof record.deletions === 'number' ? record.deletions : null,
    truncated: record.truncated === true,
  }
}
