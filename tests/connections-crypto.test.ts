import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  encryptionSecrets,
  isEncryptionConfigured,
  keyVersionOf,
  openSecret,
  sealSecret,
} from '../api/_lib/connections/crypto.ts'

const KEY = 'k'.repeat(40)
const OLD = 'o'.repeat(40)

test('a sealed secret opens with the same key and looks like nothing', () => {
  const envelope = sealSecret('ghp_example_token_value', KEY)
  assert.match(envelope, /^v1\./)
  assert.ok(!envelope.includes('ghp_example'))
  assert.equal(openSecret(envelope, [KEY]), 'ghp_example_token_value')
})

test('two seals of the same secret differ: the iv is fresh', () => {
  const a = sealSecret('same-value', KEY)
  const b = sealSecret('same-value', KEY)
  assert.notEqual(a, b)
  assert.equal(openSecret(a, [KEY]), 'same-value')
  assert.equal(openSecret(b, [KEY]), 'same-value')
})

test('a tampered envelope opens to nothing', () => {
  const envelope = sealSecret('secret', KEY)
  const parts = envelope.split('.')
  const flipped = Buffer.from(parts[3], 'base64url')
  flipped[0] = flipped[0] ^ 0xff
  const forged = [parts[0], parts[1], parts[2], flipped.toString('base64url')].join('.')
  assert.equal(openSecret(forged, [KEY]), null)
  const wrongTag = [parts[0], parts[1], Buffer.from('x'.repeat(16)).toString('base64url'), parts[3]].join('.')
  assert.equal(openSecret(wrongTag, [KEY]), null)
})

test('a different key opens nothing, and an unknown version is refused', () => {
  const envelope = sealSecret('secret', KEY)
  assert.equal(openSecret(envelope, ['z'.repeat(40)]), null)
  assert.equal(openSecret(`v9.${envelope.slice(3)}`, [KEY]), null)
  assert.equal(openSecret('not-an-envelope', [KEY]), null)
})

test('during a rotation both keys are tried, current first', () => {
  const sealedWithOld = sealSecret('rotate-me', OLD)
  assert.equal(openSecret(sealedWithOld, [KEY, OLD]), 'rotate-me')
  const env = { CONNECTIONS_ENC_KEY: KEY, CONNECTIONS_ENC_KEY_PREVIOUS: OLD }
  assert.deepEqual(encryptionSecrets(env), [KEY, OLD])
  assert.equal(openSecret(sealedWithOld, encryptionSecrets(env)), 'rotate-me')
})

test('a short or missing key means the feature is off, not weak', () => {
  assert.equal(isEncryptionConfigured({}), false)
  assert.equal(isEncryptionConfigured({ CONNECTIONS_ENC_KEY: 'short' }), false)
  assert.deepEqual(encryptionSecrets({ CONNECTIONS_ENC_KEY: 'short' }), [])
  assert.equal(isEncryptionConfigured({ CONNECTIONS_ENC_KEY: KEY }), true)
  assert.equal(keyVersionOf(sealSecret('x', KEY)), 1)
  assert.equal(keyVersionOf('v9.aaaa'), 0)
})
