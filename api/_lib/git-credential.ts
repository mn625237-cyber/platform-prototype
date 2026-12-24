/**
 * How a repository is cloned with a user credential, without ever putting the
 * credential into a command line, a URL, or a stream.
 *
 * The token is written into the sandbox through the filesystem API and read by a
 * `GIT_ASKPASS` helper. Everything the shell sees is a path, so argv, stdout and
 * stderr can be logged as they are without exposing the credential; the helper
 * and the secret file are removed right after the clone.
 *
 * Two rules shape this module:
 *
 * 1. A clone is proven, never assumed. `git clone` runs without a pipeline, its
 *    exit code is captured, and success additionally requires a working tree plus
 *    a resolvable HEAD (or a legitimately unborn branch on an empty remote). The
 *    verdict is recomputed here from those independent facts, so a mistake in the
 *    shell cannot become a false success.
 * 2. The credential lives inside a directory created `0700` whose mode is read
 *    back, so the file is unreachable to other users in the sandbox even when the
 *    write channel applies the file mode after creating the file.
 *
 * Kept import-free so the shapes are asserted directly by the test runner.
 */

export type ClonePaths = { directory: string; secretPath: string; askpassPath: string; logPath: string }

const SAFE_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** Only a validated `owner/repo` may reach a shell string. */
export function isSafeRepoFullName(value: unknown): value is string {
  return typeof value === 'string' && SAFE_REPO.test(value)
}

