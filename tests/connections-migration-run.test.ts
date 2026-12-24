import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'

/**
 * The migration is executed, not described. PGlite is real PostgreSQL compiled to
 * WASM: the constraints, the partial indexes and the FK rules below are the ones
 * your Neon database will enforce.
 */
const BASE = readFileSync(new URL('../migrations/005_connections.sql', import.meta.url), 'utf8')
const HARDENING = readFileSync(new URL('../migrations/006_connections_hardening.sql', import.meta.url), 'utf8')

const FOUNDATION = `
CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), github_user_id BIGINT UNIQUE);
CREATE TABLE projects (id TEXT PRIMARY KEY);
`

type Row = Record<string, unknown>

async function freshDatabase() {
  const db = new PGlite()
  await db.exec(FOUNDATION)
  await db.exec(BASE)
  return db
}

/** Data an installation running the old schema would really hold. */
async function seedLegacy(db: PGlite) {
  await db.exec(`
    INSERT INTO users (id, github_user_id) VALUES ('11111111-1111-1111-1111-111111111111', 7);
    INSERT INTO projects (id) VALUES ('project-a');
    INSERT INTO connections (id, user_id, project_id, integration_id, label, status, auth_kind,
                              granted_scopes, approval_policy, account_label)
      VALUES ('22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111',
              'project-a', 'vercel', 'فيرسل', 'connected', 'token',
              ARRAY['deployments:read', 'deployments:cancel'], 'auto_read', 'owner');

    INSERT INTO tool_calls (id, connection_id, user_id, project_id, tool, scope, risk, status, actor, args, result,
                            error, decided_by, created_at, decided_at, executed_at)
      SELECT '33333333-3333-3333-3333-333333333333', '22222222-2222-2222-2222-222222222222',
             '11111111-1111-1111-1111-111111111111', 'project-a', 'vercel.deployment.cancel',
             'deployments:cancel', 'write', 'pending', 'agent', '{"deployment":"dpl_old"}', NULL,
             NULL, NULL, now(), NULL, NULL;

    INSERT INTO tool_calls (id, connection_id, user_id, project_id, tool, scope, risk, status, actor, args, result,
                            error, decided_by, created_at, decided_at, executed_at)
      SELECT '44444444-4444-4444-4444-444444444444', '22222222-2222-2222-2222-222222222222',
             '11111111-1111-1111-1111-111111111111', 'project-a', 'vercel.projects.list',
             'deployments:read', 'read', 'executed', 'user', '{}', '{"projects":[]}',
             NULL, NULL, now(), NULL, now();

    INSERT INTO tool_calls (id, connection_id, user_id, project_id, tool, scope, risk, status, actor, args, result,
                            error, decided_by, created_at, decided_at, executed_at)
      SELECT '55555555-5555-5555-5555-555555555555', '22222222-2222-2222-2222-222222222222',
             '11111111-1111-1111-1111-111111111111', 'project-a', 'vercel.deployment.cancel',
             'deployments:cancel', 'write', 'rejected', 'agent', '{"deployment":"dpl_2"}', NULL,
             'rejected', 'owner', now(), now(), NULL;

    INSERT INTO oauth_states (state, integration_id, user_id, project_id, code_verifier, redirect_uri, expires_at)
      VALUES ('state-legacy', 'vercel', '11111111-1111-1111-1111-111111111111', NULL,
              'legacy-verifier-in-the-clear', 'https://app.test/api/oauth/vercel/callback',
              now() + interval '10 minutes');
  `)
}

test('the hardening runs on the old schema and leaves no invented value', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)

  const rows = (await db.query<Row>(`SELECT id, status, error, decided_by, fingerprint, expires_at,
                                            integration_id, connection_id
                                     FROM tool_calls ORDER BY id`)).rows
  const pending = rows.find((row) => row.id === '33333333-3333-3333-3333-333333333333')!
  assert.equal(pending.status, 'expired', 'an approval without a fingerprint cannot stay open')
  assert.equal(pending.error, 'approval_superseded_by_hardening')
  assert.equal(pending.decided_by, 'migration:006')
  assert.equal(pending.fingerprint, null, 'no fingerprint is invented for history')

  const executed = rows.find((row) => row.id === '44444444-4444-4444-4444-444444444444')!
  assert.equal(executed.status, 'executed', 'history is not rewritten')
  assert.equal(executed.fingerprint, null)
  assert.equal(executed.integration_id, 'vercel', 'the provider is copied from the connection')

  const invented = (await db.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM tool_calls WHERE fingerprint IS NOT NULL',
  )).rows[0]
  assert.equal(invented.count, 0, 'nothing is back-filled with a placeholder fingerprint')
})

