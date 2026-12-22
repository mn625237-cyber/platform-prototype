import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildAgentLauncherInstallScript,
  buildAgentProbeScript,
  buildAgentSignalScript,
  classifySandboxState,
  decideLiveness,
  parseProbeOutput,
  parseSignalOutput,
} from '../api/_lib/agent-process-scripts.ts'

const sh = (script: string, env?: NodeJS.ProcessEnv) =>
  execFileSync('sh', ['-c', script], { encoding: 'utf8', env: env ?? process.env })

// Runs the script with sh resolved absolutely, so PATH only affects the tools
// the script itself looks up (that is what the ps-failure tests exercise).
const shWithPath = (script: string, path: string) =>
  execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: path } })

// ---------------------------------------------------------------- pure parsing
test('probe output parsing maps states and reasons', () => {
  assert.deepEqual(parseProbeOutput('STATE=ALIVE\nIN_GROUP=2\nALIVE=2'), {
    state: 'ALIVE', reason: undefined, inGroup: 2, alive: 2,
  })
  assert.deepEqual(parseProbeOutput('STATE=STOPPED\nIN_GROUP=0\nALIVE=0'), {
    state: 'STOPPED', reason: undefined, inGroup: 0, alive: 0,
  })
  assert.deepEqual(parseProbeOutput('STATE=UNKNOWN\nREASON=ps-failed'), { state: 'UNKNOWN', reason: 'ps-failed' })
  assert.equal(parseProbeOutput('garbage').state, 'UNKNOWN')
  assert.equal(parseSignalOutput('RESULT=sent\nPGID=42').result, 'sent')
  assert.equal(parseSignalOutput('RESULT=unknown\nREASON=no-pid-file').result, 'unknown')
  assert.equal(parseSignalOutput('').result, 'unknown')
})

test('sandbox states are classified and anything unknown stays unknown', () => {
  assert.equal(classifySandboxState('stopped'), 'down')
  assert.equal(classifySandboxState('failed'), 'down')
  assert.equal(classifySandboxState('running'), 'up')
  assert.equal(classifySandboxState('STOPPING'), 'up')
  assert.equal(classifySandboxState('weird'), 'unknown')
  assert.equal(classifySandboxState(null), 'unknown')

  assert.equal(decideLiveness({ sandboxStatus: 'stopped', probeExitCode: null, probeStdout: null }), 'stopped')
  assert.equal(decideLiveness({ sandboxStatus: null, probeExitCode: 0, probeStdout: 'STATE=STOPPED' }), 'unknown')
  assert.equal(decideLiveness({ sandboxStatus: 'running', probeExitCode: 1, probeStdout: 'STATE=STOPPED' }), 'unknown')
  assert.equal(decideLiveness({ sandboxStatus: 'running', probeExitCode: 0, probeStdout: 'STATE=UNKNOWN\nREASON=ps-failed' }), 'unknown')
  assert.equal(decideLiveness({ sandboxStatus: 'running', probeExitCode: 0, probeStdout: 'STATE=ALIVE\nALIVE=1' }), 'running')
  assert.equal(decideLiveness({ sandboxStatus: 'running', probeExitCode: 0, probeStdout: 'STATE=STOPPED\nALIVE=0' }), 'stopped')
})

