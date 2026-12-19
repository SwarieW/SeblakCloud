const $ = id => document.getElementById(id);
const esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const money = x => 'Rp ' + Number(x || 0).toLocaleString('id-ID');
const when = x => x ? new Date(x).toLocaleString('id-ID') : '—';

async function api(path, options = {}) {
  const { body, headers, ...other } = options;
  const r = await fetch(path, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...other,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(d.error || 'HTTP ' + r.status);
    e.status = r.status;
    throw e;
  }
  return d;
}

async function me() {
  try { return await api('/api/auth/me'); }
  catch (e) { if (e.status === 401) return null; throw e; }
}

function note(id, msg, error = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = msg;
  el.className = 'notice' + (error ? ' error' : '');
  el.hidden = !msg;
}

async function logout() {
  await api('/api/auth/logout', { method: 'POST' });
  location.href = '/';
}

// Persistent Device Storage (localStorage dengan fallback ke sessionStorage)
const ORDER_TTL_MS = 7 * 24 * 3600 * 1000; // Simpan pesanan di perangkat selama 7 hari
const ORDER_PREFIX = 'ks_order:';
const DRAFT_KEY = 'ks_draft_cart';

function getStore() {
  try {
    const t = '__ks_test__';
    localStorage.setItem(t, '1');
    localStorage.removeItem(t);
    return localStorage;
  } catch {
    return sessionStorage;
  }
}

function migrateLegacySessionOrders() {
  const store = getStore();
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith('order:')) {
        const id = k.slice(6);
        const rawKey = sessionStorage.getItem(k);
        if (id && rawKey && !store.getItem(ORDER_PREFIX + id)) {
          store.setItem(ORDER_PREFIX + id, JSON.stringify({
            key: rawKey,
            savedAt: Date.now(),
            expiresAt: Date.now() + ORDER_TTL_MS,
          }));
        }
      }
    }
  } catch {}
}

function saveKey(id, key, meta = {}) {
  const store = getStore();
  try {
    store.setItem(ORDER_PREFIX + id, JSON.stringify({
      key,
      customerName: meta.customerName || '',
      totalAmount: meta.totalAmount || 0,
      savedAt: Date.now(),
      expiresAt: Date.now() + ORDER_TTL_MS,
    }));
  } catch {}
}

function keyFor(id) {
  migrateLegacySessionOrders();
  const store = getStore();
  try {
    const raw = store.getItem(ORDER_PREFIX + id);
    if (!raw) return '';
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      if (parsed.expiresAt && parsed.expiresAt < Date.now()) {
        store.removeItem(ORDER_PREFIX + id);
        return '';
      }
      return parsed.key || '';
    }
    return raw;
  } catch {
    return '';
  }
}

function removeSavedOrder(id) {
  const store = getStore();
  try {
    store.removeItem(ORDER_PREFIX + id);
    sessionStorage.removeItem('order:' + id);
  } catch {}
}

function listSavedOrders() {
  migrateLegacySessionOrders();
  const store = getStore();
  const out = [];
  const now = Date.now();
  try {
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (!k || !k.startsWith(ORDER_PREFIX)) continue;
      const id = k.slice(ORDER_PREFIX.length);
      const raw = store.getItem(k);
      if (!raw) continue;
      try {
        const parsed = raw.startsWith('{') ? JSON.parse(raw) : { key: raw, savedAt: now, expiresAt: now + ORDER_TTL_MS };
        if (parsed.expiresAt && parsed.expiresAt < now) {
          store.removeItem(k);
          continue;
        }
        if (parsed.key) {
          out.push({ id, ...parsed });
        }
      } catch {}
    }
  } catch {}
  return out.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

function saveDraftCart(cart, customerName) {
  const store = getStore();
  try {
    const cleanCart = {};
    for (const [id, qty] of Object.entries(cart || {})) {
      if (Number(qty) > 0) cleanCart[id] = Number(qty);
    }
    if (!Object.keys(cleanCart).length && !String(customerName || '').trim()) {
      store.removeItem(DRAFT_KEY);
      return;
    }
    store.setItem(DRAFT_KEY, JSON.stringify({
      items: cleanCart,
      customerName: String(customerName || ''),
      updatedAt: Date.now(),
    }));
  } catch {}
}

function loadDraftCart() {
  const store = getStore();
  try {
    const raw = store.getItem(DRAFT_KEY);
    if (!raw) return { items: {}, customerName: '' };
    const parsed = JSON.parse(raw);
    return {
      items: parsed && typeof parsed.items === 'object' ? parsed.items : {},
      customerName: typeof parsed.customerName === 'string' ? parsed.customerName : '',
    };
  } catch {
    return { items: {}, customerName: '' };
  }
}

function clearDraftCart() {
  const store = getStore();
  try { store.removeItem(DRAFT_KEY); } catch {}
}

function methodText(m) {
  return ({ CASH: 'Cash', QRIS: 'QRIS', DEMO: 'Uji lama', LEGACY: 'Data lama' })[m] || m || '—';
}

function statusText(s) {
  return ({
    QUEUED: 'Menunggu',
    COOKING: 'Sedang dimasak',
    COMPLETED: 'Selesai',
    CANCELLED: 'Dibatalkan',
  })[s] || s;
}
