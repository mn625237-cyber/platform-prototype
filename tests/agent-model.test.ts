import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isOpenRouterFreeModel, validateAgentModel } from '../api/_lib/agent-model.ts'
import { resolveAgentLaunchConfig } from '../api/_lib/agent-runtime.ts'
import { buildOpencodeArgs } from '../api/_lib/opencode.ts'

const FREE_MODEL = 'openrouter/meta-llama/llama-3.3-70b-instruct:free'
const PAID_MODEL = 'openrouter/anthropic/claude-sonnet-4-6'
const FAKE_KEY = 'sk-or-v1-fake-value-for-tests'

test('a free OpenRouter model with a key is accepted for write tasks', () => {
  assert.deepEqual(
    validateAgentModel({ mode: 'write', model: FREE_MODEL, hasOpenRouterKey: true }),
    { ok: true, model: FREE_MODEL },
  )
})

test('write tasks refuse to run without an explicit model', () => {
  const result = validateAgentModel({ mode: 'write', model: null, hasOpenRouterKey: true })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /OPENCODE_MODEL/)
})

test('write tasks refuse an empty model string', () => {
  const result = validateAgentModel({ mode: 'write', model: '', hasOpenRouterKey: true })
  assert.equal(result.ok, false)
})

test('write tasks refuse paid or missing :free markers', () => {
  for (const model of [
    PAID_MODEL,
    'openrouter/anthropic/claude-sonnet-4-6:free-trial',
    'openrouter/auto',
    'auto',
    'auto/coding:free',
    'meta-llama/llama-3.3-70b-instruct:free',
    'openrouter/meta-llama/llama-3.3-70b-instruct:FREE',
    ` ${FREE_MODEL}`,
  ]) {
    const result = validateAgentModel({ mode: 'write', model, hasOpenRouterKey: true })
    assert.equal(result.ok, false, `${model} must be rejected for write tasks`)
  }
})

test('write tasks refuse to run without the OpenRouter key', () => {
  const result = validateAgentModel({ mode: 'write', model: FREE_MODEL, hasOpenRouterKey: false })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /OPENROUTER_API_KEY/)
})

test('read mode keeps working without a model or a key', () => {
  assert.deepEqual(validateAgentModel({ mode: 'read', model: null, hasOpenRouterKey: false }), { ok: true, model: null })
})

test('read mode is not broken for other providers', () => {
  assert.equal(
    validateAgentModel({ mode: 'read', model: 'anthropic/claude-sonnet-4-6', hasOpenRouterKey: false }).ok,
    true,
  )
})

test('read mode still refuses a paid OpenRouter model', () => {
  const result = validateAgentModel({ mode: 'read', model: PAID_MODEL, hasOpenRouterKey: true })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /مدفوع/)
})

test('read mode refuses a free OpenRouter model without the key', () => {
  const result = validateAgentModel({ mode: 'read', model: FREE_MODEL, hasOpenRouterKey: false })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /OPENROUTER_API_KEY/)
})

test('the validated model is the one handed to the CLI through --model', () => {
  const check = validateAgentModel({ mode: 'write', model: FREE_MODEL, hasOpenRouterKey: true })
  assert.equal(check.ok, true)
  const args = buildOpencodeArgs({ prompt: 'p', mode: 'write', model: check.ok ? check.model : null })
  assert.deepEqual(args, ['run', '--auto', '--model', FREE_MODEL, '--format', 'json', 'p'])
  assert.equal(args.filter((arg) => arg === '--model').length, 1)
  assert.equal(args[args.indexOf('--model') + 1], FREE_MODEL)
})

test('without a validated model the builder passes no model at all', () => {
  for (const model of [null, undefined]) {
    const args = buildOpencodeArgs({ prompt: 'p', mode: 'write', model })
    assert.equal(args.includes('--model'), false, 'no model means no --model, never a default')
  }
})

test('automatic routing ids never survive validation for write tasks', () => {
  for (const model of ['auto', 'openrouter/auto', 'auto/coding:free']) {
    assert.equal(validateAgentModel({ mode: 'write', model, hasOpenRouterKey: true }).ok, false)
  }
})

test('only whitelisted provider keys reach the sandbox', () => {
  const config = resolveAgentLaunchConfig({
    OPENROUTER_API_KEY: FAKE_KEY,
    ANTHROPIC_API_KEY: '',
    OPENAI_API_KEY: 'sk-openai-fake',
    DATABASE_URL: 'postgres://user:pass@host/db',
    SESSION_SECRET: 'secret-value',
    GITHUB_TOKEN: 'ghp_fake',
    VERCEL_TOKEN: 'vercel_fake',
  })
  assert.deepEqual(config.env, { OPENROUTER_API_KEY: FAKE_KEY, OPENAI_API_KEY: 'sk-openai-fake' })
  assert.equal('DATABASE_URL' in config.env, false)
  assert.equal('SESSION_SECRET' in config.env, false)
  assert.equal('GITHUB_TOKEN' in config.env, false)
  assert.equal('VERCEL_TOKEN' in config.env, false)
})

test('rejection messages never echo the key', () => {
  const config = resolveAgentLaunchConfig({ OPENROUTER_API_KEY: FAKE_KEY })
  for (const mode of ['write', 'read'] as const) {
    for (const model of [null, PAID_MODEL]) {
      const result = validateAgentModel({
        mode,
        model,
        hasOpenRouterKey: Boolean(config.env.OPENROUTER_API_KEY),
      })
      if (!result.ok) assert.equal(result.reason.includes(FAKE_KEY), false)
    }
  }
  const missingKey = validateAgentModel({ mode: 'write', model: FREE_MODEL, hasOpenRouterKey: false })
  assert.equal(missingKey.ok === false && missingKey.reason.includes(FAKE_KEY), false)
})

test('the free-model pattern matches real OpenRouter ids only', () => {
  assert.equal(isOpenRouterFreeModel(FREE_MODEL), true)
  assert.equal(isOpenRouterFreeModel('openrouter/qwen/qwen3-coder:free'), true)
  assert.equal(isOpenRouterFreeModel('openrouter/google/gemini-2.5-flash:free'), true)
  assert.equal(isOpenRouterFreeModel(PAID_MODEL), false)
  assert.equal(isOpenRouterFreeModel('openrouter/:free'), false)
  assert.equal(isOpenRouterFreeModel('openrouter//model:free'), false)
})
