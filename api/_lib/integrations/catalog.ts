/**
 * The declared surface of every integration the platform knows about.
 *
 * Static data only: no credential, no value, no network call. A route may only
 * ask for a scope that is listed here, which is what keeps an agent request from
 * inventing a capability the product never granted.
 */

export type IntegrationId = 'github' | 'vercel' | 'neon'
export type Risk = 'read' | 'write' | 'deploy' | 'secret'
export type Availability = 'available' | 'needs_consent' | 'not_implemented'
export type AuthKind = 'app_installation' | 'oauth_mcp'

export type ScopeSpec = {
  readonly id: string
  readonly risk: Risk
  readonly label: string
}

export type IntegrationSpec = {
  readonly id: IntegrationId
  readonly label: string
  /** What the connection is for, in one sentence. */
  readonly summary: string
  readonly authKind: AuthKind
  readonly availability: Availability
  readonly docsUrl: string | null
  /** The environment variable that would hold the credential. A name, never a value. */
  readonly credentialEnv: string | null
  readonly scopes: readonly ScopeSpec[]
  /** Capabilities deliberately not granted, shown to the user as such. */
  readonly forbidden: readonly string[]
}

const GITHUB: IntegrationSpec = {
  id: 'github',
  label: 'GitHub',
  summary: 'قراءة الكود والفروع والـPRs، وكتابة فروع وطلبات دمج في مستودع واحد.',
  authKind: 'app_installation',
  availability: 'available',
  docsUrl: 'https://docs.github.com/apps',
  credentialEnv: null,
  scopes: [
    { id: 'contents:read', risk: 'read', label: 'قراءة الملفات والفروع' },
    { id: 'metadata:read', risk: 'read', label: 'قراءة بيانات المستودع' },
    { id: 'pull_requests:write', risk: 'write', label: 'فتح وتحديث طلبات الدمج' },
    { id: 'contents:write', risk: 'write', label: 'دفع فروع وcommits' },
  ],
  forbidden: ['repo:settings', 'actions:secrets', 'deployments:write'],
}

const VERCEL: IntegrationSpec = {
  id: 'vercel',
  label: 'Vercel',
  summary: 'قراءة عمليات النشر والمعاينات وحالة البناء والسجلات لمشروع واحد.',
  authKind: 'oauth_mcp',
  availability: 'needs_consent',
  docsUrl: 'https://vercel.com/docs/mcp/vercel-mcp',
  credentialEnv: 'VERCEL_READ_TOKEN',
  scopes: [
    { id: 'deployments:read', risk: 'read', label: 'قراءة عمليات النشر' },
    { id: 'previews:read', risk: 'read', label: 'قراءة المعاينات' },
    { id: 'build-logs:read', risk: 'read', label: 'قراءة سجلات البناء' },
  ],
  forbidden: ['deploy:production', 'promote', 'env:write', 'deployments:delete'],
}

const NEON: IntegrationSpec = {
  id: 'neon',
  label: 'Neon',
  summary: 'قراءة مخطط قاعدة البيانات ومعلومات التشخيص فقط، بلا كتابة ولا هجرة.',
  authKind: 'oauth_mcp',
  availability: 'not_implemented',
  docsUrl: 'https://neon.com/docs/ai/neon-mcp-server',
  credentialEnv: 'NEON_READONLY_URL',
  scopes: [
    { id: 'schema:read', risk: 'read', label: 'قراءة المخطط' },
    { id: 'diagnostics:read', risk: 'read', label: 'قراءة التشخيص' },
  ],
  forbidden: ['sql:write', 'migrations:apply', 'branch:delete'],
}

const SPECS: readonly IntegrationSpec[] = [GITHUB, VERCEL, NEON]

export function listSpecs(): readonly IntegrationSpec[] {
  return SPECS
}

export function findSpec(id: string): IntegrationSpec | null {
  return SPECS.find((spec) => spec.id === id) ?? null
}

export function declaredRisks(spec: IntegrationSpec): Risk[] {
  const seen: Risk[] = []
  for (const scope of spec.scopes) if (!seen.includes(scope.risk)) seen.push(scope.risk)
  return seen
}

export function isDeclared(spec: IntegrationSpec, scopeId: string): boolean {
  return spec.scopes.some((scope) => scope.id === scopeId)
}

export function scopeLabels(spec: IntegrationSpec): string[] {
  return spec.scopes.map((scope) => `${scope.id} (${scope.risk})`)
}
