export type ProviderId = 'openrouter' | 'deepseek'

export type ProviderModel = { id: string; label: string; note?: string }

export type ProviderOption = {
  id: ProviderId
  label: string
  paid: boolean
  models: ProviderModel[]
}

/**
 * Mirrors api/_lib/agent-model.ts. OpenRouter ids were verified against
 * GET /api/v1/models (zero price + tool calling); DeepSeek ids come from the
 * OpenCode catalog and are billed per token by DeepSeek directly.
 */
export const PROVIDERS: ProviderOption[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter (مجاني)',
    paid: false,
    models: [
      { id: 'z-ai/glm-5.3:free', label: 'GLM 5.3 Free' },
      { id: 'recursive/flint-v1.1:free', label: 'Flint 1.1 Free' },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra Free' },
      { id: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL Free' },
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek (مدفوع)',
    paid: true,
    models: [
      { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', note: '0.15 / 0.60 لكل مليون توكن' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', note: '0.66 / 1.98 لكل مليون توكن' },
      { id: 'deepseek-flash', label: 'DeepSeek Flash', note: '0.15 / 0.60 لكل مليون توكن' },
      {
        id: 'deepseek-v4-flash-vision-exp',
        label: 'DeepSeek V4 Flash Vision (تجريبي)',
        note: '0.15 / 0.60 لكل مليون توكن',
      },
    ],
  },
]

export const DEFAULT_PROVIDER: ProviderId = 'openrouter'

export function providerOption(id: ProviderId): ProviderOption {
  return PROVIDERS.find((option) => option.id === id) ?? PROVIDERS[0]
}

export function modelsFor(id: ProviderId): ProviderModel[] {
  return providerOption(id).models
}

export function defaultModelFor(id: ProviderId): string {
  return modelsFor(id)[0].id
}

export function requiresPaidConsent(id: ProviderId): boolean {
  return providerOption(id).paid
}

export function modelLabel(provider: ProviderId, modelId: string | null): string {
  if (!modelId) return ''
  return modelsFor(provider).find((model) => model.id === modelId)?.label ?? modelId
}
