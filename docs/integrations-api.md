# واجهة الاتصالات — ما تفعله وما لا تفعله

## المبدأ

الحالة تُستنتج من دليل، لا من وجود متغيّر بيئة. `connected` لا تظهر إلا بعد نداء قراءة نجح فعليًا، ويُحفظ وقت الفحص معها. أي مزوّد لا يملك فحصًا منفَّذًا يظهر `disconnected` أو `failed`، ولا يظهر `connected` أبدًا.

## المسارات

| المسار | الطريقة | يشترط | الغرض |
| --- | --- | --- | --- |
| `/api/integrations` | GET | جلسة | قائمة المزوّدين بحالتها المشتقة |
| `/api/integrations/{id}/verify` | POST | جلسة + Origin | تنفيذ فحص قراءة وتسجيل نتيجته |
| `/api/integrations/{id}/actions` | GET | جلسة | سجل إجراءات هذا المزوّد |
| `/api/integrations/{id}/actions` | POST | جلسة + Origin | طلب إجراء ضمن نطاق معلن |
| `/api/integrations/actions/{actionId}/decide` | POST | جلسة + Origin | موافقة بشرية أو رفض |
| `/api/integrations/audit` | GET | جلسة | سجل التدقيق العام |

لا يُعاد أي سرّ في أي استجابة. `credentialRef` هو **اسم** متغيّر البيئة فقط، و`payload` الطلب لا يظهر في السجل، و`result` يمرّ على `redactValue` بقيم الأسرار المعروفة.

## الحالة والانتقالات

```
disconnected ──▶ pending_approval ──▶ connected
      │                │                 │
      ├──▶ connected   ├──▶ failed ──▶ disconnected
      └──▶ failed      └──▶ disconnected
```

`canTransition` في `api/_lib/integrations/state.ts`، و`saveState` يرفض أي حافة غير مسموحة. `connected → pending_approval` ممنوعة: لا يسقط اتصال مُثبت إلى انتظار بصمت.

## بوابة الموافقة

`requiresApproval(risk)` يعيد `true` لكل شيء عدا `read`. طلب `write|deploy|secret` يُنشئ صفًا `pending` ولا ينفّذ شيئًا. الموافقة تحتاج مُعتمِدًا معرَّفًا (جلسة إنسان)، والتنفيذ يحدث مرة واحدة، ورفض الطلب لا ينفّذ. في هذه المرحلة `EXECUTORS` فارغة عن قصد: أي إجراء كان سيُنفَّذ يُرفض بسبب `executor_not_implemented` بدل الإبلاغ بنجاح وهمي.

## الهجرة

`migrations/004_integrations.sql` تُنشئ `integrations` و`integration_actions` وتزرع ثلاثة صفوف. **تُطبَّق يدويًا**؛ لا شيء في الكود يطبّقها، ولم تُطبَّق على الإنتاج في هذه الحزمة. `credential_ref` يحمل اسم المتغيّر فقط، والتعليق في القاعدة ينصّ على ذلك.

## تشغيل مزوّد جديد لاحقًا

1. أضف نطاقاته في `catalog.ts`، واذكر ما لا يُمنح في `forbidden`.
2. خزّن اعتمادًا **بقراءة فقط** في متغيّر البيئة المذكور في `credentialEnv`.
3. اضغط «فحص الحالة»: إن نجح النداء تظهر `connected` مع وقت الفحص.
4. أضف `Executor` للنطاق في `EXECUTORS` حين يوجد مسار قراءة حقيقي.
5. الإجراءات غير القرائية تبقى `pending` حتى موافقة صريحة من الشاشة.

## الاختبارات

`npm test` يشغّل `tests/ts-resolve.mjs` الذي يسجّل خطافًا يحوّل `./x.js` النسبي إلى `x.ts` عند وجوده. سبب الحاجة: الخادم يستورد إخوته بامتداد `.js` (وهو ما يتطلبه ESM المنشور)، وتجريد الأنواع في Node لا يتبع هذا التحويل، فكان أي ملف يستورد غيره غير قابل للاختبار. الخطاف لا يغيّر شيئًا في وقت التشغيل ولا في الحزمة المنشورة.

ملفات الاختبار المضافة: `integrations-catalog`, `integrations-state`, `integrations-secrets`, `integrations-verify`, `integrations-actions`, `integrations-api`, `integrations-ui-model`.
