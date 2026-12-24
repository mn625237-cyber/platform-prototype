import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  credentialAad,
  encryptionSecrets,
  isEncryptionConfigured,
  keyVersionOf,
  openSecret,
  sealSecret,
  verifierAad,
} from '../api/_lib/connections/crypto.ts'

const KEY = 'k'.repeat(40)
const OLD = 'o'.repeat(40)
const AAD = credentialAad('user-1', 'conn-1')

test('a sealed secret opens only with the same key and the same binding', () => {
  const envelope = sealSecret('ghp_example_token_value', KEY, AAD)
  assert.match(envelope, /^v2\./)
  assert.ok(!envelope.includes('ghp_example'))
  assert.equal(openSecret(envelope, [KEY], AAD), 'ghp_example_token_value')
})

test('an envelope copied into another row does not open', () => {
  const envelope = sealSecret('secret', KEY, AAD)
  assert.equal(openSecret(envelope, [KEY], credentialAad('user-2', 'conn-1')), null, 'another user')
  assert.equal(openSecret(envelope, [KEY], credentialAad('user-1', 'conn-2')), null, 'another connection')
  assert.equal(openSecret(envelope, [KEY], verifierAad('user-1', 'conn-1')), null, 'another purpose')
  assert.equal(openSecret(envelope, [KEY], ''), null, 'no binding at all')
})

test('two seals of the same secret differ: the iv is fresh', () => {
  const a = sealSecret('same-value', KEY, AAD)
  const b = sealSecret('same-value', KEY, AAD)
  assert.notEqual(a, b)
  assert.equal(openSecret(a, [KEY], AAD), 'same-value')
  assert.equal(openSecret(b, [KEY], AAD), 'same-value')
})

test('a tampered envelope opens to nothing', () => {
  const envelope = sealSecret('secret', KEY, AAD)
  const parts = envelope.split('.')
  const flipped = Buffer.from(parts[3], 'base64url')
  flipped[0] = flipped[0] ^ 0xff
  const forged = [parts[0], parts[1], parts[2], flipped.toString('base64url')].join('.')
  assert.equal(openSecret(forged, [KEY], AAD), null)
  const wrongTag = [parts[0], parts[1], Buffer.from('x'.repeat(16)).toString('base64url'), parts[3]].join('.')
  assert.equal(openSecret(wrongTag, [KEY], AAD), null)
})

test('a different key opens nothing, an unknown version is refused, and v1 is not accepted', () => {
  const envelope = sealSecret('secret', KEY, AAD)
  assert.equal(openSecret(envelope, ['z'.repeat(40)], AAD), null)
  assert.equal(openSecret(`v9.${envelope.slice(3)}`, [KEY], AAD), null)
  assert.equal(openSecret(`v1.${envelope.slice(3)}`, [KEY], AAD), null, 'the unbound format is refused outright')
  assert.equal(openSecret('not-an-envelope', [KEY], AAD), null)
})

test('during a rotation both keys are tried, current first', () => {
  const sealedWithOld = sealSecret('rotate-me', OLD, AAD)
  assert.equal(openSecret(sealedWithOld, [KEY, OLD], AAD), 'rotate-me')
  const env = { CONNECTIONS_ENC_KEY: KEY, CONNECTIONS_ENC_KEY_PREVIOUS: OLD }
  assert.deepEqual(encryptionSecrets(env), [KEY, OLD])
  assert.equal(openSecret(sealedWithOld, encryptionSecrets(env), AAD), 'rotate-me')
})

test('a short or missing key means the feature is off, not weak', () => {
  assert.equal(isEncryptionConfigured({}), false)
  assert.equal(isEncryptionConfigured({ CONNECTIONS_ENC_KEY: 'short' }), false)
  assert.deepEqual(encryptionSecrets({ CONNECTIONS_ENC_KEY: 'short' }), [])
  assert.equal(isEncryptionConfigured({ CONNECTIONS_ENC_KEY: KEY }), true)
  assert.equal(keyVersionOf(sealSecret('x', KEY, AAD)), 2)
  assert.equal(keyVersionOf('v1.aaaa'), 0)
})
