import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  buildAskpassScript,
  buildCleanupScript,
  buildCloneScript,
  buildPrivateDirScript,
  clonePaths,
  isSafeRepoFullName,
  looksLikeLeakedCredential,
  parseCloneOutput,
  provisionRepository,
  type ProvisionDeps,
} from '../api/_lib/git-credential.ts'
import { redactSecrets, redactValue } from '../api/_lib/redact.ts'

const route = readFileSync(new URL('../api/_lib/routes/projects-id-provision.ts', import.meta.url), 'utf8')
const channel = readFileSync(new URL('../api/_lib/sandbox-files.ts', import.meta.url), 'utf8')
const TOKEN = 'gho_testtoken0123456789abcdefghij'
const paths = clonePaths('abc123')
const secrets = [TOKEN]
const HEAD = 'a'.repeat(40)

/** A clone that succeeded, as the script reports it. */
function clonedOutput(overrides: Record<string, string> = {}): string {
  const fields: Record<string, string> = {
    clone_rc: '0',
    work_tree: 'yes',
    head_ok: 'yes',
    unborn: 'no',
    head_commit: HEAD,
    cloned: 'yes',
    ...overrides,
  }
  return `${Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')}\ndetail:\nCloning into '/workspaces/repo'...\n`
}

type Recorder = { scripts: string[]; writes: Array<{ path: string; content: string; mode: number }> }

/** A sandbox stand-in: no network, deterministic verdicts, full recording. */
function fakeDeps(config: {
  dirMode?: string
  writeResult?: (path: string, mode: number) => { ok: boolean; mode: number | null }
  clone?: { stdout: string; exitCode: number | null }
  scrub?: string
}): { deps: ProvisionDeps; recorded: Recorder } {
  const recorded: Recorder = { scripts: [], writes: [] }
  const deps: ProvisionDeps = {
    writeSecureFile: async (path, content, mode) => {
      recorded.writes.push({ path, content, mode })
      return config.writeResult ? config.writeResult(path, mode) : { ok: true, mode }
    },
    runShell: async (script) => {
      recorded.scripts.push(script)
      if (script.includes('dir_mode=')) return { exitCode: 0, stdout: `dir_mode=${config.dirMode ?? '700'}\n`, stderr: '' }
      if (script.includes('scrubbed=')) return { exitCode: 0, stdout: config.scrub ?? 'scrubbed=yes\n', stderr: '' }
      const clone = config.clone ?? { stdout: clonedOutput(), exitCode: 0 }
      return { stdout: clone.stdout, exitCode: clone.exitCode, stderr: '' }
    },
  }
  return { deps, recorded }
}

const input = {
  directory: '/workspaces/repo',
  repoFullName: 'owner/repo',
  cleanRemote: 'https://github.com/owner/repo.git',
  token: TOKEN,
  paths,
}

test('the clone command never carries the credential', () => {
  const script = buildCloneScript({
    directory: '/workspaces/repo',
    repoFullName: 'owner/repo',
    cleanRemote: 'https://github.com/owner/repo.git',
    paths,
  })
  assert.equal(looksLikeLeakedCredential(script), false)
  const argv = ['-c', script]
  assert.equal(argv.some((value) => value.includes(TOKEN)), false)
  assert.equal(argv.some((value) => /x-access-token/i.test(value)), false)
  assert.match(script, /GIT_ASKPASS="\/tmp\/pb-creds-abc123\/askpass\.sh"/)
  assert.match(script, /git clone "https:\/\/github\.com\/owner\/repo\.git"/)
  assert.doesNotMatch(script, /@github\.com/)
})

