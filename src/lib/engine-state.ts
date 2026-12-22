export type EngineState = 'no-project' | 'not-provisioned' | 'unverified'

export type EngineStateCopy = {
  label: string
  detail: string
}

// There is no engine health endpoint. `provisioned` only records that a
// runtime was set up at some point, so it must never render as "connected".
export function deriveEngineState(input: { hasProject: boolean; isProvisioned: boolean }): EngineState {
  if (!input.hasProject) return 'no-project'
  if (!input.isProvisioned) return 'not-provisioned'
  return 'unverified'
}

export const ENGINE_STATE_COPY: Record<EngineState, EngineStateCopy> = {
  'no-project': {
    label: 'لم يُختر مشروع',
    detail: 'اختر مشروعًا من القائمة لعرض حالة التجهيز.',
  },
  'not-provisioned': {
    label: 'غير مُجهَّز',
    detail: 'لم يُسجَّل لهذا المشروع أي بيئة تنفيذ بعد.',
  },
  unverified: {
    label: 'مُجهَّز — غير متحقق',
    detail:
      'سُجّلت بيئة تنفيذ لهذا المشروع سابقًا، لكن الواجهة لا تملك فحص صحة للمحرك بعد، ' +
      'لذلك لا يمكن تأكيد أنه يعمل الآن.',
  },
}
