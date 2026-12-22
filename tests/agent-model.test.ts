import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isOpenRouterFreeModel, validateAgentModel } from '../api/_lib/agent-model.ts'
import { buildOpencodeArgs } from '../api/_lib/opencode.ts'

const FREE_MODEL = 'openrouter/meta-llama/llama-3.3-70b-instruct:free'
const PAID_MODEL = 'openrouter/anthropic/claude-sonnet-4-6'
const DEEPSEEK_MODEL = 'deepseek/deepseek-v4-pro'

test('a free OpenRouter model with a key is accepted for write tasks', () => {
  assert.deepEqual(
    validateAgentModel({ mode: 'write', provider: 'openrouter', model: FREE_MODEL, hasKey: true, paidConsent: false }),
    { ok: true, model: FREE_MODEL },
  )
})

test('write tasks refuse to run without an explicit model', () => {
  const result = validateAgentModel({ mode: 'write', provider: 'openrouter', model: null, hasKey: true, paidConsent: false })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /OPENCODE_MODEL|OpenRouter/)
})

test('write tasks refuse paid or missing :free markers', () => {
  for (const model of [
    PAID_MODEL,
    'openrouter/anthropic/claude-sonnet-4-6:free-trial',
    'openrouter/auto',
    'meta-llama/llama-3.3-70b-instruct:free',
    ` ${FREE_MODEL}`,
  ]) {
    const result = validateAgentModel({ mode: 'write', provider: 'openrouter', model, hasKey: true, paidConsent: true })
    assert.equal(result.ok, false, `${model} must be rejected for write tasks`)
  }
})

test('write tasks refuse to run without the OpenRouter key', () => {
  const result = validateAgentModel({ mode: 'write', provider: 'openrouter', model: FREE_MODEL, hasKey: false, paidConsent: false })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /OPENROUTER_API_KEY/)
})

test('read mode keeps working without a model or a key', () => {
  assert.deepEqual(
    validateAgentModel({ mode: 'read', provider: 'openrouter', model: null, hasKey: false, paidConsent: false }),
    { ok: true, model: null },
  )
})

test('read mode still refuses a paid OpenRouter model', () => {
  const result = validateAgentModel({ mode: 'read', provider: 'openrouter', model: PAID_MODEL, hasKey: true, paidConsent: true })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /مدفوع|مجاني/)
})

test('a DeepSeek model is refused when the provider is OpenRouter', () => {
  const result = validateAgentModel({ mode: 'write', provider: 'openrouter', model: DEEPSEEK_MODEL, hasKey: true, paidConsent: true })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /لا يتبع المزوّد/)
})

test('the validated model is the one handed to the CLI through --model', () => {
  const check = validateAgentModel({ mode: 'write', provider: 'openrouter', model: FREE_MODEL, hasKey: true, paidConsent: false })
  assert.equal(check.ok, true)
  const args = buildOpencodeArgs({ prompt: 'p', mode: 'write', model: check.ok ? check.model : null })
  assert.deepEqual(args, ['run', '--auto', '--model', FREE_MODEL, '--format', 'json', 'p'])
})

test('the free-model pattern matches real OpenRouter ids only', () => {
  assert.equal(isOpenRouterFreeModel(FREE_MODEL), true)
  assert.equal(isOpenRouterFreeModel('openrouter/qwen/qwen3-coder:free'), true)
  assert.equal(isOpenRouterFreeModel(PAID_MODEL), false)
  assert.equal(isOpenRouterFreeModel('openrouter/:free'), false)
})
