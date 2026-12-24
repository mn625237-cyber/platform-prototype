import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  buildAskpassScript,
  buildCleanupScript,
  buildCloneScript,
  clonePaths,
  isSafeRepoFullName,
  looksLikeLeakedCredential,
} from '../api/_lib/git-credential.ts'
import { redactSecrets, redactValue } from '../api/_lib/redact.ts'

const route = readFileSync(new URL('../api/projects/[id]/provision.ts', import.meta.url), 'utf8')
const TOKEN = 'gho_testtoken0123456789abcdefghij'
const paths = clonePaths('abc123')
const secrets = [TOKEN]

test('the clone command never carries the credential', () => {
  const script = buildCloneScript({
    directory: '/workspaces/repo',
    repoFullName: 'owner/repo',
    cleanRemote: 'https://github.com/owner/repo.git',
    paths,
  })
  assert.equal(looksLikeLeakedCredential(script), false)
  // The argv is exactly this script: paths only.
  const argv = ['-c', script]
  assert.equal(argv.some((value) => value.includes(TOKEN)), false)
  assert.equal(argv.some((value) => /x-access-token/i.test(value)), false)
  assert.match(script, /GIT_ASKPASS="\/tmp\/pb-askpass-abc123\.sh"/)
  assert.match(script, /git clone "https:\/\/github\.com\/owner\/repo\.git"/)
  assert.doesNotMatch(script, /@github\.com/)
})

test('the askpass helper holds a path, not a secret', () => {
  const helper = buildAskpassScript(paths.secretPath)
  assert.equal(helper.includes(TOKEN), false)
  assert.equal(looksLikeLeakedCredential(helper), false)
  assert.match(helper, /cat "\/tmp\/pb-cred-abc123"/)
  assert.match(helper, /x-access-token/)
})

test('the cleanup removes the credential and its helper', () => {
  const cleanup = buildCleanupScript(paths)
  assert.match(cleanup, /rm -f "\/tmp\/pb-cred-abc123" "\/tmp\/pb-askpass-abc123\.sh"/)
  assert.match(cleanup, /scrubbed=no/)
})

test('the leak detector is not vacuous: it flags the old shape', () => {
  const oldScript = `git clone "https://x-access-token:${TOKEN}@github.com/owner/repo.git" /workspaces/repo`
  assert.equal(looksLikeLeakedCredential(oldScript), true)
  assert.equal(looksLikeLeakedCredential(`token ${TOKEN}`), true)
  assert.equal(looksLikeLeakedCredential('https://user:pass@github.com/o/r'), true)
  assert.equal(looksLikeLeakedCredential('nothing here'), false)
})

test('clonePaths refuses an id that is not shell-safe', () => {
  assert.throws(() => clonePaths('../../etc'))
  assert.throws(() => clonePaths('a b'))
  assert.deepEqual(clonePaths('deadbeef'), {
    secretPath: '/tmp/pb-cred-deadbeef',
    askpassPath: '/tmp/pb-askpass-deadbeef.sh',
  })
})

test('only owner/repo reaches a shell string', () => {
  assert.equal(isSafeRepoFullName('owner/repo'), true)
  assert.equal(isSafeRepoFullName('owner/repo.git'), true)
  assert.equal(isSafeRepoFullName('owner/repo; rm -rf /'), false)
  assert.equal(isSafeRepoFullName('owner'), false)
  assert.equal(isSafeRepoFullName('a/b/c'), false)
  assert.equal(isSafeRepoFullName('$(id)/repo'), false)
})

test('the redactor removes every shape the leak used', () => {
  const cases = [
    `https://x-access-token:${TOKEN}@github.com/o/r.git`,
    `token=${TOKEN}`,
    'https://user:pa55word@github.com/o/r.git',
    'Authorization: Basic YWJjZGVmZ2hpamtsbW5vcA==',
    `sk-live-abcdef123456 ${TOKEN}`,
  ]
  for (const value of cases) {
    const out = redactSecrets(value, secrets)
    assert.equal(out.includes(TOKEN), false, value)
    assert.doesNotMatch(out, /pa55word|YWJjZGVmZ2hpamtsbW5vcA|sk-live/)
    assert.match(out, /\[redacted\]/)
  }
  // The scheme survives so the message is still readable.
  assert.equal(
    redactSecrets(`fatal: unable to access 'https://x-access-token:${TOKEN}@github.com/o/r.git'`, secrets),
    "fatal: unable to access 'https://[redacted]@github.com/o/r.git'",
  )
})

