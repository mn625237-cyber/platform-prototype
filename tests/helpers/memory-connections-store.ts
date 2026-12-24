import type { AuthStateStore, PendingState } from '../../api/_lib/connections/oauth.js'
import type {
  Connection,
  ConnectionPatch,
  ConnectionsStore,
  NewCall,
  NewConnection,
  ToolCall,
} from '../../api/_lib/connections/types.js'

/**
 * The same contract as the SQL store, in memory, so the gateway and the routes
 * can be exercised for real without a database.
 */
export class MemoryConnections implements ConnectionsStore, AuthStateStore {
  readonly connections = new Map<string, Connection>()
  readonly credentials = new Map<string, string>()
  readonly calls = new Map<string, ToolCall>()
  readonly states = new Map<string, PendingState & { consumedAt: string | null }>()
  private readonly idempotency = new Map<string, string>()
  private seq = 0

  async list(userId: string, projectId: string | null): Promise<Connection[]> {
    return [...this.connections.values()].filter(
      (row) => row.userId === userId && (projectId === null || row.projectId === projectId),
    )
  }

  async get(id: string, userId: string): Promise<Connection | null> {
    const row = this.connections.get(id)
    return row && row.userId === userId ? row : null
  }

  async findByProvider(userId: string, integrationId: string, projectId: string | null): Promise<Connection | null> {
    return (
      [...this.connections.values()].find(
        (row) => row.userId === userId && row.integrationId === integrationId && row.projectId === projectId,
      ) ?? null
    )
  }

  async upsert(input: NewConnection): Promise<Connection> {
    const existing = await this.findByProvider(input.userId, input.integrationId, input.projectId)
    const row: Connection = {
      id: existing?.id ?? `conn-${++this.seq}`,
      userId: input.userId,
      projectId: input.projectId,
      integrationId: input.integrationId,
      label: input.label,
      status: input.status,
      authKind: input.authKind,
      grantedScopes: [...input.grantedScopes],
      approvalPolicy: input.approvalPolicy,
      accountLabel: input.accountLabel,
      lastError: null,
      lastProbeAt: existing?.lastProbeAt ?? null,
      hasCredential: this.credentials.has(existing?.id ?? ''),
      updatedAt: input.now,
    }
    this.connections.set(row.id, row)
    return row
  }

  async update(id: string, userId: string, patch: ConnectionPatch): Promise<Connection | null> {
    const row = await this.get(id, userId)
    if (!row) return null
    const next: Connection = {
      ...row,
      ...(patch.status === undefined ? {} : { status: patch.status }),
      ...(patch.grantedScopes === undefined ? {} : { grantedScopes: [...patch.grantedScopes] }),
      ...(patch.approvalPolicy === undefined ? {} : { approvalPolicy: patch.approvalPolicy }),
      ...(patch.label === undefined ? {} : { label: patch.label }),
      ...(patch.accountLabel === undefined ? {} : { accountLabel: patch.accountLabel }),
      ...(patch.lastError === undefined ? {} : { lastError: patch.lastError }),
      ...(patch.lastProbeAt === undefined ? {} : { lastProbeAt: patch.lastProbeAt }),
      hasCredential: this.credentials.has(id),
    }
    this.connections.set(id, next)
    return next
  }

  async remove(id: string, userId: string): Promise<boolean> {
    const row = await this.get(id, userId)
    if (!row) return false
    this.connections.delete(id)
    this.credentials.delete(id)
    // Mirrors ON DELETE SET NULL: the audit rows stay, detached, with the provider kept.
    for (const [callId, call] of this.calls) {
      if (call.connectionId === id) this.calls.set(callId, { ...call, connectionId: null })
    }
    return true
  }

  async saveCredential(id: string, userId: string, envelope: string): Promise<boolean> {
    if (!(await this.get(id, userId))) return false
    this.credentials.set(id, envelope)
    const row = this.connections.get(id)
    if (row) this.connections.set(id, { ...row, hasCredential: true })
    return true
  }

  async credentialEnvelope(id: string, userId: string): Promise<{ envelope: string; keyVersion: number } | null> {
    if (!(await this.get(id, userId))) return null
    const envelope = this.credentials.get(id)
    return envelope ? { envelope, keyVersion: 1 } : null
  }

