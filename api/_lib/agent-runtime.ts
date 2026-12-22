export const AGENT_PACKAGE = 'opencode-ai'
export const AGENT_BINARY = 'opencode'
/** Verified against the public npm registry; kept explicit so installs are reproducible. */
export const DEFAULT_AGENT_VERSION = '1.19.6'

export type AgentRuntimeState =
  | { ready: true; version: string | null; location: 'path' | 'global' | 'user' }
  | { ready: false; reason: string; detail?: string }

/**
 * Installs the agent CLI into the sandbox when the image does not ship it, then
 * proves it runs. Installing to `$HOME/.local` keeps it working for images where
 * the global npm prefix is not writable; the launcher adds that directory to PATH.
 */
export function buildAgentRuntimeScript(params?: { version?: string }): string {
  const version = params?.version ?? DEFAULT_AGENT_VERSION
  const pkg = `${AGENT_PACKAGE}@${version}`
  return [
    'set -u',
    'log=/tmp/pb-agent-install.log',
    // A binary that is present but cannot report a version is a stub (the npm
    // wrapper without its postinstall), so it does not count as installed.
    'version_of() { "$1" --version 2>/dev/null | head -1; }',
    'if command -v opencode >/dev/null 2>&1; then',
    '  v=$(version_of opencode)',
    '  if [ -n "$v" ]; then printf \'RUNTIME=ready\\nLOCATION=path\\n\'; printf \'VERSION=%s\\n\' "$v"; exit 0; fi',
    'fi',
    'if [ -x "$HOME/.local/bin/opencode" ]; then',
    '  v=$(version_of "$HOME/.local/bin/opencode")',
    '  if [ -n "$v" ]; then printf \'RUNTIME=ready\\nLOCATION=user\\n\'; printf \'VERSION=%s\\n\' "$v"; exit 0; fi',
    'fi',
    'if ! command -v npm >/dev/null 2>&1; then printf \'RUNTIME=missing\\nREASON=no-npm\\n\'; exit 0; fi',
    `if npm i -g --no-audit --no-fund '${pkg}' >"$log" 2>&1 && command -v opencode >/dev/null 2>&1; then`,
    '  printf \'RUNTIME=ready\\nLOCATION=global\\n\'',
    '  printf \'VERSION=%s\\n\' "$(opencode --version 2>/dev/null | head -1)"',
    '  exit 0',
    'fi',
    `if npm i -g --no-audit --no-fund --prefix "$HOME/.local" '${pkg}' >>"$log" 2>&1 && [ -x "$HOME/.local/bin/opencode" ]; then`,
    '  printf \'RUNTIME=ready\\nLOCATION=user\\n\'',
    '  printf \'VERSION=%s\\n\' "$("$HOME/.local/bin/opencode" --version 2>/dev/null | head -1)"',
    '  exit 0',
    'fi',
    'printf \'RUNTIME=missing\\nREASON=install-failed\\n\'',
    'printf \'DETAIL=%s\\n\' "$(tail -n 2 "$log" 2>/dev/null | tr \'\\n\' \' \')"',
  ].join('\n')
}

export function parseAgentRuntimeOutput(stdout: string | null | undefined): AgentRuntimeState {
  const fields = new Map<string, string>()
  for (const line of (stdout ?? '').split('\n')) {
    const trimmed = line.trim()
    const eq = trimmed.indexOf('=')
    if (eq > 0) fields.set(trimmed.slice(0, eq), trimmed.slice(eq + 1))
  }
  if (fields.get('RUNTIME') === 'ready') {
    const location = fields.get('LOCATION')
    const version = fields.get('VERSION')
    return {
      ready: true,
      version: version && version.length > 0 ? version : null,
      location: location === 'user' || location === 'global' ? location : 'path',
    }
  }
  const reason = fields.get('REASON') ?? 'unknown'
  const detail = fields.get('DETAIL')
  return detail ? { ready: false, reason, detail } : { ready: false, reason }
}

export function agentRuntimeFailureMessage(state: AgentRuntimeState): string {
  if (state.ready) return ''
  const explained: Record<string, string> = {
    'no-npm': 'صورة البيئة لا تحتوي npm، ولا يمكن تثبيت الوكيل فيها.',
    'install-failed': 'فشل تثبيت الوكيل داخل البيئة (تحقّق من الشبكة أو الصلاحيات).',
    unknown: 'لم يصل رد واضح من فحص الوكيل.',
  }
  const reason = explained[state.reason] ?? explained.unknown
  const detail = 'detail' in state && state.detail ? ` التفاصيل: ${state.detail}` : ''
  return `تعذّر تجهيز الوكيل (${AGENT_BINARY}) داخل البيئة: ${reason}${detail}`
}

/** Provider credentials are read from the server environment, never baked into the sandbox. */
export const AGENT_PROVIDER_ENV_KEYS = ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] as const

export type AgentLaunchConfig = {
  env: Record<string, string>
  model: string | null
}

export function resolveAgentLaunchConfig(source: Record<string, string | undefined>): AgentLaunchConfig {
  const env: Record<string, string> = {}
  for (const key of AGENT_PROVIDER_ENV_KEYS) {
    const value = source[key]
    if (typeof value === 'string' && value.trim().length > 0) env[key] = value
  }
  const model = typeof source.OPENCODE_MODEL === 'string' && source.OPENCODE_MODEL.trim().length > 0
    ? source.OPENCODE_MODEL.trim()
    : null
  return { env, model }
}
