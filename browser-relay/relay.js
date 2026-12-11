// Super Search: my browser — the owner's own Chrome answers a search the
// owner started in the app, for a store that refuses the server (src/relay.js
// in the connector is the other end).
//
// It holds one connection to the connector, opened with this browser's
// 12-character code. Only a request that carries the same code reaches it.
// For each request it runs ONE search on the store, as this browser, and
// hands back the products. Rules it keeps:
//   - only the stores listed in STORES, only their search;
//   - at most MAX_SEARCHES in WINDOW_MS;
//   - a refusal (401, 403, 429, or a page instead of data) stops that store
//     for STOP_MS. It is never retried around;
//   - Pause in the options page closes the connection.

const SERVER = 'wss://shopping-connector.tamamoooo.workers.dev/relay/connect';
const PROTOCOL = 'lsa-relay';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MAX_SEARCHES = 30;
const WINDOW_MS = 10 * 60 * 1000;
const STOP_MS = 60 * 60 * 1000;
const PING_MS = 20 * 1000;

const STORES = {
  lulu: { label: 'Lulu', read: readLulu },
  carrefour: { label: 'Carrefour', read: readCarrefour },
  noon: { label: 'Noon', read: readNoon },
};

let socket = null;
let pingTimer = null;

// --- what is kept (chrome.storage.local) --------------------------------------------
// key: the code · paused: bool · stopped: { [store]: ms } · recent: [ms] ·
// lastSearchAt: ms · lastRefusal: { store, status, at }
const load = (names) => chrome.storage.local.get(names);
const save = (values) => chrome.storage.local.set(values);

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => ALPHABET[b & 31]).join('');
}

async function getKey() {
  const { key } = await load('key');
  if (typeof key === 'string' && /^[A-Z2-7]{12}$/.test(key)) return key;
  const made = newKey();
  await save({ key: made });
  return made;
}

// --- the connection -----------------------------------------------------------------------
function closeSocket() {
  clearInterval(pingTimer);
  pingTimer = null;
  if (socket) {
    try {
      socket.close(1000, 'closed');
    } catch {
      // already closed
    }
  }
  socket = null;
}

async function connect() {
  const { paused } = await load('paused');
  if (paused) return closeSocket();
  if (socket && socket.readyState <= 1) return;
  const key = await getKey();
  let ws;
  try {
    // The code travels as a sub-protocol, never in the address.
    ws = new WebSocket(SERVER, [PROTOCOL, key]);
  } catch {
    return;
  }
  socket = ws;
  ws.onopen = () => {
    clearInterval(pingTimer);
    // Keeps the connection, and this worker, awake between searches.
    pingTimer = setInterval(() => {
      if (ws.readyState === 1) ws.send('ping');
    }, PING_MS);
  };
  ws.onmessage = (event) => {
    if (event.data !== 'pong') onAsk(ws, event.data);
  };
  ws.onclose = () => {
    if (socket === ws) {
      clearInterval(pingTimer);
      pingTimer = null;
      socket = null;
    }
  };
  ws.onerror = () => {};
}

// --- one search ----------------------------------------------------------------------------
const LULU = 'https://gcc.luluhypermarket.com';
// Cloudflare's and Akamai's challenge pages. noon.com's Akamai answers a read
// without its own cookies with HTTP 200 and a 2.6 KB "Powered and protected
// by Akamai" puzzle page (sec-if-cpt-container), measured 2026-12-11: that is
// a refusal like any other, never "a new page format".
const CHALLENGE = /attention required|just a moment|cf-chl|captcha|access denied|sec-if-cpt|scf-akamai|_sec\/cp_challenge/i;

async function askLulu(query) {
  const res = await fetch(`${LULU}/ar-sa/list?search_text=${encodeURIComponent(query)}&format=json&page_size=50`, {
    headers: { Accept: 'application/json' },
    credentials: 'include',
  });
  const type = res.headers.get('content-type') || '';
  if ([401, 403, 429].includes(res.status) || (res.ok && !type.includes('json'))) return { refused: true, status: res.status };
  if (!res.ok) return { error: `Lulu answered HTTP ${res.status}` };
  const body = await res.json();
  return { list: Array.isArray(body.products) ? body.products : [] };
}

