// Atlas Chat — AI customer service app for Shopify stores.
// Public app: OAuth install, multi-tenant settings, theme app extension widget.

import ADMIN_HTML from './admin.html';
import WIDGET_JS from './widget.txt';
import { CORS, corsPreflight, hmacB64, html, js, json, nowIso, normalizeShop, randomId, rateLimit, safeEqual, uuid, verifySessionToken } from './lib.js';
import { authUrl, exchangeCode, getShop, getToken, markUninstalled, registerWebhooks, saveShop, shopInfo, verifyWebhook } from './shopify.js';
import { DEFAULT_SETTINGS, addKey, deleteKey, getSettings, listKeys, maskKey, saveSettings, setKeyActive } from './settings.js';
import { geminiCall, listModels, runChat, synthesize, transcribe } from './gemini.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (request.method === 'OPTIONS') return corsPreflight(request);

      if (path === '/setup' && request.method === 'POST') return handleSetup(request, env);
      if (path === '/health') return json({ ok: true, app: env.APP_NAME || 'Atlas Chat', time: nowIso() });
      if (path === '/privacy') return html(privacyPage(env));
      if (path === '/install') return html(installPage(env, url));
      if (path === '/widget.js') return js(WIDGET_JS);
      if (path === '/auth') return handleAuth(request, env, url);
      if (path === '/auth/callback') return handleCallback(request, env, url);
      if (path === '/webhooks') return handleWebhook(request, env);
      if (path === '/') return handleAppHome(request, env, url);

      if (path.startsWith('/api/admin/')) return handleAdmin(request, env, url);
      if (path === '/api/bootstrap') return handleBootstrap(env, url);
      if (path === '/api/chat') return handleChat(request, env);
      if (path === '/api/tts') return handleTts(request, env);
      if (path === '/api/stt') return handleStt(request, env);

      return json({ error: 'not_found' }, 404);
    } catch (e) {
      return json({ error: 'server_error', detail: String(e && e.message ? e.message : e).slice(0, 300) }, 500);
    }
  },
};

// ---------- one-time schema setup ----------

async function handleSetup(request, env) {
  const token = request.headers.get('x-setup-token') || '';
  if (!env.SETUP_TOKEN || !safeEqual(token, env.SETUP_TOKEN)) return json({ error: 'forbidden' }, 403);
  const stmts = [
    `CREATE TABLE IF NOT EXISTS shops (shop TEXT PRIMARY KEY, access_token TEXT NOT NULL, scope TEXT, installed_at TEXT NOT NULL, uninstalled_at TEXT, shop_name TEXT, currency TEXT, domain TEXT)`,
    `CREATE TABLE IF NOT EXISTS settings (shop TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, shop TEXT NOT NULL, label TEXT, secret TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, failures INTEGER NOT NULL DEFAULT 0, last_error TEXT, last_used_at TEXT, created_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_keys_shop ON api_keys(shop)`,
    `CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, shop TEXT NOT NULL, session_id TEXT, started_at TEXT NOT NULL, last_at TEXT NOT NULL, messages INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS idx_conv_shop ON conversations(shop, last_at)`,
    `CREATE TABLE IF NOT EXISTS rate (k TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, shop TEXT, type TEXT, payload TEXT, at TEXT)`,
  ];
  const done = [];
  for (const stmt of stmts) {
    try {
      await env.DB.prepare(stmt).run();
      done.push('ok');
    } catch (e) {
      done.push(String(e.message || e).slice(0, 120));
    }
  }
  return json({ applied: done });
}

// ---------- OAuth ----------

async function handleAuth(request, env, url) {
  const shop = normalizeShop(url.searchParams.get('shop'));
  if (!shop) return html(errorPage('لينك غير صحيح', 'لازم تحدد اسم المتجر بشكل صحيح (مثال: mystore.myshopify.com).'), 400);
  const nonce = randomId(12);
  const ts = Date.now();
  const sig = await hmacB64(env.SHOPIFY_API_SECRET, `${shop}:${nonce}:${ts}`);
  const state = `${nonce}.${ts}.${sig}`;
  return Response.redirect(authUrl(env, shop, state), 302);
}

