// browser-check/check.js — Value Watch "check with my browser" (PRICE-WATCH.md A2).
//
// Run ONLY when the owner asks, by Claude in Chrome (javascript_tool), in a tab
// of the store being checked:
//   Lulu       https://gcc.luluhypermarket.com/ar-sa/
//   Carrefour  https://www.carrefourksa.com/mafsau/ar/
//   Noon       https://www.noon.com/saudi-ar/   (the marketplace; the engine
//              itself reads only Noon Minutes)
// Paste this whole file, then:
//   lsaCheck({ store: 'lulu' | 'carrefour' | 'noon', profile: '<profile id>', ids: ['<watch id>'] })
//   await lsaCheckResult()          // repeat until it returns { done: true, … }
//
// It reads the same search data the store's own pages read (same origin, the
// owner's own session), one request per search phrase and language at a
// polite pace, and hands the listings to the engine, which judges them like
// every other store. A challenge or block page STOPS the check: it is never
// retried around, and the owner is told.
//
// Lulu's page policy lets Lulu pages connect only to Lulu's own and partner
// hosts, so on Lulu the script adds a "Send to Price Watch" button: its click
// opens the engine's hand-off window (watchObserve.js relayPage), and every
// request to the engine goes through that window. Carrefour and Noon (no page
// policy, measured 2026-12-10) post directly.

