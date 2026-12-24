/**
 * One status vocabulary, one transition table, and one rule that matters:
 * `connected` is never derived from the presence of a credential. It requires a
 * probe that succeeded, and its timestamp travels with it.
 */

import type { IntegrationId } from './catalog.js'

export type IntegrationStatus = 'disconnected' | 'pending_approval' | 'connected' | 'failed'
export type Consent = 'none' | 'pending' | 'granted'

export type Probe = {
  readonly ok: boolean
  readonly status: number | null
  /** A machine token such as `probe_ok`, `credential_missing`, `provider_401`. Never a raw provider body. */
  readonly detail: string
  readonly at: string
}

export type IntegrationState = {
  readonly id: IntegrationId
  readonly consent: Consent
  /** Name of the environment variable holding the credential. Never the value. */
  readonly credentialRef: string | null
  readonly lastProbe: Probe | null
  readonly updatedAt: string | null
}

export type Evidence = {
  readonly credentialPresent: boolean
  readonly consent: Consent
  readonly lastProbe: Probe | null
}

const TRANSITIONS: Record<IntegrationStatus, readonly IntegrationStatus[]> = {
  disconnected: ['pending_approval', 'connected', 'failed'],
  pending_approval: ['connected', 'failed', 'disconnected'],
  connected: ['failed', 'disconnected'],
  failed: ['disconnected', 'pending_approval', 'connected'],
}

export function canTransition(from: IntegrationStatus, to: IntegrationStatus): boolean {
  if (from === to) return false
  return TRANSITIONS[from].includes(to)
}

/** The reason behind a status, so the UI can say *why* instead of guessing. */
export type EvidenceReason =
  | 'consent_pending'
  | 'consent_without_credential'
  | 'no_credential'
  | 'never_probed'
  | 'probe_ok'
  | 'probe_failed'

export function deriveStatus(evidence: Evidence): IntegrationStatus {
  if (evidence.consent === 'pending') return 'pending_approval'
  if (evidence.consent === 'granted' && !evidence.credentialPresent) return 'failed'
  if (!evidence.credentialPresent) return 'disconnected'
  if (!evidence.lastProbe) return 'disconnected'
  return evidence.lastProbe.ok ? 'connected' : 'failed'
}

export function deriveReason(evidence: Evidence): EvidenceReason {
  if (evidence.consent === 'pending') return 'consent_pending'
  if (evidence.consent === 'granted' && !evidence.credentialPresent) return 'consent_without_credential'
  if (!evidence.credentialPresent) return 'no_credential'
  if (!evidence.lastProbe) return 'never_probed'
  return evidence.lastProbe.ok ? 'probe_ok' : 'probe_failed'
}

export function emptyState(id: IntegrationId): IntegrationState {
  return { id, consent: 'none', credentialRef: null, lastProbe: null, updatedAt: null }
}
