import { observedText } from '../observedText.js';
import { isShopText, printedName, productWords } from './printedName.js';
// offers/contract.js — the normalized Offer contract plus the PURE helpers that
// turn a raw aggregator product record into an Offer (name derivation from the
// flyer's OCR text, price sanity gates, search-text normalization).
//
// An Offer is ONE product deal extracted from a store's flyer — the structured
// row that lets the price-comparison layer put physical-store prices next to
// the live online prices. It is the brochure analogue of the search connector's
// 10-key result: treat it as a contract.
//
// Offer:
//   { id, store, region, source, offerId, flyerRef, pageRef,
//     brochureId, pageIndex, edition,
//     name, nameAr, price, oldPrice, currency, categoryId, category,
//     imageUrl, sourceUrl, validFrom, validTo, detectedAt, searchText }
//
// HONESTY NOTE (carried through to the read API): aggregator prices are
// machine-extracted from flyer images by the aggregator ("AI-generated" per
// D4D's own disclaimer). They are structured and comparable, but the flyer
// itself prevails on any mismatch — every Offer keeps `sourceUrl` (the flyer
// page deep-link) and `imageUrl` (the product's own flyer crop) so a human can
// always verify. Nothing here knows any store name.

// --- text normalization + relevance --------------------------------------------
// Normalization, the bilingual synonym bridge, and word-boundary token scoring
// live in the engine-wide matching module (src/matching.js) — shared with the
// Price Monitoring watch evaluation so both layers agree on what "matches".
// Re-exported here so offer consumers keep a single import site.
import {
  normalizeText,
  canonicalMatchText,
  queryTokens,
  bestVariantScore,
  compoundPenalty,
} from '../matching.js';

export { normalizeText, queryTokens };

// --- name derivation from the flyer's OCR text --------------------------------
// The aggregator's `description` is raw OCR of the flyer cell: bilingual
// (Arabic + English, sometimes Malayalam/Urdu/Bengali store signage), mixed
// with prices and banner phrases. We derive a best-effort DISPLAY name per
// language; the offer's own flyer-crop image remains the primary identity in
// any UI, and `searchText` (the full normalized text) is what search matches.

const ARABIC_RE = /[؀-ۿ]/;
const LATIN_RE = /[a-z]/i;
// Scripts we neither display nor search (store signage noise on some flyers).
const OTHER_SCRIPT_RE = /[ഀ-ൿঀ-৿ऀ-ॿ஀-௿ఀ-౿一-鿿぀-ヿ가-힯]/;
// Generic flyer-banner phrases that are never a product name. Exported for the
// registry resolver's token filter (IDENTITY-V2 §4.2 rule 4 — same list, one
// definition of "banner noise").
export const BANNER_WORDS = new Set([
  'offer', 'offers', 'deal', 'deals', 'amazing', 'exciting', 'rewards', 'endless',
  'surprises', 'save', 'free', 'price', 'prices', 'happiness', 'special', 'promo',
  'promotion', 'weekly', 'till', 'until', 'only', 'now', 'new',
  'عرض', 'عروض', 'وفر', 'توفير', 'خصم', 'مجانا', 'سعر', 'سعاده', 'حتي', 'فقط', 'جديد',
]);
const UNIT_RE = /(\b|\d)(ml|ltr?|l|kg|gm?|gr|pcs?|pack|pkt|صحن|مل|لتر|كجم|كغ|جم|جرام|غرام|حبه|حبات|قطعه|عبوه)\b/i;

// One line -> a cleaned candidate phrase (numbers/prices stripped) or null.
function cleanLine(line, stopWords) {
  if (OTHER_SCRIPT_RE.test(line)) return null;
  const kept = [];
  for (const tok of normalizeText(line).split(' ')) {
    if (!tok) continue;
    if (/^\d+([.,]\d+)?$/.test(tok)) continue; // bare number / price
    if (/(.)\1{3,}/.test(tok)) continue; // OCR smears like "wwwww"
    if (stopWords.has(tok)) continue;
    kept.push(tok);
  }
  const phrase = kept.join(' ');
  if (phrase.replace(/[\d\s]/g, '').length < 3) return null; // nothing nameable
  // A line made ONLY of banner words is noise ("amazing deals … surprises").
  if (kept.every((t) => BANNER_WORDS.has(t) || /^\d/.test(t))) return null;
  return phrase;
}