async function handleCallback(request, env, url) {
  const shop = normalizeShop(url.searchParams.get('shop'));
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state') || '';
  if (!shop || !code) return html(errorPage('طلب غير مكتمل', 'التركيب لم يكتمل. جرّب من جديد من صفحة التطبيق.'), 400);

  const [nonce, ts, sig] = state.split('.');
  const expected = await hmacB64(env.SHOPIFY_API_SECRET, `${shop}:${nonce}:${ts}`);
  if (!safeEqual(expected, sig || '') || Date.now() - Number(ts) > 10 * 60 * 1000) {
    return html(errorPage('انتهت صلاحية الطلب', 'افتح لينك التركيب من جديد.'), 400);
  }

  const token = await exchangeCode(env, shop, code);
  await saveShop(env, shop, token.access_token, token.scope);
  try {
    const info = await shopInfo(env, shop);
    await env.DB.prepare('UPDATE shops SET shop_name = ?, currency = ? WHERE shop = ?').bind(info.name, info.currencyCode, shop).run();
  } catch {}
  try {
    await registerWebhooks(env, shop);
  } catch {}
  const host = url.searchParams.get('host') || '';
  const target = host
    ? `https://admin.shopify.com/store/${shop.replace('.myshopify.com', '')}/apps/${env.SHOPIFY_API_KEY}`
    : `/?shop=${shop}`;
  return Response.redirect(target, 302);
}

// ---------- app home (embedded admin) ----------

async function handleAppHome(request, env, url) {
  const shop = normalizeShop(url.searchParams.get('shop'));
  if (!shop) return html(installPage(env, url));
  const row = await getShop(env, shop);
  if (!row) return Response.redirect(`/auth?shop=${shop}`, 302);
  return html(ADMIN_HTML.replace(/__API_KEY__/g, env.SHOPIFY_API_KEY || '').replace(/__SHOP__/g, shop));
}

// ---------- webhooks ----------

async function handleWebhook(request, env) {
  const raw = await request.text();
  const ok = await verifyWebhook(env, raw, request.headers.get('x-shopify-hmac-sha256'));
  if (!ok) return new Response('unauthorized', { status: 401 });
  const shop = normalizeShop(request.headers.get('x-shopify-shop-domain'));
  const topic = request.headers.get('x-shopify-topic') || '';
  if (!shop) return new Response('ok');
  if (topic === 'app/uninstalled') {
    await markUninstalled(env, shop);
    await env.DB.prepare('DELETE FROM api_keys WHERE shop = ?').bind(shop).run();
  } else if (topic === 'shop/redact') {
    await env.DB.prepare('DELETE FROM conversations WHERE shop = ?').bind(shop).run();
    await env.DB.prepare('DELETE FROM settings WHERE shop = ?').bind(shop).run();
  } else if (topic === 'customers/redact' || topic === 'customers/data_request') {
    await env.DB.prepare('INSERT INTO events (id, shop, type, payload, at) VALUES (?, ?, ?, ?, ?)')
      .bind(uuid(), shop, topic, raw.slice(0, 4000), nowIso())
      .run();
  }
  return new Response('ok');
}

// ---------- admin API ----------

async function adminShop(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  const verified = await verifySessionToken(token, env.SHOPIFY_API_SECRET, env.SHOPIFY_API_KEY);
  if (!verified || !verified.shop) return null;
  return verified.shop;
}

