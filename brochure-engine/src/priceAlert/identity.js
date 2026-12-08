// priceAlert/identity.js — "is this listing the watched product?" for Price
// Alert v5 (PRICE-ALERT.md §5). Pure.
//
// The rule primitives (conflict groups, flavours, assortments, barcodes, the
// two-vote judge) are carried from Value Watch v4, where they were measured
// on 2,505 live listings with 0 vetoes on the true ones. New in v5:
//   • the LISTING KEY — verdicts belong to the product a listing shows, so a
//     flyer re-render, a site move or 8 copies of one flyer tile reuse one
//     verdict (§5.1);
//   • rung 3 "other product" and rung 8 "agreement" (deterministic match);
//   • an assortment hold is asked too, and two noes reject it (junk such as
//     UNO card games leaves the pile); it is never a match.

import { normalizeText, parseSize, stripSizes } from '../matching.js';
import { resolveBrand } from '../lexicon/brands.js';
import { listingIdentityCandidate } from '../identity/listingCandidate.js';
import { SHOPPING_CATEGORIES, normalizeShoppingText } from '../lexicon/shopping.js';
import {
  basisOf, comparableItem, formatItem, listingText, readPackPhrase, readQuantity, sameItemSize, sizeText, valueOf,
} from './quantity.js';

export const PRICE_ALERT_VERSION = 'price-alert-v5';
export const MAX_QUERIES = 4;
export const JUDGE_BATCH = 20;
export const MAX_JUDGED_PER_SWEEP = 60;
export const JUDGE_MODEL = 'ministral-14b-2512';
// Other sizes (2026-12-08): Claude Opus 5.5 on the owner's PC; see pcJudge.js.

export const VERDICT = Object.freeze({
  MATCH: 'match',
  REJECT: 'reject',
  UNSURE: 'unsure',
  WAITING: 'waiting', // not decided yet (the judge did not answer): asked again
});

// Reason codes: the app translates them (i18n `pa.reason.*`). `reason_text`
// keeps the judge's own words for audit.
export const REASON = Object.freeze({
  OWNER_YES: 'owner_yes',
  OWNER_NO: 'owner_no',
  ANCHOR: 'anchor',
  NOTHING_IN_COMMON: 'nothing_in_common',
  OTHER_PRODUCT: 'other_product',
  OTHER_SIZE: 'other_size',
  BARCODE: 'barcode',
  BARCODE_REJECTED: 'barcode_rejected',
  BARCODE_SIBLING: 'barcode_sibling',
  OTHER_BRAND: 'other_brand',
  BUNDLE: 'bundle',
  CONFLICT: 'conflict',
  FLAVOUR: 'flavour',
  ASSORTMENT: 'assortment',
  SAME_TITLE: 'same_title',
  AGREEMENT: 'agreement',
  KEPT: 'kept',
  JUDGE_YES: 'judge_yes',
  JUDGE_NO: 'judge_no',
  JUDGE_UNSURE: 'judge_unsure',
  JUDGE_WAITING: 'judge_waiting',
});

// --- text helpers ---------------------------------------------------------------

// NFKC first: Panda writes "شوكوﻻتة" with the presentation-form ligature ﻻ.
const foldPhrase = (text) => ` ${String(text || '').normalize('NFKC').toLowerCase()
  .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim()} `;

const ARABIC = /[؀-ۿ]/u;
const LATIN = /[a-z]/i;
const scriptOf = (token) => (ARABIC.test(token) ? 'ar' : LATIN.test(token) ? 'la' : null);

export function nameKey(text) {
  return normalizeText(String(text || '')).slice(0, 80);
}

// --- the listing key (§5.1) -----------------------------------------------------

export function barcodesOf(listing) {
  return Array.isArray(listing?.barcodes)
    ? listing.barcodes.filter((b) => typeof b === 'string' && b.length >= 8)
    : [];
}

export function sharesBarcode(listing, keys) {
  if (!keys?.length) return false;
  return barcodesOf(listing).some((b) => keys.includes(b));
}

// The same maker's OTHER item (replay 2026-12-07: Panda's Goody light tuna
// 628101480042 against the watch's Goody Tenderina 628101480047). A listing
// whose own GTINs share the maker's part of a settled barcode (the first
// SIBLING_PREFIX digits, same length) and are not any settled or matched code.
// Stores file old and new codes, so this never rejects: it only stops a
// judge's "yes" at unsure, and the owner decides. Only for a watch on one
// item and a listing of one item: a multipack has a code of its own (sweep.js).
export const SIBLING_PREFIX = 9;
const GTIN = /^\d{12,14}$/;
export function siblingBarcode(listing, settled = [], allowed = new Set()) {
  const own = barcodesOf(listing).filter((b) => GTIN.test(b));
  const known = (settled || []).filter((b) => GTIN.test(b));
  if (!own.length || !known.length) return null;
  if (own.some((b) => known.includes(b) || allowed.has(b))) return null;
  for (const b of own) {
    const s = known.find((x) => x.length === b.length && x.slice(0, SIBLING_PREFIX) === b.slice(0, SIBLING_PREFIX));
    if (s) return { own: b, settled: s };
  }
  return null;
}

const itemKey = (q) => (q?.each ? `${q.each.value}${q.each.unit}x${q.pack || 1}` : 'nosize');

// source: 'online' | 'flyer' | 'minimart' | 'browser'.
export function listingKey(source, store, listing = {}) {
  const s = String(store || '').toLowerCase();
  if (source === 'flyer' || source === 'minimart') {
    const q = readQuantity(listing);
    const price = Number(listing.price);
    return `${source === 'flyer' ? 'fl' : 'mm'}:${s}:${nameKey(listingText(listing))}:${itemKey(q)}:${Number.isFinite(price) ? price.toFixed(2) : '-'}`;
  }
  if (source === 'browser') return `br:${s}:${listing.id}`;
  return `on:${s}:${listing.id}`;
}

// The key an owner verdict carried over from v4 uses (migration §12).
export const legacyKey = (store, listingId) => `id:${String(store || '').toLowerCase()}:${listingId}`;

// Rung 9's second key: the same store, the same title, the same item size.
export function carryKey(store, listing = {}) {
  const q = readQuantity(listing);
  return `${String(store || '').toLowerCase()}|${nameKey(listingText(listing))}|${q.each ? `${q.each.value}${q.each.unit}` : '-'}`;
}

// --- the reference --------------------------------------------------------------

function brandOf(listing = {}) {
  for (const value of [listing.brand, listing.brandEn]) {
    const resolved = resolveBrand(typeof value === 'string' ? value : null);
    if (resolved.brand_id) return resolved;
  }
  const candidate = listingIdentityCandidate({ name: listingText(listing) || listing.name || '' });
  if (candidate?.brand) {
    const resolved = resolveBrand(candidate.brand);
    if (resolved.brand_id) return resolved;
  }
  const raw = [listing.brand, listing.brandEn].find((v) => typeof v === 'string' && v.trim());
  return raw ? resolveBrand(raw) : null;
}

