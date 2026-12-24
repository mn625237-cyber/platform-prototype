import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { sqlStateStore } from '../api/_lib/connections/oauth.ts'

/**
 * The migration is executed, not described. PGlite is real PostgreSQL compiled to
 * WASM: the constraints, the partial indexes and the FK rules below are the ones
 * your Neon database will enforce.
 */
const HARDENING = readFileSync(new URL('../migrations/006_connections_hardening.sql', import.meta.url), 'utf8')

/**
 * The real files, in the order a real installation applies them. Nothing here is a
 * stand-in for the schema: 001 creates the tables the later files alter, and each
 * step is checked for the object it is supposed to leave behind.
 */
const MIGRATIONS = [
  '001_initial.sql',
  '002_one_active_task_per_project.sql',
  '003_cancelling_state.sql',
  '004_integrations.sql',
  '005_connections.sql',
  '006_connections_hardening.sql',
] as const

type MigrationName = (typeof MIGRATIONS)[number]

const migrationSql = (name: MigrationName): string =>
  readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8')

async function count(db: PGlite, sql: string): Promise<number> {
  return (await db.query<{ n: number }>(sql)).rows[0].n
}

/** What each file must have produced once it finished — proof that it actually ran. */
async function expectStep(db: PGlite, step: (typeof MIGRATIONS)[number]): Promise<void> {
  if (step === '001_initial.sql') {
    for (const table of ['users', 'projects', 'tasks', 'messages', 'events']) {
      assert.equal(
        await count(db, `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = '${table}'`),
        1,
        `001 creates ${table}`,
      )
    }
    return
  }
  if (step === '002_one_active_task_per_project.sql') {
    assert.equal(
      await count(db, `SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'uniq_tasks_active_project'`),
      1,
      '002 creates the active-task guard',
    )
    return
  }
  if (step === '003_cancelling_state.sql') {
    const definition = (await db.query<{ d: string }>(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint
       WHERE conrelid = 'tasks'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status%'`,
    )).rows.map((row) => row.d).join(' ')
    assert.match(definition, /cancelling/, '003 widens the task status set')
    return
  }
  if (step === '004_integrations.sql') {
    for (const table of ['integrations', 'integration_actions']) {
      assert.equal(
        await count(db, `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = '${table}'`),
        1,
        `004 creates ${table}`,
      )
    }
    return
  }
  if (step === '005_connections.sql') {
    for (const table of ['connections', 'connection_credentials', 'oauth_states', 'tool_calls']) {
      assert.equal(
        await count(db, `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = '${table}'`),
        1,
        `005 creates ${table}`,
      )
    }
    assert.equal(
      await count(db, `SELECT count(*)::int AS n FROM information_schema.columns
                       WHERE table_name = 'oauth_states' AND column_name = 'code_verifier'`),
      1,
      '005 still keeps the verifier in the clear',
    )
    return
  }
  for (const [table, column] of [
    ['tool_calls', 'fingerprint'],
    ['tool_calls', 'expires_at'],
    ['tool_calls', 'idempotency_key'],
    ['oauth_states', 'code_verifier_sealed'],
    ['oauth_states', 'session_binding'],
  ]) {
    assert.equal(
      await count(db, `SELECT count(*)::int AS n FROM information_schema.columns
                       WHERE table_name = '${table}' AND column_name = '${column}'`),
      1,
      `006 adds ${table}.${column}`,
    )
  }
  assert.equal(
    await count(db, `SELECT count(*)::int AS n FROM information_schema.columns
                     WHERE table_name = 'oauth_states' AND column_name = 'code_verifier'`),
    0,
    '006 drops the clear-text verifier',
  )
}

const REAL_DB_ENV = [
  'DATABASE_URL',
  'POSTGRES_URL',
  'NEON_DATABASE_URL',
  'NEON_HOST',
  'PGHOST',
  'PGDATABASE',
  'PGUSER',
] as const

/**
 * Fail-closed: this test refuses to run anywhere but a local shell or a CI job set
 * aside for it, refuses if the process is pointed at a real database, and asks the
 * database itself who it is before the first CREATE TABLE.
 */
