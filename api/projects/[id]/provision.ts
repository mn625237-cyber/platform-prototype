import { getSessionFromRequest, reauthRequired } from '../../_lib/auth.js'
import { isGitHubAuthError, listUserRepos, type RepoSummary } from '../../_lib/github.js'
import { getSql } from '../../_lib/db.js'
import { createProjectSandbox, runShellCapture } from '../../_lib/sandbox.js'
import { json, badRequest, unauthorized, originOkStrict } from '../../_lib/http.js'
import { redactSecrets, redactValue } from '../../_lib/redact.js'
import { clonePaths, isSafeRepoFullName, provisionRepository } from '../../_lib/git-credential.js'
import crypto from 'node:crypto'

/**
 * Every message that leaves this route goes through the one redactor, with the
 * user's token among the known secrets, so an SDK or Octokit message that echoes
 * the credential can never reach the client.
 */
function safeFailure(status: number, message: string, secrets: Array<string | undefined>): Response {
  return json(redactValue({ error: redactSecrets(message, secrets), status }, secrets), { status })
}

async function loadUserRepos(token: string): Promise<RepoSummary[] | Response> {
  try {
    return await listUserRepos(token)
  } catch (e) {
    if (isGitHubAuthError(e)) return reauthRequired()
    return safeFailure(502, e instanceof Error ? e.message : 'Failed to list repositories', [token])
  }
}

export const config = { runtime: 'nodejs' as const }

function projectIdToRepoId(id: string): number | null {
  const m = /^github-(\d+)$/.exec(id)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n : null
}

type SandboxLike = Awaited<ReturnType<typeof createProjectSandbox>>

type FileSystemLike = {
  writeFile(path: string, data: string, encoding?: string): Promise<void>
  chmod(path: string, mode: number): Promise<void>
  stat(path: string): Promise<{ mode: number }>
}

/**
 * Writes a file at the requested mode and then reads the mode back.
 *
 * `writeFiles` accepts a `mode`, so the credential can be created with its
 * permissions instead of being created world-readable and narrowed afterwards.
 * The mode is verified rather than assumed: a channel that ignores it reports a
 * mismatch and the caller refuses to clone.
 */
async function secureWrite(
  sandbox: SandboxLike,
  path: string,
  content: string,
  mode: number,
): Promise<{ ok: boolean; mode: number | null }> {
  try {
    const batch = sandbox as unknown as {
      writeFiles?: (files: Array<{ path: string; content: string; mode?: number }>) => Promise<void>
    }
    const fs = sandbox.fs as unknown as FileSystemLike
    if (typeof batch.writeFiles === 'function') {
      await batch.writeFiles([{ path, content, mode }])
    } else {
      await fs.writeFile(path, content, 'utf8')
    }
    try {
      await fs.chmod(path, mode)
    } catch {
      // Verification below decides; a chmod failure is not silently accepted.
    }
    const stats = await fs.stat(path)
    const observed = stats.mode & 0o777
    return { ok: observed === mode, mode: observed }
  } catch {
    return { ok: false, mode: null }
  }
}

export async function POST(req: Request): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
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

    const directory = '/workspaces/repo'
    // Validate before allocating anything: an unsupported name never reaches a shell.
    if (!isSafeRepoFullName(repo.full_name)) {
      return badRequest('Unsupported repository name')
    }

    const sandboxName = `proj-${repoId}-${crypto.randomBytes(6).toString('hex')}`
    const sandbox = await createProjectSandbox({ name: sandboxName, vcpus: 2 })

    const secretList = [session.gh_token, process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY]
    // The credential reaches the sandbox through the filesystem API only, so it is
    // never an argument, a URL or a stream. When that channel cannot also restrict
    // and report permissions the route stops instead of cloning anyway.
    const fs = sandbox.fs as unknown as Partial<FileSystemLike> | undefined
    if (!fs || typeof fs.writeFile !== 'function' || typeof fs.chmod !== 'function' || typeof fs.stat !== 'function') {
      return safeFailure(
        503,
        'credential transport unavailable: refusing to clone without verifiable file permissions',
        secretList,
      )
    }

    const cleanRemote = `https://github.com/${repo.full_name}.git`
    const paths = clonePaths(crypto.randomBytes(8).toString('hex'))
    const outcome = await provisionRepository(
      {
        writeSecureFile: (target, content, mode) => secureWrite(sandbox, target, content, mode),
        runShell: (script) => runShellCapture(sandbox, script),
      },
      {
        directory,
        repoFullName: repo.full_name,
        cleanRemote,
        token: session.gh_token,
        paths,
      },
    )

    // Nothing below the `refused` branch runs for an unproven clone or scrub: the
    // project row is written only for a result that was actually verified.
    if (outcome.kind === 'refused') {
      return safeFailure(outcome.status, outcome.message, secretList)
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
      // A boolean pair proven by exit code + HEAD resolution + a scrub verdict.
      cloned: true,
      credentialsScrubbed: true,
      // A short commit proves which tree is on disk; an empty repository has none.
      headCommit: outcome.headCommit,
      emptyRepository: outcome.unborn,
      cloneDetail: redactSecrets(outcome.detail, secretList).slice(0, 300),
    })
  } catch (e) {
    return safeFailure(
      502,
      e instanceof Error ? e.message : 'Provision failed',
      [session.gh_token, process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY],
    )
  }
}
