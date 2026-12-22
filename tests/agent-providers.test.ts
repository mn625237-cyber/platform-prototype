import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEEPSEEK_MODELS,
  OPENROUTER_FREE_MODELS,
  PROVIDERS,
  defaultModelFor,
  parseProviderId,
  resolveProviderKey,
  validateAgentModel,
} from '../api/_lib/agent-model.ts'
import { buildOpencodeArgs } from '../api/_lib/opencode.ts'
import { PROVIDERS as UI_PROVIDERS } from '../src/lib/providers.ts'

const OPENROUTER_KEY = 'sk-or-v1-fake-openrouter'
const DEEPSEEK_KEY = 'sk-deepseek-fake'

test('only the selected provider key reaches the sandbox', () => {
  const env = { OPENROUTER_API_KEY: OPENROUTER_KEY, DEEPSEEK_API_KEY: DEEPSEEK_KEY }

  const openrouter = resolveProviderKey('openrouter', env)
  assert.deepEqual(openrouter, { env: { OPENROUTER_API_KEY: OPENROUTER_KEY }, hasKey: true })
  assert.equal('DEEPSEEK_API_KEY' in openrouter.env, false)

  const deepseek = resolveProviderKey('deepseek', env)
  assert.deepEqual(deepseek, { env: { DEEPSEEK_API_KEY: DEEPSEEK_KEY }, hasKey: true })
  assert.equal('OPENROUTER_API_KEY' in deepseek.env, false)
})

test('unrelated secrets are never forwarded', () => {
  const env = {
    OPENROUTER_API_KEY: OPENROUTER_KEY,
    DATABASE_URL: 'postgres://user:pass@host/db',
    SESSION_SECRET: 'session-secret',
    GITHUB_TOKEN: 'ghp_fake',
  }
  assert.deepEqual(Object.keys(resolveProviderKey('openrouter', env).env), ['OPENROUTER_API_KEY'])
  assert.deepEqual(resolveProviderKey('deepseek', env), { env: {}, hasKey: false })
})

test('a missing key is reported instead of falling back to another provider', () => {
  const key = resolveProviderKey('deepseek', { OPENROUTER_API_KEY: OPENROUTER_KEY })
  assert.equal(key.hasKey, false)
  assert.deepEqual(key.env, {})
  const result = validateAgentModel({
    mode: 'write',
    provider: 'deepseek',
    model: 'deepseek/deepseek-v4-pro',
    hasKey: key.hasKey,
    paidConsent: true,
  })
  assert.equal(result.ok, false)
  assert.match(result.ok === false ? result.reason : '', /DEEPSEEK_API_KEY/)
})

test('DeepSeek needs an explicit paid consent on top of the selection', () => {
  const withoutConsent = validateAgentModel({
    mode: 'write',
    provider: 'deepseek',
    model: 'deepseek/deepseek-v4-pro',
    hasKey: true,
    paidConsent: false,
  })
  assert.equal(withoutConsent.ok, false)
  assert.match(withoutConsent.ok === false ? withoutConsent.reason : '', /مدفوع/)

  const withConsent = validateAgentModel({
    mode: 'write',
    provider: 'deepseek',
    model: 'deepseek/deepseek-v4-pro',
    hasKey: true,
    paidConsent: true,
  })
  assert.deepEqual(withConsent, { ok: true, model: 'deepseek/deepseek-v4-pro' })
})

test('DeepSeek model ids must exist in the OpenCode catalog', () => {
  const invented = validateAgentModel({
    mode: 'write',
    provider: 'deepseek',
    model: 'deepseek/deepseek-v5-ultra',
    hasKey: true,
    paidConsent: true,
  })
  assert.equal(invented.ok, false)
  assert.match(invented.ok === false ? invented.reason : '', /كتالوج/)
  for (const model of DEEPSEEK_MODELS) {
    assert.equal(
      validateAgentModel({ mode: 'write', provider: 'deepseek', model, hasKey: true, paidConsent: true }).ok,
      true,
    )
  }
})

test('the provider default model only exists for OpenRouter', () => {
  const env = { OPENCODE_MODEL: 'openrouter/z-ai/glm-5.3:free' }
  assert.equal(defaultModelFor('openrouter', env), 'openrouter/z-ai/glm-5.3:free')
  assert.equal(defaultModelFor('deepseek', env), null, 'DeepSeek must be chosen explicitly')
})

test('provider selection never changes the model of the other provider', () => {
  const args = buildOpencodeArgs({
    prompt: 'p',
    mode: 'write',
    model: 'deepseek/deepseek-v4-flash',
  })
  assert.deepEqual(args, ['run', '--auto', '--model', 'deepseek/deepseek-v4-flash', '--format', 'json', 'p'])
  assert.equal(args.some((arg) => arg.endsWith(':free')), false, 'no silent switch to a free model')
})

test('unknown providers are rejected, not defaulted silently', () => {
  assert.equal(parseProviderId('deepseek'), 'deepseek')
  assert.equal(parseProviderId('openrouter'), 'openrouter')
  assert.equal(parseProviderId('anthropic'), null)
  assert.equal(parseProviderId(undefined), null)
})

test('OpenRouter stays the default and is the only unpaid provider', () => {
  assert.equal(PROVIDERS.openrouter.paid, false)
  assert.equal(PROVIDERS.deepseek.paid, true)
  for (const model of OPENROUTER_FREE_MODELS) {
    assert.ok(model.endsWith(':free'), `${model} must be a free id`)
    assert.equal(
      validateAgentModel({ mode: 'write', provider: 'openrouter', model, hasKey: true, paidConsent: false }).ok,
      true,
    )
  }
})

test('the UI catalog cannot drift from the server catalog', () => {
  assert.deepEqual(UI_PROVIDERS.map((option) => option.id).sort(), Object.keys(PROVIDERS).sort())
  for (const option of UI_PROVIDERS) {
    for (const item of option.models) {
      const result = validateAgentModel({
        mode: 'write',
        provider: option.id,
        model: item.id,
        hasKey: true,
        paidConsent: true,
      })
      assert.equal(result.ok, true, `${item.id} must be valid for ${option.id}`)
    }
  }
})