// Queries a store's search box understands (v4, measured 2026-11-03): the
// size-free name cut at the first clause, in the listing's OWN spelling.
export function shortQuery(text, maxWords = 6) {
  const head = String(text || '').split(/[،,|(\-–—:]/u)[0] || '';
  const left = new Map();
  for (const t of stripSizes(head).split(' ')) if (t) left.set(t, (left.get(t) || 0) + 1);
  const words = [];
  for (const raw of head.split(/\s+/)) {
    const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const parts = stripSizes(word).split(' ').filter(Boolean);
    if (!word || !parts.length || !parts.every((p) => left.get(p) > 0)) continue;
    for (const p of parts) left.set(p, left.get(p) - 1);
    if (!/^\d+$/.test(parts.join(''))) words.push(word);
  }
  return words.slice(0, maxWords).join(' ').slice(0, 80).trim();
}

const CATEGORY_BY_ARABIC = new Map();
for (const entry of SHOPPING_CATEGORIES) {
  const ar = normalizeShoppingText(entry.ar || '');
  if (ar && !ar.includes(' ') && !CATEGORY_BY_ARABIC.has(ar)) CATEGORY_BY_ARABIC.set(ar, [].concat(entry.en)[0]);
}
function englishNoun(name) {
  for (const word of shortQuery(name).split(' ')) {
    const en = CATEGORY_BY_ARABIC.get(normalizeShoppingText(word));
    if (en) return en;
  }
  return null;
}

// The name without what the ticks let go, in its own spelling: the brand's
// words (any brand will do) and the phrases of the variants that do not
// matter. A store's search then finds the other brands and variants too.
function nameFor(text, product, match) {
  if (!text) return text;
  const words = String(text).split(/\s+/).filter(Boolean);
  const drop = new Array(words.length).fill(false);
  if (!match.brand && product?.brand) {
    const own = brandTokens(product);
    words.forEach((w, i) => {
      const tokens = [...coreTokens(w)];
      if (tokens.length && tokens.every((t) => own.has(t))) drop[i] = true;
      else if (product.brand.id && tokens.length && resolveBrand(w).brand_id === product.brand.id) drop[i] = true;
    });
  }
  const folded = words.map((w) => foldPhrase(w).trim());
  for (const [group, values] of FOLDED_GROUPS) {
    if (!match.open.has(group)) continue;
    for (const [, phrases] of values) {
      for (const p of phrases) {
        const parts = p.trim().split(' ');
        for (let i = 0; i + parts.length <= folded.length; i += 1) {
          if (parts.every((x, k) => folded[i + k] === x)) for (let k = 0; k < parts.length; k += 1) drop[i + k] = true;
        }
      }
    }
  }
  return words.filter((_, i) => !drop[i]).join(' ');
}

// `product` + `match` (matchOf): search words for the ticks as set.
export function referenceQueries({ name, nameEn, brand, extra, typed, product = null, match = null } = {}) {
  const out = [];
  const add = (q) => {
    const text = String(q || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2) return;
    const key = normalizeText(text);
    if (!key || out.some((existing) => normalizeText(existing) === key)) return;
    out.push(text);
  };
  const ticks = match && product && (match.brand === false || match.open?.size) ? match : null;
  const own = (text) => (ticks ? nameFor(text, product, ticks) : text);
  add(extra);
  add(shortQuery(own(name)));
  const typedShort = shortQuery(typed);
  if (typedShort.split(' ').length >= 2 && !ticks) add(typedShort);
  add(shortQuery(own(nameEn)));
  if (ticks && ticks.brand === false) {
    // Any brand: the kind of product, in either language.
    add(shortQuery(own(name), 3));
    const noun = englishNoun(name);
    if (noun) add(noun);
  } else if (brand?.ar || brand?.en) {
    const arabic = ARABIC.test(name || '');
    const brandWord = arabic ? brand.ar || brand.en : brand.en || brand.ar;
    const family = listingIdentityCandidate({ name: name || nameEn || '' })?.family;
    const noun = shortQuery(name, 2).split(' ')
      .find((w) => ![brand.ar, brand.en].some((b) => b && normalizeText(b) === normalizeText(w)));
    add([brandWord, arabic ? noun : family || noun].filter(Boolean).join(' '));
    if (arabic && !nameEn && brand.en) add([brand.en, englishNoun(name)].filter(Boolean).join(' '));
  }
  return out.slice(0, MAX_QUERIES);
}

// The search words of a product as its ticks stand (a watch whose ticks
// change searches again with these).
export function queriesFor(product, { extra = null, typed = product?.typed ?? null } = {}) {
  return referenceQueries({
    name: product.name, nameEn: product.nameEn, brand: product.brand, extra, typed, product, match: matchOf(product),
  });
}

// The product a watch is about, from the listing the owner picked, and the
// owner's ticks (`match`, normalizeMatch). Compared per kg, litre or piece.
export function buildProduct({ listing = {}, provider = null, label = null, typed = null, extra = null, match = null } = {}) {
  const source = { ...listing };
  if (source.fullName) source.name = source.fullName;
  if (source.fullNameEn) source.nameEn = source.fullNameEn;
  if (!source.name) source.name = label || typed || '';
  const brand = brandOf(source);
  const q = readQuantity(source);
  const b = brand ? {
    id: brand.brand_id || null,
    ar: brand.display_ar || (ARABIC.test(brand.observed_brand || '') ? brand.observed_brand : null),
    en: brand.display_en || (LATIN.test(brand.observed_brand || '') ? brand.observed_brand : null),
  } : null;
  const product = {
    v: PRICE_ALERT_VERSION,
    name: String(source.name || '').slice(0, 200),
    nameEn: source.nameEn ? String(source.nameEn).slice(0, 200) : null,
    brand: b,
    store: provider || source.provider || source.store || null,
    source: source.source || 'online',
    listingId: source.id != null ? String(source.id) : null,
    item: q.each,
    basis: basisOf(q.each),
    pack: q.pack || 1,
    price: Number.isFinite(Number(source.price)) ? Number(source.price) : null,
    link: source.link || null,
    image: source.image || null,
    barcodes: barcodesOf(source).slice(0, 6),
    typed: typed ? String(typed).slice(0, 80) : null,
  };
  product.match = normalizeMatch(match, product);
  product.queries = queriesFor(product, { extra, typed });
  return product;
}

// --- verification helpers (v4) ----------------------------------------------------

const STOP = new Set([
  'من', 'في', 'مع', 'و', 'او', 'ب', 'ل', 'على', 'بال', 'لل', 'عبوه', 'حبه', 'قطعه',
  'with', 'and', 'the', 'of', 'in', 'for', 'a', 'an', 'pack', 'x',
].map(normalizeText));

export function coreTokens(text) {
  return new Set(
    normalizeText(stripSizes(String(text || '')))
      .split(' ')
      .map((w) => w.replace(/^(وال|ال)/, ''))
      .filter((w) => w.length >= 2 && !/^\d+$/.test(w) && !STOP.has(w)),
  );
}

function brandTokens(product) {
  const out = new Set();
  for (const b of [product.brand?.ar, product.brand?.en]) for (const t of coreTokens(b)) out.add(t);
  return out;
}

function referenceTokens(product) {
  const tokens = new Set([...coreTokens(product.name), ...coreTokens(product.nameEn)]);
  for (const t of brandTokens(product)) tokens.add(t);
  return tokens;
}

export function tokenOverlap(listing, product) {
  const ref = referenceTokens(product);
  const cand = coreTokens(`${listingText(listing)} ${listing.brand || ''}`);
  let n = 0;
  for (const t of cand) if (ref.has(t)) n += 1;
  return n;
}

const sizeFree = (text) => [...coreTokens(text)].sort().join(' ');

// --- conflicts (v4, + long-life synonyms) -------------------------------------------

const CONFLICT_GROUPS = Object.freeze({
  fat: {
    'full fat': ['كامل الدسم', 'full fat', 'full cream', 'whole milk'],
    'low fat': ['قليل الدسم', 'ق الدسم', 'low fat', 'semi skimmed'],
    skimmed: ['خالي الدسم', 'منزوع الدسم', 'skimmed', 'skim', 'fat free', 'non fat'],
  },
  freshness: {
    fresh: ['طازج', 'fresh'],
    'long-life': ['طويل الاجل', 'طويل الامد', 'long life', 'uht'],
  },
  dairy: {
    milk: ['حليب', 'milk'],
    laban: ['لبن', 'laban'],
    yogurt: ['زبادي', 'روب', 'yogurt', 'yoghurt'],
  },
  medium: {
    oil: ['زيت', 'oil'],
    'water / brine': ['بالماء', 'ماء وملح', 'الماء والملح', 'محلول ملحي', 'محلول مالح', 'brine', 'in water', 'spring water'],
  },
  oil: {
    sunflower: ['دوار الشمس', 'دوار شمس', 'sunflower'],
    olive: ['زيت الزيتون', 'زيت زيتون', 'olive oil'],
    corn: ['زيت الذره', 'زيت ذره', 'corn oil'],
    soy: ['صويا', 'soybean oil', 'soya'],
  },
  // Paper and wipes by use (2026-12-08). Counted per piece, napkins, wipes
  // and toilet rolls looked like a kitchen-roll deal, and the judge split on
  // every one. Bare words only: "للمطبخ" / "الطاولة" describe where a product
  // is used, not what it is.
  use: {
    kitchen: ['مطبخ', 'kitchen'],
    toilet: ['تواليت', 'حمام', 'toilet', 'bathroom', 'bath tissue'],
    facial: ['وجه', 'facial', 'face tissue', 'face tissues'],
    table: ['طاولة', 'سفرة', 'napkin', 'napkins', 'serviette', 'serviettes'],
    wet: ['مبلل', 'مبللة', 'wipes', 'wet wipe'],
  },
});
const FOLDED_GROUPS = Object.entries(CONFLICT_GROUPS).map(([group, values]) => [
  group, Object.entries(values).map(([value, phrases]) => [value, phrases.map(foldPhrase)]),
]);
const ALL_GROUP_PHRASES = FOLDED_GROUPS.flatMap(([, values]) => values.flatMap(([, phrases]) => phrases))
  .sort((a, b) => b.length - a.length);

function statedValues(folded, values) {
  return values.filter(([, phrases]) => phrases.some((p) => folded.includes(p))).map(([value]) => value);
}

// --- what must match: the owner's ticks (2026-12-08) ---------------------------------
// "the default is the value + the brand … full fat .. sub categories .. it
// should look for it then a tick if it does not matter .. the the size .. the
// value should be our priority". A watch compares the price per kg, litre or
// piece (quantity.js basisOf). By default the brand and every variant its name
// states must match, and the size need not; each is a tick the owner may turn.
// `product.match` = { brand, size, open: [group, …] }: `open` lists the
// variant groups that do not matter. A watch without `match`: all must match.

// The groups a tick may open: variants of one product. The kind of product
// (milk / laban / yogurt; kitchen / toilet paper) always matters.
export const VARIANT_GROUPS = Object.freeze(['fat', 'freshness', 'medium', 'oil']);

// The variants the product's own name states: [{ group, value }].
export function statedVariants(product) {
  const refText = foldPhrase([product?.name, product?.nameEn].filter(Boolean).join(' · '));
  const out = [];
  for (const [group, values] of FOLDED_GROUPS) {
    if (!VARIANT_GROUPS.includes(group)) continue;
    const stated = statedValues(refText, values);
    if (stated.length === 1) out.push({ group, value: stated[0] });
  }
  return out;
}

// The ticks, made whole: a group opens only when the name states it. The
// brand tick holds for a product whose brand is not known too (the judge
// reads the brand from the titles then).
export function normalizeMatch(raw, product) {
  const groups = new Set(statedVariants(product).map((v) => v.group));
  const open = Array.isArray(raw?.open) ? [...new Set(raw.open.filter((g) => groups.has(g)))] : [];
  return { brand: raw?.brand !== false, size: raw?.size === true, open };
}

// What the rules ask: { brand, open: Set }.
export function matchOf(product) {
  const m = product?.match;
  return { brand: m ? m.brand !== false : true, open: new Set(Array.isArray(m?.open) ? m.open : []) };
}

const FLAVOURS = Object.freeze({
  lemon: ['ليمون', 'lemon'], lime: ['لايم', 'lime'], pepper: ['فلفل', 'pepper'],
  chili: ['حار', 'شطه', 'هالبينو', 'chili', 'chilli', 'spicy', 'jalapeno', 'hot'],
  garlic: ['ثوم', 'garlic'], strawberry: ['فراوله', 'strawberry'],
  chocolate: ['شوكولاته', 'شوكولا', 'كاكاو', 'chocolate', 'choco', 'cocoa'],
  banana: ['موز', 'banana'], vanilla: ['فانيليا', 'vanilla'], mango: ['مانجو', 'mango'],
  dates: ['تمر', 'dates'], cherry: ['كرز', 'cherry'], orange: ['برتقال', 'orange'],
  mint: ['نعناع', 'mint'], tomato: ['طماطم', 'tomato'], herbs: ['اعشاب', 'herbs'],
  smoked: ['مدخن', 'smoked'], curry: ['كاري', 'curry'], bbq: ['باربكيو', 'bbq', 'barbecue'],
  saffron: ['زعفران', 'saffron'], cardamom: ['هيل', 'cardamom'], honey: ['عسل', 'honey'],
  coffee: ['قهوه', 'coffee'], caramel: ['كراميل', 'caramel'],
});
const wordPattern = (w) => new RegExp(String.raw`\s(?:[وف]?[بلك]?(?:ال)?)` + foldPhrase(w).trim() + String.raw`(?=\s)`, 'u');
const FLAVOUR_WORDS = Object.entries(FLAVOURS).map(([flavour, words]) => [flavour, words.map(wordPattern)]);
const FLAVOUR_HINTS = [
  'ليمون', 'لايم', 'فلفل', 'حار', 'شط', 'هالبين', 'هالابين', 'جلابين', 'ثوم', 'فراول', 'شوك', 'فانيل',
  'مانج', 'تمر', 'كرز', 'برتقال', 'نعناع', 'طماطم', 'اعشاب', 'مدخن', 'كاري', 'باربكيو', 'زعفران', 'هيل',
  'عسل', 'قهو', 'كرامي', 'كارمي', 'محشي', 'نكهه', 'طعم', 'صلص', 'موز', 'بارد', 'توت', 'فواكه', 'تفاح',
  'عنب', 'اناناس', 'خوخ', 'رمان', 'flavo', 'lemon', 'lime', 'pepper', 'chil', 'spic', 'jalap', 'hot',
  'garlic', 'strawb', 'choc', 'cocoa', 'banana', 'vanil', 'mango', 'date', 'cherr', 'orange', 'mint',
  'tomat', 'herb', 'smok', 'curry', 'bbq', 'barbe', 'saffron', 'cardam', 'honey', 'coffee', 'caram',
  'stuff', 'sauce', 'taste', 'cool', 'fruit', 'berry', 'apple', 'grape', 'pineapple', 'peach',
].map((hint) => foldPhrase(hint).trim());
const FLAVOUR_TYPES = [
  'تونه', 'تونا', 'tuna', 'سردين', 'sardine', 'sardines', 'حليب', 'milk', 'لبن', 'laban', 'زبادي', 'روب',
  'yogurt', 'yoghurt', 'جبن', 'جبنه', 'cheese', 'لبنه', 'labneh',
].map(wordPattern);
const flavoursIn = (folded) => FLAVOUR_WORDS.filter(([, words]) => words.some((w) => w.test(folded))).map(([f]) => f);

function listingBrand(listing) {
  for (const value of [listing.brand, listing.brandEn]) {
    const resolved = resolveBrand(typeof value === 'string' ? value : null);
    if (resolved.brand_id) return resolved;
  }
  const candidate = listingIdentityCandidate({ name: listingText(listing) || '' });
  if (candidate?.brand) {
    const resolved = resolveBrand(candidate.brand);
    if (resolved.brand_id) return resolved;
  }
  return null;
}

// The listing names the watched brand itself: in its brand field or its
// title, in any spelling the lexicon knows. A product without a brand is
// named by anything. Questions need it (§7.5): asked about a listing that
// names no brand, the owner could only guess, as the judge did (2026-12-07,
// "same brand, kitchen wipes" for an Amazon title that names none).
export function namesBrand(listing, product) {
  if (!matchOf(product).brand) return true; // any brand will do
  const tokens = brandTokens(product);
  if (!product.brand?.id && !tokens.size) return true;
  const own = listingBrand(listing);
  if (own && product.brand?.id && own.brand_id === product.brand.id) return true;
  const said = coreTokens(`${listingText(listing)} ${listing.brand || ''} ${listing.brandEn || ''}`);
  for (const t of tokens) if (said.has(t)) return true;
  return false;
}

// What the text itself proves is another product: { code, detail } or null.
export function conflictWith(listing, product) {
  const refText = foldPhrase([product.name, product.nameEn].filter(Boolean).join(' · '));
  const text = foldPhrase(listingText(listing));
  const match = matchOf(product);
  if (match.brand && product.brand?.id) {
    const brand = listingBrand(listing);
    if (brand && brand.brand_id !== product.brand.id) {
      const refNamed = [product.brand.ar, product.brand.en].filter(Boolean).some((n) => text.includes(foldPhrase(n)));
      const candNamed = [brand.display_ar, brand.display_en, brand.canonical_brand].filter(Boolean)
        .some((n) => refText.includes(foldPhrase(n)));
      if (!refNamed && !candNamed) {
        return { code: REASON.OTHER_BRAND, detail: `${brand.canonical_brand} ≠ ${product.brand.en || product.brand.ar}` };
      }
    }
  } else if (match.brand && !product.brand) {
    // A reference naming no brand the engine can read (Nature Land on Amazon,
    // "زبدة الفول السوداني من ناتشر لاند"): a listing naming a brand the
    // lexicon knows that the reference does not name, in any spelling one
    // letter apart (جودي / قودي), is another brand. Dry run 2026-12-08: the
    // judge called Goody, Maggi and Rana "same brand" for Nature Land
    // references. A reference whose store names a brand the lexicon does not
    // know ("بيرين" for Berain, "الترادو" for Garnier) is left to the judge:
    // that would split barcode twins (6 of 1,060).
    const brand = listingBrand(listing);
    if (brand?.brand_id) {
      const names = [brand.display_ar, brand.display_en, brand.canonical_brand].filter(Boolean);
      const refTokens = [...coreTokens([product.name, product.nameEn].filter(Boolean).join(' '))];
      const named = names.some((n) => refText.includes(foldPhrase(n)))
        || names.some((n) => [...coreTokens(n)].some((t) => t.length >= 3 && refTokens.some((r) => near(t, r))));
      if (!named) {
        return { code: REASON.OTHER_BRAND, detail: `${brand.canonical_brand} ≠ ${product.brand?.en || product.brand?.ar || 'the watched brand'}` };
      }
    }
  }
  const bundled = [listing.name, listing.nameEn, listing.fullName, listing.fullNameEn].some((field) => {
    const parts = typeof field === 'string' ? field.split(/\s[&+]\s/) : [];
    return parts.length >= 2 && parts.filter((part) => parseSize(part, '')?.unit).length >= 2;
  });
  if (bundled) return { code: REASON.BUNDLE, detail: 'a bundle with another product' };
  for (const [group, values] of FOLDED_GROUPS) {
    if (match.open.has(group)) continue;
    const ref = statedValues(refText, values);
    const own = statedValues(text, values);
    if (ref.length === 1 && own.length === 1 && ref[0] !== own[0]) {
      return { code: REASON.CONFLICT, detail: `${group}: ${own[0]} ≠ ${ref[0]}` };
    }
  }
  if (FLAVOUR_TYPES.some((word) => word.test(refText)) && !FLAVOUR_HINTS.some((hint) => refText.includes(hint))) {
    const flavours = flavoursIn(text);
    if (flavours.length) return { code: REASON.FLAVOUR, detail: `flavour: ${flavours.join(', ')} (the watched one is plain)` };
  }
  return null;
}

// --- assortments (v4) ---------------------------------------------------------------

const ASSORTMENT_WORDS = [
  'assorted', 'assortment', 'selected', 'all types', 'all flavours', 'all flavors', 'various', 'varieties',
  'variety pack', 'combo', 'or', 'متنوع', 'متنوعه', 'منوع', 'منوعه', 'تشكيله', 'اصناف', 'مختاره', 'بانواعها',
  'بانواعه', 'جميع الانواع', 'كل الانواع', 'او',
].map((word) => [word, wordPattern(word)]);
const CHOICE_SLASH = /\p{L}\s*\/\s*\p{L}/u;

function assortmentWord(texts) {
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    const folded = foldPhrase(text);
    for (const [word, pattern] of ASSORTMENT_WORDS) if (pattern.test(folded)) return word;
    if (CHOICE_SLASH.test(text.normalize('NFKC'))) return '/';
  }
  return null;
}

