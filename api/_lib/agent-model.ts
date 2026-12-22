export type AgentMode = 'read' | 'write'

export type ProviderId = 'openrouter' | 'deepseek'

export type ProviderSpec = {
  id: ProviderId
  label: string
  envKey: string
  /** DeepSeek bills per token; OpenRouter is used only through :free models. */
  paid: boolean
  modelPrefix: string
  /** Where the default model id comes from, when the provider has one. */
  defaultModelEnv: string | null
}

export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter (مجاني)',
    envKey: 'OPENROUTER_API_KEY',
    paid: false,
    modelPrefix: 'openrouter/',
    defaultModelEnv: 'OPENCODE_MODEL',
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek (مدفوع)',
    envKey: 'DEEPSEEK_API_KEY',
    paid: true,
    modelPrefix: 'deepseek/',
    defaultModelEnv: null,
  },
}

export const DEFAULT_PROVIDER: ProviderId = 'openrouter'

/** Models listed for the deepseek provider in the OpenCode (models.dev) catalog. */
export const DEEPSEEK_MODELS: readonly string[] = [
  'deepseek/deepseek-v4-pro',
  'deepseek/deepseek-v4-flash',
  'deepseek/deepseek-v4-flash-vision-exp',
  'deepseek/deepseek-flash',
]

/** Free OpenRouter ids verified against GET /api/v1/models (tools + zero price). */
export const OPENROUTER_FREE_MODELS: readonly string[] = [
  'openrouter/z-ai/glm-5.3:free',
  'openrouter/recursive/flint-v1.1:free',
  'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
]

export function parseProviderId(value: unknown): ProviderId | null {
  if (value === 'openrouter' || value === 'deepseek') return value
  return null
}

export function isProviderId(value: unknown): value is ProviderId {
  return parseProviderId(value) !== null
}

/**
 * Only the selected provider's key is handed to the sandbox: a DeepSeek task
 * never sees the OpenRouter key and vice versa.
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

export function defaultModelFor(
  provider: ProviderId,
  source: Record<string, string | undefined>,
): string | null {
  const envName = PROVIDERS[provider].defaultModelEnv
  if (!envName) return null
  const value = source[envName]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export type ModelCheck =
  | { ok: true; model: string | null }
  | { ok: false; reason: string }

const OPENROUTER_FREE = /^openrouter\/[A-Za-z0-9][A-Za-z0-9._/-]*:free$/

export function isOpenRouterModel(model: string): boolean {
  return model.startsWith('openrouter/')
}

export function isOpenRouterFreeModel(model: string): boolean {
  return OPENROUTER_FREE.test(model)
}

export function isDeepseekModel(model: string): boolean {
  return DEEPSEEK_MODELS.includes(model)
}

/**
 * Fail closed: a task runs only with an explicit model that belongs to the
 * selected provider. Nothing here falls back to another provider or model.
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

  // Analysis runs may rely on the provider's own default, as before.
  if (!model && mode === 'read') return { ok: true, model: null }

  if (!model) {
    return {
      ok: false,
      reason:
        provider === 'openrouter'
          ? 'مهام الكتابة تتطلب تحديد نموذج OpenRouter مجاني ينتهي بـ :free (OPENCODE_MODEL)، ولا يُسمح بالاختيار التلقائي.'
          : 'اختر نموذج DeepSeek صريحًا من القائمة؛ لا يوجد اختيار تلقائي للنموذج.',
    }
  }

  if (!model.startsWith(spec.modelPrefix)) {
    return {
      ok: false,
      reason: `النموذج ${model} لا يتبع المزوّد المختار (${spec.label}). لا يُسمح بخلط المزوّدين.`,
    }
  }

  if (provider === 'openrouter') {
    if (!isOpenRouterFreeModel(model)) {
      return {
        ok: false,
        reason: `المعرّف ${model} ليس نموذجًا مجانيًا على OpenRouter. يُقبل فقط openrouter/<vendor>/<model>:free.`,
      }
    }
    if (!hasKey) return { ok: false, reason: 'لم يُضبط OPENROUTER_API_KEY، ولا يمكن تشغيل مهمة بمزوّد OpenRouter.' }
    return { ok: true, model }
  }

  if (!isDeepseekModel(model)) {
    return {
      ok: false,
      reason: `النموذج ${model} غير موجود في كتالوج OpenCode لمزوّد DeepSeek. المتاح: ${DEEPSEEK_MODELS.join('، ')}.`,
    }
  }
  if (!hasKey) return { ok: false, reason: 'لم يُضبط DEEPSEEK_API_KEY، ولا يمكن تشغيل مهمة بمزوّد DeepSeek.' }
  if (spec.paid && !paidConsent) {
    return {
      ok: false,
      reason: 'DeepSeek مزوّد مدفوع. اختر المزوّد لا يعني الموافقة على الإنفاق؛ يلزم تأكيد الموافقة على التكلفة قبل بدء المهمة.',
    }
  }
  return { ok: true, model }
}
