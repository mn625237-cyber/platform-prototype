import { findSpec, type IntegrationId, type Risk } from '../integrations/catalog.js'

/** A tool the gateway will run on the user's behalf. Nothing else is callable. */
export type ToolArg = {
  readonly name: string
  readonly required: boolean
  readonly hint: string
}

export type ToolSpec = {
  readonly id: string
  readonly integrationId: IntegrationId
  readonly scope: string
  readonly risk: Risk
  readonly title: string
  readonly args: readonly ToolArg[]
  /** What the agent is allowed to see of the result; the raw body never leaves the server. */
  readonly maxChars: number
}

const arg = (name: string, required = true, hint = ''): ToolArg => ({ name, required, hint })

export const TOOLS: readonly ToolSpec[] = [
  {
    id: 'vercel.connection.probe',
    integrationId: 'vercel',
    scope: 'identity:read',
    risk: 'read',
    title: 'فحص اتصال Vercel',
    args: [],
    maxChars: 800,
  },
  {
    id: 'neon.connection.probe',
    integrationId: 'neon',
    scope: 'identity:read',
    risk: 'read',
    title: 'فحص اتصال Neon',
    args: [],
    maxChars: 800,
  },
  {
    id: 'vercel.projects.list',
    integrationId: 'vercel',
    scope: 'deployments:read',
    risk: 'read',
    title: 'عرض مشاريع Vercel',
    args: [arg('limit', false, '1..100')],
    maxChars: 4000,
  },
  {
    id: 'vercel.project.read',
    integrationId: 'vercel',
    scope: 'deployments:read',
    risk: 'read',
    title: 'قراءة إعدادات مشروع',
    args: [arg('project', true, 'اسم المشروع أو معرّفه')],
    maxChars: 4000,
  },
  {
    id: 'vercel.deployments.list',
    integrationId: 'vercel',
    scope: 'deployments:read',
    risk: 'read',
    title: 'عرض عمليات النشر',
    args: [arg('projectId', false, ''), arg('limit', false, '1..100')],
    maxChars: 4000,
  },
  {
    id: 'vercel.deployment.read',
    integrationId: 'vercel',
    scope: 'deployments:read',
    risk: 'read',
    title: 'قراءة حالة نشر',
    args: [arg('deployment', true, 'معرّف النشر أو رابطه')],
    maxChars: 4000,
  },
  {
    id: 'vercel.deployment.logs',
    integrationId: 'vercel',
    scope: 'build-logs:read',
    risk: 'read',
    title: 'قراءة سجلات البناء',
    args: [arg('deployment', true, ''), arg('limit', false, '1..100')],
    maxChars: 6000,
  },
  {
    id: 'vercel.env.list',
    integrationId: 'vercel',
    scope: 'env:read',
    risk: 'read',
    title: 'عرض أسماء متغيرات البيئة',
    args: [arg('project', true, '')],
    maxChars: 2000,
  },
  {
    id: 'vercel.deployment.cancel',
    integrationId: 'vercel',
    scope: 'deployments:cancel',
    risk: 'write',
    title: 'إلغاء نشر',
    args: [arg('deployment', true, '')],
    maxChars: 1000,
  },
  {
    id: 'vercel.deployment.create',
    integrationId: 'vercel',
    scope: 'deployments:create',
    risk: 'deploy',
    title: 'إنشاء نشر',
    args: [arg('project', true, ''), arg('ref', false, 'فرع أو commit')],
    maxChars: 1000,
  },
  {
    id: 'vercel.project.promote',
    integrationId: 'vercel',
    scope: 'projects:promote',
    risk: 'deploy',
    title: 'ترقية نشر إلى الإنتاج',
    args: [arg('project', true, ''), arg('deployment', true, '')],
    maxChars: 1000,
  },
  {
    id: 'neon.projects.list',
    integrationId: 'neon',
    scope: 'schema:read',
    risk: 'read',
    title: 'عرض مشاريع Neon',
    args: [arg('limit', false, '1..100')],
    maxChars: 4000,
  },
  {
    id: 'neon.branches.list',
    integrationId: 'neon',
    scope: 'schema:read',
    risk: 'read',
    title: 'عرض فروع قاعدة البيانات',
    args: [arg('projectId', true, '')],
    maxChars: 4000,
  },
  {
    id: 'neon.databases.list',
    integrationId: 'neon',
    scope: 'schema:read',
    risk: 'read',
    title: 'عرض قواعد البيانات',
    args: [arg('projectId', true, ''), arg('branchId', true, '')],
    maxChars: 4000,
  },
  {
    id: 'neon.operations.list',
    integrationId: 'neon',
    scope: 'diagnostics:read',
    risk: 'read',
    title: 'عرض عمليات Neon',
    args: [arg('projectId', true, ''), arg('limit', false, '1..100')],
    maxChars: 4000,
  },
  {
    id: 'neon.sql.read',
    integrationId: 'neon',
    scope: 'sql:read',
    risk: 'read',
    title: 'استعلام قراءة فقط',
    args: [arg('sql', true, 'SELECT واحد فقط')],
    maxChars: 6000,
  },
  {
    id: 'neon.branch.create',
    integrationId: 'neon',
    scope: 'branches:create',
    risk: 'write',
    title: 'إنشاء فرع قاعدة بيانات',
    args: [arg('projectId', true, ''), arg('name', false, '')],
    maxChars: 1000,
  },
  {
    id: 'neon.sql.write',
    integrationId: 'neon',
    scope: 'sql:write',
    risk: 'deploy',
    title: 'تنفيذ تعديل على قاعدة البيانات',
    args: [arg('sql', true, 'جملة واحدة')],
    maxChars: 1000,
  },
]

/** The one declared way to prove a connection works. */
export function probeToolFor(integrationId: string): ToolSpec | null {
  return TOOLS.find((tool) => tool.integrationId === integrationId && tool.id.endsWith('.connection.probe')) ?? null
}

export function findTool(id: string): ToolSpec | null {
  return TOOLS.find((tool) => tool.id === id) ?? null
}

export function toolsFor(integrationId: IntegrationId): ToolSpec[] {
  return TOOLS.filter((tool) => tool.integrationId === integrationId)
}

/** A tool is only runnable if its scope exists in the declared catalog with the same risk. */
export function toolIsDeclared(tool: ToolSpec): boolean {
  const spec = findSpec(tool.integrationId)
  if (!spec) return false
  return spec.scopes.some((scope) => scope.id === tool.scope && scope.risk === tool.risk)
}

export type ArgCheck = { ok: true; args: Record<string, unknown> } | { ok: false; missing: string[] }

/** Only declared arguments survive: an agent cannot smuggle an extra field through. */
export function pickArgs(tool: ToolSpec, input: unknown): ArgCheck {
  const source = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const picked: Record<string, unknown> = {}
  const missing: string[] = []
  for (const declared of tool.args) {
    const value = source[declared.name]
    if (value === undefined || value === null || value === '') {
      if (declared.required) missing.push(declared.name)
      continue
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      picked[declared.name] = value
    } else {
      missing.push(declared.name)
    }
  }
  return missing.length > 0 ? { ok: false, missing } : { ok: true, args: picked }
}

/** What the agent is told about a result: bounded and stripped of anything secret shaped. */
export function trimForAgent(value: unknown, maxChars: number): unknown {
  let text: string
  try {
    text = JSON.stringify(value)
  } catch {
    return { truncated: true }
  }
  if (text === undefined) return null
  if (text.length <= maxChars) return JSON.parse(text)
  return { truncated: true, preview: text.slice(0, maxChars) }
}
