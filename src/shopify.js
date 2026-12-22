// Shopify: OAuth install, Admin API calls, webhooks, and the store tools the assistant can use.

import { decryptSecret, encryptSecret, hmacB64, normalizeShop, safeEqual } from './lib.js';

export const API_VERSION = '2025-10';

export function authUrl(env, shop, state) {
  const params = new URLSearchParams({
    client_id: env.SHOPIFY_API_KEY,
    scope: env.SCOPES,
    redirect_uri: `${env.SHOPIFY_APP_URL}/auth/callback`,
    state,
  });
  return `https://${shop}/admin/oauth/authorize?${params.toString()}`;
}

export async function exchangeCode(env, shop, code) {
  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ client_id: env.SHOPIFY_API_KEY, client_secret: env.SHOPIFY_API_SECRET, code }),
  });
  if (!res.ok) throw new Error(`token exchange failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  if (!data.access_token) throw new Error('no access_token in response');
  return data;
}

export async function saveShop(env, shop, token, scope) {
  const enc = await encryptSecret(token, env.ENCRYPTION_KEY);
  await env.DB.prepare(
    `INSERT INTO shops (shop, access_token, scope, installed_at, uninstalled_at)
     VALUES (?, ?, ?, ?, NULL)
     ON CONFLICT(shop) DO UPDATE SET access_token = excluded.access_token, scope = excluded.scope, installed_at = excluded.installed_at, uninstalled_at = NULL`
  )
    .bind(shop, enc, scope || '', new Date().toISOString())
    .run();
}

export async function getShop(env, shop) {
  return env.DB.prepare('SELECT * FROM shops WHERE shop = ? AND uninstalled_at IS NULL').bind(shop).first();
}

export async function getToken(env, shop) {
  const row = await getShop(env, shop);
  if (!row) return null;
  return decryptSecret(row.access_token, env.ENCRYPTION_KEY);
}

export async function markUninstalled(env, shop) {
  await env.DB.prepare('UPDATE shops SET uninstalled_at = ? WHERE shop = ?').bind(new Date().toISOString(), shop).run();
}

export async function adminGraphql(env, shop, query, variables = {}) {
  const token = await getToken(env, shop);
  if (!token) throw new Error('shop_not_installed');
  const res = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-shopify-access-token': token },
    body: JSON.stringify({ query, variables }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`admin api ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  if (data && data.errors) throw new Error('admin api errors: ' + JSON.stringify(data.errors).slice(0, 300));
  return data && data.data;
}

export async function shopInfo(env, shop) {
  const data = await adminGraphql(
    env,
    shop,
    `query { shop { name myshopifyDomain currencyCode email contactEmail shopOwnerName billingAddress { country } } }`
  );
  return data.shop;
}

const WEBHOOK_TOPICS = ['APP_UNINSTALLED', 'CUSTOMERS_DATA_REQUEST', 'CUSTOMERS_REDACT', 'SHOP_REDACT'];

export async function registerWebhooks(env, shop) {
  const results = [];
  for (const topic of WEBHOOK_TOPICS) {
    try {
      const data = await adminGraphql(
        env,
        shop,
        `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
           webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
             userErrors { field message }
             webhookSubscription { id }
           }
         }`,
        { topic, sub: { uri: `${env.SHOPIFY_APP_URL}/webhooks`, format: 'JSON' } }
      );
      results.push({ topic, ok: !(data.webhookSubscriptionCreate.userErrors || []).length, errors: data.webhookSubscriptionCreate.userErrors });
    } catch (e) {
      results.push({ topic, ok: false, error: String(e).slice(0, 200) });
    }
  }
  return results;
}

export async function verifyWebhook(env, rawBody, hmacHeader) {
  if (!hmacHeader) return false;
  const digest = await hmacB64(env.SHOPIFY_API_SECRET, rawBody);
  return safeEqual(digest, hmacHeader);
}

// ---------- store tools ----------

export function numericId(gid) {
  const m = String(gid || '').match(/(\d+)$/);
  return m ? m[1] : null;
}

export function cartUrl(shop, items) {
  const parts = items.map((i) => `${i.variantId}:${i.quantity}`).join(',');
  return `https://${shop}/cart/${parts}`;
}