  async claimProbe(id: string, userId: string, now: Date, minIntervalMs: number): Promise<boolean> {
    const row = await this.get(id, userId)
    if (!row) return false
    const last = row.lastProbeAt ? Date.parse(row.lastProbeAt) : Number.NaN
    if (Number.isFinite(last) && last > now.getTime() - minIntervalMs) return false
    this.connections.set(id, { ...row, lastProbeAt: now.toISOString() })
    return true
  }

  async insertCall(input: NewCall): Promise<{ call: ToolCall; reused: boolean }> {
    // Check and claim in one synchronous step: no await separates them, so a
    // parallel duplicate cannot slip through. This mirrors the partial unique index.
    if (input.idempotencyKey) {
      const existing = this.calls.get(this.idempotency.get(`${input.userId}:${input.idempotencyKey}`) ?? '')
      if (existing) return { call: existing, reused: true }
    }
    const call: ToolCall = {
      id: `call-${++this.seq}`,
      connectionId: input.connectionId,
      integrationId: input.integrationId,
      userId: input.userId,
      projectId: input.projectId,
      tool: input.tool,
      scope: input.scope,
      risk: input.risk,
      status: input.status,
      actor: input.actor,
      args: input.args,
      result: null,
      error: null,
      fingerprint: input.fingerprint,
      idempotencyKey: input.idempotencyKey,
      decidedBy: null,
      createdAt: input.now,
      expiresAt: input.expiresAt,
      decidedAt: null,
      executedAt: null,
    }
    this.calls.set(call.id, call)
    if (input.idempotencyKey) this.idempotency.set(`${input.userId}:${input.idempotencyKey}`, call.id)
    return { call, reused: false }
  }

  async findCallByIdempotency(userId: string, key: string): Promise<ToolCall | null> {
    const id = this.idempotency.get(`${userId}:${key}`)
    return id ? (this.calls.get(id) ?? null) : null
  }

  async getCall(id: string, userId: string): Promise<ToolCall | null> {
    const call = this.calls.get(id)
    return call && call.userId === userId ? call : null
  }

  async decideCall(
    id: string,
    userId: string,
    decision: 'approve' | 'reject',
    approver: string,
    now: string,
    fingerprint: string,
  ): Promise<ToolCall | null> {
    const call = await this.getCall(id, userId)
    if (!call || call.status !== 'pending') return null
    if (call.fingerprint !== fingerprint) return null
    if (call.expiresAt && Date.parse(call.expiresAt) <= Date.parse(now)) return null
    const next: ToolCall = {
      ...call,
      status: decision === 'approve' ? 'executing' : 'rejected',
      decidedBy: approver,
      decidedAt: now,
    }
    this.calls.set(id, next)
    return next
  }

  async expireCall(id: string, userId: string, now: string): Promise<ToolCall | null> {
    const call = await this.getCall(id, userId)
    if (!call || call.status !== 'pending') return null
    if (!call.expiresAt || Date.parse(call.expiresAt) > Date.parse(now)) return null
    const next: ToolCall = { ...call, status: 'expired', error: 'approval_expired', decidedAt: now }
    this.calls.set(id, next)
    return next
  }

  async finishCall(
    id: string,
    status: ToolCall['status'],
    result: unknown,
    error: string | null,
    now: string,
  ): Promise<ToolCall | null> {
    const call = this.calls.get(id)
    if (!call) return null
    if (call.status !== 'executing') return null
    const next: ToolCall = { ...call, status, result, error, executedAt: now }
    this.calls.set(id, next)
    return next
  }

  async listCalls(userId: string, projectId: string | null, limit: number): Promise<ToolCall[]> {
    return [...this.calls.values()]
      .filter((call) => call.userId === userId && (projectId === null || call.projectId === projectId))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, limit)
  }

  async insert(pending: PendingState, now: string): Promise<void> {
    void now
    this.states.set(pending.state, { ...pending, consumedAt: null })
  }

  async consume(state: string, userId: string, sessionBinding: string, now: string): Promise<PendingState | null> {
    const row = this.states.get(state)
    if (!row || row.userId !== userId || row.sessionBinding !== sessionBinding) return null
    if (row.consumedAt || Date.parse(row.expiresAt) <= Date.parse(now)) return null
    this.states.set(state, { ...row, consumedAt: now })
    return {
      state: row.state,
      integrationId: row.integrationId,
      userId: row.userId,
      projectId: row.projectId,
      sealedVerifier: row.sealedVerifier,
      sessionBinding: row.sessionBinding,
      redirectUri: row.redirectUri,
      expiresAt: row.expiresAt,
    }
  }
}
