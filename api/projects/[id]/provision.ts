import { getSessionFromRequest, reauthRequired } from '../../_lib/auth.js'
import { isGitHubAuthError, listUserRepos, type RepoSummary } from '../../_lib/github.js'
import { getSql } from '../../_lib/db.js'
import { createProjectSandbox } from '../../_lib/sandbox.js'
import { json, badRequest, unauthorized, serverError, originOk } from '../../_lib/http.js'
import crypto from 'node:crypto'

async function loadUserRepos(token: string): Promise<RepoSummary[] | Response> {
  try {
    return await listUserRepos(token)
  } catch (e) {
    if (isGitHubAuthError(e)) return reauthRequired()
    return serverError(e instanceof Error ? e.message : 'Failed to list repositories')
  }
}

export const config = { runtime: 'nodejs' as const }

function projectIdToRepoId(id: string): number | null {
  const m = /^github-(\d+)$/.exec(id)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n : null
}

export async function POST(req: Request): Promise<Response> {
if (!originOk(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const url = new URL(req.url)
  const pathMatch = /\/api\/projects\/([^/]+)\/provision/.exec(url.pathname)
  const id = pathMatch?.[1]
  if (!id) return badRequest('Missing project id')
  const repoId = projectIdToRepoId(id)
  if (!repoId) return badRequest('Invalid project id format')
  const projectId = `github-${repoId}`

  const loaded = await loadUserRepos(session.gh_token)
  if (loaded instanceof Response) return loaded
  const repo = loaded.find((r) => r.id === repoId)
  if (!repo) return badRequest('Repository not found')

  try {
    const sql = getSql()
    const userRows = (await sql`
      INSERT INTO users (github_user_id, login)
      VALUES (${session.sub}, ${session.login})
      ON CONFLICT (github_user_id) DO UPDATE SET login = EXCLUDED.login
      RETURNING id
    `) as { id: string }[]
    const userId = userRows[0].id

    const sandboxName = `proj-${repoId}-${crypto.randomBytes(6).toString('hex')}`
    const sandbox = await createProjectSandbox({ name: sandboxName, vcpus: 2 })

    const directory = '/workspaces/repo'
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.full_name)) {
      return badRequest('Unsupported repository name')
    }
    const cloneUrl = `https://x-access-token:${session.gh_token}@github.com/${repo.full_name}.git`
    const cleanRemote = `https://github.com/${repo.full_name}.git`
    // The clone URL carries the user token; the token is removed again so the
    // sandbox can neither push to the remote nor read the credential from .git/config.
    const cloneScript = `set -e
mkdir -p /workspaces
if [ ! -d "${directory}/.git" ]; then
  git clone "${cloneUrl}" "${directory}" 2>&1 | tail -5 || true
fi
if [ -d "${directory}/.git" ]; then
  git -C "${directory}" remote set-url origin "${cleanRemote}" >/dev/null 2>&1 || true
  git -C "${directory}" config --local --unset-all credential.helper >/dev/null 2>&1 || true
fi
echo "---"
git -C "${directory}" remote get-url origin 2>&1 || true
echo "---"
ls -la "${directory}" 2>&1 | head -5
echo "---"
git -C "${directory}" rev-parse --abbrev-ref HEAD 2>&1 || true
`
    let cloneStatus = 'unknown'
    try {
      const cmd = await sandbox.runCommand({
        cmd: 'sh',
        args: ['-c', cloneScript],
      })
      const stdout = await (cmd as unknown as { stdout: () => Promise<string> }).stdout()
      cloneStatus = stdout.slice(0, 500)
    } catch (e) {
      cloneStatus = e instanceof Error ? e.message : 'clone failed'
    }

    await sql`
      INSERT INTO projects (id, user_id, repo_full_name, repo_id, default_branch, sandbox_name, directory, opencode_session_id, provisioned_at)
      VALUES (${projectId}, ${userId}, ${repo.full_name}, ${repo.id}, ${repo.default_branch}, ${sandboxName}, ${directory}, NULL, now())
      ON CONFLICT (id) DO UPDATE SET
        sandbox_name = EXCLUDED.sandbox_name,
        directory = EXCLUDED.directory,
        provisioned_at = now(),
        updated_at = now()
    `

    return json({
      provisioned: true,
      projectId,
      sandboxName,
      directory,
      // A session id only exists after the agent actually runs; nothing is invented here.
      opencodeSessionId: null,
      clonePreview: cloneStatus,
    })
  } catch (e) {
    return serverError(e instanceof Error ? e.message : 'Provision failed')
  }
}
