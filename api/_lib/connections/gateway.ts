import { findSpec, type IntegrationId } from '../integrations/catalog.js'
import { credentialAad, encryptionSecrets, isEncryptionConfigured, keyVersionOf, openSecret, sealSecret } from './crypto.js'
import { callFingerprint, sameFingerprint } from './fingerprint.js'
import { runNeonTool } from './providers/neon.js'
import { runVercelTool } from './providers/vercel.js'
import { findTool, pickArgs, probeToolFor, toolIsDeclared, trimForAgent, type ToolSpec } from './registry.js'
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
  | { kind: 'executed'; call: ToolCall; data: unknown; replay?: boolean }
  | { kind: 'pending'; call: ToolCall; replay?: boolean }
  | { kind: 'refused'; reason: string; call: ToolCall | null }

export type Approver = { readonly id: string; readonly login: string }

export const PROBE_MIN_INTERVAL_MS = 5000
export const APPROVAL_TTL_MS = 15 * 60 * 1000

/** Writes are off unless an operator turns them on, and off means refused and recorded. */
/**
 * The only classification that matters: everything the server registry does not
 * label exactly `read` needs write permission. An unknown or unlabelled risk is
 * therefore a write, never a free pass.
 */
export function needsWritePermission(tool: Pick<ToolSpec, 'risk'>): boolean {
  return tool.risk !== 'read'
}

export function writeToolsEnabled(env: Record<string, string | undefined>): boolean {
  const raw = (env.CONNECTIONS_WRITE_TOOLS ?? '').trim().toLowerCase()
  return raw === 'on' || raw === 'true' || raw === '1'
}

function providerFor(integrationId: IntegrationId) {
  return integrationId === 'vercel' ? runVercelTool : runNeonTool
}

async function openCredential(deps: GatewayDeps, connection: Connection): Promise<string | null> {
  const secrets = encryptionSecrets(deps.env)
  if (secrets.length === 0) return null
  const envelope = await deps.store.credentialEnvelope(connection.id, connection.userId)
  if (!envelope) return null
  // The envelope is authenticated against this user and this connection: a row
  // copied from elsewhere does not open here.
  return openSecret(envelope.envelope, secrets, credentialAad(connection.userId, connection.id))
}

function outcomeOfExisting(call: ToolCall): RunOutcome {
  if (call.status === 'executed') return { kind: 'executed', call, data: call.result, replay: true }
  if (call.status === 'pending') return { kind: 'pending', call, replay: true }
  // A duplicate that arrives while the first run is still talking to the provider
  // did not fail and is not a replay yet: it is in flight, and a retry will find it.
  if (call.status === 'executing') return { kind: 'refused', reason: 'idempotency_in_flight', call }
  return { kind: 'refused', reason: `idempotent_replay_${call.status}`, call }
}

async function execute(
  deps: GatewayDeps,
  connection: Connection,
  call: ToolCall,
  tool: ToolSpec,
): Promise<RunOutcome> {
  const at = deps.now().toISOString()
  // A write is checked against the policy as it stands *now*, not as it stood
  // when the approval was requested. The owner may have narrowed it since.
  if (needsWritePermission(tool)) {
    const current = await deps.store.get(connection.id, connection.userId)
    if (!current || current.approvalPolicy === 'deny_writes' || !writeToolsEnabled(deps.env)) {
      const refused = await deps.store.finishCall(call.id, 'refused', null, 'policy_deny_writes', at)
      return { kind: 'refused', reason: 'policy_changed_to_deny_writes', call: refused ?? call }
    }
  }
  const credential = await openCredential(deps, connection)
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
  if (risk === 'read') return policy === 'always_ask' ? 'ask' : 'run'
  if (policy === 'deny_writes') return 'refuse'
  return 'ask'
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
    idempotencyKey?: string | null
    /** Only the probe path sets this: it must work before a connection is called connected. */
    allowUnverified?: boolean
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

  const picked = pickArgs(tool, input.args)
  if (!picked.ok) return { kind: 'refused', reason: `missing_args:${picked.missing.join(',')}`, call: null }
  const fingerprint = callFingerprint({
    userId: input.userId,
    connectionId: connection.id,
    tool: tool.id,
    args: picked.args,
  })
  const at = deps.now().toISOString()
  const idempotencyKey = input.idempotencyKey?.trim() || null

  const record = async (status: 'refused', reason: string): Promise<RunOutcome> => {
    const inserted = await deps.store.insertCall({
      connectionId: connection.id,
      integrationId: connection.integrationId,
      userId: input.userId,
      projectId: input.projectId,
      tool: tool.id,
      scope: tool.scope,
      risk: tool.risk,
      status,
      actor: input.actor,
      args: picked.args,
      fingerprint,
      idempotencyKey,
      expiresAt: null,
      now: at,
    })
    return { kind: 'refused', reason, call: inserted.call }
  }

  // A write is off by default: it is refused and recorded, never silently dropped.
  if (needsWritePermission(tool) && !writeToolsEnabled(deps.env)) return await record('refused', 'write_tools_disabled')
  if (connection.status !== 'connected' && !input.allowUnverified) {
    return { kind: 'refused', reason: 'not_connected', call: null }
  }
  if (!connection.grantedScopes.includes(tool.scope)) {
    return { kind: 'refused', reason: 'scope_not_granted', call: null }
  }

  if (idempotencyKey) {
    const existing = await deps.store.findCallByIdempotency(input.userId, idempotencyKey)
    if (existing) {
      // The same key for a different operation is a conflict, never a replay:
      // returning another call's result would answer a question nobody asked.
      if (!sameFingerprint(existing.fingerprint, fingerprint)) {
        return { kind: 'refused', reason: 'idempotency_key_conflict', call: existing }
      }
      return outcomeOfExisting(existing)
    }
  }

  const verdict = policyVerdict(connection.approvalPolicy, tool.risk)
  if (verdict === 'refuse') return await record('refused', 'policy_blocks_writes')

  const expiresAt = verdict === 'ask' ? new Date(deps.now().getTime() + APPROVAL_TTL_MS).toISOString() : null
  const inserted = await deps.store.insertCall({
    connectionId: connection.id,
    integrationId: connection.integrationId,
    userId: input.userId,
    projectId: input.projectId,
    tool: tool.id,
    scope: tool.scope,
    risk: tool.risk,
    status: verdict === 'ask' ? 'pending' : 'executing',
    actor: input.actor,
    args: picked.args,
    fingerprint,
    idempotencyKey,
    expiresAt,
    now: at,
  })
  // Lost the race against the same idempotency key: report what the first run did,
  // but only if it was the same operation.
  if (inserted.reused) {
    if (!sameFingerprint(inserted.call.fingerprint, fingerprint)) {
      return { kind: 'refused', reason: 'idempotency_key_conflict', call: inserted.call }
    }
    return outcomeOfExisting(inserted.call)
  }
  if (verdict === 'ask') return { kind: 'pending', call: inserted.call }
  return await execute(deps, connection, inserted.call, tool)
}

