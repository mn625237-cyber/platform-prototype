# AGENTS.md — ذاكرة المستودع لهانز

هذا الملف هو المرجع السريع لأي جلسة عمل جديدة على «منصتي». كل ما فيه متحقَّق من المستودع أو من بيئة التنفيذ، لا مفترض.

## الحالة الحقيقية للفروع (تحقّق قبل كل تعديل)

| الفرع | الدور |
| --- | --- |
| `feature/platform-foundation` | الفرع الافتراضي للمستودع، **ومرشَّح الإنتاج** في Vercel. لا دفع مباشر إليه. |
| `integration/platform-foundation-merge` | شجرة الدمج المُثبتة لخمسة إصلاحات (#2–#6)، مُختبرة بالكامل. نقطة انطلاق العمل الجديد. |
| `fix/*` | فروع الإصلاحات، مرجعها PRs #2–#6. لا تُعدَّل بلا سبب. |

قبل أي عمل: `git ls-remote origin refs/heads/<branch>` وقارن مع المحلي. لا تفترض أن SHA سابق ما زال الأحدث.

## أوامر البناء والفحص

```bash
npm test              # node --test + strip-types على tests/*.test.ts
npm run lint          # eslint .
npm run typecheck:api # tsc -p tsconfig.api.json (api/ فقط)
npm run build         # tsc -b && vite build
```

البوابة الكاملة قبل أي PR: الأربعة أعلاه بصفر فشل. القياس الرسمي للاختبارات يكون على شجرة نظيفة (`git archive <sha>`)، لأن الملفات غير المتعقَّبة في مجلد العمل تُضاف إلى العدّ.

## بنية الكود

- `api/` دوال Vercel Serverless (ESM، استيراد بامتداد `.js`، `verbatimModuleSyntax`).
- `api/_lib/` منطق قابل للاختبار: `db.ts` (Neon)، `http.ts` (استجابات + تحقق Origin)، `auth.ts` (جلسة مشفّرة)، `redact.ts` (تنقيح)، `git-credential.ts`، `sandbox-files.ts`، `tasks.ts`، `run-observation.ts`.
- `src/` واجهة React 19: `App.tsx` شاشة واحدة كبيرة، `src/lib/` منطق نقي قابل للاختبار، `src/features/` ميزات جديدة.
- `migrations/` SQL يُطبَّق يدويًا في Neon. لا تطبيق تلقائي، ولا تطبيق على الإنتاج من وكيل.

## قواعد إلزامية عند الكتابة

1. كل مسار يغيّر الحالة يستدعي `originOkStrict(req)` ويعيد `badRequest('Invalid origin')` عند الرفض — يسحبه `tests/origin-boundary.test.ts`.
2. لا نص استثناء خام إلى العميل أو إلى صف في قاعدة البيانات: استخدم `safeMessage(...)` — يسحبه `tests/error-sweep.test.ts`.
3. كل معامل داخل `jsonb_build_object(...)` يحمل `::<type>` صريحًا، وإلا فشل PostgreSQL بـ 42P18 — يسحبه `tests/sql-parameter-types.test.ts`.
4. لا مفاتيح نماذج في بيئة الصندوق إلا ما تحتاجه المهمة؛ لا نموذج مدفوع بلا موافقة صريحة لكل مهمة — يسحبه `tests/provider-isolation.test.ts`.
5. المنطق النقي في `src/lib/` أو `src/features/**/model.ts` (بامتداد `.ts`) لا في `.tsx`، ليعمل مع `react-refresh` وقابلًا للاختبار بلا DOM.

## قيود ثابتة في هذه المرحلة

- لا تعديل لصلاحيات GitHub App أو إعادة ربطه.
- لا نشر ولا ترقية إنتاج ولا لمس متغيّرات بيئة Vercel أو أسرار Neon.
- لا تطبيق migrations على قاعدة الإنتاج.
- لا لمس مهام حية قائمة ولا إرسال إشارات إيقاف لها.
- لا استخدام DeepSeek ولا أي بديل مدفوع.
- لا دمج في الفرع الافتراضي من وكيل.

## التكاملات — الحالة المتحقَّقة

التفصيل في `docs/integrations-inventory.md`. الخلاصة:

- **GitHub:** مربوط فعليًا عبر GitHub App (`openhands-ai`) مثبَّت على هذا المستودع وحده؛ كتابة الفروع وPRs تعمل.
- **Vercel:** غير مربوط. سيرفر MCP موجود ويستخدم OAuth على `vercel.com`، ونطاقاته المعلنة `openid/email/profile/offline_access` فقط (لا نطاق قراءة نشر تفصيلي)، فالتقييد يأتي من دور الحساب لا من النطاق.
- **Neon:** غير مربوط. سيرفر MCP يدعم OAuth بنطاقين فقط: `read` و`write` — أي أن القراءة فقط قابلة للطلب صراحةً.

## أسرار

لا تُكتب أي قيمة سرّية في المستودع ولا في سجلات ولا في استجابات. يُشار إلى السرّ باسم المتغيّر فقط، ويُفحص وجوده بمنطق يعيد `boolean`.
