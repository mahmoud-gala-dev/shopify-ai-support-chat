// Atlas Chat — AI customer service app for Shopify stores.
// Public app: OAuth install, multi-tenant settings, theme app extension widget.

import ADMIN_HTML from './admin.html';
import WIDGET_JS from './widget.txt';
import { CORS, corsPreflight, decodeSessionShop, hmacB64, html, js, json, nowIso, normalizeShop, randomId, rateLimit, safeEqual, uuid, verifySessionToken } from './lib.js';
import { API_VERSION, authUrl, creds, exchangeCode, exchangeSessionToken, getShop, getToken, markUninstalled, registerWebhooks, saveShop, shopInfo, verifyWebhook } from './shopify.js';
import { DEFAULT_SETTINGS, addKey, deleteKey, getSettings, listKeys, maskKey, saveSettings, setKeyActive } from './settings.js';
import { geminiCall, listModels, runChat, synthesize, transcribe } from './gemini.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      if (request.method === 'OPTIONS') return corsPreflight(request);

      if (path === '/setup' && request.method === 'POST') return handleSetup(request, env);
      if (path === '/debug-shop') {
        if (!env.SETUP_TOKEN || !safeEqual(request.headers.get('x-setup-token') || '', env.SETUP_TOKEN)) return json({ error: 'forbidden' }, 403);
        const shop = normalizeShop(url.searchParams.get('shop'));
        const row = await getShop(env, shop);
        const token = await getToken(env, shop);
        const meta = { expires_at: row && row.expires_at, has_refresh: Boolean(row && row.refresh_token), installed_at: row && row.installed_at, scope: row && row.scope };
        const r = await fetch(`https://${shop}/admin/api/2026-10/graphql.json`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-shopify-access-token': token },
          body: JSON.stringify({ query: url.searchParams.get('q') || '{ shop { name currencyCode } products(first: 3) { nodes { title status } } }' }),
        });
        const ev = await env.DB.prepare("SELECT payload, at FROM events WHERE shop = ? AND type = 'token_exchange' ORDER BY at DESC LIMIT 1").bind(shop).first();
        return json({ status: r.status, meta, lastExchange: ev, body: (await r.text()).slice(0, 300) });
      }
      if (path === '/health') return json({ ok: true, app: env.APP_NAME || 'Atlas Chat', time: nowIso() });
      if (path === '/privacy') return html(privacyPage(env));
      if (path === '/install') return html(installPage(env, url));
      if (path === '/demo') {
        const shop = normalizeShop(url.searchParams.get('shop') || '');
        return html(demoPage(env, shop));
      }
      if (path === '/widget.js') return js(WIDGET_JS, 200, { 'cache-control': 'public, max-age=60' });
      if (path === '/auth') return handleAuth(request, env, url);
      if (path === '/auth/callback') return handleCallback(request, env, url);
      if (path === '/webhooks') return handleWebhook(request, env);
      if (path === '/') return handleAppHome(request, env, url);

      if (path.startsWith('/api/admin/')) return handleAdmin(request, env, url);
      if (path === '/api/bootstrap') return handleBootstrap(env, url);
      if (path === '/api/chat') return handleChat(request, env);
      if (path === '/theme-install') return handleThemeInstall(request, env, url);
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
    `ALTER TABLE shops ADD COLUMN refresh_token TEXT`,
    `ALTER TABLE shops ADD COLUMN expires_at INTEGER`,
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
  const sig = await hmacB64(creds(env, shop).secret, `${shop}:${nonce}:${ts}`);
  const state = `${nonce}.${ts}.${sig}`;
  return Response.redirect(authUrl(env, shop, state), 302);
}

