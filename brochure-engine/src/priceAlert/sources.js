// priceAlert/sources.js — where listings come from (PRICE-ALERT.md §4).
//
//   online   the connector's search, ≤4 phrases × 7 stores, 50 results, wide;
//   lulu     never called: Lulu blocks Workers (403) — `blocked`, never bypassed;
//   flyers   current offers Vision has read (offer.enriched), D1 only;
//   minimart live Snapchat shop offers, D1 only;
//   browser  the owner's own Chrome, on request only (POST /price-alerts/observe):
//            Lulu, Carrefour and www.noon.com (keyed br:noon:…, apart from
//            the online 'noon' rows, which are Noon Minutes).
//
// A store answers ok | partial | failed | blocked; only `ok` may conclude a
// listing is gone.

import { marketDate } from '../marketDate.js';
import { rowToOffer } from '../offers/contract.js';
import { applyEnrichment } from '../offers/enrich.js';
import { profileUrl } from '../minimarts.js';
import { coreTokens } from './identity.js';

export const ONLINE_STORES = Object.freeze(['panda', 'tamimi', 'danube', 'ninja', 'amazon', 'noon', 'hungerstation']);
export const BLOCKED_STORES = Object.freeze(['lulu']);
export const BROWSER_STORES = Object.freeze(['lulu', 'carrefour', 'noon']);
export const SEARCH_LIMIT = 50;
export const SEARCH_TIMEOUT_MS = 20 * 1000;
export const BROWSER_FRESH_MS = 12 * 60 * 60 * 1000;

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}: timed out after ${ms} ms`)), ms); }),
  ]);
}

// A store product listing several PACK SIZES (Tamimi's variants) is one
// listing per pack: the first keeps the product id, the others `<id>~v<variant>`.
export function expandVariants(listing) {
  if (!listing || typeof listing !== 'object') return [];
  const { variants, ...base } = listing;
  if (!Array.isArray(variants) || variants.length <= 1) return [base];
  return variants.map((v, index) => ({
    ...base,
    id: index === 0 ? base.id : `${base.id}~v${v.id}`,
    size: v.size || base.size,
    price: v.price ?? null,
    oldPrice: v.oldPrice ?? null,
    inStock: v.inStock ?? null,
    barcodes: Array.isArray(v.barcodes) ? v.barcodes : [],
  }));
}

export async function searchOnline(ctx, queries, { stores = ONLINE_STORES, notes = [] } = {}) {
  const status = {};
  const found = [];
  for (const store of BLOCKED_STORES) status[store] = { state: 'blocked' };
  if (!ctx.searchClient) {
    for (const store of stores) status[store] = { state: 'failed', error: 'no search client' };
    return { status, found };
  }
  await Promise.all(stores.map(async (store) => {
    let answered = 0;
    let lastError = null;
    let blocked = false;
    for (const query of queries) {
      try {
        const results = await withTimeout(ctx.searchClient.search(store, query, SEARCH_LIMIT, { wide: true }), SEARCH_TIMEOUT_MS, store);
        answered += 1;
        for (const result of (results || []).slice(0, SEARCH_LIMIT)) {
          for (const listing of expandVariants(result)) {
            if (listing?.id == null || !(listing.name || listing.nameEn)) continue;
            found.push({ store, source: 'online', listing, query });
          }
        }
      } catch (err) {
        lastError = err?.message || String(err);
        if (err?.blocked) blocked = true;
      }
    }
    status[store] = blocked && !answered
      ? { state: 'blocked', error: lastError }
      : answered === queries.length ? { state: 'ok' }
        : answered ? { state: 'partial', error: lastError } : { state: 'failed', error: lastError };
    if (lastError) notes.push(`${store}: ${lastError}`);
  }));
  return { status, found };
}

// The offer's own place in the app's flyer viewer (the app is served from a
// subpath, so the link is a hash route, never an absolute URL).
export function flyerPageLink(offer) {
  if (!offer?.brochureId || !Number.isInteger(offer.pageIndex)) return null;
  return `#/brochures?brochure=${encodeURIComponent(offer.brochureId)}&page=${offer.pageIndex}&offer=${encodeURIComponent(offer.offerId || offer.id)}`;
}

function flyerListing(offer, row = {}) {
  return {
    id: `offer:${offer.id}`,
    name: offer.name || offer.nameAr || '',
    nameAr: offer.nameAr || null,
    brand: row.e_brand || null,
    size: offer.size ?? null,
    price: offer.price,
    currency: offer.currency || 'SAR',
    link: offer.link || flyerPageLink(offer),
    image: offer.imageUrl || null,
    validTo: offer.validTo || null,
  };
}

// A flyer offer counts once Vision has read it (offer.enriched) and its size
// is bound to its price. Before that it is not judged at all: raw OCR text
// ("شير share min وفر save nadec …") made v4 park real deals as unsure.
export function flyerEntry(row) {
  const offer = rowToOffer(row);
  applyEnrichment(offer, row);
  if (!offer.enriched || !(offer.name || offer.nameAr) || offer.price == null) return null;
  if (offer.quantityReviewRequired || offer.sizeUnbound) return null;
  return { store: offer.store, source: 'flyer', listing: flyerListing(offer, row) };
}

export async function searchFlyers(ctx, queries, { notes = [] } = {}) {
  if (!ctx.offerStore?.search) return { ok: false, found: [] };
  const found = [];
  try {
    for (const query of queries) {
      const rows = await ctx.offerStore.search({ q: query, currentOn: marketDate(), limit: SEARCH_LIMIT });
      for (const row of rows || []) {
        const entry = flyerEntry(row);
        if (entry) found.push({ ...entry, query });
      }
    }
    return { ok: true, found };
  } catch (err) {
    notes.push(`flyers: ${err?.message || String(err)}`);
    return { ok: false, found };
  }
}

// Mini mart offers sharing a word with the product's search phrases.
export async function searchMinimarts(ctx, queries, { nowIso = new Date().toISOString(), notes = [] } = {}) {
  if (!ctx.minimartStore?.liveOffers) return { ok: false, found: [] };
  try {
    const offers = await ctx.minimartStore.liveOffers(nowIso);
    const words = new Set(queries.flatMap((q) => [...coreTokens(q)]));
    const found = [];
    for (const o of offers || []) {
      const name = o.shownName || o.name;
      if (!name || !(o.price > 0)) continue;
      const tokens = coreTokens(`${name} ${o.brand || ''}`);
      let shared = 0;
      for (const t of tokens) if (words.has(t)) shared += 1;
      if (shared < 2) continue; // brand alone is not enough to look
      found.push({
        store: o.username,
        source: 'minimart',
        listing: {
          id: o.id,
          name,
          brand: o.brand || null,
          size: o.count > 1 && o.size ? `${o.count} x ${o.size}` : o.size || null,
          price: o.price,
          link: profileUrl(o.username),
          image: null,
        },
      });
    }
    return { ok: true, found };
  } catch (err) {
    notes.push(`minimarts: ${err?.message || String(err)}`);
    return { ok: false, found: [] };
  }
}