export function assortmentOf(listing, product) {
  if (assortmentWord([product.name, product.nameEn])) return null;
  return assortmentWord([listing.name, listing.nameEn, listing.fullName, listing.fullNameEn]);
}

// --- rung 3: another product sharing only the brand ---------------------------------

const PACK_WORDS = new Set([
  'حبات', 'حبه', 'حبة', 'عبوه', 'عبوات', 'متعدده', 'متعددة', 'كرتون', 'كرتونه', 'علب', 'علبه', 'قطع', 'قطعه',
  'pack', 'packs', 'multi', 'multipack', 'carton', 'cans', 'can', 'pcs', 'pieces', 'piece', 'bottles', 'bottle',
  'ltr', 'liter', 'litre', 'ml', 'gm', 'kg',
  // Generic category words name no variant ("بيبسي مشروب غازي" is Pepsi).
  'مشروب', 'غازي', 'soft', 'drink', 'carbonated',
].map((w) => normalizeText(w).replace(/^(وال|ال)/, '')));

function productTokens(text, brands) {
  // Group phrases out first ("دوار الشمس", "long life"), then brands and pack words.
  let folded = foldPhrase(text);
  for (const phrase of ALL_GROUP_PHRASES) folded = folded.split(phrase).join(' ');
  const out = new Set();
  for (const t of coreTokens(folded)) if (!brands.has(t) && !PACK_WORDS.has(t)) out.add(t);
  return out;
}

