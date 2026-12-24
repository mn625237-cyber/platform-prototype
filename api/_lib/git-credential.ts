/**
 * How a repository is cloned with a user credential, without ever putting the
 * credential into a command line, a URL, or a stream.
 *
 * The token is written into the sandbox through the filesystem API and read by a
 * `GIT_ASKPASS` helper. Everything the shell sees is a path, so argv, stdout and
 * stderr can be logged as they are without exposing the credential; the helper
 * and the secret file are removed right after the clone.
 *
 * Kept import-free so the shapes are asserted directly by the test runner.
 */

export type ClonePaths = { secretPath: string; askpassPath: string }

const SAFE_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** Only a validated `owner/repo` may reach a shell string. */
export function isSafeRepoFullName(value: unknown): value is string {
  return typeof value === 'string' && SAFE_REPO.test(value)
}

export function clonePaths(id: string): ClonePaths {
  if (!/^[A-Za-z0-9]+$/.test(id)) throw new Error('invalid credential id')
  return {
    secretPath: `/tmp/pb-cred-${id}`,
    askpassPath: `/tmp/pb-askpass-${id}.sh`,
  }
}

/**
 * The helper answers git's username prompt with a constant and its password
 * prompt by printing the secret file. It holds no secret of its own.
 */
export function buildAskpassScript(secretPath: string): string {
  return [
    '#!/bin/sh',
    'case "$1" in',
    '  *sername*) printf "%s\\n" x-access-token ;;',
    `  *) cat "${secretPath}" ;;`,
    'esac',
    '',
  ].join('\n')
}

export function buildCloneScript(input: {
  directory: string
  repoFullName: string
  cleanRemote: string
  paths: ClonePaths
}): string {
  if (!isSafeRepoFullName(input.repoFullName)) throw new Error('unsupported repository name')
  const { directory, cleanRemote, paths } = input
  return `set -e
export GIT_TERMINAL_PROMPT=0
export GIT_ASKPASS="${paths.askpassPath}"
export GIT_ASKPASS_REQUIRE=force
mkdir -p "$(dirname "${directory}")"
if [ ! -d "${directory}/.git" ]; then
  git clone "${cleanRemote}" "${directory}" 2>&1 | tail -5
fi
if [ -d "${directory}/.git" ]; then
  git -C "${directory}" remote set-url origin "${cleanRemote}" >/dev/null 2>&1 || true
  git -C "${directory}" config --local --unset-all credential.helper >/dev/null 2>&1 || true
fi
printf 'cloned=%s\\n' "$([ -d "${directory}/.git" ] && echo yes || echo no)"
`
}

/** Removes the credential and the helper, and reports whether the file is gone. */
export function buildCleanupScript(paths: ClonePaths): string {
  return `rm -f "${paths.secretPath}" "${paths.askpassPath}"
if [ -e "${paths.secretPath}" ] || [ -e "${paths.askpassPath}" ]; then
  printf 'scrubbed=no\\n'
  exit 1
fi
printf 'scrubbed=yes\\n'
`
}

/**
 * A guard the tests use as a negative control: any shape that could carry a
 * credential into a stream or an argv must be rejected before it is executed.
 */
export function looksLikeLeakedCredential(text: string): boolean {
  if (typeof text !== 'string') return false
  return (
    /x-access-token:/i.test(text) ||
    /gh[pousr]_[A-Za-z0-9]{16,}/.test(text) ||
    /github_pat_[A-Za-z0-9_]{20,}/.test(text) ||
    /https?:\/\/[^\s/@:]+:[^\s/@:]+@/i.test(text)
  )
}
