/**
 * Order guarantee for starting an agent.
 *
 * The read-only gate must run before the launcher is installed and before
 * OpenCode starts: when the proof fails nothing is written and no process is
 * created, so a refused task cannot leave a writable agent behind.
 *
 * Kept import-free so it can be exercised with a fake sandbox by the test runner.
 */

export type AgentScope = 'PGID' | 'NONE'

export type ExecNotCalledError = Error & { execNotCalled: true }

/** True only for a failure raised before `exec` was ever asked to run anything. */
export function isExecNotCalled(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { execNotCalled?: unknown }).execNotCalled === true
  )
}

/**
 * The gate and the launcher install both happen before `exec`, so a failure
 * there is the one case our own code can testify that nothing was launched.
 */
export async function runAgentCommand<T>(steps: {
  gate?: () => Promise<void>
  installLauncher: () => Promise<string>
  exec: (scope: AgentScope) => Promise<T>
}): Promise<{ result: T; scope: AgentScope }> {
  let installed: string
  try {
    if (steps.gate) await steps.gate()
    installed = await steps.installLauncher()
  } catch (error) {
    const tagged = (error instanceof Error ? error : new Error(String(error))) as ExecNotCalledError
    tagged.execNotCalled = true
    throw tagged
  }
  const scope: AgentScope = /SCOPE=PGID/.test(installed) ? 'PGID' : 'NONE'
  return { result: await steps.exec(scope), scope }
}