async function handleAdmin(request, env, url) {
  const shop = await adminShop(request, env);
  if (!shop) return json({ error: 'unauthorized' }, 401);
  const path = url.pathname.replace('/api/admin/', '');
  const method = request.method;

  if (path === 'bootstrap' && method === 'GET') {
    const settings = await getSettings(env, shop);
    const keys = await listKeys(env, shop);
    const row = await getShop(env, shop);
    const conv = await env.DB.prepare('SELECT COUNT(*) AS n, MAX(last_at) AS last FROM conversations WHERE shop = ?').bind(shop).first();
    const msgs = await env.DB.prepare('SELECT COALESCE(SUM(messages),0) AS n FROM conversations WHERE shop = ?').bind(shop).first();
    return json({
      shop,
      shopName: row ? row.shop_name : null,
      currency: row ? row.currency : null,
      settings,
      keys: keys.map((k) => ({
        id: k.id,
        label: k.label,
        active: Boolean(k.active),
        failures: k.failures,
        lastError: k.last_error,
        lastUsedAt: k.last_used_at,
        preview: '••••' + String(k.id).slice(-4),
      })),
      stats: { conversations: conv ? conv.n : 0, messages: msgs ? msgs.n : 0, lastAt: conv ? conv.last : null },
    });
  }

  if (path === 'settings' && method === 'POST') {
    const body = await request.json();
    const allowed = { ...DEFAULT_SETTINGS };
    const patch = {};
    for (const key of Object.keys(allowed)) {
      if (body.settings && Object.prototype.hasOwnProperty.call(body.settings, key)) patch[key] = body.settings[key];
    }
    if (Array.isArray(patch.suggestions)) patch.suggestions = patch.suggestions.map((s) => String(s).slice(0, 120)).slice(0, 8);
    const saved = await saveSettings(env, shop, patch);
    return json({ ok: true, settings: saved });
  }

  if (path === 'keys' && method === 'POST') {
    const body = await request.json();
    try {
      const id = await addKey(env, shop, body.key, body.label);
      return json({ ok: true, id });
    } catch (e) {
      return json({ ok: false, error: String(e.message || e) }, 400);
    }
  }

  const keyMatch = path.match(/^keys\/([^/]+)(?:\/(toggle|test))?$/);
  if (keyMatch) {
    const id = keyMatch[1];
    const action = keyMatch[2];
    if (method === 'DELETE' && !action) {
      await deleteKey(env, shop, id);
      return json({ ok: true });
    }
    if (method === 'POST' && action === 'toggle') {
      const body = await request.json();
      await setKeyActive(env, shop, id, Boolean(body.active));
      return json({ ok: true });
    }
    if (method === 'POST' && action === 'test') {
      const settings = await getSettings(env, shop);
      const res = await geminiCall(env, shop, settings.model, { contents: [{ role: 'user', parts: [{ text: 'قول تمام بس' }] }] });
      if (res.error) return json({ ok: false, error: res.error, detail: res.detail });
      const text = (((res.data.candidates || [])[0] || {}).content || {}).parts.map((p) => p.text).join(' ');
      return json({ ok: true, sample: text, keyLabel: res.keyLabel });
    }
  }

  if (path === 'models' && method === 'POST') {
    const settings = await getSettings(env, shop);
    const res = await listModels(env, shop, settings);
    return json(res);
  }

  return json({ error: 'not_found' }, 404);
}

// ---------- storefront API (public, CORS) ----------

async function publicShop(url, env, body) {
  const shop = normalizeShop(url.searchParams.get('shop') || (body && body.shop));
  if (!shop) return null;
  const row = await getShop(env, shop);
  if (!row) return null;
  return shop;
}