// Lulu prices in riyals only while this browser holds Lulu's Saudi preference
// cookies (pz-locale=ar-sa, pz-currency=sar). Lulu sets them itself when its
// Saudi page is opened, and they last 7 days (measured 2026-11-16); without
// them every product comes in dirhams, or as 99999 ("no price"). With them,
// products not sold in Saudi still come as price 0 with no currency, so the
// test is "not one product has a riyal price", never "every product".
const notInRiyals = (list) =>
  list.length > 0 &&
  !list.some((p) => String(p.currency_type || '').toLowerCase() === 'sar' && Number(p.price) > 0 && Number(p.price) < 99999);

async function readLulu(query) {
  let answer = await askLulu(query);
  if (answer.list && notInRiyals(answer.list)) {
    // Open Lulu's Saudi page once, as the owner would by hand, then ask again.
    const home = await fetch(`${LULU}/ar-sa/`, { credentials: 'include' });
    const page = await home.text();
    if ([401, 403, 429].includes(home.status) || CHALLENGE.test(page.slice(0, 4000))) return { refused: true, status: home.status };
    answer = await askLulu(query);
  }
  if (!answer.list) return answer;
  if (notInRiyals(answer.list)) return { noData: true };
  const list = answer.list;
  // Only what the connector's Lulu reader uses.
  return {
    locale: 'ar-sa',
    products: list.slice(0, 50).map((p) => ({
      pk: p.pk,
      name: typeof p.name === 'string' ? p.name.slice(0, 200) : '',
      price: p.price,
      retail_price: p.retail_price,
      currency_type: p.currency_type,
      absolute_url: typeof p.absolute_url === 'string' ? p.absolute_url.slice(0, 300) : '',
      productimage_set: Array.isArray(p.productimage_set) && p.productimage_set[0] ? [{ image: p.productimage_set[0].image }] : [],
      attributes: { brand: p.attributes && typeof p.attributes.brand === 'string' ? p.attributes.brand.slice(0, 80) : '' },
    })),
  };
}