(() => {
  const ENGINE = 'https://brochure-engine.tamamoooo.workers.dev';
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const hasArabic = (s) => /[؀-ۿ]/.test(s || '');
  const hasLatin = (s) => /[a-z]/i.test(s || '');
  const enc = encodeURIComponent;

  class Stop extends Error {}
  // Cloudflare's and Akamai's challenge pages (noon.com: HTTP 200, "Powered
  // and protected by Akamai", sec-if-cpt-container; 2026-12-11).
  const looksBlocked = (text) => /attention required|just a moment|cf-chl|captcha|access denied|sec-if-cpt|scf-akamai|_sec\/cp_challenge/i.test(text || '');
  // A refusal (403, 429) stops the whole check. A server error (5xx) is asked
  // once more after a pause (Carrefour answered one phrase 500, 2026-11-03,
  // and 200 a minute later); still failing, that phrase is unanswered and the
  // check is reported incomplete.
  const refused = (status) => status === 401 || status === 403 || status === 429;
  async function storeFetch(url, init) {
    let res = await fetch(url, init);
    if (res.status >= 500) {
      await sleep(2000);
      res = await fetch(url, init);
    }
    return res;
  }

  // --- store readers: one search phrase -> listings ---------------------------------

  async function readLulu(query) {
    const res = await storeFetch(`/ar-sa/list?search_text=${enc(query)}&format=json&page_size=50`, {
      headers: { Accept: 'application/json' },
      credentials: 'include',
    });
    const type = res.headers.get('content-type') || '';
    if (refused(res.status) || (res.ok && !type.includes('json'))) {
      throw new Stop(`Lulu answered HTTP ${res.status} (${type.split(';')[0] || 'no type'}): a block or challenge`);
    }
    if (!res.ok) throw new Error(`Lulu answered HTTP ${res.status}`);
    const body = await res.json();
    return (Array.isArray(body.products) ? body.products : []).map((p) => {
      const a = p.attributes || {};
      const names = [p.name, a.l_name, a.product_name].filter((s) => typeof s === 'string' && s.trim());
      const image = Array.isArray(p.productimage_set) && p.productimage_set[0] ? p.productimage_set[0].image : null;
      return {
        id: String(p.pk),
        name: names.find(hasArabic) || names[0] || '',
        nameEn: names.find((s) => hasLatin(s) && !hasArabic(s)) || null,
        brand: typeof a.brand === 'string' ? a.brand : null,
        size: typeof a.content === 'string' ? a.content : null,
        price: p.price,
        oldPrice: p.retail_price,
        currency: String(p.currency_type || 'sar').toUpperCase(),
        inStock: typeof p.in_stock === 'boolean' ? p.in_stock && !(Number(p.stock) <= 0) : null,
        barcodes: [...String(a.ean || '').split(','), a.main_ean].map((s) => String(s || '').trim()).filter(Boolean),
        link: p.absolute_url ? `https://gcc.luluhypermarket.com/ar-sa${p.absolute_url}` : null,
        image,
        query,
      };
    });
  }

  // Carrefour's search page carries its products in the Next.js payload
  // (self.__next_f); each product card is one object with a productId.
  function carrefourProducts(html) {
    const parts = [];
    const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
    let m;
    while ((m = re.exec(html))) { try { parts.push(JSON.parse(m[1])); } catch { /* not a string chunk */ } }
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
        else if (c === '{') { if (depth === 0) { start = i; break; } depth -= 1; }
      }
      if (start < 0) continue;
      let d = 0;
      let end = -1;
      let inString = false;
      for (let i = start; i < text.length; i += 1) {
        const c = text[i];
        if (inString) { if (c === '\\') i += 1; else if (c === '"') inString = false; continue; }
        if (c === '"') inString = true;
        else if (c === '{') d += 1;
        else if (c === '}') { d -= 1; if (d === 0) { end = i; break; } }
      }
      if (end < 0) continue;
      try {
        const o = JSON.parse(text.slice(start, end + 1));
        if (o.productId != null && o.productName && o.sellingPrice != null && !found.has(String(o.productId))) found.set(String(o.productId), o);
      } catch { /* a fragment, not a card */ }
    }
    return { cards: [...found.values()], payload: parts.length };
  }

  async function carrefourPage(lang, query) {
    const res = await storeFetch(`/mafsau/${lang}/search?keyword=${enc(query)}`, { credentials: 'include' });
    const html = await res.text();
    if (refused(res.status) || looksBlocked(html.slice(0, 4000))) {
      throw new Stop(`Carrefour answered HTTP ${res.status}: a block or challenge page`);
    }
    if (!res.ok) throw new Error(`Carrefour answered HTTP ${res.status}`);
    const { cards, payload } = carrefourProducts(html);
    if (!payload) throw new Stop('Carrefour sent a page without its product data (a challenge or a new page format)');
    return cards;
  }

  async function readCarrefour(query) {
    const ar = await carrefourPage('ar', query);
    await sleep(500);
    const en = await carrefourPage('en', query);
    const english = new Map(en.map((o) => [String(o.productId), o]));
    const byId = new Map();
    for (const o of [...ar, ...en]) {
      const id = String(o.productId);
      if (byId.has(id) || o.isSoldByWeight) continue; // a per-kg price has no pack size
      const arName = ar.find((x) => String(x.productId) === id)?.productName || null;
      const enName = english.get(id)?.productName || null;
      byId.set(id, {
        id,
        name: arName || enName,
        nameEn: enName && enName !== arName ? enName : null,
        brand: null,
        size: null,
        price: o.sellingPrice,
        oldPrice: o.markedPrice,
        currency: String(o.currency || 'SAR').toUpperCase(),
        inStock: o.stock?.stockLevelStatus ? o.stock.stockLevelStatus !== 'outOfStock' : null,
        barcodes: [],
        link: o.productUrl ? `https://www.carrefourksa.com${String(o.productUrl).replace('/mafsau/en/', '/mafsau/ar/')}` : null,
        image: o.imageUrl || null,
        query,
      });
    }
    return [...byId.values()];
  }

  // noon.com's search page is TanStack Start: the products are in a seroval
  // payload (a JavaScript object literal, not JSON) in
  // <script id="$tsr-stream-barrier">. A search hit is one object with
  // catalog_sku as its own key; it embeds rocket / wishlist_data objects that
  // reuse sku and the prices, so only its own (depth-1) fields are read. The
  // same reading as the relay extension (browser-relay/relay.js).
  function noonPayload(html) {
    const at = html.indexOf('$tsr-stream-barrier');
    if (at < 0) return '';
    const start = html.indexOf('>', at) + 1;
    const end = html.indexOf('</script>', start);
    return start > 0 && end > start ? html.slice(start, end) : '';
  }

  const noonString = (raw) => {
    try { return JSON.parse(`"${raw.replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1')}"`); } catch { return raw; }
  };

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

  // "2.25 لتر <divider> | </divider> 0.74 /100 مل" -> "2.25 لتر" (a count is left to the name).
  function noonSize(highlights) {
    const first = String(highlights || '').split(/<divider>|\|/)[0].replace(/<[^>]*>/g, '').replace(/[‎‏⁦-⁩]/g, '').trim();
    return /\d/.test(first) && /(كجم|كيلو|غرام|جرام|جم|غم|ملل|مل|لتر|\bkg\b|\bg\b|\bgm\b|\bml\b|\bl\b|litre|liter|gram)/i.test(first) ? first.slice(0, 60) : null;
  }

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
        bySku.set(String(f.sku), { ...f, now });
        continue;
      }
      if (c === 'c' && flagged.length && (payload[i - 1] === '{' || payload[i - 1] === ',') && payload.startsWith('catalog_sku:', i)) {
        flagged[flagged.length - 1] = true;
      }
    }
    return [...bySku.values()];
  }

  async function readNoon(query) {
    const lang = hasArabic(query) ? 'ar' : 'en';
    const res = await storeFetch(`/saudi-${lang}/search/?q=${enc(query)}`, { credentials: 'include' });
    const html = await res.text();
    if (refused(res.status) || looksBlocked(html.slice(0, 4000))) {
      throw new Stop(`Noon answered HTTP ${res.status}: a block or challenge page`);
    }
    if (!res.ok) throw new Error(`Noon answered HTTP ${res.status}`);
    const payload = noonPayload(html);
    if (!payload) throw new Stop('Noon sent a page without its product data (a challenge or a new page format)');
    const hits = noonHits(payload);
    if (!hits.length && payload.includes('catalog_sku:')) throw new Stop('Noon products are on the page but none were read (a new page format)');
    return hits.map((f) => {
      const sku = String(f.sku);
      const brand = typeof f.brand === 'string' ? f.brand.trim() : '';
      const title = String(f.name).trim();
      const slug = typeof f.url === 'string' && /^[\w-]{1,200}$/.test(f.url) ? f.url : 'p';
      return {
        id: sku,
        name: brand && !title.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${title}` : title,
        nameEn: null,
        brand: brand || null,
        size: noonSize(f.key_highlights),
        price: f.now,
        oldPrice: f.price > f.now ? f.price : null,
        currency: 'SAR',
        inStock: f.is_buyable === false || f.stock === 0 ? false : f.is_buyable === true ? true : null,
        barcodes: [],
        link: `https://www.noon.com/saudi-${lang}/${slug}/${sku}/p/`,
        image: typeof f.image_url === 'string' ? f.image_url : null,
        query,
      };
    });
  }

  const STORES = {
    lulu: { host: 'gcc.luluhypermarket.com', read: readLulu, relay: true, pauseMs: 400 },
    carrefour: { host: 'www.carrefourksa.com', read: readCarrefour, relay: false, pauseMs: 700 },
    noon: { host: 'www.noon.com', read: readNoon, relay: false, pauseMs: 700 },
  };

  // --- the way to the engine ------------------------------------------------------

  function directTransport(engine) {
    return {
      async request(method, path, body) {
        const res = await fetch(`${engine}${path}`, method === 'POST'
          ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
          : {});
        return { status: res.status, body: await res.json().catch(() => null) };
      },
      close() {},
    };
  }

  // Opened from the button's click handler, synchronously: the click is what
  // lets the page open a window.
  function relayTransport(engine) {
    const origin = new URL(engine).origin;
    const win = window.open(`${engine}/watches/observe/relay`, 'lsa-relay', 'popup,width=440,height=260');
    if (!win) throw new Stop('the browser blocked the hand-off window');
    let seq = 0;
    const waiting = new Map();
    let markReady;
    const ready = new Promise((resolve) => { markReady = resolve; });
    const onMessage = (event) => {
      if (event.origin !== origin || event.source !== win) return;
      const msg = event.data || {};
      if (msg.type === 'lsa-relay-ready') markReady();
      else if (msg.type === 'lsa-relay-reply' && waiting.has(msg.seq)) {
        waiting.get(msg.seq)(msg.out);
        waiting.delete(msg.seq);
      }
    };
    addEventListener('message', onMessage);
    return {
      async request(method, path, body, label) {
        const loaded = await Promise.race([ready.then(() => true), sleep(20000).then(() => false)]);
        if (!loaded) throw new Stop('the hand-off window did not load');
        seq += 1;
        const id = seq;
        return new Promise((resolve, reject) => {
          waiting.set(id, resolve);
          win.postMessage({ type: 'lsa-relay-request', seq: id, method, path, body, label }, origin);
          setTimeout(() => {
            if (!waiting.has(id)) return;
            waiting.delete(id);
            reject(new Stop('the hand-off window did not answer within 3 minutes'));
          }, 180000);
        });
      },
      close() {
        removeEventListener('message', onMessage);
        try { win.close(); } catch { /* already closed */ }
      },
    };
  }

  // --- the check --------------------------------------------------------------------

  async function run(state, storeId, transport, { profile, ids }) {
    const store = STORES[storeId];
    state.progress = 'reading the watch plan';
    const plan = await transport.request('GET', `/watches/observe?profile=${enc(profile)}`);
    if (plan.status !== 200) throw new Stop(`engine plan: HTTP ${plan.status} ${plan.body?.error || ''}`.trim());
    const watches = plan.body.watches.filter((w) => !ids || ids.includes(w.id));
    if (!watches.length) throw new Stop('no matching Value Watch on this profile');
    const cache = new Map();
    const report = [];
    for (const [n, watch] of watches.entries()) {
      const byId = new Map();
      let answered = 0;
      for (const query of watch.queries) {
        state.progress = `watch ${n + 1}/${watches.length} (${watch.label}): reading "${query}"`;
        if (!cache.has(query)) {
          await sleep(store.pauseMs);
          try {
            cache.set(query, await store.read(query));
          } catch (err) {
            if (err instanceof Stop) throw err;
            cache.set(query, null); // a broken answer for this phrase: the check is incomplete
            state.errors = [...(state.errors || []), `"${query}": ${err?.message || err}`];
          }
        }
        const listings = cache.get(query);
        if (!listings) continue;
        answered += 1;
        for (const l of listings) if (!byId.has(l.id)) byId.set(l.id, l);
      }
      const body = {
        store: storeId,
        complete: answered === watch.queries.length,
        listings: [...byId.values()].slice(0, plan.body.max || 300),
      };
      const path = `/watches/observe?profile=${enc(profile)}&id=${enc(watch.id)}`;
      let out = null;
      // While the checker still owes answers (its per-check budget), the same
      // listings are posted again, at most twice, so every one gets judged.
      // The reply is Price Alert v5's (POST /price-alerts/observe):
      // { watch, store, received, kept, counts, alerted, asked, best }.
      for (let pass = 0; pass < 3; pass += 1) {
        state.progress = `watch ${n + 1}/${watches.length} (${watch.label}): checking ${body.listings.length} listings`;
        out = await transport.request('POST', path, body, watch.label);
        const c = out.body?.counts;
        if (out.status !== 200 || !c || !(c.waiting > 0) || !(c.judged > 0)) break;
      }
      const r = out.body || {};
      const c = r.counts || {};
      const best = r.best;
      // Values are per the watch's basis: 1000 g = kg, 1000 ml = L, else as stated.
      const b = watch.basis;
      const per = !b ? 'item' : b.value === 1000 && (b.unit === 'g' || b.unit === 'ml') ? (b.unit === 'g' ? 'kg' : 'L') : `${b.value} ${b.unit}`;
      report.push({
        id: watch.id,
        label: watch.label,
        sent: body.listings.length,
        kept: r.kept ?? null,
        complete: body.complete,
        error: out.status === 200 ? null : (r.error || `HTTP ${out.status}`),
        target: watch.targetValue != null ? `${watch.targetValue} per ${per}` : null,
        matched: c.match ?? null,
        unsure: c.unsure ?? null,
        rejected: c.reject ?? null,
        waiting: c.waiting ?? null,
        alerted: Array.isArray(r.alerted) && r.alerted.length ? r.alerted : false,
        asked: Array.isArray(r.asked) ? r.asked.length : 0,
        best: best
          ? `${best.value} per ${per} at ${best.store}${best.source === 'browser' ? ' (browser)' : ''}: ${best.price} SAR${best.pack > 1 ? ` for ${best.pack}` : ''}, ${best.name}`
          : null,
      });
    }
    return { store: storeId, checked: report.length, storeRequests: cache.size, phraseErrors: state.errors || [], report };
  }

  window.lsaCheck = function lsaCheck({ store, profile, ids = null, engine = ENGINE } = {}) {
    const config = STORES[store];
    if (!config) return { stopped: `store must be one of ${Object.keys(STORES).join(', ')}` };
    if (location.hostname !== config.host) return { stopped: `open a ${config.host} tab first (this is ${location.hostname})` };
    if (!profile) return { stopped: 'profile is required' };
    if (looksBlocked(document.title)) return { stopped: `the store shows a challenge page ("${document.title}"); stopping` };
    const state = { store, started: new Date().toISOString(), progress: 'starting', result: null };
    window.__lsaCheck = state;
    const start = (transport) => {
      state.promise = run(state, store, transport, { profile, ids })
        .then((result) => { state.result = { done: true, ...result }; })
        .catch((err) => { state.result = { done: true, stopped: err?.message || String(err), stopReason: err instanceof Stop ? 'stop' : 'error' }; })
        .finally(() => transport.close());
    };
    if (!config.relay) {
      start(directTransport(engine));
      return { started: true, store };
    }
    document.getElementById('lsa-check-button')?.remove();
    const button = document.createElement('button');
    button.id = 'lsa-check-button';
    button.type = 'button';
    button.textContent = 'Send to Price Watch';
    button.style.cssText = 'position:fixed;z-index:2147483647;top:14px;left:50%;transform:translateX(-50%);'
      + 'padding:12px 20px;background:#0a7d4f;color:#fff;border:0;border-radius:10px;'
      + 'font:600 16px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25);cursor:pointer';
    button.addEventListener('click', () => {
      button.remove();
      try {
        start(relayTransport(engine));
      } catch (err) {
        state.result = { done: true, stopped: err?.message || String(err), stopReason: 'stop' };
      }
    }, { once: true });
    document.body.appendChild(button);
    state.progress = 'waiting for the "Send to Price Watch" click';
    return { started: false, store, click: '#lsa-check-button ("Send to Price Watch")' };
  };

  window.lsaCheckResult = async function lsaCheckResult(waitMs = 25000) {
    const state = window.__lsaCheck;
    if (!state) return { done: false, error: 'no check started on this page' };
    if (!state.result && state.promise) await Promise.race([state.promise, sleep(waitMs)]);
    return state.result || { done: false, progress: state.progress };
  };
})();
