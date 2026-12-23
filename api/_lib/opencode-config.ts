/**
 * Read-only agent definition for OpenCode 1.19.6 (config schema V1).
 *
 * The agent and the upper-bound rules travel through the environment instead of
 * a config file, so a repository cannot override them and one task's rules never
 * leak into another:
 *   - OPENCODE_CONFIG_CONTENT: merged after global/custom/project config.
 *   - OPENCODE_PERMISSION: merged last, on top of every agent — including the
 *     default `build` agent that `run` falls back to when `--agent` is unknown.
 *
 * V1 vocabulary is tool-name keyed (`bash`, `task`, `edit`, `question`, …) with
 * `ask|allow|deny` values or `{ pattern: action }` maps. Rule order is preserved
 * and the last match wins, so the `*` catch-all is always written first.
 */

export const READONLY_AGENT = 'readonly'

export type PermissionAction = 'ask' | 'allow' | 'deny'
export type PermissionMap = Record<string, PermissionAction | Record<string, PermissionAction>>

/** Files a read task must never open; matched after the broad `*` allow below. */
export const READ_DENY_PATTERNS: readonly string[] = [
  '.env',
  '*.env',
  '*/.env',
  '**/.env',
  '**/*.env',
  '.env.*',
  '*.env.*',
  '**/.env.*',
  '**/.npmrc',
  '**/.netrc',
  '**/.git-credentials',
  '**/.ssh/**',
  '**/id_rsa*',
  '**/id_ed25519*',
  '**/*.pem',
  '**/*.key',
  '**/secrets/**',
  '**/*credentials*',
  '**/.git/config',
]

const READ_RULES: Record<string, PermissionAction> = {
  '*': 'allow',
  ...Object.fromEntries(READ_DENY_PATTERNS.map((pattern) => [pattern, 'deny' as PermissionAction])),
}

/** Tools a read task needs: reading and searching the tree, nothing else. */
const READ_ONLY_TOOLS: Record<string, PermissionAction> = {
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
}

/** Every write-capable, human-blocking or outbound tool, denied explicitly. */
const DENIED_TOOLS: Record<string, PermissionAction> = {
  edit: 'deny',
  bash: 'deny',
  task: 'deny',
  todowrite: 'deny',
  question: 'deny',
  webfetch: 'deny',
  websearch: 'deny',
  lsp: 'deny',
  skill: 'deny',
  doom_loop: 'deny',
  external_directory: 'deny',
}

/** Agent-scoped rules: hide every tool the analysis never needs. */
export const READONLY_PERMISSION: PermissionMap = {
  '*': 'deny',
  read: READ_RULES,
  ...READ_ONLY_TOOLS,
  ...DENIED_TOOLS,
}

/**
 * Upper bound applied to every agent. It must stay narrow: `build` (the silent
 * fallback) inherits it, so anything not allowed here is denied there too.
 */
export const TOP_LEVEL_PERMISSION: PermissionMap = {
  '*': 'deny',
  read: READ_RULES,
  ...READ_ONLY_TOOLS,
}

export function buildReadonlyAgentConfig(): Record<string, unknown> {
  return {
    $schema: 'https://opencode.ai/config.json',
    // A repository can declare its own LSP `command`; LSP servers spawn at init,
    // before any permission check, so read mode must not start them.
    lsp: false,
    agent: {
      [READONLY_AGENT]: {
        description: 'تحليل للقراءة فقط: لا كتابة ولا تنفيذ ولا أسئلة ولا شبكة.',
        mode: 'primary',
        permission: READONLY_PERMISSION,
      },
    },
  }
}

export function buildOpencodeConfigContent(): string {
  return JSON.stringify(buildReadonlyAgentConfig())
}

export function buildOpencodePermission(): string {
  return JSON.stringify(TOP_LEVEL_PERMISSION)
}

/**
 * Environment for one read-only agent process. Both JSON values are produced by
 * JSON.stringify, so they are always valid — a malformed value would be dropped
 * by OpenCode with a warning only.
 *
 * The flags close the vectors permissions cannot reach, since these all execute
 * or install code before/outside any tool call:
 *   - PURE: no external plugin is imported, from any config source.
 *   - DISABLE_PROJECT_CONFIG: the repository's own config, `.opencode/plugin(s)`,
 *     agents, commands, skills and instructions are never read (this also covers
 *     repository-declared MCP servers, which spawn processes at init).
 *   - DISABLE_DEFAULT_PLUGINS: skips the bundled auth plugins.
 *   - DISABLE_EXTERNAL_SKILLS: no skill files are loaded.
 */