test('object redaction reaches nested API payloads', () => {
  const payload = { error: `bad ${TOKEN}`, nested: [{ detail: `https://x-access-token:${TOKEN}@h/r` }] }
  const out = JSON.stringify(redactValue(payload, secrets))
  assert.equal(out.includes(TOKEN), false)
  assert.match(out, /\[redacted\]/)
})

test('the provision route stores the credential in the sandbox filesystem only', () => {
  // Nothing token-shaped may be built into a URL or an argv any more.
  assert.doesNotMatch(route, /x-access-token/i)
  assert.doesNotMatch(route, /cloneUrl/)
  assert.doesNotMatch(route, /clonePreview/)
  assert.doesNotMatch(route, /serverError\(/)
  assert.match(route, /sandbox\.fs\.writeFile\(paths\.secretPath, session\.gh_token/)
  assert.match(route, /args: \['-c', buildCloneScript\(/)
  assert.match(route, /redactSecrets\(stdout\.trim\(\)\.slice\(-300\), secrets\)/)
  assert.match(route, /redactSecrets\(e instanceof Error \? e\.message : 'clone failed', secrets\)/)
  assert.match(route, /function safeFailure\(status: number, message: string, secrets/)
  assert.match(route, /credentialsScrubbed/)
})

test('the route fails closed when the safe channel is missing', () => {
  assert.match(route, /typeof fs\.writeFile !== 'function'/)
  assert.match(route, /credential transport unavailable/)
  const guardIndex = route.indexOf("typeof fs.writeFile !== 'function'")
  const writeIndex = route.indexOf('sandbox.fs.writeFile(paths.secretPath')
  const runIndex = route.indexOf("args: ['-c', buildCloneScript(")
  assert.ok(guardIndex > 0 && guardIndex < writeIndex, 'the guard runs before any file write')
  assert.ok(writeIndex < runIndex, 'the credential is written before the clone runs')
})

test('the credential is scrubbed in a finally block, before any early return', () => {
  const finallyIndex = route.indexOf('scrubbed = await scrubCredentials(sandbox, paths)')
  const earlyReturn = route.indexOf('if (!cloned) {')
  assert.ok(finallyIndex > 0 && finallyIndex < earlyReturn)
  assert.match(route, /async function scrubCredentials\(/)
})

test('the credential channel is closed, not best-effort', () => {
  // chmod failure must stop the clone: an unreadable-permission secret is a leak.
  assert.equal(route.includes('chmodQuiet'), false, 'no silent chmod')
  for (const mode of ['0o600', '0o700']) {
    assert.match(route, new RegExp(`secureFile\\(sandbox, paths\\.\\w+, ${mode}\\)`))
  }
  assert.match(route, /cannot restrict credential file permissions/)
  assert.match(route, /credential permissions could not be restricted/)
  assert.match(route, /helper permissions could not be restricted/)
  // A missing chmod API is a transport failure, not a reason to continue.
  assert.match(route, /typeof fsApi\.chmod !== 'function'/)
  assert.match(route, /if \(!fs \|\| typeof fs\.writeFile !== 'function'\)/)
})

test('an unconfirmed scrub never answers "provisioned"', () => {
  const scrubCheck = route.indexOf('if (scrubbed !== true)')
  const insert = route.indexOf('INSERT INTO projects')
  assert.ok(scrubCheck > 0, 'the scrub verdict is checked')
  assert.ok(scrubCheck < insert, 'the scrub verdict is checked before the project row is written')
  assert.match(route, /credential cleanup could not be confirmed/)
  // The success payload can only claim a scrub that was proven.
  assert.match(route, /credentialsScrubbed: true/)
  assert.equal(route.includes('credentialsScrubbed: scrubbed'), false)
})

test('the route refuses a state-changing call without a matching Origin', () => {
  assert.match(route, /import \{[^}]*originOkStrict[^}]*\} from '..\/..\/_lib\/http.js'/)
  assert.match(route, /if \(!originOkStrict\(req\)\) return badRequest\('Invalid origin'\)/)
  assert.ok(
    route.indexOf('originOkStrict(req)') < route.indexOf('createProjectSandbox('),
    'the origin guard runs before a sandbox is created',
  )
})
