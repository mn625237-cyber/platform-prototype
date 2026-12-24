import { getSessionFromRequest, reauthRequired } from '../_lib/auth.js'
import { isGitHubAuthError, listUserRepos, type RepoSummary } from '../_lib/github.js'
import { getSql } from '../_lib/db.js'
import { findProjectRow, indexProjectRows } from '../_lib/project-index.js'
import { json, unauthorized, serverError } from '../_lib/http.js'
import { safeMessage } from '../_lib/redact.js'

async function loadUserRepos(token: string): Promise<RepoSummary[] | Response> {
  try {
    return await listUserRepos(token)
  } catch (e) {
    if (isGitHubAuthError(e)) return reauthRequired()
    return serverError(safeMessage(e, 'Failed to list repositories'))
  }
}

type DbProject = {
  id: string
  repo_full_name: string
  repo_id: string | number
  sandbox_name: string | null
  directory: string | null
  opencode_session_id: string | null
  provisioned_at: string | null
}

export async function GET(req: Request): Promise<Response> {
const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const loaded = await loadUserRepos(session.gh_token)
  if (loaded instanceof Response) return loaded
  const repos = loaded

  try {
    const sql = getSql()
    const rows = (await sql`
      SELECT id, repo_full_name, repo_id, sandbox_name, directory, opencode_session_id, provisioned_at
      FROM projects WHERE user_id = (SELECT id FROM users WHERE github_user_id = ${session.sub} LIMIT 1)
    `) as DbProject[]

    const byId = indexProjectRows(rows)
    const projects = repos.map((repo) => {
      const dbRow = findProjectRow(byId, repo.id)
      const projectId = `github-${repo.id}`
      return {
        id: projectId,
        name: repo.name,
        fullName: repo.full_name,
        owner: repo.owner,
        private: repo.private,
        defaultBranch: repo.default_branch,
        updatedAt: repo.updated_at,
        provisioned: Boolean(dbRow && dbRow.provisioned_at),
        hasSession: Boolean(dbRow && dbRow.opencode_session_id),
      }
    })

    return json({ projects })
  } catch (e) {
    return serverError(safeMessage(e, 'Failed to list projects'))
  }
}
