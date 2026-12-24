/**
 * Credentials live outside this module and outside the wire.
 *
 * A state row carries the *name* of an environment variable, never its value.
 * The only operation performed on the value is `hasSecret`, which answers a
 * boolean, and `scrub` for text that might have echoed it.
 */

import { redactSecrets, redactValue } from '../redact.js'
import type { IntegrationSpec, Risk } from './catalog.js'
import type { ActionState } from './store.js'
import { deriveReason, deriveStatus, type Consent, type Evidence, type EvidenceReason, type IntegrationState, type IntegrationStatus, type Probe } from './state.js'

export const MIN_SECRET_LENGTH = 8

export type EnvLike = Record<string, string | undefined>

export function hasSecret(env: EnvLike, name: string | null | undefined): boolean {
  if (!name) return false
  const value = env[name]
  return typeof value === 'string' && value.trim().length >= MIN_SECRET_LENGTH
}

/** Values are collected only to be redacted from text, never to be returned. */
export function knownSecretValues(env: EnvLike, specs: readonly IntegrationSpec[]): string[] {
  const values: string[] = []
  for (const spec of specs) {
    const name = spec.credentialEnv
    const value = name ? env[name] : undefined
    if (typeof value === 'string' && value.trim().length >= MIN_SECRET_LENGTH) values.push(value)
  }
  return values
}

export function scrub(env: EnvLike, specs: readonly IntegrationSpec[], text: string): string {
  return redactSecrets(text, knownSecretValues(env, specs))
}

export type ScopeView = { readonly id: string; readonly risk: Risk; readonly label: string }

export type IntegrationView = {
  readonly id: string
  readonly label: string
  readonly summary: string
  readonly authKind: string
  readonly availability: string
  readonly docsUrl: string | null
  /** Name of the variable holding the credential, or null. Never a value. */
  readonly credentialRef: string | null
  readonly status: IntegrationStatus
  readonly reason: EvidenceReason
  readonly scopes: readonly ScopeView[]
  readonly forbidden: readonly string[]
  readonly lastProbe: Probe | null
  readonly updatedAt: string | null
}

export function evidenceFor(state: IntegrationState, credentialPresent: boolean): Evidence {
  return { credentialPresent, consent: state.consent, lastProbe: state.lastProbe }
}

/**
 * The single place a state becomes a client payload. Everything is named
 * explicitly: a field added to the row does not automatically reach the client.
 */
export function toView(input: {
  spec: IntegrationSpec
  state: IntegrationState
  credentialPresent: boolean
}): IntegrationView {
  const { spec, state, credentialPresent } = input
  const evidence = evidenceFor(state, credentialPresent)
  return {
    id: spec.id,
    label: spec.label,
    summary: spec.summary,
    authKind: spec.authKind,
    availability: spec.availability,
    docsUrl: spec.docsUrl,
    credentialRef: state.credentialRef ?? spec.credentialEnv,
    status: deriveStatus(evidence),
    reason: deriveReason(evidence),
    scopes: spec.scopes.map((scope) => ({ id: scope.id, risk: scope.risk, label: scope.label })),
    forbidden: [...spec.forbidden],
    lastProbe: state.lastProbe,
    updatedAt: state.updatedAt,
  }
}

/**
 * A belt-and-braces check used by the routes' tests and by `assertNoLeak` below:
 * whatever the payload is, a live secret value must not appear in it.
 */
export function findLeak(payload: unknown, values: readonly string[]): string | null {
  const text = JSON.stringify(payload)
  if (typeof text !== 'string') return null
  for (const value of values) {
    const trimmed = value.trim()
    if (trimmed.length >= MIN_SECRET_LENGTH && text.includes(trimmed)) return trimmed.slice(0, 4) + '…'
  }
  return null
}

export function assertNoLeak(payload: unknown, values: readonly string[]): void {
  const leak = findLeak(payload, values)
  if (leak) throw new Error(`a secret value reached the payload (${leak})`)
}

export type { Consent }

export type ActionView = {
  readonly id: string
  readonly integrationId: string
  readonly action: string
  readonly risk: Risk
  readonly status: string
  readonly actor: string
  readonly requestedBy: string | null
  readonly decidedBy: string | null
  readonly createdAt: string
  readonly decidedAt: string | null
  readonly executedAt: string | null
  readonly result: unknown
}

/**
 * The audit entry as the client sees it. The request payload is deliberately not
 * returned: it is the part most likely to hold something that should not travel.
 */
export function toActionView(
  action: ActionState,
  env: EnvLike,
  specs: readonly IntegrationSpec[],
): ActionView {
  const secrets = knownSecretValues(env, specs)
  return {
    id: action.id,
    integrationId: action.integrationId,
    action: action.action,
    risk: action.risk,
    status: action.status,
    actor: action.actor,
    requestedBy: action.requestedBy,
    decidedBy: action.decidedBy,
    createdAt: action.createdAt,
    decidedAt: action.decidedAt,
    executedAt: action.executedAt,
    result: action.result === null ? null : redactValue(action.result, secrets),
  }
}