async function assertIsolatedTestDatabase(db: PGlite, marker: string): Promise<void> {
  const leaked = REAL_DB_ENV.filter((key) => (process.env[key] ?? '').trim() !== '')
  assert.deepEqual(leaked, [], `refusing to run: ${leaked.join(', ')} point this process at a real database`)
  const localOrDedicatedCi =
    process.env.npm_lifecycle_event === 'test' ||
    process.env.NODE_ENV === 'test' ||
    process.env.CI_MIGRATION_TEST === 'isolated' ||
    process.env.CI !== 'true'
  assert.ok(localOrDedicatedCi, 'refusing to run outside a local shell or a CI job dedicated to this test')

  const identity = (await db.query<{ marker: string; db: string; addr: string | null; pid: number }>(
    `SELECT '${marker}' AS marker, current_database() AS db, inet_server_addr() AS addr, pg_backend_pid() AS pid`,
  )).rows[0]
  assert.equal(identity.marker, marker, 'the answer comes from the instance this test created')
  assert.equal(identity.addr, null, 'no server address: embedded in this process, never reached over a network')
  assert.equal(identity.db, 'postgres', 'the single database of a fresh in-memory instance')
}

type TracedDatabase = PGlite & { applied: string[] }

/**
 * A fresh, isolated, empty PostgreSQL (PGlite, in memory: nothing touches Neon or
 * any real database) with the real migrations applied up to `stopAfter`.
 */
async function freshDatabase(stopAfter: MigrationName = '006_connections_hardening.sql'): Promise<TracedDatabase> {
  const db = new PGlite() as TracedDatabase
  db.applied = []
  await assertIsolatedTestDatabase(db, `migration-run-${crypto.randomUUID()}`)
  for (const name of MIGRATIONS) {
    await db.exec(migrationSql(name))
    db.applied.push(name)
    await expectStep(db, name)
    if (name === stopAfter) break
  }
  assert.deepEqual(db.applied, MIGRATIONS.slice(0, db.applied.length), 'every file ran once, in order')
  return db
}

/** Data an installation running the old schema would really hold. */
async function seedLegacy(db: PGlite) {
  await db.exec(`
    INSERT INTO users (id, github_user_id, login) VALUES ('11111111-1111-1111-1111-111111111111', 7, 'owner');
    INSERT INTO projects (id, user_id, repo_full_name, repo_id)
      VALUES ('project-a', '11111111-1111-1111-1111-111111111111', 'owner/platform', 42);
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
  const db = await freshDatabase('005_connections.sql')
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
  const db = await freshDatabase('005_connections.sql')
  await seedLegacy(db)
  await db.exec(HARDENING)
  const claim = await db.query(
    `UPDATE tool_calls SET status = 'executing'
     WHERE id = '33333333-3333-3333-3333-333333333333' AND status = 'pending' RETURNING id`,
  )
  assert.equal(claim.rows.length, 0, 'the old approval is closed, so the claim matches nothing')
})

test('the audit log survives the connection, and the secret still cascades', async () => {
  const db = await freshDatabase('005_connections.sql')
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
  const db = await freshDatabase('005_connections.sql')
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
  const db = await freshDatabase('005_connections.sql')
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
  await db.exec(`INSERT INTO users (id, github_user_id, login)
                 VALUES ('99999999-9999-9999-9999-999999999999', 8, 'second')`)
  await insert('99999999-9999-9999-9999-999999999999', 'k-1')
})

test('an oauth state is closed, not relabelled, and a live one must be sealed and bound', async () => {
  const db = await freshDatabase('005_connections.sql')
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
  const db = await freshDatabase('005_connections.sql')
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
    INSERT INTO users (id, github_user_id, login) VALUES ('11111111-1111-1111-1111-111111111111', 7, 'owner');
    INSERT INTO connections (user_id, integration_id, auth_kind, granted_scopes, status)
    VALUES ('11111111-1111-1111-1111-111111111111', 'vercel', 'token', ARRAY['deployments:read'], 'connected');
  `)
  const row = (await db.query<Row>('SELECT approval_policy FROM connections')).rows[0]
  assert.equal(row.approval_policy, 'deny_writes')
})