// Arabic clitics off ("بالمانجو" → "مانجو"), then one letter of tolerance
// ("تونة"/"تونا", "علكة"/"علك"): rung 3 may only fire when NOTHING is close.
const bare = (t) => t.replace(/^(?:[وف]?[بلك]?ال|[وف][بلك]?|[بلك])(?=\p{L}{3})/u, '');
function near(a, b) {
  const x = bare(a); const y = bare(b);
  if (x === y) return true;
  if (Math.min(x.length, y.length) < 3 || Math.abs(x.length - y.length) > 1) return false;
  let i = 0; let j = 0; let edits = 0;
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) { i += 1; j += 1; continue; }
    edits += 1;
    if (edits > 1) return false;
    if (x.length > y.length) i += 1; else if (y.length > x.length) j += 1; else { i += 1; j += 1; }
  }
  return edits + (x.length - i) + (y.length - j) <= 1;
}

// Another size of the watched product still says what the product is: one
// of its words (not a brand's, not a pack word) in a script both titles
// speak. For a watch on any brand, whose other sizes go to the judge: it
// keeps out other products in other sizes (Puck triangles for Puck
// mozzarella, Goody vine leaves for Goody tuna), on which the judge split in
// the dry run of 2026-12-08. true | false | null (no script in common).
export function sharesProductWord(listing, product) {
  const brands = brandTokens(product);
  const b = listingBrand(listing);
  for (const n of [b?.display_ar, b?.display_en, listing.brand]) for (const t of coreTokens(n)) brands.add(t);
  const own = productTokens(listingText(listing), brands);
  const ref = productTokens([product.name, product.nameEn].filter(Boolean).join(' · '), brands);
  let common = false;
  for (const script of ['ar', 'la']) {
    const mine = [...own].filter((t) => scriptOf(t) === script);
    const theirs = [...ref].filter((t) => scriptOf(t) === script);
    if (!mine.length || !theirs.length) continue;
    common = true;
    if (mine.some((t) => theirs.some((r) => near(t, r)))) return true;
  }
  return common ? false : null;
}

