import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { Client } from 'pg'
import { sqlStateStore } from '../api/_lib/connections/oauth.ts'

/**
 * The migration is executed, not described, and it is executed on a PostgreSQL
 * server: a real postmaster started for this file alone, on a unix socket, in a
 * throwaway cluster under the system temp directory. Constraints, partial indexes
 * and foreign keys behave here exactly as they will on the real database.
 *
 * The server binaries come from the `embedded-postgres` dev dependency, pinned to the
 * PostgreSQL major the deployed Neon database runs (18), or from `MIGRATION_TEST_PG_BIN`
 * when one points at another installation — which must then also be 18. If neither is
 * present, or the version is wrong, the file fails loudly: a skipped migration test
 * proves nothing, and neither does one on a different server version.
 */
/** Neon runs PostgreSQL 18; a test on another major proves the wrong thing. */
const EXPECTED_PG_MAJOR = 18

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

async function count(db: Database, sql: string): Promise<number> {
  return (await db.query<{ n: number }>(sql)).rows[0].n
}

/** What each file must have produced once it finished — proof that it actually ran. */
async function expectStep(db: Database, step: (typeof MIGRATIONS)[number]): Promise<void> {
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

export type Database = {
  name: string
  applied: MigrationName[]
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>
  exec(sql: string): Promise<void>
  close(): Promise<void>
}

type Cluster = { bin: string; dataDir: string; socketDir: string; port: number; server: ChildProcess; admin: Client }

let cluster: Cluster
/** The postmaster as soon as it exists, so a failed assertion can never leak it. */
let startedServer: ChildProcess | null = null
const opened: Client[] = []
let databaseCounter = 0

/** Where the postmaster, initdb and the client libraries live — or a refusal. */
function serverLayout(): { bin: string; lib: string } {
  const override = (process.env.MIGRATION_TEST_PG_BIN ?? '').trim()
  if (override) return { bin: override, lib: path.dirname(path.dirname(override)) + '/lib' }
  const packages = path.resolve(process.cwd(), 'node_modules/@embedded-postgres')
  const candidates = existsSync(packages) ? readdirSync(packages).sort() : []
  for (const candidate of candidates) {
    const bin = path.join(packages, candidate, 'native/bin')
    if (existsSync(path.join(bin, 'initdb')) && existsSync(path.join(bin, 'postgres'))) {
      return { bin, lib: path.join(packages, candidate, 'native/lib') }
    }
  }
  throw new Error(
    'no PostgreSQL server binaries found: run `npm install` so the `embedded-postgres` dev dependency is present, ' +
      'or set MIGRATION_TEST_PG_BIN to a directory holding initdb and postgres. This test does not skip.',
  )
}

/**
 * The bundled binaries reference libpq by soname, and the package ships the versioned
 * file only. A temporary directory of links gives the loader what it asks for without
 * touching the installation.
 */
function hydrateLibraries(libDir: string): string {
  const target = mkdtempSync(path.join(tmpdir(), 'pg-mig-libs-'))
  for (const name of readdirSync(libDir)) {
    if (!name.includes('.so')) continue
    const source = path.join(libDir, name)
    linkInto(source, path.join(target, name))
    const versioned = /^(.+\.so)\.(\d+)(?:\.\d+)+$/.exec(name)
    if (versioned) linkInto(source, path.join(target, `${versioned[1]}.${versioned[2]}`))
  }
  return target
}

/**
 * The package sometimes ships the soname as a real link already, and one library can
 * answer two names: an existing target is the same answer, not a failure.
 */
function linkInto(source: string, target: string): void {
  try {
    symlinkSync(source, target)
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error
  }
}

function run(bin: string, args: string[], libDir: string) {
  return spawnSync(bin, args, { encoding: 'utf8', env: { ...process.env, LD_LIBRARY_PATH: libDir, DYLD_LIBRARY_PATH: libDir } })
}

/**
 * Fail-closed, in three layers: the process must not be pointed at a real database,
 * it must run where this test is expected to run, and the server it reaches must be
 * the cluster this file just created — checked against the server itself.
 */
function refuseRealDatabase(): void {
  const leaked = REAL_DB_ENV.filter((key) => (process.env[key] ?? '').trim() !== '')
  assert.deepEqual(leaked, [], `refusing to run: ${leaked.join(', ')} point this process at a real database`)

  // No inference about "looks local": the runner says which of the two places it is.
  const declared = (process.env.PG_TEST_ENV ?? '').trim()
  assert.ok(
    declared === 'local' || declared === 'isolated-ci',
    `refusing to run: PG_TEST_ENV is "${declared}". Set it to "local" on a workstation or ` +
      '"isolated-ci" in a CI job dedicated to this test; this file starts a database server and will not guess.',
  )
}

async function assertIsolatedCluster(admin: Client, expectedDataDir: string): Promise<void> {
  const identity = (
    await admin.query<{ version: string; data_directory: string; listen_addresses: string; addr: string | null; started: string }>(
      `SELECT version() AS version,
              current_setting('data_directory') AS data_directory,
              current_setting('listen_addresses') AS listen_addresses,
              inet_server_addr() AS addr,
              pg_postmaster_start_time()::text AS started`,
    )
  ).rows[0]
  assert.equal(identity.data_directory, expectedDataDir, 'the server is the cluster this test created, not another one')
  assert.equal(identity.listen_addresses, '', 'the server listens on a unix socket only: nothing answers over a network')
  assert.equal(identity.addr, null, 'and this session arrived over that socket')
  assert.doesNotMatch(identity.version, /PGlite/i, 'a real postmaster answered, not an embedded stand-in')
  const version = /^PostgreSQL (\d+)(?:\.(\d+))?/.exec(identity.version)
  assert.ok(version, `the answer names the server and its version: ${identity.version}`)
  assert.equal(
    Number(version[1]),
    EXPECTED_PG_MAJOR,
    `the test server must be PostgreSQL ${EXPECTED_PG_MAJOR}, the major the deployed database runs; this one is ${version[1]}`,
  )
  const startedAt = Date.parse(identity.started)
  assert.ok(Date.now() - startedAt < 5 * 60 * 1000, 'the postmaster started for this run')
}

before(async () => {
  refuseRealDatabase()
  const layout = serverLayout()
  const libDir = hydrateLibraries(layout.lib)
  const base = mkdtempSync(path.join(tmpdir(), 'pg-mig-cluster-'))
  const dataDir = path.join(base, 'data')
  const socketDir = path.join(base, 'socket')
  spawnSync('mkdir', ['-p', socketDir])
  const port = 54329
  const libEnv = { ...process.env, LD_LIBRARY_PATH: libDir, DYLD_LIBRARY_PATH: libDir }

  const init = run(path.join(layout.bin, 'initdb'), ['-D', dataDir, '-U', 'postgres', '-A', 'trust', '--encoding=UTF8', '--no-sync'], libDir)
  assert.equal(init.status, 0, `initdb failed: ${init.error?.message ?? init.stderr ?? 'no output'}`)

  const server = spawn(path.join(layout.bin, 'postgres'), ['-D', dataDir, '-k', socketDir, '-h', '', '-p', String(port), '-c', 'fsync=off'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: libEnv,
  })
  startedServer = server
  let lastError = ''
  const deadline = Date.now() + 30_000
  let admin: Client | null = null
  while (!admin && Date.now() < deadline) {
    const candidate = new Client({ host: socketDir, port, database: 'postgres', user: 'postgres' })
    try {
      await candidate.connect()
      admin = candidate
    } catch (error) {
      lastError = String(error)
      await candidate.end().catch(() => {})
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  assert.ok(admin, `the test postmaster never accepted a connection: ${lastError}`)
  await assertIsolatedCluster(admin, dataDir)
  cluster = { bin: layout.bin, dataDir, socketDir, port, server, admin }
})

after(async () => {
  for (const client of opened) await client.end().catch(() => {})
  if (cluster?.admin) await cluster.admin.end().catch(() => {})
  const server = cluster?.server ?? startedServer
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve))
    server.kill('SIGINT')
    await exited
  }
  if (cluster?.dataDir) rmSync(path.dirname(cluster.dataDir), { recursive: true, force: true })
})

