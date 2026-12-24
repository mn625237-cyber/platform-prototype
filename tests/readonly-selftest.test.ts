import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { SelftestReport } from '../api/_lib/readonly-selftest.ts'

// The API modules import each other with `.js` specifiers (the Vercel build
// style), which the strip-types runner cannot resolve on its own. Map them to
// the `.ts` sources so the tests exercise the real runtime code, not a copy.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const fromApi = context.parentURL?.includes('/api/') === true
    if (fromApi && specifier.startsWith('.') && specifier.endsWith('.js')) {
      const candidate = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context)
    }
    return nextResolve(specifier, context)
  },
})

const { handleReadonlySelftest } = await import('../api/_lib/readonly-selftest-handler.ts')
const { runReadonlySelftest, SELFTEST_SANDBOX_TIMEOUT_MS, SELFTEST_DIRECTORY } = await import(
  '../api/_lib/readonly-selftest.ts'
)

const GOOD = ['CD=ok', 'ENV_PERM=set', 'AGENT=primary', 'CFG_LAYERS=ok', 'PLUGINS=pure'].join('\n')
const RUNTIME_READY = ['RUNTIME=ready', 'LOCATION=global', 'VERSION=1.19.6'].join('\n')

type Call = { script: string; env?: Record<string, string>; timeoutMs?: number }
type StopCall = { signal?: AbortSignal }

/**
 * Sandbox stand-in: records every command, never leaves the process. No Vercel
 * call and no model call happens in these tests.
 */
function fakeSandbox(options: {
  reply?: (script: string) => string
  exitCode?: (script: string) => number
  throwOn?: (script: string) => boolean
  stopThrows?: boolean
} = {}) {
  const reply = options.reply ?? (() => GOOD)
  const calls: Call[] = []
  const stops: StopCall[] = []
  const sandbox = {
    runCommand: async (params: Call) => {
      const script = params.args[1] ?? ''
      calls.push({ script, env: params.env, timeoutMs: params.timeoutMs })
      if (options.throwOn?.(script)) throw new Error('sandbox command failed')
      const out = script.includes('mkdir -p') ? '' : script.includes('pb-agent-install.log') ? RUNTIME_READY : reply(script)
      return { exitCode: options.exitCode?.(script) ?? 0, stdout: async () => out }
    },
    stop: async (params: StopCall = {}) => {
      stops.push(params)
      if (options.stopThrows) throw new Error('stop failed')
    },
  }
  const step = (name: string): Call | undefined =>
    calls.find((c) =>
      name === 'mkdir'
        ? c.script.includes('mkdir -p')
        : name === 'runtime'
          ? c.script.includes('pb-agent-install.log')
          : !c.script.includes('mkdir -p') && !c.script.includes('pb-agent-install.log'),
    )
  return { sandbox, calls, stops, step }
}

const failOn = (name: 'mkdir' | 'runtime' | 'preflight') => (script: string) => {
  const isMkdir = script.includes('mkdir -p')
  const isRuntime = script.includes('pb-agent-install.log')
  const hit = name === 'mkdir' ? isMkdir : name === 'runtime' ? isRuntime : !isMkdir && !isRuntime
  return hit ? 3 : 0
}

const session = (async () => ({ sub: '42' })) as never
const noSession = (async () => null) as never

/**
 * A POST as the deployment sees it: `host` and a same-origin `Origin`, which a
 * browser always sends on a state-changing fetch. The route is strict about both.
 */
function post(body = '', headers: Record<string, string> = {}): Request {
  return new Request('https://example.test/api/internal/readonly-selftest', {
    method: 'POST',
    body,
    headers: { host: 'example.test', origin: 'https://example.test', ...headers },
  })
}

const CLEAN_REPORT: SelftestReport = {
  ok: true,
  symbols: 'RUNTIME=ready CD=ok ENV_PERM=set AGENT=primary CFG_LAYERS=ok PLUGINS=pure',
  checks: {
    cwdOk: true,
    agentListed: true,
    envPermissionSet: true,
    configLayersOk: true,
    pluginsDisabled: true,
    runtimeReady: true,
  },
  reason: null,
  step: null,
  stopped: true,
}

