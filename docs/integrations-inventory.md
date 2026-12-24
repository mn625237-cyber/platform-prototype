# جرد التكاملات — ما هو متاح فعلًا وما لم يُنفَّذ

كل بند هنا مقيس من المستودع أو من بيئة التنفيذ بتاريخ هذه الحزمة. لا يوجد في هذا الملف أي سرّ أو قيمة اعتماد.

## 1. GitHub — متاح ومربوط

| البند | القيمة |
| --- | --- |
| الوسيلة | GitHub App باسم `openhands-ai`، معرّف التثبيت `196202419` |
| نطاق التثبيت | `repository_selection = selected`، مستودع واحد: `mn625237-cyber/platform-prototype` |
| الصلاحيات | `contents: write` · `pull_requests: write` · `issues: write` · `actions: write` · `workflows: write` · `statuses: write` · `repository_hooks: write` · `metadata: read` |
| الأحداث المشتركة | `push`, `pull_request`, `pull_request_review`, `pull_request_review_comment`, `issues`, `issue_comment`, `commit_comment`, `release`, `status`, `workflow_job`, `workflow_run` |
| ما هو محجوب | لا `administration` (لا تغيير إعدادات ولا حماية فروع)، لا `secrets`، لا `environments`/`deployments` |

**آلية الدفع إلى Git:** لا يُخزَّن اعتماد GitHub في بيئة التنفيذ. مُبادِل اعتماد git في الصندوق يقرأ توكن OpenHands من `~/.openhands/git-credentials/<provider>.token` ويستبدله لحظيًا من نقطة `…/api/v1/webhooks/secrets`، ثم يعيد `username/password` إلى git. مزوّدان موجودان: `github` و`github-2`.

**متاح الآن:** قراءة الكود والفروع، قراءة PRs، إنشاء فرع، commits، دفع، إنشاء PR وتحديثه، قراءة حالة CI.
**غير منفَّذ:** فصل صلاحية القراءة عن الكتابة داخل تثبيت واحد؛ إدارة إعدادات المستودع؛ قراءة أسرار Actions.

## 2. Vercel — غير مربوط

| البند | القيمة المقيسة |
| --- | --- |
| سيرفر MCP | `https://mcp.vercel.com/` يستجيب، ووثيقة المورد المحمي تعيد 200 |
| جهة التصريح | `https://vercel.com` (وليست السيرفر نفسه) |
| نطاقات OAuth المعلنة | `openid`, `email`, `profile`, `offline_access`, `ema_issuer:manage` |
| نقاط OAuth | `authorize: https://vercel.com/oauth/authorize` · `token: https://vercel.com/api/login/oauth/token` · `register: https://vercel.com/api/login/oauth/register` |
| PKCE | `S256` مدعوم، وتسجيل العملاء الديناميكي مدعوم |
| الوثائق المعلنة | `https://vercel.com/docs/mcp/vercel-mcp` |
| حالة الربط في منصتي | **غير متصل** — لا اعتماد، ولا عملية OAuth بدأت |

**الاستنتاج المهم:** لا يوجد نطاق OAuth تفصيلي للقراءة مقابل النشر. حدود الصلاحية تأتي من **دور الحساب الذي يوافق** ومن نطاق الفريق/المشروع، لا من نص النطاق. لذلك الضابط العملي هو: الموافقة بحساب/دور لا يملك النشر إلى الإنتاج، وعدم بناء أي إجراء نشر في منصتي أصلًا.

**مطلوب للمستقبل:** قراءة Deployments وPreviews وحالة البناء والسجلات. غير منفَّذ بعد، وينتظر موافقتك.

## 3. Neon — غير مربوط

| البند | القيمة المقيسة |
| --- | --- |
| سيرفر MCP | `https://mcp.neon.tech` يستجيب، ووثيقة المورد المحمي تعيد 200 |
| جهة التصريح | `https://mcp.neon.tech` |
| نطاقات OAuth المعلنة | `read`, `write` **فقط** |
| نقاط OAuth | `authorize: /api/authorize` · `token: /api/token` · `register: /api/register` |
| أنواع المنح | `authorization_code`, `refresh_token` |
| الوثائق المعلنة | `https://neon.com/docs/ai/neon-mcp-server` |
| حالة الربط | **غير متصل** — ولم يُطلب أي `DATABASE_URL` إنتاجي |

**الاستنتاج المهم:** هنا يمكن طلب `read` وحده، وهذا أقرب ما يوجد إلى «قراءة فقط» حقيقية على مستوى النطاق.

## 4. بيئة هانز نفسها

| القدرة | الحالة |
| --- | --- |
| سيرفر الوكيل | `http://127.0.0.1:60000`، OpenHands SDK v1.73.1 |
| MCP عبر OAuth | مدعوم في السيرفر: `/api/mcp/oauth/start`, `/status/{job}`, `/callback/{job}`, `/api/mcp/test`, `/api/settings/mcp/{key}` |
| سيرفرات MCP مُعرَّفة | **لا شيء** |
| سجل الأسرار | `/api/settings/secrets` (القيم لا تُقرأ من الوكيل) |
| سياسة الموافقة على الإجراءات | `/api/conversations/{id}/confirmation_policy` + `respond_to_confirmation` |
| قراءة PRs وديفّات Git من الواجهة | `/api/git/changes|commits|diff`, `/api/git/repositories/search`, `/api/git/repositories/{owner}/{repo}/pull-requests/{n}` |
| جدولة/أتمتة (cron/webhooks) | **غير موجودة محليًا** (لا نقاط نهاية). متاحة في OpenHands Cloud فقط |

## 5. طريقة الاستدلال المرفوضة

وجود عنوان MCP يستجيب، أو رد 401، أو صلاحية `openid` — **لا يعني نجاح ربط**. النجاح يُثبت فقط بنداء قراءة ناجح بعد الموافقة، مع تسجيل النتيجة. هذا ما تتبعه منصتي في `api/_lib/integrations/verify.ts`.