async function handleBootstrap(env, url) {
  const shop = await publicShop(url, env);
  if (!shop) return json({ error: 'shop_not_found' }, 404);
  const settings = await getSettings(env, shop);
  const row = await getShop(env, shop);
  if (!settings.enabled) return json({ enabled: false });
  return json({
    enabled: true,
    storeName: (row && row.shop_name) || shop,
    currency: (row && row.currency) || null,
    assistantName: settings.assistantName,
    welcome: String(settings.welcome || '').replace(/\{store\}/g, (row && row.shop_name) || shop),
    suggestions: settings.suggestions,
    primaryColor: settings.primaryColor,
    accentColor: settings.accentColor,
    position: settings.position,
    buttonLabel: settings.buttonLabel,
    voice: settings.voiceEnabled,
    autoPlayVoice: settings.autoPlayVoice,
    branding: settings.showBranding,
  });
}

async function handleChat(request, env) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  const body = await request.json().catch(() => ({}));
  const shop = await publicShop(new URL(request.url), env, body);
  if (!shop) return json({ error: 'shop_not_found' }, 404);
  const settings = await getSettings(env, shop);
  if (!settings.enabled) return json({ error: 'disabled' }, 403);
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!(await rateLimit(env, `chat:${shop}:${ip}`, 40, 300))) return json({ error: 'rate_limited' }, 429);

  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) return json({ error: 'empty' }, 400);
  const res = await runChat(env, shop, settings, messages, body.sessionId || '');
  if (res.error === 'no_keys') return json({ error: 'not_configured', message: 'المساعد لسه مش متظبط من لوحة التحكم.' }, 200);
  if (res.error) return json({ error: res.error, detail: res.detail }, 200);

  try {
    const sid = String(body.sessionId || '').slice(0, 60) || 'anon';
    const existing = await env.DB.prepare('SELECT id FROM conversations WHERE shop = ? AND session_id = ?').bind(shop, sid).first();
    if (existing) {
      await env.DB.prepare('UPDATE conversations SET last_at = ?, messages = messages + ? WHERE id = ?').bind(nowIso(), messages.length ? 2 : 1, existing.id).run();
    } else {
      await env.DB.prepare('INSERT INTO conversations (id, shop, session_id, started_at, last_at, messages) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(uuid(), shop, sid, nowIso(), nowIso(), 2)
        .run();
    }
  } catch {}

  return json({ reply: res.reply, products: res.products, cart: res.cart, handoff: res.handoff, model: res.model });
}

async function handleTts(request, env) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  const body = await request.json().catch(() => ({}));
  const shop = await publicShop(new URL(request.url), env, body);
  if (!shop) return json({ error: 'shop_not_found' }, 404);
  const settings = await getSettings(env, shop);
  if (!settings.voiceEnabled) return json({ error: 'voice_disabled' }, 403);
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!(await rateLimit(env, `tts:${shop}:${ip}`, 20, 300))) return json({ error: 'rate_limited' }, 429);
  const res = await synthesize(env, shop, settings, body.text);
  if (res.error) return json(res, 200);
  return json({ audio: res.audio, mime: res.mime });
}

async function handleStt(request, env) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  const body = await request.json().catch(() => ({}));
  const shop = await publicShop(new URL(request.url), env, body);
  if (!shop) return json({ error: 'shop_not_found' }, 404);
  const settings = await getSettings(env, shop);
  if (!settings.voiceEnabled) return json({ error: 'voice_disabled' }, 403);
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!(await rateLimit(env, `stt:${shop}:${ip}`, 20, 300))) return json({ error: 'rate_limited' }, 429);
  if (!body.audio) return json({ error: 'no_audio' }, 400);
  const res = await transcribe(env, shop, settings, body.audio, body.mime);
  return json(res);
}

// ---------- pages ----------