// Carrefour's search page carries its products in the page's own data
// (self.__next_f); each product card is one object with a productId. The
// same reading as the engine's browser-check/check.js.
function carrefourCards(html) {
  const parts = [];
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html))) {
    try {
      parts.push(JSON.parse(m[1]));
    } catch {
      // not a string chunk
    }
  }
  const text = parts.join('');
  const found = new Map();
  let from = 0;
  for (;;) {
    const k = text.indexOf('"productId":', from);
    if (k < 0) break;
    from = k + 1;
    let depth = 0;
    let start = -1;
    for (let i = k; i >= 0; i -= 1) {
      const c = text[i];
      if (c === '}') depth += 1;
      else if (c === '{') {
        if (depth === 0) {
          start = i;
          break;
        }
        depth -= 1;
      }
    }
    if (start < 0) continue;
    let d = 0;
    let end = -1;
    let inString = false;
    for (let i = start; i < text.length; i += 1) {
      const c = text[i];
      if (inString) {
        if (c === '\\') i += 1;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === '{') d += 1;
      else if (c === '}') {
        d -= 1;
        if (d === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) continue;
    try {
      const o = JSON.parse(text.slice(start, end + 1));
      if (o.productId != null && o.productName && o.sellingPrice != null && !found.has(String(o.productId))) found.set(String(o.productId), o);
    } catch {
      // a fragment, not a card
    }
  }
  return { cards: [...found.values()], chunks: parts.length };
}

// One page per search: the Arabic page for Arabic words, the English one otherwise.
async function readCarrefour(query) {
  const lang = /[\u0600-\u06FF]/.test(query) ? 'ar' : 'en';
  const res = await fetch(`https://www.carrefourksa.com/mafsau/${lang}/search?keyword=${encodeURIComponent(query)}`, { credentials: 'include' });
  const html = await res.text();
  if ([401, 403, 429].includes(res.status) || CHALLENGE.test(html.slice(0, 4000))) {
    return { refused: true, status: res.status };
  }
  if (!res.ok) return { error: `Carrefour answered HTTP ${res.status}` };
  const { cards, chunks } = carrefourCards(html);
  // The page came without its product data: this browser has not opened Carrefour yet.
  if (!chunks) return { noData: true };
  return {
    locale: lang,
    products: cards.slice(0, 60).map((o) => ({
      productId: o.productId,
      productName: String(o.productName).slice(0, 200),
      sellingPrice: o.sellingPrice,
      markedPrice: o.markedPrice,
      currency: o.currency,
      productUrl: typeof o.productUrl === 'string' ? o.productUrl.slice(0, 300) : '',
      imageUrl: typeof o.imageUrl === 'string' ? o.imageUrl : '',
      isSoldByWeight: Boolean(o.isSoldByWeight),
    })),
  };
}

// noon.com (the marketplace; the server reads only Noon Minutes). Its search
// page is TanStack Start: the products are in a seroval payload (a JavaScript
// object literal, not JSON) in <script id="$tsr-stream-barrier">. Each search
// hit is one object with catalog_sku as its own key, plus sku, brand, name,
// price (the list price), sale_price (when cheaper), url (a slug), image_url,
// is_buyable, stock and key_highlights ("2.25 لتر | 0.74 /100 مل"). The same
// reading as the engine's browser-check/check.js. Measured 2026-12-10: 50
// hits per search, 0.2–1.3 s.
const NOON = 'https://www.noon.com';

function noonPayload(html) {
  const at = html.indexOf('$tsr-stream-barrier');
  if (at < 0) return '';
  const start = html.indexOf('>', at) + 1;
  const end = html.indexOf('</script>', start);
  return start > 0 && end > start ? html.slice(start, end) : '';
}

function noonString(raw) {
  try {
    return JSON.parse(`"${raw.replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1')}"`);
  } catch {
    return raw;
  }
}

// An object's own scalar fields (depth 1 only: a hit embeds rocket and
// wishlist_data objects that reuse sku, price and sale_price).
function noonFields(seg) {
  const fields = {};
  let depth = 0;
  let i = 0;
  while (i < seg.length) {
    const c = seg[i];
    if (c === '"') {
      let e = i + 1;
      while (e < seg.length && seg[e] !== '"') e += seg[e] === '\\' ? 2 : 1;
      i = e + 1;
      continue;
    }
    if (c === '{' || c === '[') { depth += 1; i += 1; continue; }
    if (c === '}' || c === ']') { depth -= 1; i += 1; continue; }
    const prev = seg[i - 1];
    if (depth !== 1 || (prev !== '{' && prev !== ',') || !/[A-Za-z_$]/.test(c)) { i += 1; continue; }
    let j = i;
    while (j < seg.length && /[\w$]/.test(seg[j])) j += 1;
    if (seg[j] !== ':') { i = j; continue; }
    const key = seg.slice(i, j);
    let k = j + 1;
    const ref = /^\$R\[\d+\]=/.exec(seg.slice(k, k + 16));
    if (ref) k += ref[0].length;
    if (seg[k] === '"') {
      let e = k + 1;
      while (e < seg.length && seg[e] !== '"') e += seg[e] === '\\' ? 2 : 1;
      fields[key] = noonString(seg.slice(k + 1, e));
      i = e + 1;
      continue;
    }
    const num = /^-?\d+(?:\.\d+)?/.exec(seg.slice(k, k + 24));
    if (num) { fields[key] = Number(num[0]); i = k + num[0].length; continue; }
    if (seg.startsWith('!0', k)) { fields[key] = true; i = k + 2; continue; }
    if (seg.startsWith('!1', k)) { fields[key] = false; i = k + 2; continue; }
    i = k;
  }
  return fields;
}

// "2.25 لتر <divider> | </divider> 0.74 /100 مل" -> "2.25 لتر": a weight or
// volume only (a count such as "10 قطع" is left to the name).
function noonSize(highlights) {
  const first = String(highlights || '').split(/<divider>|\|/)[0].replace(/<[^>]*>/g, '').replace(/[‎‏⁦-⁩]/g, '').trim();
  return /\d/.test(first) && /(كجم|كيلو|غرام|جرام|جم|غم|ملل|مل|لتر|\bkg\b|\bg\b|\bgm\b|\bml\b|\bl\b|litre|liter|gram)/i.test(first) ? first.slice(0, 60) : '';
}

// One walk over the payload: an object with catalog_sku as its own key is a hit.
function noonHits(payload) {
  const starts = [];
  const flagged = [];
  const bySku = new Map();
  for (let i = 0; i < payload.length; i += 1) {
    const c = payload[i];
    if (c === '"') {
      let e = i + 1;
      while (e < payload.length && payload[e] !== '"') e += payload[e] === '\\' ? 2 : 1;
      i = e;
      continue;
    }
    if (c === '{') { starts.push(i); flagged.push(false); continue; }
    if (c === '}') {
      const start = starts.pop();
      if (!flagged.pop() || start === undefined) continue;
      const f = noonFields(payload.slice(start, i + 1));
      const now = f.sale_price > 0 ? f.sale_price : f.price;
      if (!f.sku || !f.name || !(now > 0) || bySku.has(String(f.sku))) continue;
      bySku.set(String(f.sku), {
        sku: String(f.sku).slice(0, 40),
        brand: typeof f.brand === 'string' ? f.brand.slice(0, 80) : '',
        name: String(f.name).slice(0, 200),
        price: now,
        oldPrice: f.price > now ? f.price : null,
        url: typeof f.url === 'string' ? f.url.slice(0, 200) : '',
        image: typeof f.image_url === 'string' ? f.image_url.slice(0, 400) : '',
        inStock: f.is_buyable === false || f.stock === 0 ? false : f.is_buyable === true ? true : null,
        size: noonSize(f.key_highlights),
      });
      continue;
    }
    if (c === 'c' && flagged.length && (payload[i - 1] === '{' || payload[i - 1] === ',') && payload.startsWith('catalog_sku:', i)) {
      flagged[flagged.length - 1] = true;
    }
  }
  return [...bySku.values()];
}

// One page per search: the Arabic store for Arabic words, the English one otherwise.
async function readNoon(query) {
  const lang = /[؀-ۿ]/.test(query) ? 'ar' : 'en';
  const res = await fetch(`${NOON}/saudi-${lang}/search/?q=${encodeURIComponent(query)}`, { credentials: 'include' });
  const html = await res.text();
  if ([401, 403, 429].includes(res.status) || CHALLENGE.test(html.slice(0, 4000))) return { refused: true, status: res.status };
  if (!res.ok) return { error: `Noon answered HTTP ${res.status}` };
  const payload = noonPayload(html);
  if (!payload) return { error: 'Noon sent a page without its product data (a new page format?)' };
  const hits = noonHits(payload);
  if (!hits.length && payload.includes('catalog_sku:')) return { error: 'Noon products present but none read (a new page format?)' };
  return { locale: `saudi-${lang}`, products: hits.slice(0, 50) };
}

async function onAsk(ws, raw) {
  let ask;
  try {
    ask = JSON.parse(raw);
  } catch {
    return;
  }
  if (!ask || typeof ask.id !== 'string') return;
  const reply = (answer) => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ id: ask.id, ...answer }));
  };
  const store = STORES[ask.store];
  if (!store || typeof ask.query !== 'string' || !ask.query.trim()) return reply({ error: 'unknown store or empty search' });

  const now = Date.now();
  const kept = await load(['paused', 'stopped', 'recent']);
  if (kept.paused) return reply({ paused: true });
  const stopped = kept.stopped || {};
  if (stopped[ask.store] > now) return reply({ stopped: true, until: new Date(stopped[ask.store]).toISOString() });
  const recent = (Array.isArray(kept.recent) ? kept.recent : []).filter((at) => now - at < WINDOW_MS);
  if (recent.length >= MAX_SEARCHES) return reply({ busy: true });
  recent.push(now);
  await save({ recent, lastSearchAt: now });

  let answer;
  try {
    answer = await store.read(ask.query.trim().slice(0, 200));
  } catch (err) {
    answer = { error: String(err && err.message ? err.message : err) };
  }
  if (answer.refused) {
    stopped[ask.store] = now + STOP_MS;
    await save({ stopped, lastRefusal: { store: ask.store, status: answer.status, at: now } });
  }
  reply({ ...answer, ms: Date.now() - now });
}

