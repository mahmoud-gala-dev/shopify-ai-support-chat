// Gemini: multi-key rotation, function calling against live store data, voice in/out.

import { activeKeys, markKeyFailure, markKeyUsed } from './settings.js';
import { cartUrl, findVariant, getProduct, orderStatus, searchProducts, shopPolicies, shopInfo } from './shopify.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export async function geminiCall(env, shop, model, body, { keys } = {}) {
  const list = keys && keys.length ? keys : await activeKeys(env, shop);
  if (!list.length) return { error: 'no_keys' };
  let last = null;
  for (const item of list) {
    let res = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(`${BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(item.key)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.status !== 503 && res.status !== 500) break;
      await new Promise((r) => setTimeout(r, 700 + attempt * 900));
    }
    if (res.ok) {
      const data = await res.json();
      await markKeyUsed(env, shop, item.id);
      return { data, keyId: item.id, keyLabel: item.label };
    }
    const text = await res.text();
    last = { status: res.status, text: text.slice(0, 400) };
    const retryable = res.status === 429 || res.status === 403 || res.status === 401 || res.status === 503 || /quota|exhausted|invalid api key|API_KEY_INVALID/i.test(text);
    if (retryable) {
      await markKeyFailure(env, shop, item.id, `${res.status}: ${text.slice(0, 160)}`);
      continue;
    }
    return { error: 'gemini_error', status: res.status, detail: text.slice(0, 400) };
  }
  return { error: 'all_keys_failed', detail: last };
}

export async function listModels(env, shop, settings) {
  const keys = await activeKeys(env, shop);
  if (!keys.length) return { error: 'no_keys' };
  const res = await fetch(`${BASE}/models?pageSize=200&key=${encodeURIComponent(keys[0].key)}`);
  if (!res.ok) return { error: 'list_failed', detail: (await res.text()).slice(0, 300) };
  const data = await res.json();
  return {
    models: (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, '')),
  };
}

const TOOL_DECLARATIONS = [
  {
    name: 'search_products',
    description: 'ابحث في منتجات المتجر بالاسم أو الوصف أو النوع. استخدمها دائمًا قبل ذكر أي منتج أو سعر.',
    parameters: {
      type: 'OBJECT',
      properties: {
        query: { type: 'STRING', description: 'كلمات البحث بالعربي أو الإنجليزي' },
        limit: { type: 'NUMBER', description: 'عدد النتائج من 1 إلى 8' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_product',
    description: 'تفاصيل منتج واحد ومتغيراته ومخزونه.',
    parameters: { type: 'OBJECT', properties: { handle: { type: 'STRING', description: 'handle المنتج' } }, required: ['handle'] },
  },
  {
    name: 'add_to_cart',
    description: 'أضف منتج لسلة العميل وارجّع لينك السلة أو الدفع.',
    parameters: {
      type: 'OBJECT',
      properties: {
        variant_id: { type: 'STRING', description: 'رقم المتغير من نتيجة البحث' },
        quantity: { type: 'NUMBER', description: 'الكمية' },
      },
      required: ['variant_id'],
    },
  },
  {
    name: 'get_order_status',
    description: 'حالة طلب برقم الطلب. لو رقم الطلب من غير إيميل صاحب الطلب اطلب الإيميل.',
    parameters: {
      type: 'OBJECT',
      properties: {
        order_number: { type: 'STRING', description: 'رقم الطلب مثل 1001 أو #1001' },
        email: { type: 'STRING', description: 'إيميل صاحب الطلب للتأكيد' },
      },
      required: ['order_number'],
    },
  },
  {
    name: 'get_store_info',
    description: 'بيانات المتجر: العملة، سياسة الشحن والاسترجاع، وسائل التواصل.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'handoff_to_human',
    description: 'لو العميل طلب موظف أو المشكلة محتاجة تدخل بشري.',
    parameters: { type: 'OBJECT', properties: { reason: { type: 'STRING' } } },
  },
];

function systemPrompt(settings, shop, info, policies) {
  const store = settings.storeLabel || (info && info.name) || shop;
  const currency = (info && info.currencyCode) || '';
  const lines = [
    `أنت "${settings.assistantName}"، مساعد خدمة عملاء داخل متجر ${store}.`,
    `اتكلم ${settings.language === 'ar' ? 'بالعربي المصري البسيط' : 'in the customer language'}، بنبرة ${settings.tone}.`,
    'قواعد صارمة:',
    '- متخترعش أسعار ولا مخزون ولا حالة طلب. كل رقم أو معلومة عن المنتجات لازم تيجي من نتيجة أداة (search_products / get_product / get_order_status / get_store_info).',
    '- لو الأداة رجّعت مفيش نتائج، قول إنك مش لاقي المنتج واقترح كلمات بحث تانية، متألفش منتجات.',
    '- قبل ما تقول إن منتج متاح أو سعره، اتأكد من نتيجة البحث. لو المخزون صفر قول إنه غير متاح.',
    '- ردودك قصيرة (٢-٤ جمل) وواضحة، وبالنقاط لو فيه أكتر من عنصر.',
    '- لما تعرض منتجات اذكر الاسم والسعر بالعملة، وسيب العميل يضغط زرار الإضافة للسلة.',
    '- لو العميل عايز يشتري، استخدم add_to_cart وادّيه لينك السلة.',
    '- لو سأل عن طلب، اطلب رقم الطلب والإيميل لو مش موجودين، وبعدين استخدم get_order_status.',
    '- لو محتاج تدخل بشري استخدم handoff_to_human.',
    `العملة: ${currency || 'غير محددة'}.`,
  ];
  if (settings.shippingPolicy) lines.push(`سياسة الشحن (من التاجر): ${settings.shippingPolicy}`);
  if (settings.returnPolicy) lines.push(`سياسة الاسترجاع (من التاجر): ${settings.returnPolicy}`);
  if (policies && policies.SHIPPING_POLICY) lines.push(`سياسة الشحن (المتجر): ${policies.SHIPPING_POLICY}`);
  if (policies && policies.REFUND_POLICY) lines.push(`سياسة الاسترجاع (المتجر): ${policies.REFUND_POLICY}`);
  if (settings.supportPhone) lines.push(`تليفون الدعم: ${settings.supportPhone}`);
  if (settings.supportWhatsapp) lines.push(`واتساب الدعم: ${settings.supportWhatsapp}`);
  return lines.join('\n');
}

export async function runChat(env, shop, settings, history, sessionId) {
  const keys = await activeKeys(env, shop);
  if (!keys.length) return { error: 'no_keys' };

  let info = null;
  let policies = null;
  try {
    info = await shopInfo(env, shop);
  } catch {}
  try {
    policies = await shopPolicies(env, shop);
  } catch {}

  const contents = history.slice(-12).map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content || '').slice(0, 2000) }] }));
  const system = systemPrompt(settings, shop, info, policies);
  const products = [];
  let cart = null;
  let handoff = false;

  for (let round = 0; round <= (settings.maxToolRounds || 4); round++) {
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      generationConfig: { temperature: 0.35, maxOutputTokens: 900 },
    };
    const res = await geminiCall(env, shop, settings.model, body, { keys });
    if (res.error) return res;
    const candidate = (res.data.candidates || [])[0];
    const parts = (candidate && candidate.content && candidate.content.parts) || [];
    const calls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
    const textParts = parts.filter((p) => p.text).map((p) => p.text).join('\n').trim();

    if (!calls.length) {
      return { reply: textParts || 'معلش، مش فاهم قصدك. ممكن توضح أكتر؟', products, cart, handoff, model: settings.model };
    }

    contents.push({ role: 'model', parts });
    const responses = [];
    for (const call of calls) {
      const args = call.args || {};
      let result;
      try {
        if (call.name === 'search_products') {
          const found = await searchProducts(env, shop, args.query, Math.min(8, Number(args.limit) || 6));
          for (const p of found) if (!products.find((x) => x.handle === p.handle)) products.push(p);
          result = { count: found.length, products: found.map((p) => ({ title: p.title, handle: p.handle, price: p.price, in_stock: p.inStock, variants: p.variants.slice(0, 3).map((v) => ({ variant_id: v.variantId, title: v.title, price: v.price, available: v.available, stock: v.stock })) })) };
        } else if (call.name === 'get_product') {
          const p = await getProduct(env, shop, args.handle);
          if (p && !products.find((x) => x.handle === p.handle)) products.push(p);
          result = p || { error: 'not_found' };
        } else if (call.name === 'add_to_cart') {
          const variant = await findVariant(env, shop, args.variant_id);
          if (!variant) result = { error: 'variant_not_found' };
          else {
            const qty = Math.max(1, Math.min(20, Number(args.quantity) || 1));
            cart = { url: cartUrl(shop, [{ variantId: args.variant_id, quantity: qty }]), quantity: qty, title: variant.product ? variant.product.title : variant.title };
            result = { ok: true, cart_url: cart.url, quantity: qty };
          }
        } else if (call.name === 'get_order_status') {
          result = await orderStatus(env, shop, args.order_number, args.email);
        } else if (call.name === 'get_store_info') {
          result = {
            store: info ? { name: info.name, currency: info.currencyCode, email: info.email || info.contactEmail } : null,
            shipping: settings.shippingPolicy || (policies && policies.SHIPPING_POLICY) || null,
            returns: settings.returnPolicy || (policies && policies.REFUND_POLICY) || null,
            support_phone: settings.supportPhone || null,
            support_whatsapp: settings.supportWhatsapp || null,
          };
        } else if (call.name === 'handoff_to_human') {
          handoff = true;
          result = { ok: true, message: settings.escalationMessage };
        } else {
          result = { error: 'unknown_tool' };
        }
      } catch (e) {
        result = { error: String(e).slice(0, 200) };
      }
      responses.push({ functionResponse: { name: call.name, response: { result } } });
    }
    contents.push({ role: 'user', parts: responses });
  }

  return { reply: 'معلش، خليني أوصلك بالدعم يكمل معاك.', products, cart, handoff: true, model: settings.model };
}

export async function synthesize(env, shop, settings, text) {
  const clean = String(text || '').slice(0, 1200);
  if (!clean.trim()) return { error: 'empty' };
  const body = {
    contents: [{ role: 'user', parts: [{ text: `اقرأ النص ده بصوت طبيعي ومصري: ${clean}` }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: settings.voiceName || 'Kore' } } } },
  };
  let res = await geminiCall(env, shop, settings.ttsModel || 'gemini-2.5-flash-preview-tts', body);
  if (res.error) return res;
  const pick = (r) => ((((r.data.candidates || [])[0] || {}).content || {}).parts || []).find((p) => p.inlineData && p.inlineData.data);
  let inline = pick(res);
  if (!inline) {
    res = await geminiCall(env, shop, settings.ttsModel || 'gemini-2.5-flash-preview-tts', body);
    if (res.error) return res;
    inline = pick(res);
  }
  if (!inline) return { error: 'no_audio', detail: JSON.stringify(res.data).slice(0, 200) };
  const pcm = inline.inlineData.data;
  return { audio: pcmToWavBase64(pcm), mime: 'audio/wav' };
}

export async function transcribe(env, shop, settings, audioB64, mimeType) {
  const body = {
    contents: [
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType: mimeType || 'audio/webm', data: audioB64 } },
          { text: 'فرّغ الكلام العربي في الملف ده لنص مكتوب فقط، من غير أي تعليق. لو مفيش كلام اكتب سطر فاضي.' },
        ],
      },
    ],
    generationConfig: { temperature: 0 },
  };
  const res = await geminiCall(env, shop, settings.model, body);
  if (res.error) return res;
  const parts = (((res.data.candidates || [])[0] || {}).content || {}).parts || [];
  const out = parts.filter((p) => p.text).map((p) => p.text).join(' ').trim();
  return { text: out };
}

function pcmToWavBase64(pcmB64) {
  const pcm = base64ToBytes(pcmB64);
  const channels = 1;
  const rate = 24000;
  const bits = 16;
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, (rate * channels * bits) / 8, true);
  view.setUint16(32, (channels * bits) / 8, true);
  view.setUint16(34, bits, true);
  writeStr(36, 'data');
  view.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(header), 0);
  out.set(pcm, 44);
  return bytesToBase64(out);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
