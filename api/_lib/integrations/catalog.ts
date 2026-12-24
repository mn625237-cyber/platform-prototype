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
  summary: 'قراءة عمليات النشر والسجلات، وكتابات محدودة (إلغاء نشر، إنشاء نشر، ترقية) لا تُنفَّذ إلا بموافقة.',
  authKind: 'oauth_mcp',
  availability: 'needs_consent',
  docsUrl: 'https://vercel.com/docs/mcp/vercel-mcp',
  credentialEnv: 'VERCEL_READ_TOKEN',
  scopes: [
    { id: 'identity:read', risk: 'read', label: 'قراءة هوية الحساب' },
    { id: 'deployments:read', risk: 'read', label: 'قراءة عمليات النشر' },
    { id: 'previews:read', risk: 'read', label: 'قراءة المعاينات' },
    { id: 'build-logs:read', risk: 'read', label: 'قراءة سجلات البناء' },
    { id: 'env:read', risk: 'read', label: 'قراءة متغيرات البيئة (أسماء فقط)' },
    { id: 'deployments:cancel', risk: 'write', label: 'إلغاء نشر' },
    { id: 'deployments:create', risk: 'deploy', label: 'إنشاء نشر' },
    { id: 'projects:promote', risk: 'deploy', label: 'ترقية نشر إلى الإنتاج' },
  ],
  forbidden: ['env:write', 'deployments:delete', 'domains:write', 'secrets:read'],
}

const NEON: IntegrationSpec = {
  id: 'neon',
  label: 'Neon',
  summary: 'قراءة المشاريع والفروع والمخطط، وكتابة محصورة بإنشاء فرع أو تعديل صريح يوافق عليه المستخدم.',
  authKind: 'oauth_mcp',
  availability: 'not_implemented',
  docsUrl: 'https://neon.com/docs/ai/neon-mcp-server',
  credentialEnv: 'NEON_READONLY_URL',
  scopes: [
    { id: 'identity:read', risk: 'read', label: 'قراءة هوية الحساب' },
    { id: 'schema:read', risk: 'read', label: 'قراءة المخطط' },
    { id: 'diagnostics:read', risk: 'read', label: 'قراءة التشخيص' },
    { id: 'sql:read', risk: 'read', label: 'تنفيذ استعلام قراءة فقط' },
    { id: 'branches:create', risk: 'write', label: 'إنشاء فرع قاعدة بيانات' },
    { id: 'sql:write', risk: 'deploy', label: 'تنفيذ تعديل على المخطط أو البيانات' },
  ],
  forbidden: ['migrations:apply', 'branch:delete', 'roles:write'],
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
