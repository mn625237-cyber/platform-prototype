export type AgentMode = 'read' | 'write'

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

/**
 * Write tasks must name a free OpenRouter model explicitly: OpenCode otherwise
 * falls back to whatever model it discovers, which can be a paid one.
 */
export function validateAgentModel(params: {
  mode: AgentMode
  model: string | null
  hasOpenRouterKey: boolean
}): ModelCheck {
  const { mode, model, hasOpenRouterKey } = params

  if (mode === 'write') {
    if (!model) {
      return {
        ok: false,
        reason: 'مهام الكتابة تتطلب تحديد OPENCODE_MODEL بمعرّف OpenRouter مجاني ينتهي بـ :free، ولا يُسمح بالاختيار التلقائي للنموذج.',
      }
    }
    if (!isOpenRouterFreeModel(model)) {
      return {
        ok: false,
        reason: `المعرّف ${model} ليس نموذجًا مجانيًا على OpenRouter. مهام الكتابة تقبل فقط صيغة openrouter/<vendor>/<model>:free.`,
      }
    }
    if (!hasOpenRouterKey) {
      return { ok: false, reason: 'لم يُضبط OPENROUTER_API_KEY، ولا يمكن تشغيل مهمة كتابة بمزوّد مجاني.' }
    }
    return { ok: true, model }
  }

  // Read mode keeps working without a model. An OpenRouter model is still
  // validated, so a paid OpenRouter id can never be selected by configuration.
  if (model && isOpenRouterModel(model)) {
    if (!isOpenRouterFreeModel(model)) {
      return {
        ok: false,
        reason: `المعرّف ${model} ليس نموذجًا مجانيًا على OpenRouter. يُرفض أي نموذج OpenRouter مدفوع.`,
      }
    }
    if (!hasOpenRouterKey) {
      return { ok: false, reason: 'OPENCODE_MODEL يشير إلى OpenRouter لكن OPENROUTER_API_KEY غير مضبوط.' }
    }
  }
  return { ok: true, model }
}
