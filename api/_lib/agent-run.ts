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

export async function runAgentCommand<T>(steps: {
  gate?: () => Promise<void>
  installLauncher: () => Promise<string>
  exec: (scope: AgentScope) => Promise<T>
}): Promise<{ result: T; scope: AgentScope }> {
  if (steps.gate) await steps.gate()
  const installed = await steps.installLauncher()
  const scope: AgentScope = /SCOPE=PGID/.test(installed) ? 'PGID' : 'NONE'
  return { result: await steps.exec(scope), scope }
}
