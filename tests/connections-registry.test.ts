import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findSpec } from '../api/_lib/integrations/catalog.ts'
import { isReadOnlySql } from '../api/_lib/connections/providers/neon.ts'
import { TOOLS, findTool, pickArgs, toolIsDeclared, trimForAgent } from '../api/_lib/connections/registry.ts'

test('every tool rests on a declared scope, and the risk agrees', () => {
  for (const tool of TOOLS) {
    assert.ok(toolIsDeclared(tool), `${tool.id} rests on an undeclared scope`)
    const spec = findSpec(tool.integrationId)
    assert.ok(spec, `${tool.integrationId} is not in the catalog`)
  }
})

test('tool ids are unique and every write tool is declared non-read', () => {
  const ids = new Set(TOOLS.map((tool) => tool.id))
  assert.equal(ids.size, TOOLS.length)
  const writes = TOOLS.filter((tool) => tool.risk !== 'read')
  assert.ok(writes.length > 0)
  for (const tool of writes) {
    const spec = findSpec(tool.integrationId)
    const scope = spec?.scopes.find((item) => item.id === tool.scope)
    assert.ok(scope && scope.risk !== 'read', `${tool.id} must not ride a read scope`)
  }
})

test('the catalog now declares the write surface the gateway needs, and nothing more', () => {
  const vercel = findSpec('vercel')
  const neon = findSpec('neon')
  assert.deepEqual(
    vercel?.scopes.filter((scope) => scope.risk !== 'read').map((scope) => scope.id).sort(),
    ['deployments:cancel', 'deployments:create', 'projects:promote'],
  )
  assert.deepEqual(
    neon?.scopes.filter((scope) => scope.risk !== 'read').map((scope) => scope.id).sort(),
    ['branches:create', 'sql:write'],
  )
})

test('only declared arguments survive, and required ones are required', () => {
  const tool = findTool('vercel.project.read')
  assert.ok(tool)
  const ok = pickArgs(tool, { project: 'platform-prototype', smuggled: 'rm -rf' })
  assert.deepEqual(ok, { ok: true, args: { project: 'platform-prototype' } })
  const missing = pickArgs(tool, {})
  assert.deepEqual(missing, { ok: false, missing: ['project'] })
  const complex = pickArgs(tool, { project: { nested: true } })
  assert.equal(complex.ok, false)
})

test('a result is trimmed for the agent, never passed through raw', () => {
  const small = { ok: true }
  assert.deepEqual(trimForAgent(small, 100), small)
  const big = { items: 'x'.repeat(500) }
  const trimmed = trimForAgent(big, 50) as { truncated: boolean; preview: string }
  assert.equal(trimmed.truncated, true)
  assert.ok(trimmed.preview.length <= 50)
})

test('the read-only sql gate accepts one select and refuses everything else', () => {
  assert.equal(isReadOnlySql('SELECT * FROM projects LIMIT 5'), true)
  assert.equal(isReadOnlySql('  with x as (select 1) select * from x'), true)
  assert.equal(isReadOnlySql('SELECT 1; DROP TABLE projects'), false)
  assert.equal(isReadOnlySql('select * from t; delete from t'), false)
  assert.equal(isReadOnlySql('DELETE FROM projects'), false)
  assert.equal(isReadOnlySql('select * into evil from projects'), false)
  assert.equal(isReadOnlySql('update projects set name = 1'), false)
})
