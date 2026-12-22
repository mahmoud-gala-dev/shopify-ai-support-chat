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
