import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const SQL = readFileSync(new URL('../migrations/005_connections.sql', import.meta.url), 'utf8')

function tableColumns(sql: string, table: string): Set<string> {
  const match = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`).exec(sql)
  assert.ok(match, `missing table ${table}`)
  const columns = new Set<string>()
  for (const line of match[1].split('\n')) {
    const column = /^\s{2}([a-z_]+)\s+(UUID|TEXT|TIMESTAMPTZ|TIMESTAMPTZ\[\]|TEXT\[\]|SMALLINT|JSONB|BOOLEAN)/.exec(line)
    if (column) columns.add(column[1])
  }
  return columns
}

test('the migration declares every table the code writes to', () => {
  const code = readFileSync(new URL('../api/_lib/connections/sql-store.ts', import.meta.url), 'utf8')
  const used = [...code.matchAll(/(?:INSERT INTO|UPDATE|FROM|JOIN)\s+([a-z_]+)/g)].map((match) => match[1])
  const referenced = new Set(used.filter((name) => !['select', 'set', 'where'].includes(name)))
  for (const table of ['connections', 'connection_credentials', 'tool_calls']) {
    assert.ok(referenced.has(table), `the store no longer touches ${table}, or the test is stale`)
    assert.ok(tableColumns(SQL, table).size > 0, `${table} is missing from the migration`)
  }
})

test('every column the store inserts is declared in the migration', () => {
  const code = readFileSync(new URL('../api/_lib/connections/sql-store.ts', import.meta.url), 'utf8')
  const inserts = [...code.matchAll(/INSERT INTO (connections|tool_calls|connection_credentials) \(([^)]+)\)/g)]
  assert.ok(inserts.length >= 3)
  for (const insert of inserts) {
    const table = insert[1]
    const columns = tableColumns(SQL, table)
    for (const column of insert[2].split(',').map((item) => item.trim()).filter(Boolean)) {
      assert.ok(columns.has(column), `${table}.${column} is written by the code but absent from the migration`)
    }
  }
})

test('the status vocabularies agree between the check constraints and the types', () => {
  const types = readFileSync(new URL('../api/_lib/connections/types.ts', import.meta.url), 'utf8')
  const connectionStatuses = [...types.matchAll(/'([a-z_]+)'/g)].map((match) => match[1])
  for (const status of ['disconnected', 'needs_authorization', 'connected', 'expired', 'error']) {
    assert.ok(SQL.includes(`'${status}'`), `the migration does not allow status ${status}`)
    assert.ok(connectionStatuses.includes(status), `the types no longer mention ${status}`)
  }
  for (const status of ['pending', 'executed', 'rejected', 'failed', 'refused']) {
    assert.ok(SQL.includes(`'${status}'`), `tool_calls does not allow ${status}`)
  }
})

test('isolation is structural: every owned table carries a not-null user_id', () => {
  for (const table of ['connections', 'tool_calls']) {
    const body = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`).exec(SQL)?.[1] ?? ''
    assert.match(body, /user_id UUID NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/, `${table} must own its rows`)
  }
  const states = /CREATE TABLE IF NOT EXISTS oauth_states \(([\s\S]*?)\n\);/.exec(SQL)?.[1] ?? ''
  assert.match(states, /user_id UUID NOT NULL REFERENCES users\(id\)/)
  assert.match(states, /consumed_at TIMESTAMPTZ/)
  assert.match(states, /code_verifier TEXT NOT NULL/)
})

test('the credential table stores an envelope, never a plaintext column', () => {
  const columns = tableColumns(SQL, 'connection_credentials')
  assert.deepEqual([...columns].sort(), ['connection_id', 'envelope', 'key_version', 'updated_at'])
  assert.ok(!SQL.toLowerCase().includes('password'))
  assert.ok(!SQL.toLowerCase().includes('access_token text'))
})

test('the migration is additive: nothing is dropped or truncated', () => {
  const statements = SQL.toUpperCase()
  for (const forbidden of ['DROP ', 'TRUNCATE ', 'DELETE FROM']) {
    assert.equal(statements.includes(forbidden), false, `${forbidden.trim()} must not appear in a migration`)
  }
})
