import { getSessionFromRequest } from '../auth.js'
import { badRequest, json, notFound, originOkStrict, serverError, unauthorized } from '../http.js'
import { safeMessage } from '../redact.js'
import { getSql } from '../db.js'
import { getTaskForUser } from '../tasks.js'
import type { Artifact } from '../publish.js'
import {
  buildArtifactEmitScript,
  buildPullRequestBody,
  decidePublish,
  isSafeRepoPath,
  publishToGitHub,
  type GitHubCall,
} from '../publish.js'

export const config = { runtime: 'nodejs' as const }

type TaskLike = {
  readonly id: string
  readonly project_id: string
  readonly status: string
  readonly goal: string | null
  readonly checkpoint: unknown
}

export type PublishDeps = {
  /** The task row, scoped to the session user. A seam, so the route is testable. */
  readonly taskFor: (taskId: string, userId: number) => Promise<TaskLike | null>
  /** Where the run's files came from. In production this is the sandbox capture. */
  readonly artifactsFor: (taskId: string, checkpoint: CheckpointLike) => Promise<{ ok: true; artifacts: Artifact[] } | { ok: false; reason: string }>
  readonly fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json?: () => Promise<unknown> }>
  readonly sql: () => ReturnType<typeof getSql>
  readonly now: () => Date
}

type CheckpointLike = {
  mode?: string
  artifacts?: unknown
  changes?: { files?: Array<{ path: string; status: string }> }
  [key: string]: unknown
}

function storedArtifacts(checkpoint: CheckpointLike): Artifact[] {
  const raw = Array.isArray(checkpoint.artifacts) ? checkpoint.artifacts : []
  return raw.flatMap((item) => {
    const entry = item as { path?: unknown; status?: unknown; contentBase64?: unknown }
    if (typeof entry.path !== 'string' || !isSafeRepoPath(entry.path)) return []
    return [{
      path: entry.path,
      status: typeof entry.status === 'string' ? entry.status : 'M',
      contentBase64: typeof entry.contentBase64 === 'string' ? entry.contentBase64 : null,
    }]
  })
}

/**
 * The audit row is the proof that a human asked and the server did. It is written
 * after the call, in the same table the integrations screen reads.
 */
async function recordPublish(params: {
  sql: ReturnType<typeof getSql>
  userId: number
  taskId: string
  branch: string
  result: Record<string, unknown>
  status: 'executed' | 'failed'
  at: Date
}): Promise<string | null> {
  await params.sql`
    INSERT INTO integrations (id, provider) VALUES ('github', 'github')
    ON CONFLICT (id) DO NOTHING
  `
  const rows = (await params.sql`
    INSERT INTO integration_actions (integration_id, action, risk, actor, requested_by, payload, status, decided_by, decided_at, executed_at, result)
    VALUES (
      'github', 'repo.publish_pr', 'write', 'user',
      (SELECT id FROM users WHERE github_user_id = ${params.userId} LIMIT 1),
      ${JSON.stringify({ taskId: params.taskId, branch: params.branch })}::jsonb,
      ${params.status}, 'human_approved', ${params.at.toISOString()}, ${params.at.toISOString()},
      ${JSON.stringify(params.result)}::jsonb
    )
    RETURNING id
  `) as Array<{ id: string }>
  return rows[0]?.id ?? null
}

export async function POST(req: Request): Promise<Response> {
  return await handlePublish(req, liveDeps())
}

export async function handlePublish(req: Request, deps: PublishDeps): Promise<Response> {
  if (!originOkStrict(req)) return badRequest('Invalid origin')
  const session = await getSessionFromRequest(req)
  if (!session) return unauthorized()

  const taskId = /\/api\/tasks\/([^/]+)\/publish$/.exec(new URL(req.url).pathname)?.[1]
  if (!taskId) return badRequest('Missing task id')

  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return badRequest('Invalid body')
  }
  if (!body || typeof body !== 'object') return badRequest('Invalid body')

  try {
    const task = await deps.taskFor(taskId, session.sub)
    if (!task) return notFound('Task not found')

    const sql = deps.sql()
    const projects = (await sql`
      SELECT repo_full_name, default_branch FROM projects WHERE id = ${task.project_id} LIMIT 1
    `) as Array<{ repo_full_name: string; default_branch: string | null }>
    const project = projects[0]
    if (!project) return notFound('Project not found')

    const checkpoint = (task.checkpoint || {}) as CheckpointLike
    const captured = await deps.artifactsFor(taskId, checkpoint)
    if (!captured.ok) return json({ error: captured.reason }, { status: 400 })

    const decision = decidePublish({
      approve: body.approve,
      branch: body.branch,
      defaultBranch: project.default_branch,
      taskStatus: task.status,
      mode: checkpoint.mode ?? null,
      artifacts: captured.artifacts,
      title: body.title,
    })
    if (!decision.ok) {
      const status = decision.reason === 'approval_required' ? 400 : decision.reason === 'default_branch_refused' ? 403 : 409
      return json({ error: decision.reason }, { status })
    }

    const outcome = await publishToGitHub({
      fetch: deps.fetch,
      token: session.gh_token,
      repoFullName: project.repo_full_name,
      defaultBranch: project.default_branch ?? 'main',
      branch: decision.branch,
      title: decision.title,
      body: buildPullRequestBody({
        taskId,
        goal: task.goal ?? '',
        artifacts: captured.artifacts,
        tests: typeof body.tests === 'string' ? body.tests : null,
        jobUrl: typeof body.job_url === 'string' ? body.job_url : null,
      }),
      artifacts: captured.artifacts,
    })

    const auditId = await recordPublish({
      sql,
      userId: session.sub,
      taskId,
      branch: decision.branch,
      status: outcome.ok ? 'executed' : 'failed',
      result: outcome.ok
        ? { pr_url: outcome.prUrl, pr_number: outcome.prNumber, commit: outcome.commitSha, files: captured.artifacts.length }
        : { reason: outcome.reason, upstream_status: outcome.status },
      at: deps.now(),
    })

    if (!outcome.ok) {
      return json({ error: outcome.reason, upstream_status: outcome.status, audit_recorded: Boolean(auditId) }, { status: 502 })
    }
    return json({
      ok: true,
      branch: outcome.branch,
      commit: outcome.commitSha,
      pr_url: outcome.prUrl,
      pr_number: outcome.prNumber,
      files: captured.artifacts.length,
      audit_recorded: Boolean(auditId),
      audit_id: auditId,
    }, { status: 201 })
  } catch (error) {
    return serverError(safeMessage(error, 'Failed to publish the task'))
  }
}

/**
 * Production source of files: the run kept them when it finished, because the
 * sandbox is gone by the time a human presses the button.
 */
export function liveDeps(): PublishDeps {
  return {
    taskFor: (taskId, userId) => getTaskForUser(taskId, userId),
    artifactsFor: async (_taskId, checkpoint) => {
      const artifacts = storedArtifacts(checkpoint)
      return artifacts.length > 0 ? { ok: true, artifacts } : { ok: false, reason: 'artifacts_missing' }
    },
    fetch: (url, init) => fetch(url, init) as never,
    sql: () => getSql(),
    now: () => new Date(),
  }
}

export type { GitHubCall }
export { buildArtifactEmitScript }
