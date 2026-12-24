import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { classifyAgentResult } from '../api/_lib/agent-result.ts'
import { buildOpencodeArgs } from '../api/_lib/opencode.ts'
import {
  TOP_LEVEL_PERMISSION,
  buildOpencodeEnv,
  buildPreflightScript,
  isPreflightOk,
  parsePreflight,
} from '../api/_lib/opencode-config.ts'

const SESSION = 'ses_abc123def'

test('read runs use the readonly agent and never isolate a server or a session', () => {
  const read = buildOpencodeArgs({ prompt: 'p', sessionId: SESSION, mode: 'read' })
  assert.equal(read.includes('--agent'), true)
  assert.equal(read[read.indexOf('--agent') + 1], 'readonly')
  assert.equal(read.includes('--standalone'), false, '1.19.6 has no --standalone')
  assert.equal(read.includes('--session'), false, 'read tasks must start a fresh session')
  assert.equal(read.includes('--auto'), false, 'a blanket auto-approval would approve shell')
})

test('write runs keep the previous behaviour: session, auto, no readonly agent', () => {
  const write = buildOpencodeArgs({ prompt: 'p', sessionId: SESSION, mode: 'write' })
  assert.equal(write[write.indexOf('--session') + 1], SESSION)
  assert.equal(write.includes('--auto'), true)
  assert.equal(write.includes('readonly'), false)
  assert.equal(write.includes('--standalone'), false)
})

test('write runs ignore a session id that is not a real OpenCode session', () => {
  const write = buildOpencodeArgs({ prompt: 'p', sessionId: 'not-a-session', mode: 'write' })
  assert.equal(write.includes('--session'), false)
  assert.equal(write.includes('--auto'), true)
})

test('the upper layer denies write and execution for the fallback build agent', () => {
  // build = merge(defaults, {question: allow}, user); `user` is applied last.
  assert.equal(TOP_LEVEL_PERMISSION['*'], 'deny')
  for (const tool of ['edit', 'bash', 'task', 'todowrite', 'question', 'webfetch', 'websearch']) {
    assert.notEqual(TOP_LEVEL_PERMISSION[tool], 'allow', `build must not be allowed ${tool}`)
  }
  const read = TOP_LEVEL_PERMISSION.read as Record<string, string>
  assert.equal(read['**/.env'], 'deny')
  assert.ok(Object.keys(read).indexOf('**/.env') > 0, 'deny must follow the allow')
})

test('the env handed to the process is the one the preflight inspects', () => {
  const env = buildOpencodeEnv()
  assert.ok(env.OPENCODE_CONFIG_CONTENT.includes('"readonly"'))
  assert.equal(JSON.parse(env.OPENCODE_PERMISSION)['*'], 'deny')
  assert.match(buildPreflightScript('/repo'), /opencode debug config/)
})

test('the read-only switches exist only on the read path', () => {
  // The write path must keep the project's own environment untouched.
  const source = readFileSync('api/tasks/index.ts', 'utf8')
  assert.match(source, /mode === 'read' \? \{ \.\.\.key\.env, \.\.\.buildOpencodeEnv\(\) \} : key\.env/)
  assert.equal(/OPENCODE_PURE|OPENCODE_DISABLE_PROJECT_CONFIG|lsp: false/.test(source), false)
  // ...and the write env builder stays a two-key object.
  const env = buildOpencodeEnv()
  assert.equal(env.OPENCODE_PURE, '1')
})

test('a fallback to the default agent is a failure, never a silent success', () => {
  const fellBack = 'agent "readonly" not found. Falling back to default agent'
  const asStdout = classifyAgentResult({ exitCode: 0, stdout: fellBack, stderr: '' })
  assert.equal(asStdout.ok, false)
  if (!asStdout.ok) assert.match(asStdout.reason, /الوكيل الافتراضي/)

  const asStderr = classifyAgentResult({ exitCode: 0, stdout: '', stderr: fellBack })
  assert.equal(asStderr.ok, false)

  const subagent = 'agent "x" is a subagent, not a primary agent. Falling back to default agent'
  assert.equal(classifyAgentResult({ exitCode: 0, stdout: subagent, stderr: '' }).ok, false)
})

test('a clean run with output stays successful', () => {
  const ok = classifyAgentResult({
    exitCode: 0,
    stdout: '{"type":"text","text":"ملخص"}\n',
    stderr: '',
  })
  assert.equal(ok.ok, true)
})

test('the preflight is the gate: no proof means no run', () => {
  assert.equal(isPreflightOk(parsePreflight('AGENT=primary')), false)
  const partial = ['CD=ok', 'ENV_PERM=set', 'AGENT=primary'].join('\n')
  assert.equal(isPreflightOk(parsePreflight(partial)), false)
})

// --- Rule-priority model -----------------------------------------------------
// Mirrors OpenCode 1.19.6: fromConfig() flattens a permission map in key order,
// merge() concatenates, and evaluate() takes the LAST matching rule, defaulting
// to "ask". This proves the maps we send resolve as intended; only a sandbox run
// can prove OpenCode enforces the resolved rules.
type Rule = { permission: string; pattern: string; action: string }

const fromConfig = (map: Record<string, string | Record<string, string>>): Rule[] =>
  Object.entries(map).flatMap(([key, value]) =>
    typeof value === 'string'
      ? [{ permission: key, pattern: '*', action: value }]
      : Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern, action })),
  )

// Copied from packages/core/src/util/wildcard.ts@v1.19.6: `Wildcard.match(input, pattern)`,
// where `*` also matches `/`.
const wildcard = (input: string, pattern: string): boolean => {
  let escaped = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  if (escaped.endsWith(' .*')) escaped = escaped.slice(0, -3) + '( .*)?'
  return new RegExp(`^${escaped}$`, 's').test(input.replaceAll('\\', '/'))
}

const evaluate = (permission: string, pattern: string, rules: Rule[]): string =>
  rules.filter((r) => wildcard(permission, r.permission) && wildcard(pattern, r.pattern)).at(-1)?.action ?? 'ask'

// agent.ts defaults, then the build agent's own extras, then our upper layer.
const buildRulesWith = (user: Record<string, string | Record<string, string>>): Rule[] => [
  ...fromConfig({
    '*': 'allow',
    doom_loop: 'ask',
    question: 'deny',
    read: { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask' },
  }),
  ...fromConfig({ question: 'allow', plan_enter: 'allow' }),
  ...fromConfig(user),
]

test('the upper layer turns the fallback build agent read-only', () => {
  const without = buildRulesWith({})
  assert.equal(evaluate('edit', 'src/a.ts', without), 'allow', 'precondition: build may edit on its own')
  assert.equal(evaluate('bash', 'ls', without), 'allow', 'precondition: build may run bash on its own')

  const withLayer = buildRulesWith(TOP_LEVEL_PERMISSION)
  assert.equal(evaluate('edit', 'src/a.ts', withLayer), 'deny')
  assert.equal(evaluate('bash', 'ls', withLayer), 'deny')
  assert.equal(evaluate('task', 'general', withLayer), 'deny')
  assert.equal(evaluate('webfetch', 'https://example.com', withLayer), 'deny')
  assert.equal(evaluate('question', 'any', withLayer), 'deny', 'build re-allows question, our layer must win')
  assert.equal(evaluate('read', 'src/a.ts', withLayer), 'allow')
  assert.equal(evaluate('read', '.env', withLayer), 'deny', 'build only asks for *.env; we deny')
  assert.equal(evaluate('read', 'apps/web/.env', withLayer), 'deny')
  assert.equal(evaluate('glob', 'src/**', withLayer), 'allow')
})