export function buildOpencodeEnv(): Record<string, string> {
  return {
    OPENCODE_CONFIG_CONTENT: buildOpencodeConfigContent(),
    OPENCODE_PERMISSION: buildOpencodePermission(),
    OPENCODE_PURE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Structural check of the resolved OpenCode config, run inside the sandbox.
 * Reads stdin, prints one symbol. Anything unparsable is reported as `no`, so a
 * format change fails the gate instead of passing an unverified run.
 */
const CONFIG_CHECK_JS = `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let c;try{c=JSON.parse(s)}catch(e){console.log("CFG_LAYERS=no");return}const a=c&&c.agent&&c.agent["${READONLY_AGENT}"];const p=a&&a.permission;const t=c&&c.permission;const deny=v=>!!v&&v["*"]==="deny";const ok=!!a&&a.mode==="primary"&&!!p&&deny(p)&&p.edit==="deny"&&p.bash==="deny"&&p.question==="deny"&&!!t&&deny(t)&&t.edit!=="allow"&&t.bash!=="allow"&&t.question!=="allow";console.log("CFG_LAYERS="+(ok?"ok":"no"))})`

/** Printed by `opencode debug info` only when OPENCODE_PURE reached the process. */
export const PLUGINS_DISABLED_LINE = 'external plugins disabled (--pure)'

/**
 * Proves, in the directory the agent will run in and with the agent's own
 * environment, that the read-only agent is registered as a primary agent and
 * that both permission layers are the resolved ones. Prints symbols only —
 * never config content, file paths or secret values.
 */
export function buildPreflightScript(directory: string): string {
  return [
    'set -u',
    `cd -- ${shellQuote(directory)} 2>/dev/null && echo "CD=ok" || echo "CD=failed"`,
    'if [ -z "${OPENCODE_PERMISSION:-}" ]; then echo "ENV_PERM=unset"; else echo "ENV_PERM=set"; fi',
    'agents=$(opencode agent list 2>/dev/null || true)',
    // `agent list` prints "name (mode)" per agent; anchor the whole line so a
    // subagent or a description mentioning the name cannot pass as primary.
    `if printf '%s\\n' "$agents" | grep -qxF ${shellQuote(`${READONLY_AGENT} (primary)`)}; then echo "AGENT=primary"; else echo "AGENT=other"; fi`,
    'opencode debug config 2>/dev/null | node -e ' + shellQuote(CONFIG_CHECK_JS) + ' 2>/dev/null || echo "CFG_LAYERS=no"',
    // `debug info` prints this exact line when the pure flag reached the process;
    // only the symbol is echoed back, never the command's output.
    `if opencode debug info 2>/dev/null | grep -qxF ${shellQuote(PLUGINS_DISABLED_LINE)}; then echo "PLUGINS=pure"; else echo "PLUGINS=other"; fi`,
  ].join('\n')
}

export type ReadonlyPreflight = {
  cwdOk: boolean
  agentListed: boolean
  envPermissionSet: boolean
  configLayersOk: boolean
  pluginsDisabled: boolean
}

export function parsePreflight(stdout: string): ReadonlyPreflight {
  const field = (key: string): string => {
    const match = new RegExp(`^${key}=(.*)$`, 'm').exec(stdout)
    return (match?.[1] ?? '').trim()
  }
  return {
    cwdOk: field('CD') === 'ok',
    agentListed: field('AGENT') === 'primary',
    envPermissionSet: field('ENV_PERM') === 'set',
    configLayersOk: field('CFG_LAYERS') === 'ok',
    pluginsDisabled: field('PLUGINS') === 'pure',
  }
}

/** True only when every fact the read-only guarantee rests on was proven. */
export function isPreflightOk(preflight: ReadonlyPreflight): boolean {
  return (
    preflight.cwdOk &&
    preflight.agentListed &&
    preflight.envPermissionSet &&
    preflight.configLayersOk &&
    preflight.pluginsDisabled
  )
}

/**
 * Gate before any launcher install or agent start. `runShell` must execute in the
 * sandbox with the same env the agent will get.
 */
export async function assertReadonlyReady(params: {
  directory: string
  runShell: (script: string) => Promise<{ stdout: string }>
}): Promise<void> {
  const preflight = parsePreflight(
    (await params.runShell(buildPreflightScript(params.directory))).stdout,
  )
  if (!isPreflightOk(preflight)) {
    throw new Error('لم يُثبت تفعيل وكيل القراءة وقيوده؛ أُلغيت المهمة قبل تشغيلها.')
  }
}
