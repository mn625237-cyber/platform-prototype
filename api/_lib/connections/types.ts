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

export type CallStatus = 'pending' | 'executed' | 'rejected' | 'failed' | 'refused'

export type ToolCall = {
  readonly id: string
  readonly connectionId: string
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
  readonly decidedBy: string | null
  readonly createdAt: string
  readonly decidedAt: string | null
  readonly executedAt: string | null
}

export type NewCall = {
  readonly connectionId: string
  readonly userId: string
  readonly projectId: string | null
  readonly tool: string
  readonly scope: string
  readonly risk: Risk
  readonly status: CallStatus
  readonly actor: string
  readonly args: unknown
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
  insertCall(input: NewCall): Promise<ToolCall>
  getCall(id: string, userId: string): Promise<ToolCall | null>
  decideCall(id: string, userId: string, status: 'pending' | 'rejected', approver: string, now: string): Promise<ToolCall | null>
  finishCall(id: string, status: CallStatus, result: unknown, error: string | null, now: string): Promise<ToolCall | null>
  listCalls(userId: string, projectId: string | null, limit: number): Promise<ToolCall[]>
}
