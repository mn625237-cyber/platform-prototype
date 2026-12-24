import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runAgentCommand } from '../api/_lib/agent-run.ts'
import {
  assertReadonlyReady,
  buildOpencodeEnv,
  buildPreflightScript,
} from '../api/_lib/opencode-config.ts'

const DIRECTORY = '/tmp/pb repo/with space'
const GOOD = ['CD=ok', 'ENV_PERM=set', 'AGENT=primary', 'CFG_LAYERS=ok', 'PLUGINS=pure'].join('\n')

/**
 * A sandbox stand-in that records every command it is asked to run. Nothing
 * leaves the process: no Vercel call, no model call.
 */
function fakeSandbox(reply: (cmd: string, args: string[]) => string) {
  const calls: { cmd: string; args: string[]; detached?: boolean; env?: Record<string, string> }[] = []
  const sandbox = {
    runCommand: async (options: {
      cmd: string
      args?: string[]
      detached?: boolean
      env?: Record<string, string>
    }) => {
      calls.push({ cmd: options.cmd, args: options.args ?? [], ...options })
      const stdout = reply(options.cmd, options.args ?? [])
      return { cmdId: `cmd-${calls.length}`, exitCode: 0, stdout: async () => stdout, stderr: async () => '' }
    },
  }
  return { sandbox, calls }
}

/** Mirrors the wiring in api/_lib/sandbox.ts::runOpencodeCommand. */
async function startReadTask(preflightOutput: string) {
  const { sandbox, calls } = fakeSandbox((cmd, args) => {
    const script = args[1] ?? ''
    if (script.includes('opencode agent list')) return preflightOutput
    if (cmd === 'sh') return 'SCOPE=PGID'
    return ''
  })
  const env = { OPENROUTER_API_KEY: 'ENV_CANARY', ...buildOpencodeEnv() }

  const outcome = runAgentCommand({
    gate: () =>
      assertReadonlyReady({
        directory: DIRECTORY,
        runShell: async (script) => {
          const command = await sandbox.runCommand({ cmd: 'sh', args: ['-c', script], env })
          return { stdout: await command.stdout() }
        },
      }),
    installLauncher: async () => (await sandbox.runCommand({ cmd: 'sh', args: ['-c', 'install launcher'] })).stdout(),
    exec: async (scope) =>
      sandbox.runCommand({
        cmd: scope === 'PGID' ? 'setsid' : '/tmp/pb-agent.sh',
        args: ['/tmp/pb-agent.sh', 'run', '--agent', 'readonly'],
        detached: true,
        env,
      }),
  })

  return { outcome, calls }
}

test('a failed preflight never installs the launcher nor starts OpenCode', async () => {
  for (const broken of [
    '',
    GOOD.replace('AGENT=primary', 'AGENT=other'),
    GOOD.replace('CFG_LAYERS=ok', 'CFG_LAYERS=no'),
    GOOD.replace('CD=ok', 'CD=failed'),
    GOOD.replace('ENV_PERM=set', 'ENV_PERM=unset'),
    GOOD.replace('PLUGINS=pure', 'PLUGINS=other'),
    GOOD.replace('\nPLUGINS=pure', ''),
    // A subagent named readonly must not pass as primary.
    'readonly (subagent)',
  ]) {
    const { outcome, calls } = await startReadTask(broken)
    await assert.rejects(outcome, /أُلغيت المهمة قبل تشغيلها/, `must refuse for: ${JSON.stringify(broken)}`)
    assert.equal(calls.length, 1, 'only the preflight may reach the sandbox')
    assert.equal(calls[0].cmd, 'sh')
    assert.match(calls[0].args[1] ?? '', /opencode agent list/)
    assert.equal(calls.some((call) => call.detached === true), false, 'no detached agent process was created')
    assert.equal(calls.some((call) => (call.args[1] ?? '').includes('install launcher')), false)
  }
})

test('a proven preflight installs the launcher and then starts the agent', async () => {
  const { outcome, calls } = await startReadTask(GOOD)
  const { scope } = await outcome
  assert.equal(scope, 'PGID')
  assert.equal(calls.length, 3)
  assert.match(calls[0].args[1] ?? '', /opencode agent list/)
  assert.match(calls[1].args[1] ?? '', /install launcher/)
  assert.equal(calls[2].cmd, 'setsid')
  assert.equal(calls[2].detached, true)
})

test('a write run installs the launcher without any gate', async () => {
  const { sandbox, calls } = fakeSandbox(() => 'SCOPE=PGID')
  const { scope } = await runAgentCommand({
    installLauncher: async () => (await sandbox.runCommand({ cmd: 'sh', args: ['-c', 'install launcher'] })).stdout(),
    exec: async (agentScope) =>
      sandbox.runCommand({ cmd: agentScope === 'PGID' ? 'setsid' : '/tmp/pb-agent.sh', args: [], detached: true }),
  })

  assert.equal(scope, 'PGID')
  assert.equal(calls.length, 2, 'write runs make exactly the install and exec calls')
  assert.match(calls[0].args[1] ?? '', /install launcher/)
  assert.equal(calls[1].cmd, 'setsid')
  assert.equal(calls.some((call) => (call.args[1] ?? '').includes('opencode agent list')), false, 'no preflight in write mode')
})

test('the preflight runs in the repository directory with safe quoting', () => {
  const script = buildPreflightScript(DIRECTORY)
  assert.ok(script.startsWith("set -u\ncd -- '/tmp/pb repo/with space'"), script.split('\n').slice(0, 2).join('\n'))

  const hostile = "/tmp/x'; rm -rf / #"
  const quoted = buildPreflightScript(hostile)
  assert.match(quoted, /^set -u\ncd -- '\/tmp\/x'\\''; rm -rf \/ #'/, 'the path must stay a single quoted argument')
  assert.equal(/cd -- '\/tmp\/x'; rm/.test(quoted), false, 'the quote must not terminate the argument')
})

test('the preflight checks the agent by its exact "name (mode)" line', () => {
  const script = buildPreflightScript(DIRECTORY)
  assert.match(script, /grep -qxF 'readonly \(primary\)'/)
  assert.match(script, /node -e '/, 'the config must be parsed, not grepped')
  assert.match(script, /CFG_LAYERS=no/, 'an unparsable config must fail closed')
  assert.match(script, /grep -qxF 'external plugins disabled \(--pure\)'/, 'the plugins line must be anchored')
  assert.equal(/echo "\$info"/.test(script), false, 'debug info output must never be printed')
  assert.equal(/debug info[^|]*\n/.test(script.split('debug info')[1] ?? ''), false)
})