// ------------------------------------------------- inspection tool failure
test('a missing or failing ps is reported as UNKNOWN, never as stopped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-probe-'))
  try {
    const pidFile = join(dir, 'agent.pid')
    writeFileSync(pidFile, '4242\n')

    const noPs = join(dir, 'no-ps')
    mkdirSync(noPs)
    symlinkSync(execFileSync('sh', ['-c', 'command -v tr'], { encoding: 'utf8' }).trim(), join(noPs, 'tr'))
    symlinkSync(execFileSync('sh', ['-c', 'command -v awk'], { encoding: 'utf8' }).trim(), join(noPs, 'awk'))
    const noPsOut = shWithPath(buildAgentProbeScript(pidFile), noPs)
    assert.equal(parseProbeOutput(noPsOut).state, 'UNKNOWN')
    assert.equal(parseProbeOutput(noPsOut).reason, 'no-ps')

    const failingPs = join(dir, 'failing-ps')
    mkdirSync(failingPs)
    writeFileSync(join(failingPs, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const failingOut = shWithPath(buildAgentProbeScript(pidFile), `${failingPs}:${process.env.PATH}`)
    assert.equal(parseProbeOutput(failingOut).state, 'UNKNOWN')
    assert.equal(parseProbeOutput(failingOut).reason, 'ps-failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a missing or corrupt pid file is UNKNOWN, and unsafe group ids are refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-probe-'))
  try {
    const missing = parseProbeOutput(sh(buildAgentProbeScript(join(dir, 'nope.pid'))))
    assert.equal(missing.state, 'UNKNOWN')
    assert.equal(missing.reason, 'no-pid-file')

    const corruptFile = join(dir, 'corrupt.pid')
    writeFileSync(corruptFile, 'not-a-pid\n')
    assert.equal(parseProbeOutput(sh(buildAgentProbeScript(corruptFile))).reason, 'bad-pid-file')

    const unsafeFile = join(dir, 'unsafe.pid')
    writeFileSync(unsafeFile, '1\n')
    const refused = parseSignalOutput(sh(buildAgentSignalScript(unsafeFile, 'TERM')))
    assert.equal(refused.result, 'unknown')
    assert.equal(refused.reason, 'unsafe-pgid')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ------------------------------------------------------- real process groups
type Group = { pgid: number; pidFile: string }

function makeEnv(dir: string, mode: string): NodeJS.ProcessEnv {
  const bin = join(dir, 'bin')
  if (!existsSync(bin)) {
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'opencode'),
      [
        '#!/bin/sh',
        'case "$FAKE_MODE" in',
        '  child) sleep 30 & exec sleep 30 ;;',
        '  stubborn) trap \'\' TERM; sleep 30 ;;',
        '  *) exec sleep 30 ;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    )
  }
  return { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_MODE: mode }
}

async function startGroup(dir: string, name: string, mode: string): Promise<Group> {
  const pidFile = join(dir, `${name}.pid`)
  const scriptPath = join(dir, `${name}.sh`)
  const install = sh(
    buildAgentLauncherInstallScript({ scriptPath, pidFile, directory: dir }),
    makeEnv(dir, mode),
  )
  assert.match(install, /SCOPE=PGID/, 'test host must provide setsid')
  const child = spawn('setsid', [scriptPath], { env: makeEnv(dir, mode), stdio: 'ignore', detached: true })
  child.unref()
  for (let i = 0; i < 50; i += 1) {
    if (existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim().length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  const pgid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
  assert.ok(Number.isFinite(pgid) && pgid > 1, `bad pgid from launcher: ${pgid}`)
  return { pgid, pidFile }
}

const isAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch {
    return false
  }
}

async function probeUntil(pidFile: string, wanted: 'ALIVE' | 'STOPPED', tries = 25): Promise<string> {
  let last = ''
  for (let i = 0; i < tries; i += 1) {
    last = parseProbeOutput(sh(buildAgentProbeScript(pidFile))).state
    if (last === wanted) return last
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return last
}

const forceKill = (pgid: number) => {
  try { process.kill(-pgid, 'SIGKILL') } catch { /* already gone */ }
}

test('probe sees the agent and its non-opencode descendants, and stopping is scoped to that group', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-scope-'))
  let agent: Group | null = null
  let unrelated: Group | null = null
  try {
    agent = await startGroup(dir, 'agent', 'child')
    unrelated = await startGroup(dir, 'other', 'plain')

    const parsed = parseProbeOutput(sh(buildAgentProbeScript(agent.pidFile)))
    assert.equal(parsed.state, 'ALIVE')
    assert.ok((parsed.inGroup ?? 0) >= 2, `expected agent + descendant, got ${parsed.inGroup}`)

    const term = parseSignalOutput(sh(buildAgentSignalScript(agent.pidFile, 'TERM')))
    assert.equal(term.result, 'sent')
    assert.equal(String(term.pgid), String(agent.pgid))

    assert.equal(await probeUntil(agent.pidFile, 'STOPPED'), 'STOPPED', 'descendant kept the task alive')
    assert.equal(isAlive(unrelated.pgid), true, 'an unrelated group in the same sandbox must survive')
  } finally {
    if (agent) forceKill(agent.pgid)
    if (unrelated) forceKill(unrelated.pgid)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SIGTERM can be ignored: the task stays ALIVE until the bounded escalation sends SIGKILL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pb-stubborn-'))
  let agent: Group | null = null
  try {
    agent = await startGroup(dir, 'stubborn', 'stubborn')
    assert.equal(parseProbeOutput(sh(buildAgentProbeScript(agent.pidFile))).state, 'ALIVE')

    assert.equal(parseSignalOutput(sh(buildAgentSignalScript(agent.pidFile, 'TERM'))).result, 'sent')
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(
      parseProbeOutput(sh(buildAgentProbeScript(agent.pidFile))).state,
      'ALIVE',
      'a TERM-ignoring agent must not be reported as stopped',
    )

    assert.equal(parseSignalOutput(sh(buildAgentSignalScript(agent.pidFile, 'KILL'))).result, 'sent')
    assert.equal(await probeUntil(agent.pidFile, 'STOPPED'), 'STOPPED')
  } finally {
    if (agent) forceKill(agent.pgid)
    rmSync(dir, { recursive: true, force: true })
  }
})