/** A fresh, isolated, empty database inside that cluster, with the real files applied. */
async function freshDatabase(stopAfter: MigrationName = '006_connections_hardening.sql'): Promise<Database> {
  databaseCounter += 1
  const name = `migration_test_${process.pid}_${databaseCounter}`
  await cluster.admin.query(`CREATE DATABASE "${name}"`)
  const client = new Client({ host: cluster.socketDir, port: cluster.port, database: name, user: 'postgres' })
  await client.connect()
  opened.push(client)

  const db: Database = {
    name,
    applied: [],
    query: (sql, values) => client.query(sql, values as unknown[]) as Promise<{ rows: Row[] }>,
    exec: async (sql) => {
      await client.query(sql)
    },
    close: async () => {
      await client.end()
    },
  }
  for (const migration of MIGRATIONS) {
    await db.exec(migrationSql(migration))
    db.applied.push(migration)
    await expectStep(db, migration)
    if (migration === stopAfter) break
  }
  assert.deepEqual(db.applied, MIGRATIONS.slice(0, db.applied.length), 'every file ran once, in order')
  return db
}

/** Data an installation running the old schema would really hold. */
async function seedLegacy(db: Database) {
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
function sqlTag(db: Database) {
  return (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = ''
    strings.forEach((part, index) => {
      text += part
      if (index < values.length) text += `$${index + 1}`
    })
    return db.query<Record<string, unknown>>(text, values).then((result) => result.rows)
  }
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

/** The columns the catalog says the table has, in the order it declares them. */
async function columnsOf(db: Database, table: string): Promise<string[]> {
  const rows = (await db.query<{ column: string }>(
    `SELECT column_name AS column FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = '${table}'
      ORDER BY ordinal_position`,
  )).rows
  return rows.map((row) => String(row.column))
}

/** Every column the schema has, every row, in one stable order. */
async function snapshotStates(db: Database): Promise<Row[]> {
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

  // (6) Third application: every row and every column, with the column list taken
  // from the catalog rather than written by hand — no column can be left out.
  const before = await snapshotStates(db)
  const tableColumns = await columnsOf(db, 'oauth_states')
  assert.deepEqual(
    Object.keys(before[0]),
    tableColumns,
    'the snapshot carries every column the catalog lists, in the order the table declares them',
  )
  for (const required of ['state', 'consumed_at', 'code_verifier_sealed', 'session_binding', 'expires_at']) {
    assert.ok(tableColumns.includes(required), `the catalog proves oauth_states has ${required}`)
  }
  for (const elsewhere of ['fingerprint', 'idempotency_key']) {
    assert.equal(tableColumns.includes(elsewhere), false, `oauth_states has no ${elsewhere}; that column belongs to tool_calls`)
  }
  const callColumns = await columnsOf(db, 'tool_calls')
  for (const addedBy006 of ['fingerprint', 'expires_at', 'idempotency_key']) {
    assert.ok(callColumns.includes(addedBy006), `the catalog proves tool_calls has ${addedBy006}`)
  }
  assert.equal(
    before.length,
    9,
    'every seeded row is in the snapshot: two legacy, one live, five strays, one consumed stray',
  )

  await db.exec(HARDENING)
  assert.deepEqual(
    await snapshotStates(db),
    before,
    'the third application is a no-op, row for row and column for column',
  )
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