// Derive { name, nameAr } from the OCR description. `storeWords` (the store's
// own display names, e.g. "LULU Hypermarket"/"لولو هايبرماركت") become dynamic
// stopwords so the store's flyer header never masquerades as a product name.
export function deriveNames(description, storeWords = []) {
  const stopWords = new Set();
  for (const w of storeWords) {
    for (const tok of normalizeText(w).split(' ')) if (tok) stopWords.add(tok);
  }
  stopWords.add('hypermarket').add('supermarket').add('هايبرماركت').add('ماركت');

  const lines = String(description || '').split('\n');
  const read = (passOver) => namesOf(lines, stopWords, passOver);
  const names = read(isShopText);
  if (hasProductWord(names)) return names;
  // Only the shop's words so far ("special promotion 250gr free", "gb ram"):
  // pass over every line that has nothing else. A tile that says nothing more
  // keeps the name it always had.
  const others = read((line, name) => isShopText(line, name) || (name && !productWords(name).size));
  return hasProductWord(others) ? others : read(() => false);
}

const hasProductWord = ({ name, nameAr }) => productWords(`${name || ''} ${nameAr || ''}`).size > 0;

function namesOf(lines, stopWords, passOver) {
  const en = [];
  const ar = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const phrase = cleanLine(raw, stopWords);
    if (passOver(raw, phrase && title80(phrase))) {
      // The shop's own text stands where the name should: only the name printed
      // under the picture counts, if this line has one (offers/printedName.js).
      const printed = printedName(raw);
      if (printed.en) en.push({ phrase: printed.en, pos: i });
      if (printed.ar) ar.push({ phrase: printed.ar, pos: i });
      continue;
    }
    if (!phrase) continue;
    // OCR lines interleave scripts; route by dominant script per line.
    const target = ARABIC_RE.test(phrase) ? ar : LATIN_RE.test(phrase) ? en : null;
    if (target) target.push({ phrase, pos: i });
  }

  // Score: more words + a size/unit token + LATER position (the aggregator's
  // canonical summary line tends to sit at the end of the OCR block).
  const pick = (cands) => {
    let best = null;
    let bestScore = -1;
    for (const c of cands) {
      const words = c.phrase.split(' ').length;
      const score = Math.min(words, 8) * 10 + (UNIT_RE.test(c.phrase) ? 25 : 0) + c.pos;
      if (score > bestScore) {
        best = c.phrase;
        bestScore = score;
      }
    }
    // A lone short fragment ("casc") is OCR debris, not a name — returning
    // null lets the other language's (usually intact) name carry the card.
    if (best && !best.includes(' ') && best.length < 5) return null;
    return best ? title80(best) : null;
  };
  return { name: pick(en), nameAr: pick(ar) };
}

const title80 = (s) => (s.length > 80 ? s.slice(0, 79).replace(/\s+\S*$/, '') + '…' : s);

