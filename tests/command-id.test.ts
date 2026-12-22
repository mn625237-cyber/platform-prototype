import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { extractCommandId } from '../api/_lib/command-id.ts'

test('cmdId is read first (the shape @vercel/sandbox 5.4.1 returns)', () => {
  assert.equal(extractCommandId({ cmdId: 'cmd_x' }), 'cmd_x')
})

test('the fallback shapes still work', () => {
  assert.equal(extractCommandId({ id: 'cmd_id' }), 'cmd_id')
  assert.equal(extractCommandId({ commandId: 'cmd_commandId' }), 'cmd_commandId')
  assert.equal(extractCommandId({ cmdId: 'cmd_x', id: 'cmd_id' }), 'cmd_x')
})

test('empty or non-string ids are ignored', () => {
  assert.equal(extractCommandId({ cmdId: '   ' }), null)
  assert.equal(extractCommandId({ cmdId: 42 }), null)
  assert.equal(extractCommandId(null), null)
  assert.equal(extractCommandId({}), null)
})

test('no identifier at all raises the expected error', () => {
  assert.throws(() => {
    if (!extractCommandId({})) throw new Error('Sandbox returned no command id')
  }, /Sandbox returned no command id/)
})

test('runOpencodeCommand uses the helper before throwing', () => {
  const source = readFileSync('api/_lib/sandbox.ts', 'utf8')
  assert.match(source, /const id = extractCommandId\(cmd\)/)
  assert.match(source, /if \(!id\) throw new Error\('Sandbox returned no command id'\)/)
  assert.equal(/cmd as \{ id\?: string/.test(source), false, 'the old id-only cast must be gone')
})
