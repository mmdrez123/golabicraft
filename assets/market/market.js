import {apiOrigin} from './config.js';

const endpoint = parseEndpoint(apiOrigin);
const disconnected = 'ثبت درخواست هنوز به سرویس ذخیره‌سازی وصل نشده است.';
let adminKey = '';
let paymentMode = 'off';
const paymentStates = {
  none:'پرداخت نشده', creating:'آماده‌سازی پرداخت', ready:'در انتظار تأیید پرداخت',
  paid:'پرداخت تأیید شد', review:'نیازمند بررسی پرداخت'
};

function parseEndpoint(value) {
  try {
    const url = new URL(value);
    const local = ['127.0.0.1', 'localhost'].includes(url.hostname);
    if ((url.protocol === 'https:' || (local && url.protocol === 'http:')) && value === url.origin) return url.origin;
  } catch {}
  return '';
}

function visitorKey() {
  const name = 'golabi-visitor-v1';
  const existing = localStorage.getItem(name);
  if (existing && /^[a-f0-9]{64}$/.test(existing)) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  localStorage.setItem(name, value);
  return value;
}

const page = document.body.dataset.page;
const records = document.querySelector('#records');
const feedback = document.querySelector('#feedback');
const currency = new Intl.NumberFormat('fa-IR');
const dates = new Intl.DateTimeFormat('fa-IR', {dateStyle:'medium', timeStyle:'short', timeZone:'Asia/Tehran'});
const statusNames = {pending:'در انتظار بررسی', reviewing:'در حال بررسی', closed:'بسته‌شده'};
const topicNames = {order:'خرید و سفارش', server:'مشکل سرور یا ورود', account:'حساب بازیکن', other:'سایر موارد'};

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function money(amount) {
  return currency.format(amount) + ' تومان';
}

