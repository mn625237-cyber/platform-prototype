import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  AGENT_BINARY,
  AGENT_PACKAGE,
  DEFAULT_AGENT_VERSION,
  agentRuntimeFailureMessage,
  buildAgentRuntimeScript,
  parseAgentRuntimeOutput,
  resolveAgentLaunchConfig,
} from '../api/_lib/agent-runtime.ts'
import { buildAgentLauncherInstallScript } from '../api/_lib/agent-process-scripts.ts'

/** Runs the real script with a controlled PATH/HOME and no network access. */
/**
 * Isolated PATH: only the fakes plus the few coreutils the script needs, so the
 * test host's own npm/opencode can never be reached (no real install happens).
 */
function runScript(files: Record<string, string>, env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pb-runtime-'))
  const bin = join(dir, 'bin')
  const tools = join(dir, 'tools')
  const home = join(dir, 'home')
  mkdirSync(bin)
  mkdirSync(tools)
  mkdirSync(home)
  for (const tool of ['head', 'tail', 'tr', 'mkdir', 'chmod']) {
    const resolved = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim()
    symlinkSync(resolved, join(tools, tool))
  }
  for (const [name, body] of Object.entries(files)) {
    const path = join(bin, name)
    writeFileSync(path, body, { mode: 0o755 })
    chmodSync(path, 0o755)
  }
  try {
    const stdout = execFileSync('/bin/sh', ['-c', buildAgentRuntimeScript()], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${tools}`, HOME: home, ...env },
    })
    return { stdout, homeFiles: readdirSync(home) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('the script installs a pinned agent package and proves it runs', () => {
  const script = buildAgentRuntimeScript()
  assert.match(script, /command -v opencode/)
  assert.match(script, new RegExp(`npm i -g --no-audit --no-fund '${AGENT_PACKAGE}@${DEFAULT_AGENT_VERSION}'`))
  assert.match(script, /--prefix "\$HOME\/\.local"/)
  assert.match(script, /RUNTIME=ready/)
  assert.match(script, /RUNTIME=missing/)
  assert.match(script, /REASON=no-npm/)
  assert.match(script, /REASON=install-failed/)
  assert.equal(/sudo/.test(script), false, 'installing must never need sudo')
  assert.equal(AGENT_BINARY, 'opencode')
})

test('an agent already on PATH is used as-is, with its version', () => {
  const { stdout } = runScript({ opencode: '#!/bin/sh\necho 1.19.6\n' })
  const state = parseAgentRuntimeOutput(stdout)
  assert.deepEqual(state, { ready: true, version: '1.19.6', location: 'path' })
})

test('a missing agent and a failed install are reported, not hidden', () => {
  const { stdout } = runScript({ npm: '#!/bin/sh\nexit 1\n' })
  const state = parseAgentRuntimeOutput(stdout)
  assert.equal(state.ready, false)
  assert.equal(state.ready === false && state.reason, 'install-failed')
  assert.match(agentRuntimeFailureMessage(state), /تعذّر تجهيز الوكيل/)
})

test('without npm the script says so instead of failing silently', () => {
  const { stdout } = runScript({})
  const state = parseAgentRuntimeOutput(stdout)
  assert.equal(state.ready === false && state.reason, 'no-npm')
  assert.match(agentRuntimeFailureMessage(state), /لا تحتوي npm/)
})

test('a non-writable global prefix falls back to the user prefix', () => {
  const fakeNpm = `#!/bin/sh
case "$*" in
  *--prefix*) ;;
  *) exit 1 ;;
esac
prev=""
prefix=""
for a in "$@"; do
  if [ "$prev" = "--prefix" ]; then prefix="$a"; fi
  prev="$a"
done
[ -n "$prefix" ] || exit 1
mkdir -p "$prefix/bin"
printf '#!/bin/sh\\necho 2.0.0\\n' > "$prefix/bin/opencode"
chmod +x "$prefix/bin/opencode"
exit 0
`
  const { stdout } = runScript({ npm: fakeNpm })
  const state = parseAgentRuntimeOutput(stdout)
  assert.deepEqual(state, { ready: true, version: '2.0.0', location: 'user' })
})

test('the task launcher puts the user install directory on PATH', () => {
  const launcher = buildAgentLauncherInstallScript({
    scriptPath: '/tmp/agent.sh',
    pidFile: '/tmp/agent.pid',
    directory: '/workspaces/repo',
  })
  assert.match(launcher, /PATH="\$HOME\/\.local\/bin:\$PATH"/)
  assert.match(launcher, /exec opencode "\$@"/)
})

test('garbage probe output is treated as an unavailable agent', () => {
  assert.deepEqual(parseAgentRuntimeOutput(''), { ready: false, reason: 'unknown' })
  assert.deepEqual(parseAgentRuntimeOutput(null), { ready: false, reason: 'unknown' })
  assert.deepEqual(parseAgentRuntimeOutput('hello'), { ready: false, reason: 'unknown' })
  const withDetail = parseAgentRuntimeOutput('RUNTIME=missing\nREASON=install-failed\nDETAIL=npm ERR! 403')
  assert.equal(withDetail.ready, false)
  assert.match(agentRuntimeFailureMessage(withDetail), /403/)
})


test('a stub binary that cannot report a version is not accepted as installed', () => {
  // The npm wrapper without its postinstall prints an error and exits 1.
  const stub = '#!/bin/sh\necho "postinstall was not run" >&2\nexit 1\n'
  const { stdout } = runScript({ opencode: stub, npm: '#!/bin/sh\nexit 1\n' })
  const state = parseAgentRuntimeOutput(stdout)
  assert.equal(state.ready, false)
  assert.equal(state.ready === false && state.reason, 'install-failed')
})

test('an agent already installed under $HOME is reused without reinstalling', () => {
  const npmMarker = '#!/bin/sh\ntouch "$HOME/npm-called"\nexit 1\n'
  const { stdout, homeFiles } = (() => {
    const directory = mkdtempSync(join(tmpdir(), 'pb-runtime-pre-'))
    const home = join(directory, 'home')
    const bin = join(directory, 'bin')
    const tools = join(directory, 'tools')
    mkdirSync(home)
    mkdirSync(bin)
    mkdirSync(tools)
    execFileSync('/bin/sh', ['-c', `mkdir -p '${home}/.local/bin' && printf '#!/bin/sh\necho 9.9.9\n' > '${home}/.local/bin/opencode' && chmod +x '${home}/.local/bin/opencode'`])
    writeFileSync(join(bin, 'npm'), npmMarker, { mode: 0o755 })
    for (const tool of ['head', 'tail', 'tr']) {
      symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim(), join(tools, tool))
    }
    try {
      const out = execFileSync('/bin/sh', ['-c', buildAgentRuntimeScript()], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${tools}`, HOME: home },
      })
      return { stdout: out, homeFiles: readdirSync(home) }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })()
  const state = parseAgentRuntimeOutput(stdout)
  assert.deepEqual(state, { ready: true, version: '9.9.9', location: 'user' })
  assert.equal(homeFiles.includes('npm-called'), false, 'npm must not run when the agent is already installed')
})

test('provider credentials come only from an explicit whitelist', () => {
  const config = resolveAgentLaunchConfig({
    ANTHROPIC_API_KEY: 'sk-ant-example',
    OPENAI_API_KEY: '   ',
    OPENCODE_MODEL: ' anthropic/claude-sonnet-4-6 ',
    DATABASE_URL: 'postgres://user:pass@host/db',
    SESSION_SECRET: 'session-secret-value',
    GITHUB_TOKEN: 'ghp_example',
  })
  assert.deepEqual(config, {
    env: { ANTHROPIC_API_KEY: 'sk-ant-example' },
    model: 'anthropic/claude-sonnet-4-6',
  })
  assert.equal('DATABASE_URL' in config.env, false)
  assert.equal('SESSION_SECRET' in config.env, false)
  assert.equal('GITHUB_TOKEN' in config.env, false)
})

test('an unconfigured provider yields no env and no model guess', () => {
  assert.deepEqual(resolveAgentLaunchConfig({}), { env: {}, model: null })
  assert.deepEqual(resolveAgentLaunchConfig({ OPENAI_API_KEY: '' }), { env: {}, model: null })
})