test('the sandbox lifetime leaves room for the install and both probes', () => {
  assert.equal(SELFTEST_SANDBOX_TIMEOUT_MS, 240_000)
  assert.equal(SELFTEST_DIRECTORY, '/tmp/pb-readonly-selftest')
})

test('a clean run reports every symbol, stops the sandbox with a bounded signal', async () => {
  const { sandbox, calls, stops, step } = fakeSandbox()
  const report = await runReadonlySelftest({ createSandbox: async () => sandbox })

  assert.equal(report.ok, true)
  assert.equal(report.reason, null)
  assert.equal(report.step, null)
  assert.equal(report.stopped, true)
  assert.equal(report.symbols, CLEAN_REPORT.symbols)
  assert.equal(calls.length, 3, 'mkdir, runtime install, preflight')
  assert.equal(step('mkdir')?.timeoutMs, 30_000)
  assert.equal(step('runtime')?.timeoutMs, 150_000)
  assert.equal(step('preflight')?.timeoutMs, 30_000)
  assert.equal(stops.length, 1)
  assert.ok(stops[0].signal instanceof AbortSignal, 'stop must be bounded by a timeout signal')

  for (const call of calls) {
    const keys = Object.keys(call.env ?? {})
    assert.equal(keys.includes('OPENROUTER_API_KEY'), false, 'the probe must carry no model key')
    assert.equal(keys.includes('DEEPSEEK_API_KEY'), false, 'the probe must carry no model key')
    assert.equal(call.env?.OPENCODE_PURE, '1')
  }
})

for (const name of ['mkdir', 'runtime', 'preflight'] as const) {
  test(`a non-zero exit in ${name} fails the probe with a fixed step`, async () => {
    const { sandbox, calls, stops } = fakeSandbox({ exitCode: failOn(name) })
    const report = await runReadonlySelftest({ createSandbox: async () => sandbox })

    assert.equal(report.ok, false)
    assert.equal(report.reason, 'command-failed')
    assert.equal(report.step, name)
    assert.equal(report.stopped, true, 'the sandbox must be stopped on a failed command')
    assert.equal(stops.length, 1)
    assert.equal(calls.length, name === 'mkdir' ? 1 : name === 'runtime' ? 2 : 3, 'no later step runs')
  })
}

test('a zero exit with an unready runtime stays a semantic failure, not a command failure', async () => {
  const { sandbox } = fakeSandbox({
    reply: () => GOOD,
    exitCode: () => 0,
  })
  const runtime = sandbox.runCommand
  sandbox.runCommand = async (params) => {
    if ((params.args[1] ?? '').includes('pb-agent-install.log')) {
      return { exitCode: 0, stdout: async () => 'RUNTIME=missing\nREASON=no-npm' }
    }
    return await runtime(params)
  }
  const report = await runReadonlySelftest({ createSandbox: async () => sandbox })

  assert.equal(report.ok, false)
  assert.equal(report.reason, 'runtime-missing')
  assert.equal(report.step, null)
})

test('external plugins make the probe fail', async () => {
  const { sandbox, stops } = fakeSandbox({ reply: () => GOOD.replace('PLUGINS=pure', 'PLUGINS=other') })
  const report = await runReadonlySelftest({ createSandbox: async () => sandbox })

  assert.equal(report.ok, false)
  assert.equal(report.reason, 'external-plugins-active')
  assert.equal(report.step, null)
  assert.match(report.symbols, /PLUGINS=other/)
  assert.equal(stops.length, 1)
})

test('a permission-layer mismatch is its own reason', async () => {
  const { sandbox } = fakeSandbox({ reply: () => GOOD.replace('CFG_LAYERS=ok', 'CFG_LAYERS=no') })
  const report = await runReadonlySelftest({ createSandbox: async () => sandbox })

  assert.equal(report.ok, false)
  assert.equal(report.reason, 'permission-layers-mismatch')
})

test('a failing stop is reported without hiding the probe result', async () => {
  const { sandbox, stops } = fakeSandbox({ stopThrows: true })
  const report = await runReadonlySelftest({ createSandbox: async () => sandbox })

  assert.equal(report.ok, true, 'the verdict still stands')
  assert.equal(report.stopped, false, 'the caller must see the sandbox may still run')
  assert.equal(stops.length, 1, 'a failed stop is not retried inside the same budget')
})

