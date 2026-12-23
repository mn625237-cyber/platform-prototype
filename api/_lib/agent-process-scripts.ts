/**
 * Shell building blocks for verifying and stopping exactly one task's agent.
 *
 * Scope proof: the launcher runs under `setsid`, so the task becomes a session
 * and process-group leader; the pid file records that group id. Every check and
 * every signal below targets `pgid` only, so unrelated processes in the sandbox
 * (another task, a manual `opencode` run) are never touched.
 */

export function quoteShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export const SAFE_AGENT_KEY = /^[A-Za-z0-9-]+$/

export function buildAgentPaths(token: string): { pidFile: string; scriptPath: string } {
  if (!SAFE_AGENT_KEY.test(token)) throw new Error('Invalid agent token')
  return { pidFile: `/tmp/pb-agent-${token}.pid`, scriptPath: `/tmp/pb-agent-${token}.sh` }
}

export function buildAgentLauncherInstallScript(params: {
  scriptPath: string
  pidFile: string
  directory: string
}): string {
  return [
    `cat > ${quoteShell(params.scriptPath)} <<'PB_LAUNCHER'`,
    '#!/bin/sh',
    'PATH="$HOME/.local/bin:$PATH"',
    'export PATH',
    `cd ${quoteShell(params.directory)}`,
    `echo $$ > ${quoteShell(params.pidFile)}`,
    'exec opencode "$@"',
    'PB_LAUNCHER',
    `chmod +x ${quoteShell(params.scriptPath)}`,
    'if command -v setsid >/dev/null 2>&1; then echo "SCOPE=PGID"; else echo "SCOPE=NONE"; fi',
  ].join('\n')
}

/** Read-only: is any process of this task's group (zombies excluded) alive? */
export function buildAgentProbeScript(pidFile: string): string {
  return [
    'set -u',
    `pid_file=${quoteShell(pidFile)}`,
    'if [ ! -f "$pid_file" ]; then echo "STATE=UNKNOWN"; echo "REASON=no-pid-file"; exit 0; fi',
    'pgid=$(tr -dc \'0-9\' < "$pid_file" 2>/dev/null || true)',
    'if [ -z "$pgid" ]; then echo "STATE=UNKNOWN"; echo "REASON=bad-pid-file"; exit 0; fi',
    'if ! command -v ps >/dev/null 2>&1; then echo "STATE=UNKNOWN"; echo "REASON=no-ps"; exit 0; fi',
    'ps_out=$(ps -eo pid=,pgid=,stat= 2>/dev/null) || ps_out=""',
    'if [ -z "$ps_out" ]; then echo "STATE=UNKNOWN"; echo "REASON=ps-failed"; exit 0; fi',
    'printf \'%s\\n\' "$ps_out" | awk -v g="$pgid" \'',
    '  { total++; if ($2 == g) { inGroup++; if ($3 !~ /^Z/) alive++ } }',
    '  END {',
    '    if (total == 0) { print "STATE=UNKNOWN"; print "REASON=ps-empty"; exit }',
    '    printf "STATE=%s\\n", (alive > 0 ? "ALIVE" : "STOPPED")',
    '    printf "IN_GROUP=%d\\n", inGroup',
    '    printf "ALIVE=%d\\n", alive',
    '  }\'',
  ].join('\n')
}

/**
 * Read-only identity probe: who is in the group, in which session, since when,
 * and whether each member carries this launch's marker.
 *
 * The shell only *collects* raw /proc lines; every field is parsed in TypeScript
 * so a `comm` containing spaces or parentheses cannot shift the columns. A member
 * that ps reported but /proc could not describe is emitted with an empty body,
 * which invalidates the probe instead of silently dropping the member.
 */
export function buildAgentIdentityProbeScript(pidFile: string): string {
  return [
    'set -u',
    `pid_file=${quoteShell(pidFile)}`,
    'if [ ! -f "$pid_file" ]; then echo "STATE=NO_PID_FILE"; exit 0; fi',
    'pgid=$(tr -dc 0-9 < "$pid_file" 2>/dev/null || true)',
    'if [ -z "$pgid" ]; then echo "STATE=BAD_PID_FILE"; exit 0; fi',
    'echo "TARGET=$pgid"',
    'if ! command -v ps >/dev/null 2>&1; then echo "STATE=UNREADABLE"; exit 0; fi',
    'members=$(ps -eo pid=,pgid= 2>/dev/null | awk -v g="$pgid" \'$2 == g { print $1 }\')',
    'if [ -z "$members" ]; then echo "STATE=READABLE"; echo "EMPTY=1"; exit 0; fi',
    'for pid in $members; do',
    '  echo "STAT=$pid $(cat "/proc/$pid/stat" 2>/dev/null || true)"',
    '  echo "ENV=$pid $(tr \'\\0\' \'\\n\' < "/proc/$pid/environ" 2>/dev/null | sed -n \'s/^PB_LAUNCH_ID=//p\' | head -n 1)"',
    'done',
    'echo "STATE=READABLE"',
  ].join('\n')
}