export async function searchProducts(env, shop, query, limit = 6) {
  const q = String(query || '').trim();
  const data = await adminGraphql(
    env,
    shop,
    `query($q: String, $n: Int!) {
       products(first: $n, query: $q, sortKey: RELEVANCE) {
         nodes {
           id title handle status
           featuredImage { url altText }
           priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
           variants(first: 10) {
             nodes { id title availableForSale inventoryQuantity price sku }
           }
           description
         }
       }
     }`,
    { q: q || null, n: Math.max(1, Math.min(10, limit)) }
  );
  const nodes = (data.products.nodes || []).filter((p) => p.status === 'ACTIVE');
  return nodes.map((p) => shapeProduct(p, shop));
}

export async function getProduct(env, shop, handleOrId) {
  const key = String(handleOrId || '').trim();
  if (!key) return null;
  const isGid = key.startsWith('gid://');
  const data = await adminGraphql(
    env,
    shop,
    isGid
      ? `query($id: ID!) { product(id: $id) { id title handle status description featuredImage { url altText } priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } } variants(first: 10) { nodes { id title availableForSale inventoryQuantity price sku } } } }`
      : `query($h: String!) { product(handle: $h) { id title handle status description featuredImage { url altText } priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } } variants(first: 10) { nodes { id title availableForSale inventoryQuantity price sku } } } }`,
    isGid ? { id: key } : { h: key.replace(/^\//, '') }
  );
  return data.product ? shapeProduct(data.product, shop) : null;
}

function shapeProduct(p, shop) {
  const variants = (p.variants?.nodes || []).map((v) => ({
    id: v.id,
    variantId: numericId(v.id),
    title: v.title,
    price: v.price,
    available: v.availableForSale,
    stock: typeof v.inventoryQuantity === 'number' ? v.inventoryQuantity : null,
    sku: v.sku || null,
  }));
  const price = p.priceRangeV2?.minVariantPrice;
  return {
    id: p.id,
    title: p.title,
    handle: p.handle,
    url: shop ? `https://${shop}/products/${p.handle}` : null,
    image: p.featuredImage?.url || null,
    price: price ? { amount: price.amount, currency: price.currencyCode } : null,
    description: (p.description || '').slice(0, 600),
    variants,
    inStock: variants.some((v) => v.available),
  };
}

export async function orderStatus(env, shop, orderNumber, email) {
  const raw = String(orderNumber || '').trim().replace(/^#/, '');
  if (!raw) return { error: 'order_number_required' };
  const q = `name:#${raw}`;
  const data = await adminGraphql(
    env,
    shop,
    `query($q: String!) {
       orders(first: 3, query: $q) {
         nodes {
           id name email createdAt cancelledAt
           displayFulfillmentStatus displayFinancialStatus
           totalPriceSet { shopMoney { amount currencyCode } }
           lineItems(first: 10) { nodes { title quantity } }
           fulfillments(first: 5) { status trackingInfo { number url company } }
         }
       }
     }`,
    { q }
  );
  const order = (data.orders.nodes || [])[0];
  if (!order) return { found: false };
  if (email && String(order.email || '').toLowerCase() !== String(email).toLowerCase()) {
    return { found: true, email_mismatch: true };
  }
  return {
    found: true,
    order: {
      name: order.name,
      date: order.createdAt,
      financial: order.displayFinancialStatus,
      fulfillment: order.displayFulfillmentStatus,
      cancelled: Boolean(order.cancelledAt),
      total: order.totalPriceSet?.shopMoney,
      items: (order.lineItems.nodes || []).map((l) => `${l.title} × ${l.quantity}`),
      tracking: (order.fulfillments || []).flatMap((f) => (f.trackingInfo || []).map((t) => ({ company: t.company, number: t.number, url: t.url }))),
    },
  };
}

export async function shopPolicies(env, shop) {
  try {
    const data = await adminGraphql(env, shop, `query { shop { shopPolicies { type body } } }`);
    const out = {};
    for (const p of data.shop.shopPolicies || []) out[p.type] = String(p.body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200);
    return out;
  } catch {
    return {};
  }
}

export async function findVariant(env, shop, variantIdOrTitle) {
  const key = String(variantIdOrTitle || '').trim();
  if (!key) return null;
  if (/^\d+$/.test(key)) {
    const data = await adminGraphql(
      env,
      shop,
      `query($id: ID!) { productVariant(id: $id) { id title price availableForSale product { title handle } } }`,
      { id: `gid://shopify/ProductVariant/${key}` }
    );
    return data.productVariant;
  }
  const products = await searchProducts(env, shop, key, 3);
  const first = products[0];
  if (!first) return null;
  const variant = first.variants.find((v) => v.available) || first.variants[0];
  return variant ? { id: variant.id, title: variant.title, product: { title: first.title, handle: first.handle } } : null;
}