function errorPage(title, body) {
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
  <style>body{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:#0b1220;color:#e8eefc;display:grid;place-items:center;height:100vh;margin:0}
  .card{max-width:520px;padding:32px;border-radius:18px;background:#121b2e;border:1px solid #22304a;text-align:center}h1{font-size:20px;margin:0 0 10px}p{color:#9fb0cc;line-height:1.7;margin:0}</style></head>
  <body><div class="card"><h1>${title}</h1><p>${body}</p></div></body></html>`;
}

function installPage(env, url) {
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>تركيب ${env.APP_NAME || 'Atlas Chat'}</title>
  <style>body{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:radial-gradient(circle at 20% 10%,#1b2a4a,#080d18 60%);color:#e8eefc;display:grid;place-items:center;min-height:100vh;margin:0}
  .card{max-width:560px;width:92%;padding:36px;border-radius:22px;background:rgba(18,27,46,.92);border:1px solid #22304a;box-shadow:0 30px 80px rgba(0,0,0,.45)}
  h1{font-size:24px;margin:0 0 6px}p{color:#9fb0cc;line-height:1.8}
  input{width:100%;padding:14px 16px;border-radius:12px;border:1px solid #2a3a58;background:#0d1626;color:#e8eefc;font-size:16px;box-sizing:border-box;margin:14px 0}
  button{width:100%;padding:14px;border:0;border-radius:12px;background:linear-gradient(135deg,#3b82f6,#6366f1);color:#fff;font-size:16px;font-weight:600;cursor:pointer}
  small{color:#6b7d99;display:block;margin-top:16px;line-height:1.6}</style></head>
  <body><div class="card">
  <h1>مساعد المتجر الذكي</h1>
  <p>شات خدمة عملاء بالذكاء الاصطناعي (Gemini) يرد على عملائك من بيانات متجرك الحقيقية: المنتجات، الأسعار، المخزون، الشحن، وحالة الطلب. عربي أولًا، صوت وكتابة، وبيضيف للسلة.</p>
  <form method="get" action="/auth">
    <input name="shop" placeholder="اسم متجرك: mystore.myshopify.com" required>
    <button type="submit">تركيب على متجري</button>
  </form>
  <small>بالتركيب أنت بتوافق على إن التطبيق يقرأ المنتجات والطلبات اللازمة للرد على عملائك، وبيانات الإعدادات بتتخزن لكل متجر لوحده.</small>
  </div></body></html>`;
}

function privacyPage(env) {
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>سياسة الخصوصية — ${env.APP_NAME || 'Atlas Chat'}</title>
  <style>body{font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:#0b1220;color:#e8eefc;margin:0;padding:48px 18px}
  .wrap{max-width:760px;margin:auto}h1{font-size:26px}h2{font-size:18px;margin-top:28px;color:#9fc2ff}p,li{color:#a9b8d0;line-height:1.9}</style></head>
  <body><div class="wrap">
  <h1>سياسة الخصوصية</h1>
  <p>${env.APP_NAME || 'Atlas Chat'} تطبيق شات خدمة عملاء لمتاجر شوبيفاي، بيستخدم Gemini لتوليد الردود من بيانات المتجر.</p>
  <h2>البيانات اللي بنقراها</h2>
  <ul><li>المنتجات والأسعار والمخزون لعرضها للعميل.</li><li>حالة الطلب عند سؤال العميل عنها (رقم الطلب + الإيميل للتأكيد).</li><li>نص المحادثة لتوليد الرد، وبنحفظ عدد الرسائل لكل جلسة لإحصاءات المتجر.</li></ul>
  <h2>التخزين</h2>
  <p>كل متجر ليه صف بيانات منفصل. مفاتيح Gemini بتتخزن مشفرة (AES-256-GCM) ومش بتظهر تاني بعد الحفظ. عند إلغاء تركيب التطبيق بنمسح المفاتيح والإعدادات.</p>
  <h2>المشاركة</h2>
  <p>بنبعت نص المحادثة لـ Google Gemini لتوليد الرد، ومش بنبيع أو نشارك بيانات المتجر مع أي طرف تاني.</p>
  <h2>الحذف</h2>
  <p>بنستجيب لطلبات حذف بيانات العملاء (customers/redact) وحذف بيانات المتجر (shop/redact) عبر webhooks شوبيفاي.</p>
  </div></body></html>`;
}
