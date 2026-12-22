// Per-shop settings with sane Arabic defaults.

import { decryptSecret, encryptSecret, randomId, nowIso } from './lib.js';

export const DEFAULT_SETTINGS = {
  enabled: true,
  assistantName: 'مساعد المتجر',
  welcome: 'أهلاً بيك في {store} 👋 أنا مساعد المتجر، أقدر أساعدك في المنتجات، الأسعار، الشحن، أو حالة طلبك. تحب نساعدك في إيه؟',
  suggestions: [
    'عايز أشوف المنتجات المتاحة',
    'الشحن بيوصل في كام يوم؟',
    'إزاي أرجّع أو أستبدل منتج؟',
    'عايز أعرف حالة طلبي',
  ],
  primaryColor: '#1f6feb',
  accentColor: '#0b1f3a',
  position: 'left',
  buttonLabel: 'تحدث معنا',
  voiceEnabled: true,
  autoPlayVoice: false,
  voiceName: 'Kore',
  language: 'ar',
  tone: 'ودود، مختصر، ومحترف',
  supportPhone: '',
  supportWhatsapp: '',
  shippingPolicy: '',
  returnPolicy: '',
  escalationMessage: 'لو محتاج مساعدة بشرية، اكتب "موظف" وهنوصلك بالدعم.',
  model: 'gemini-2.5-flash',
  ttsModel: 'gemini-2.5-flash-preview-tts',
  maxToolRounds: 4,
  showBranding: true,
};

export async function getSettings(env, shop) {
  const row = await env.DB.prepare('SELECT data FROM settings WHERE shop = ?').bind(shop).first();
  let stored = {};
  if (row) {
    try {
      stored = JSON.parse(row.data);
    } catch {
      stored = {};
    }
  }
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveSettings(env, shop, patch) {
  const current = await getSettings(env, shop);
  const next = { ...current, ...patch };
  await env.DB.prepare(
    'INSERT INTO settings (shop, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(shop) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
  )
    .bind(shop, JSON.stringify(next), nowIso())
    .run();
  return next;
}

export async function listKeys(env, shop) {
  const rows = await env.DB.prepare('SELECT * FROM api_keys WHERE shop = ? ORDER BY created_at ASC').bind(shop).all();
  return rows.results || [];
}

export async function addKey(env, shop, rawKey, label) {
  const clean = String(rawKey || '').trim();
  if (!clean || clean.length < 10) throw new Error('invalid_key');
  const enc = await encryptSecret(clean, env.ENCRYPTION_KEY);
  const id = randomId(16);
  await env.DB.prepare('INSERT INTO api_keys (id, shop, label, secret, active, failures, created_at) VALUES (?, ?, ?, ?, 1, 0, ?)')
    .bind(id, shop, label || 'مفتاح Gemini', enc, nowIso())
    .run();
  return id;
}

export async function deleteKey(env, shop, id) {
  await env.DB.prepare('DELETE FROM api_keys WHERE shop = ? AND id = ?').bind(shop, id).run();
}

export async function setKeyActive(env, shop, id, active) {
  await env.DB.prepare('UPDATE api_keys SET active = ?, failures = 0 WHERE shop = ? AND id = ?').bind(active ? 1 : 0, shop, id).run();
}

export async function activeKeys(env, shop) {
  const rows = await listKeys(env, shop);
  const out = [];
  for (const row of rows) {
    if (!row.active) continue;
    try {
      out.push({ id: row.id, label: row.label, key: await decryptSecret(row.secret, env.ENCRYPTION_KEY) });
    } catch {
      // skip undecryptable row
    }
  }
  return out;
}

export async function markKeyFailure(env, shop, id, message) {
  await env.DB.prepare('UPDATE api_keys SET failures = failures + 1, last_error = ? WHERE shop = ? AND id = ?')
    .bind(String(message || '').slice(0, 300), shop, id)
    .run();
}

export async function markKeyUsed(env, shop, id) {
  await env.DB.prepare('UPDATE api_keys SET last_used_at = ? WHERE shop = ? AND id = ?').bind(nowIso(), shop, id).run();
}

export function maskKey(key) {
  const k = String(key || '');
  if (k.length < 8) return '••••';
  return k.slice(0, 4) + '••••••••' + k.slice(-4);
}
