# Atlas Chat — مساعد خدمة عملاء بالذكاء الاصطناعي لمتاجر شوبيفاي

تطبيق شوبيفاي (public app, multi-tenant) بيحط زر شات عائم على المتجر، بيرد على العملاء
بالعربي من بيانات المتجر الحقيقية (منتجات، أسعار، مخزون، شحن، حالة طلب)، بيضيف للسلة،
وبيدعم الصوت (تسجيل العميل + رد صوتي TTS من Gemini).

## المكوّنات

| الجزء | الملف |
| --- | --- |
| Worker + OAuth + APIs | `src/index.js` |
| تكامل شوبيفاي (Admin GraphQL, webhooks) | `src/shopify.js` |
| Gemini (تعدد المفاتيح + أدوات + صوت) | `src/gemini.js` |
| إعدادات كل متجر (مشفرة) | `src/settings.js` |
| واجهة الأدمن (embedded) | `src/admin.html` |
| ويدجت المتجر | `src/widget.txt` |
| theme app extension | `extensions/atlas-chat/` |
| قاعدة البيانات | `schema.sql` |

## النشر

```bash
npm i
wrangler d1 create atlas_chat          # حط database_id في wrangler.toml
wrangler d1 execute atlas_chat --file schema.sql --remote
wrangler secret put SHOPIFY_API_SECRET
wrangler secret put ENCRYPTION_KEY     # 32 بايت base64
wrangler deploy
```

بعد النشر: حط `SHOPIFY_API_KEY` و`SHOPIFY_APP_URL` في `wrangler.toml` واعمل deploy تاني.

## التركيب على متجر

1. افتح `https://<worker>/install` واكتب `mystore.myshopify.com`.
2. وافق على الصلاحيات.
3. من الأدمن: Online Store ← Themes ← Customize ← App embeds ← فعّل **Atlas Chat**.
4. ضيف مفتاح Gemini من صفحة التطبيق في الأدمن.

## الصلاحيات

`read_products, read_inventory, read_orders, read_fulfillments, read_customers`

## ملاحظات

- مفاتيح Gemini بتتخزن مشفرة AES-256-GCM لكل متجر، وبتتبدل تلقائيًا لو مفتاح فشل أو خلصت حصته.
- عند إلغاء التركيب بنمسح المفاتيح والإعدادات، وبنستجيب لـ GDPR webhooks.

## نسخة تانية لمتجر واحد (Custom distribution)

التطبيق العام مش بيتثبت على متجر حقيقي قبل المراجعة. لمتجر واحد بعينه (زي أطلس) بنعمل app record تاني بتوزيع **Custom distribution**، ونفس الـWorker يخدم الاتنين:

```toml
[vars]
EXTRA_API_KEY   = "<client id للتطبيق التاني>"
EXTRA_APP_SHOPS = "atlas-eg.myshopify.com"
```

```bash
wrangler secret put EXTRA_API_SECRET   # client secret للتطبيق التاني
wrangler deploy
```

- `EXTRA_APP_SHOPS` قائمة متاجر مفصولة بفواصل. أي متجر فيها بيستخدم `EXTRA_*`، والباقي بيستخدم `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET`.
- التوزيع Custom بيتظبط من Dev Dashboard ← التطبيق ← Distribution. الاختيار ده **مش بيتغير بعد التأكيد**، ولازم حساب الشريك يكون متحقق (identity verified) قبل ما يتفعّل.
- التطبيق التاني لازم يطلب `read_themes,write_themes` عشان تقدر تحقن سطر الويدجت في الثيم من غير Shopify CLI.

### تفعيل الزر على الثيم بدون theme app extension

لو التطبيق مش منشور كـ theme app extension (أو مفيش Shopify CLI)، استخدم endpoint الأدمن `POST /api/admin/install-widget`:

- بياخد الثيم الرئيسي، بيكتب `snippets/atlas-chat-widget.liquid` فيه `<script src="<worker>/widget.js" data-shop="{{ shop.permanent_domain }}" defer></script>`، وبيضيف `{% render 'atlas-chat-widget' %}` قبل `</body>` في `layout/theme.liquid`.
- محتاج سكوب `read_themes` + `write_themes`.
- آمن يتنفذ أكتر من مرة: بيتحقق إن السطر مش موجود قبل ما يضيفه.
