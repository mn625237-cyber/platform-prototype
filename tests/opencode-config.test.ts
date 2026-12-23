import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  READONLY_AGENT,
  READONLY_PERMISSION,
  READ_DENY_PATTERNS,
  TOP_LEVEL_PERMISSION,
  buildOpencodeConfigContent,
  buildOpencodeEnv,
  buildOpencodePermission,
  buildPreflightScript,
  buildReadonlyAgentConfig,
  PLUGINS_DISABLED_LINE,
  isPreflightOk,
  parsePreflight,
} from '../api/_lib/opencode-config.ts'
import { READONLY_AGENT as AGENT_FROM_ARGS } from '../api/_lib/opencode.ts'

type PermissionMap = Record<string, string | Record<string, string>>

const agentConfig = buildReadonlyAgentConfig() as {
  agent: Record<string, { mode: string; permission: PermissionMap }>
  lsp?: unknown
  agents?: unknown
  permissions?: unknown
}

test('the readonly agent id is identical in both modules', () => {
  assert.equal(READONLY_AGENT, 'readonly')
  assert.equal(AGENT_FROM_ARGS, READONLY_AGENT)
})

test('OpenCode 1.19.6 shape: singular agent with a permission map', () => {
  assert.deepEqual(Object.keys(agentConfig.agent), [READONLY_AGENT])
  assert.equal(agentConfig.agents, undefined, 'V2 `agents` is silently ignored by 1.19.6')
  assert.equal(agentConfig.permissions, undefined, 'V2 `permissions` array is silently ignored')
  assert.equal(agentConfig.agent[READONLY_AGENT].mode, 'primary')
  assert.equal(typeof agentConfig.agent[READONLY_AGENT].permission, 'object')
  assert.equal(Array.isArray(agentConfig.agent[READONLY_AGENT].permission), false)
})

test('LSP is off so a repository cannot spawn a server through its config', () => {
  assert.equal(agentConfig.lsp, false)
})

test('the catch-all deny is the first key so every later rule wins', () => {
  const keys = Object.keys(READONLY_PERMISSION)
  assert.equal(keys[0], '*')
  assert.equal(READONLY_PERMISSION['*'], 'deny')
  assert.equal(Object.keys(TOP_LEVEL_PERMISSION)[0], '*')
  assert.equal(TOP_LEVEL_PERMISSION['*'], 'deny')
})

test('write-capable, blocking and outbound tools are all denied', () => {
  for (const tool of [
    'edit',
    'bash',
    'task',
    'todowrite',
    'question',
    'webfetch',
    'websearch',
    'lsp',
    'skill',
    'doom_loop',
    'external_directory',
  ]) {
    assert.equal(READONLY_PERMISSION[tool], 'deny', `${tool} must be denied for readonly`)
  }
  for (const tool of ['glob', 'grep', 'list']) {
    assert.equal(READONLY_PERMISSION[tool], 'allow', `${tool} must stay usable`)
  }
})

test('the upper layer also denies everything except reading and searching', () => {
  const allowed = Object.entries(TOP_LEVEL_PERMISSION)
    .filter(([, value]) => value === 'allow')
    .map(([tool]) => tool)
  assert.deepEqual(allowed.sort(), ['glob', 'grep', 'list'])
  for (const tool of ['edit', 'bash', 'task', 'question', 'webfetch']) {
    assert.notEqual(TOP_LEVEL_PERMISSION[tool], 'allow', `build must not inherit ${tool}: allow`)
  }
  // `build` inherits this map, so a missing key still falls to the `*` deny.
  assert.equal(TOP_LEVEL_PERMISSION['*'], 'deny')
})

test('secret paths are denied after the broad read allow', () => {
  const read = READONLY_PERMISSION.read as Record<string, string>
  const keys = Object.keys(read)
  assert.equal(keys[0], '*')
  assert.equal(read['*'], 'allow')
  for (const pattern of ['.env', '**/.env', '*.env', '**/.env.*']) {
    assert.equal(read[pattern], 'deny', `${pattern} must be denied`)
    assert.ok(keys.indexOf(pattern) > 0, `${pattern} must come after the allow`)
  }
  for (const pattern of ['**/.npmrc', '**/.ssh/**', '**/id_rsa*', '**/*.pem', '**/secrets/**']) {
    assert.equal(read[pattern], 'deny', `${pattern} must be denied`)
  }
  assert.ok(READ_DENY_PATTERNS.length >= 10)
  assert.equal(READ_DENY_PATTERNS.some((p) => read[p] !== 'deny'), false)
})

