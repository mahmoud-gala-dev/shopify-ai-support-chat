// Small helpers: responses, crypto, JWT, ids, shop validation.

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, authorization',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-max-age': '86400',
};

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...extra },
  });
}

export function text(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
}

export function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

export function js(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', ...headers },
  });
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function toB64Url(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64Url(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toB64(bytes) {
  let bin = '';
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin);
}

export function fromB64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

export async function hmacB64(secret, message) {
  return toB64(await hmac(secret, message));
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

async function aesKey(b64) {
  const raw = fromB64(b64);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

// Encrypt a string with AES-256-GCM. Returns "iv.ciphertext" (base64url).
export async function encryptSecret(plain, keyB64) {
  const key = await aesKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain));
  return toB64Url(iv) + '.' + toB64Url(ct);
}

export async function decryptSecret(payload, keyB64) {
  const [ivPart, ctPart] = String(payload).split('.');
  if (!ivPart || !ctPart) throw new Error('bad cipher');
  const key = await aesKey(keyB64);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64Url(ivPart) }, key, fromB64Url(ctPart));
  return dec.decode(pt);
}

export function randomId(len = 24) {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return toB64Url(bytes).slice(0, len);
}

export function uuid() {
  return crypto.randomUUID();
}

const SHOP_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

export function normalizeShop(input) {
  if (!input) return null;
  let s = String(input).trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (s.endsWith('.myshopify.com')) return SHOP_RE.test(s) ? s : null;
  if (/^[a-z0-9][a-z0-9-]*$/.test(s)) return s + '.myshopify.com';
  return null;
}

export function shopFromRequest(url, body) {
  const u = new URL(url);
  return normalizeShop(u.searchParams.get('shop') || (body && body.shop) || '');
}

// Verify a Shopify App Bridge session token (JWT, HS256, signed with the app secret).
export function decodeSessionShop(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(dec.decode(fromB64Url(parts[1])));
    return payload.dest ? String(payload.dest).replace(/^https:\/\//, '').toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function verifySessionToken(token, secret, clientId) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  let header, payload;
  try {
    header = JSON.parse(dec.decode(fromB64Url(h)));
    payload = JSON.parse(dec.decode(fromB64Url(p)));
  } catch {
    return null;
  }
  if (header.alg !== 'HS256') return null;
  const expected = toB64Url(await hmac(secret, h + '.' + p));
  if (!safeEqual(expected, s)) return null;
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < now - 30) return null;
  if (payload.nbf && payload.nbf > now + 30) return null;
  if (clientId && payload.aud && payload.aud !== clientId) return null;
  let shop = null;
  if (payload.dest) {
    try {
      shop = normalizeShop(new URL(payload.dest).host);
    } catch {
      shop = null;
    }
  }
  return { payload, shop };
}

export function corsPreflight(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  return null;
}

export function nowIso() {
  return new Date().toISOString();
}

export async function rateLimit(env, key, limit, windowSec) {
  const bucket = Math.floor(Date.now() / 1000 / windowSec);
  const id = key + ':' + bucket;
  const row = await env.DB.prepare('SELECT count FROM rate WHERE k = ?').bind(id).first();
  if (!row) {
    await env.DB.prepare('INSERT INTO rate (k, window_start, count) VALUES (?, ?, 1) ON CONFLICT(k) DO UPDATE SET count = count + 1').bind(id, bucket).run();
    return true;
  }
  if (row.count >= limit) return false;
  await env.DB.prepare('UPDATE rate SET count = count + 1 WHERE k = ?').bind(id).run();
  return true;
}
