import type { Risk } from '../integrations/catalog.js'

export type SqlLike = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>

/** What a provider adapter needs from an HTTP client: status and a JSON body. */
export type ProviderResponse = { readonly status: number; readonly json?: () => Promise<unknown> }
export type HttpFetch = (
  url: string,
  init?: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string },
) => Promise<ProviderResponse>

export type ConnectionStatus = 'disconnected' | 'needs_authorization' | 'connected' | 'expired' | 'error'
export type AuthKind = 'oauth' | 'token'
export type ApprovalPolicy = 'auto_read' | 'always_ask' | 'deny_writes'

export type Connection = {
  readonly id: string
  readonly userId: string
  readonly projectId: string | null
  readonly integrationId: string
  readonly label: string | null
  readonly status: ConnectionStatus
  readonly authKind: AuthKind
  readonly grantedScopes: readonly string[]
  readonly approvalPolicy: ApprovalPolicy
  readonly accountLabel: string | null
  readonly lastError: string | null
  readonly lastProbeAt: string | null
  readonly hasCredential: boolean
  readonly updatedAt: string
}

export type NewConnection = {
  readonly userId: string
  readonly projectId: string | null
  readonly integrationId: string
  readonly label: string | null
  readonly authKind: AuthKind
  readonly grantedScopes: readonly string[]
  readonly accountLabel: string | null
  readonly approvalPolicy: ApprovalPolicy
  readonly status: ConnectionStatus
  readonly now: string
}

export type ConnectionPatch = {
  readonly status?: ConnectionStatus
  readonly grantedScopes?: readonly string[]
  readonly approvalPolicy?: ApprovalPolicy
  readonly label?: string | null
  readonly accountLabel?: string | null
  readonly lastError?: string | null
  readonly lastProbeAt?: string | null
}

export type CallStatus = 'pending' | 'executing' | 'executed' | 'rejected' | 'failed' | 'refused' | 'expired'

export type ToolCall = {
  readonly id: string
  /** Null once the connection was disconnected: the audit row outlives the connection. */
  readonly connectionId: string | null
  readonly integrationId: string
  readonly userId: string
  readonly projectId: string | null
  readonly tool: string
  readonly scope: string
  readonly risk: Risk
  readonly status: CallStatus
  readonly actor: string
  readonly args: unknown
  readonly result: unknown
  readonly error: string | null
  /** Binds the approval to this exact operation. */
  readonly fingerprint: string
  readonly idempotencyKey: string | null
  readonly decidedBy: string | null
  readonly createdAt: string
  readonly expiresAt: string | null
  readonly decidedAt: string | null
  readonly executedAt: string | null
}

export type NewCall = {
  readonly connectionId: string
  readonly integrationId: string
  readonly userId: string
  readonly projectId: string | null
  readonly tool: string
  readonly scope: string
  readonly risk: Risk
  readonly status: CallStatus
  readonly actor: string
  readonly args: unknown
  readonly fingerprint: string
  readonly idempotencyKey: string | null
  /** Only a pending call carries one: after it, the approval is dead. */
  readonly expiresAt: string | null
  readonly now: string
}

/** The only surface the gateway needs; the SQL version and the test double agree on it. */
export interface ConnectionsStore {
  list(userId: string, projectId: string | null): Promise<Connection[]>
  get(id: string, userId: string): Promise<Connection | null>
  findByProvider(userId: string, integrationId: string, projectId: string | null): Promise<Connection | null>
  upsert(input: NewConnection): Promise<Connection>
  update(id: string, userId: string, patch: ConnectionPatch): Promise< Connection | null>
  remove(id: string, userId: string): Promise<boolean>
  saveCredential(id: string, userId: string, envelope: string, keyVersion: number): Promise<boolean>
  credentialEnvelope(id: string, userId: string): Promise<{ envelope: string; keyVersion: number } | null>
  claimProbe(id: string, userId: string, now: Date, minIntervalMs: number): Promise<boolean>
  /** `reused` means an idempotency key replay: the caller must not run again. */
  insertCall(input: NewCall): Promise<{ call: ToolCall; reused: boolean }>
  getCall(id: string, userId: string): Promise<ToolCall | null>
  findCallByIdempotency(userId: string, key: string): Promise<ToolCall | null>
  /**
   * One atomic transition, guarded by status, fingerprint and expiry:
   * `approve` claims pending -> executing, `reject` closes pending -> rejected.
   * A second attempt finds nothing, which is what makes a decision single use.
   */
  decideCall(
    id: string,
    userId: string,
    decision: 'approve' | 'reject',
    approver: string,
    now: string,
    fingerprint: string,
  ): Promise<ToolCall | null>
  expireCall(id: string, userId: string, now: string): Promise<ToolCall | null>
  finishCall(id: string, status: CallStatus, result: unknown, error: string | null, now: string): Promise<ToolCall | null>
  listCalls(userId: string, projectId: string | null, limit: number): Promise<ToolCall[]>
}
