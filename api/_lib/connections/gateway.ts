import { findSpec, type IntegrationId } from '../integrations/catalog.js'
import { encryptionSecrets, isEncryptionConfigured, keyVersionOf, openSecret, sealSecret } from './crypto.js'
import { probeNeon, runNeonTool } from './providers/neon.js'
import { probeVercel, runVercelTool } from './providers/vercel.js'
import { findTool, pickArgs, toolIsDeclared, trimForAgent, type ToolSpec } from './registry.js'
import type { Connection, ConnectionsStore, HttpFetch, ToolCall } from './types.js'

/**
 * The gateway is the only thing that may touch a credential. The agent asks for
 * a tool; the gateway decides, executes and records. Nothing about the provider
 * is reachable without passing through here.
 */
export type GatewayDeps = {
  readonly store: ConnectionsStore
  readonly env: Record<string, string | undefined>
  readonly now: () => Date
  readonly fetch: HttpFetch
  readonly query?: (dsn: string, text: string, limit: number) => Promise<unknown>
}

export type RunOutcome =
  | { kind: 'executed'; call: ToolCall; data: unknown }
  | { kind: 'pending'; call: ToolCall }
  | { kind: 'refused'; reason: string; call: ToolCall | null }

export type Approver = { readonly id: string; readonly login: string }

export const PROBE_MIN_INTERVAL_MS = 5000

function providerFor(integrationId: IntegrationId) {
  return integrationId === 'vercel' ? runVercelTool : runNeonTool
}

async function openCredential(deps: GatewayDeps, connection: Connection): Promise<string | null> {
  const secrets = encryptionSecrets(deps.env)
  if (secrets.length === 0) return null
  const envelope = await deps.store.credentialEnvelope(connection.id, connection.userId)
  if (!envelope) return null
  return openSecret(envelope.envelope, secrets)
}

async function execute(
  deps: GatewayDeps,
  connection: Connection,
  call: ToolCall,
  tool: ToolSpec,
): Promise<RunOutcome> {
  const credential = await openCredential(deps, connection)
  const at = deps.now().toISOString()
  if (!credential) {
    const failed = await deps.store.finishCall(call.id, 'failed', null, 'credential_unavailable', at)
    return { kind: 'refused', reason: 'credential_unavailable', call: failed ?? call }
  }
  const runner = providerFor(tool.integrationId)
  const result = await runner(tool.id, (call.args ?? {}) as Record<string, unknown>, {
    credential,
    fetch: deps.fetch,
    ...(deps.query ? { query: deps.query } : {}),
  })
  if (!result.ok) {
    const failed = await deps.store.finishCall(call.id, 'failed', null, result.error, at)
    return { kind: 'refused', reason: result.error, call: failed ?? call }
  }
  const data = trimForAgent(result.data, tool.maxChars)
  const done = await deps.store.finishCall(call.id, 'executed', data, null, at)
  return { kind: 'executed', call: done ?? call, data }
}

/** Policy decides whether a call runs now, waits for a human, or is refused outright. */
export function policyVerdict(
  policy: Connection['approvalPolicy'],
  risk: ToolSpec['risk'],
): 'run' | 'ask' | 'refuse' {
  if (policy === 'deny_writes' && risk !== 'read') return 'refuse'
  if (risk !== 'read') return policy === 'always_ask' || policy === 'auto_read' ? 'ask' : 'refuse'
  return policy === 'always_ask' ? 'ask' : 'run'
}

export async function runTool(
  deps: GatewayDeps,
  input: {
    userId: string
    connectionId: string
    toolId: string
    args: unknown
    actor: 'agent' | 'user'
    projectId: string | null
  },
): Promise<RunOutcome> {
  const tool = findTool(input.toolId)
  if (!tool) return { kind: 'refused', reason: 'unknown_tool', call: null }
  if (!toolIsDeclared(tool)) return { kind: 'refused', reason: 'undeclared_scope', call: null }

  const connection = await deps.store.get(input.connectionId, input.userId)
  if (!connection) return { kind: 'refused', reason: 'unknown_connection', call: null }
  if (connection.integrationId !== tool.integrationId) {
    return { kind: 'refused', reason: 'wrong_integration', call: null }
  }
  if (connection.status !== 'connected') return { kind: 'refused', reason: 'not_connected', call: null }
  if (!connection.grantedScopes.includes(tool.scope)) {
    return { kind: 'refused', reason: 'scope_not_granted', call: null }
  }

  const picked = pickArgs(tool, input.args)
  if (!picked.ok) return { kind: 'refused', reason: `missing_args:${picked.missing.join(',')}`, call: null }

  const at = deps.now().toISOString()
  const verdict = policyVerdict(connection.approvalPolicy, tool.risk)
  if (verdict === 'refuse') {
    const refused = await deps.store.insertCall({
      connectionId: connection.id,
      userId: input.userId,
      projectId: input.projectId,
      tool: tool.id,
      scope: tool.scope,
      risk: tool.risk,
      status: 'refused',
      actor: input.actor,
      args: picked.args,
      now: at,
    })
    return { kind: 'refused', reason: 'policy_blocks_writes', call: refused }
  }

  const call = await deps.store.insertCall({
    connectionId: connection.id,
    userId: input.userId,
    projectId: input.projectId,
    tool: tool.id,
    scope: tool.scope,
    risk: tool.risk,
    status: 'pending',
    actor: input.actor,
    args: picked.args,
    now: at,
  })
  if (verdict === 'ask') return { kind: 'pending', call }
  return await execute(deps, connection, call, tool)
}

