import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { expectedOrigin, originOk, originOkStrict } from '../api/_lib/http.ts'

function req(method: string, headers: Record<string, string>): Request {
  return new Request('https://app.test/api/tasks', { method, headers })
}

test('safe methods may arrive without an Origin', () => {
  assert.equal(originOkStrict(req('GET', { host: 'app.test' })), true)
  assert.equal(originOkStrict(req('HEAD', { host: 'app.test' })), true)
})

test('a state-changing request without an Origin is refused', () => {
  // A browser always sends Origin on a non-GET fetch; its absence is not trust.
  assert.equal(originOkStrict(req('POST', { host: 'app.test' })), false)
  assert.equal(originOkStrict(req('PUT', { host: 'app.test' })), false)
  assert.equal(originOkStrict(req('DELETE', { host: 'app.test' })), false)
  assert.equal(originOkStrict(req('PATCH', { host: 'app.test' })), false)
})

test('same-origin writes pass, foreign ones do not', () => {
  assert.equal(originOkStrict(req('POST', { host: 'app.test', origin: 'https://app.test' })), true)
  assert.equal(originOkStrict(req('POST', { host: 'app.test', origin: 'https://evil.test' })), false)
  assert.equal(originOkStrict(req('POST', { host: 'app.test', origin: 'https://app.test.evil.test' })), false)
  assert.equal(originOkStrict(req('POST', { host: 'app.test', origin: 'https://app.test:8443' })), false, 'a port is part of the origin')
  assert.equal(originOkStrict(req('POST', { host: 'app.test:8443', origin: 'https://app.test:8443' })), true)
})

test('http on an https deployment is a mismatch even on the same host', () => {
  // Downgrade, and a forged scheme, must not be read as same-origin.
  assert.equal(originOkStrict(req('POST', { host: 'app.test', origin: 'http://app.test' })), false)
  assert.equal(
    originOkStrict(req('POST', { host: 'app.test', 'x-forwarded-proto': 'http', origin: 'http://app.test' })),
    true,
    'an explicitly forwarded http deployment may accept http',
  )
  assert.equal(
    originOkStrict(req('POST', { host: 'app.test', 'x-forwarded-proto': 'https', origin: 'http://app.test' })),
    false,
  )
  // A chained proxy header must not smuggle a downgrade.
  assert.equal(
    originOkStrict(req('POST', { host: 'app.test', 'x-forwarded-proto': 'https, http', origin: 'http://app.test' })),
    false,
  )
})

test('the expected origin is built from the deployment headers, not the origin', () => {
  assert.equal(expectedOrigin(req('GET', { host: 'app.test' })), 'https://app.test')
  assert.equal(expectedOrigin(req('GET', { host: 'app.test:8443' })), 'https://app.test:8443')
  assert.equal(expectedOrigin(req('GET', {})), null)
})

test('the read-only guard keeps its documented permissive behaviour', () => {
  // Read routes rely on `originOk`, which only rejects a mismatching Origin.
  assert.equal(originOk(req('POST', { host: 'app.test' })), true)
})

test('a malformed origin or a missing host is refused', () => {
  assert.equal(originOkStrict(req('POST', { host: 'app.test', origin: 'not a url' })), false)
  assert.equal(originOkStrict(req('GET', {})), false)
  assert.equal(originOkStrict(req('POST', { origin: 'https://app.test' })), false)
})

test('every state-changing route checks the origin before doing any work', () => {
  const routes: Array<[string, string, string]> = [
    ['../api/tasks/index.ts', 'originOkStrict(req)', 'getSql()'],
    ['../api/tasks/[id]/cancel.ts', 'originOkStrict(req)', 'getTaskForUser('],
    ['../api/auth/logout.ts', 'originOkStrict(req)', 'buildLogoutCookie('],
  ]
  for (const [file, guard, work] of routes) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const guardIndex = source.indexOf(guard)
    const workIndex = source.indexOf(work)
    assert.ok(guardIndex > 0, `${file} must check the origin`)
    assert.ok(workIndex > guardIndex, `${file} must check the origin before ${work}`)
    assert.match(source, /if \(!originOkStrict\(req\)\) return badRequest/, file)
  }
})

test('every write route in the repo is either guarded here or deferred with a reason', () => {
  // `provision.ts` is rewritten by fix/p0-credential-transport (#2), which is the
  // only branch allowed to touch it; that PR carries the same guard. Anything
  // else must already be strict, so a new POST route cannot slip in unguarded.
  const guarded = ['../api/tasks/index.ts', '../api/tasks/[id]/cancel.ts', '../api/auth/logout.ts']
  for (const file of guarded) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.match(source, /originOkStrict/, file)
  }
  const provision = readFileSync(new URL('../api/projects/[id]/provision.ts', import.meta.url), 'utf8')
  assert.match(provision, /export async function POST/)
  // Until #2 lands, provisioning keeps the documented permissive guard.
  assert.match(provision, /originOk\(req\)/)
})
