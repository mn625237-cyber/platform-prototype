import { Sandbox } from '@vercel/sandbox'

export type SandboxRunResult = { commandId: string }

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
): Promise<SandboxRunResult> {
  const quotedArgs = args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ')
  const dir = cwd ? `'${cwd.replace(/'/g, "'\\''")}'` : '.'
  const shellCmd = `cd ${dir} && opencode ${quotedArgs}`
  const cmd = await sandbox.runCommand({
    cmd: 'sh',
    args: ['-c', shellCmd],
    detached: true,
  })
  const id = (cmd as { id?: string; commandId?: string }).id
    ?? (cmd as { id?: string; commandId?: string }).commandId
  if (!id) throw new Error('Sandbox returned no command id')
  return { commandId: id }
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
