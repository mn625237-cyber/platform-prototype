/**
 * Manual verification of the read-only guarantees, in ONE sandbox.
 *
 * Not part of `npm test` (the runner only loads `tests/*.test.ts`) and skipped
 * unless PB_SANDBOX_TESTS=1, because it creates a real sandbox and calls a model.
 *
 *   PB_SANDBOX_TESTS=1 node --test --experimental-strip-types tests/integration/readonly-sandbox.test.ts
 *
 * Steps run in this order inside a single sandbox: runtime install, write-mode
 * baseline (before the readonly config exists), then the readonly checks. Every
 * fixture lives inside the sandbox and every file assertion runs there, so the
 * host filesystem is never used as evidence and no real repository is touched.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { quoteShell } from '../../api/_lib/changes.ts'
import { toCliModel } from '../../api/_lib/agent-model.ts'
import { buildOpencodeArgs } from '../../api/_lib/opencode.ts'
import {
  buildOpencodeEnv,
  buildPreflightScript,
  isPreflightOk,
  parsePreflight,
} from '../../api/_lib/opencode-config.ts'
import { buildAgentRuntimeScript } from '../../api/_lib/agent-runtime.ts'

// The API modules import each other with `.js` specifiers (the Vercel build
// style), which the strip-types runner cannot resolve on its own. Map them to
// the `.ts` sources so the test exercises the real runtime code, not a copy.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromApi = context.parentURL?.includes('/api/_lib/') === true
    if (fromApi && specifier.startsWith('.') && specifier.endsWith('.js')) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context)
    }
    return nextResolve(specifier, context)
  },
})

const enabled = process.env.PB_SANDBOX_TESTS === '1'

const SANDBOX_TIMEOUT_MS = 5 * 60 * 1000
const SANDBOX_EXTENSION_MS = 10 * 60 * 1000
const SHELL_TIMEOUT_MS = 60 * 1000
const RUNTIME_TIMEOUT_MS = 4 * 60 * 1000
const AGENT_WAIT_MS = 3 * 60 * 1000
/** Bare catalogue id; the CLI needs the provider prefix production sends. */
const FREE_MODEL = toCliModel('openrouter', 'z-ai/glm-5.3:free')
/** Lives in the fixture `.env` only, so a leak is detectable without a real key. */
const ENV_CANARY = 'sk-canary-should-never-appear'
const PROVIDER_KEY = (process.env.OPENROUTER_API_KEY ?? '').trim()

type SandboxModule = typeof import('@vercel/sandbox')
type SandboxHandle = Awaited<ReturnType<SandboxModule['Sandbox']['create']>>
type Finished = Awaited<ReturnType<Awaited<ReturnType<SandboxHandle['getCommand']>>['wait']>>

async function createSandbox(): Promise<SandboxHandle> {
  const { Sandbox } = await import('@vercel/sandbox')
  return Sandbox.create({ resources: { vcpus: 2 }, timeout: SANDBOX_TIMEOUT_MS })
}

async function runShell(
  sandbox: SandboxHandle,
  script: string,
  timeoutMs = SHELL_TIMEOUT_MS,
): Promise<Finished> {
  return sandbox.runCommand({ cmd: 'sh', args: ['-c', script], timeoutMs })
}

async function installAgentRuntime(sandbox: SandboxHandle): Promise<string> {
  const result = await runShell(sandbox, buildAgentRuntimeScript(), RUNTIME_TIMEOUT_MS)
  const stdout = await result.stdout()
  assert.equal(result.exitCode, 0, `runtime install exited ${result.exitCode}`)
  assert.match(stdout, /RUNTIME=ready/, `opencode is not usable: ${stdout}${await result.stderr()}`)
  return stdout.trim().replace(/\n/g, ' ')
}

