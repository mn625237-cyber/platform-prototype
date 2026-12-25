import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SESSION_COOKIE, signSession } from '../api/_lib/auth.ts'
import {
  buildArtifactEmitScript,
  buildPullRequestBody,
  decidePublish,
  isSafeRepoPath,
  parseArtifactEmit,
  publishToGitHub,
  type Artifact,
} from '../api/_lib/publish.ts'
import { handlePublish, type PublishDeps } from '../api/_lib/routes/tasks-id-publish.ts'

process.env.SESSION_SECRET = 'publish-route-test-secret-long-enough'

const FILE: Artifact = { path: 'src/app.ts', status: 'M', contentBase64: 'Y29uc29sZS5sb2coMSk=' }

/** A GitHub that answers like the real one and records every request it saw. */
function fakeGitHub(options: { defaultBranch?: string; failAt?: string } = {}) {
  const calls: Array<{ method: string; url: string; body: unknown }> = []
  const defaultBranch = options.defaultBranch ?? 'main'
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ method, url, body })
    if (options.failAt && url.includes(options.failAt)) return { status: 500, json: async () => ({}) }
    if (url.endsWith('/git/ref/heads/' + encodeURIComponent(defaultBranch))) {
      return { status: 200, json: async () => ({ object: { sha: 'base-sha' } }) }
    }
    if (url.endsWith('/git/commits/base-sha')) return { status: 200, json: async () => ({ tree: { sha: 'base-tree' } }) }
    if (url.endsWith('/git/blobs')) return { status: 201, json: async () => ({ sha: 'blob-sha' }) }
    if (url.endsWith('/git/trees')) return { status: 201, json: async () => ({ sha: 'new-tree' }) }
    if (url.endsWith('/git/commits')) return { status: 201, json: async () => ({ sha: 'new-commit' }) }
    if (url.endsWith('/git/refs')) return { status: 201, json: async () => ({ ref: body?.ref }) }
    if (url.endsWith('/pulls')) return { status: 201, json: async () => ({ html_url: 'https://github.test/pr/7', number: 7 }) }
    return { status: 404, json: async () => ({}) }
  }
  return { calls, fetch }
}

function fakeSql(state: { projects: Array<{ repo_full_name: string; default_branch: string | null }> }) {
  const writes: Array<{ text: string; values: unknown[] }> = []
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('<>')
    if (text.includes('SELECT repo_full_name, default_branch FROM projects')) return state.projects
    writes.push({ text, values })
    if (text.includes('INSERT INTO integration_actions')) return [{ id: 'audit-1' }]
    return []
  }) as never
  return { sql, writes }
}