test('the clone no longer hides its exit status behind a pipeline', () => {
  const script = buildCloneScript({ ...input })
  // `git clone … | tail -5` reports tail's status; the exit code must survive.
  assert.doesNotMatch(script, /git clone[^\n]*\|/)
  assert.match(script, /git clone "\$\{cleanRemote\}"|git clone "https:\/\/github\.com\/owner\/repo\.git"/)
  assert.match(script, /clone_rc=\$\?/)
  // The verdict needs the working tree and a resolvable HEAD, not `.git` alone.
  assert.match(script, /rev-parse --is-inside-work-tree/)
  assert.match(script, /rev-parse --verify --quiet HEAD/)
  assert.match(script, /if \[ "\$cloned" = "no" \]; then\n {2}rm -rf "\/workspaces\/repo"\nfi/)
  assert.doesNotMatch(script, /\[ ! -d "\$\{directory\}\/\.git" \]/)
})

test('the credential directory is made private and its mode is read back', () => {
  const script = buildPrivateDirScript(paths)
  assert.match(script, /mkdir -m 700 "\/tmp\/pb-creds-abc123"/)
  assert.match(script, /stat -c %a/)
  assert.equal(looksLikeLeakedCredential(script), false)
})

test('the askpass helper holds a path, not a secret', () => {
  const helper = buildAskpassScript(paths.secretPath)
  assert.equal(helper.includes(TOKEN), false)
  assert.equal(looksLikeLeakedCredential(helper), false)
  assert.match(helper, /cat "\/tmp\/pb-creds-abc123\/token"/)
  assert.match(helper, /x-access-token/)
})

test('the cleanup removes the private directory, the helper and the log', () => {
  const cleanup = buildCleanupScript(paths)
  assert.match(cleanup, /rm -rf "\/tmp\/pb-creds-abc123"/)
  assert.match(cleanup, /rm -f "\/tmp\/pb-clone-abc123\.log"/)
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
    directory: '/tmp/pb-creds-deadbeef',
    secretPath: '/tmp/pb-creds-deadbeef/token',
    askpassPath: '/tmp/pb-creds-deadbeef/askpass.sh',
    logPath: '/tmp/pb-clone-deadbeef.log',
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

test('a proven clone is the only path to "provisioned"', async () => {
  const { deps, recorded } = fakeDeps({})
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'provisioned')
  if (outcome.kind !== 'provisioned') return
  assert.equal(outcome.headCommit, HEAD)
  // The token travelled through the file channel only, at the wanted modes.
  assert.deepEqual(
    recorded.writes.map((w) => [w.path, w.mode]),
    [
      [paths.secretPath, 0o600],
      [paths.askpassPath, 0o700],
    ],
  )
  assert.equal(recorded.writes[0].content, TOKEN)
  for (const script of recorded.scripts) {
    assert.equal(script.includes(TOKEN), false, 'no script may carry the token')
    assert.equal(looksLikeLeakedCredential(script), false)
  }
})

test('a clone that keeps `.git` but fails is not a success', () => {
  // The exact shape the old pipeline produced: a status-masked failure with a
  // leftover directory. The reported flags are contradictory on purpose.
  const proof = parseCloneOutput(clonedOutput({ clone_rc: '1', cloned: 'yes' }), 1)
  assert.equal(proof.cloned, false)
  assert.equal(proof.reason, 'exit_nonzero')
  assert.equal(proof.headCommit, null)
})

test('a partial clone with no valid HEAD is not a success', () => {
  const noHead = parseCloneOutput(clonedOutput({ head_ok: 'no', head_commit: 'none', cloned: 'yes' }), 0)
  assert.equal(noHead.cloned, false)
  assert.equal(noHead.reason, 'no_head')
  const noTree = parseCloneOutput(clonedOutput({ work_tree: 'no', cloned: 'yes' }), 0)
  assert.equal(noTree.cloned, false)
  assert.equal(noTree.reason, 'no_work_tree')
  // An empty repository is legitimate only when the branch is genuinely unborn.
  const unborn = parseCloneOutput(clonedOutput({ head_ok: 'no', head_commit: 'none', unborn: 'yes' }), 0)
  assert.equal(unborn.cloned, true)
  assert.equal(unborn.headCommit, null)
})

test('a clone verdict cannot be faked by echoing cloned=yes', () => {
  const noFields = parseCloneOutput('cloned=yes\n', 0)
  assert.equal(noFields.cloned, false, 'missing facts are a failure, not a pass')
  const bogusCommit = parseCloneOutput(clonedOutput({ head_commit: 'HEAD' }), 0)
  assert.equal(bogusCommit.cloned, false)
})

test('an unreadable clone transport is not a success', async () => {
  const { deps } = fakeDeps({ clone: { stdout: '', exitCode: null } })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'clone')
  assert.equal(outcome.status, 502)
})

