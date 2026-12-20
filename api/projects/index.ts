import { getSessionFromRequest } from '../../lib/auth.js'
import { listUserRepos } from '../../lib/github.js'
import { getSql } from '../../lib/db.js'
import { json, badRequest, unauthorized, serverError } from '../../lib/http.js'

type DbProject = {
  id: string
  repo_full_name: string
  repo_id: number
  sandbox_name: string | null
  directory: string | null
  opencode_session_id: string | null
  provisioned_at: string | null
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'GET') return badRequest('Method not allowed')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  try {
    const repos = await listUserRepos(session.gh_token)
    const sql = getSql()
    const rows = (await sql`
      SELECT id, repo_full_name, repo_id, sandbox_name, directory, opencode_session_id, provisioned_at
      FROM projects WHERE user_id = (SELECT id FROM users WHERE github_user_id = ${session.sub} LIMIT 1)
    `) as DbProject[]

    const byId = new Map(rows.map((r) => [r.repo_id, r]))
    const projects = repos.map((repo) => {
      const dbRow = byId.get(repo.id)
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
    return serverError(e instanceof Error ? e.message : 'Failed to list projects')
  }
}
