import crypto from 'node:crypto'
import { Sandbox } from '@vercel/sandbox'
import { buildAgentLauncherInstallScript, buildAgentPaths } from './agent-process-scripts.js'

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
  const opts = {
    name: params.name,
    resources: { vcpus: params.vcpus ?? 2 },
    timeout: params.timeoutMs ?? 45 * 60 * 1000,
  }
  return await Sandbox.create(opts as Parameters<typeof Sandbox.create>[0])
}

export async function getSandboxByName(name: string): Promise<Sandbox> {
  return await Sandbox.get({ name } as Parameters<typeof Sandbox.get>[0])
}

export async function runOpencodeCommand(
  sandbox: Sandbox,
  args: string[],
  cwd?: string,
  env?: Record<string, string>,
): Promise<SandboxRunResult> {
  const directory = cwd ?? '.'
  const { pidFile, scriptPath } = buildAgentPaths(crypto.randomUUID())

  // The launcher records its own pid and execs the agent, so the pid is the
  // agent's; run under setsid it is also the process-group id of the task.
  const install = await runShellCapture(
    sandbox,
    buildAgentLauncherInstallScript({ scriptPath, pidFile, directory }),
  )
  const scoped = /SCOPE=PGID/.test(install.stdout)

  const cmd = scoped
    ? await sandbox.runCommand({ cmd: 'setsid', args: [scriptPath, ...args], detached: true, ...(env ? { env } : {}) })
    : await sandbox.runCommand({ cmd: scriptPath, args, detached: true, ...(env ? { env } : {}) })

  const id = (cmd as { id?: string; commandId?: string }).id
    ?? (cmd as { id?: string; commandId?: string }).commandId
  if (!id) throw new Error('Sandbox returned no command id')
  // Without setsid the group is shared with the runner, so scoped killing and
  // verification are impossible: do not advertise a pid file we cannot trust.
  return { commandId: id, agentPidFile: scoped ? pidFile : null }
}

export async function getCommandStatus(sandbox: Sandbox, commandId: string): Promise<SandboxCommandStatus> {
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
  await sandbox.stop()
}

export type ShellCapture = { stdout: string; stderr: string; exitCode: number | null }

export async function runShellCapture(sandbox: Sandbox, script: string): Promise<ShellCapture> {
  const cmd = await sandbox.runCommand({ cmd: 'sh', args: ['-c', script] })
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
