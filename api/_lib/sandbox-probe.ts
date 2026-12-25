import { getSandboxByName, runShellCapture } from './sandbox.js'
import { ExecutionEnvironmentBlocked } from './deployment-env.js'
import { readCheckpoint, readLaunchRef, type LaunchRef } from './task-cancel.js'
import type { LivenessState } from './task-guard.js'
import { decideGroupOwnership, type GroupEvidence, type ProcessFacts } from './launch-identity.js'
import { runStopSequence } from './task-stop-sequence.js'
import {
  buildAgentIdentityProbeScript,
  buildAgentProbeScript,
  buildAgentSignalScript,
  classifySandboxState,
  decideLiveness,
  parseIdentityProbeOutput,
  parseSignalOutput,
} from './agent-process-scripts.js'

type SandboxHandle = Awaited<ReturnType<typeof getSandboxByName>>

async function openSandbox(name: string): Promise<SandboxHandle | null> {
  try {
    return await getSandboxByName(name)
  } catch (error) {
    // "Unreachable" is not "gone": a refusal must never be read as a stopped sandbox.
    if (error instanceof ExecutionEnvironmentBlocked) throw error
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

export type SandboxState = 'down' | 'up' | 'unknown'

/**
 * A reported `stopped` sandbox is the only environmental proof that no process
 * of any launch can run. A failed connection is *not* a stopped sandbox: it is
 * `unknown`, so the caller keeps the project reserved.
 */
export async function readSandboxState(checkpoint: unknown): Promise<SandboxState> {
  const ref = readLaunchRef(checkpoint)
  if (!ref) return 'unknown'
  const sandbox = await openSandbox(ref.sandboxName)
  if (!sandbox) return 'unknown'
  const scope = classifySandboxState(readSandboxStatus(sandbox))
  if (scope === 'down') return 'down'
  if (scope === 'up') return 'up'
  return 'unknown'
}

async function probeWithSandbox(
  sandbox: SandboxHandle,
  ref: { agentPidFile: string | null },
): Promise<LivenessState> {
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

async function sendSignal(
  sandbox: SandboxHandle,
  pidFile: string,
  signal: 'TERM' | 'KILL',
  expectedPgid: number,
): Promise<'sent' | 'not-sent' | 'unknown' | 'refused'> {
  try {
    const out = await runShellCapture(sandbox, buildAgentSignalScript(pidFile, signal, expectedPgid))
    if (out.exitCode !== 0) return 'unknown'
    return parseSignalOutput(out.stdout).result
  } catch {
    return 'unknown'
  }
}

/**
 * Collects the evidence needed to prove the group still belongs to this launch.
 * A pid file that cannot be read, a missing marker, or unreadable /proc fields
 * all yield `null`, which the caller must treat as "do not signal".
 */
async function collectEvidence(sandbox: SandboxHandle, ref: LaunchRef): Promise<GroupEvidence | null> {
  if (!ref.agentPidFile || !ref.launchId || ref.launchIntentTicks === null) return null
  let stdout: string
  try {
    const probe = await runShellCapture(sandbox, buildAgentIdentityProbeScript(ref.agentPidFile))
    if (probe.exitCode !== 0) return null
    stdout = probe.stdout
  } catch {
    return null
  }
  const parsed = parseIdentityProbeOutput(stdout)
  if (parsed.state !== 'READABLE' || parsed.target === null) return null
  const members: ProcessFacts[] = parsed.members.map((member) => ({
    pid: member.pid,
    pgid: member.pgid,
    state: member.state,
    sessionId: member.sessionId,
    startTime: member.startTime,
    markerReadable: member.markerReadable,
    launchMarker: member.launchMarker,
  }))
  return {
    pgid: parsed.target,
    launchId: ref.launchId,
    commandId: ref.commandId,
    intentTime: ref.launchIntentTicks,
    members,
  }
}

export type CommandObservation = { known: boolean; running: boolean | null }

/** Read-only view of the SDK's own record for this launch's exec. */
export async function readCommandStatus(checkpoint: unknown): Promise<CommandObservation> {
  const ref = readLaunchRef(checkpoint)
  if (!ref?.commandId) return { known: false, running: null }
  const sandbox = await openSandbox(ref.sandboxName)
  if (!sandbox) return { known: false, running: null }
  try {
    const command = (await sandbox.getCommand(ref.commandId)) as unknown as { exitCode?: number | null }
    const exitCode = command.exitCode ?? null
    return { known: true, running: exitCode === null }
  } catch {
    return { known: false, running: null }
  }
}

/** Kills exactly one exec through the SDK. It is never a group signal. */
async function killCommandScoped(sandbox: SandboxHandle, commandId: string): Promise<boolean> {
  try {
    const command = (await sandbox.getCommand(commandId)) as unknown as {
      exitCode?: number | null
      kill?: (signal?: string) => Promise<unknown>
    }
    if (command.exitCode === null && typeof command.kill === 'function') {
      await command.kill('SIGTERM')
      return true
    }
  } catch {
    // the command is gone or unreadable; the probe decides the rest
  }
  return false
}

export type OwnershipKind = 'owned' | 'foreign' | 'unknown'

export type StopAttempt = {
  liveness: LivenessState
  ownership: OwnershipKind
  /** True only when a signal was delivered to a group proven to be ours. */
  signalSent: boolean
  commandKilled: boolean
  reason?: string
}

/**
 * One bounded stop attempt, with the sandbox as its only dependency. The signal
 * order and the ownership gate live in `runStopSequence`, which is exercised
 * directly by the test runner.
 */
export async function attemptStop(checkpoint: unknown): Promise<StopAttempt> {
  const ref = readLaunchRef(checkpoint)
  if (!ref) {
    return { liveness: 'unknown', ownership: 'unknown', signalSent: false, commandKilled: false, reason: 'no-checkpoint' }
  }
  const sandbox = await openSandbox(ref.sandboxName)
  if (!sandbox) {
    return {
      liveness: 'unknown',
      ownership: 'unknown',
      signalSent: false,
      commandKilled: false,
      reason: 'sandbox-unreachable',
    }
  }

  const result = await runStopSequence({
    hasPidFile: ref.agentPidFile !== null,
    readState: async () => {
      const scope = classifySandboxState(readSandboxStatus(sandbox))
      return scope === 'down' ? 'down' : scope === 'up' ? 'up' : 'unknown'
    },
    evidence: async () => await collectEvidence(sandbox, ref),
    decide: (evidence) => decideGroupOwnership(evidence),
    // The proven pgid travels with the evidence; the signal script re-reads the
    // pid file only to confirm it still names this exact group.
    groupOf: (evidence) => evidence.pgid,
    killCommand: async () => (ref.commandId ? await killCommandScoped(sandbox, ref.commandId) : false),
    signal: async (signal, pgid) =>
      ref.agentPidFile ? await sendSignal(sandbox, ref.agentPidFile, signal, pgid) : 'not-sent',
    probe: async () => await probeWithSandbox(sandbox, ref),
  })

  return result
}

/** Backwards-compatible wrapper: the stop result collapsed to liveness. */
export async function stopTaskCommand(checkpoint: unknown): Promise<LivenessState> {
  const attempt = await attemptStop(checkpoint)
  return attempt.liveness
}