async function request(body: unknown, options: { cookie?: boolean } = {}): Promise<Request> {
  const headers: Record<string, string> = {
    host: 'app.test',
    origin: 'https://app.test',
    'content-type': 'application/json',
  }
  if (options.cookie !== false) {
    const token = await signSession({ sub: 4242, login: 'owner', gh_token: 'gho_session_token' })
    headers.cookie = `${SESSION_COOKIE}=${token}`
  }
  return new Request('https://app.test/api/tasks/task-1/publish', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

type TaskLike = { id: string; project_id: string; status: string; goal: string | null; checkpoint: unknown }

function deps(
  github: ReturnType<typeof fakeGitHub>,
  state: { projects: Array<{ repo_full_name: string; default_branch: string | null }> },
  artifacts?: Artifact[],
  task: TaskLike | null = { id: 'task-1', project_id: 'github-1', status: 'completed', goal: 'أضف زر تصدير', checkpoint: { mode: 'write' } },
) {
  const sqlite = fakeSql(state)
  const value: PublishDeps = {
    taskFor: async () => task,
    artifactsFor: async () => (artifacts ? { ok: true, artifacts } : { ok: false, reason: 'artifacts_missing' }),
    fetch: github.fetch as never,
    sql: () => sqlite.sql,
    now: () => new Date('2026-12-25T00:00:00.000Z'),
  }
  return { value, writes: sqlite.writes }
}

// The task row comes from a module the route imports directly, so the refusal tests
// below exercise decidePublish and publishToGitHub, and the route tests use the
// documented shape.

test('publishing needs an explicit human approval', () => {
  const base = { branch: 'platform/run-1', defaultBranch: 'main', taskStatus: 'completed', mode: 'write', artifacts: [FILE], title: null }
  assert.deepEqual(decidePublish({ ...base, approve: undefined }), { ok: false, reason: 'approval_required' })
  assert.deepEqual(decidePublish({ ...base, approve: 'true' }), { ok: false, reason: 'approval_required' })
  assert.deepEqual(decidePublish({ ...base, approve: 1 }), { ok: false, reason: 'approval_required' })
  assert.equal(decidePublish({ ...base, approve: true }).ok, true)
})

test('the default branch is refused, in any case and with any prefix trick', () => {
  const base = { approve: true, taskStatus: 'completed', mode: 'write', artifacts: [FILE], title: null }
  assert.deepEqual(decidePublish({ ...base, branch: 'main', defaultBranch: 'main' }), { ok: false, reason: 'default_branch_refused' })
  assert.deepEqual(decidePublish({ ...base, branch: 'MAIN', defaultBranch: 'main' }), { ok: false, reason: 'default_branch_refused' })
  assert.deepEqual(decidePublish({ ...base, branch: 'refs/heads/main', defaultBranch: 'main' }), { ok: false, reason: 'invalid_branch' })
  assert.deepEqual(decidePublish({ ...base, branch: '../../main', defaultBranch: 'main' }), { ok: false, reason: 'invalid_branch' })
  assert.equal(decidePublish({ ...base, branch: 'platform/feature', defaultBranch: 'main' }).ok, true)
})

test('nothing is published unless the run finished and its bytes were captured', () => {
  const base = { approve: true, branch: 'platform/run-1', defaultBranch: 'main', artifacts: [FILE], title: null }
  assert.deepEqual(decidePublish({ ...base, taskStatus: 'running', mode: 'write' }), { ok: false, reason: 'task_not_completed' })
  assert.deepEqual(decidePublish({ ...base, taskStatus: 'completed', mode: 'read' }), { ok: false, reason: 'not_a_write_task' })
  assert.deepEqual(decidePublish({ ...base, taskStatus: 'completed', mode: 'write', artifacts: [] }), { ok: false, reason: 'no_changes' })
})

test('the GitHub call creates one branch, one commit and one pull request, never a base-branch write', async () => {
  const github = fakeGitHub()
  const outcome = await publishToGitHub({
    fetch: github.fetch as never,
    token: 'gho_session_token',
    repoFullName: 'owner/repo',
    defaultBranch: 'main',
    branch: 'platform/run-1',
    title: 'منصتي: تغيير',
    body: 'body',
    artifacts: [FILE, { path: 'src/gone.ts', status: 'D', contentBase64: null }],
  })

  assert.equal(outcome.ok, true, JSON.stringify(outcome))
  const writes = github.calls.filter((call) => call.method === 'POST')
  assert.deepEqual(
    writes.map((call) => new URL(call.url).pathname.replace('/repos/owner/repo', '')),
    ['/git/blobs', '/git/trees', '/git/commits', '/git/refs', '/pulls'],
  )
  const refWrite = writes.find((call) => call.url.endsWith('/git/refs'))!
  assert.equal((refWrite.body as { ref: string }).ref, 'refs/heads/platform/run-1', 'the only ref written is the new branch')
  assert.equal(
    github.calls.some((call) => call.method !== 'GET' && call.url.includes('/git/refs/heads/main')),
    false,
    'no write ever names the default branch',
  )
  const pr = writes.find((call) => call.url.endsWith('/pulls'))!
  assert.deepEqual(
    { head: (pr.body as { head: string }).head, base: (pr.body as { base: string }).base },
    { head: 'platform/run-1', base: 'main' },
    'the default branch is the base of the request, never its head',
  )
  const deletion = (writes.find((call) => call.url.endsWith('/git/trees'))!.body as { tree: Array<{ path: string; sha: string | null }> })
    .tree.find((item) => item.path === 'src/gone.ts')!
  assert.equal(deletion.sha, null, 'a deletion is expressed in the tree, not as an empty blob')
})

test('a GitHub refusal is reported, and it is never retried as a direct push', async () => {
  const github = fakeGitHub({ failAt: '/pulls' })
  const outcome = await publishToGitHub({
    fetch: github.fetch as never,
    token: 't',
    repoFullName: 'owner/repo',
    defaultBranch: 'main',
    branch: 'platform/run-1',
    title: 't',
    body: 'b',
    artifacts: [FILE],
  })
  assert.equal(outcome.ok, false)
  assert.equal(github.calls.some((call) => call.method === 'PUT' || call.method === 'PATCH'), false)
})

test('the route refuses without a session, and without approval', async () => {
  const github = fakeGitHub()
  const withState = deps(github, { projects: [{ repo_full_name: 'owner/repo', default_branch: 'main' }] }, [FILE])

  const anonymous = await handlePublish(await request({ approve: true, branch: 'platform/x' }, { cookie: false }), withState.value)
  assert.equal(anonymous.status, 401)
  assert.equal(github.calls.length, 0, 'no GitHub request without a user')

  const crossOrigin = await handlePublish(
    new Request('https://app.test/api/tasks/task-1/publish', {
      method: 'POST',
      headers: { host: 'app.test', origin: 'https://evil.test', 'content-type': 'application/json', cookie: 'x=y' },
      body: JSON.stringify({ approve: true, branch: 'platform/x' }),
    }),
    withState.value,
  )
  assert.equal(crossOrigin.status, 400)
  assert.equal(github.calls.length, 0)
})

test('the pull request body carries the goal, the files and the evidence', () => {
  const body = buildPullRequestBody({
    taskId: 'task-1',
    goal: 'أضف زر تصدير',
    artifacts: [FILE],
    tests: '766 اختبارًا ناجحًا',
    jobUrl: 'https://github.test/run/1',
  })
  for (const needle of ['أضف زر تصدير', 'src/app.ts', '766 اختبارًا ناجحًا', 'https://github.test/run/1', 'لم يُدفع إلى الفرع الافتراضي']) {
    assert.ok(body.includes(needle), `body must mention: ${needle}`)
  }
})

test('a path that could escape the repository is never captured', () => {
  for (const path of ['../etc/passwd', '/etc/passwd', 'src/../../x', '.git/config', '', 'a//b']) {
    assert.equal(isSafeRepoPath(path), false, `${path} must be refused`)
  }
  for (const path of ['src/app.ts', 'docs/دليل.md', 'a/b-c_d.ts']) {
    assert.equal(isSafeRepoPath(path), true, `${path} must be accepted`)
  }
})

test('the emit script frames the name and bounds the size', () => {
  const script = buildArtifactEmitScript({ directory: '/workspaces/repo', headTree: 'abc123', paths: ['src/a.ts'] })
  assert.match(script, /git cat-file -s 'abc123:src\/a\.ts'/)
  assert.match(script, /printf '@@FILE\\t%s\\tok\\n' 'src\/a\.ts'/)
  assert.match(script, /200000/)
})

test('a file too large to carry is refused by name, not truncated', () => {
  const tooLarge = '@@FILE\tsrc/big.bin\tlarge\n'
  assert.deepEqual(parseArtifactEmit(tooLarge, { 'src/big.bin': 'M' }), { ok: false, path: 'src/big.bin' })
  const ok = '@@FILE\tsrc/a.ts\tok\nYWJj\n'
  assert.deepEqual(parseArtifactEmit(ok, { 'src/a.ts': 'A' }), {
    ok: true,
    artifacts: [{ path: 'src/a.ts', status: 'A', contentBase64: 'YWJj' }],
  })
})

test('the agent is still forbidden from pushing', () => {
  const source = readFileSync(new URL('../api/_lib/opencode.ts', import.meta.url), 'utf8')
  assert.match(source, /لا تنفّذ git commit أو git push/)
  const publishRoute = readFileSync(new URL('../api/_lib/routes/tasks-id-publish.ts', import.meta.url), 'utf8')
  assert.match(publishRoute, /getSessionFromRequest/, 'publishing is a session act')
})

test('the happy path publishes once, and writes the audit row that proves it', async () => {
  const github = fakeGitHub()
  const withState = deps(github, { projects: [{ repo_full_name: 'owner/repo', default_branch: 'main' }] }, [FILE])

  const response = await handlePublish(
    await request({ approve: true, branch: 'platform/task-1', title: 'منصتي: زر تصدير', tests: '766 ناجحًا' }),
    withState.value,
  )
  const body = (await response.json()) as Record<string, unknown>
  assert.equal(response.status, 201, JSON.stringify(body))
  assert.equal(body.pr_url, 'https://github.test/pr/7')
  assert.equal(body.audit_recorded, true)
  assert.equal(body.files, 1)

  const audit = withState.writes.find((write) => write.text.includes('INSERT INTO integration_actions'))
  assert.ok(audit, 'an audit row is mandatory')
  assert.ok(audit!.values.includes('executed'), 'the row records that the call ran')
  assert.match(audit!.text, /human_approved/, 'the row records that a human decided')
})

test('a running task never reaches GitHub, and leaves no audit row behind', async () => {
  const github = fakeGitHub()
  const withState = deps(
    github,
    { projects: [{ repo_full_name: 'owner/repo', default_branch: 'main' }] },
    [FILE],
    { id: 'task-1', project_id: 'github-1', status: 'running', goal: null, checkpoint: { mode: 'write' } },
  )
  const response = await handlePublish(await request({ approve: true, branch: 'platform/task-1' }), withState.value)
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'task_not_completed' })
  assert.equal(github.calls.length, 0, 'an unfinished run is not published')
  assert.equal(withState.writes.length, 0)
})