export type IdentityMember = {
  pid: number
  pgid: number
  sessionId: number | null
  state: string
  startTime: number | null
  markerReadable: boolean
  launchMarker: string | null
}

export type IdentityProbe = {
  /** READABLE means ps and /proc were read for every member; anything else is not evidence. */
  state: 'READABLE' | 'NO_PID_FILE' | 'BAD_PID_FILE' | 'UNREADABLE'
  target: number | null
  members: IdentityMember[]
}

export type ProcStat = {
  state: string
  pgid: number
  sessionId: number
  startTime: number
}

/**
 * Parses a `/proc/<pid>/stat` line.
 *
 * `comm` is wrapped in parentheses and may itself contain spaces and
 * parentheses, so the fields are taken after the *last* `") "` in the line,
 * never after the first. From there: state, ppid, pgrp, session, tty, tpgid,
 * flags, minflt, cminflt, majflt, cmajflt, utime, stime, cutime, cstime,
 * priority, nice, threads, itrealvalue, starttime.
 */
export function parseProcStat(raw: string): ProcStat | null {
  const close = raw.lastIndexOf(') ')
  if (close < 0) return null
  const fields = raw.slice(close + 2).trim().split(/\s+/)
  if (fields.length < 20) return null
  const state = fields[0]
  const pgid = Number(fields[2])
  const sessionId = Number(fields[3])
  const startTime = Number(fields[19])
  if (state.length === 0) return null
  if (!Number.isInteger(pgid) || !Number.isInteger(sessionId) || !Number.isInteger(startTime)) return null
  return { state, pgid, sessionId, startTime }
}

/**
 * Builds the probe result. Any member whose identity cannot be read or parsed —
 * including its launch marker — makes the whole probe `UNREADABLE`: a partial
 * picture may never be used to decide that a group is ours.
 */
export function parseIdentityProbeOutput(stdout: string | null): IdentityProbe {
  const probe: IdentityProbe = { state: 'UNREADABLE', target: null, members: [] }
  if (stdout === null) return probe

  const stats = new Map<number, ProcStat | null>()
  const markers = new Map<number, string>()
  const declared = new Set<number>()
  let readable = false

  for (const line of stdout.split('\n')) {
    const trimmed = line.trimEnd()
    if (trimmed.startsWith('TARGET=')) {
      const value = trimmed.slice('TARGET='.length)
      probe.target = /^\d+$/.test(value) ? Number(value) : null
      continue
    }
    if (trimmed.startsWith('STATE=')) {
      const value = trimmed.slice('STATE='.length)
      if (value === 'READABLE') readable = true
      else if (value === 'NO_PID_FILE' || value === 'BAD_PID_FILE' || value === 'UNREADABLE') {
        probe.state = value
        return probe
      }
      continue
    }
    const statMatch = /^STAT=(\d+) ?(.*)$/.exec(trimmed)
    if (statMatch) {
      const pid = Number(statMatch[1])
      declared.add(pid)
      stats.set(pid, parseProcStat(statMatch[2] ?? ''))
      continue
    }
    const envMatch = /^ENV=(\d+) ?(.*)$/.exec(trimmed)
    if (envMatch) {
      const pid = Number(envMatch[1])
      declared.add(pid)
      const value = (envMatch[2] ?? '').trim()
      if (value.length > 0) markers.set(pid, value)
    }
  }

  if (!readable || probe.target === null) return probe

  const built: IdentityMember[] = []
  for (const pid of declared) {
    const stat = stats.get(pid)
    // ps reported this pid; without its /proc line the group is not describable.
    if (!stat) return probe
    const marker = markers.get(pid) ?? null
    built.push({
      pid,
      pgid: stat.pgid,
      sessionId: stat.sessionId,
      state: stat.state,
      startTime: stat.startTime,
      markerReadable: marker !== null,
      launchMarker: marker,
    })
  }

  if (built.some((member) => !member.markerReadable)) return probe
  if (built.some((member) => member.pgid !== probe.target)) return probe

  probe.members = built
  probe.state = 'READABLE'
  return probe
}

/**
 * Signals only the task's own process group; refuses unsafe group ids.
 *
 * When `expectedPgid` is given the pid file is re-read and the signal is refused
 * unless it still names exactly that group. This closes the window between the
 * ownership proof (which read the file) and the signal (which would otherwise
 * read it again, possibly after the agent rewrote it).
 */