export async function decideToolCall(
  deps: GatewayDeps,
  input: {
    userId: string
    callId: string
    decision: 'approve' | 'reject'
    approver: Approver | null
    fingerprint: string
  },
): Promise<RunOutcome> {
  const call = await deps.store.getCall(input.callId, input.userId)
  if (!call) return { kind: 'refused', reason: 'unknown_call', call: null }
  if (call.status !== 'pending') return { kind: 'refused', reason: 'not_pending', call }
  // A decision is an act with an author: the audit row must name one.
  if (!input.approver || !input.approver.id) return { kind: 'refused', reason: 'approval_requires_human', call }
  // A decision approves one operation, not a shape: the fingerprint must match.
  if (!sameFingerprint(input.fingerprint ?? '', call.fingerprint)) {
    return { kind: 'refused', reason: 'fingerprint_mismatch', call }
  }

  const at = deps.now().toISOString()
  if (call.expiresAt && Date.parse(call.expiresAt) <= Date.parse(at)) {
    const expired = await deps.store.expireCall(call.id, input.userId, at)
    return { kind: 'refused', reason: 'approval_expired', call: expired ?? call }
  }

  const claimed = await deps.store.decideCall(call.id, input.userId, input.decision, input.approver.login, at, call.fingerprint)
  if (!claimed) return { kind: 'refused', reason: 'not_pending', call }
  if (input.decision === 'reject') return { kind: 'refused', reason: 'rejected', call: claimed }

  const tool = findTool(claimed.tool)
  if (!tool) {
    const failed = await deps.store.finishCall(claimed.id, 'failed', null, 'unknown_tool', at)
    return { kind: 'refused', reason: 'unknown_tool', call: failed ?? claimed }
  }
  if (!claimed.connectionId) {
    const failed = await deps.store.finishCall(claimed.id, 'failed', null, 'unknown_connection', at)
    return { kind: 'refused', reason: 'unknown_connection', call: failed ?? claimed }
  }
  const connection = await deps.store.get(claimed.connectionId, input.userId)
  if (!connection) {
    const failed = await deps.store.finishCall(claimed.id, 'failed', null, 'unknown_connection', at)
    return { kind: 'refused', reason: 'unknown_connection', call: failed ?? claimed }
  }
  // The switch guards writes, not consent: a read approved under `always_ask` is
  // still a human decision, and switching writes off must not silently disable it.
  if (needsWritePermission(tool) && !writeToolsEnabled(deps.env)) {
    const failed = await deps.store.finishCall(claimed.id, 'failed', null, 'write_tools_disabled', at)
    return { kind: 'refused', reason: 'write_tools_disabled', call: failed ?? claimed }
  }
  // Approving does not widen the grant: the scope and the status are re-checked.
  if (connection.status !== 'connected') {
    const failed = await deps.store.finishCall(claimed.id, 'failed', null, 'not_connected', at)
    return { kind: 'refused', reason: 'not_connected', call: failed ?? claimed }
  }
  if (!connection.grantedScopes.includes(tool.scope)) {
    const failed = await deps.store.finishCall(claimed.id, 'failed', null, 'scope_revoked', at)
    return { kind: 'refused', reason: 'scope_revoked', call: failed ?? claimed }
  }
  return await execute(deps, connection, claimed, tool)
}

