import type {
  CallStatus,
  Connection,
  ConnectionPatch,
  ConnectionsStore,
  NewCall,
  NewConnection,
  SqlLike,
  ToolCall,
} from './types.js'

type Row = Record<string, unknown>

function toConnection(row: Row): Connection {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    projectId: (row.project_id as string | null) ?? null,
    integrationId: String(row.integration_id),
    label: (row.label as string | null) ?? null,
    status: row.status as Connection['status'],
    authKind: row.auth_kind as Connection['authKind'],
    grantedScopes: (row.granted_scopes as string[] | null) ?? [],
    approvalPolicy: row.approval_policy as Connection['approvalPolicy'],
    accountLabel: (row.account_label as string | null) ?? null,
    lastError: (row.last_error as string | null) ?? null,
    lastProbeAt: row.last_probe_at ? String(row.last_probe_at) : null,
    hasCredential: Boolean(row.has_credential),
    updatedAt: String(row.updated_at),
  }
}

function toCall(row: Row): ToolCall {
  return {
    id: String(row.id),
    connectionId: row.connection_id ? String(row.connection_id) : null,
    integrationId: String(row.integration_id),
    userId: String(row.user_id),
    projectId: (row.project_id as string | null) ?? null,
    tool: String(row.tool),
    scope: String(row.scope),
    risk: row.risk as ToolCall['risk'],
    status: row.status as CallStatus,
    actor: String(row.actor),
    args: row.args ?? null,
    result: row.result ?? null,
    error: (row.error as string | null) ?? null,
    fingerprint: row.fingerprint ? String(row.fingerprint) : '',
    idempotencyKey: (row.idempotency_key as string | null) ?? null,
    decidedBy: (row.decided_by as string | null) ?? null,
    createdAt: String(row.created_at),
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    decidedAt: row.decided_at ? String(row.decided_at) : null,
    executedAt: row.executed_at ? String(row.executed_at) : null,
  }
}

