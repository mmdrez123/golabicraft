import {createHash, timingSafeEqual} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import market from './market-api.mjs';
import {createZibal, zibalDisabled} from './zibal.mjs';

const origin = process.env.GOLABI_WEB_ORIGIN || 'https://mmdrez123.github.io';
const adminToken = process.env.GOLABI_ADMIN_TOKEN;
const databasePath = process.env.GOLABI_DB_PATH;
const port = Number(process.env.PORT || 8787);
const host = process.env.GOLABI_BIND || '127.0.0.1';

if (!adminToken || adminToken.length < 32 || !databasePath) {
  throw new Error('Set GOLABI_ADMIN_TOKEN (at least 32 characters) and GOLABI_DB_PATH.');
}

const sqlite = new DatabaseSync(databasePath);
sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
sqlite.exec('CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY);');
sqlite.exec('BEGIN IMMEDIATE');
try {
  if (!sqlite.prepare('SELECT version FROM migrations WHERE version = 1').get()) {
    sqlite.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    sqlite.exec('INSERT INTO migrations (version) VALUES (1)');
  }
  if (!sqlite.prepare('SELECT version FROM migrations WHERE version = 2').get()) {
    sqlite.exec(readFileSync(new URL('./zibal.sql', import.meta.url), 'utf8'));
    sqlite.exec('INSERT INTO migrations (version) VALUES (2)');
  }
  sqlite.exec('COMMIT');
} catch (error) {
  sqlite.exec('ROLLBACK');
  throw error;
}

const zibal = createZibal({
  db:sqlite, merchant:process.env.ZIBAL_MERCHANT?.trim(),
  apiOrigin:process.env.GOLABI_API_ORIGIN,
  shopUrl:process.env.GOLABI_SHOP_URL || new URL('/golabicraft/shop.html', origin).href,
  allowLive:process.env.ZIBAL_LIVE === '1'
});

const db = {
  prepare(sql) {
    const statement = sqlite.prepare(sql);
    return {
      bind(...values) {
        return {
          async first() { return statement.get(...values); },
          async all() { return {results:statement.all(...values)}; }
        };
      }
    };
  }
};
const hash = value => createHash('sha256').update(value).digest();
const adminHash = hash(adminToken);
const limitAttempts = sqlite.prepare(`
  INSERT INTO request_limits (subject, window_start, attempts) VALUES (?, ?, 1)
  ON CONFLICT(subject) DO UPDATE SET
    attempts = CASE WHEN request_limits.window_start = excluded.window_start THEN request_limits.attempts + 1 ELSE 1 END,
    window_start = excluded.window_start
  RETURNING attempts
`);
const clearLimits = sqlite.prepare('DELETE FROM request_limits WHERE window_start < ?');
let lastPurge = 0;

function limited(subject, maximum) {
  const window = Math.floor(Date.now() / 60_000);
  if (window !== lastPurge) {
    clearLimits.run(window - 2);
    lastPurge = window;
  }
  return limitAttempts.get(subject, window).attempts > maximum;
}

function reply(response, status, message) {
  response.writeHead(status, {'content-type':'application/json; charset=utf-8','cache-control':'no-store'});
  response.end(JSON.stringify({error:message}));
}

const server = createServer(async (req, res) => {
  try {
    res.setHeader('vary', 'Origin');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.headers.origin && req.headers.origin !== origin) {
      return reply(res, 403, 'مبدأ درخواست مجاز نیست.');
    }
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, OPTIONS');
    res.setHeader('access-control-allow-headers', 'Content-Type, X-Golabi-Visitor, Authorization');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    if (!req.url?.startsWith('/api/')) return reply(res, 404, 'مسیر پیدا نشد.');

    const url = new URL(req.url, 'http://api.local');
    const admin = url.pathname.startsWith('/api/admin/');
    const address = req.socket.remoteAddress || '';
    if (admin && limited('admin:' + address, 60)) return reply(res, 429, 'چند لحظه دیگر تلاش کن.');
    if (req.method === 'POST' && limited('write:' + address, 60)) {
      return reply(res, 429, 'چند لحظه دیگر تلاش کن.');
    }
    const proof = req.headers['x-golabi-visitor'];
    const isVisitor = typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof);
    const userId = admin ? 'admin' : isVisitor ? hash(proof).toString('hex') : null;
    if (req.method === 'POST' && isVisitor && limited('visitor:' + userId, 8)) {
      return reply(res, 429, 'تعداد درخواست‌ها زیاد است. یک دقیقه دیگر تلاش کن.');
    }
    const authorization = req.headers.authorization || '';
    const adminAccess = admin && authorization.startsWith('Bearer ') &&
      timingSafeEqual(hash(authorization.slice(7)), adminHash);
    const headers = {};
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
    let output;
    if (url.pathname === '/api/zibal/callback' && req.method === 'GET') {
      if (limited('zibal-callback:' + address, 60)) return reply(res, 429, 'چند لحظه دیگر تلاش کن.');
      output = zibal ? await zibal.callbackResponse(url) : zibalDisabled();
    }
    const paymentAction = url.pathname.match(/^\/api\/orders\/([^/]+)\/(pay|verify)$/);
    if (paymentAction && req.method === 'POST') {
      output = zibal ? await zibal.action(paymentAction[1], paymentAction[2], userId) : zibalDisabled();
    }
    if (!output) output = await market.fetch(new Request(url, {
      method:req.method, headers,
      ...(req.method === 'POST' || req.method === 'PATCH' ? {body:Readable.toWeb(req), duplex:'half'} : {})
    }), {DB:db, userId, adminAccess, paymentMode:zibal?.mode || 'off'});
    const body = await output.text();
    res.writeHead(output.status, Object.fromEntries(output.headers));
    res.end(body);
  } catch (error) {
    console.error('Request error:', error.name);
    if (!res.headersSent) reply(res, 503, 'سرویس موقتاً در دسترس نیست.');
    else res.end();
  }
});
server.requestTimeout = 15_000;
server.listen(port, host, () => console.log('GolabiCraft API listening on port ' + port));
