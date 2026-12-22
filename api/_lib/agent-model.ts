export type AgentMode = 'read' | 'write'

export type ProviderId = 'openrouter' | 'deepseek'

export type ProviderSpec = {
  id: ProviderId
  label: string
  envKey: string
  /** DeepSeek bills per token; OpenRouter is used only through :free models. */
  paid: boolean
  modelPrefix: string
}

export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter (مجاني)',
    envKey: 'OPENROUTER_API_KEY',
    paid: false,
    modelPrefix: 'openrouter/',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek (مدفوع)',
    envKey: 'DEEPSEEK_API_KEY',
    paid: true,
    modelPrefix: 'deepseek/',
  },
}

export const DEFAULT_PROVIDER: ProviderId = 'openrouter'

export type ProviderModel = { id: string; label: string; note?: string }

/**
 * Free models of the OpenRouter gateway. Extension point: add an id only after
 * GET https://openrouter.ai/api/v1/models lists it with a `:free` suffix and a
 * zero price. Tests enforce the `:free` rule, unique ids and that DEFAULT_MODEL
 * is listed, so a wrong entry fails the suite instead of reaching a paid model.
 */
export const FREE_MODELS: readonly ProviderModel[] = [
  { id: 'z-ai/glm-5.3:free', label: 'GLM 5.3 Free' },
  { id: 'recursive/flint-v1.1:free', label: 'Flint 1.1 Free' },
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra Free' },
  { id: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL Free' },
]

/** Direct DeepSeek provider, taken from the OpenCode catalog (models.dev). */
export const DEEPSEEK_MODELS: readonly ProviderModel[] = [
  { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', note: '0.15 / 0.60 لكل مليون توكن' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', note: '0.66 / 1.98 لكل مليون توكن' },
  { id: 'deepseek-flash', label: 'DeepSeek Flash', note: '0.15 / 0.60 لكل مليون توكن' },
  {
    id: 'deepseek-v4-flash-vision-exp',
    label: 'DeepSeek V4 Flash Vision (تجريبي)',
    note: '0.15 / 0.60 لكل مليون توكن',
  },
]

export const DEFAULT_MODEL = FREE_MODELS[0].id

export function parseProviderId(value: unknown): ProviderId | null {
  return value === 'openrouter' || value === 'deepseek' ? value : null
}

export function modelsFor(provider: ProviderId): readonly ProviderModel[] {
  return provider === 'openrouter' ? FREE_MODELS : DEEPSEEK_MODELS
}

export function defaultModelFor(provider: ProviderId): string {
  return modelsFor(provider)[0].id
}

/** Accepts the bare catalog id or the CLI form with the provider prefix. */
export function normalizeModel(provider: ProviderId, model: string): string {
  const prefix = PROVIDERS[provider].modelPrefix
  const trimmed = model.trim()
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed
}

export function toCliModel(provider: ProviderId, model: string): string {
  return `${PROVIDERS[provider].modelPrefix}${model}`
}

/**
 * Only the selected provider's key is handed to the sandbox, so a DeepSeek run
 * never sees the OpenRouter key and the other way round.
 */
export function resolveProviderKey(
  provider: ProviderId,
  source: Record<string, string | undefined>,
): { env: Record<string, string>; hasKey: boolean } {
  const { envKey } = PROVIDERS[provider]
  const value = source[envKey]
  if (typeof value === 'string' && value.trim().length > 0) {
    return { env: { [envKey]: value.trim() }, hasKey: true }
  }
  return { env: {}, hasKey: false }
}

export type ModelCheck =
  | { ok: true; provider: ProviderId; model: string; cliModel: string; paid: boolean }
  | { ok: false; reason: string }

const ROUTER_ALIASES = new Set(['free', 'auto'])

/**
 * Fail closed: a task runs only with a model that belongs to the selected
 * provider, and a paid provider needs an explicit per-task consent. Nothing
 * here falls back to another provider or to a cheaper model.
 */
export function validateAgentModel(params: {
  mode: AgentMode
  provider: ProviderId
  model: string | null
  hasKey: boolean
  paidConsent: boolean
}): ModelCheck {
  const { mode, provider, model, hasKey, paidConsent } = params
  const spec = PROVIDERS[provider]

  // Analysis runs may rely on the provider default, as before.
  if (!model) {
    if (mode === 'read') {
      return { ok: true, provider, model: '', cliModel: '', paid: spec.paid }
    }
    return {
      ok: false,
      reason: 'مهام الكتابة تتطلب اختيار نموذج صريح من القائمة؛ لا يوجد اختيار تلقائي للنموذج.',
    }
  }

  const bare = normalizeModel(provider, model)

  if (provider === 'openrouter') {
    if (ROUTER_ALIASES.has(bare)) {
      return {
        ok: false,
        reason: `لا يُسمح بالمعرّف openrouter/${bare} لأنه يترك اختيار النموذج لـOpenRouter. اختر نموذجًا صريحًا.`,
      }
    }
    if (!bare.endsWith(':free')) {
      return {
        ok: false,
        reason: `النموذج ${bare} مدفوع. يُقبل فقط نموذج مجاني ينتهي بـ :free، ولا يوجد تحويل تلقائي إلى نموذج مدفوع.`,
      }
    }
    if (!FREE_MODELS.some((entry) => entry.id === bare)) {
      return {
        ok: false,
        reason: `النموذج ${bare} غير متاح ضمن النماذج المجانية المعتمدة. المتاح: ${FREE_MODELS.map((m) => m.id).join('، ')}.`,
      }
    }
  } else {
    if (!DEEPSEEK_MODELS.some((entry) => entry.id === bare)) {
      return {
        ok: false,
        reason: `النموذج ${bare} غير موجود في كتالوج OpenCode لمزوّد DeepSeek. المتاح: ${DEEPSEEK_MODELS.map((m) => m.id).join('، ')}.`,
      }
    }
    if (!paidConsent) {
      return {
        ok: false,
        reason: 'DeepSeek مزوّد مدفوع حسب الاستخدام. اختیار المزوّد لا يعني الموافقة؛ يلزم تأكيد الموافقة لهذه المهمة قبل التشغيل.',
      }
    }
  }

  if (!hasKey) {
    return {
      ok: false,
      reason: `لم يُضبط ${spec.envKey}، ولا يمكن تشغيل مهمة بمزوّد ${spec.label}.`,
    }
  }

  return { ok: true, provider, model: bare, cliModel: toCliModel(provider, bare), paid: spec.paid }
}