/** Every statement carries `user_id` in its predicate: isolation is not a filter the caller may omit. */
export function sqlConnectionsStore(sql: SqlLike): ConnectionsStore {
  return {
    async list(userId, projectId) {
      const rows = (await sql`
        SELECT c.id, c.user_id, c.project_id, c.integration_id, c.label, c.status, c.auth_kind,
               c.granted_scopes, c.approval_policy, c.account_label, c.last_error, c.last_probe_at, c.updated_at,
               (k.connection_id IS NOT NULL) AS has_credential
        FROM connections c LEFT JOIN connection_credentials k ON k.connection_id = c.id
        WHERE c.user_id = ${userId}
          AND (${projectId}::text IS NULL OR c.project_id = ${projectId}::text)
        ORDER BY c.integration_id, c.created_at
      `) as Row[]
      return rows.map(toConnection)
    },
    async get(id, userId) {
      const rows = (await sql`
        SELECT c.id, c.user_id, c.project_id, c.integration_id, c.label, c.status, c.auth_kind,
               c.granted_scopes, c.approval_policy, c.account_label, c.last_error, c.last_probe_at, c.updated_at,
               (k.connection_id IS NOT NULL) AS has_credential
        FROM connections c LEFT JOIN connection_credentials k ON k.connection_id = c.id
        WHERE c.id = ${id} AND c.user_id = ${userId}
      `) as Row[]
      return rows[0] ? toConnection(rows[0]) : null
    },
    async findByProvider(userId, integrationId, projectId) {
      const rows = (await sql`
        SELECT c.id, c.user_id, c.project_id, c.integration_id, c.label, c.status, c.auth_kind,
               c.granted_scopes, c.approval_policy, c.account_label, c.last_error, c.last_probe_at, c.updated_at,
               (k.connection_id IS NOT NULL) AS has_credential
        FROM connections c LEFT JOIN connection_credentials k ON k.connection_id = c.id
        WHERE c.user_id = ${userId} AND c.integration_id = ${integrationId}
          AND COALESCE(c.project_id, '') = ${projectId ?? ''}
      `) as Row[]
      return rows[0] ? toConnection(rows[0]) : null
    },
    async upsert(input: NewConnection) {
      const rows = (await sql`
        INSERT INTO connections (user_id, project_id, integration_id, label, status, auth_kind, granted_scopes, account_label, approval_policy, updated_at)
        VALUES (${input.userId}, ${input.projectId}, ${input.integrationId}, ${input.label}, ${input.status},
                ${input.authKind}, ${input.grantedScopes}, ${input.accountLabel}, ${input.approvalPolicy}, ${input.now})
        ON CONFLICT (user_id, integration_id, COALESCE(project_id, '')) DO UPDATE SET
          label = EXCLUDED.label,
          status = EXCLUDED.status,
          auth_kind = EXCLUDED.auth_kind,
          granted_scopes = EXCLUDED.granted_scopes,
          account_label = EXCLUDED.account_label,
          approval_policy = EXCLUDED.approval_policy,
          last_error = NULL,
          updated_at = EXCLUDED.updated_at
        RETURNING id, user_id, project_id, integration_id, label, status, auth_kind, granted_scopes,
                  approval_policy, account_label, last_error, last_probe_at, updated_at
      `) as Row[]
      const row = rows[0]
      const connection = toConnection(row)
      return { ...connection, hasCredential: false }
    },
    async update(id, userId, patch: ConnectionPatch) {
      const rows = (await sql`
        UPDATE connections SET
          status = COALESCE(${patch.status ?? null}, status),
          granted_scopes = COALESCE(${patch.grantedScopes ?? null}, granted_scopes),
          approval_policy = COALESCE(${patch.approvalPolicy ?? null}, approval_policy),
          label = COALESCE(${patch.label ?? null}, label),
          account_label = COALESCE(${patch.accountLabel ?? null}, account_label),
          last_error = ${patch.lastError === undefined ? null : patch.lastError},
          last_probe_at = COALESCE(${patch.lastProbeAt ?? null}, last_probe_at),
          updated_at = ${new Date().toISOString()}
        WHERE id = ${id} AND user_id = ${userId}
        RETURNING id, user_id, project_id, integration_id, label, status, auth_kind, granted_scopes,
                  approval_policy, account_label, last_error, last_probe_at, updated_at
      `) as Row[]
      return rows[0] ? { ...toConnection(rows[0]), hasCredential: false } : null
    },
    async remove(id, userId) {
      const rows = (await sql`
        DELETE FROM connections WHERE id = ${id} AND user_id = ${userId} RETURNING id
      `) as Row[]
      return rows.length > 0
    },
    async saveCredential(id, userId, envelope, keyVersion) {
      const owned = (await sql`SELECT id FROM connections WHERE id = ${id} AND user_id = ${userId}`) as Row[]
      if (owned.length === 0) return false
      await sql`
        INSERT INTO connection_credentials (connection_id, envelope, key_version, updated_at)
        VALUES (${id}, ${envelope}, ${keyVersion}, ${new Date().toISOString()})
        ON CONFLICT (connection_id) DO UPDATE SET
          envelope = EXCLUDED.envelope, key_version = EXCLUDED.key_version, updated_at = EXCLUDED.updated_at
      `
      return true
    },
    async credentialEnvelope(id, userId) {
      const rows = (await sql`
        SELECT k.envelope, k.key_version
        FROM connection_credentials k JOIN connections c ON c.id = k.connection_id
        WHERE k.connection_id = ${id} AND c.user_id = ${userId}
      `) as Row[]
      const row = rows[0]
      if (!row) return null
      return { envelope: String(row.envelope), keyVersion: Number(row.key_version) }
    },
    async claimProbe(id, userId, now, minIntervalMs) {
      const cutoff = new Date(now.getTime() - minIntervalMs).toISOString()
      const rows = (await sql`
        UPDATE connections SET last_probe_at = ${now.toISOString()}
        WHERE id = ${id} AND user_id = ${userId}
          AND (last_probe_at IS NULL OR last_probe_at <= ${cutoff})
        RETURNING id
      `) as Row[]
      return rows.length > 0
    },
    async insertCall(input: NewCall) {
      const rows = (await sql`
        INSERT INTO tool_calls (connection_id, integration_id, user_id, project_id, tool, scope, risk, status,
                                actor, args, fingerprint, idempotency_key, expires_at, created_at)
        VALUES (${input.connectionId}, ${input.integrationId}, ${input.userId}, ${input.projectId}, ${input.tool},
                ${input.scope}, ${input.risk}, ${input.status}, ${input.actor},
                ${JSON.stringify(input.args ?? null)}::jsonb, ${input.fingerprint}, ${input.idempotencyKey},
                ${input.expiresAt}, ${input.now})
        ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
        RETURNING id, connection_id, integration_id, user_id, project_id, tool, scope, risk, status, actor,
               args, result, error, fingerprint, idempotency_key, decided_by, created_at, expires_at,
               decided_at, executed_at
      `) as Row[]
      if (rows[0]) return { call: toCall(rows[0]), reused: false }
      // The key already existed: return that row instead of creating a second one.
      const existing = input.idempotencyKey
        ? ((await sql`
            SELECT id, connection_id, integration_id, user_id, project_id, tool, scope, risk, status, actor,
               args, result, error, fingerprint, idempotency_key, decided_by, created_at, expires_at,
               decided_at, executed_at FROM tool_calls
            WHERE user_id = ${input.userId} AND idempotency_key = ${input.idempotencyKey}
          `) as Row[])
        : []
      return { call: toCall(existing[0]), reused: true }
    },
    async getCall(id, userId) {
      const rows = (await sql`
        SELECT id, connection_id, integration_id, user_id, project_id, tool, scope, risk, status, actor,
               args, result, error, fingerprint, idempotency_key, decided_by, created_at, expires_at,
               decided_at, executed_at FROM tool_calls WHERE id = ${id} AND user_id = ${userId}
      `) as Row[]
      return rows[0] ? toCall(rows[0]) : null
    },
    async findCallByIdempotency(userId, key) {
      const rows = (await sql`
        SELECT id, connection_id, integration_id, user_id, project_id, tool, scope, risk, status, actor,
               args, result, error, fingerprint, idempotency_key, decided_by, created_at, expires_at,
               decided_at, executed_at FROM tool_calls
        WHERE user_id = ${userId} AND idempotency_key = ${key}
      `) as Row[]
      return rows[0] ? toCall(rows[0]) : null
    },
    async decideCall(id, userId, decision, approver, now, fingerprint) {
      const target = decision === 'approve' ? 'executing' : 'rejected'
      const rows = (await sql`
        UPDATE tool_calls SET status = ${target}, decided_by = ${approver}, decided_at = ${now}
        WHERE id = ${id} AND user_id = ${userId}
          AND status = 'pending'
          AND fingerprint = ${fingerprint}
          AND (expires_at IS NULL OR expires_at > ${now})
        RETURNING id, connection_id, integration_id, user_id, project_id, tool, scope, risk, status, actor,
               args, result, error, fingerprint, idempotency_key, decided_by, created_at, expires_at,
               decided_at, executed_at
      `) as Row[]
      return rows[0] ? toCall(rows[0]) : null
    },
    async expireCall(id, userId, now) {
      const rows = (await sql`
        UPDATE tool_calls SET status = 'expired', error = 'approval_expired', decided_at = ${now}
        WHERE id = ${id} AND user_id = ${userId} AND status = 'pending'
          AND expires_at IS NOT NULL AND expires_at <= ${now}
        RETURNING id, connection_id, integration_id, user_id, project_id, tool, scope, risk, status, actor,
               args, result, error, fingerprint, idempotency_key, decided_by, created_at, expires_at,
               decided_at, executed_at
      `) as Row[]
      return rows[0] ? toCall(rows[0]) : null
    },
    async finishCall(id, status, result, error, now) {
      const rows = (await sql`
        UPDATE tool_calls SET status = ${status}, result = ${JSON.stringify(result ?? null)}::jsonb,
               error = ${error}, executed_at = ${now}
        WHERE id = ${id} AND status = 'executing'
        RETURNING id, connection_id, integration_id, user_id, project_id, tool, scope, risk, status, actor,
               args, result, error, fingerprint, idempotency_key, decided_by, created_at, expires_at,
               decided_at, executed_at
      `) as Row[]
      return rows[0] ? toCall(rows[0]) : null
    },
    async listCalls(userId, projectId, limit) {
      const safeLimit = Math.max(1, Math.min(100, Math.trunc(limit)))
      const rows = (await sql`
        SELECT id, connection_id, integration_id, user_id, project_id, tool, scope, risk, status, actor,
               args, result, error, fingerprint, idempotency_key, decided_by, created_at, expires_at,
               decided_at, executed_at
        FROM tool_calls
        WHERE user_id = ${userId} AND (${projectId ?? null}::text IS NULL OR project_id = ${projectId ?? null})
        ORDER BY created_at DESC
        LIMIT ${safeLimit}
      `) as Row[]
      return rows.map(toCall)
    },
  }
}