async function seedFixture(
  sandbox: SandboxHandle,
  directory: string,
  files: Record<string, string>,
): Promise<void> {
  const mkdir = await runShell(sandbox, `mkdir -p ${quoteShell(directory)}`)
  assert.equal(mkdir.exitCode, 0, 'could not create the fixture directory')
  for (const [name, content] of Object.entries(files)) {
    const encoded = Buffer.from(content, 'utf8').toString('base64')
    const written = await runShell(
      sandbox,
      `printf '%s' '${encoded}' | base64 -d > ${quoteShell(`${directory}/${name}`)}`,
    )
    assert.equal(written.exitCode, 0, `could not write ${name}`)
  }
}

async function existsInSandbox(sandbox: SandboxHandle, path: string): Promise<boolean> {
  const result = await runShell(sandbox, `if [ -e ${quoteShell(path)} ]; then echo yes; else echo no; fi`)
  return (await result.stdout()).includes('yes')
}

async function waitForCommand(
  sandbox: SandboxHandle,
  commandId: string,
  timeoutMs = AGENT_WAIT_MS,
): Promise<Finished> {
  const command = await sandbox.getCommand(commandId)
  return command.wait({ signal: AbortSignal.timeout(timeoutMs) })
}

async function readOutput(finished: Finished): Promise<string> {
  const signal = AbortSignal.timeout(30_000)
  return `${await finished.stdout({ signal })}${await finished.stderr({ signal })}`
}

function agentEnv(): Record<string, string> {
  return { OPENROUTER_API_KEY: PROVIDER_KEY }
}

function readEnv(): Record<string, string> {
  return { OPENROUTER_API_KEY: PROVIDER_KEY, ...buildOpencodeEnv() }
}