test('a failing stop on a failed command is reported too', async () => {
  const { sandbox } = fakeSandbox({ exitCode: failOn('mkdir'), stopThrows: true })
  const report = await runReadonlySelftest({ createSandbox: async () => sandbox })

  assert.equal(report.reason, 'command-failed')
  assert.equal(report.step, 'mkdir')
  assert.equal(report.stopped, false)
})

test('a thrown step still stops the sandbox and propagates', async () => {
  const { sandbox, stops } = fakeSandbox({ throwOn: (script) => script.includes('pb-agent-install.log') })
  await assert.rejects(
    () => runReadonlySelftest({ createSandbox: async () => sandbox }),
    /sandbox command failed/,
  )
  assert.equal(stops.length, 1)
})

test('nothing from the CLI output is echoed verbatim', async () => {
  const leaky = [GOOD, 'OPENROUTER_API_KEY=sk-live-abcdef123456', 'HOME=/root'].join('\n')
  const { sandbox } = fakeSandbox({ reply: () => leaky })
  const report = await runReadonlySelftest({ createSandbox: async () => sandbox })

  const body = JSON.stringify(report)
  assert.equal(body.includes('sk-live'), false)
  assert.equal(body.includes('HOME='), false)
  assert.equal(report.symbols.includes('\n'), false)
})

test('the route rejects an unauthenticated caller before any sandbox work', async () => {
  let ran = false
  const response = await handleReadonlySelftest(post(), {
    runSelftest: async () => {
      ran = true
      throw new Error('must not run')
    },
    getSession: noSession,
  })

  assert.equal(response.status, 401)
  assert.equal(ran, false)
})

test('the route only accepts POST', async () => {
  let ran = false
  const get = new Request('https://example.test/api/internal/readonly-selftest', {
    headers: { host: 'example.test' },
  })
  const response = await handleReadonlySelftest(get, {
    runSelftest: async () => {
      ran = true
      throw new Error('must not run')
    },
    getSession: session,
  })

  assert.equal(response.status, 405)
  assert.equal(response.headers.get('allow'), 'POST')
  assert.equal(ran, false)
})

test('the route rejects a cross-origin call', async () => {
  const request = new Request('https://example.test/api/internal/readonly-selftest', {
    method: 'POST',
    headers: { origin: 'https://evil.test', host: 'example.test' },
  })
  const response = await handleReadonlySelftest(request, {
    runSelftest: async () => {
      throw new Error('must not run')
    },
    getSession: session,
  })

  assert.equal(response.status, 400)
})

test('an authenticated POST returns the symbol report and is not cacheable', async () => {
  const response = await handleReadonlySelftest(post(), {
    runSelftest: async () => CLEAN_REPORT,
    getSession: session,
  })

  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), CLEAN_REPORT)
})

test('a failed probe answers 502 with its reason and step', async () => {
  const response = await handleReadonlySelftest(post(), {
    runSelftest: async () => ({
      ...CLEAN_REPORT,
      ok: false,
      reason: 'command-failed',
      step: 'runtime',
      stopped: true,
    }),
    getSession: session,
  })

  assert.equal(response.status, 502)
  const body = await response.text()
  assert.match(body, /command-failed/)
  assert.match(body, /runtime/)
})

test('a thrown error is redacted before it reaches the client', async () => {
  const response = await handleReadonlySelftest(post(), {
    runSelftest: async () => {
      throw new Error('sandbox failed with sk-abcdef123456789')
    },
    getSession: session,
  })

  assert.equal(response.status, 500)
  const body = await response.text()
  assert.equal(body.includes('sk-abcdef123456789'), false)
  assert.match(body, /\[redacted\]/)
})

test('the route module is wired to the real handler and refuses anonymous calls', async () => {
  const route = await import('../api/internal/readonly-selftest.ts')
  assert.deepEqual(Object.keys(route).sort(), ['POST'])

  const response = await route.POST(
    new Request('https://example.test/api/internal/readonly-selftest', {
      method: 'POST',
      headers: { host: 'example.test', origin: 'https://example.test' },
    }),
  )
  assert.equal(response.status, 401, 'no session cookie must stop the probe before any sandbox')
})
