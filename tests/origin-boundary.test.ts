import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { originOk, originOkStrict } from '../api/_lib/http.ts'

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
  assert.equal(originOkStrict(req('POST', { host: 'app.test', origin: 'http://app.test' })), true, 'scheme is not part of the host check')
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