test('a credential directory that is not private stops the clone', async () => {
  const { deps, recorded } = fakeDeps({ dirMode: '755' })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'permissions')
  assert.equal(outcome.status, 503)
  assert.equal(recorded.writes.length, 0, 'nothing is written into a world-readable directory')
  assert.equal(recorded.scripts.some((s) => s.includes('git clone')), false, 'the clone never runs')
})

test('a mode the sandbox does not honour stops the clone', async () => {
  const { deps, recorded } = fakeDeps({ writeResult: () => ({ ok: false, mode: 0o644 }) })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'permissions')
  assert.match(outcome.message, /0o644/)
  assert.match(outcome.message, /0o600/)
  assert.equal(recorded.scripts.some((s) => s.includes('git clone')), false)
  // The partial credential is scrubbed on the way out.
  assert.equal(recorded.scripts.some((s) => s.includes('scrubbed=')), true)
})

test('a helper that cannot be made executable stops the clone', async () => {
  const { deps } = fakeDeps({
    writeResult: (_path, mode) => (mode === 0o700 ? { ok: false, mode: 0o644 } : { ok: true, mode }),
  })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'permissions')
})

test('an unconfirmed scrub outranks a successful clone', async () => {
  const { deps } = fakeDeps({ scrub: 'scrubbed=no\n' })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'cleanup')
  assert.equal(outcome.status, 500)
  assert.match(outcome.message, /not provisioned/)
})

test('a scrub that throws is an unconfirmed scrub', async () => {
  const { deps } = fakeDeps({})
  const throwing: ProvisionDeps = {
    writeSecureFile: deps.writeSecureFile,
    runShell: async (script) => {
      if (script.includes('scrubbed=')) throw new Error('transport down')
      return deps.runShell(script)
    },
  }
  const outcome = await provisionRepository(throwing, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'cleanup')
})

test('the private directory is proven before anything is written into it', async () => {
  const { deps, recorded } = fakeDeps({ dirMode: '755' })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  assert.equal(recorded.writes.length, 0, 'no credential is written into an unproven directory')
  assert.match(recorded.scripts[0], /dir_mode=/)
  // The directory step both removes a leftover path and reports the mode it got,
  // so a stale or symlinked directory cannot be inherited from a previous attempt.
  assert.match(recorded.scripts[0], /rm -rf /)
  assert.match(recorded.scripts[0], /mkdir -m 700 /)
  assert.match(recorded.scripts[0], /stat -c %a /)
})

test('an unconfirmed scrub outranks a directory that could not be made private', async () => {
  const { deps, recorded } = fakeDeps({ dirMode: '755', scrub: 'scrubbed=no\n' })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'cleanup')
  assert.equal(outcome.status, 500)
  assert.match(outcome.message, /may still hold the credential/)
  // The earlier permission verdict is not what the caller sees.
  assert.doesNotMatch(outcome.message, /^refusing to store/)
  assert.equal(recorded.scripts.some((script) => script.includes('scrubbed=')), true)
})

test('an unconfirmed scrub outranks a failed credential write', async () => {
  const { deps } = fakeDeps({
    writeResult: (path, mode) => (mode === 0o600 ? { ok: false, mode: 0o644 } : { ok: true, mode }),
    scrub: 'scrubbed=no\n',
  })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'cleanup')
  assert.equal(outcome.status, 500)
  assert.match(outcome.message, /the credential could not be written with a verified mode/)
})

