import {readFileSync} from 'node:fs';

const catalog = JSON.parse(readFileSync(new URL('../assets/market/catalog.json', import.meta.url), 'utf8'));
const productsById = new Map(catalog.map(product => [product.id, product]));
const kinds = new Map([['orders', 'order'], ['tickets', 'ticket']]);
const topics = new Set(['order', 'server', 'account', 'other']);
const statuses = new Set(['pending', 'reviewing', 'closed']);
const recordId = /^(?:GC|SUP)-[0-9A-F]{16}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const responseHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin'
};

function json(data, status = 200) {
  return Response.json(data, {status, headers: responseHeaders});
}

function error(message, status = 400) {
  return json({error: message}, status);
}

function text(value, limit) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length <= limit ? trimmed : '';
}

async function body(request) {
  if (request.headers.get('sec-fetch-site') === 'cross-site' ||
      request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json' ||
      Number(request.headers.get('content-length')) > 8192) return null;
  try {
    const reader = request.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder('utf-8', {fatal:true});
    let size = 0;
    let input = '';
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        return null;
      }
      input += decoder.decode(value, {stream:true});
    }
    const value = JSON.parse(input + decoder.decode());
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function lookupItems(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > catalog.length) return null;
  const seen = new Set();
  const lines = [];
  for (const item of items) {
    const product = productsById.get(item?.id);
    if (!product || seen.has(product.id) || !Number.isInteger(item.quantity) ||
        item.quantity < 1 || item.quantity > 99) return null;
    seen.add(product.id);
    lines.push({id:product.id, name:product.name, unitPrice:product.price, quantity:item.quantity});
  }
  return lines.sort((first, second) => first.id.localeCompare(second.id));
}

function supportDetails(input) {
  const subject = text(input.subject, 90);
  const message = text(input.message, 1500);
  const orderId = text(input.orderId, 20).toUpperCase();
  if (!topics.has(input.topic) || !subject || message.length < 10 ||
      (input.orderId && !/^GC-[0-9A-F]{16}$/.test(orderId))) return null;
  return {topic:input.topic, subject, message, orderId};
}

function shape(row) {
  return {
    id:row.id, player:row.player, kind:row.kind, total:row.total, status:row.status,
    createdAt:row.created_at, response:row.response, details:JSON.parse(row.details),
    ...(row.kind === 'order' && {payment:{
      state:row.payment_state || 'none', mode:row.payment_mode || null, reference:row.bank_reference || null
    }})
  };
}

async function submit(request, db, userId, kind) {
  const input = await body(request);
  if (!input || typeof input.key !== 'string' || !uuid.test(input.key)) return error('فرم نامعتبر است. دوباره تلاش کن.');
  const player = text(input.player, 16);
  if (!/^[A-Za-z0-9_]{3,16}$/.test(player)) return error('نام کاربری ماینکرفت معتبر نیست.');
  let details;
  let total = null;
  if (kind === 'order') {
    const items = lookupItems(input.items);
    if (!items) return error('محصول یا تعداد انتخاب‌شده معتبر نیست.');
    total = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
    details = {items};
  } else {
    details = supportDetails(input);
    if (!details) return error('موضوع، توضیحات یا کد سفارش را بررسی کن.');
  }

  const createdAt = new Date().toISOString();
  const id = (kind === 'order' ? 'GC-' : 'SUP-') + crypto.randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase();
  const payload = JSON.stringify(details);
  const result = await db.prepare(
    'INSERT INTO submissions (id, request_key, user_id, kind, player, details, total, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, request_key) DO NOTHING RETURNING *'
  ).bind(id, input.key, userId, kind, player, payload, total, createdAt).first();
  if (result) return json(shape(result), 201);
  const existing = await db.prepare('SELECT * FROM submissions WHERE user_id = ? AND request_key = ?')
    .bind(userId, input.key).first();
  if (!existing || existing.kind !== kind || existing.player !== player || existing.details !== payload) {
    return error('فرم تغییر کرده است. دوباره ثبت کن.', 409);
  }
  return json(shape(existing));
}

async function api(request, env, pathname) {
  if (pathname === '/api/catalog' && request.method === 'GET') return json(catalog);
  if (pathname === '/api/payment-config' && request.method === 'GET') return json({mode:env.paymentMode});
  const userId = env.userId;
  if (!userId) return error('برای پیگیری، دسترسی مرورگر به ذخیره‌سازی را فعال کن.', 401);
  const match = pathname.match(/^\/api\/(admin\/)?(orders|tickets)(?:\/([^/]+))?$/);
  if (!match) return error('این مسیر پیدا نشد.', 404);
  const [, admin, plural, id] = match;
  const kind = kinds.get(plural);
  if (admin && !env.adminAccess) return error('کلید مدیریت معتبر نیست.', 403);
  if (!env.DB) return error('ثبت درخواست موقتاً در دسترس نیست.', 503);

  if (request.method === 'GET' && !id) {
    const select = `SELECT s.*, p.state AS payment_state, p.mode AS payment_mode, p.bank_reference
      FROM submissions s LEFT JOIN zibal_payments p ON p.order_id = s.id`;
    const query = admin
      ? env.DB.prepare(select + ' WHERE s.kind = ? ORDER BY s.created_at DESC LIMIT 100').bind(kind)
      : env.DB.prepare(select + ' WHERE s.user_id = ? AND s.kind = ? ORDER BY s.created_at DESC LIMIT 30').bind(userId, kind);
    const {results} = await query.all();
    return json(results.map(shape));
  }
  if (!admin && !id && request.method === 'POST') return submit(request, env.DB, userId, kind);
  if (admin && id && request.method === 'PATCH') {
    const input = await body(request);
    if (!recordId.test(id) || !input || !statuses.has(input.status) ||
        (input.response && !text(input.response, 1000))) return error('وضعیت یا پاسخ معتبر نیست.');
    const row = await env.DB.prepare('UPDATE submissions SET status = ?, response = ? WHERE id = ? AND kind = ? RETURNING *')
      .bind(input.status, text(input.response, 1000), id, kind).first();
    return row ? json(shape(row)) : error('درخواست پیدا نشد.', 404);
  }
  return error('این عملیات در دسترس نیست.', 405);
}

export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname.replace(/\/$/, '') || '/';
    try {
      if (pathname.startsWith('/api/')) return await api(request, env, pathname);
      return error('این مسیر پیدا نشد.', 404);
    } catch (issue) {
      console.error('Golabi request failed:', issue instanceof Error ? issue.name : 'unknown error');
      return error('ذخیره یا دریافت اطلاعات انجام نشد. دوباره تلاش کن.', 503);
    }
  }
};
