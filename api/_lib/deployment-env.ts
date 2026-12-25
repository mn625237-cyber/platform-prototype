export type DeploymentKind = 'production' | 'preview' | 'development' | 'unknown'

/**
 * Where this process is running. Vercel sets `VERCEL_ENV` on every deployment, so an
 * unset or unrecognised value means "not a deployment this code was written for".
 */
export function deploymentKind(env: NodeJS.ProcessEnv = process.env): DeploymentKind {
  const declared = (env.VERCEL_ENV ?? '').trim()
  if (declared === 'production') return 'production'
  if (declared === 'preview') return 'preview'
  if (declared === 'development') return 'development'
  return 'unknown'
}

/**
 * The execution environment (Vercel Sandbox) is production-only. Fail closed: only an
 * explicit `production` opens it, so a preview, a local run, or a deployment that
 * forgot to declare itself can never reach a real sandbox — or the tasks inside it.
 */
export function executionEnvironmentAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return deploymentKind(env) === 'production'
}

export class ExecutionEnvironmentBlocked extends Error {
  readonly deployment: DeploymentKind

  constructor(deployment: DeploymentKind) {
    super(`execution environment is disabled outside production (deployment: ${deployment})`)
    this.name = 'ExecutionEnvironmentBlocked'
    this.deployment = deployment
  }
}

/** The one place that decides whether the sandbox may be touched at all. */
export function requireExecutionEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  if (!executionEnvironmentAllowed(env)) throw new ExecutionEnvironmentBlocked(deploymentKind(env))
}

export const EXECUTION_BLOCKED_MESSAGE =
  'بيئة التنفيذ معطّلة في هذا النشر. المعاينة لا تتصل بأي صندوق رمل، ولا تقرأ حالته، ولا توقفه، ولا تغيّر حالة أي مهمة. نفّذ هذا الإجراء على النشر الإنتاجي.'

/** A refusal the caller can render as-is; it never carries task state. */
export function executionBlockedBody(env: NodeJS.ProcessEnv = process.env) {
  return {
    error: 'execution_environment_disabled' as const,
    reason: 'not_production' as const,
    deployment: deploymentKind(env),
    message: EXECUTION_BLOCKED_MESSAGE,
  }
}
