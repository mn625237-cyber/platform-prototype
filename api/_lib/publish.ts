/**
 * Publishing a finished run as a pull request.
 *
 * The agent never pushes: it may edit a sandbox and nothing else. Publishing is a
 * human act — the screen asks, the server calls GitHub with the user's own session
 * token, and the audit row names who approved it. The target project's default
 * branch is never written: a new branch is created from it, and the pull request
 * is the only way in.
 */

export type Artifact = {
  /** Repository-relative path, already vetted. */
  readonly path: string
  /** `nf` status from name-status: A, M, D, R… */
  readonly status: string
  /** Base64 of the new content, or null for a deletion. */
  readonly contentBase64: string | null
}

export const MAX_ARTIFACTS = 20
export const MAX_ARTIFACT_BYTES = 200_000
/**
 * Repository paths are Unicode: an Arabic filename is a legitimate path, and dropping
 * it silently would publish a run that is missing a file the agent wrote.
 */
export function isSafeRepoPath(path: string): boolean {
  if (path.length === 0 || path.length > 300) return false
  if (path.startsWith('/') || path.endsWith('/')) return false
  if (path.includes('\\')) return false
  for (const character of path) {
    const code = character.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return false
    if (':*?"<>|'.includes(character)) return false
  }
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return false
  if (path === '.git' || path.startsWith('.git/')) return false
  return true
}

/**
 * Reads one file's bytes out of a git tree in the sandbox. Framed so a filename can
 * never be confused with content, and bounded so a stray binary cannot flood the run.
 */
export function buildArtifactEmitScript(params: {
  directory: string
  headTree: string
  paths: readonly string[]
}): string {
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`
  const lines = [
    'set -e',
    `cd ${quote(params.directory)}`,
    ...params.paths.flatMap((path) => [
      `if [ "$(git cat-file -s ${quote(`${params.headTree}:${path}`)} 2>/dev/null || echo -1)" -le ${MAX_ARTIFACT_BYTES} ] 2>/dev/null; then`,
      `  printf '@@FILE\\t%s\\tok\\n' ${quote(path)}`,
      `  git cat-file blob ${quote(`${params.headTree}:${path}`)} | base64 -w0`,
      '  printf "\\n"',
      'else',
      `  printf '@@FILE\\t%s\\tlarge\\n' ${quote(path)}`,
      'fi',
    ]),
  ]
  return lines.join('\n')
}

export type EmitResult = { ok: true; artifacts: Artifact[] } | { ok: false; path: string }

/**
 * A file too large to carry is refused by name: truncating it would publish a
 * different file than the one that was tested.
 */
export function parseArtifactEmit(stdout: string, statuses: Readonly<Record<string, string>>): EmitResult {
  const chunks = stdout.split('@@FILE\t').slice(1)
  const artifacts: Artifact[] = []
  for (const chunk of chunks) {
    const newline = chunk.indexOf('\n')
    if (newline < 0) continue
    const [path, verdict] = chunk.slice(0, newline).split('\t')
    if (!path) continue
    if (verdict !== 'ok') return { ok: false, path }
    const content = chunk.slice(newline + 1).split('\n')[0].trim()
    const status = statuses[path] ?? 'M'
    if (status === 'D') continue
    artifacts.push({ path, status, contentBase64: content.length > 0 ? content : '' })
  }
  return { ok: true, artifacts }
}

export type PublishRefusal =
  | 'approval_required'
  | 'task_not_completed'
  | 'not_a_write_task'
  | 'no_changes'
  | 'artifacts_missing'
  | 'artifact_too_large'
  | 'invalid_branch'
  | 'default_branch_refused'
  | 'empty_branch'

export type PublishDecision =
  | { ok: true; branch: string; title: string }
  | { ok: false; reason: PublishRefusal }

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{2,99}$/

/**
 * Every refusal is decided here, before a single request leaves the server. The
 * default branch is refused a second time inside the GitHub call, so a later caller
 * cannot skip this check by building the request itself.
 */
export function decidePublish(input: {
  approve: unknown
  branch: unknown
  defaultBranch: string | null
  taskStatus: string
  mode: string | null
  artifacts: readonly Artifact[]
  title: unknown
}): PublishDecision {
  if (input.approve !== true) return { ok: false, reason: 'approval_required' }
  if (input.taskStatus !== 'completed') return { ok: false, reason: 'task_not_completed' }
  if (input.mode !== 'write') return { ok: false, reason: 'not_a_write_task' }
  if (input.artifacts.length === 0) return { ok: false, reason: 'no_changes' }

  const branch = typeof input.branch === 'string' ? input.branch.trim() : ''
  if (branch.length === 0) return { ok: false, reason: 'empty_branch' }
  if (!BRANCH.test(branch) || branch.includes('..') || branch.startsWith('refs/')) {
    return { ok: false, reason: 'invalid_branch' }
  }
  const base = (input.defaultBranch ?? '').trim()
  if (base.length > 0 && branch.toLowerCase() === base.toLowerCase()) {
    return { ok: false, reason: 'default_branch_refused' }
  }
  const title = typeof input.title === 'string' && input.title.trim().length > 0
    ? input.title.trim().slice(0, 200)
    : `منصتي: ${describeChanges(input.artifacts)}`
  return { ok: true, branch, title }
}

export function describeChanges(artifacts: readonly Artifact[]): string {
  const counts = artifacts.reduce(
    (acc, item) => {
      if (item.status.startsWith('D')) acc.deleted += 1
      else if (item.status.startsWith('A')) acc.added += 1
      else acc.modified += 1
      return acc
    },
    { added: 0, modified: 0, deleted: 0 },
  )
  const parts: string[] = []
  if (counts.added > 0) parts.push(`${counts.added} ملفًا جديدًا`)
  if (counts.modified > 0) parts.push(`${counts.modified} معدّلًا`)
  if (counts.deleted > 0) parts.push(`${counts.deleted} محذوفًا`)
  return parts.length > 0 ? `${parts.join('، ')} في ${artifacts.length} ملفًا` : `${artifacts.length} ملفًا`
}

export function buildPullRequestBody(input: {
  taskId: string
  goal: string
  artifacts: readonly Artifact[]
  tests: string | null
  jobUrl: string | null
}): string {
  const lines = [
    '> هذا الطلب أنشأته منصة «منصتي» بموافقة بشرية صريحة، بعد مهمة ناجحة.',
    '',
    '## الهدف',
    '',
    input.goal.trim() || '(لم يُسجَّل نص الهدف)',
    '',
    '## ما تغيّر',
    '',
    ...input.artifacts.map((item) => `- \`${item.path}\` (${item.status})`),
    '',
    '## الدليل',
    '',
    `- معرّف المهمة: \`${input.taskId}\``,
    `- نتائج الاختبارات: ${input.tests?.trim() || 'لم تُسجَّل نتائج اختبارات مع المهمة'}`,
    `- تشغيل الفحص: ${input.jobUrl?.trim() || 'لم يُسجَّل رابط تشغيل'}`,
    '',
    '## ما لم يُفعل',
    '',
    'لم يُدفع إلى الفرع الافتراضي، ولم يُدمج شيء. الدمج قرار بشري في هذه الصفحة.',
  ]
  return lines.join('\n')
}