export function otherProduct(listing, product) {
  const brands = brandTokens(product);
  const b = listingBrand(listing);
  for (const n of [b?.display_ar, b?.display_en, listing.brand]) for (const t of coreTokens(n)) brands.add(t);
  const strip = (set) => new Set([...set].filter((t) => !brands.has(t) && !PACK_WORDS.has(t)));
  const own = strip(coreTokens(listingText(listing)));
  const ref = strip(new Set([...coreTokens(product.name), ...coreTokens(product.nameEn)]));
  for (const t of own) for (const r of ref) if (near(t, r)) return false;
  // Judge only a script both sides speak, and only a title with something to
  // say: Tamimi's one-word "علبة" for Pepsi cans is left to the judge.
  for (const script of ['ar', 'la']) {
    const mine = [...own].filter((t) => scriptOf(t) === script);
    const theirs = [...ref].filter((t) => scriptOf(t) === script);
    if (mine.length >= 3 && theirs.length >= 1) return true;
  }
  return false;
}

// --- rung 8: agreement ----------------------------------------------------------------

export function agreement(listing, product, quantity = readQuantity(listing)) {
  // Agreement is the same brand saying the same thing: a watch on any brand
  // leaves every listing to the judge.
  const match = matchOf(product);
  if (!product.brand?.id || !match.brand) return false;
  const brand = listingBrand(listing);
  if (!brand || brand.brand_id !== product.brand.id) return false;
  if (comparableItem(quantity.each, product) !== true || quantity.packs.length !== 1) return false;
  const phrase = readPackPhrase(`${listingText(listing)} ${sizeText(listing)}`);
  if (quantity.pack === 1 && phrase && !phrase.strong) return false;
  const refText = foldPhrase([product.name, product.nameEn].filter(Boolean).join(' · '));
  const text = foldPhrase(listingText(listing));
  for (const [group, values] of FOLDED_GROUPS) {
    if (match.open.has(group)) continue;
    const a = statedValues(refText, values).sort().join('|');
    const b = statedValues(text, values).sort().join('|');
    if (a !== b) return false;
  }
  if (flavoursIn(refText).sort().join('|') !== flavoursIn(text).sort().join('|')) return false;
  const brands = brandTokens(product);
  for (const n of [brand.display_ar, brand.display_en, listing.brand]) for (const t of coreTokens(n)) brands.add(t);
  const own = productTokens(listingText(listing), brands);
  const ref = productTokens([product.name, product.nameEn].filter(Boolean).join(' · '), brands);
  // Nothing the listing says beyond the reference …
  for (const t of own) if (!ref.has(t)) return false;
  // … and nothing distinctive the reference says is missing in a script the
  // listing speaks (a line name such as "تندرينا" must be there).
  const scripts = new Set([...coreTokens(listingText(listing))].map(scriptOf).filter(Boolean));
  for (const t of ref) if (scripts.has(scriptOf(t)) && !own.has(t)) return false;
  return true;
}