test('a legacy approval can no longer be approved, and the row still reads', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)
  const claim = await db.query(
    `UPDATE tool_calls SET status = 'executing'
     WHERE id = '33333333-3333-3333-3333-333333333333' AND status = 'pending' RETURNING id`,
  )
  assert.equal(claim.rows.length, 0, 'the old approval is closed, so the claim matches nothing')
})

test('the audit log survives the connection, and the secret still cascades', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)
  await db.exec(`INSERT INTO connection_credentials (connection_id, envelope, key_version)
                 VALUES ('22222222-2222-2222-2222-222222222222', 'v2.x.y.z', 2)`)
  await db.exec(`DELETE FROM connections WHERE id = '22222222-2222-2222-2222-222222222222'`)

  const calls = (await db.query<Row>('SELECT connection_id, integration_id FROM tool_calls')).rows
  assert.equal(calls.length, 3)
  assert.ok(calls.every((row) => row.connection_id === null), 'the history is detached, not deleted')
  assert.ok(calls.every((row) => row.integration_id === 'vercel'))
  const credentials = (await db.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM connection_credentials',
  )).rows[0]
  assert.equal(credentials.count, 0, 'the credential dies with the connection')
})

test('a new live row cannot exist without a fingerprint, a deadline and a real provider', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)
  const insert = (status: string, fingerprint: string | null, expires: string | null) =>
    db.query(
      `INSERT INTO tool_calls (connection_id, integration_id, user_id, tool, scope, risk, status, actor, args,
                               fingerprint, expires_at, created_at)
       VALUES ('22222222-2222-2222-2222-222222222222', 'vercel', '11111111-1111-1111-1111-111111111111',
               'vercel.deployment.cancel', 'deployments:cancel', 'write', $1, 'agent', '{}', $2, $3, now())`,
      [status, fingerprint, expires],
    )
  await assert.rejects(() => insert('pending', null, null), /live_binding_check/)
  await assert.rejects(() => insert('executing', 'abc', null), /live_binding_check/)
  await assert.rejects(() => insert('pending', 'abc', null), /live_binding_check/)
  await insert('pending', 'abc', '2030-01-01T00:00:00Z')
  await insert('executed', null, null)
})

test('an idempotency key is unique per user, and only per user', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)
  const insert = (userId: string, key: string | null) =>
    db.query(
      `INSERT INTO tool_calls (connection_id, integration_id, user_id, tool, scope, risk, status, actor, args,
                               fingerprint, idempotency_key, created_at)
       VALUES ('22222222-2222-2222-2222-222222222222', 'vercel', $1, 'vercel.projects.list',
               'deployments:read', 'read', 'executed', 'user', '{}', 'f', $2, now())`,
      [userId, key],
    )
  await insert('11111111-1111-1111-1111-111111111111', 'k-1')
  await assert.rejects(() => insert('11111111-1111-1111-1111-111111111111', 'k-1'), /idempotency_unique/)
  await insert('11111111-1111-1111-1111-111111111111', 'k-2')
  await insert('11111111-1111-1111-1111-111111111111', null)
  await insert('11111111-1111-1111-1111-111111111111', null)
  await db.exec(`INSERT INTO users (id, github_user_id) VALUES ('99999999-9999-9999-9999-999999999999', 8)`)
  await insert('99999999-9999-9999-9999-999999999999', 'k-1')
})