export type GitHubCall = {
  readonly method: 'GET' | 'POST'
  readonly url: string
  readonly body?: unknown
}

export type PublishOutcome =
  | { ok: true; branch: string; commitSha: string; prUrl: string; prNumber: number | null }
  | { ok: false; reason: string; status: number | null }

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json?: () => Promise<unknown> }>

const API = 'https://api.github.com'

/**
 * Creates a branch, a commit and a pull request through GitHub's git data API, so a
 * twenty-file change is five calls and never a partial tree. No request in this
 * function can write to the default branch: the only ref it creates is `branch`,
 * and the ref is refused here as well as in `decidePublish`.
 */
export async function publishToGitHub(input: {
  fetch: FetchLike
  token: string
  repoFullName: string
  defaultBranch: string
  branch: string
  title: string
  body: string
  artifacts: readonly Artifact[]
}): Promise<PublishOutcome> {
  if (input.branch.trim().toLowerCase() === input.defaultBranch.trim().toLowerCase()) {
    return { ok: false, reason: 'default_branch_refused', status: null }
  }
  const repo = input.repoFullName
  const headers = {
    authorization: `Bearer ${input.token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'user-agent': 'mnasati-platform',
  }

  const call = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const response = await input.fetch(`${API}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const json = response.json ? await response.json().catch(() => null) : null
    return { status: response.status, json }
  }

  const head = await call('GET', `/repos/${repo}/git/ref/heads/${encodeURIComponent(input.defaultBranch)}`)
  const headSha = (head.json as { object?: { sha?: string } } | null)?.object?.sha
  if (head.status !== 200 || !headSha) return { ok: false, reason: 'base_branch_unreadable', status: head.status }

  const baseCommit = await call('GET', `/repos/${repo}/git/commits/${headSha}`)
  const baseTree = (baseCommit.json as { tree?: { sha?: string } } | null)?.tree?.sha
  if (baseCommit.status !== 200 || !baseTree) return { ok: false, reason: 'base_tree_unreadable', status: baseCommit.status }

  const tree: Array<Record<string, unknown>> = []
  for (const artifact of input.artifacts) {
    if (artifact.contentBase64 === null) {
      tree.push({ path: artifact.path, mode: '100644', type: 'blob', sha: null })
      continue
    }
    const blob = await call('POST', `/repos/${repo}/git/blobs`, {
      content: artifact.contentBase64,
      encoding: 'base64',
    })
    const sha = (blob.json as { sha?: string } | null)?.sha
    if (blob.status !== 201 || !sha) return { ok: false, reason: 'blob_rejected', status: blob.status }
    tree.push({ path: artifact.path, mode: '100644', type: 'blob', sha })
  }

  const newTree = await call('POST', `/repos/${repo}/git/trees`, { base_tree: baseTree, tree })
  const treeSha = (newTree.json as { sha?: string } | null)?.sha
  if (newTree.status !== 201 || !treeSha) return { ok: false, reason: 'tree_rejected', status: newTree.status }

  const commit = await call('POST', `/repos/${repo}/git/commits`, {
    message: `${input.title}\n\nأنشأتها منصة «منصتي» بموافقة بشرية.`,
    tree: treeSha,
    parents: [headSha],
  })
  const commitSha = (commit.json as { sha?: string } | null)?.sha
  if (commit.status !== 201 || !commitSha) return { ok: false, reason: 'commit_rejected', status: commit.status }

  const ref = await call('POST', `/repos/${repo}/git/refs`, {
    ref: `refs/heads/${input.branch}`,
    sha: commitSha,
  })
  if (ref.status !== 201) return { ok: false, reason: 'branch_rejected', status: ref.status }

  const pr = await call('POST', `/repos/${repo}/pulls`, {
    title: input.title,
    head: input.branch,
    base: input.defaultBranch,
    body: input.body,
  })
  const prUrl = (pr.json as { html_url?: string } | null)?.html_url
  const prNumber = (pr.json as { number?: number } | null)?.number ?? null
  if (pr.status !== 201 || !prUrl) return { ok: false, reason: 'pull_request_rejected', status: pr.status }

  return { ok: true, branch: input.branch, commitSha, prUrl, prNumber }
}