test('an unconfirmed scrub outranks a failed helper write', async () => {
  const { deps } = fakeDeps({
    writeResult: (path, mode) => (mode === 0o700 ? { ok: false, mode: null } : { ok: true, mode }),
    scrub: 'scrubbed=no\n',
  })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'cleanup')
  assert.equal(outcome.status, 500)
  assert.match(outcome.message, /the helper could not be written with a verified mode/)
})

test('a scrub that reports yes without exiting zero is not a confirmation', async () => {
  const { deps } = fakeDeps({
    writeResult: () => ({ ok: false, mode: 0o644 }),
  })
  const halfCleanup: ProvisionDeps = {
    writeSecureFile: deps.writeSecureFile,
    runShell: async (script) => {
      if (script.includes('scrubbed=')) return { exitCode: 1, stdout: 'scrubbed=yes\n', stderr: '' }
      return deps.runShell(script)
    },
  }
  const outcome = await provisionRepository(halfCleanup, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'cleanup')
  assert.equal(outcome.status, 500)
})

test('a throw before the credential is written still ends in the scrub verdict', async () => {
  const { deps } = fakeDeps({})
  const throwing: ProvisionDeps = {
    writeSecureFile: deps.writeSecureFile,
    runShell: async (script) => {
      if (script.includes('dir_mode=')) throw new Error('transport down')
      return deps.runShell(script)
    },
  }
  const outcome = await provisionRepository(throwing, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'clone')
  assert.equal(outcome.status, 502)
  assert.match(outcome.message, /confirmed clean/)
})

test('a throw with an unconfirmed scrub is reported as an unconfirmed cleanup', async () => {
  const { deps } = fakeDeps({})
  let calls = 0
  const throwing: ProvisionDeps = {
    writeSecureFile: deps.writeSecureFile,
    runShell: async (script) => {
      calls += 1
      if (script.includes('dir_mode=') || script.includes('scrubbed=')) {
        throw new Error('transport down')
      }
      return deps.runShell(script)
    },
  }
  const outcome = await provisionRepository(throwing, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'cleanup')
  assert.equal(outcome.status, 500)
  assert.equal(calls, 2)
})

test('no unconfirmed cleanup can produce a provisioned outcome', async () => {
  const failures = [
    fakeDeps({ dirMode: '755', scrub: 'scrubbed=no\n' }),
    fakeDeps({ writeResult: (_p, mode) => ({ ok: mode !== 0o600, mode }), scrub: 'scrubbed=no\n' }),
    fakeDeps({ writeResult: (_p, mode) => ({ ok: mode !== 0o700, mode }), scrub: 'scrubbed=no\n' }),
    fakeDeps({ scrub: 'scrubbed=no\n' }),
  ]
  for (const { deps } of failures) {
    const outcome = await provisionRepository(deps, input)
    assert.notEqual(outcome.kind, 'provisioned')
    assert.equal(outcome.kind, 'refused')
  }
})

test('the route neither inserts a project nor claims a scrub before the refusal check', () => {
  const refusal = route.indexOf("if (outcome.kind === 'refused')")
  const insert = route.indexOf('INSERT INTO projects')
  const claim = route.indexOf('credentialsScrubbed: true')
  assert.ok(refusal > 0, 'the refusal branch must exist')
  assert.ok(refusal < insert, 'the refusal must precede the insert')
  assert.ok(refusal < claim, 'the refusal must precede the scrub claim')
  // One exit path only: no other place decides that a project is provisioned.
  assert.equal(route.includes("kind === 'provisioned'"), false)
})

