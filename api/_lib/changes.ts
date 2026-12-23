export type ChangedFile = {
  path: string
  status: string
}

export type ChangeSummary = {
  files: ChangedFile[]
  filesChanged: number
  insertions: number | null
  deletions: number | null
  truncated: boolean
}

const MAX_FILES = 50
const TREE_HASH = /^[0-9a-f]{40,64}$/

export function isTreeHash(value: unknown): value is string {
  return typeof value === 'string' && TREE_HASH.test(value)
}

export function quoteShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/**
 * Snapshots the working tree as a git tree object without touching the real
 * index or worktree (`GIT_INDEX_FILE` points at a throwaway file). Diffing two
 * of these trees isolates one task's edits from earlier uncommitted work, and
 * stays correct whether or not the agent staged or committed anything.
 */
export function buildSnapshotScript(directory: string, indexFile: string): string {
  return [
    'set -e',
    `cd ${quoteShell(directory)}`,
    `export GIT_INDEX_FILE=${quoteShell(indexFile)}`,
    'rm -f "$GIT_INDEX_FILE"',
    'if git rev-parse --verify -q HEAD >/dev/null; then git read-tree HEAD; else git read-tree --empty; fi',
    'git add -A .',
    'git write-tree',
    'rm -f "$GIT_INDEX_FILE"',
  ].join('\n')
}

export function parseSnapshotTree(stdout: string): string | null {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  const last = lines[lines.length - 1]
  return last && isTreeHash(last) ? last : null
}

const IGNORED_READ_PREFIXES = ['.git/', '.opencode/']

/**
 * Paths a read task must never touch. `.git/` and `.opencode/` are excluded
 * because the agent's own state files live there and are not project edits.
 */
export function filterReadOnlyViolations(nameStatusText: string): string[] {
  const violations: string[] = []
  for (const line of nameStatusText.split('\n')) {
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const path = (parts[parts.length - 1] || '').trim()
    if (!path) continue
    if (IGNORED_READ_PREFIXES.some((prefix) => path === prefix.slice(0, -1) || path.startsWith(prefix))) continue
    violations.push(path)
  }
  return violations
}

export function buildTreeDiffScript(params: {
  directory: string
  baseTree: string
  headTree: string
  format: 'name-status' | 'numstat'
}): string {
  if (!isTreeHash(params.baseTree) || !isTreeHash(params.headTree)) {
    throw new Error('Invalid tree hash')
  }
  const flag = params.format === 'numstat' ? '--numstat' : '--name-status'
  return [
    `cd ${quoteShell(params.directory)}`,
    `git -c core.quotePath=false diff ${flag} --find-renames ${params.baseTree} ${params.headTree}`,
  ].join(' && ')
}

function normalizeStatusCode(code: string): string {
  const letter = code.charAt(0).toUpperCase()
  if (letter === 'A') return 'new'
  if (letter === 'D') return 'deleted'
  if (letter === 'R') return 'renamed'
  if (letter === 'C') return 'added'
  if (letter === 'M' || letter === 'T') return 'modified'
  return 'changed'
}

// `git diff --name-status` emits "M<TAB>path", or "R100<TAB>old<TAB>new" for renames.
function parseNameStatusLine(line: string): ChangedFile | null {
  const parts = line.split('\t')
  if (parts.length < 2) return null
  const path = (parts[parts.length - 1] || '').trim()
  if (!path) return null
  return { path, status: normalizeStatusCode(parts[0]) }
}

// Binary entries appear as "-\t-\tpath" and contribute no line counts.
function sumNumStat(text: string): { insertions: number | null; deletions: number | null } {
  let insertions = 0
  let deletions = 0
  let counted = false
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const added = Number(parts[0])
    const removed = Number(parts[1])
    if (!Number.isFinite(added) || !Number.isFinite(removed)) continue
    insertions += added
    deletions += removed
    counted = true
  }
  return counted ? { insertions, deletions } : { insertions: null, deletions: null }
}

export function summarizeChanges(input: {
  nameStatusText: string
  numStatText?: string | null
  maxFiles?: number
}): ChangeSummary {
  const maxFiles = input.maxFiles ?? MAX_FILES
  const files: ChangedFile[] = []
  for (const line of input.nameStatusText.split('\n')) {
    if (!line.trim()) continue
    const file = parseNameStatusLine(line)
    if (file) files.push(file)
  }

  const totals = sumNumStat(input.numStatText ?? '')
  return {
    files: files.slice(0, maxFiles),
    filesChanged: files.length,
    insertions: totals.insertions,
    deletions: totals.deletions,
    truncated: files.length > maxFiles,
  }
}