async function handleCallback(request, env, url) {
  const shop = normalizeShop(url.searchParams.get('shop'));
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state') || '';
  if (!shop || !code) return html(errorPage('طلب غير مكتمل', 'التركيب لم يكتمل. جرّب من جديد من صفحة التطبيق.'), 400);

  const [nonce, ts, sig] = state.split('.');
  const expected = await hmacB64(creds(env, shop).secret, `${shop}:${nonce}:${ts}`);
  if (!safeEqual(expected, sig || '') || Date.now() - Number(ts) > 10 * 60 * 1000) {
    return html(errorPage('انتهت صلاحية الطلب', 'افتح لينك التركيب من جديد.'), 400);
  }

  const token = await exchangeCode(env, shop, code);
  await saveShop(env, shop, token, token.scope);
  try {
    const info = await shopInfo(env, shop);
    await env.DB.prepare('UPDATE shops SET shop_name = ?, currency = ? WHERE shop = ?').bind(info.name, info.currencyCode, shop).run();
  } catch {}
  try {
    await registerWebhooks(env, shop);
  } catch {}
  const host = url.searchParams.get('host') || '';
  const target = host
    ? `https://admin.shopify.com/store/${shop.replace('.myshopify.com', '')}/apps/${creds(env, shop).key}`
    : `/?shop=${shop}`;
  return Response.redirect(target, 302);
}

// ---------- app home (embedded admin) ----------

async function handleAppHome(request, env, url) {
  const shop = normalizeShop(url.searchParams.get('shop'));
  if (!shop) return html(installPage(env, url));
  const row = await getShop(env, shop);
  if (!row) return Response.redirect(`/auth?shop=${shop}`, 302);
  return html(ADMIN_HTML.replace(/__API_KEY__/g, creds(env, shop).key || '').replace(/__SHOP__/g, shop));
}

// ---------- webhooks ----------

async function handleWebhook(request, env) {
  const raw = await request.text();
  const ok = await verifyWebhook(env, raw, request.headers.get('x-shopify-hmac-sha256'), normalizeShop(request.headers.get('x-shopify-shop-domain')));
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
  const tokenShop = decodeSessionShop(token);
  const c = creds(env, tokenShop);
  const verified = await verifySessionToken(token, c.secret, c.key);
  if (!verified || !verified.shop) return null;
  const shop = verified.shop;
  try {
    const row = await getShop(env, shop);
    const stale = !row || !row.expires_at || Number(row.expires_at) - 120000 < Date.now();
    if (stale) {
      const res = await exchangeSessionToken(env, shop, token);
      await env.DB.prepare('INSERT INTO events (id, shop, type, payload, at) VALUES (?, ?, ?, ?, ?)')
        .bind(uuid(), shop, 'token_exchange', JSON.stringify(res).slice(0, 400), nowIso())
        .run();
    }
  } catch (e) {
    console.log('token exchange error', String(e).slice(0, 200));
  }
  return shop;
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

  if (path === 'install-widget' && method === 'POST') {
    const res = await installWidget(env, shop);
    return json(res.body, res.status || 200);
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
  if (res.error) {
    try {
      await env.DB.prepare('INSERT INTO events (id, shop, type, payload, at) VALUES (?, ?, ?, ?, ?)')
        .bind(uuid(), shop, 'chat_error', JSON.stringify({ error: res.error, detail: res.detail }).slice(0, 1500), nowIso())
        .run();
    } catch {}
    return json({ error: 'unavailable', message: 'معلش، المساعد مش متاح دلوقتي. جرّب تاني بعد شوية أو اكتب لنا على الواتساب وهنرد عليك.' }, 200);
  }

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


// ---------- theme injection (works without Shopify CLI / theme app extension) ----------

export async function installWidget(env, shop) {
  const token = await getToken(env, shop);
  if (!token) return { status: 400, body: { ok: false, error: 'no_token' } };
  const gql = async (query, variables) => {
    const r = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-shopify-access-token': token },
      body: JSON.stringify({ query, variables }),
    });
    const d = await r.json();
    if (d.errors) throw new Error(JSON.stringify(d.errors).slice(0, 300));
    return d.data;
  };
  const themes = await gql(`query { themes(first: 20) { nodes { id name role } } }`);
  const main = (themes.themes.nodes || []).find((t) => t.role === 'MAIN');
  if (!main) return { status: 400, body: { ok: false, error: 'no_main_theme' } };
  const themeId = main.id;
  const snippet = `<script src="${env.SHOPIFY_APP_URL}/widget.js" data-shop="{{ shop.permanent_domain }}" defer></script>`;
  const upsert = async (files) => {
    const d = await gql(`mutation($id: ID!, $files: [OnlineStoreThemeFilesUpsertFileInput!]!) {
        themeFilesUpsert(themeId: $id, files: $files) { upsertedThemeFiles { filename } userErrors { field message } }
      }`, { id: themeId, files });
    return (d.themeFilesUpsert.userErrors || []);
  };
  const e1 = await upsert([{ filename: 'snippets/atlas-chat-widget.liquid', body: { type: 'TEXT', value: snippet } }]);
  if (e1.length) return { status: 400, body: { ok: false, error: 'snippet_failed', detail: e1 } };
  const layout = await gql(`query($id: ID!) { theme(id: $id) { files(filenames: ["layout/theme.liquid"], first: 1) { nodes { filename body { ... on OnlineStoreThemeFileBodyText { content } } } } } }`, { id: themeId });
  const node = ((layout.theme.files.nodes || [])[0]);
  let content = node && node.body && node.body.content ? node.body.content : '';
  if (!content) return { status: 400, body: { ok: false, error: 'layout_missing' } };
  let injected = false;
  if (!content.includes('atlas-chat-widget')) {
    const tag = `{% render 'atlas-chat-widget' %}`;
    content = content.includes('</body>') ? content.replace('</body>', `${tag}\n</body>`) : `${content}\n${tag}`;
    const e2 = await upsert([{ filename: 'layout/theme.liquid', body: { type: 'TEXT', value: content } }]);
    if (e2.length) return { status: 400, body: { ok: false, error: 'layout_failed', detail: e2 } };
    injected = true;
  }
  return { status: 200, body: { ok: true, theme: main.name, themeId, injected } };
}