export type TokenConnectResult =
  | { ok: true; connection: Connection }
  | { ok: false; reason: string }

/** Identity read is granted with any connection: it is what proves the connection works. */
function withBaseline(spec: { scopes: readonly { id: string; risk: string }[] }, scopes: readonly string[]): string[] {
  const chosen = new Set(scopes)
  for (const scope of spec.scopes) if (scope.id === 'identity:read') chosen.add(scope.id)
  return [...chosen]
}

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
  const requested = [...new Set(input.scopes)]
  if (requested.length === 0) return { ok: false, reason: 'scopes_required' }
  if (requested.some((scope) => !declared.has(scope))) return { ok: false, reason: 'undeclared_scope' }
  const scopes = withBaseline(spec, requested)
  if (scopes.some((scope) => !declared.has(scope))) return { ok: false, reason: 'undeclared_scope' }
  if (!input.credential.trim()) return { ok: false, reason: 'credential_required' }
  if (!isEncryptionConfigured(deps.env)) return { ok: false, reason: 'encryption_not_configured' }

  const at = deps.now().toISOString()
  const connection = await deps.store.upsert({
    userId: input.userId,
    projectId: input.projectId,
    integrationId: input.integrationId,
    label: input.label,
    authKind: 'token',
    grantedScopes: scopes,
    accountLabel: null,
    // A new connection may read; it may not write until the owner says otherwise.
    approvalPolicy: 'deny_writes',
    status: 'needs_authorization',
    now: at,
  })
  const envelope = sealSecret(
    input.credential.trim(),
    encryptionSecrets(deps.env)[0],
    credentialAad(input.userId, connection.id),
  )
  const saved = await deps.store.saveCredential(connection.id, input.userId, envelope, keyVersionOf(envelope))
  if (!saved) return { ok: false, reason: 'credential_not_saved' }

  await probeConnection(deps, connection.id, input.userId)
  const current = await deps.store.get(connection.id, input.userId)
  return { ok: true, connection: current ?? connection }
}

export type ProbeResult = {
  ok: boolean
  status: number | null
  account: string | null
  reason?: string
  /** The audit row this probe wrote: the proof the check happened. */
  callId?: string | null
}

export async function probeConnection(
  deps: GatewayDeps,
  connectionId: string,
  userId: string,
): Promise<ProbeResult> {
  const connection = await deps.store.get(connectionId, userId)
  if (!connection) return { ok: false, status: null, account: null, reason: 'unknown_connection' }
  const probeTool = probeToolFor(connection.integrationId)
  if (!probeTool) return { ok: false, status: null, account: null, reason: 'probe_not_declared' }

  const claimed = await deps.store.claimProbe(connection.id, userId, deps.now(), PROBE_MIN_INTERVAL_MS)
  if (!claimed) return { ok: false, status: null, account: null, reason: 'throttled' }

  // The probe is a real tool call, so it lands in the audit log like any other.
  const outcome = await runTool(deps, {
    userId,
    connectionId: connection.id,
    toolId: probeTool.id,
    args: {},
    actor: 'user',
    projectId: connection.projectId,
    allowUnverified: true,
  })
  const at = deps.now().toISOString()

  if (outcome.kind === 'executed') {
    const data = (outcome.data ?? {}) as { account?: unknown }
    const account = typeof data.account === 'string' && data.account ? data.account : null
    await deps.store.update(connection.id, userId, {
      status: 'connected',
      accountLabel: account,
      lastError: null,
      lastProbeAt: at,
    })
    return { ok: true, status: 200, account, callId: outcome.call.id }
  }

  const reason = outcome.kind === 'refused' ? outcome.reason : 'probe_failed'
  const rejected = reason === 'unauthorized' || reason === 'credential_rejected'
  await deps.store.update(connection.id, userId, {
    status: rejected ? 'expired' : 'error',
    lastError: rejected ? 'credential_rejected' : reason === 'credential_unavailable' ? reason : 'probe_failed',
    lastProbeAt: at,
  })
  return {
    ok: false,
    status: null,
    account: null,
    reason: rejected ? 'credential_rejected' : reason,
    callId: outcome.call?.id ?? null,
  }
}

export async function revokeConnection(
  deps: GatewayDeps,
  input: { userId: string; connectionId: string },
): Promise<boolean> {
  // The audit log outlives the connection: the FK is ON DELETE SET NULL, so the
  // history stays readable after a disconnect.
  return await deps.store.remove(input.connectionId, input.userId)
}
