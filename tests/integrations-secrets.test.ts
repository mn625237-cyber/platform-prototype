import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listSpecs } from '../api/_lib/integrations/catalog.ts'
import { emptyState } from '../api/_lib/integrations/state.ts'
import {
  assertNoLeak,
  findLeak,
  hasSecret,
  scrub,
  toActionView,
  toView,
} from '../api/_lib/integrations/secrets.ts'

const SECRET = 'vercel-read-token-do-not-print-9f2b'
const env = { VERCEL_READ_TOKEN: SECRET, NEON_READONLY_URL: 'postgresql://reader:hunter2@db/x' }

test('presence is a boolean, not a value', () => {
  assert.equal(hasSecret(env, 'VERCEL_READ_TOKEN'), true)
  assert.equal(hasSecret(env, 'MISSING_TOKEN'), false)
  assert.equal(hasSecret(env, null), false)
  assert.equal(hasSecret({ X: 'short' }, 'X'), false, 'a value shorter than the floor is not a credential')
  assert.equal(typeof hasSecret(env, 'VERCEL_READ_TOKEN'), 'boolean')
})

test('the client view carries the variable name and never the value', () => {
  const spec = listSpecs().find((item) => item.id === 'vercel')
  assert.ok(spec)
  const view = toView({ spec, state: emptyState('vercel'), credentialPresent: true })
  assert.equal(view.credentialRef, 'VERCEL_READ_TOKEN')
  const text = JSON.stringify(view)
  assert.equal(text.includes(SECRET), false)
  assert.equal(text.includes('hunter2'), false)
  assert.equal(text.includes('postgresql://'), false)
  assertNoLeak(view, [SECRET])
})

test('every provider view survives the leak scan over a full environment', () => {
  const values = [SECRET, env.NEON_READONLY_URL]
  for (const spec of listSpecs()) {
    const view = toView({ spec, state: { ...emptyState(spec.id), credentialRef: spec.credentialEnv }, credentialPresent: true })
    assertNoLeak(view, values)
  }
})

test('the leak scanner actually finds a value when one is present', () => {
  assert.equal(findLeak({ nested: { token: SECRET } }, [SECRET]) !== null, true)
  assert.throws(() => assertNoLeak({ token: SECRET }, [SECRET]), /secret value reached/)
  assert.equal(findLeak({ token: 'nothing here' }, [SECRET]), null)
})

test('scrubbing removes a known value from provider text', () => {
  const text = scrub(env, listSpecs(), `upstream said authorization: Bearer ${SECRET} failed`)
  assert.equal(text.includes(SECRET), false)
  assert.match(text, /\[redacted\]/)
})

test('an action row is returned without its request payload, and with a redacted result', () => {
  const view = toActionView(
    {
      id: 'a1',
      integrationId: 'vercel',
      action: 'deployments:read',
      risk: 'read',
      status: 'failed',
      actor: 'agent',
      requestedBy: '1',
      decidedBy: null,
      payload: { token: SECRET },
      result: { detail: `provider echoed ${SECRET}` },
      createdAt: '2026-01-01T00:00:00.000Z',
      decidedAt: null,
      executedAt: '2026-01-01T00:00:01.000Z',
    },
    env,
    listSpecs(),
  )
  const text = JSON.stringify(view)
  assert.equal(text.includes(SECRET), false, 'payload and result must not echo the credential')
  assert.equal(text.includes('payload'), false, 'the request payload is not part of the view')
  assert.match(String((view.result as { detail: string }).detail), /\[redacted\]/)
})
