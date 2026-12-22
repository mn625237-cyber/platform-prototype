import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { FREE_MODELS, PROVIDERS, resolveProviderKey, validateAgentModel } from '../api/_lib/agent-model.ts'
import { redactSecrets } from '../api/_lib/redact.ts'
import { buildOpencodeArgs } from '../api/_lib/opencode.ts'
import { PROVIDERS as UI_PROVIDERS, modelsFor } from '../src/lib/models.ts'

const OPENROUTER_KEY = 'sk-or-v1-abcdefghijklmnop'
const DEEPSEEK_KEY = 'sk-deepseek-abcdefghijkl'
const GLM = 'z-ai/glm-5.3:free'
const DEEPSEEK = 'deepseek-v4-flash'

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full))
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}

test('OpenRouter never needs DEEPSEEK_API_KEY', () => {
  const key = resolveProviderKey('openrouter', { OPENROUTER_API_KEY: OPENROUTER_KEY })
  assert.equal(key.hasKey, true)
  const check = validateAgentModel({ mode: 'write', provider: 'openrouter', model: GLM, hasKey: key.hasKey, paidConsent: false })
  assert.equal(check.ok, true)
})

test('DeepSeek never reads the OpenRouter key', () => {
  const key = resolveProviderKey('deepseek', { OPENROUTER_API_KEY: OPENROUTER_KEY })
  assert.deepEqual(key, { env: {}, hasKey: false })
  const check = validateAgentModel({ mode: 'write', provider: 'deepseek', model: DEEPSEEK, hasKey: key.hasKey, paidConsent: true })
  assert.equal(check.ok, false)
  assert.match(check.ok === false ? check.reason : '', /DEEPSEEK_API_KEY/)
})

test('unrelated secrets never reach the sandbox environment', () => {
  const env = {
    OPENROUTER_API_KEY: OPENROUTER_KEY,
    DEEPSEEK_API_KEY: DEEPSEEK_KEY,
    DATABASE_URL: 'postgres://user:pass@host/db',
    SESSION_SECRET: 'session-secret-value',
    GITHUB_TOKEN: 'ghp_abcdefghijklmnopqrstuvwx',
  }
  assert.deepEqual(Object.keys(resolveProviderKey('openrouter', env).env), ['OPENROUTER_API_KEY'])
  assert.deepEqual(Object.keys(resolveProviderKey('deepseek', env).env), ['DEEPSEEK_API_KEY'])
})

test('DeepSeek needs a fresh consent on every task', () => {
  const withoutConsent = validateAgentModel({ mode: 'write', provider: 'deepseek', model: DEEPSEEK, hasKey: true, paidConsent: false })
  assert.equal(withoutConsent.ok, false)
  assert.match(withoutConsent.ok === false ? withoutConsent.reason : '', /مدفوع/)
  const readWithoutConsent = validateAgentModel({ mode: 'read', provider: 'deepseek', model: DEEPSEEK, hasKey: true, paidConsent: false })
  assert.equal(readWithoutConsent.ok, false, 'read mode is billed too, so it needs consent')
})

test('consent is never persisted and no environment flag bypasses it', () => {
  const persisted = [...sourceFiles('api'), ...sourceFiles('src')]
    .filter((file) => file.includes('checkpoint') && /paidConsent/.test(readFileSync(file, 'utf8')))
  assert.deepEqual(persisted, [])
  for (const file of sourceFiles('api')) {
    assert.equal(/process\.env\.(ALLOW_PAID|SKIP_CONSENT|BYPASS)/.test(readFileSync(file, 'utf8')), false, `${file}`)
  }
})

test('a provider failure never produces a task on the other provider', () => {
  for (const file of sourceFiles('api')) {
    assert.equal(/provider\s*=\s*'openrouter'/.test(readFileSync(file, 'utf8')), false, `${file} forces a provider`)
  }
  const failed = validateAgentModel({ mode: 'write', provider: 'deepseek', model: DEEPSEEK, hasKey: false, paidConsent: true })
  assert.equal(failed.ok, false, 'a missing key fails the task instead of falling back')
})

test('sessions are passed unchanged whatever the provider', () => {
  const session = 'ses_abc123def456'
  for (const model of [`openrouter/${GLM}`, `deepseek/${DEEPSEEK}`]) {
    const args = buildOpencodeArgs({ prompt: 'p', mode: 'write', sessionId: session, model })
    assert.equal(args[args.indexOf('--session') + 1], session, `${model} keeps the same session id`)
  }
})

test('credentials are redacted from stored and displayed text', () => {
  const message = `failed with ${OPENROUTER_KEY} and ${DEEPSEEK_KEY} while calling the API`
  const clean = redactSecrets(message, [OPENROUTER_KEY, DEEPSEEK_KEY])
  assert.equal(clean.includes(OPENROUTER_KEY), false)
  assert.equal(clean.includes(DEEPSEEK_KEY), false)
  assert.ok(clean.includes('[redacted]'))
  assert.equal(redactSecrets('token sk-or-v1-0123456789abcdef leak'), 'token [redacted] leak')
  assert.equal(redactSecrets('ghp_abcdefghijklmnopqrstuvwx'), '[redacted]')
})

test('the UI catalog mirrors the server and keeps OpenRouter free', () => {
  assert.deepEqual(UI_PROVIDERS.map((p) => p.id).sort(), Object.keys(PROVIDERS).sort())
  assert.deepEqual(modelsFor('openrouter').map((m) => m.id), FREE_MODELS.map((m) => m.id))
  for (const model of modelsFor('openrouter')) assert.ok(model.id.endsWith(':free'))
  for (const model of modelsFor('deepseek')) {
    assert.equal(validateAgentModel({ mode: 'write', provider: 'deepseek', model: model.id, hasKey: true, paidConsent: true }).ok, true)
  }
})