test('the env carries both layers plus the read-only switches, nothing else', () => {
  const env = buildOpencodeEnv()
  assert.deepEqual(Object.keys(env).sort(), [
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_DISABLE_DEFAULT_PLUGINS',
    'OPENCODE_DISABLE_EXTERNAL_SKILLS',
    'OPENCODE_DISABLE_PROJECT_CONFIG',
    'OPENCODE_PERMISSION',
    'OPENCODE_PURE',
  ])
  assert.equal(env.OPENCODE_PURE, '1')
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
  assert.equal(env.OPENCODE_DISABLE_DEFAULT_PLUGINS, '1')
  assert.equal(env.OPENCODE_DISABLE_EXTERNAL_SKILLS, '1')

  const content = JSON.parse(env.OPENCODE_CONFIG_CONTENT) as typeof agentConfig
  assert.deepEqual(Object.keys(content.agent), [READONLY_AGENT])
  const permission = JSON.parse(env.OPENCODE_PERMISSION) as PermissionMap
  assert.equal(permission['*'], 'deny')

  for (const value of Object.values(env)) {
    assert.equal(/sk-[A-Za-z0-9]{8,}|Bearer |[A-Za-z0-9_-]{32,}/.test(value), false, 'env must not carry credentials')
  }
  assert.equal(env.OPENCODE_CONFIG_CONTENT, buildOpencodeConfigContent())
  assert.equal(env.OPENCODE_PERMISSION, buildOpencodePermission())
})

test('the preflight prints symbols only and never config content', () => {
  const script = buildPreflightScript('/tmp/pb-repo')
  for (const symbol of ['CD=', 'ENV_PERM=', 'AGENT=', 'CFG_LAYERS=', 'PLUGINS=']) {
    assert.ok(script.includes(symbol), `missing ${symbol}`)
  }
  assert.match(script, /opencode agent list/)
  assert.match(script, /opencode debug config/)
  assert.ok(script.includes(`grep -qxF '${PLUGINS_DISABLED_LINE}'`), 'the plugins symbol must be anchored')
  assert.equal(/echo "\$info"/.test(script), false, 'debug info output must never be printed')
  assert.equal(/echo "\$cfg"/.test(script), false, 'config content must never be printed')
  assert.equal(script.includes('debug config 2>/dev/null\n'), false, 'the config must be parsed in one step')
  assert.match(script, /2>\/dev\/null/, 'stderr must not leak into the symbols')
})

test('the preflight fails closed on missing or partial proof', () => {
  assert.equal(isPreflightOk(parsePreflight('')), false)
  assert.equal(isPreflightOk(parsePreflight('CD=ok\nAGENT=primary\nENV_PERM=set')), false)

  const good = ['CD=ok', 'ENV_PERM=set', 'AGENT=primary', 'CFG_LAYERS=ok', 'PLUGINS=pure'].join('\n')
  const parsed = parsePreflight(good)
  assert.equal(isPreflightOk(parsed), true)
  assert.equal(parsed.cwdOk, true)
  assert.equal(parsed.configLayersOk, true)

  for (const broken of [
    good.replace('AGENT=primary', 'AGENT=other'),
    good.replace('CFG_LAYERS=ok', 'CFG_LAYERS=no'),
    good.replace('CD=ok', 'CD=failed'),
    good.replace('ENV_PERM=set', 'ENV_PERM=unset'),
    good.replace('PLUGINS=pure', 'PLUGINS=other'),
    good.replace('\nPLUGINS=pure', ''),
  ]) {
    assert.equal(isPreflightOk(parsePreflight(broken)), false, `must fail for: ${broken}`)
  }

  // A subagent or a description mentioning the name must not pass as primary.
  assert.equal(isPreflightOk(parsePreflight('CD=ok\nENV_PERM=set\nAGENT=yes\nCFG_LAYERS=ok\nPLUGINS=pure')), false)
})