// --- raw record -> Offer -------------------------------------------------------
// `raw` is a source-agnostic flat record the offers source adapter emits:
//   { offerId, flyerRef, pageRef, price, wasPrice, description, categoryId,
//     category, imageUrl, sourceUrl, validFrom, validTo, storeWords }
// Returns a full Offer, or null when the record fails the sanity gates (no
// usable price — we refuse to store a row the comparison layer can't trust).
export function buildOffer(raw, { store, region, source, detectedAt }) {
  const price = Number(raw.price);
  if (!Number.isFinite(price) || price <= 0) return null; // gate: a price is required
  let oldPrice = Number(raw.wasPrice);
  // gate: the "was" price must be a real strike-through (higher than the price).
  if (!Number.isFinite(oldPrice) || oldPrice <= price) oldPrice = null;

  const { name, nameAr } = deriveNames(raw.description, raw.storeWords);
  const searchText = normalizeText(
    [raw.description, raw.category].filter(Boolean).join(' '),
  ).slice(0, 600);

  const offerId = String(raw.offerId ?? '');
  if (!offerId) return null;

  return {
    id: `${store}:${region}:${source}:${offerId}`,
    store,
    region,
    source,
    offerId,
    flyerRef: raw.flyerRef != null ? String(raw.flyerRef) : null,
    pageRef: raw.pageRef != null ? String(raw.pageRef) : null,
    brochureId: null, // exact local navigation link, stamped by ingest
    pageIndex: null, // zero-based stored page index, stamped by ingest
    navigationProvenance: null, // dual | hotspot_unique, stamped by Policy B
    edition: null, // linked to a held brochure edition by the ingest, if matched
    name,
    nameAr,
    price,
    oldPrice,
    currency: raw.currency || 'SAR',
    categoryId: raw.categoryId != null ? String(raw.categoryId) : null,
    category: raw.category ?? null,
    imageUrl: raw.imageUrl ?? null,
    sourceUrl: raw.sourceUrl ?? null,
    validFrom: isoDate(raw.validFrom),
    validTo: isoDate(raw.validTo),
    detectedAt: detectedAt || new Date().toISOString(),
    searchText,
    // The derived cross-week product identity (priceHistory.deriveIdentity),
    // stamped by the offers ingest — it joins an offer to its price history
    // (Browse badges: lowest ever, weeks seen). Null when the OCR name is too
    // weak to trust; nothing downstream requires it.
    identity: null,
    // The canonical brand (browse/brands.js detectBrand), stamped by the
    // ingest. Null when no known brand appears — by design, never a guess.
    brandSlug: null,
  };
}

// "2026-07-07 20:59:00" | "2026-07-07T…" -> "2026-07-07" (null if unparseable).
export function isoDate(text) {
  const m = /(\d{4}-\d{2}-\d{2})/.exec(String(text || ''));
  return m ? m[1] : null;
}

// --- row projection (D1) -------------------------------------------------------
export function offerToRow(o) {
  return {
    id: o.id,
    store: o.store,
    region: o.region,
    source: o.source,
    offer_id: o.offerId,
    flyer_ref: o.flyerRef,
    page_ref: o.pageRef,
    brochure_id: o.brochureId,
    page_index: o.pageIndex,
    navigation_provenance: o.navigationProvenance ?? null,
    edition: o.edition,
    name: o.name,
    name_ar: o.nameAr,
    price: o.price,
    old_price: o.oldPrice,
    currency: o.currency,
    category_id: o.categoryId,
    category: o.category,
    image_url: o.imageUrl,
    source_url: o.sourceUrl,
    valid_from: o.validFrom,
    valid_to: o.validTo,
    detected_at: o.detectedAt,
    search_text: o.searchText,
    identity: o.identity ?? null,
    brand_slug: o.brandSlug ?? null,
    // NULL = the source's own price (D4D); 'vision' = the price fallback
    // (offers/priceFallback.js). A source-priced upsert writes NULL, so D4D
    // always takes the row back the moment it publishes a price.
    price_source: o.priceSource ?? null,
  };
}

export function rowToOffer(r) {
  return {
    id: r.id,
    store: r.store,
    region: r.region,
    source: r.source,
    offerId: r.offer_id,
    flyerRef: r.flyer_ref,
    pageRef: r.page_ref,
    brochureId: r.brochure_id ?? null,
    pageIndex: Number.isInteger(r.page_index) ? r.page_index : null,
    navigationProvenance: r.navigation_provenance ?? null,
    edition: r.edition,
    name: observedText(r.name),
    nameAr: observedText(r.name_ar),
    price: r.price,
    oldPrice: r.old_price,
    currency: r.currency,
    categoryId: r.category_id,
    category: r.category,
    imageUrl: r.image_url,
    // D4D URL is retained in D1 as ingestion provenance only. It is never
    // exposed as a browsing/navigation target; exact local navigation is the
    // brochureId + pageIndex pair above.
    sourceUrl: null,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    detectedAt: r.detected_at,
    identity: r.identity ?? null,
    brandSlug: r.brand_slug ?? null,
    priceSource: r.price_source ?? null,
    // searchText is intentionally NOT exposed on the read API (raw OCR noise);
    // it exists to be matched against, not displayed.
  };
}