// --- the ladder (§5.2) ----------------------------------------------------------------

export function isAnchor(listing, product, store) {
  return Boolean(product?.store && product.listingId != null &&
    String(store || listing?.provider || '') === String(product.store) &&
    String(listing?.id) === String(product.listingId));
}

const decided = (verdict, by, reason, detail = null) => ({ verdict, by, reason, detail });

// What an earlier decision read (the judge's item count and item size) goes
// with the kept verdict, so a round values the listing as the index pass did.
// The count still only counts when the listing's own text writes it.
const carriedOf = (row) => ({
  items: Number.isFinite(Number(row?.pack)) && Number(row.pack) >= 1 ? Number(row.pack) : null,
  item: row?.itemValue > 0 && row?.itemUnit ? { value: row.itemValue, unit: row.itemUnit } : null,
});

// Rungs 1–8 and 9. Returns a verdict, or { verdict: null, assortment } when
// the judge must decide. `kept` = { byKey: Map(key → row), byCarry: Map(carryKey → row) }
// of earlier decisions; `barcodes` = { match: [...], reject: [...] } from
// SETTLED identities only (the reference, the anchor, the owner).
export function ruleVerdict(entry, product, { kept = null, barcodes = null } = {}) {
  const { listing, store, key } = entry;
  const owner = kept?.owner?.get(key) || kept?.owner?.get(legacyKey(store, listing.id))
    || kept?.ownerByCarry?.get(carryKey(store, listing));
  if (owner) return { ...decided(owner.verdict, 'owner', owner.verdict === VERDICT.MATCH ? REASON.OWNER_YES : REASON.OWNER_NO), carried: carriedOf(owner) };
  if (isAnchor(listing, product, store)) return decided(VERDICT.MATCH, 'anchor', REASON.ANCHOR);
  const q = readQuantity(listing);
  // A size of another kind (grams against litres) or, with the size ticked,
  // another size is refused here; other sizes are settled below the title rules.
  if (comparableItem(q.each, product) === false) {
    return decided(VERDICT.REJECT, 'rules', REASON.OTHER_SIZE, `${formatItem(q.each)} ≠ ${formatItem(product.item)}`);
  }
  if (sharesBarcode(listing, barcodes?.match)) return decided(VERDICT.MATCH, 'barcode', REASON.BARCODE);
  if (sharesBarcode(listing, barcodes?.reject)) return decided(VERDICT.REJECT, 'barcode', REASON.BARCODE_REJECTED);
  if (tokenOverlap(listing, product) === 0) return decided(VERDICT.REJECT, 'rules', REASON.NOTHING_IN_COMMON);
  if (otherProduct(listing, product)) return decided(VERDICT.REJECT, 'rules', REASON.OTHER_PRODUCT);
  const clash = conflictWith(listing, product);
  if (clash) return decided(VERDICT.REJECT, 'rules', clash.code, clash.detail);
  const assortment = assortmentOf(listing, product);
  if (!assortment) {
    const refKeys = [product.name, product.nameEn].filter(Boolean).map(sizeFree);
    const candKeys = [listing.name, listing.nameEn, listing.fullName, listing.fullNameEn].filter(Boolean).map(sizeFree);
    const phrase = readPackPhrase(`${listingText(listing)} ${sizeText(listing)}`);
    const packOpen = q.pack === 1 && phrase && !phrase.strong;
    const sameSize = comparableItem(q.each, product) === true;
    if (sameSize && !packOpen && q.packs.length === 1 && candKeys.some((k) => k && refKeys.includes(k))) {
      return decided(VERDICT.MATCH, 'rules', REASON.SAME_TITLE);
    }
    if (agreement(listing, product, q)) return decided(VERDICT.MATCH, 'agree', REASON.AGREEMENT);
  }
  // Another size, compared by its value per kg, litre or piece (2026-12-08).
  // Once it names a word of the product beyond the brand it goes to the
  // judge for other sizes (`otherSize`; pcJudge.js: Claude Opus 5.5 on the
  // owner's PC), a stronger model than the one for the watched size: asked
  // about other sizes, ministral-14b called
  // other brands and other products "the same" (dry run 2026-12-08: almost
  // every such yes was wrong). A sweep with no such judge leaves it to the
  // rules above with the brand ticked ("another title"), and to the judge
  // with any brand.
  const otherSize = sameItemSize(q.each, product.item) === false;
  if (otherSize && sharesProductWord(listing, product) === false) {
    return decided(VERDICT.REJECT, 'rules', REASON.OTHER_PRODUCT, `another size (${formatItem(q.each)}) naming none of the product's words`);
  }
  const prior = kept?.byKey?.get(key) || kept?.byCarry?.get(carryKey(store, listing));
  if (prior && [VERDICT.MATCH, VERDICT.REJECT, VERDICT.UNSURE].includes(prior.verdict) && prior.verdictBy === 'judge') {
    // An assortment is never a match, whatever was kept.
    const verdict = assortment && prior.verdict === VERDICT.MATCH ? VERDICT.UNSURE : prior.verdict;
    return { ...decided(verdict, 'judge', REASON.KEPT, prior.reasonText || null), carried: carriedOf(prior) };
  }
  return otherSize ? { verdict: null, assortment, otherSize: true } : { verdict: null, assortment };
}

// What a sweep with no judge for other sizes makes of one (the rules alone,
// 2026-12-08): with the brand ticked another title stays out; with any brand
// the judge for the watched size decides the kind of product.
export function withoutOtherSizeJudge(listing, product) {
  if (!matchOf(product).brand) return null;
  return decided(VERDICT.REJECT, 'rules', REASON.OTHER_SIZE, `${formatItem(readQuantity(listing).each)} ≠ ${formatItem(product.item)}, another title`);
}

// --- the judge (v4 prompt, unchanged: 0 false on the benchmark) ------------------------