async function handleThemeInstall(request, env, url) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  const token = request.headers.get('x-setup-token') || '';
  if (!env.SETUP_TOKEN || !safeEqual(token, env.SETUP_TOKEN)) return json({ error: 'forbidden' }, 403);
  const shop = normalizeShop(url.searchParams.get('shop'));
  if (!shop) return json({ error: 'shop_required' }, 400);
  try {
    const res = await installWidget(env, shop);
    return json(res.body, res.status || 200);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e).slice(0, 300);
    const scope = /access denied for themes/i.test(msg);
    return json({ ok: false, error: scope ? 'missing_themes_scope' : msg, detail: msg, hint: scope ? 'add read_themes,write_themes to the app and reinstall' : undefined }, 400);
  }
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

function demoPage(env, shop) {
  return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>معاينة الويدجت</title>
  <style>body{margin:0;font-family:"Alexandria","Cairo",system-ui,sans-serif;background:#f4f6fb;color:#101a2c}
  .nav{display:flex;gap:18px;align-items:center;padding:16px 28px;background:#fff;border-bottom:1px solid #e6ecf6}
  .nav b{font-size:18px}.nav span{color:#5b6b85;font-size:13px}
  .hero{padding:48px 28px;background:linear-gradient(135deg,#e8f0ff,#f9fbff)}
  .hero h1{margin:0 0 8px;font-size:30px}.hero p{margin:0;color:#5b6b85}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px;padding:28px}
  .card{background:#fff;border:1px solid #e6ecf6;border-radius:16px;padding:14px}
  .card h3{font-size:14px;margin:0 0 6px}.card p{margin:0;color:#5b6b85;font-size:13px}
  .note{max-width:760px;margin:0 28px 40px;background:#fff7e8;border:1px solid #f5d9a8;color:#7a4a05;padding:12px 14px;border-radius:12px;font-size:13px;line-height:1.8}
  </style></head><body>
  <div class="nav"><b>Atlas Chat</b><span>صفحة معاينة للويدجت — بتستخدم نفس السكريبت اللي بيتركب على الثيم</span></div>
  <div class="hero"><h1>معاينة زر الشات</h1><p>الزر تحت. دوس عليه واسأل عن منتج أو سعر — الردود من بيانات المتجر الحقيقية.</p></div>
  <div class="grid">
    <div class="card"><h3>منتجات المتجر</h3><p>بحث وأسعار ومخزون من Shopify Admin API</p></div>
    <div class="card"><h3>سلة وطلب</h3><p>إضافة للسلة + لينك الدفع، وحالة الطلب برقم الطلب</p></div>
    <div class="card"><h3>صوت</h3><p>تسجيل صوت العميل + رد صوتي من Gemini</p></div>
  </div>
  <div class="note">صفحة معاينة للاختبار. المتجر: <code>${shop || 'غير محدد'}</code></div>
  <script src="/widget.js?v=4" data-shop="${shop || ''}" data-atlas-chat defer></script>
  </body></html>`;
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
