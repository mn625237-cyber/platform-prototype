import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SESSION_COOKIE, signSession } from '../api/_lib/auth.ts'
import {
  ExecutionEnvironmentBlocked,
  deploymentKind,
  executionEnvironmentAllowed,
  requireExecutionEnvironment,
} from '../api/_lib/deployment-env.ts'
import * as sandbox from '../api/_lib/sandbox.ts'
import { readSandboxState, probeTaskCommand, readCommandStatus, attemptStop, stopTaskCommand } from '../api/_lib/sandbox-probe.ts'
import { GET as taskStatus } from '../api/_lib/routes/tasks-id.ts'
import { POST as taskCancel } from '../api/_lib/routes/tasks-id-cancel.ts'
import { POST as taskStart } from '../api/_lib/routes/tasks.ts'
import { POST as projectProvision } from '../api/_lib/routes/projects-id-provision.ts'

process.env.SESSION_SECRET = 'preview-no-sandbox-test-secret-long-enough'

const PREVIEW = { VERCEL_ENV: 'preview' } as NodeJS.ProcessEnv
const PRODUCTION = { VERCEL_ENV: 'production' } as NodeJS.ProcessEnv

/** Runs `body` with `VERCEL_ENV` set, and puts the environment back afterwards. */
async function asDeployment(kind: string, body: () => Promise<void>): Promise<void> {
  const previous = process.env.VERCEL_ENV
  process.env.VERCEL_ENV = kind
  try {
    await body()
  } finally {
    if (previous === undefined) delete process.env.VERCEL_ENV
    else process.env.VERCEL_ENV = previous
  }
}

async function sessionCookie(): Promise<string> {
  const token = await signSession({ sub: 4242, login: 'owner', gh_token: 'gho_test_token' })
  return `${SESSION_COOKIE}=${token}`
}

