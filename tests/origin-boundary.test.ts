import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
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
    ['../api/_lib/routes/tasks.ts', 'originOkStrict(req)', 'getSql()'],
    ['../api/_lib/routes/tasks-id-cancel.ts', 'originOkStrict(req)', 'getTaskForUser('],
    ['../api/_lib/routes/auth-logout.ts', 'originOkStrict(req)', 'buildLogoutCookie('],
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

/**
 * `provision.ts` is rewritten by `fix/p0-credential-transport` (#2), the only
 * branch allowed to touch it; that PR carries the same strict guard and asserts
 * it. The map is verified below, so it cannot drift into hiding a new file.
 */
const DEFERRED = new Map<string, string>([
  ['../api/_lib/routes/projects-id-provision.ts', 'rewritten in #2 with the same guard'],
])

function apiFiles(dir = new URL('../api', import.meta.url).pathname): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...apiFiles(full))
    else if (entry.endsWith('.ts')) out.push(full)
  }
  return out
}

/** True when the file, or a `_lib` module it imports, applies the strict guard. */
function strictlyGuarded(file: string): boolean {
  const source = readFileSync(file, 'utf8')
  if (source.includes('originOkStrict(')) return true
  for (const match of source.matchAll(/from '(\.\.?\/[^']*_lib\/[^']+)\.js'/g)) {
    const target = new URL(match[1].replace(/^(\.\.\/)+/, '') + '.ts', new URL('../api/', import.meta.url))
    try {
      if (readFileSync(target, 'utf8').includes('originOkStrict(')) return true
    } catch {
      // Not a module we can follow; the route must guard itself.
    }
  }
  return false
}

test('every write handler in the repo applies the strict origin guard', () => {
  const writeHandlers = apiFiles().filter((file) =>
    /export async function (POST|PUT|PATCH|DELETE)\b/.test(readFileSync(file, 'utf8')),
  )
  assert.ok(writeHandlers.length >= 4, 'the scan finds the write routes')
  const unguarded = writeHandlers.filter((file) => {
    const key = file.slice(file.indexOf('/api/'))
    if (DEFERRED.has(key)) return false
    return !strictlyGuarded(file)
  })
  assert.deepEqual(unguarded.map((file) => file.slice(file.indexOf('/api/'))), [])
})

test('a deferred entry names a real file that still carries a guard', () => {
  // Two legal states: the branch that rewrites the file has not merged, so it
  // keeps the documented permissive guard, or it merged with the strict one. A
  // file with no guard at all is what this refuses.
  for (const [file, reason] of DEFERRED) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.match(source, /export async function POST/, file)
    assert.ok(reason.length > 0)
    assert.match(source, /originOk\(req\)|originOkStrict\(req\)/, `${file} lost its origin guard`)
  }
})

test('the forwarded proto cannot be used to downgrade the comparison', () => {
  const post = (headers: Record<string, string>) => req('POST', { host: 'app.test', ...headers })
  // Vercel terminates TLS and sets the header; absence means https.
  assert.equal(expectedOrigin(req('POST', { host: 'app.test' })), 'https://app.test')
  assert.equal(originOkStrict(post({ origin: 'https://app.test' })), true)
  // An http entry on its own is honoured (local/other platforms).
  assert.equal(expectedOrigin(post({ 'x-forwarded-proto': 'http' })), 'http://app.test')
  assert.equal(originOkStrict(post({ 'x-forwarded-proto': 'http', origin: 'https://app.test' })), false)
  // A chain that contains https is https: a forged `http` cannot weaken it.
  assert.equal(expectedOrigin(post({ 'x-forwarded-proto': 'http, https' })), 'https://app.test')
  assert.equal(expectedOrigin(post({ 'x-forwarded-proto': 'https, http' })), 'https://app.test')
  assert.equal(originOkStrict(post({ 'x-forwarded-proto': 'http, https', origin: 'http://app.test' })), false)
  // An unreadable scheme refuses instead of guessing.
  assert.equal(expectedOrigin(post({ 'x-forwarded-proto': 'ftp' })), null)
  assert.equal(originOkStrict(post({ 'x-forwarded-proto': 'ftp', origin: 'https://app.test' })), false)
  assert.equal(expectedOrigin(post({ 'x-forwarded-proto': ' , ' })), 'https://app.test')
})

test('the platform headers are the only source of the expected origin', () => {
  // `Origin` is client input; the expectation must come from `host` + proto, so a
  // forged Origin can never define what "same origin" means.
  const forged = req('POST', { host: 'app.test', origin: 'https://evil.test' })
  assert.notEqual(expectedOrigin(forged), 'https://evil.test')
  assert.equal(originOkStrict(forged), false)
  // Preview deployment hostnames are handled by the same rule, no config needed.
  const preview = req('POST', {
    host: 'platform-prototype-git-feature-user.vercel.app',
    origin: 'https://platform-prototype-git-feature-user.vercel.app',
  })
  assert.equal(originOkStrict(preview), true)
})
