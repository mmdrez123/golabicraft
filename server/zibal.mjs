import {createHash, randomUUID} from 'node:crypto';

const gateway = 'https://gateway.zibal.ir';
const orderIdPattern = /^GC-[A-F0-9]{16}$/;
const note = {
  disabled:'درگاه زیبال هنوز فعال نشده است.',
  retry:'ارتباط با زیبال کامل نشد. دوباره وضعیت پرداخت را بررسی کن.',
  review:'پرداخت به بررسی مدیریت نیاز دارد. قبل از پرداخت دوباره تیکت بفرست.'
};

function json(data, status = 200) {
  return Response.json(data, {status, headers:{'cache-control':'no-store'}});
}

function validTrack(track) {
  return Number.isSafeInteger(track) && track > 0;
}

async function gatewayCall(method, params) {
  const response = await fetch(gateway + '/v1/' + method, {
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify(params), signal:AbortSignal.timeout(7000), redirect:'error'
  });
  if (!response.ok) throw new Error('Zibal HTTP error');
  return response.json();
}

export function createZibal({db, merchant, apiOrigin, shopUrl, allowLive}) {
  if (!merchant) return null;
  const mode = merchant === 'zibal' ? 'sandbox' : 'live';
  if (mode === 'live' && !allowLive) {
    throw new Error('Live payment requires ZIBAL_LIVE=1 after approving the catalog prices.');
  }
  const callback = new URL('/api/zibal/callback', apiOrigin);
  const target = new URL(shopUrl);
  if (callback.protocol !== 'https:' || target.protocol !== 'https:' ||
      callback.username || callback.password || target.username || target.password) {
    throw new Error('Zibal requires HTTPS public API and shop URLs.');
  }
  const fingerprint = createHash('sha256').update(merchant).digest('hex');
  const getOrder = db.prepare("SELECT id, total, status FROM submissions WHERE id = ? AND user_id = ? AND kind = 'order'");
  const getPayment = db.prepare('SELECT * FROM zibal_payments WHERE order_id = ?');
  const getByTrack = db.prepare('SELECT * FROM zibal_payments WHERE track_id = ?');
  const reserve = db.prepare(`
    INSERT INTO zibal_payments (order_id, amount_rial, mode, merchant_fingerprint, state, claim, claim_until)
    VALUES (?, ?, ?, ?, 'creating', ?, ?)
    ON CONFLICT(order_id) DO UPDATE SET claim=excluded.claim, claim_until=excluded.claim_until
    WHERE state='creating' AND merchant_fingerprint=excluded.merchant_fingerprint AND claim_until <= ?
    RETURNING order_id
  `);
  const storeTrack = db.prepare(`
    UPDATE zibal_payments SET track_id=?, state='ready', claim=NULL, claim_until=NULL
    WHERE order_id=? AND state='creating' AND claim=?
  `);
  const release = db.prepare("DELETE FROM zibal_payments WHERE order_id=? AND state='creating' AND claim=?");
  const markReview = db.prepare("UPDATE zibal_payments SET state='review' WHERE order_id=? AND state='ready'");
  const markPaid = db.prepare(`
    UPDATE zibal_payments SET state='paid', bank_reference=?, verified_at=?
    WHERE order_id=? AND state='ready'
  `);
  const inFlight = new Map();

  function paymentLink(trackId) {
    return json({url:gateway + '/start/' + trackId, mode});
  }

  async function start(orderId, userId) {
    const order = getOrder.get(orderId, userId);
    if (!order) return json({error:'سفارش پیدا نشد.'}, 404);
    const current = getPayment.get(orderId);
    if (current?.state === 'paid') return json({error:'پرداخت این سفارش قبلاً تأیید شده است.'}, 409);
    if (order.status === 'closed') return json({error:'این سفارش بسته شده است.'}, 409);
    if (current?.state === 'review' || (current && current.merchant_fingerprint !== fingerprint)) {
      return json({error:note.review}, 409);
    }
    if (current?.state === 'ready') return paymentLink(current.track_id);
    const amount = order.total * 10;
    if (!Number.isSafeInteger(amount) || amount <= 1000) return json({error:'مبلغ سفارش معتبر نیست.'}, 422);

    const now = Date.now();
    const claim = randomUUID();
    if (!reserve.get(order.id, amount, mode, fingerprint, claim, now + 30_000, now)) {
      return json({error:'درخواست پرداخت در حال آماده‌شدن است. چند ثانیه دیگر تلاش کن.'}, 409);
    }

    try {
      const result = await gatewayCall('request', {
        merchant, amount, callbackUrl:callback.href, orderId:order.id, description:'GolabiCraft ' + order.id
      });
      if (result?.result !== 100 || !validTrack(result.trackId)) {
        release.run(order.id, claim);
        return json({error:'ساخت لینک پرداخت انجام نشد. دوباره تلاش کن.'}, 502);
      }
      if (!storeTrack.run(result.trackId, order.id, claim).changes) return json({error:note.retry}, 503);
      return paymentLink(result.trackId);
    } catch (issue) {
      // No payment URL was released. Reuse the order after the claim expires.
      console.warn('Zibal request incomplete:', issue.name);
      return json({error:note.retry}, 503);
    }
  }

  async function verifyPending(payment) {
    if (payment.state !== 'ready') return payment.state === 'paid' ? 'paid' : 'review';
    if (payment.merchant_fingerprint !== fingerprint) return 'review';
    const params = {merchant, trackId:payment.track_id};
    try {
      let result = await gatewayCall('verify', params);
      if (result?.result === 201) result = await gatewayCall('inquiry', params);
      if (result?.result !== 100 || result.status !== 1) return 'pending';
      if (result.orderId == null || result.amount == null) {
        result = await gatewayCall('inquiry', params);
        if (result?.result !== 100 || result.status !== 1) return 'pending';
      }
      if (String(result.orderId) !== payment.order_id || result.amount !== payment.amount_rial) {
        markReview.run(payment.order_id);
        return getPayment.get(payment.order_id).state;
      }
      const reference = typeof result.refNumber === 'string' || Number.isSafeInteger(result.refNumber)
        ? String(result.refNumber).slice(0, 80) : null;
      markPaid.run(reference, new Date().toISOString(), payment.order_id);
      return getPayment.get(payment.order_id).state;
    } catch (issue) {
      console.warn('Zibal verify incomplete:', issue.name);
      return 'pending';
    }
  }

  function verify(payment) {
    if (!inFlight.has(payment.track_id)) {
      inFlight.set(payment.track_id, verifyPending(payment).finally(() => inFlight.delete(payment.track_id)));
    }
    return inFlight.get(payment.track_id);
  }

  async function callbackResponse(url) {
    const supplied = url.searchParams.get('trackId') || '';
    const trackId = /^\d{1,16}$/.test(supplied) ? Number(supplied) : NaN;
    const payment = validTrack(trackId) ? getByTrack.get(trackId) : null;
    const result = payment ? await verify(payment) : 'unknown';
    const destination = new URL(target);
    destination.searchParams.set('payment', result);
    if (payment) destination.searchParams.set('order', payment.order_id);
    return new Response(null, {status:303, headers:{location:destination.href,'cache-control':'no-store'}});
  }

  return {
    mode,
    callbackResponse,
    async action(id, action, userId) {
      if (!userId) return json({error:'دسترسی مرورگر به ذخیره‌سازی را فعال کن.'}, 401);
      if (!orderIdPattern.test(id)) return json({error:'کد سفارش معتبر نیست.'}, 400);
      if (action === 'pay') return start(id, userId);
      if (!getOrder.get(id, userId)) return json({error:'سفارش پیدا نشد.'}, 404);
      const payment = getPayment.get(id);
      if (!payment?.track_id) return json({state:'pending'});
      return json({state:await verify(payment)});
    }
  };
}

export function zibalDisabled() {
  return json({error:note.disabled}, 503);
}
