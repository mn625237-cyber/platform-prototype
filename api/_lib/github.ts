import { Octokit } from '@octokit/rest'

export type RepoSummary = {
  id: number
  name: string
  full_name: string
  private: boolean
  default_branch: string
  owner: string
  updated_at: string | null
}

export function createUserClient(ghToken: string): Octokit {
  return new Octokit({ auth: ghToken, userAgent: 'platform-prototype/0.1' })
}

export function isGitHubAuthError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  return (error as { status?: unknown }).status === 401
}

export async function listUserRepos(ghToken: string, perPage = 100): Promise<RepoSummary[]> {
  const octo = createUserClient(ghToken)
  const all: RepoSummary[] = []
  for (let page = 1; page <= 10; page++) {
    const res = await octo.repos.listForAuthenticatedUser({ per_page: perPage, page, sort: 'updated' })
    if (res.data.length === 0) break
    for (const r of res.data) {
      all.push({
        id: r.id,
        name: r.name,
        full_name: r.full_name,
        private: r.private,
        default_branch: r.default_branch || 'main',
        owner: r.owner?.login || '',
        updated_at: r.updated_at || null,
      })
    }
    if (res.data.length < perPage) break
  }
  return all
}

export async function getAuthenticatedUser(ghToken: string): Promise<{ id: number; login: string; avatar_url: string }> {
  const octo = createUserClient(ghToken)
  const res = await octo.users.getAuthenticated()
  return {
    id: res.data.id,
    login: res.data.login,
    avatar_url: res.data.avatar_url || '',
  }
}