const JUDGE_SYSTEM = [
  'You check product identity for a grocery price watch in Saudi Arabia.',
  'The shopper watches ONE product and compares the price PER ITEM across stores, in any pack size.',
  'For each candidate answer: is it the same product as the reference — same brand, same product line, same type, same variant?',
  'Size and pack count are checked by code, not by you. A single item, a 4-pack, a 12-pack and a carton of 40 of the same product are all "yes". Never answer "no" or "unsure" because of a size, a size range or a pack count.',
  'Rules:',
  '- Brand: Arabic and English spellings of one brand are one brand (قودي = جودي = Goody). When the title names no brand, the store brand field is the brand. Another brand is "no".',
  '- Line: when the reference names a product line (Tendrina / تندرينا), a candidate naming another line is "no"; one naming no line is "unsure".',
  '- Type: milk (حليب) ≠ laban (لبن) ≠ yogurt (زبادي); tuna ≠ sardines.',
  '- Variant: full fat ≠ low fat ≠ skimmed; fresh ≠ long-life; regular ≠ diet / zero; flavours; sunflower oil ≠ olive oil ≠ brine; flakes ≠ chunks. A title that names no flavour, diet or zero is the regular product. A store title that leaves out a word the reference has (long-life, in sunflower oil) is still "yes" when nothing it says contradicts the reference.',
  'Examples (reference → candidate → answer):',
  '- "المراعي لبن كامل الدسم 2 لتر" → "المراعي لبن كامل الدسم عبوة 4×2 لتر" → yes (same laban, another pack)',
  '- "الربيع عصير مانجو 1 لتر" → "Mango Juice [store brand field: Al Rabie]" → yes (brand from the field)',
  '- "المراعي لبن كامل الدسم 2 لتر" → "المراعي لبن قليل الدسم 2 لتر" → no (low fat)',
  '- "سفن أب علب 6*330مل" → "علبة [store brand field: سفن أب] [store size field: 24 x 330-355 مل]" → yes (the regular 7Up can)',
  '- "سفن أب علب 6*330مل" → "دايت علبة [store brand field: سفن أب]" → no (diet)',
  '- "عافية تونة تندر بايت بزيت دوار الشمس 185 جم" → "عافية تونة قطعة واحدة بزيت دوار الشمس 185 جم" → no (another line)',
  '- "عافية تونة تندر بايت بزيت دوار الشمس 185 جم" → "عافية تونة بزيت دوار الشمس 185 جم" → unsure (no line named)',
  '- "نادك زبادي طازج كامل الدسم 1كغم" → "الصافي زبادي طازج كامل الدسم 1كغم" → no (another brand)',
  'If you cannot tell, answer "unsure" — never guess "yes".',
  '"items": the number of separately packaged items sold together (a pack of 6 tins = 6); null if not stated. "itemSize": the size of ONE item as written; null if not stated.',
  'Reply with compact JSON on one line, nothing else: {"results":[{"i":<n>,"same":"yes"|"no"|"unsure","items":<n|null>,"itemSize":"<text|null>","why":"<at most 6 words>"}]}',
].join('\n');

// The judge's instructions for a watch's ticks. All on (the default): the
// prompt above, word for word (the benchmark's). Any brand, or a variant
// that does not matter: those rules and the examples that rest on them give
// way to a line saying so.
const VARIANT_WORDS = Object.freeze({
  fat: 'full fat / low fat / skimmed',
  freshness: 'fresh / long-life',
  medium: 'in oil / in water or brine',
  oil: 'sunflower / olive / corn / soy oil',
});
const LINE_RULE = JUDGE_SYSTEM.split('\n').find((l) => l.startsWith('- Line:'));
const BRAND_RULE = JUDGE_SYSTEM.split('\n').find((l) => l.startsWith('- Brand:'));
const VARIANT_RULE = JUDGE_SYSTEM.split('\n').find((l) => l.startsWith('- Variant:'));
const ASK_LINE = JUDGE_SYSTEM.split('\n').find((l) => l.startsWith('For each candidate answer:'));

export function judgeSystemFor(product) {
  const match = matchOf(product);
  const open = VARIANT_GROUPS.filter((g) => match.open.has(g));
  if (match.brand && !open.length) return JUDGE_SYSTEM;
  const lines = [];
  for (const line of JUDGE_SYSTEM.split('\n')) {
    if (!match.brand && line === ASK_LINE) {
      lines.push('For each candidate answer: is it the same kind of product as the reference — same type, same variant? This shopper compares EVERY brand.');
    } else if (!match.brand && line === BRAND_RULE) {
      lines.push('- Brand: any brand is fine, a store brand too. Never answer "no" or "unsure" because of the brand or the product line.');
    } else if (!match.brand && line === LINE_RULE) {
      continue;
    } else if (!match.brand && /→ (no \(another (brand|line)\)|unsure \(no line named\))$/.test(line)) {
      continue;
    } else if (open.length && line === VARIANT_RULE) {
      lines.push(line);
      lines.push(`- Not checked for this shopper (never a reason for "no" or "unsure"): ${open.map((g) => VARIANT_WORDS[g]).join('; ')}.`);
    } else if (open.includes('fat') && /→ no \((low fat|skimmed|full fat)\)$/.test(line)) {
      continue;
    } else {
      lines.push(line);
    }
  }
  return lines.join('\n');
}

function describeListing(listing) {
  const name = listing.fullName || listing.name;
  const nameEn = listing.fullNameEn || listing.nameEn;
  const bits = [String(name || '').slice(0, 220)];
  if (nameEn && nameEn !== name) bits.push(`(EN: ${String(nameEn).slice(0, 160)})`);
  if (listing.brand) bits.push(`[store brand field: ${String(listing.brand).slice(0, 40)}]`);
  const size = sizeText(listing);
  if (size) bits.push(`[store size field: ${String(size).slice(0, 40)}]`);
  const q = readQuantity(listing);
  if (q.each) bits.push(`[read as: ${q.pack > 1 && q.packSource === 'text' ? `${q.pack} × ` : ''}${formatItem(q.each)}]`);
  return bits.join(' ');
}