test('a failed clone still scrubs the credential', async () => {
  const { deps, recorded } = fakeDeps({
    clone: { stdout: clonedOutput({ clone_rc: '128', work_tree: 'no', head_ok: 'no' }), exitCode: 128 },
  })
  const outcome = await provisionRepository(deps, input)
  assert.equal(outcome.kind, 'refused')
  if (outcome.kind !== 'refused') return
  assert.equal(outcome.stage, 'clone')
  assert.match(outcome.message, /not provisioned/)
  const scrubRuns = recorded.scripts.filter((s) => s.includes('scrubbed='))
  assert.equal(scrubRuns.length >= 1, true)
})

test('the route writes the project row only after a verified outcome', () => {
  const refusal = route.indexOf("outcome.kind === 'refused'")
  const insert = route.indexOf('INSERT INTO projects')
  assert.ok(refusal > 0, 'the refusal branch exists')
  assert.ok(insert > refusal, 'no project row is written for a refused outcome')
  assert.match(route, /if \(outcome\.kind === 'refused'\) \{\n\s+return safeFailure\(outcome\.status, outcome\.message, secretList\)/)
  assert.match(route, /provisionRepository\(/)
})

test('the route stores the credential in the sandbox filesystem only', () => {
  assert.doesNotMatch(route, /x-access-token/i)
  assert.doesNotMatch(route, /cloneUrl/)
  assert.doesNotMatch(route, /clonePreview/)
  assert.doesNotMatch(route, /serverError\(/)
  assert.doesNotMatch(route, /fs\.writeFile\(paths\.secretPath, session\.gh_token/)
  assert.match(route, /writeSecureFile: \(target, content, mode\) => secureWrite\(channel, target, content, mode\)/)
  assert.match(route, /runShell: \(script\) => runShellCapture\(sandbox, script\)/)
  assert.match(route, /function safeFailure\(status: number, message: string, secrets/)
  assert.match(route, /credentialsScrubbed: true/)
})

test('the route fails closed when the safe channel is missing or unverifiable', () => {
  assert.match(route, /typeof channel\.writeFiles !== 'function'/)
  assert.match(route, /typeof channel\.fs\?\.chmod !== 'function'/)
  assert.match(route, /typeof channel\.fs\?\.stat !== 'function'/)
  assert.match(route, /credential transport unavailable/)
  const guard = route.indexOf("typeof channel.writeFiles !== 'function'")
  const flow = route.indexOf('await provisionRepository(')
  assert.ok(guard > 0 && guard < flow, 'the guard runs before any write or clone')
  // The SDK shape is bound at compile time, so a drift breaks typecheck:api.
  assert.match(route, /const channel: SecureFileChannel = sandbox/)
})

test('the credential is created with its mode, not narrowed afterwards', () => {
  // The write helper lives in its own module so it can be exercised without an SDK.
  assert.match(channel, /await channel\.writeFiles\(\[\{ path, content, mode \}\]\)/)
  assert.match(channel, /const observed = \(await channel\.fs\.stat\(path\)\)\.mode & PERMISSION_BITS/)
  assert.match(channel, /return \{ ok: observed === mode, mode: observed \}/)
  assert.equal(channel.includes('chmodQuiet'), false, 'no silent chmod')
  // The mode this module requires must exist in the SDK's own write descriptor.
  assert.match(channel, /type SdkWriteMode = Pick<SdkWriteDescriptor, 'mode'>\['mode'\]/)
  assert.equal(channel.includes('writeFile(path, content, mode)'), false, 'no assumed mode argument')
})

test('the route refuses a state-changing call without a matching Origin', () => {
  assert.match(route, /import \{[^}]*originOkStrict[^}]*\} from '\.\.\/http\.js'/)
  assert.match(route, /if \(!originOkStrict\(req\)\) return badRequest\('Invalid origin'\)/)
  assert.ok(
    route.indexOf('originOkStrict(req)') < route.indexOf('createProjectSandbox('),
    'the origin guard runs before a sandbox is created',
  )
})
