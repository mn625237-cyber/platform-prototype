import crypto from 'node:crypto'
import { Sandbox } from '@vercel/sandbox'
import { buildAgentLauncherInstallScript, buildAgentPaths } from './agent-process-scripts.js'
import { extractCommandId } from './command-id.js'
import { runAgentCommand } from './agent-run.js'
import { assertReadonlyReady } from './opencode-config.js'
import { requireExecutionEnvironment } from './deployment-env.js'

export type SandboxRunResult = { commandId: string; agentPidFile: string | null }

export type SandboxCommandStatus = {
  running: boolean
  exitCode: number | null
  stdout: string
  stderr: string
}

export async function createProjectSandbox(params: {
  name: string
  vcpus?: number
  timeoutMs?: number
}): Promise<Sandbox> {
  requireExecutionEnvironment()
  const opts = {
    name: params.name,
    resources: { vcpus: params.vcpus ?? 2 },
    timeout: params.timeoutMs ?? 45 * 60 * 1000,
  }
  return await Sandbox.create(opts as Parameters<typeof Sandbox.create>[0])
}

export async function getSandboxByName(name: string): Promise<Sandbox> {
  requireExecutionEnvironment()
  return await Sandbox.get({ name } as Parameters<typeof Sandbox.get>[0])
}

export async function runOpencodeCommand(
  sandbox: Sandbox,
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
  opts?: { readOnly?: boolean; timeoutMs?: number; launchId?: string },
): Promise<SandboxRunResult> {
  requireExecutionEnvironment()
  const directory = cwd ?? '.'
  const { pidFile, scriptPath } = buildAgentPaths(crypto.randomUUID())
  // The marker is how a stop attempt proves the group still belongs to us: a
  // pid is only a number, and the environment cannot be rewritten after exec.
  const runEnv = opts?.launchId ? { ...(env ?? {}), PB_LAUNCH_ID: opts.launchId } : env

  let gate: (() => Promise<void>) | null = null
  if (opts?.readOnly) {
    // Prove the read-only agent and its rules are the resolved ones, in the very
    // directory and environment the agent will run in. Nothing is started when
    // proof fails.
    gate = () =>
      assertReadonlyReady({
        directory,
        runShell: (script) => runShellCapture(sandbox, script, env),
      })
  }

  const { result: cmd, scope } = await runAgentCommand({
    ...(gate ? { gate } : {}),
    // The launcher records its own pid and execs the agent, so the pid is the
    // agent's; run under setsid it is also the process-group id of the task.
    installLauncher: async () =>
      (await runShellCapture(
        sandbox,
        buildAgentLauncherInstallScript({ scriptPath, pidFile, directory }),
      )).stdout,
    exec: async (agentScope) => {
      // timeoutMs is enforced by the sandbox at exec time and applies to detached
      // commands, so it kills the agent even if this function never gets to run.
      const limits = opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}
      return agentScope === 'PGID'
        ? sandbox.runCommand({ cmd: 'setsid', args: [scriptPath, ...args], detached: true, ...(runEnv ? { env: runEnv } : {}), ...limits })
        : sandbox.runCommand({ cmd: scriptPath, args, detached: true, ...(runEnv ? { env: runEnv } : {}), ...limits })
    },
  })

  const id = extractCommandId(cmd)
  if (!id) throw new Error('Sandbox returned no command id')
  // Without setsid the group is shared with the runner, so scoped killing and
  // verification are impossible: do not advertise a pid file we cannot trust.
  return { commandId: id, agentPidFile: scope === 'PGID' ? pidFile : null }
}

/** Reads the sandbox clock in /proc/uptime ticks, the same clock as process start times. */
export async function readSandboxTicks(sandbox: Sandbox): Promise<number | null> {
  requireExecutionEnvironment()
  try {
    const out = await runShellCapture(sandbox, "awk '{printf \"%d\", $1*100}' /proc/uptime 2>/dev/null || true")
    const value = out.stdout.trim()
    return /^\d+$/.test(value) ? Number(value) : null
  } catch {
    return null
  }
}

export async function getCommandStatus(sandbox: Sandbox, commandId: string): Promise<SandboxCommandStatus> {
  requireExecutionEnvironment()
  const cmd = await sandbox.getCommand(commandId)
  const c = cmd as unknown as {
    exitCode?: number | null
    stdout?: () => Promise<string>
    stderr?: () => Promise<string>
  }
  const exitCode = c.exitCode ?? null
  let stdout = ''
  let stderr = ''
  if (typeof c.stdout === 'function') {
    try { stdout = await c.stdout() } catch { stdout = '' }
  }
  if (typeof c.stderr === 'function') {
    try { stderr = await c.stderr() } catch { stderr = '' }
  }
  return { running: exitCode === null, exitCode, stdout, stderr }
}

export async function stopSandbox(sandbox: Sandbox): Promise<void> {
  requireExecutionEnvironment()
  await sandbox.stop()
}

export type ShellCapture = { stdout: string; stderr: string; exitCode: number | null }

export async function runShellCapture(
  sandbox: Sandbox,
  script: string,
  env?: Record<string, string>,
): Promise<ShellCapture> {
  requireExecutionEnvironment()
  const cmd = await sandbox.runCommand({
    cmd: 'sh',
    args: ['-c', script],
    ...(env ? { env } : {}),
  })
  const c = cmd as unknown as {
    exitCode?: number | null
    stdout?: () => Promise<string>
    stderr?: () => Promise<string>
  }
  let stdout = ''
  let stderr = ''
  if (typeof c.stdout === 'function') {
    try { stdout = await c.stdout() } catch { stdout = '' }
  }
  if (typeof c.stderr === 'function') {
    try { stderr = await c.stderr() } catch { stderr = '' }
  }
  return { stdout, stderr, exitCode: c.exitCode ?? null }
}