export function withoutPackCount(title) {
  return String(title || '')
    .replace(/\(?\s*\bpack\s+of\s+\d+\s*\)?/giu, ' ')
    .replace(/\b\d+\s*-?\s*(?:pack|pcs|pieces|count|cans|bottles)\b/giu, ' ')
    .replace(/(^|\s)\d+\s*(?:حبات|حبة|حبه|علب|علبة|عبوات|قطع)(?=\s|$)/gu, ' ')
    .replace(/(^|[^\d.,])\d+\s*[x×*]\s*(?=\d)/gu, '$1')
    .replace(/(\d\s*(?:ml|l|g|kg|ltr|liter|litre|مل|لتر|ل|جم|غ|غرام|جرام|كغ|كجم)(?!\p{L}))\s*[x×*]\s*\d+(?![\d.,\p{L}])/giu, '$1')
    .replace(/\s*\(\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Both judges get this request; only the model differs. A prompt telling the
// judge for other sizes that any size is the same product was measured and
// dropped (2026-12-08): one of its two votes then called six cheap jars of
// another brand the watched peanut butter (benchmarks/price-alert-value-2026-12-08).
export function buildJudgeRequest(product, candidates, { model = JUDGE_MODEL } = {}) {
  const anyBrand = !matchOf(product).brand;
  const ref = [
    `Reference product: ${withoutPackCount(product.name).slice(0, 220)}`,
    product.nameEn ? `English title: ${withoutPackCount(product.nameEn).slice(0, 160)}` : null,
    product.brand && !anyBrand ? `Brand: ${[product.brand.en, product.brand.ar].filter(Boolean).join(' / ')}` : null,
    anyBrand ? 'Brand: any' : null,
    `Size per item: ${formatItem(product.item) || 'not stated'}`,
  ].filter(Boolean).join('\n');
  const list = candidates.map((c, index) => `${index + 1}. [${c.store}] ${describeListing(c.listing)}`).join('\n');
  return {
    model,
    temperature: 0,
    response_format: { type: 'json_object' },
    max_tokens: 120 + candidates.length * 80,
    messages: [
      { role: 'system', content: judgeSystemFor(product) },
      { role: 'user', content: `${ref}\n\nCandidates:\n${list}` },
    ],
  };
}

function parsedItemSize(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const p = parseSize(text, '');
  return p?.unit && p.unit !== 'pcs' && p.each ? { value: p.each, unit: p.unit } : null;
}

function salvageJudgeReply(raw) {
  const text = String(raw || '');
  const read = (body) => { try { return JSON.parse(body); } catch { return null; } };
  const results = [...text.matchAll(/\{[^{}]*"i"\s*:\s*\d+[^{}]*\}/g)].map((m) => read(m[0])).filter(Boolean);
  return results.length ? { results } : null;
}

// Reply → one answer per candidate (1-based in the prompt). Missing or
// malformed is null (asked again), never a match.
export function parseJudgeReply(raw, count) {
  let parsed = null;
  try {
    const match = /\{[\s\S]*\}/.exec(String(raw || ''));
    parsed = JSON.parse(match ? match[0] : raw);
  } catch {
    parsed = salvageJudgeReply(raw);
  }
  const byIndex = new Map();
  for (const r of Array.isArray(parsed?.results) ? parsed.results : []) {
    const i = Number(r?.i);
    if (!Number.isInteger(i) || i < 1 || i > count || byIndex.has(i)) continue;
    const same = String(r.same ?? '').toLowerCase();
    byIndex.set(i, {
      same: same === 'yes' || r.same === true ? 'yes' : same === 'no' || r.same === false ? 'no' : 'unsure',
      items: Number.isInteger(Number(r.items)) && Number(r.items) >= 1 ? Number(r.items) : null,
      item: parsedItemSize(r.itemSize),
      why: String(r.why || '').slice(0, 80),
    });
  }
  return { results: Array.from({ length: count }, (_, k) => byIndex.get(k + 1) || null) };
}

// Two votes: a match needs both yeses; a yes against anything else is unsure
// (kept, never re-asked).
export function combineVotes(a, b) {
  if (!a || !b) return null;
  if (a.same === b.same) {
    if (a.same !== 'yes') return a;
    return {
      ...a,
      items: a.items === b.items ? a.items : null,
      item: a.item && b.item && sameItemSize(a.item, b.item) === true ? a.item : null,
    };
  }
  if (a.same === 'yes' || b.same === 'yes') {
    return { same: 'unsure', items: null, item: null, why: `checks disagree: ${[a, b].map((v) => v.why || v.same).join(' / ')}`.slice(0, 120) };
  }
  return a.same === 'no' ? a : b;
}

// Whether a judge's yes holds for an item of this size. With a basis, any
// size of the same measure the store itself states (`own`) is compared per
// kg, litre or piece; a size only the judge read must be the watched one,
// unless the brand does not matter. The size ticked: the watched size.
export function judgeSizeOk(item, product, { own = null } = {}) {
  if (product?.basis && !matchOf(product).brand) return comparableItem(item, product) !== false;
  if (product?.basis && own) return comparableItem(own, product) !== false;
  return sameItemSize(item, product?.item) !== false;
}

// Words that name another form of a product (2026-12-08). Replaying the first
// index after the migration, Qwen (the first judge for other sizes measured)
// called Puck mozzarella slices the watched Puck mozzarella and two Amazon
// "Tenderina sandwich tuna" titles the Tenderina in sunflower oil, while the
// same listings at other stores got two noes. Kept for any judge: a yes for
// another size whose title says one of these and the watched name does not
// stops at unsure, and the owner decides.
const FORM_STEMS = Object.freeze({
  slices: ['شرائح', 'شرايح', 'شريحه', 'slice'],
  sandwich: ['ساندوتش', 'ساندويتش', 'ساندويش', 'سندويتش', 'سندويش', 'سندوتش', 'sandwich'],
});
const FOLDED_FORMS = Object.entries(FORM_STEMS).map(([form, stems]) => [form, stems.map((s) => foldPhrase(s).trim())]);

export function otherForm(listing, product) {
  const words = (text) => foldPhrase(text).trim().split(' ').filter(Boolean);
  const own = words(listingText(listing));
  const ref = words([product?.name, product?.nameEn].filter(Boolean).join(' '));
  for (const [form, stems] of FOLDED_FORMS) {
    const says = (tokens) => tokens.some((t) => stems.some((s) => t.includes(s)));
    if (says(own) && !says(ref)) return form;
  }
  return null;
}

// The combined answer, held to the rules: an assortment is never a match; a
// size the listing or the judge states that contradicts the watched one
// rejects; another size in another form (`otherForm`) stops at unsure.
export function judgedVerdict(listing, product, answer, { assortment = null, otherSize = false } = {}) {
  if (!answer) return { verdict: VERDICT.WAITING, by: null, reason: REASON.JUDGE_WAITING };
  if (answer.same === 'no') return { verdict: VERDICT.REJECT, by: 'judge', reason: REASON.JUDGE_NO, detail: answer.why || null };
  if (answer.same === 'unsure' || assortment) {
    return {
      verdict: VERDICT.UNSURE, by: 'judge',
      reason: assortment ? REASON.ASSORTMENT : REASON.JUDGE_UNSURE,
      detail: assortment ? `"${assortment}"${answer.why ? ` · ${answer.why}` : ''}` : answer.why || null,
    };
  }
  const q = readQuantity(listing, { aiItems: answer.items });
  const item = q.each || answer.item;
  if (!judgeSizeOk(item, product, { own: q.each })) {
    return { verdict: VERDICT.REJECT, by: 'judge', reason: REASON.OTHER_SIZE, detail: `${formatItem(item)} ≠ ${formatItem(product.item)}` };
  }
  const form = otherSize ? otherForm(listing, product) : null;
  if (form) {
    return { verdict: VERDICT.UNSURE, by: 'judge', reason: REASON.JUDGE_UNSURE, detail: `${form}, which the watched name does not say${answer.why ? ` · ${answer.why}` : ''}` };
  }
  return { verdict: VERDICT.MATCH, by: 'judge', reason: REASON.JUDGE_YES, detail: answer.why || null, aiItems: answer.items, aiItem: answer.item };
}

export { valueOf };