export function buildAgentSignalScript(
  pidFile: string,
  signal: 'TERM' | 'KILL',
  expectedPgid?: number,
): string {
  const pinned = typeof expectedPgid === 'number' && Number.isInteger(expectedPgid) ? expectedPgid : null
  const pinnedLines =
    pinned === null
      ? []
      : [
          `expected=${pinned}`,
          'if [ "$pgid" != "$expected" ]; then',
          '  echo "RESULT=refused"',
          '  echo "REASON=target-changed"',
          '  echo "PGID=$pgid"',
          '  exit 0',
          'fi',
        ]
  return [
    'set -u',
    `pid_file=${quoteShell(pidFile)}`,
    'if [ ! -f "$pid_file" ]; then echo "RESULT=unknown"; echo "REASON=no-pid-file"; exit 0; fi',
    'pgid=$(tr -dc \'0-9\' < "$pid_file" 2>/dev/null || true)',
    'if [ -z "$pgid" ]; then echo "RESULT=unknown"; echo "REASON=bad-pid-file"; exit 0; fi',
    'if [ "$pgid" -le 1 ] 2>/dev/null || [ "$pgid" = "$$" ]; then echo "RESULT=unknown"; echo "REASON=unsafe-pgid"; exit 0; fi',
    ...pinnedLines,
    `if kill -${signal} -- "-$pgid" 2>/dev/null; then sent=sent`,
    `elif kill -${signal} "-$pgid" 2>/dev/null; then sent=sent`,
    'else sent=not-sent',
    'fi',
    'echo "RESULT=$sent"',
    'echo "PGID=$pgid"',
  ].join('\n')
}

export type ProbeOutput = {
  state: 'ALIVE' | 'STOPPED' | 'UNKNOWN'
  reason?: string
  inGroup?: number
  alive?: number
}

export function parseProbeOutput(stdout: string): ProbeOutput {
  const fields = new Map<string, string>()
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    const eq = trimmed.indexOf('=')
    if (eq > 0) fields.set(trimmed.slice(0, eq), trimmed.slice(eq + 1))
  }
  const num = (key: string): number | undefined => {
    const parsed = Number(fields.get(key))
    return Number.isFinite(parsed) ? parsed : undefined
  }
  const state = fields.get('STATE')
  if (state === 'ALIVE' || state === 'STOPPED') {
    return { state, reason: fields.get('REASON'), inGroup: num('IN_GROUP'), alive: num('ALIVE') }
  }
  return { state: 'UNKNOWN', reason: fields.get('REASON') ?? 'unparsable-output' }
}

export function parseSignalOutput(stdout: string): {
  result: 'sent' | 'not-sent' | 'unknown' | 'refused'
  pgid?: string
  reason?: string
} {
  const fields = new Map<string, string>()
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    const eq = trimmed.indexOf('=')
    if (eq > 0) fields.set(trimmed.slice(0, eq), trimmed.slice(eq + 1))
  }
  const result = fields.get('RESULT')
  if (result === 'sent' || result === 'not-sent') return { result, pgid: fields.get('PGID') }
  if (result === 'refused') return { result, pgid: fields.get('PGID'), reason: fields.get('REASON') }
  return { result: 'unknown', reason: fields.get('REASON') ?? 'unparsable-output' }
}

const DOWN_STATES = new Set(['stopped', 'failed', 'aborted'])
const UP_STATES = new Set(['running', 'pending', 'stopping', 'snapshotting'])

export function classifySandboxState(status: string | null | undefined): 'down' | 'up' | 'unknown' {
  if (typeof status !== 'string' || status.length === 0) return 'unknown'
  const normalized = status.toLowerCase()
  if (DOWN_STATES.has(normalized)) return 'down'
  if (UP_STATES.has(normalized)) return 'up'
  return 'unknown'
}

/**
 * Fail-closed decision table. Anything that is not proven becomes `unknown`,
 * which callers must treat as "keep the project reserved".
 */
export function decideLiveness(input: {
  sandboxStatus: string | null
  probeExitCode: number | null
  probeStdout: string | null
}): 'running' | 'stopped' | 'unknown' {
  const scope = classifySandboxState(input.sandboxStatus)
  if (scope === 'down') return 'stopped'
  if (scope !== 'up') return 'unknown'
  if (input.probeStdout === null || input.probeExitCode !== 0) return 'unknown'
  const parsed = parseProbeOutput(input.probeStdout)
  if (parsed.state === 'ALIVE') return 'running'
  if (parsed.state === 'STOPPED') return 'stopped'
  return 'unknown'
}