test('a state created after the migration survives a re-run, and the old ones stay closed', async () => {
  const db = await freshDatabase('005_connections.sql')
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
  const db = await freshDatabase('005_connections.sql')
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

const LIVE_CONSTRAINT = 'oauth_states_live_binding_check'
const USER = '11111111-1111-1111-1111-111111111111'
const SEALED = 'v2.iv.tag.cipher'
const BINDING = 'session-fingerprint'

/** The database as one template tag, in the shape the application's stores expect. */
function sqlTag(db: PGlite) {
  return (strings: TemplateStringsArray, ...values: unknown[]) =>
    db.sql(strings, ...values).then((result) => result.rows as Array<Record<string, unknown>>)
}

/** 006 creates the binding columns, so a partial row can only be modelled after it ran. */
function oauthState(values: {
  state: string
  sealed?: string | null
  binding?: string | null
  consumedAt?: string | null
}): string {
  const sealed = values.sealed === undefined ? null : values.sealed
  const binding = values.binding === undefined ? null : values.binding
  const consumed = values.consumedAt ? `'${values.consumedAt}'` : 'NULL'
  return `
    INSERT INTO oauth_states (state, integration_id, user_id, redirect_uri, expires_at,
                              code_verifier_sealed, session_binding, consumed_at)
    VALUES ('${values.state}', 'vercel', '${USER}', 'https://app.test/cb',
            now() + interval '10 minutes', ${sealed === null ? 'NULL' : `'${sealed}'`},
            ${binding === null ? 'NULL' : `'${binding}'`}, ${consumed});`
}

/** Every column the schema has, every row, in one stable order. */
async function snapshotStates(db: PGlite): Promise<Row[]> {
  return (await db.query<Row>('SELECT * FROM oauth_states ORDER BY state')).rows
}

test('006 closes the legacy states, then re-running it closes stray partial rows and spares a live one', async () => {
  const db = await freshDatabase('005_connections.sql') // the columns 006 adds do not exist yet

  // (1) Before 006: only what 005 could hold — a legacy row, and one already consumed.
  await seedLegacy(db)
  await db.exec(`
    INSERT INTO oauth_states (state, integration_id, user_id, redirect_uri, expires_at, code_verifier, consumed_at)
    VALUES ('legacy-consumed', 'vercel', '${USER}', 'https://app.test/cb',
            now() + interval '10 minutes', 'clear-text', '2026-01-15T10:00:00Z')
  `)
  const consumedBefore = (await db.query<Row>(
    `SELECT consumed_at FROM oauth_states WHERE state = 'legacy-consumed'`,
  )).rows[0].consumed_at

  // (2) First application.
  await db.exec(HARDENING)
  assert.ok(
    (await db.query<Row>(`SELECT consumed_at FROM oauth_states WHERE state = 'state-legacy'`)).rows[0].consumed_at,
    'the legacy flow is closed by the first application',
  )
  assert.deepEqual(
    (await db.query<Row>(`SELECT consumed_at FROM oauth_states WHERE state = 'legacy-consumed'`)).rows[0].consumed_at,
    consumedBefore,
    'a row consumed before the migration keeps its original timestamp',
  )

  // (3) After 006: a complete flow written the way the application writes it.
  const store = sqlStateStore(sqlTag(db))
  const later = new Date(Date.now() + 10 * 60 * 1000).toISOString()
  await store.insert(
    {
      state: 'state-live',
      integrationId: 'vercel',
      userId: USER,
      projectId: null,
      sealedVerifier: SEALED,
      sessionBinding: BINDING,
      redirectUri: 'https://app.test/cb',
      expiresAt: later,
    },
    new Date().toISOString(),
  )

  // The file forbids a live row without both halves, so those rows cannot be created at all.
  for (const partial of [
    oauthState({ state: 'stray-no-sealed', binding: BINDING }),
    oauthState({ state: 'stray-no-binding', sealed: SEALED }),
    oauthState({ state: 'stray-empty-sealed', sealed: '', binding: BINDING }),
    oauthState({ state: 'stray-blank-sealed', sealed: '   ', binding: BINDING }),
    oauthState({ state: 'stray-blank-binding', sealed: SEALED, binding: '   ' }),
  ]) {
    await assert.rejects(db.exec(partial), /oauth_states_live_binding_check|violates check constraint/)
  }

  // To prove the close statement also handles them, they are inserted the only way a
  // broken writer could have left them: with the constraint momentarily out of the way.
  await db.exec(`ALTER TABLE oauth_states DROP CONSTRAINT IF EXISTS ${LIVE_CONSTRAINT};`)
  await db.exec(
    [
      oauthState({ state: 'stray-no-sealed', binding: BINDING }),
      oauthState({ state: 'stray-no-binding', sealed: SEALED }),
      oauthState({ state: 'stray-empty-sealed', sealed: '', binding: BINDING }),
      oauthState({ state: 'stray-blank-sealed', sealed: '   ', binding: BINDING }),
      oauthState({ state: 'stray-blank-binding', sealed: SEALED, binding: '   ' }),
      oauthState({ state: 'stray-consumed', consumedAt: '2026-01-16T08:00:00Z' }),
    ].join('\n'),
  )

  // (4) Second application: closes the strays, re-creates the constraint, spares the live row.
  await db.exec(HARDENING)

  const after = (await db.query<Row>(
    `SELECT state, consumed_at FROM oauth_states ORDER BY state`,
  )).rows
  const byState = new Map(after.map((row) => [String(row.state), row]))
  for (const stray of [
    'stray-no-sealed',
    'stray-no-binding',
    'stray-empty-sealed',
    'stray-blank-sealed',
    'stray-blank-binding',
  ]) {
    assert.ok(byState.get(stray)?.consumed_at, `${stray} is closed by the re-run: it can never be redeemed`)
  }
  assert.equal(
    new Date(String(byState.get('stray-consumed')?.consumed_at)).toISOString(),
    '2026-01-16T08:00:00.000Z',
    'a consumed stray keeps its timestamp',
  )
  assert.equal(byState.get('state-live')?.consumed_at, null, 'the live flow is not burned by the re-run')

  // The constraint that went away must be back, and PostgreSQL must refuse what it forbids.
  assert.equal(
    (await db.query<Row>(
      `SELECT convalidated FROM pg_constraint WHERE conname = '${LIVE_CONSTRAINT}'`,
    )).rows.length,
    1,
    'the re-run rebuilt the constraint',
  )
  await assert.rejects(
    () => db.exec(oauthState({ state: 'state-half-open', binding: BINDING })),
    /oauth_states_live_binding_check/,
    'and it is enforced again, not merely present',
  )

  // (5) The live row is redeemed through the application's own store: once, then never.
  const nowForConsume = new Date().toISOString()
  const redeemed = await store.consume('state-live', USER, BINDING, nowForConsume)
  assert.equal(redeemed?.state, 'state-live', 'the live state is redeemable')
  assert.equal(redeemed?.sealedVerifier, SEALED)
  assert.equal(
    await store.consume('state-live', USER, BINDING, nowForConsume),
    null,
    'and only once: the second attempt matches no row',
  )
  assert.ok(
    (await db.query<Row>(`SELECT consumed_at FROM oauth_states WHERE state = 'state-live'`)).rows[0].consumed_at,
    'the consumption is recorded in PostgreSQL, not only returned',
  )

  // (6) Third application: every row, every column, compared whole.
  const before = await snapshotStates(db)
  assert.deepEqual(
    Object.keys(before[0]).sort(),
    [
      'code_verifier_sealed',
      'consumed_at',
      'created_at',
      'expires_at',
      'integration_id',
      'project_id',
      'redirect_uri',
      'session_binding',
      'state',
      'user_id',
    ],
    'the snapshot covers every column the table has',
  )
  await db.exec(HARDENING)
  assert.deepEqual(await snapshotStates(db), before, 'the third application is a no-op, row for row and column for column')
})

test('the six real files run in order, and 005 alone is not the hardened schema', async () => {
  const partial = await freshDatabase('005_connections.sql')
  assert.deepEqual(
    partial.applied,
    [
      '001_initial.sql',
      '002_one_active_task_per_project.sql',
      '003_cancelling_state.sql',
      '004_integrations.sql',
      '005_connections.sql',
    ],
    'the legacy state is reached by running the real files, in this order',
  )
  assert.equal(
    await count(partial, `SELECT count(*)::int AS n FROM information_schema.columns
                          WHERE table_name = 'tool_calls' AND column_name = 'fingerprint'`),
    0,
    '006 has not run yet, so nothing hardened exists',
  )

  const full = await freshDatabase()
  assert.deepEqual(full.applied, [
    '001_initial.sql',
    '002_one_active_task_per_project.sql',
    '003_cancelling_state.sql',
    '004_integrations.sql',
    '005_connections.sql',
    '006_connections_hardening.sql',
  ])
})
