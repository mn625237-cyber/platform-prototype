/**
 * Proof, not presence. A connection is reported as `connected` only when a
 * read-only call to the provider actually succeeded; a present credential or a
 * reachable endpoint is not evidence on its own.
 */

import { findSpec, type IntegrationSpec } from './catalog.js'
import { hasSecret, type EnvLike } from './secrets.js'
import { deriveStatus, type Consent, type IntegrationStatus, type Probe } from './state.js'

export type MinimalResponse = { readonly status: number }
export type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<MinimalResponse>

export type VerifyInput = {
  readonly integrationId: string
  readonly consent: Consent
  /** GitHub authenticates with the signed-in session, not with an environment variable. */
  readonly sessionToken: string | null
  readonly env: EnvLike
  readonly fetch: FetchLike
  readonly now: () => Date
}

export type VerifyOutcome =
  | { readonly ok: false; readonly reason: 'unknown_integration' }
  | {
      readonly ok: true
      readonly spec: IntegrationSpec
      readonly credentialPresent: boolean
      readonly probe: Probe
      readonly status: IntegrationStatus
    }

type RawProbe = { readonly ok: boolean; readonly status: number | null; readonly detail: string }

function missingCredential(): RawProbe {
  return { ok: false, status: null, detail: 'credential_missing' }
}

async function probeHttp(input: VerifyInput, url: string, token: string | null): Promise<RawProbe> {
  if (!token) return missingCredential()
  try {
    const response = await input.fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    })
    if (response.status === 200) return { ok: true, status: 200, detail: 'probe_ok' }
    return { ok: false, status: response.status, detail: `provider_${response.status}` }
  } catch {
    return { ok: false, status: null, detail: 'network_error' }
  }
}

function credentialOf(spec: IntegrationSpec, input: VerifyInput): { present: boolean; token: string | null } {
  if (spec.id === 'github') {
    const token = input.sessionToken
    return { present: Boolean(token), token }
  }
  const name = spec.credentialEnv
  const present = hasSecret(input.env, name)
  return { present, token: present && name ? (input.env[name] ?? null) : null }
}

async function rawProbe(spec: IntegrationSpec, input: VerifyInput, token: string | null): Promise<RawProbe> {
  if (spec.id === 'github') return probeHttp(input, 'https://api.github.com/user', token)
  if (spec.id === 'vercel') return probeHttp(input, 'https://api.vercel.com/v2/user', token)
  // Neon's read-only path is a connection string, and this phase ships no driver
  // for it: the honest answer is that the probe does not exist yet.
  return { ok: false, status: null, detail: 'probe_not_implemented' }
}

export async function verifyIntegration(input: VerifyInput): Promise<VerifyOutcome> {
  const spec = findSpec(input.integrationId)
  if (!spec) return { ok: false, reason: 'unknown_integration' }

  const credential = credentialOf(spec, input)
  const raw = await rawProbe(spec, input, credential.token)
  const probe: Probe = { ok: raw.ok, status: raw.status, detail: raw.detail, at: input.now().toISOString() }
  const status = deriveStatus({ credentialPresent: credential.present, consent: input.consent, lastProbe: probe })

  return { ok: true, spec, credentialPresent: credential.present, probe, status }
}
