export type ProviderId = 'openrouter' | 'deepseek'

export type ProviderModel = { id: string; label: string }

export type ProviderOption = {
  id: ProviderId
  label: string
  paid: boolean
  models: ProviderModel[]
}

/**
 * Mirrors api/_lib/agent-providers.ts. OpenRouter ids were verified against
 * GET /api/v1/models (zero price + tool calling); DeepSeek ids come from the
 * OpenCode (models.dev) catalog.
 */
export const PROVIDERS: ProviderOption[] = [
  {
    id: 'openrouter',
    label: 'OpenRouter (مجاني)',
    paid: false,
    models: [
      { id: 'openrouter/z-ai/glm-5.3:free', label: 'GLM 5.3 — مجاني' },
      { id: 'openrouter/recursive/flint-v1.1:free', label: 'Flint 1.1 — مجاني' },
      { id: 'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra — مجاني' },
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek (مدفوع)',
    paid: true,
    models: [
      { id: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
      { id: 'deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
      { id: 'deepseek/deepseek-v4-flash-vision-exp', label: 'DeepSeek V4 Flash Vision (تجريبي)' },
      { id: 'deepseek/deepseek-flash', label: 'DeepSeek Flash' },
    ],
  },
]

export const DEFAULT_PROVIDER: ProviderId = 'openrouter'

export function providerOption(id: ProviderId): ProviderOption {
  return PROVIDERS.find((option) => option.id === id) ?? PROVIDERS[0]
}

export function defaultModelFor(id: ProviderId): string {
  return providerOption(id).models[0].id
}

export function requiresPaidConsent(id: ProviderId): boolean {
  return providerOption(id).paid
}