async function request(path, method = 'GET', payload) {
  if (!endpoint) throw new Error(disconnected);
  const headers = payload ? {'Content-Type':'application/json'} : {};
  if (path.startsWith('/api/admin/')) {
    headers.Authorization = 'Bearer ' + adminKey;
  } else {
    try { headers['X-Golabi-Visitor'] = visitorKey(); }
    catch { throw new Error('برای ثبت و پیگیری، دسترسی مرورگر به ذخیره‌سازی را فعال کن.'); }
  }
  const response = await fetch(endpoint + path, {
    method,
    headers,
    body:payload ? JSON.stringify(payload) : undefined
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    throw Object.assign(new Error(result?.error || 'ارتباط با سایت برقرار نشد. دوباره تلاش کن.'), {status:response.status});
  }
  return result;
}

function showFeedback(container, message, failure = false) {
  container.hidden = false;
  container.dataset.error = String(failure);
  container.replaceChildren(node('span', message));
}

function trackingCode(id) {
  const code = node('bdi', id);
  code.dir = 'ltr';
  return code;
}

function makeRecord(record, admin) {
  const article = node('article', undefined, 'record');
  const head = node('div', undefined, 'record-head');
  const title = node('strong', record.kind === 'ticket' ? record.details.subject : 'سفارش بازیکن ' + record.player);
  head.append(title, node('span', statusNames[record.status], 'badge'));
  const info = node('p', undefined, 'muted');
  info.append(trackingCode(record.id), ' • ' + dates.format(new Date(record.createdAt)));
  article.append(head, info);
  if (record.kind === 'ticket') {
    article.append(node('p', topicNames[record.details.topic] + ' · ' + record.player), node('p', record.details.message));
    if (record.details.orderId) {
      const order = node('p', 'کد سفارش ');
      order.append(trackingCode(record.details.orderId));
      article.append(order);
    }
  } else {
    article.append(node('p', record.details.items.map(item => item.name + ' × ' + currency.format(item.quantity)).join('، ')));
    const name = record.payment.mode === 'sandbox' ? 'پرداخت آزمایشی' : 'پرداخت';
    const amountLabel = record.payment.mode === 'live' || paymentMode === 'live' ? 'جمع سفارش ' : 'جمع پیشنهادی ';
    article.append(node('p', amountLabel + money(record.total)));
    article.append(node('p', name + ' · ' + paymentStates[record.payment.state]));
    if (record.payment.reference) {
      const ref = node('p', 'شماره مرجع بانکی ');
      ref.append(trackingCode(record.payment.reference));
      article.append(ref);
    }
    if (!admin && paymentMode !== 'off' && record.status !== 'closed' &&
        ['none', 'creating', 'ready'].includes(record.payment.state)) {
      article.append(paymentControls(record));
    }
  }
  if (record.response) article.append(node('p', 'پاسخ تیم گلابی‌کرفت\n' + record.response));
  if (admin) article.append(managementForm(record, head.lastElementChild));
  return article;
}

function paymentControls(record) {
  const box = node('div', undefined, 'payment-controls');
  const pay = node('button', paymentMode === 'sandbox' ? 'پرداخت آزمایشی با زیبال' : 'پرداخت با زیبال', 'primary');
  pay.type = 'button';
  const notice = node('div', undefined, 'feedback');
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  box.append(pay);
  async function act(action, control) {
    control.disabled = true;
    try {
      const result = await request('/api/orders/' + record.id + '/' + action, 'POST', {});
      if (action === 'pay') {
        const url = new URL(result.url);
        if (url.origin !== 'https://gateway.zibal.ir' || !/^\/start\/\d+$/.test(url.pathname)) {
          throw new Error('نشانی درگاه معتبر نیست.');
        }
        location.assign(url.href);
        return;
      }
      if (result.state === 'paid' || result.state === 'review') {
        await loadRecords('orders');
      } else {
        showFeedback(notice, 'زیبال هنوز پرداخت را تأیید نکرده است.');
      }
    } catch (issue) {
      showFeedback(notice, issue.message, true);
    } finally {
      control.disabled = false;
    }
  }
  pay.addEventListener('click', () => act('pay', pay));
  if (record.payment.state === 'ready') {
    const verify = node('button', 'بررسی پرداخت');
    verify.type = 'button';
    verify.addEventListener('click', () => act('verify', verify));
    box.append(verify);
  }
  box.append(notice);
  return box;
}

let renderRevision = 0;
async function loadRecords(plural, admin = false) {
  const revision = ++renderRevision;
  records.textContent = 'در حال دریافت…';
  try {
    const entries = await request('/api/' + (admin ? 'admin/' : '') + plural);
    if (revision !== renderRevision) return;
    if (!entries.length) {
      records.replaceChildren(node('p', 'هنوز درخواستی ثبت نشده.', 'empty'));
      return;
    }
    records.replaceChildren(...entries.map(record => makeRecord(record, admin)));
  } catch (issue) {
    if (revision !== renderRevision) return;
    records.replaceChildren(node('p', issue.message));
    if (admin && issue.status === 403) showAdminLogin();
  }
}

function managementForm(record, badge) {
  const form = node('form');
  const statusLabel = node('label', 'وضعیت');
  const select = node('select');
  for (const [value, label] of Object.entries(statusNames)) {
    const option = node('option', label);
    option.value = value;
    select.append(option);
  }
  select.value = record.status;
  statusLabel.append(select);
  const replyLabel = node('label', 'پاسخ به بازیکن');
  const reply = node('textarea');
  reply.rows = 3;
  reply.maxLength = 1000;
  reply.value = record.response;
  replyLabel.append(reply);
  const save = node('button', 'ذخیره وضعیت و پاسخ', 'primary');
  save.type = 'submit';
  const notice = node('div', undefined, 'feedback');
  notice.setAttribute('role','status');
  notice.hidden = true;
  form.append(statusLabel, replyLabel, save, notice);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    save.disabled = true;
    try {
      const plural = record.kind === 'order' ? 'orders' : 'tickets';
      const saved = await request('/api/admin/' + plural + '/' + record.id, 'PATCH', {status:select.value, response:reply.value});
      badge.textContent = statusNames[saved.status];
      showFeedback(notice, 'وضعیت و پاسخ ذخیره شد.');
    } catch (issue) {
      showFeedback(notice, issue.message, true);
    } finally {
      save.disabled = false;
    }
  });
  return form;
}