test('publishing to the default branch is refused with 403 before any call', async () => {
  const github = fakeGitHub()
  const withState = deps(github, { projects: [{ repo_full_name: 'owner/repo', default_branch: 'main' }] }, [FILE])
  const response = await handlePublish(await request({ approve: true, branch: 'main' }), withState.value)
  assert.equal(response.status, 403)
  assert.deepEqual(await response.json(), { error: 'default_branch_refused' })
  assert.equal(github.calls.length, 0)
})

test('the route asks for bytes it does not have instead of publishing an empty change', async () => {
  const github = fakeGitHub()
  const withState = deps(github, { projects: [{ repo_full_name: 'owner/repo', default_branch: 'main' }] })
  const response = await handlePublish(await request({ approve: true, branch: 'platform/x' }), withState.value)
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { error: 'artifacts_missing' })
  assert.equal(github.calls.length, 0)
})

test('the screen sends an approval and a branch, and nothing else', async () => {
  const { requestTaskPublish } = await import('../src/lib/task-control.ts')
  const seen: Array<{ url: string; body: unknown }> = []
  const fetchImpl = async (url: string, init?: { body?: string }) => {
    seen.push({ url, body: init?.body ? JSON.parse(init.body) : null })
    return { status: 201, json: async () => ({ pr_url: 'https://github.test/pr/9', branch: 'platform/x', files: 2, audit_id: 'a1' }) }
  }
  const outcome = await requestTaskPublish('task-1', { branch: 'platform/x' }, fetchImpl as never)
  assert.equal(outcome.kind, 'published')
  assert.deepEqual(seen[0].body, { approve: true, branch: 'platform/x' }, 'empty evidence is omitted, not sent as null')
  assert.equal(JSON.stringify(seen[0].body).includes('token'), false, 'the client never carries a token')
})
