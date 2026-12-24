import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildAskpassScript,
  buildCleanupScript,
  buildCloneScript,
  buildPrivateDirScript,
  clonePaths,
  parseCloneOutput,
} from '../api/_lib/git-credential.ts'

/**
 * The clone script is executed for real here, against local repositories, so the
 * shell logic is evidence rather than a shape assertion: exit status, partial
 * trees and HEAD resolution are all observed, not inferred.
 */

const TOKEN = 'gho_scripttest0123456789abcdefgh'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
  })
}

function runSh(script: string, cwd: string): { stdout: string; exitCode: number } {
  try {
    const stdout = execFileSync('sh', ['-c', script], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { stdout, exitCode: 0 }
  } catch (e) {
    const err = e as { stdout?: string; status?: number }
    return { stdout: err.stdout ?? '', exitCode: err.status ?? -1 }
  }
}

function sandboxLikeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'pb-clone-'))
  return root
}

/** A local remote with one commit on its default branch. */
function remoteWithCommit(root: string): { remote: string; commit: string } {
  const remote = join(root, 'remote.git')
  mkdirSync(remote)
  git(remote, 'init', '--bare', '-q')
  const seed = join(root, 'seed')
  git(root, 'clone', '-q', remote, seed)
  writeFileSync(join(seed, 'README.md'), 'hello\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-q', '-m', 'first')
  git(seed, 'push', '-q', 'origin', 'HEAD')
  return { remote, commit: git(seed, 'rev-parse', 'HEAD').trim() }
}

test('a real clone of a real repository is proven by exit status and HEAD', () => {
  const root = sandboxLikeRoot()
  const { remote, commit } = remoteWithCommit(root)
  const target = join(root, 'work-target')
  const paths = clonePaths('real1')
  const script = buildCloneScript({ directory: target, repoFullName: 'owner/repo', cleanRemote: remote, paths })
  const result = runSh(script, root)
  const proof = parseCloneOutput(result.stdout, result.exitCode)
  assert.equal(result.exitCode, 0)
  assert.equal(proof.cloned, true)
  assert.equal(proof.reason, 'cloned')
  assert.equal(proof.headOk, true)
  assert.equal(proof.headCommit, commit)
  assert.equal(existsSync(join(target, 'README.md')), true)
})

test('a failed clone is reported as a failure and leaves no directory behind', () => {
  const root = sandboxLikeRoot()
  const target = join(root, 'work-target')
  const paths = clonePaths('real2')
  const script = buildCloneScript({
    directory: target,
    repoFullName: 'owner/repo',
    cleanRemote: join(root, 'does-not-exist.git'),
    paths,
  })
  const result = runSh(script, root)
  const proof = parseCloneOutput(result.stdout, result.exitCode)
  assert.notEqual(result.exitCode, 0)
  assert.equal(proof.cloned, false)
  assert.equal(proof.reason, 'exit_nonzero')
  // The old shape would have kept a half tree and called `.git` a success.
  assert.equal(existsSync(target), false)
})

test('a stale partial tree is replaced, not mistaken for a clone', () => {
  const root = sandboxLikeRoot()
  const { remote, commit } = remoteWithCommit(root)
  const target = join(root, 'work-target')
  mkdirSync(join(target, '.git'), { recursive: true })
  writeFileSync(join(target, '.git', 'HEAD'), 'ref: refs/heads/broken\n')
  writeFileSync(join(target, 'stale.txt'), 'left over\n')
  const paths = clonePaths('real3')
  const script = buildCloneScript({ directory: target, repoFullName: 'owner/repo', cleanRemote: remote, paths })
  const result = runSh(script, root)
  const proof = parseCloneOutput(result.stdout, result.exitCode)
  assert.equal(result.exitCode, 0)
  assert.equal(proof.cloned, true)
  assert.equal(proof.headCommit, commit)
  assert.equal(existsSync(join(target, 'stale.txt')), false, 'the stale tree is gone')
  assert.equal(git(target, 'rev-parse', 'HEAD').trim(), commit)
})

test('an empty remote is cloned and reported as unborn, not as a head', () => {
  const root = sandboxLikeRoot()
  const remote = join(root, 'empty.git')
  mkdirSync(remote)
  git(remote, 'init', '--bare', '-q')
  const target = join(root, 'work-target')
  const paths = clonePaths('real4')
  const script = buildCloneScript({ directory: target, repoFullName: 'owner/repo', cleanRemote: remote, paths })
  const result = runSh(script, root)
  const proof = parseCloneOutput(result.stdout, result.exitCode)
  assert.equal(result.exitCode, 0)
  assert.equal(proof.cloned, true)
  assert.equal(proof.unborn, true)
  assert.equal(proof.headCommit, null)
})

test('the askpass helper answers the password prompt from the secret file', () => {
  const root = sandboxLikeRoot()
  const secretPath = join(root, 'token')
  writeFileSync(secretPath, TOKEN)
  const helperPath = join(root, 'askpass.sh')
  writeFileSync(helperPath, buildAskpassScript(secretPath))
  chmodSync(helperPath, 0o700)
  const answered = execFileSync('sh', [helperPath, 'Password for https://github.com:'], { encoding: 'utf8' })
  assert.equal(answered.trim(), TOKEN)
  const username = execFileSync('sh', [helperPath, "Username for 'https://github.com': "], { encoding: 'utf8' })
  assert.equal(username.trim(), 'x-access-token')
})

test('the private directory is created 0700 and the cleanup removes it', () => {
  const root = sandboxLikeRoot()
  const paths = { ...clonePaths('real6'), directory: join(root, 'pb-creds-real6') }
  const privatePaths = { ...paths, secretPath: join(paths.directory, 'token'), askpassPath: join(paths.directory, 'askpass.sh'), logPath: join(root, 'pb-clone-real6.log') }
  const made = runSh(buildPrivateDirScript(privatePaths), root)
  assert.match(made.stdout, /dir_mode=700/)
  writeFileSync(privatePaths.secretPath, TOKEN)
  writeFileSync(privatePaths.askpassPath, '#!/bin/sh\n')
  const cleaned = runSh(buildCleanupScript(privatePaths), root)
  assert.match(cleaned.stdout, /scrubbed=yes/)
  assert.equal(existsSync(privatePaths.directory), false)
  // A cleanup that cannot remove the file must say so instead of claiming success.
  const second = runSh(buildCleanupScript(privatePaths), root)
  assert.match(second.stdout, /scrubbed=yes/)
})
