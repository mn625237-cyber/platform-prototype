# Neon بقراءة فقط — تصميم وخطة تحقق (بلا ربط إنتاجي)

## الحالة الآن

**غير متصل.** لم يُطلب أي `DATABASE_URL` إنتاجي، ولم يُنفَّذ أي استعلام على قاعدة الإنتاج من هذه الحزمة، ولم تُطبَّق أي هجرة.

## ما هو مقيس فعلًا

| الفحص | النتيجة |
| --- | --- |
| `GET https://mcp.neon.tech/.well-known/oauth-protected-resource` | 200 |
| `GET https://mcp.neon.tech/.well-known/oauth-authorization-server` | 200 — issuer `https://mcp.neon.tech`، `authorize /api/authorize`، `token /api/token`، `register /api/register` |
| نطاقات OAuth المعلنة | **`read` و`write` فقط** |
| أنواع المنح | `authorization_code`, `refresh_token` |

هذا أفضل ما وُجد لطلب «قراءة فقط» صراحة: النطاق `read` وحده.

## المسار الموصى به (أ): MCP بنطاق `read`

1. تفتح إعدادات OpenHands → MCP، وتضيف `https://mcp.neon.tech` مع تحديد النطاق `read` **دون** `write`.
2. توافق في شاشة Neon.
3. أتحقق، وأسجّل النتيجة. أي حالة غير `read` تُرفض.

**الحدّ:** أداة MCP قد تعرض أدوات كتابة رغم النطاق؛ إن ظهرت، تُذكر صراحةً ولا تُستخدم، وتُقيَّد في منصتي بقائمة سماح للأدوات القرائية فقط.

## المسار البديل (ب): دور PostgreSQL للقراءة فقط

يُستخدم إذا لم يكن OAuth مقبولًا. **لا يُنفَّذ من الوكيل** — تغيير في قاعدة البيانات يحتاج موافقتك وتعليماتك:

```sql
-- تُطبَّق بيدك على قاعدة الإنتاج، ليست جزءًا من هذه الحزمة
CREATE ROLE platform_readonly LOGIN PASSWORD '<تُدخلها أنت، لا تُرسل لي>';
GRANT CONNECT ON DATABASE <db> TO platform_readonly;
GRANT USAGE ON SCHEMA public TO platform_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO platform_readonly;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO platform_readonly;
-- تأكيد عدم الكتابة:
REVOKE CREATE ON SCHEMA public FROM platform_readonly;
```

ثم تُخزَّن سلسلة الاتصال في سجل أسرار OpenHands باسم متغيّر خاص (`NEON_READONLY_URL`) — **لا** تُستخدم `DATABASE_URL` الإنتاجية، ولا تُرسل في محادثة.

## خطة التحقق قبل أي ربط فعلي

**إيجابي:**
1. `select current_user` يعيد `platform_readonly` (أو الدور المخصّص).
2. قراءة الجداول الموجودة: `users`, `projects`, `tasks`, وأي جدول تكاملات.
3. قراءة حالة الهجرات للتأكد أنها `001`–`003` فقط.
4. تشغيل `EXPLAIN` لاستعلام تشخيصي بلا تنفيذ كتابة.

**سلبي:**
5. `INSERT` في جدول اختباري يفشل بـ `permission denied`.
6. `CREATE TABLE` يفشل.
7. أي محاولة `ALTER`/`DROP` تفشل.

**لا يحدث في هذه الحزمة:** لا هجرة، لا كتابة، لا اتصال بالإنتاج.

## ما يُبنى داخل منصتي لاحقًا

مسار تشخيص يقرأ المخطط والإحصاءات فقط، بصلاحية قراءة، ويعيد أسماء وحالات لا قيمًا سرّية. غير منفَّذ الآن.