async function request(method: string, path: string, body?: unknown): Promise<Request> {
  const headers: Record<string, string> = {
    host: 'app.test',
    origin: 'https://app.test',
    cookie: await sessionCookie(),
  }
  if (body !== undefined) headers['content-type'] = 'application/json'
  return new Request(`https://app.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const runningCheckpoint = {
  sandboxName: 'sandbox-of-a-real-run',
  commandId: 'cmd_123',
  launchId: 'launch_123',
  agentPidFile: '/tmp/agent.pid',
}

test('only an explicit production deployment opens the execution environment', () => {
  assert.equal(deploymentKind({ VERCEL_ENV: 'production' }), 'production')
  assert.equal(deploymentKind({ VERCEL_ENV: 'preview' }), 'preview')
  assert.equal(deploymentKind({ VERCEL_ENV: 'development' }), 'development')
  assert.equal(deploymentKind({}), 'unknown', 'an undeclared deployment is not production')
  assert.equal(deploymentKind({ VERCEL_ENV: 'staging' }), 'unknown')

  assert.equal(executionEnvironmentAllowed(PRODUCTION), true)
  for (const env of [PREVIEW, { VERCEL_ENV: 'development' }, {}]) {
    assert.equal(executionEnvironmentAllowed(env), false, `${JSON.stringify(env)} must not reach a sandbox`)
  }
  assert.doesNotThrow(() => requireExecutionEnvironment(PRODUCTION))
  assert.throws(() => requireExecutionEnvironment(PREVIEW), ExecutionEnvironmentBlocked)
})

test('a preview refuses to read a running task, and never touches its sandbox', async () => {
  await asDeployment('preview', async () => {
    const response = await taskStatus(await request('GET', '/api/tasks/task-running'))
    assert.equal(response.status, 503, 'the running path answers with a refusal, not a task')
    const body = (await response.json()) as Record<string, unknown>
    assert.equal(body.error, 'execution_environment_disabled')
    assert.equal(body.reason, 'not_production')
    assert.equal(body.deployment, 'preview')
    assert.match(String(body.message), /بيئة التنفيذ معطّلة/)
    for (const leaked of ['status', 'checkpoint', 'sandbox', 'changes']) {
      assert.equal(leaked in body, false, `the refusal carries no task field: ${leaked}`)
    }
  })
})

test('a preview refuses to cancel a task, and changes no row', async () => {
  await asDeployment('preview', async () => {
    const response = await taskCancel(await request('POST', '/api/tasks/task-cancelling/cancel', {}))
    assert.equal(response.status, 503)
    const body = (await response.json()) as Record<string, unknown>
    assert.equal(body.error, 'execution_environment_disabled')
    assert.equal(body.deployment, 'preview')
    assert.equal('cancelled' in body || 'status' in body, false, 'a refusal is not a cancellation')
  })
})

test('a preview refuses to start a run or provision a sandbox', async () => {
  await asDeployment('preview', async () => {
    const start = await taskStart(
      await request('POST', '/api/tasks', { projectId: 'github-1', prompt: 'هدف', idempotencyKey: 'k1' }),
    )
    assert.equal(start.status, 503, 'starting a run would create work in a real sandbox')

    const provision = await projectProvision(await request('POST', '/api/projects/github-1/provision', {}))
    assert.equal(provision.status, 503, 'provisioning would create a real sandbox')
  })
})

test('the sandbox module refuses every entry point before any SDK call', async () => {
  await asDeployment('preview', async () => {
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['createProjectSandbox', () => sandbox.createProjectSandbox({ name: 'sandbox-x' })],
      ['getSandboxByName', () => sandbox.getSandboxByName('sandbox-x')],
      ['runOpencodeCommand', () => sandbox.runOpencodeCommand({} as never, [], '/tmp', {}, {} as never)],
      ['readSandboxTicks', () => sandbox.readSandboxTicks({} as never)],
      ['getCommandStatus', () => sandbox.getCommandStatus({} as never, 'cmd')],
      ['stopSandbox', () => sandbox.stopSandbox({} as never)],
      ['runShellCapture', () => sandbox.runShellCapture({} as never, 'true')],
    ]
    for (const [name, call] of calls) {
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof ExecutionEnvironmentBlocked, `${name} must refuse with the typed error`)
        return true
      }, `${name} reached the SDK instead of refusing`)
    }
  })
})

test('a refusal is never read as "the sandbox is gone"', async () => {
  await asDeployment('preview', async () => {
    // Each of these would otherwise report `down`/`gone` and let a caller settle a
    // real task as cancelled. They must throw instead.
    for (const call of [
      () => readSandboxState(runningCheckpoint),
      () => probeTaskCommand(runningCheckpoint),
      () => readCommandStatus(runningCheckpoint),
      () => attemptStop(runningCheckpoint),
      () => stopTaskCommand(runningCheckpoint),
    ]) {
      await assert.rejects(call, ExecutionEnvironmentBlocked)
    }
  })
})

test('production keeps the previous behaviour: the guard stays out of the way', async () => {
  await asDeployment('production', async () => {
    assert.equal(executionEnvironmentAllowed(), true)
    assert.doesNotThrow(() => requireExecutionEnvironment())
    // The handlers are not short-circuited: without a database they fail past the
    // guard, which is exactly what a production process without storage would do.
    const response = await taskStatus(await request('GET', '/api/tasks/task-running'))
    assert.notEqual(response.status, 503, 'production must not answer with the preview refusal')
    assert.equal(((await response.json()) as { error?: string }).error === 'execution_environment_disabled', false)
  })
})

test('the refusal sits before any task read, in all four handlers', () => {
  const sources: Array<[string, string, string]> = [
    ['api/_lib/routes/tasks.ts', 'export async function POST', 'const body = await readJson'],
    ['api/_lib/routes/tasks-id.ts', 'export async function GET', 'await getTaskForUser'],
    ['api/_lib/routes/tasks-id-cancel.ts', 'export async function POST', 'await getTaskForUser'],
    ['api/_lib/routes/projects-id-provision.ts', 'export async function POST', 'await loadUserRepos'],
  ]
  for (const [file, handlerStart, firstWork] of sources) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    const from = source.indexOf(handlerStart)
    assert.ok(from > 0, `${file} still has ${handlerStart}`)
    const body = source.slice(from)
    const guardAt = body.indexOf('if (!executionEnvironmentAllowed())')
    const workAt = body.indexOf(firstWork)
    assert.ok(guardAt > 0, `${file} must refuse in previews`)
    assert.ok(workAt > 0, `${file} still reads before doing anything else`)
    assert.ok(guardAt < workAt, `${file}: the refusal must come before the first read`)
  }
})

test('every sandbox export is guarded at its first statement', () => {
  const source = readFileSync(new URL('../api/_lib/sandbox.ts', import.meta.url), 'utf8')
  const chunks = source.split('export async function ').slice(1)
  assert.ok(chunks.length >= 7, `the module still exports its entry points (found ${chunks.length})`)
  for (const chunk of chunks) {
    const name = chunk.slice(0, chunk.indexOf('('))
    const bodyStart = chunk.indexOf('): Promise')
    const body = chunk.slice(bodyStart, bodyStart + 200)
    assert.match(body, /\{\n\s*requireExecutionEnvironment\(\)/, `${name} must refuse before it does anything`)
  }
})
