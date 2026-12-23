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
 * A pid/pgid is only a number, so a group is never signalled on the strength of
 * `ps` membership alone. Fields are read from /proc (same clock as the intent
 * ticks recorded at launch), and `/proc/<pid>/stat` is parsed after dropping the
 * `comm` field, which may itself contain spaces or parentheses.
 */
export function buildAgentIdentityProbeScript(pidFile: string): string {
  return [
    'set -u',
    `pid_file=${quoteShell(pidFile)}`,
    'if [ ! -f "$pid_file" ]; then echo "STATE=NO_PID_FILE"; exit 0; fi',
    "pgid=$(tr -dc '0-9' < \"$pid_file\" 2>/dev/null || true)",
    'if [ -z "$pgid" ]; then echo "STATE=BAD_PID_FILE"; exit 0; fi',
    'echo "TARGET=$pgid"',
    'if ! command -v ps >/dev/null 2>&1; then echo "STATE=UNREADABLE"; exit 0; fi',
    'members=$(ps -eo pid=,pgid= 2>/dev/null | awk -v g="$pgid" \'$2 == g { print $1 }\')',
    'if [ -z "$members" ]; then echo "STATE=READABLE"; echo "EMPTY=1"; exit 0; fi',
    'for pid in $members; do',
    '  stat=$(cat "/proc/$pid/stat" 2>/dev/null || true)',
    '  if [ -z "$stat" ]; then echo "MEMBER=$pid|?|?|?|?|?"; continue; fi',
    '  rest=${stat#*) }',
    '  set -- $rest',
    '  state=$1',
    '  pgrp=$3',
    '  sid=$4',
    '  start=$20',
    '  marker=$(tr \'\\0\' \'\\n\' < "/proc/$pid/environ" 2>/dev/null | sed -n \'s/^PB_LAUNCH_ID=//p\' | head -n 1)',
    '  echo "MEMBER=$pid|$pgrp|$sid|$state|$start|$marker"',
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
  /** READABLE means ps and /proc were read; anything else is not evidence. */
  state: 'READABLE' | 'NO_PID_FILE' | 'BAD_PID_FILE' | 'UNREADABLE'
  target: number | null
  members: IdentityMember[]
}

function toInt (value: string | undefined): number | null {
  if (value === undefined) return null
  if (!/^\d+$/.test(value)) return null
  return Number(value)
}

/**
 * A member line is only usable when every identity field is present. A single
 * unreadable field marks that member unreadable rather than guessing, and the
 * ownership decision then refuses to signal.
 */
export function parseIdentityProbeOutput(stdout: string | null): IdentityProbe {
  const probe: IdentityProbe = { state: 'UNREADABLE', target: null, members: [] }
  if (stdout === null) return probe
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.startsWith('TARGET=')) {
      probe.target = toInt(trimmed.slice('TARGET='.length))
      continue
    }
    if (trimmed.startsWith('STATE=')) {
      const value = trimmed.slice('STATE='.length)
      if (value === 'READABLE' || value === 'NO_PID_FILE' || value === 'BAD_PID_FILE' || value === 'UNREADABLE') {
        probe.state = value
      }
      continue
    }
    if (!trimmed.startsWith('MEMBER=')) continue
    const parts = trimmed.slice('MEMBER='.length).split('|')
    if (parts.length !== 6) continue
    const [pidRaw, pgidRaw, sidRaw, state, startRaw, markerRaw] = parts
    const pid = toInt(pidRaw)
    const pgid = toInt(pgidRaw)
    if (pid === null || pgid === null) continue
    const marker = markerRaw.length > 0 && markerRaw !== '?' ? markerRaw : null
    probe.members.push({
      pid,
      pgid,
      sessionId: toInt(sidRaw),
      state: state.length > 0 ? state : '?',
      startTime: toInt(startRaw),
      markerReadable: marker !== null,
      launchMarker: marker,
    })
  }
  if (probe.state === 'READABLE' && probe.target === null) probe.state = 'UNREADABLE'
  return probe
}

/** Signals only the task's own process group; refuses unsafe group ids. */
export function buildAgentSignalScript(pidFile: string, signal: 'TERM' | 'KILL'): string {
  return [
    'set -u',
    `pid_file=${quoteShell(pidFile)}`,
    'if [ ! -f "$pid_file" ]; then echo "RESULT=unknown"; echo "REASON=no-pid-file"; exit 0; fi',
    'pgid=$(tr -dc \'0-9\' < "$pid_file" 2>/dev/null || true)',
    'if [ -z "$pgid" ]; then echo "RESULT=unknown"; echo "REASON=bad-pid-file"; exit 0; fi',
    'if [ "$pgid" -le 1 ] 2>/dev/null || [ "$pgid" = "$$" ]; then echo "RESULT=unknown"; echo "REASON=unsafe-pgid"; exit 0; fi',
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

export function parseSignalOutput(stdout: string): { result: 'sent' | 'not-sent' | 'unknown'; pgid?: string; reason?: string } {
  const fields = new Map<string, string>()
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    const eq = trimmed.indexOf('=')
    if (eq > 0) fields.set(trimmed.slice(0, eq), trimmed.slice(eq + 1))
  }
  const result = fields.get('RESULT')
  if (result === 'sent' || result === 'not-sent') return { result, pgid: fields.get('PGID') }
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
