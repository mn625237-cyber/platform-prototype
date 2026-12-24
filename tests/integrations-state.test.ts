import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canTransition, deriveReason, deriveStatus, emptyState, type Evidence } from '../api/_lib/integrations/state.ts'

const probeOk = { ok: true, status: 200, detail: 'probe_ok', at: '2026-01-01T00:00:00.000Z' }
const probeFail = { ok: false, status: 401, detail: 'provider_401', at: '2026-01-01T00:00:00.000Z' }

function evidence(overrides: Partial<Evidence> = {}): Evidence {
  return { credentialPresent: false, consent: 'none', lastProbe: null, ...overrides }
}

test('a missing credential is disconnected, never connected', () => {
  assert.equal(deriveStatus(evidence()), 'disconnected')
  assert.equal(deriveReason(evidence()), 'no_credential')
})

test('a credential without a probe is still not a connection', () => {
  const status = deriveStatus(evidence({ credentialPresent: true }))
  assert.equal(status, 'disconnected')
  assert.equal(deriveReason(evidence({ credentialPresent: true })), 'never_probed')
})

test('only a successful probe produces connected', () => {
  assert.equal(deriveStatus(evidence({ credentialPresent: true, lastProbe: probeOk })), 'connected')
  assert.equal(deriveReason(evidence({ credentialPresent: true, lastProbe: probeOk })), 'probe_ok')
})

test('a failed probe is failed, even with a credential present', () => {
  assert.equal(deriveStatus(evidence({ credentialPresent: true, lastProbe: probeFail })), 'failed')
  assert.equal(deriveReason(evidence({ credentialPresent: true, lastProbe: probeFail })), 'probe_failed')
})

test('a consent in flight outranks everything else', () => {
  const status = deriveStatus(evidence({ consent: 'pending', credentialPresent: true, lastProbe: probeOk }))
  assert.equal(status, 'pending_approval')
  assert.equal(deriveReason(evidence({ consent: 'pending' })), 'consent_pending')
})

test('consent without a credential is a failure, not a connection', () => {
  const status = deriveStatus(evidence({ consent: 'granted' }))
  assert.equal(status, 'failed')
  assert.equal(deriveReason(evidence({ consent: 'granted' })), 'consent_without_credential')
})

test('proven connections may appear from disconnected or failed, but never bypass proof', () => {
  assert.equal(canTransition('disconnected', 'connected'), true)
  assert.equal(canTransition('failed', 'connected'), true)
  assert.equal(canTransition('pending_approval', 'connected'), true)
  assert.equal(canTransition('connected', 'connected'), false, 'a no-op write is not a transition')
})

test('a proven connection cannot silently fall back to waiting', () => {
  assert.equal(canTransition('connected', 'pending_approval'), false)
})

test('every state can be abandoned to disconnected', () => {
  for (const from of ['pending_approval', 'connected', 'failed'] as const) {
    assert.equal(canTransition(from, 'disconnected'), true, `${from} -> disconnected`)
  }
})

test('empty state is unproven and names no credential', () => {
  const state = emptyState('vercel')
  assert.equal(state.consent, 'none')
  assert.equal(state.credentialRef, null)
  assert.equal(state.lastProbe, null)
  assert.equal(deriveStatus({ credentialPresent: false, consent: state.consent, lastProbe: state.lastProbe }), 'disconnected')
})