// --- an unpriced product, as the brochure viewer shows it ------------------------
// A price_pending row -> the read-API offer shape (rowToOffer's), with NO price:
// `price` and `oldPrice` are null and `priceStatus` says why — 'pending' while
// the vision price fallback may still price it, 'unavailable' once it has
// rejected the item. The product itself is on the flyer either way, so its
// hotspot is tappable; only actions that need a real price are withheld.
//
// Every other field comes from the SAME buildOffer the priced path uses
// (names, ids, crop, dates), so the product looks identical before and after it
// is priced, and keeps the same id: when the fallback accepts a price, the
// normal offer row with that id simply takes its place in the viewer's join.
// The stand-in price only opens buildOffer's price gate and is discarded here.
export function unpricedOffer(pendingRow) {
  let raw;
  try {
    raw = JSON.parse(pendingRow.raw_json);
  } catch {
    return null;
  }
  const built = buildOffer({ ...raw, price: 1, wasPrice: null }, {
    store: pendingRow.store,
    region: pendingRow.region,
    source: pendingRow.source,
    detectedAt: pendingRow.detected_at,
  });
  if (!built) return null;
  const offer = rowToOffer(offerToRow(built));
  offer.price = null;
  offer.oldPrice = null;
  offer.priceSource = null;
  offer.priceStatus = pendingRow.status === 'rejected' ? 'unavailable' : 'pending';
  return offer;
}

// --- query-side relevance (shared by the /offers read API) ---------------------
// Word-boundary token matching with the bilingual synonym bridge, AND semantics:
// every query token must match the offer's NAME or OCR text at word level (whole
// word / word-start prefix for long tokens / long substring — see matching.js).
// Raw substring matching is gone: it made short Arabic stems match unrelated
// words ("بيض" eggs -> "بيضاء" white), the "irrelevant brochure offers" bug.
// Name-tier hits dominate so genuinely-named products outrank OCR-noise hits,
// and compound look-alikes ("milk chocolate") are demoted. Pure & unit-tested.
// --- the price fallback's queue (offers/priceFallback.js) ----------------------
// True when a source record carries no usable selling price (D4D has sent
// "0.000" for new flyers since 2026-09-22).
export function isUnpriced(raw) {
  const price = Number(raw && raw.price);
  return !Number.isFinite(price) || price <= 0;
}

// An unpriced source record -> a price_pending row, or null when it can never
// be read (no id, or no crop). The id is the offers id the record would get, so
// the fallback's accepted offer and a later D4D-priced one are the same row.
export function pricePendingRow(raw, { store, region, source, detectedAt }) {
  const offerId = String(raw?.offerId ?? '');
  if (!offerId || !raw.imageUrl) return null;
  return {
    id: `${store}:${region}:${source}:${offerId}`,
    store,
    region,
    source,
    offer_id: offerId,
    flyer_ref: raw.flyerRef != null ? String(raw.flyerRef) : null,
    image_url: raw.imageUrl,
    valid_to: isoDate(raw.validTo),
    raw_json: JSON.stringify(raw),
    detected_at: detectedAt || new Date().toISOString(),
  };
}

export function offerRelevance(offer, tokens, searchText) {
  if (!tokens.length) return 1;
  const name = canonicalMatchText(`${offer.name || ''} ${offer.nameAr || ''}`);
  const nameWords = new Set(name ? name.split(' ') : []);
  const hay = canonicalMatchText(searchText || '');
  const hayWords = new Set(hay ? hay.split(' ') : []);
  let score = 0;
  let nameMisses = 0;
  for (const tok of tokens) {
    const inName = bestVariantScore(tok, name, nameWords);
    const inText = bestVariantScore(tok, hay, hayWords);
    if (!inName && !inText) return 0; // AND: every token must match somewhere
    if (!inName) nameMisses += 1;
    // Name hits weigh 3× text-only hits (same spirit as before, tiered now).
    score += inName ? inName * 3 : inText;
  }
  const penalty = name ? compoundPenalty(name, tokens) : 1;
  return { score: score * penalty, nameMatch: nameMisses === 0 };
}

// The score floor a fully name-matched offer always clears, used by the read
// API to tier name-matched offers above text-only matches. A whole-word name
// hit scores 100×3 per token; the weakest name tier (long substring, 40×3)
// still beats the strongest text-only tier (100).
export function isNameMatch(rel) {
  return !!(rel && typeof rel === 'object' && rel.nameMatch);
}

export function relevanceScore(rel) {
  if (!rel) return 0;
  return typeof rel === 'object' ? rel.score : rel;
}
