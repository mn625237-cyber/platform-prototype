import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseChatMessages } from '../src/lib/chat.ts'

test('يحافظ على أدوار المستخدم والمساعد كما تصل من الـAPI', () => {
  const input = [
    { id: '1', role: 'user', text: 'مرحبا' },
    { id: '2', role: 'assistant', text: 'أهلاً بك' },
  ]

  assert.deepEqual(parseChatMessages(input), [
    { id: '1', role: 'user', text: 'مرحبا' },
    { id: '2', role: 'assistant', text: 'أهلاً بك' },
  ])
})

test('النوع "text" ليس مرسِلًا فلا يصبح رسالة مستخدم', () => {
  const result = parseChatMessages([{ id: 'x', type: 'text', text: 'نص بلا دور' }])

  assert.deepEqual(result, [])
})

test('يقبل type فقط عندما يكون دورًا صريحًا', () => {
  const result = parseChatMessages([{ id: 'a', type: 'assistant', text: 'رد' }])

  assert.deepEqual(result, [{ id: 'a', role: 'assistant', text: 'رد' }])
})

test('يقرأ الدور من info ويجمع أجزاء النص فقط', () => {
  const result = parseChatMessages([
    {
      info: { id: 'p1', role: 'assistant' },
      parts: [
        { type: 'text', text: 'سطر١' },
        { type: 'tool', text: 'أداة' },
        { type: 'text', text: 'سطر٢' },
      ],
    },
  ])

  assert.deepEqual(result, [{ id: 'p1', role: 'assistant', text: 'سطر١\nسطر٢' }])
})

test('الأدوار المجهولة تُسقَط ولا تُقلب إلى مستخدم', () => {
  const result = parseChatMessages([
    { id: '1', role: 'system', text: 'تعليمات' },
    { id: '2', role: '', text: 'بلا دور' },
    { id: '3', text: 'بلا حقول إطلاقًا' },
    { id: '4', role: 'assistant', text: 'باقٍ' },
  ])

  assert.deepEqual(result, [{ id: '4', role: 'assistant', text: 'باقٍ' }])
})

test('يتجاهل العناصر التالفة والنصوص الفارغة بلا استثناء', () => {
  const result = parseChatMessages([
    null,
    'نص',
    42,
    [],
    { id: '5', role: 'user', text: '   ' },
    { id: '6', role: 'user' },
  ])

  assert.deepEqual(result, [])
})

test('يعيد مصفوفة فارغة للمدخلات غير المصفوفية', () => {
  assert.deepEqual(parseChatMessages(undefined), [])
  assert.deepEqual(parseChatMessages(null), [])
  assert.deepEqual(parseChatMessages({ messages: [] }), [])
  assert.deepEqual(parseChatMessages('x'), [])
})

test('يطبّع المسافات وحالة الأحرف في الدور', () => {
  const result = parseChatMessages([{ id: 'z', role: '  User ', text: 'ok' }])

  assert.deepEqual(result, [{ id: 'z', role: 'user', text: 'ok' }])
})

test('يستخدم الفهرس كمعرّف عند غياب المعرّف', () => {
  const result = parseChatMessages([{ role: 'user', text: 'أ' }])

  assert.equal(result[0].id, '0')
})
