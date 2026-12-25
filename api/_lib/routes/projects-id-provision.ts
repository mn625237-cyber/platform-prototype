import { getSessionFromRequest, reauthRequired } from '../auth.js'
import { isGitHubAuthError, listUserRepos, type RepoSummary } from '../github.js'
import { getSql } from '../db.js'
import { createProjectSandbox, runShellCapture } from '../sandbox.js'
import { json, badRequest, unauthorized, originOkStrict } from '../http.js'
import { redactSecrets, redactValue } from '../redact.js'
import { clonePaths, isSafeRepoFullName, provisionRepository } from '../git-credential.js'
import { secureWrite, type SecureFileChannel } from '../sandbox-files.js'
import crypto from 'node:crypto'
import { executionBlockedBody, executionEnvironmentAllowed } from '../deployment-env.js'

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

export async function POST(req: Request): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  // Preview deployments may look at the platform; they may never touch a real sandbox.
  if (!executionEnvironmentAllowed()) return json(executionBlockedBody(), { status: 503 })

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
    // never an argument, a URL or a stream. This assignment is the compile-time
    // proof of the assumption: the installed SDK must keep a write call that takes
    // a `mode`, plus `chmod` and `stat`, or `typecheck:api` fails here.
    const channel: SecureFileChannel = sandbox
    // The same assumption is re-checked at runtime, because shipped JavaScript can
    // disagree with its own declarations.
    if (
      typeof channel.writeFiles !== 'function' ||
      typeof channel.fs?.chmod !== 'function' ||
      typeof channel.fs?.stat !== 'function'
    ) {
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
        writeSecureFile: (target, content, mode) => secureWrite(channel, target, content, mode),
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