function connectForm(form, plural, collect, done, settled) {
  const submit = form.querySelector('button[type="submit"]');
  let previous;
  let key;
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled || !endpoint) return;
    const payload = collect();
    const serialized = JSON.stringify(payload);
    if (serialized !== previous || !key) key = crypto.randomUUID();
    previous = serialized;
    form.dataset.sending = 'true';
    submit.disabled = true;
    showFeedback(feedback, 'در حال ثبت…');
    try {
      const entry = await request('/api/' + plural, 'POST', {...payload, key});
      const message = plural === 'orders'
        ? (paymentMode === 'off' ? 'سفارش ذخیره شد. کد پیگیری ' : 'سفارش ذخیره شد. پرداخت از فهرست زیر در دسترس است. کد پیگیری ')
        : 'درخواست ذخیره شد. کد پیگیری ';
      showFeedback(feedback, message);
      feedback.append(trackingCode(entry.id));
      previous = undefined;
      key = undefined;
      form.reset();
      await loadRecords(plural);
      done?.();
    } catch (issue) {
      showFeedback(feedback, issue.message, true);
      if (issue.status === 409) key = undefined;
    } finally {
      delete form.dataset.sending;
      submit.disabled = false;
      settled?.();
    }
  });
}

async function shop() {
  const form = document.querySelector('#order-form');
  const products = document.querySelector('#products');
  const cartBox = document.querySelector('#cart');
  const button = form.querySelector('button[type="submit"]');
  const cart = new Map();
  const storageKey = 'gc-market-million-v1';
  const paymentConfig = endpoint ? request('/api/payment-config').catch(() => null) : Promise.resolve(null);
  const catalog = await fetch(new URL('./catalog.json', import.meta.url)).then(response => {
    if (!response.ok) throw new Error('دریافت محصولات انجام نشد.');
    return response.json();
  }).catch(issue => {
    products.replaceChildren(node('p', issue.message));
  });
  if (!catalog) return;
  const byId = new Map(catalog.map(product => [product.id, product]));
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
    if (Array.isArray(saved)) for (const item of saved) {
      if (Array.isArray(item) && byId.has(item[0]) && Number.isInteger(item[1]) && item[1] > 0 && item[1] <= 99) {
        cart.set(item[0], item[1]);
      }
    }
  } catch {}
  function change(id, quantity) {
    if (form.dataset.sending) return;
    if (quantity > 0) cart.set(id, Math.min(99, quantity));
    else cart.delete(id);
    render();
  }

  function cartButton(label, action, accessibleLabel = label) {
    const control = node('button', label);
    control.type = 'button';
    control.setAttribute('aria-label', accessibleLabel);
    control.addEventListener('click', action);
    return control;
  }

  function render() {
    try { localStorage.setItem(storageKey, JSON.stringify([...cart])); } catch {}
    let total = 0;
    cartBox.replaceChildren();
    for (const [id, quantity] of cart) {
      const product = byId.get(id);
      const lineTotal = product.price * quantity;
      total += lineTotal;
      const row = node('div', undefined, 'cart-row');
      const controls = node('div');
      controls.append(
        cartButton('−', () => change(id, quantity - 1), 'کم کردن ' + product.name),
        node('span', currency.format(quantity)),
        cartButton('+', () => change(id, quantity + 1), 'زیاد کردن ' + product.name),
        cartButton('حذف', () => change(id, 0), 'حذف ' + product.name)
      );
      row.append(node('strong', product.name), controls, node('span', money(lineTotal), 'muted'));
      cartBox.append(row);
    }
    if (!cart.size) cartBox.append(node('p', 'سبد خرید خالیه.', 'empty'));
    document.querySelector('#total').textContent = money(total);
    button.disabled = !endpoint || Boolean(form.dataset.sending) || !cart.size;
  }

  products.replaceChildren(...catalog.map(product => {
    const card = node('article', undefined, 'product');
    const icon = node('span', product.icon, 'icon');
    icon.setAttribute('aria-hidden', 'true');
    const add = cartButton('افزودن به سبد', () => change(product.id, (cart.get(product.id) || 0) + 1), 'افزودن ' + product.name + ' به سبد');
    add.className = 'primary';
    card.append(icon, node('h2', product.name), node('p', product.description), node('strong', money(product.price), 'price'), add);
    return card;
  }));
  connectForm(form, 'orders', () => ({
    player:new FormData(form).get('player'),
    items:[...cart].map(([id, quantity]) => ({id, quantity}))
  }), () => cart.clear(), render);
  render();
  if (!endpoint) showFeedback(feedback, disconnected, true);
  paymentMode = (await paymentConfig)?.mode || 'off';
  const paymentNote = document.querySelector('#payment-note');
  if (paymentMode === 'sandbox') {
    paymentNote.textContent = 'درگاه در حالت آزمایشی است و پرداخت واقعی انجام نمی‌شود.';
  } else if (paymentMode === 'live') {
    paymentNote.textContent = 'بعد از ثبت سفارش، آن را در فهرست پایین پیدا کن و با زیبال پرداخت کن. تحویل توسط تیم پشتیبانی انجام می‌شود.';
    document.querySelector('#total-label').textContent = 'جمع سفارش';
  } else {
    paymentNote.textContent = 'قیمت‌ها پیشنهادی‌اند. درگاه پرداخت آنلاین هنوز فعال نشده است.';
  }
  if (new URL(location.href).searchParams.has('payment')) {
    showFeedback(feedback, 'از زیبال برگشتی. نتیجهٔ ثبت‌شده در بخش «سفارش‌های من» نمایش داده می‌شود.');
  }
  await loadRecords('orders');
}

