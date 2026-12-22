import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deriveEngineState, ENGINE_STATE_COPY } from '../src/lib/engine-state.ts'

test('بلا مشروع مختار تكون الحالة no-project', () => {
  assert.equal(deriveEngineState({ hasProject: false, isProvisioned: false }), 'no-project')
})

test('التجهيز المسجّل لا يُعرض اتصالًا', () => {
  const state = deriveEngineState({ hasProject: true, isProvisioned: true })

  assert.equal(state, 'unverified')
  assert.ok(!state.includes('connected'))
})

test('مشروع غير مجهّز لا يُعدّ متصلًا', () => {
  assert.equal(deriveEngineState({ hasProject: true, isProvisioned: false }), 'not-provisioned')
})

test('لكل حالة نص عربي غير فارغ ولا يدّعي الاتصال', () => {
  for (const copy of Object.values(ENGINE_STATE_COPY)) {
    assert.ok(copy.label.trim().length > 0)
    assert.ok(copy.detail.trim().length > 0)
    assert.ok(!copy.label.includes('متصل'), `العنوان يدّعي الاتصال: ${copy.label}`)
  }
})

test('حالة التجهيز تشرح سبب تعذّر التحقق', () => {
  const copy = ENGINE_STATE_COPY['unverified']

  assert.ok(copy.label.includes('غير متحقق'))
  assert.ok(copy.detail.includes('فحص صحة'))
})