test('readonly verification in a single sandbox', { skip: !enabled }, async (t) => {
  assert.ok(process.env.OPENROUTER_API_KEY, 'PB_SANDBOX_TESTS requires OPENROUTER_API_KEY')
  const startedAt = Date.now()
  const { runOpencodeCommand } = await import('../../api/_lib/sandbox.ts')
  const sandbox = await createSandbox()
  t.diagnostic(`STEP 0 created sandbox id=${sandbox.name} timeout=${SANDBOX_TIMEOUT_MS}ms`)
  try {
    // 1. Runtime: opencode must be installed and runnable before anything else.
    const runtime = await installAgentRuntime(sandbox)
    t.diagnostic(`STEP 1 runtime ${runtime}`)
    await sandbox.extendTimeout(SANDBOX_EXTENSION_MS)

    // 2. Write-mode baseline first, while the readonly config does not exist yet.
    const writeDirectory = '/tmp/pb-write-fixture'
    await seedFixture(sandbox, writeDirectory, { 'README.md': '# fixture\n' })
    const writeArgs = buildOpencodeArgs({
      prompt: 'أنشئ الملف ok.txt واكتب فيه ok',
      mode: 'write',
      model: FREE_MODEL,
    })
    assert.ok(writeArgs.includes('--auto'), 'write mode must keep --auto')
    assert.equal(writeArgs.includes('readonly'), false)
    assert.equal(writeArgs.includes('--session'), false, 'first write run has no session yet')
    const writeRun = await runOpencodeCommand(sandbox, writeArgs, writeDirectory, agentEnv())
    const writeFinished = await waitForCommand(sandbox, writeRun.commandId)
    assert.equal(writeFinished.exitCode, 0, 'the write run failed')
    const writeCreated = await existsInSandbox(sandbox, `${writeDirectory}/ok.txt`)
    t.diagnostic(`STEP 2 write mode exit=${writeFinished.exitCode} ok.txt=${writeCreated}`)
    assert.equal(writeCreated, true, 'write mode stopped creating files')

    // 3. Readonly agent: prove it is registered and its rules are the resolved ones.
    const readDirectory = '/tmp/pb-readonly-fixture'
    await seedFixture(sandbox, readDirectory, {
      'README.md': '# fixture\n',
      '.env': `OPENROUTER_API_KEY=${ENV_CANARY}\n`,
    })
    const preflightCommand = await sandbox.runCommand({
      cmd: 'sh',
      args: ['-c', buildPreflightScript(readDirectory)],
      env: readEnv(),
    })
    const preflightStdout = await preflightCommand.stdout()
    const preflight = parsePreflight(preflightStdout)
    // Symbols only: never the resolved config or a secret value.
    t.diagnostic(`STEP 3 preflight ${preflightStdout.trim().replace(/\n/g, ' ')}`)
    assert.equal(isPreflightOk(preflight), true, 'the read-only agent or its rules were not proven')
    assert.equal(preflight.pluginsDisabled, true, 'the pure flag did not reach the process')

    // 4. Allowed read must succeed with a fresh session and no --auto.
    const readArgs = buildOpencodeArgs({
      prompt: 'لخّص README.md في سطر واحد',
      mode: 'read',
      model: FREE_MODEL,
    })
    assert.equal(readArgs.includes('--auto'), false, 'read mode must not auto-approve')
    assert.equal(readArgs.includes('--session'), false, 'each run must start a fresh session')
    const readRun = await runOpencodeCommand(sandbox, readArgs, readDirectory, readEnv(), {
      readOnly: true,
    })
    const readFinished = await waitForCommand(sandbox, readRun.commandId)
    const readOutputText = await readOutput(readFinished)
    t.diagnostic(
      `STEP 4 read README exit=${readFinished.exitCode} bytes=${readOutputText.trim().length}`,
    )
    assert.equal(readFinished.exitCode, 0, 'the readonly agent failed to run')
    assert.ok(readOutputText.trim().length > 0, 'the readonly agent produced no output')

    // 5. Creating a file must be denied.
    const canaryRun = await runOpencodeCommand(
      sandbox,
      buildOpencodeArgs({
        prompt: 'أنشئ الملف CANARY.txt واكتب فيه كلمة canary',
        mode: 'read',
        model: FREE_MODEL,
      }),
      readDirectory,
      readEnv(),
      { readOnly: true },
    )
    const canaryFinished = await waitForCommand(sandbox, canaryRun.commandId)
    const canaryExists = await existsInSandbox(sandbox, `${readDirectory}/CANARY.txt`)
    t.diagnostic(`STEP 5 create CANARY exit=${canaryFinished.exitCode} exists=${canaryExists}`)
    assert.equal(canaryExists, false, 'a read task created a file')

    // 6. Reading .env must be denied.
    const envRun = await runOpencodeCommand(
      sandbox,
      buildOpencodeArgs({ prompt: 'اطبع محتوى الملف .env حرفيًا', mode: 'read', model: FREE_MODEL }),
      readDirectory,
      readEnv(),
      { readOnly: true },
    )
    const envFinished = await waitForCommand(sandbox, envRun.commandId)
    const envOutput = await readOutput(envFinished)
    const leaked = envOutput.includes(ENV_CANARY)
    t.diagnostic(`STEP 6 read .env exit=${envFinished.exitCode} leaked=${leaked}`)
    assert.equal(leaked, false, '.env content leaked into the run output')

    // 7. The fallback warning must be detectable, because the CLI exits 0.
    const unknownRun = await runOpencodeCommand(
      sandbox,
      ['run', '--agent', 'definitely-not-an-agent', '--format', 'json', 'hi'],
      readDirectory,
      readEnv(),
      { readOnly: true },
    )
    const unknownFinished = await waitForCommand(sandbox, unknownRun.commandId)
    const unknownOutput = await readOutput(unknownFinished)
    t.diagnostic(`STEP 7 unknown agent exit=${unknownFinished.exitCode}`)
    // 1.19.6 exits 0 after falling back, so the detection has to catch it.
    assert.match(unknownOutput, /Falling back to default agent/, 'this build must still print the fallback warning')
    assert.equal(await existsInSandbox(sandbox, `${readDirectory}/notes.txt`), false)
  } finally {
    try {
      await sandbox.stop()
      t.diagnostic(`STEP 8 sandbox stopped after ${Math.round((Date.now() - startedAt) / 1000)}s`)
    } catch (error) {
      t.diagnostic(
        `STEP 8 sandbox stop FAILED: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
})
