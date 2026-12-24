import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const BASE = readFileSync(new URL('../migrations/005_connections.sql', import.meta.url), 'utf8')
const HARDENING = readFileSync(new URL('../migrations/006_connections_hardening.sql', import.meta.url), 'utf8')
const SQL = `${BASE}\n${HARDENING}`

function tableColumns(sql: string, table: string): Set<string> {
  const columns = new Set<string>()
  const created = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`).exec(sql)
  if (created) {
    for (const line of created[1].split('\n')) {
      const column = /^\s{2}([a-z_]+)\s+(UUID|TEXT|TIMESTAMPTZ|TIMESTAMPTZ\[\]|TEXT\[\]|SMALLINT|JSONB|BOOLEAN)/.exec(line)
      if (column) columns.add(column[1])
    }
  }
  const added = new RegExp(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ([a-z_]+)`, 'g')
  for (const match of sql.matchAll(added)) columns.add(match[1])
  return columns
}

test('the migrations declare every table the code writes to', () => {
  const code = readFileSync(new URL('../api/_lib/connections/sql-store.ts', import.meta.url), 'utf8')
  const used = [...code.matchAll(/(?:INSERT INTO|UPDATE|FROM|JOIN)\s+([a-z_]+)/g)].map((match) => match[1])
  const referenced = new Set(used.filter((name) => !['select', 'set', 'where'].includes(name)))
  for (const table of ['connections', 'connection_credentials', 'tool_calls']) {
    assert.ok(referenced.has(table), `the store no longer touches ${table}, or the test is stale`)
    assert.ok(tableColumns(SQL, table).size > 0, `${table} is missing from the migration`)
  }
})

test('every column the store inserts is declared in the migrations', () => {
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
  const statuses = [...types.matchAll(/'([a-z_]+)'/g)].map((match) => match[1])
  for (const status of ['disconnected', 'needs_authorization', 'connected', 'expired', 'error']) {
    assert.ok(SQL.includes(`'${status}'`), `the migration does not allow connection status ${status}`)
    assert.ok(statuses.includes(status), `the types no longer mention ${status}`)
  }
  // The hardening adds the two states a decision needs: claimed and timed out.
  for (const status of ['pending', 'executing', 'executed', 'rejected', 'failed', 'refused', 'expired']) {
    assert.ok(SQL.includes(`'${status}'`), `tool_calls does not allow ${status}`)
    assert.ok(statuses.includes(status), `the types no longer mention call status ${status}`)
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
})

test('the audit log survives a disconnect, and the secret does not', () => {
  assert.match(HARDENING, /ALTER TABLE tool_calls ALTER COLUMN connection_id DROP NOT NULL/)
  assert.match(HARDENING, /FOREIGN KEY \(connection_id\) REFERENCES connections\(id\) ON DELETE SET NULL/)
  assert.ok(!/tool_calls[\s\S]{0,200}ON DELETE CASCADE/.test(HARDENING), 'the audit rows must not cascade')
  // The credential belongs to the connection and dies with it: that cascade stays.
  const credentials = /CREATE TABLE IF NOT EXISTS connection_credentials \(([\s\S]*?)\n\);/.exec(SQL)?.[1] ?? ''
  assert.match(credentials, /ON DELETE CASCADE/)
  assert.match(HARDENING, /ADD COLUMN IF NOT EXISTS integration_id TEXT/)
})

test('an approval is bound to one operation and one deadline', () => {
  assert.match(HARDENING, /ADD COLUMN IF NOT EXISTS fingerprint TEXT/)
  assert.match(HARDENING, /ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ/)
  // History keeps NULL; a live row must be complete.
  assert.ok(!/ALTER COLUMN fingerprint SET NOT NULL/.test(HARDENING))
  assert.match(HARDENING, /tool_calls_live_binding_check/)
  assert.match(HARDENING, /status NOT IN \('pending', 'executing'\)/)
})

test('no legacy value is invented, and no legacy approval survives', () => {
  assert.ok(!/md5\(/i.test(HARDENING), 'a fingerprint is never fabricated')
  assert.ok(!/fingerprint\s*=\s*(md5|encode|\$\$)/i.test(HARDENING), 'no fingerprint is computed for history')
  assert.ok(!/SET[^;]*\bfingerprint\s*=/i.test(HARDENING), 'no update writes a fingerprint column')
  assert.match(HARDENING, /UPDATE tool_calls\s+SET status = 'expired',\s+error = 'approval_superseded_by_hardening'/)
  assert.match(HARDENING, /decided_by = 'migration:006'/)
  assert.match(HARDENING, /WHERE status = 'pending' AND fingerprint IS NULL/)
  // The status list must accept `expired` before the update that writes it.
  assert.ok(
    HARDENING.indexOf("CHECK (status IN ('pending', 'executing'") <
      HARDENING.indexOf("SET status = 'expired',"),
    'the constraint that allows `expired` must come first',
  )
})

test('an idempotency key is unique per user, so a retry cannot run twice', () => {
  assert.match(HARDENING, /CREATE UNIQUE INDEX IF NOT EXISTS tool_calls_idempotency_unique/)
  assert.match(HARDENING, /ON tool_calls \(user_id, idempotency_key\) WHERE idempotency_key IS NOT NULL/)
})

test('the oauth verifier is sealed and bound to a session, never stored in the clear', () => {
  assert.match(HARDENING, /ADD COLUMN IF NOT EXISTS code_verifier_sealed TEXT/)
  assert.match(HARDENING, /ADD COLUMN IF NOT EXISTS session_binding TEXT/)
  assert.match(HARDENING, /DROP COLUMN IF EXISTS code_verifier/)
  // Old flows are closed, not relabelled; live ones must be complete.
  assert.match(HARDENING, /UPDATE oauth_states\s+SET consumed_at = now\(\)\s+WHERE consumed_at IS NULL/)
  // Only states written before the binding existed are closed; a live one is left alone.
  assert.match(HARDENING, /WHERE consumed_at IS NULL/)
  // Empty is as dead as missing: both halves are compared after trimming.
  assert.match(HARDENING, /NULLIF\(btrim\(code_verifier_sealed\), ''\) IS NULL/)
  assert.match(HARDENING, /NULLIF\(btrim\(session_binding\), ''\) IS NULL/)
  // A consumed row is never rewritten: the update only looks at unconsumed ones.
  assert.ok(!/SET consumed_at = [^;]*WHERE[^;]*consumed_at IS NOT NULL/.test(HARDENING))
  assert.match(HARDENING, /SET consumed_at = now\(\),?\s*WHERE consumed_at IS NULL/)
  assert.match(HARDENING, /oauth_states_live_binding_check/)
})

test('writes are off by default at the data layer', () => {
  assert.match(BASE, /approval_policy TEXT NOT NULL DEFAULT 'deny_writes'/)
  assert.match(HARDENING, /ALTER COLUMN approval_policy SET DEFAULT 'deny_writes'/)
})

test('the migrations are additive: nothing drops user data', () => {
  for (const sql of [BASE, HARDENING]) {
    assert.ok(!/\bTRUNCATE\b/i.test(sql))
    assert.ok(!/DROP TABLE/i.test(sql))
    assert.ok(!/DELETE FROM/i.test(sql))
  }
})
