// pcFlyer.js — a store's own website flyer, read on the owner's PC (2026-12-04,
// owner: "Add the viva flyer to the app as a new shop since it is not going
// to use the d4d pipeline we should extract its flyer from its Saudi site ..
// cut the flyer into crops and let haiku read it .. If the offers already in
// the flyer .. we should not extract them again").
//
// VIVA is on no aggregator: its weekly flyer is a PDF on its own Saudi site
// (myviva.com/ksa/promotions/, a dFlip flipbook), each page one picture with
// no text. The Worker cannot render a PDF or run Claude, and the site sits
// behind Cloudflare's bot check, so the PC does the reading (the Mini marts
// reader's pattern, pc-reader/flyer.mjs) and the engine stores what it posts
// as an ordinary images brochure with tap boxes and ordinary offer rows:
//
//   1. the PC finds the current PDF with the provider's own resolver
//      (providers/viva.js), renders each page, and asks the engine whether
//      that flyer is read already (GET /flyers/reader/status) — a flyer is
//      read ONCE;
//   2. Haiku lists every offer on a page with a rough box (the page as a
//      1092-pixel picture), then boxes each offer again inside a zoomed piece
//      of the page around it (a page-wide box is off by 15–25 px, enough to
//      cut a small second product's price line off: measured 2026-12-04);
//   3. each offer is cut from the full-size page and read again on its own,
//      with no hint. An offer stands only when that crop shows the same price
//      and count under the same name the page reading gave (two readings of
//      two different pictures agree); otherwise its wider piece is read, and
//      then nothing is kept — missing, never wrong;
//   4. the PC posts each page (picture, crops, offers) and then "done"; the
//      engine writes the flyer's package and ingests the store at once:
//      collectors/pcFlyer.js makes the brochure (pages + tap boxes), and its
//      offers source makes one offer row per crop (price from the two
//      agreeing readings, the crop as its picture), which Stage-1 Vision
//      then reads like every D4D crop.
//
// This file is pure: prompts, parsing, geometry and agreement, shared by the
// PC script and the engine (and tested in pcFlyer.test.mjs).

import { nameTokens, normalizeDigits, printedDateRanges } from './minimarts.js';

export const PC_FLYER_SOURCE = 'pcflyer';
export const PC_FLYER_PREFIX = 'flyers/pc';
// The page as Haiku sees it to list the offers (the Mini marts reader's edge).
export const PAGE_EDGE = 1092;
// A zoomed piece around one offer, to box it exactly.
export const REGION_EDGE = 768;
export const REGION_GROW = 0.6; // each side grows by this share of the rough box
export const REGION_MIN = 0.22; // of the page's width / height
// The crop kept for the offer (its card picture and Vision's crop).
export const CROP_EDGE = 900;
export const CROP_PAD = 0.012; // of the page's width / height
export const PC_FLYER_BATCH = 8;
// The names of two readings of one offer must share this much (Jaccard).
export const PC_FLYER_SAME_NAME = 0.5;
export const PC_FLYER_MAX_PAGES = 40;
export const PC_FLYER_MAX_OFFERS_A_PAGE = 60;