export async function decideToolCall(
  deps: GatewayDeps,
  input: { userId: string; callId: string; decision: 'approve' | 'reject'; approver: Approver | null },
): Promise<RunOutcome> {
  const call = await deps.store.getCall(input.callId, input.userId)
  if (!call) return { kind: 'refused', reason: 'unknown_call', call: null }
  if (call.status !== 'pending') return { kind: 'refused', reason: 'not_pending', call }
  // A decision is an act with an author: the audit row must name one.
  if (!input.approver || !input.approver.id) return { kind: 'refused', reason: 'approval_requires_human', call }

  const at = deps.now().toISOString()
  if (input.decision === 'reject') {
    const rejected = await deps.store.decideCall(call.id, input.userId, 'rejected', input.approver.login, at)
    if (!rejected) return { kind: 'refused', reason: 'not_pending', call }
    return { kind: 'refused', reason: 'rejected', call: rejected }
  }

  const claimed = await deps.store.decideCall(call.id, input.userId, 'pending', input.approver.login, at)
  if (!claimed) return { kind: 'refused', reason: 'not_pending', call }

  const tool = findTool(call.tool)
  if (!tool) {
    const failed = await deps.store.finishCall(call.id, 'failed', null, 'unknown_tool', at)
    return { kind: 'refused', reason: 'unknown_tool', call: failed ?? claimed }
  }
  const connection = await deps.store.get(call.connectionId, input.userId)
  if (!connection) {
    const failed = await deps.store.finishCall(call.id, 'failed', null, 'unknown_connection', at)
    return { kind: 'refused', reason: 'unknown_connection', call: failed ?? claimed }
  }
  // Approving does not widen the grant: the scope and the status are re-checked.
  if (connection.status !== 'connected') {
    const failed = await deps.store.finishCall(call.id, 'failed', null, 'not_connected', at)
    return { kind: 'refused', reason: 'not_connected', call: failed ?? claimed }
  }
  if (!connection.grantedScopes.includes(tool.scope)) {
    const failed = await deps.store.finishCall(call.id, 'failed', null, 'scope_revoked', at)
    return { kind: 'refused', reason: 'scope_revoked', call: failed ?? claimed }
  }
  return await execute(deps, connection, claimed, tool)
}

export type TokenConnectResult =
  | { ok: true; connection: Connection }
  | { ok: false; reason: string }

export async function connectWithToken(
  deps: GatewayDeps,
  input: {
    userId: string
    projectId: string | null
    integrationId: IntegrationId
    credential: string
    scopes: readonly string[]
    label: string | null
  },
): Promise<TokenConnectResult> {
  const spec = findSpec(input.integrationId)
  if (!spec) return { ok: false, reason: 'unknown_integration' }
  const declared = new Set(spec.scopes.map((scope) => scope.id))
  const scopes = [...new Set(input.scopes)]
  if (scopes.length === 0) return { ok: false, reason: 'scopes_required' }
  if (scopes.some((scope) => !declared.has(scope))) return { ok: false, reason: 'undeclared_scope' }
  if (!input.credential.trim()) return { ok: false, reason: 'credential_required' }
  if (!isEncryptionConfigured(deps.env)) return { ok: false, reason: 'encryption_not_configured' }
  const secrets = encryptionSecrets(deps.env)
  const envelope = sealSecret(input.credential.trim(), secrets[0])

  const at = deps.now().toISOString()
  const connection = await deps.store.upsert({
    userId: input.userId,
    projectId: input.projectId,
    integrationId: input.integrationId,
    label: input.label,
    authKind: 'token',
    grantedScopes: scopes,
    accountLabel: null,
    status: 'needs_authorization',
    now: at,
  })
  const saved = await deps.store.saveCredential(connection.id, input.userId, envelope, keyVersionOf(envelope))
  if (!saved) return { ok: false, reason: 'credential_not_saved' }

  await probeConnection(deps, connection.id, input.userId)
  const current = await deps.store.get(connection.id, input.userId)
  return { ok: true, connection: current ?? connection }
}

export async function probeConnection(
  deps: GatewayDeps,
  connectionId: string,
  userId: string,
): Promise<{ ok: boolean; status: number | null; account: string | null; reason?: string }> {
  const connection = await deps.store.get(connectionId, userId)
  if (!connection) return { ok: false, status: null, account: null, reason: 'unknown_connection' }
  const claimed = await deps.store.claimProbe(connection.id, userId, deps.now(), PROBE_MIN_INTERVAL_MS)
  if (!claimed) return { ok: false, status: null, account: null, reason: 'throttled' }

  const credential = await openCredential(deps, connection)
  if (!credential) {
    await deps.store.update(connection.id, userId, { status: 'error', lastError: 'credential_unavailable' })
    return { ok: false, status: null, account: null, reason: 'credential_unavailable' }
  }
  const probe =
    connection.integrationId === 'vercel'
      ? await probeVercel({ credential, fetch: deps.fetch })
      : await probeNeon({ credential, fetch: deps.fetch })

  const at = deps.now().toISOString()
  if (probe.ok) {
    await deps.store.update(connection.id, userId, {
      status: 'connected',
      accountLabel: probe.account,
      lastError: null,
      lastProbeAt: at,
    })
    return { ok: true, status: probe.status, account: probe.account }
  }
  const expired = probe.status === 401 || probe.status === 403
  await deps.store.update(connection.id, userId, {
    status: expired ? 'expired' : 'error',
    lastError: expired ? 'credential_rejected' : 'probe_failed',
    lastProbeAt: at,
  })
  return { ok: false, status: probe.status, account: null, reason: expired ? 'credential_rejected' : 'probe_failed' }
}

export async function revokeConnection(
  deps: GatewayDeps,
  input: { userId: string; connectionId: string },
): Promise<boolean> {
  return await deps.store.remove(input.connectionId, input.userId)
}