export function clonePaths(id: string): ClonePaths {
  if (!/^[A-Za-z0-9]+$/.test(id)) throw new Error('invalid credential id')
  const directory = `/tmp/pb-creds-${id}`
  return {
    directory,
    secretPath: `${directory}/token`,
    askpassPath: `${directory}/askpass.sh`,
    logPath: `/tmp/pb-clone-${id}.log`,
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

/**
 * Creates the credential directory exclusively and reports the mode the sandbox
 * actually applied, so the caller can refuse to write into a directory anyone can
 * read. Contains no secret, so its output is safe to keep.
 */
export function buildPrivateDirScript(paths: ClonePaths): string {
  return `rm -rf "${paths.directory}"
mkdir -m 700 "${paths.directory}" || exit 1
printf 'dir_mode=%s\\n' "$(stat -c %a "${paths.directory}" 2>/dev/null || echo unknown)"
`
}

/**
 * Clones without a pipeline so the exit code survives, then proves the result.
 *
 * A half-cloned directory is removed rather than reused: `-d .git` on a partial
 * tree is exactly the false positive this script exists to rule out.
 */
export function buildCloneScript(input: {
  directory: string
  repoFullName: string
  cleanRemote: string
  paths: ClonePaths
}): string {
  if (!isSafeRepoFullName(input.repoFullName)) throw new Error('unsupported repository name')
  const { directory, cleanRemote, paths } = input
  return `set -u
umask 077
export GIT_TERMINAL_PROMPT=0
export GIT_ASKPASS="${paths.askpassPath}"
export GIT_ASKPASS_REQUIRE=force
mkdir -p "$(dirname "${directory}")"
rm -rf "${directory}"
git clone "${cleanRemote}" "${directory}" >"${paths.logPath}" 2>&1
clone_rc=$?
work_tree=no
head_ok=no
unborn=no
head_commit=none
if [ "$clone_rc" -eq 0 ]; then
  if [ "$(git -C "${directory}" rev-parse --is-inside-work-tree 2>/dev/null)" = "true" ]; then
    work_tree=yes
  fi
  if [ "$work_tree" = "yes" ]; then
    if head_commit="$(git -C "${directory}" rev-parse --verify --quiet HEAD 2>/dev/null)"; then
      head_ok=yes
    elif git -C "${directory}" symbolic-ref -q HEAD >/dev/null 2>&1; then
      if [ "$(git -C "${directory}" rev-list --all --count 2>/dev/null || echo unknown)" = "0" ]; then
        unborn=yes
      fi
    fi
    git -C "${directory}" remote set-url origin "${cleanRemote}" >/dev/null 2>&1 || true
    git -C "${directory}" config --local --unset-all credential.helper >/dev/null 2>&1 || true
  fi
fi
cloned=no
if [ "$clone_rc" -eq 0 ] && [ "$work_tree" = "yes" ] && { [ "$head_ok" = "yes" ] || [ "$unborn" = "yes" ]; }; then
  cloned=yes
fi
if [ "$cloned" = "no" ]; then
  rm -rf "${directory}"
fi
printf 'clone_rc=%s\\n' "$clone_rc"
printf 'work_tree=%s\\n' "$work_tree"
printf 'head_ok=%s\\n' "$head_ok"
printf 'unborn=%s\\n' "$unborn"
printf 'head_commit=%s\\n' "$head_commit"
printf 'cloned=%s\\n' "$cloned"
printf 'detail:\\n'
tail -5 "${paths.logPath}" 2>/dev/null || true
rm -f "${paths.logPath}"
if [ "$cloned" != "yes" ]; then
  exit 1
fi
exit 0
`
}

/** Removes the credential, the helper and the private directory, then proves it. */
export function buildCleanupScript(paths: ClonePaths): string {
  return `rm -rf "${paths.directory}"
rm -f "${paths.logPath}"
if [ -e "${paths.directory}" ] || [ -e "${paths.secretPath}" ] || [ -e "${paths.askpassPath}" ]; then
  printf 'scrubbed=no\\n'
  exit 1
fi
printf 'scrubbed=yes\\n'
`
}

export type CloneProof = {
  cloned: boolean
  exitCode: number | null
  reason: 'cloned' | 'exit_nonzero' | 'no_work_tree' | 'no_head' | 'unreadable'
  workTree: boolean
  headOk: boolean
  unborn: boolean
  headCommit: string | null
  detail: string
}

function field(output: string, name: string): string | null {
  const match = new RegExp(`^${name}=(.*)$`, 'm').exec(output)
  return match ? match[1].trim() : null
}

/**
 * Recomputes the verdict from the individual facts instead of trusting the
 * script's own `cloned=` line: a missing or contradictory field is a failure.
 */
export function parseCloneOutput(stdout: string, exitCode: number | null): CloneProof {
  const reported = Number(field(stdout, 'clone_rc'))
  const workTree = field(stdout, 'work_tree') === 'yes'
  const headOk = field(stdout, 'head_ok') === 'yes'
  const unborn = field(stdout, 'unborn') === 'yes'
  const rawCommit = field(stdout, 'head_commit')
  const headCommit =
    rawCommit && rawCommit !== 'none' && /^[0-9a-f]{40,64}$/.test(rawCommit) ? rawCommit : null
  const detailIndex = stdout.indexOf('detail:')
  const detail = (detailIndex >= 0 ? stdout.slice(detailIndex + 'detail:'.length) : '').trim().slice(0, 300)

  const exitOk = exitCode === 0 && Number.isFinite(reported) && reported === 0
  const headProven = headOk && headCommit !== null
  const cloned = exitOk && workTree && (headProven || unborn)

  const reason: CloneProof['reason'] = cloned
    ? 'cloned'
    : exitCode === null
      ? 'unreadable'
      : !exitOk
        ? 'exit_nonzero'
        : !workTree
          ? 'no_work_tree'
          : 'no_head'

  return {
    cloned,
    exitCode: Number.isFinite(reported) ? reported : exitCode,
    reason,
    workTree,
    headOk,
    unborn,
    // A commit is evidence only for a clone that was accepted.
    headCommit: cloned && headProven ? headCommit : null,
    detail,
  }
}

export type ProvisionDeps = {
  /**
   * Creates a file with the given mode and returns the mode the sandbox reports
   * back, so a channel that silently ignores permissions is caught instead of
   * trusted.
   */
  writeSecureFile(path: string, content: string, mode: number): Promise<{ ok: boolean; mode: number | null }>
  runShell(script: string): Promise<{ exitCode: number | null; stdout: string; stderr: string }>
}

export type ProvisionOutcome =
  | { kind: 'provisioned'; headCommit: string | null; unborn: boolean; detail: string }
  | { kind: 'refused'; stage: 'permissions' | 'clone' | 'cleanup'; status: 500 | 502 | 503; message: string }

function modeText(mode: number): string {
  return `0o${mode.toString(8)}`
}

type ProvisionInput = {
  directory: string
  repoFullName: string
  cleanRemote: string
  token: string
  paths: ClonePaths
}

/**
 * The one path to a provisioned repository: an exclusive directory, a credential
 * and a helper with verified modes, a clone with proof, a scrub with proof. Any
 * unconfirmed step refuses, so a caller that inserts a project row only on
 * `provisioned` cannot record an unproven state.
 */
export async function provisionRepository(
  deps: ProvisionDeps,
  input: ProvisionInput,
): Promise<ProvisionOutcome> {
  const { paths } = input

  // `scrubbed=yes` alone is not a verdict: the script must also have exited zero,
  // or an unreadable transport could report half a cleanup as success.
  const scrub = async (): Promise<boolean> => {
    try {
      const result = await deps.runShell(buildCleanupScript(paths))
      return result.exitCode === 0 && /(^|\n)scrubbed=yes(\n|$)/.test(result.stdout)
    } catch {
      return false
    }
  }

  /**
   * An unconfirmed cleanup outranks whatever happened before it: a credential that
   * may still sit in the sandbox is a worse state than a permission error, so the
   * earlier verdict must never reach the caller instead of this one.
   */
  const cleanupRefusal = (cause: string): ProvisionOutcome => ({
    kind: 'refused',
    stage: 'cleanup',
    status: 500,
    message: `credential cleanup could not be confirmed after ${cause}; the project is not provisioned and the sandbox may still hold the credential`,
  })

  const refuseAfterScrub = async (
    outcome: ProvisionOutcome,
    cause: string,
  ): Promise<ProvisionOutcome> => ((await scrub()) ? outcome : cleanupRefusal(cause))

  const run = async (): Promise<ProvisionOutcome> => {
    const dir = await deps.runShell(buildPrivateDirScript(paths))
    if (!/dir_mode=700/.test(dir.stdout)) {
      return await refuseAfterScrub(
        {
          kind: 'refused',
          stage: 'permissions',
          status: 503,
          message: 'refusing to store a credential in a directory that could not be made private',
        },
        'the private directory could not be created',
      )
    }

    const secretWritten = await deps.writeSecureFile(paths.secretPath, input.token, 0o600)
    if (!secretWritten.ok) {
      return await refuseAfterScrub(
        {
          kind: 'refused',
          stage: 'permissions',
          status: 503,
          message: `refusing to clone: credential mode is ${secretWritten.mode === null ? 'unknown' : modeText(secretWritten.mode)} instead of ${modeText(0o600)}`,
        },
        'the credential could not be written with a verified mode',
      )
    }

    const helperWritten = await deps.writeSecureFile(
      paths.askpassPath,
      buildAskpassScript(paths.secretPath),
      0o700,
    )
    if (!helperWritten.ok) {
      return await refuseAfterScrub(
        {
          kind: 'refused',
          stage: 'permissions',
          status: 503,
          message: `refusing to clone: helper mode is ${helperWritten.mode === null ? 'unknown' : modeText(helperWritten.mode)} instead of ${modeText(0o700)}`,
        },
        'the helper could not be written with a verified mode',
      )
    }

    let proof: CloneProof
    try {
      const cloned = await deps.runShell(
        buildCloneScript({
          directory: input.directory,
          repoFullName: input.repoFullName,
          cleanRemote: input.cleanRemote,
          paths,
        }),
      )
      proof = parseCloneOutput(cloned.stdout, cloned.exitCode)
    } catch {
      proof = {
        cloned: false,
        exitCode: null,
        reason: 'unreadable',
        workTree: false,
        headOk: false,
        unborn: false,
        headCommit: null,
        detail: '',
      }
    }

    // The scrub verdict outranks everything: a credential that may still exist is a
    // worse state than a failed clone and must never be reported as provisioned.
    if (!(await scrub())) {
      return {
        kind: 'refused',
        stage: 'cleanup',
        status: 500,
        message: `credential cleanup could not be confirmed; the project is not provisioned${proof.detail ? ` (${proof.detail})` : ''}`,
      }
    }
    if (!proof.cloned) {
      return {
        kind: 'refused',
        stage: 'clone',
        status: 502,
        message: `repository clone failed (${proof.reason}); the project is not provisioned${proof.detail ? `: ${proof.detail}` : ''}`,
      }
    }

    return { kind: 'provisioned', headCommit: proof.headCommit, unborn: proof.unborn, detail: proof.detail }
  }

  try {
    return await run()
  } catch {
    // An exception leaves the credential in an unknown state, so the scrub decides:
    // a failed scrub is reported as an unconfirmed cleanup, never as a clone error.
    if (await scrub()) {
      return {
        kind: 'refused',
        stage: 'clone',
        status: 502,
        message: 'provisioning stopped unexpectedly, and the sandbox is confirmed clean; the project is not provisioned',
      }
    }
    return cleanupRefusal('an unexpected failure')
  }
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
