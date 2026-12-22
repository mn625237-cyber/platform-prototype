import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findProjectRow, indexProjectRows } from '../api/_lib/project-index.ts'

const ROW = {
  repo_id: '123456789',
  provisioned_at: '2026-12-22T00:00:00Z',
  sandbox_name: 'proj-123456789-abc',
}

test('a provisioned project is found although BIGINT arrives as a string', () => {
  const index = indexProjectRows([ROW])
  const found = findProjectRow(index, 123456789)
  assert.equal(found, ROW)
  assert.equal(Boolean(found?.provisioned_at), true, 'the UI must see provisioned=true')
})

test('numeric and string row ids index the same way', () => {
  const index = indexProjectRows([{ repo_id: 42, sandbox_name: 'a' }, { repo_id: '43', sandbox_name: 'b' }])
  assert.equal(findProjectRow(index, 42)?.sandbox_name, 'a')
  assert.equal(findProjectRow(index, 43)?.sandbox_name, 'b')
})

test('an unknown repo stays unprovisioned', () => {
  const index = indexProjectRows([ROW])
  assert.equal(findProjectRow(index, 999), undefined)
})
