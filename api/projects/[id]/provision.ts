import { getSessionFromRequest, reauthRequired } from '../../_lib/auth.js'
import { isGitHubAuthError, listUserRepos, type RepoSummary } from '../../_lib/github.js'
import { getSql } from '../../_lib/db.js'
import { createProjectSandbox } from '../../_lib/sandbox.js'
import { json, badRequest, unauthorized, originOkStrict } from '../../_lib/http.js'
import { redactSecrets, redactValue } from '../../_lib/redact.js'
import {
  buildAskpassScript,
  buildCleanupScript,
  buildCloneScript,
  clonePaths,
  isSafeRepoFullName,
} from '../../_lib/git-credential.js'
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

/**
 * Permissions are part of the credential channel, not a nicety: a secret readable
 * by every process in the sandbox is a leak we created. Failure is reported so the
 * caller can stop instead of cloning anyway.
 */
async function secureFile(sandbox: SandboxLike, path: string, mode: number): Promise<boolean> {
  try {
    await sandbox.fs.chmod(path, mode)
    return true
  } catch {
    return false
  }
}

/** Removes the credential and its helper, and reports the sandbox's own verdict. */
async function scrubCredentials(sandbox: SandboxLike, paths: { secretPath: string; askpassPath: string }): Promise<boolean> {
  try {
    const cleanup = await sandbox.runCommand({ cmd: 'sh', args: ['-c', buildCleanupScript(paths)] })
    const out = await (cleanup as unknown as { stdout: () => Promise<string> }).stdout()
    return /scrubbed=yes/.test(out)
  } catch {
    return false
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

    const secrets = [session.gh_token, process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY]
    // The credential reaches the sandbox through the filesystem API only, so it is
    // never an argument, a URL or a stream. When that channel is missing the route
    // stops rather than fall back to the shape that leaked.
    const fs = sandbox.fs as { writeFile?: unknown } | undefined
    if (!fs || typeof fs.writeFile !== 'function') {
      return safeFailure(
        503,
        'credential transport unavailable: refusing to clone with a credential in a command line',
        secrets,
      )
    }
    const cleanRemote = `https://github.com/${repo.full_name}.git`
    const paths = clonePaths(crypto.randomBytes(8).toString('hex'))
    let cloned = false
    let cloneDetail = ''
    let scrubbed: boolean | null = null
    try {
      const fsApi = sandbox.fs as { chmod?: unknown }
      if (typeof fsApi.chmod !== 'function') {
        return safeFailure(503, 'credential transport unavailable: cannot restrict credential file permissions', secrets)
      }
      await sandbox.fs.writeFile(paths.secretPath, session.gh_token, 'utf8')
      if (!(await secureFile(sandbox, paths.secretPath, 0o600))) {
        return safeFailure(503, 'credential transport unavailable: credential permissions could not be restricted', secrets)
      }
      await sandbox.fs.writeFile(paths.askpassPath, buildAskpassScript(paths.secretPath), 'utf8')
      if (!(await secureFile(sandbox, paths.askpassPath, 0o700))) {
        return safeFailure(503, 'credential transport unavailable: helper permissions could not be restricted', secrets)
      }
      // argv holds paths only: git reads the credential through GIT_ASKPASS.
      const cmd = await sandbox.runCommand({
        cmd: 'sh',
        args: ['-c', buildCloneScript({ directory, repoFullName: repo.full_name, cleanRemote, paths })],
      })
      const stdout = await (cmd as unknown as { stdout: () => Promise<string> }).stdout()
      cloned = /cloned=yes/.test(stdout)
      cloneDetail = redactSecrets(stdout.trim().slice(-300), secrets)
    } catch (e) {
      cloneDetail = redactSecrets(e instanceof Error ? e.message : 'clone failed', secrets)
    } finally {
      scrubbed = await scrubCredentials(sandbox, paths)
    }
    // A credential that could not be confirmed gone is a failed provision: the
    // route must not answer `provisioned` while the secret may still exist.
    if (scrubbed !== true) {
      return safeFailure(
        500,
        `credential cleanup could not be confirmed; the project is not marked provisioned (${cloneDetail || 'no clone detail'})`,
        secrets,
      )
    }
    if (!cloned) {
      return safeFailure(502, `repository clone failed: ${cloneDetail}`, secrets)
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
      // Never the raw stream: a boolean, a scrub verdict and a redacted tail.
      cloned,
      credentialsScrubbed: true,
      cloneDetail: cloneDetail.slice(0, 300),
    })
  } catch (e) {
    return safeFailure(
      502,
      e instanceof Error ? e.message : 'Provision failed',
      [session.gh_token, process.env.OPENROUTER_API_KEY, process.env.DEEPSEEK_API_KEY],
    )
  }
}