test('an oauth state is closed, not relabelled, and a live one must be sealed and bound', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)
  const columns = (await db.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'oauth_states'`,
  )).rows.map((row) => row.column_name)
  assert.ok(!columns.includes('code_verifier'), 'the clear-text column is gone')

  const legacy = (await db.query<Row>(`SELECT consumed_at, code_verifier_sealed FROM oauth_states`)).rows[0]
  assert.ok(legacy.consumed_at, 'the old state is closed rather than given a fabricated binding')
  assert.equal(legacy.code_verifier_sealed, null)
  const redeem = await db.query(
    `UPDATE oauth_states SET consumed_at = now()
     WHERE state = 'state-legacy' AND consumed_at IS NULL RETURNING state`,
  )
  assert.equal(redeem.rows.length, 0, 'no old flow can be completed after the migration')

  await assert.rejects(
    () =>
      db.query(
        `INSERT INTO oauth_states (state, integration_id, user_id, redirect_uri, expires_at)
         VALUES ('state-new', 'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb', now())`,
      ),
    /oauth_states_live_binding_check/,
  )
  await db.query(
    `INSERT INTO oauth_states (state, integration_id, user_id, redirect_uri, expires_at,
                               code_verifier_sealed, session_binding)
     VALUES ('state-new', 'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb', now(),
             'v2.a.b.c', 'binding')`,
  )
})

test('re-running the migration changes nothing', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)
  const snapshot = async () => ({
    calls: (await db.query<Row>(`SELECT id, status, error, decided_by, fingerprint, integration_id
                                 FROM tool_calls ORDER BY id`)).rows,
    states: (await db.query<Row>(`SELECT state, consumed_at, code_verifier_sealed FROM oauth_states`)).rows,
    policy: (await db.query<Row>(`SELECT approval_policy FROM connections`)).rows,
  })
  const before = await snapshot()
  await db.exec(HARDENING)
  await db.exec(HARDENING)
  assert.deepEqual(await snapshot(), before, 'a second and third application are no-ops')
})

test('a new connection defaults to deny_writes', async () => {
  const db = await freshDatabase()
  await db.exec(HARDENING)
  await db.exec(`
    INSERT INTO users (id, github_user_id) VALUES ('11111111-1111-1111-1111-111111111111', 7);
    INSERT INTO connections (user_id, integration_id, auth_kind, granted_scopes, status)
    VALUES ('11111111-1111-1111-1111-111111111111', 'vercel', 'token', ARRAY['deployments:read'], 'connected');
  `)
  const row = (await db.query<Row>('SELECT approval_policy FROM connections')).rows[0]
  assert.equal(row.approval_policy, 'deny_writes')
})

test('a state created after the migration survives a re-run, and the old ones stay closed', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)

  // A flow started by the new code, after the migration ran: sealed and session-bound.
  await db.query(
    `INSERT INTO oauth_states (state, integration_id, user_id, redirect_uri, expires_at,
                               code_verifier_sealed, session_binding)
     VALUES ('state-after-006', 'vercel', '11111111-1111-1111-1111-111111111111',
             'https://app.test/api/oauth/vercel/callback', now() + interval '10 minutes',
             'v2.iv.tag.cipher', 'session-fingerprint-abc')`,
  )

  await db.exec(HARDENING) // second application, now with a live row present
  await db.exec(HARDENING) // third

  const fresh = (await db.query<Row>(
    `SELECT consumed_at, code_verifier_sealed, session_binding FROM oauth_states WHERE state = 'state-after-006'`,
  )).rows[0]
  assert.equal(fresh.consumed_at, null, 'a live flow must not be burned by re-applying the migration')
  assert.equal(fresh.code_verifier_sealed, 'v2.iv.tag.cipher')
  assert.equal(fresh.session_binding, 'session-fingerprint-abc')

  // And it is still redeemable exactly the way the application redeems it.
  const redeemed = await db.query<Row>(
    `UPDATE oauth_states SET consumed_at = now()
     WHERE state = 'state-after-006' AND user_id = '11111111-1111-1111-1111-111111111111'
       AND session_binding = 'session-fingerprint-abc'
       AND consumed_at IS NULL AND expires_at > now()
     RETURNING state`,
  )
  assert.equal(redeemed.rows.length, 1, 'the new state is valid, so the migration preserved it')

  const legacy = (await db.query<Row>(`SELECT consumed_at FROM oauth_states WHERE state = 'state-legacy'`)).rows[0]
  assert.ok(legacy.consumed_at, 'the legacy flow is still closed after two more applications')
})

test('re-applying with a live state present changes nothing else', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)
  await db.exec(HARDENING)
  await db.query(
    `INSERT INTO oauth_states (state, integration_id, user_id, redirect_uri, expires_at,
                               code_verifier_sealed, session_binding)
     VALUES ('state-live', 'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb',
             now() + interval '10 minutes', 'sealed', 'binding')`,
  )
  const snapshot = async () => ({
    states: (await db.query<Row>(
      `SELECT state, consumed_at, code_verifier_sealed, session_binding FROM oauth_states ORDER BY state`,
    )).rows,
    calls: (await db.query<Row>(`SELECT id, status, error FROM tool_calls ORDER BY id`)).rows,
  })
  await db.exec(HARDENING)
  const before = await snapshot()
  await db.exec(HARDENING)
  assert.deepEqual(await snapshot(), before)
})

// The file is split exactly where the binding columns exist, so that rows missing
// one half can be modelled. The statements, their order and their text are the
// migration's own; only fixture inserts are interleaved.
const SPLIT_AT = '-- Close only the states that predate the binding'
const HARDENING_BEFORE_CLOSE = HARDENING.slice(0, HARDENING.indexOf(SPLIT_AT))
const HARDENING_REST = HARDENING.slice(HARDENING.indexOf(SPLIT_AT))

test('legacy states of every shape are closed, a consumed one is untouched, and a live one is not burned', async () => {
  const db = await freshDatabase()
  await seedLegacy(db)

  await db.exec(HARDENING_BEFORE_CLOSE) // adds the binding columns, nothing else matters here
  await db.exec(`
    INSERT INTO oauth_states (state, integration_id, user_id, redirect_uri, expires_at,
                              code_verifier, code_verifier_sealed, session_binding)
      VALUES
        ('legacy-no-sealed',  'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb',
         now() + interval '10 minutes', 'clear-text', NULL, 'binding-only'),
        ('legacy-no-binding', 'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb',
         now() + interval '10 minutes', 'clear-text', 'sealed-only', NULL),
        ('legacy-empty-sealed', 'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb',
         now() + interval '10 minutes', 'clear-text', '', 'binding-only'),
        ('legacy-empty-binding', 'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb',
         now() + interval '10 minutes', 'clear-text', 'sealed-only', '   '),
        ('legacy-consumed', 'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb',
         now() + interval '10 minutes', 'clear-text', NULL, NULL);
    UPDATE oauth_states SET consumed_at = '2026-01-15T10:00:00Z' WHERE state = 'legacy-consumed';
  `)

  const consumedBefore = (await db.query<Row>(
    `SELECT consumed_at FROM oauth_states WHERE state = 'legacy-consumed'`,
  )).rows[0].consumed_at

  await db.exec(HARDENING_REST) // the real close statement, twice to prove it settles
  await db.exec(HARDENING_REST)

  const rows = (await db.query<Row>(
    `SELECT state, consumed_at, code_verifier_sealed, session_binding FROM oauth_states ORDER BY state`,
  )).rows
  const byState = new Map(rows.map((row) => [String(row.state), row]))
  for (const state of [
    'state-legacy',
    'legacy-no-sealed',
    'legacy-no-binding',
    'legacy-empty-sealed',
    'legacy-empty-binding',
  ]) {
    assert.ok(byState.get(state)?.consumed_at, `${state} must be closed: it cannot be redeemed`)
  }
  assert.deepEqual(
    byState.get('legacy-consumed')?.consumed_at,
    consumedBefore,
    'a row that was already consumed keeps its original timestamp',
  )

  // The new code starts its own flow after the migration.
  await db.query(
    `INSERT INTO oauth_states (state, integration_id, user_id, redirect_uri, expires_at,
                               code_verifier_sealed, session_binding)
     VALUES ('state-live', 'vercel', '11111111-1111-1111-1111-111111111111', 'https://app.test/cb',
             now() + interval '10 minutes', 'v2.iv.tag.cipher', 'session-fingerprint')`,
  )
  await db.exec(HARDENING)

  assert.equal(
    (await db.query<Row>(`SELECT consumed_at FROM oauth_states WHERE state = 'state-live'`)).rows[0].consumed_at,
    null,
    're-applying the migration must not consume a live flow',
  )

  // Exactly one redemption, in the shape the application uses.
  const redeem = () =>
    db.query<Row>(
      `UPDATE oauth_states SET consumed_at = now()
       WHERE state = 'state-live' AND user_id = '11111111-1111-1111-1111-111111111111'
         AND session_binding = 'session-fingerprint' AND consumed_at IS NULL AND expires_at > now()
       RETURNING state`,
    )
  assert.equal((await redeem()).rows.length, 1, 'the live state is redeemable once')
  assert.equal((await redeem()).rows.length, 0, 'and only once')

  // A third application must change nothing at all.
  const snapshot = async () =>
    (await db.query<Row>(
      `SELECT state, consumed_at, code_verifier_sealed, session_binding FROM oauth_states ORDER BY state`,
    )).rows
  const before = await snapshot()
  await db.exec(HARDENING)
  assert.deepEqual(await snapshot(), before, 'the third application is a no-op, row for row')
})