// --- the options page asks ---------------------------------------------------------------
async function status() {
  const now = Date.now();
  const kept = await load(['paused', 'stopped', 'recent', 'lastSearchAt', 'lastRefusal']);
  const stopped = Object.entries(kept.stopped || {})
    .filter(([, until]) => until > now)
    .map(([store, until]) => ({ store, label: STORES[store] ? STORES[store].label : store, until }));
  return {
    key: await getKey(),
    paused: Boolean(kept.paused),
    connected: Boolean(socket && socket.readyState === 1),
    stopped,
    searches: (Array.isArray(kept.recent) ? kept.recent : []).filter((at) => now - at < WINDOW_MS).length,
    maxSearches: MAX_SEARCHES,
    lastSearchAt: kept.lastSearchAt || null,
    stores: Object.values(STORES).map((s) => s.label),
  };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  (async () => {
    if (message && message.type === 'pause') {
      await save({ paused: Boolean(message.paused) });
      if (message.paused) closeSocket();
    }
    if (message && message.type === 'new-key') {
      await save({ key: newKey() });
      closeSocket();
    }
    await connect();
    // Give a fresh connection a moment, so the page shows the true state.
    if (socket && socket.readyState === 0) await new Promise((r) => setTimeout(r, 1200));
    respond(await status());
  })();
  return true;
});

// The browser puts this worker to sleep when idle; an alarm wakes it to reconnect.
chrome.alarms.create('relay', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
