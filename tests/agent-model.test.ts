import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_MODEL,
  DEEPSEEK_MODELS,
  FREE_MODELS,
  PROVIDERS,
  defaultModelFor,
  normalizeModel,
  resolveProviderKey,
  toCliModel,
  validateAgentModel,
} from '../api/_lib/agent-model.ts'
import { buildOpencodeArgs } from '../api/_lib/opencode.ts'

const GLM = 'z-ai/glm-5.3:free'
const FLINT = 'recursive/flint-v1.1:free'
const PAID_OPENROUTER = 'deepseek/deepseek-v4-flash'
const DEEPSEEK = 'deepseek-v4-flash'

test('the free OpenRouter catalog is unchanged', () => {
  assert.deepEqual(FREE_MODELS.map((m) => m.id), [
    'z-ai/glm-5.3:free',
    'recursive/flint-v1.1:free',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'nvidia/nemotron-3.5-super-vl:free',
  ])
  assert.equal(DEFAULT_MODEL, GLM)
  assert.equal(defaultModelFor('openrouter'), GLM)
})

test('a free OpenRouter model is accepted and mapped to the gateway', () => {
  assert.deepEqual(
    validateAgentModel({ mode: 'write', provider: 'openrouter', model: GLM, hasKey: true, paidConsent: false }),
    { ok: true, provider: 'openrouter', model: GLM, cliModel: `openrouter/${GLM}`, paid: false },
  )
})

test('the selected model is the one handed to the CLI', () => {
  for (const id of [GLM, FLINT]) {
    const check = validateAgentModel({ mode: 'write', provider: 'openrouter', model: id, hasKey: true, paidConsent: false })
    const args = buildOpencodeArgs({ prompt: 'p', mode: 'write', model: check.ok ? check.cliModel : null })
    assert.deepEqual(args, ['run', '--auto', '--model', `openrouter/${id}`, '--format', 'json', 'p'])
  }
})

test('paid OpenRouter ids, router aliases and unknown ids are refused', () => {
  for (const model of [PAID_OPENROUTER, 'openrouter/auto', 'openrouter/free', 'vendor/x:free', DEEPSEEK]) {
    const result = validateAgentModel({ mode: 'write', provider: 'openrouter', model, hasKey: true, paidConsent: true })
    assert.equal(result.ok, false, `${model} must be rejected for openrouter`)
  }
})

test('a write task without a model is refused instead of falling back', () => {
  const result = validateAgentModel({ mode: 'write', provider: 'openrouter', model: null, hasKey: true, paidConsent: false })
  assert.equal(result.ok, false)
})

test('read mode still runs without a model', () => {
  const result = validateAgentModel({ mode: 'read', provider: 'openrouter', model: null, hasKey: false, paidConsent: false })
  assert.equal(result.ok, true)
})

test('a missing OpenRouter key refuses the task', () => {
  const result = validateAgentModel({ mode: 'write', provider: 'openrouter', model: GLM, hasKey: false, paidConsent: false })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /OPENROUTER_API_KEY/)
})

test('DeepSeek models come from the OpenCode catalog and map to the deepseek prefix', () => {
  assert.deepEqual(DEEPSEEK_MODELS.map((m) => m.id), [
    'deepseek-v4-flash',
    'deepseek-v4-pro',
    'deepseek-flash',
    'deepseek-v4-flash-vision-exp',
  ])
  assert.deepEqual(
    validateAgentModel({ mode: 'write', provider: 'deepseek', model: DEEPSEEK, hasKey: true, paidConsent: true }),
    { ok: true, provider: 'deepseek', model: DEEPSEEK, cliModel: `deepseek/${DEEPSEEK}`, paid: true },
  )
})

test('a DeepSeek model is refused for the OpenRouter provider and vice versa', () => {
  const deepseekWithOpenrouter = validateAgentModel({
    mode: 'write', provider: 'openrouter', model: DEEPSEEK, hasKey: true, paidConsent: true,
  })
  assert.equal(deepseekWithOpenrouter.ok, false)
  const openrouterWithDeepseek = validateAgentModel({
    mode: 'write', provider: 'deepseek', model: GLM, hasKey: true, paidConsent: true,
  })
  assert.equal(openrouterWithDeepseek.ok, false)
})

test('ids normalise in both directions', () => {
  assert.equal(normalizeModel('openrouter', `openrouter/${GLM}`), GLM)
  assert.equal(normalizeModel('deepseek', `deepseek/${DEEPSEEK}`), DEEPSEEK)
  assert.equal(toCliModel('openrouter', GLM), `openrouter/${GLM}`)
  assert.equal(toCliModel('deepseek', DEEPSEEK), `deepseek/${DEEPSEEK}`)
})

test('only the selected provider key is returned', () => {
  const env = { OPENROUTER_API_KEY: 'sk-or-test', DEEPSEEK_API_KEY: 'ds-test', DATABASE_URL: 'postgres://x' }
  assert.deepEqual(resolveProviderKey('openrouter', env), { env: { OPENROUTER_API_KEY: 'sk-or-test' }, hasKey: true })
  assert.deepEqual(resolveProviderKey('deepseek', env), { env: { DEEPSEEK_API_KEY: 'ds-test' }, hasKey: true })
  assert.equal(PROVIDERS.openrouter.envKey, 'OPENROUTER_API_KEY')
  assert.equal(PROVIDERS.deepseek.envKey, 'DEEPSEEK_API_KEY')
})