const round2 = (n) => Math.round(n * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

// --- names and keys ----------------------------------------------------------------

// A PDF's file name is its flyer id ("…/WK492026_KSA_LEAFLET_BSD_A4_8PP_Final.pdf"
// -> "WK492026_KSA_LEAFLET_BSD_A4_8PP_Final"): a new week is a new file.
export function flyerRefFromPdf(url) {
  const m = /\/([^/?#]+)\.pdf(?:[?#].*)?$/i.exec(String(url || ''));
  if (!m) return null;
  let stem;
  try { stem = decodeURIComponent(m[1]); } catch { stem = m[1]; }
  const ref = stem.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').slice(0, 120);
  return SAFE.test(ref) ? ref : null;
}
export const isSafePart = (s) => typeof s === 'string' && SAFE.test(s);

export const flyerBase = (store, region, flyerRef) => `${PC_FLYER_PREFIX}/${store}/${region}/${flyerRef}`;
export const flyerIndexKey = (store, region) => `${PC_FLYER_PREFIX}/${store}/${region}/index.json`;
export const flyerPackageKey = (base) => `${base}/package.json`;
export const flyerPageKey = (base, index) => `${base}/page${pad2(index)}.jpg`;
export const flyerPageOffersKey = (base, index) => `${base}/page${pad2(index)}.json`;
export const flyerCropKey = (base, index, k) => `${base}/crops/p${pad2(index)}-${pad2(k)}.jpg`;
export const flyerPageId = (flyerRef, index) => `${flyerRef}-${index}`;
export const flyerOfferId = (flyerRef, index, k) => `${flyerRef}-p${index}-${k}`;

// --- prompts -------------------------------------------------------------------------

const PRICE_RULE = 'the offer price now: the big price, not a crossed-out price, not a "SAVE" amount, not a price per kg';
const COUNT_RULE = 'how many items the price buys when printed (e.g. "4 for 20" -> 4), else 1';

export function pagePrompt(width, height) {
  return `This is one page of a supermarket's printed offers flyer (the picture is ${width} x ${height} pixels).
List EVERY product offer on the page: each product (or product line) printed with its own price. A panel can hold two offers (a big product and a smaller second product line with its own price): list each.
For each offer give:
- "box": [left, top, right, bottom] in pixels of this picture, around that offer's product picture, its name lines and its price tag,
- "name_en": the English name as printed, with its size,
- "name_ar": the Arabic name as printed, with its size,
- "price": ${PRICE_RULE},
- "old_price": the crossed-out price, or null,
- "count": ${COUNT_RULE}.
Skip headings, banners, logos, QR codes and anything without a price.
Also give "dates": the offer dates printed on the page exactly as written (e.g. "2 - 8 Dec 2026"), or null.
Answer JSON only: {"dates":null,"offers":[{"box":[0,0,0,0],"name_en":"","name_ar":"","price":0,"old_price":null,"count":1}]}`;
}

// Each picture is labelled "Picture k (W x H pixels) — the offer: …" before it.
export const REFINE_PROMPT = `Each picture is a piece of a supermarket flyer page, labelled with the offer to find in it.
For each picture give "box": [left, top, right, bottom] in that picture's pixels around that offer: its own product picture (when it has one), ALL of its name lines and ALL of its price tag (the price and the crossed-out price) — nothing of them cut off, and nothing of another offer's name or price.
If the offer is not in the picture, give "box": null.
Answer JSON only: {"pictures":[{"picture":1,"box":[0,0,0,0]}]}`;

export const CHECK_PROMPT = `Each picture is cut from a supermarket flyer. For each picture list every offer whose price is printed in it, as printed:
"name_en" (the English name, with its size), "name_ar" (the Arabic name, with its size), "price" (${PRICE_RULE}), "old_price" (the crossed-out price, or null), "count" (${COUNT_RULE}).
Answer JSON only: {"pictures":[{"picture":1,"offers":[{"name_en":"","name_ar":"","price":0,"old_price":null,"count":1}]}]}`;

export const refineLabel = (k, width, height, offer) =>
  `Picture ${k} (${width} x ${height} pixels) — the offer: ${[offer.name_en, offer.name_ar].filter(Boolean).join(' / ')}, price ${offer.price}${offer.count > 1 ? ` (${offer.count} for ${offer.price})` : ''}`;

// --- readings ------------------------------------------------------------------------

export function replyJson(raw) {
  const m = /\{[\s\S]*\}/.exec(String(raw ?? ''));
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

const number = (v) => {
  if (v == null || v === '') return null;
  const n = Number(normalizeDigits(String(v)).replace(/[٫,](?=\d{1,2}$)/, '.').replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const text = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 160) : '');

// One offer as read -> { name_en, name_ar, price, old_price, count } or null.
export function cleanOffer(o) {
  if (!o || typeof o !== 'object') return null;
  const price = number(o.price);
  if (!(price > 0) || price >= 100000) return null;
  const old = number(o.old_price);
  const count = Number(o.count);
  const name_en = text(o.name_en);
  const name_ar = text(o.name_ar);
  if (!name_en && !name_ar) return null;
  return {
    name_en,
    name_ar,
    price: round2(price),
    old_price: old > price && old < 100000 ? round2(old) : null,
    count: Number.isInteger(count) && count >= 1 && count <= 99 ? count : 1,
  };
}

// A box in pixels of a `width` x `height` picture -> [l, t, r, b] fractions, or null.
export function boxFraction(box, width, height) {
  if (!Array.isArray(box) || box.length !== 4 || !(width > 0) || !(height > 0)) return null;
  const [l, t, r, b] = box.map(Number);
  if (![l, t, r, b].every(Number.isFinite)) return null;
  const f = [Math.max(0, l / width), Math.max(0, t / height), Math.min(1, r / width), Math.min(1, b / height)];
  if (!(f[2] - f[0] >= 0.01 && f[3] - f[1] >= 0.01)) return null;
  return f;
}

// The page reading -> { dates, offers: [{ ...cleanOffer, box (fractions) }] }.
export function pageReading(raw, width, height) {
  const parsed = replyJson(raw);
  const offers = [];
  for (const o of Array.isArray(parsed?.offers) ? parsed.offers : []) {
    const offer = cleanOffer(o);
    const box = boxFraction(o?.box, width, height);
    if (offer && box) offers.push({ ...offer, box });
    if (offers.length >= PC_FLYER_MAX_OFFERS_A_PAGE) break;
  }
  return { dates: text(parsed?.dates) || null, offers };
}

// A check reading's entry -> its clean offers.
export const checkOffers = (entry) => (Array.isArray(entry?.offers) ? entry.offers.map(cleanOffer).filter(Boolean) : []);

// --- geometry (fractions of the page) ---------------------------------------------------

const clamp01 = (n) => Math.min(1, Math.max(0, n));

// The zoomed piece around a rough box: each side grows by REGION_GROW of the
// box, and the piece is at least REGION_MIN of the page each way.
export function regionAround([l, t, r, b]) {
  const w = Math.max((r - l) * (1 + 2 * REGION_GROW), REGION_MIN);
  const h = Math.max((b - t) * (1 + 2 * REGION_GROW), REGION_MIN);
  const cx = (l + r) / 2;
  const cy = (t + b) / 2;
  const left = clamp01(Math.min(cx - w / 2, 1 - w));
  const top = clamp01(Math.min(cy - h / 2, 1 - h));
  return [left, top, clamp01(left + w), clamp01(top + h)];
}

// A box in pixels of the piece (`width` x `height`) -> page fractions.
export function boxInRegion(region, box, width, height) {
  const f = boxFraction(box, width, height);
  if (!f) return null;
  const [rl, rt, rr, rb] = region;
  return [rl + f[0] * (rr - rl), rt + f[1] * (rb - rt), rl + f[2] * (rr - rl), rt + f[3] * (rb - rt)];
}

export function padBox([l, t, r, b], pad = CROP_PAD) {
  return [clamp01(l - pad), clamp01(t - pad), clamp01(r + pad), clamp01(b + pad)];
}

// Page fractions -> whole pixels of a `width` x `height` page (sharp's extract).
export function pixelRect([l, t, r, b], width, height) {
  const left = Math.max(0, Math.floor(l * width));
  const top = Math.max(0, Math.floor(t * height));
  const right = Math.min(width, Math.ceil(r * width));
  const bottom = Math.min(height, Math.ceil(b * height));
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

// --- agreement -------------------------------------------------------------------------

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const t of a) if (b.has(t)) common += 1;
  return common / (a.size + b.size - common);
}

// How alike two readings' names are: the best of English to English, Arabic
// to Arabic and all words to all words.
export function offerNameScore(a, b) {
  const pairs = [
    [a.name_en, b.name_en],
    [a.name_ar, b.name_ar],
    [`${a.name_en} ${a.name_ar}`, `${b.name_en} ${b.name_ar}`],
  ];
  return Math.max(0, ...pairs.map(([x, y]) => jaccard(nameTokens(x), nameTokens(y))));
}

const samePrice = (a, b) => a != null && b != null && Math.abs(a - b) <= 0.005;

// The crop's offer that is `want` (same price, same count, the same name) ->
// { offer, score, alone } or null. `alone`: the crop shows no other offer.
export function matchOffer(want, offers) {
  let best = null;
  for (const o of offers) {
    if (!samePrice(o.price, want.price) || (o.count || 1) !== (want.count || 1)) continue;
    const score = offerNameScore(want, o);
    if (score >= PC_FLYER_SAME_NAME && (!best || score > best.score)) best = { offer: o, score };
  }
  return best ? { ...best, alone: offers.length === 1 } : null;
}

// Two agreeing readings -> the offer kept. The crop's names (read larger) are
// shown; the crossed-out price is kept only when both readings gave it.
export function agreedOffer(page, check) {
  return {
    name_en: check.name_en || page.name_en,
    name_ar: check.name_ar || page.name_ar,
    price: check.price,
    old_price: samePrice(page.old_price, check.old_price) ? check.old_price : null,
    count: check.count || 1,
  };
}

// The flyer's printed dates from its pages' readings -> { validFrom, validTo }
// (YYYY-MM-DD), the range most pages print; one page is enough for a
// one-page flyer. Nulls when no page printed one.
export function flyerDates(texts) {
  const list = [].concat(texts || []).filter(Boolean);
  const votes = new Map();
  for (const t of list) {
    const seen = new Set(printedDateRanges(t).map((r) => `${r.start}|${r.end}`));
    for (const key of seen) votes.set(key, (votes.get(key) || 0) + 1);
  }
  let best = null;
  for (const [key, n] of votes) if (!best || n > votes.get(best)) best = key;
  if (!best || (list.length > 1 && votes.get(best) < 2)) return { validFrom: null, validTo: null };
  const [start, end] = best.split('|').map(Number);
  return { validFrom: new Date(start).toISOString().slice(0, 10), validTo: new Date(end).toISOString().slice(0, 10) };
}

// --- the engine's side ----------------------------------------------------------------

// A posted page's offer -> the stored shape (no picture bytes), or null.
export function storedPageOffer(o, index) {
  const offer = cleanOffer(o);
  const k = Number(o?.k);
  const box = Array.isArray(o?.box) && o.box.length === 4 && o.box.every((n) => Number.isFinite(Number(n)))
    ? o.box.map((n) => clamp01(Number(n)))
    : null;
  if (!offer || !Number.isInteger(k) || k < 1 || k > PC_FLYER_MAX_OFFERS_A_PAGE || !box || !(box[2] > box[0] && box[3] > box[1])) return null;
  return { k, index, box, ...offer, alone: o.alone !== false };
}

// The tap boxes of a flyer package -> hotspots.json pages.
export function packageHotspots(pkg) {
  return (pkg.pages || []).map((page) => ({
    index: page.index,
    spots: (page.offers || []).map((o) => ({
      offerId: flyerOfferId(pkg.flyerRef, page.index, o.k),
      x: o.box[0],
      y: o.box[1],
      w: o.box[2] - o.box[0],
      h: o.box[3] - o.box[1],
    })),
  }));
}

// A flyer package -> the raw offer records offers/contract.js buildOffer takes.
export function packageOffers(pkg, { engineUrl, storeWords = [] }) {
  const base = flyerBase(pkg.store, pkg.region, pkg.flyerRef);
  const out = [];
  for (const page of pkg.pages || []) {
    for (const o of page.offers || []) {
      const lines = [o.name_en, o.name_ar];
      if (o.count > 1) lines.push(`${o.count} for ${o.price}`);
      out.push({
        offerId: flyerOfferId(pkg.flyerRef, page.index, o.k),
        price: o.price,
        wasPrice: o.old_price,
        description: lines.filter(Boolean).join('\n'),
        storeWords,
        category: null,
        categoryId: null,
        imageUrl: `${engineUrl}/asset/${flyerCropKey(base, page.index, o.k)}`,
        sourceUrl: pkg.pdfUrl || null,
        flyerRef: pkg.flyerRef,
        pageRef: flyerPageId(pkg.flyerRef, page.index),
        validFrom: pkg.validFrom,
        validTo: pkg.validTo,
        currency: 'SAR',
      });
    }
  }
  return out;
}