if (page === 'shop') shop();
if (page === 'support') {
  const form = document.querySelector('#ticket-form');
  if (!endpoint) {
    form.querySelector('button').disabled = true;
    showFeedback(feedback, disconnected, true);
  }
  connectForm(form, 'tickets', () => Object.fromEntries(new FormData(form)));
  loadRecords('tickets');
}
function showAdminLogin() {
  adminKey = '';
  document.querySelector('#admin-login').hidden = false;
  document.querySelector('.manage-controls').hidden = true;
}

if (page === 'manage') {
  const login = document.querySelector('#admin-login');
  let selected = 'orders';
  login.addEventListener('submit', event => {
    event.preventDefault();
    adminKey = new FormData(login).get('secret').trim();
    login.reset();
    if (!adminKey) return;
    login.hidden = true;
    document.querySelector('.manage-controls').hidden = false;
    loadRecords(selected, true);
  });
  document.querySelector('#admin-logout').addEventListener('click', () => {
    renderRevision += 1;
    records.textContent = '';
    showAdminLogin();
  });
  for (const button of document.querySelectorAll('[data-view]')) {
    button.addEventListener('click', () => {
      selected = button.dataset.view;
      for (const tab of document.querySelectorAll('[data-view]')) {
        tab.setAttribute('aria-pressed', String(tab === button));
      }
      loadRecords(selected, true);
    });
  }
  document.querySelector('#refresh').addEventListener('click', () => loadRecords(selected, true));
  records.textContent = endpoint ? '' : disconnected;
  if (!endpoint) login.querySelector('button').disabled = true;
}
