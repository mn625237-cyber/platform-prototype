import { getSandboxByName, runShellCapture } from './sandbox.js'
import { readCheckpoint, type TaskCheckpoint } from './task-cancel.js'
import type { LivenessState } from './task-guard.js'
import {
  buildAgentProbeScript,
  buildAgentSignalScript,
  classifySandboxState,
  decideLiveness,
  parseSignalOutput,
} from './agent-process-scripts.js'

const STOP_ATTEMPTS = 10
const STOP_DELAY_MS = 250
const ESCALATE_AFTER_ATTEMPT = 4

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type SandboxHandle = Awaited<ReturnType<typeof getSandboxByName>>

async function openSandbox(name: string): Promise<SandboxHandle | null> {
  try {
    return await getSandboxByName(name)
  } catch {
    return null
  }
}

function readSandboxStatus(sandbox: SandboxHandle): string | null {
  try {
    const status = (sandbox as unknown as { status?: unknown }).status
    return typeof status === 'string' ? status : null
  } catch {
    return null
  }
}

async function probeWithSandbox(sandbox: SandboxHandle, ref: TaskCheckpoint): Promise<LivenessState> {
  const sandboxStatus = readSandboxStatus(sandbox)
  const scope = classifySandboxState(sandboxStatus)
  if (scope === 'down') return 'stopped'
  if (scope !== 'up') return 'unknown'
  if (!ref.agentPidFile) return 'unknown'

  try {
    const probe = await runShellCapture(sandbox, buildAgentProbeScript(ref.agentPidFile))
    return decideLiveness({ sandboxStatus, probeExitCode: probe.exitCode, probeStdout: probe.stdout })
  } catch {
    return 'unknown'
  }
}

/**
 * Asks the sandbox whether this task's process group is still alive. A sandbox
 * that cannot be read, a missing pid file, or a failing inspection tool all
 * resolve to `unknown`; `gone` is never inferred from an error message.
 */
export async function probeTaskCommand(checkpoint: unknown): Promise<LivenessState> {
  const ref = readCheckpoint(checkpoint)
  if (!ref) return 'unknown'
  const sandbox = await openSandbox(ref.sandboxName)
  if (!sandbox) return 'unknown'
  return probeWithSandbox(sandbox, ref)
}

async function sendSignal(sandbox: SandboxHandle, pidFile: string, signal: 'TERM' | 'KILL'): Promise<'sent' | 'not-sent' | 'unknown'> {
  try {
    const out = await runShellCapture(sandbox, buildAgentSignalScript(pidFile, signal))
    if (out.exitCode !== 0) return 'unknown'
    return parseSignalOutput(out.stdout).result
  } catch {
    return 'unknown'
  }
}

/**
 * Stops only the task's own process group, waits for it with a bounded deadline
 * and escalates to SIGKILL once. `stopped` is returned only after the process
 * group is proven empty; otherwise `running`/`unknown` keeps the project busy.
 */
export async function stopTaskCommand(checkpoint: unknown): Promise<LivenessState> {
  const ref = readCheckpoint(checkpoint)
  if (!ref) return 'unknown'
  const sandbox = await openSandbox(ref.sandboxName)
  if (!sandbox) return 'unknown'

  const scope = classifySandboxState(readSandboxStatus(sandbox))
  if (scope === 'down') return 'stopped'
  if (scope !== 'up') return 'unknown'
  if (!ref.agentPidFile) return 'unknown'

  // The SDK kill targets exactly this command id; the group signal below also
  // reaches its descendants. Nothing outside this task's group is signalled.
  try {
    const command = (await sandbox.getCommand(ref.commandId)) as unknown as {
      exitCode?: number | null
      kill?: (signal?: string) => Promise<unknown>
    }
    if (command.exitCode === null && typeof command.kill === 'function') {
      await command.kill('SIGTERM')
    }
  } catch {
    // the scoped group signal is the authoritative stop
  }

  if ((await sendSignal(sandbox, ref.agentPidFile, 'TERM')) !== 'sent') return 'unknown'

  for (let attempt = 0; attempt < STOP_ATTEMPTS; attempt += 1) {
    await sleep(STOP_DELAY_MS)
    const state = await probeWithSandbox(sandbox, ref)
    if (state === 'stopped') return 'stopped'
    if (state === 'unknown') return 'unknown'
    if (attempt === ESCALATE_AFTER_ATTEMPT && (await sendSignal(sandbox, ref.agentPidFile, 'KILL')) !== 'sent') {
      return 'unknown'
    }
  }
  return 'running'
}
