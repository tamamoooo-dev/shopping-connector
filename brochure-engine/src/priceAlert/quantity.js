// priceAlert/quantity.js — the ONE reader of item size, pack count and price
// per item for Price Alert v5 (PRICE-ALERT.md §6). Pure.
//
// Carried from Value Watch v4 (measured on 2,505 live listings): size per item
// is identity, pack count never is; a piece word ("6 قطع") needs corroboration
// before it multiplies; Panda's "1x4 لتر" beside a "1 لتر" field is four
// cartons. New in v5:
//   • nested packs multiply ("2 × (4x1Ltr)" = 8 items), and Arabic duals
//     ("عبوة من قطعتين") count 2;
//   • two DIFFERENT pack counts stated by one listing are a contradiction:
//     the value is refused, never guessed (the readings are kept so a
//     possible deal can still be asked about);
//   • the value divides by every item received ("buy 2 get 1": 3 items);
//   • a plausibility guard against the watch's other values.

import { parseSize } from '../matching.js';
import { effectivePurchasePrice, purchaseTerms } from '../priceWatch.js';

export const ITEM_SIZE_TOLERANCE = 0.06;
// §6.1: a value above HIGH × baseline is a pack the text did not state; one
// below LOW × baseline is never alerted on (it may become a question).
export const PLAUSIBLE_HIGH = 1.8;
export const PLAUSIBLE_LOW = 0.55;
export const PLAUSIBLE_MIN_PEERS = 3;

const round4 = (n) => Math.round(n * 10000) / 10000;

// Light normalization that keeps the multiplication signs parseSize ignores
// after normalizeText strips punctuation.
export function packText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    // Arabic duals are a count of two: "عبوة من قطعتين" = a pack of 2.
    .replace(/(?:^|\s)(?:قطعتين|قطعتان|حبتين|حبتان|عبوتين|عبوتان|علبتين|علبتان|كرتونتين|كرتونين)(?=\s|$|[)،,])/gu, ' 2 قطع')
    .replace(/\s+/g, ' ');
}

// An explicit multipack phrase parseSize does not read. Returned as a
// CANDIDATE count: "20 قطعة" can be the nuggets inside one box, so a weak
// phrase needs corroboration before it multiplies.
const PACK_PHRASES = [
  { re: /(?:عبوه|عبوات|علبه|كرتونه|كرتون|باكيت|باك|pack|box|case)\s*(?:من|of)\s*(\d{1,3})(?!\s*(?:g|gm|kg|ml|l|غ|جم|غرام|جرام|كجم|كغ|مل|لتر))/u, strong: true, of: true },
  { re: /(\d{1,3})\s*-?\s*(?:pack|packs|pk|cans|bottles|tins|cartons|علب|علبه|عبوات|عبوه|زجاجات|زجاجه|قوارير|كراتين)(?![\p{L}])/u, strong: true },
  // "4's", "8s/": a count, as Lulu and Nesto print it.
  { re: /(?:^|[\s(])(\d{1,3})\s*['’]\s*s(?![\p{L}\d])|(?:^|[\s(])(\d{1,3})s(?=[\s/)]|$)/u, strong: true },
  { re: /(\d{1,3})\s*(?:حبه|حبات|pcs|pc|pieces|piece|قطع|قطعه|count|ct)(?![\p{L}])/u, strong: false },
];

// Capsules, pods, tea bags and sachets (2026-12-10): a box is sold by its
// WHOLE weight with the number inside it beside the weight — "10 كبسولات، 57
// جم", "(55جم) 10 كبسولات", "كبسولات … 10×53جرام", "10 capsules, 57 g". When
// W cannot be one of them (above the most one holds) but W/N can, W is the
// box: ONE item of W grams, never N × W (live: a 53 g box of ten valued at 68
// a kg instead of 683, two false alerts). Anything else keeps its count: a
// number of pieces or packs ("53 جرام، 12 قطعة" on Amazon is twelve boxes),
// "12 × 1 L" milk and "6 × 185 g" tuna name no capsule, and "10 × 5.7 g"
// states the capsule itself. Reading one box where there were several can
// only hide a deal (and plausibility refuses it), never fake one.
const BOX_KINDS = [
  // Dolce Gusto milk capsules hold up to ~17 g, Nespresso 5–6 g.
  { words: 'كبسولات|كبسوله|كبسول|capsules|capsule|caps|pods|pod|بودز|k-?cups?', max: 20 },
  { words: 'tea ?bags?|teabags|اكياس شاي|كيس شاي|فتلات|فتله', max: 10 },
  // Bare "كيس" counts tea bags only in a tea title ("شاي 100 كيس 200 جم").
  { words: 'اكياس|كيس|bags', max: 10, needs: /شاي|(?<![\p{L}])tea(?![\p{L}])/u },
  // 3-in-1 sticks hold ~20 g, hot chocolate sachets up to ~40 g.
  { words: 'sachets|sachet|sticks|stick|اظرف|ظروف|ظرف|اعواد', max: 50 },
];
const BOX_UNIT_MIN = 1; // no capsule, tea bag or sachet holds under a gram
const GRAMS = String.raw`(\d+(?:\.\d+)?)\s*(kg|kgs|كجم|كيلو|كغ|g|gm|gr|grm|gram|grams|جم|جرام|غرام|غ)(?![\p{L}])`;
const toGrams = (n, unit) => Number(n) * (/^(?:kg|kgs|كجم|كيلو|كغ)$/.test(unit) ? 1000 : 1);

// The number of capsules (pods, tea bags, sachets) in ONE box of `each`
// grams, or null when the listing is not such a box. `text` is packText'ed.
export function capsuleBox(text, each) {
  if (each?.unit !== 'g' || !(each.value > 0)) return null;
  const hay = packText(text).replace(/,(?=\d)/g, '.');
  const fits = (n, kind) => Number.isInteger(n) && n >= 2 && n <= 500 && each.value > kind.max
    && each.value / n >= BOX_UNIT_MIN && each.value / n <= kind.max;
  const named = BOX_KINDS.filter((k) => (!k.needs || k.needs.test(hay))
    && new RegExp(`(?:^|[^\\p{L}])(?:بال|وال|لل|ال|ب|و)?(?:${k.words})(?![\\p{L}])`, 'u').test(hay));
  if (!named.length) return null;
  for (const kind of named) {
    // "10 كبسولات", "100 tea bags", "20 sachets": the count names the kind.
    const re = new RegExp(`(?:^|[^\\d.])(\\d{1,3})\\s*(?:${kind.words})(?![\\p{L}])`, 'gu');
    for (const m of hay.matchAll(re)) if (fits(Number(m[1]), kind)) return { count: Number(m[1]) };
  }
  // "10×53جرام", "53 g x 10" in a title that names the kind.
  const forms = [
    { re: new RegExp(String.raw`(?:^|[^\d.])(\d{1,3})\s*[x×*]\s*${GRAMS}`, 'gu'), n: 1, w: 2, u: 3 },
    { re: new RegExp(String.raw`${GRAMS}\s*[x×*]\s*(\d{1,3})(?![\d.])`, 'gu'), n: 3, w: 1, u: 2 },
  ];
  for (const f of forms) {
    for (const m of hay.matchAll(f.re)) {
      const n = Number(m[f.n]);
      if (Math.abs(toGrams(m[f.w], m[f.u]) - each.value) > 0.01) continue;
      if (named.some((kind) => fits(n, kind))) return { count: n };
    }
  }
  return null;
}

export function readPackPhrase(text) {
  const hay = packText(text);
  for (const { re, strong, of } of PACK_PHRASES) {
    const m = re.exec(hay);
    if (!m) continue;
    const n = Number(m[1] ?? m[2]);
    if (Number.isInteger(n) && n >= 2 && n <= 200) return { count: n, strong, of: Boolean(of) };
  }
  return null;
}

export function listingText(listing = {}) {
  return [listing.name, listing.nameEn, listing.fullName, listing.fullNameEn]
    .filter((v) => typeof v === 'string' && v.trim()).join(' · ');
}

export function sizeText(listing = {}) {
  const size = listing.size;
  if (typeof size === 'string') return size;
  if (size && typeof size === 'object' && size.value && size.unit) {
    return `${listing.count > 1 ? `${listing.count} x ` : ''}${size.value} ${size.unit}`;
  }
  return '';
}

// A store size field that names ONE item ("1 لتر", "170 جرام"), or null.
function singleSize(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const p = parseSize(text, '');
  if (!(p?.unit && p.unit !== 'pcs' && p.each) || Math.round(p.pack || 1) !== 1) return null;
  return { value: Math.round(p.each * 1000) / 1000, unit: p.unit };
}

export function sameItemSize(a, b, tolerance = ITEM_SIZE_TOLERANCE) {
  if (!a || !b || !a.unit || !b.unit) return null; // unknown: neither same nor different
  if (a.unit !== b.unit) return false;
  const hi = Math.max(a.value, b.value);
  if (!(hi > 0)) return null;
  return (hi - Math.min(a.value, b.value)) / hi <= tolerance;
}

// What a watch compares on (the owner, 2026-12-08: "1000 g for 30 sr is
// better than 800 at 28 .. the value of the product not the size"): the price
// of one kilogram, one litre or one piece, whatever size each listing sells.
// A watch made before that compared one item of its own size: no basis.
export function basisOf(item) {
  if (item?.unit === 'g' || item?.unit === 'ml') return { value: 1000, unit: item.unit };
  if (item?.unit === 'pcs') return { value: 1, unit: 'pcs' };
  return null;
}

// Whether a listing's item can be valued against the watched product: the
// same kind of measure for a watch per kg, litre or piece; the same size for
// a watch per item, or one whose owner ticked "same size only"
// (product.match.size). true | false | null (not known).
export function comparableItem(item, product) {
  if (product?.basis && product.match?.size !== true) return item?.unit ? item.unit === product.basis.unit : null;
  return sameItemSize(item, product?.item);
}

// The watched product's own value (the listing it was made from), per kg,
// litre or piece, or per item for a watch without a basis.
export function referenceValue(product) {
  const price = Number(product?.price);
  if (!(Number.isFinite(price) && price > 0 && product?.pack > 0)) return null;
  const per = price / product.pack;
  const b = product.basis;
  if (!b) return round4(per);
  return product.item?.value > 0 && product.item.unit === b.unit ? round4((per * b.value) / product.item.value) : null;
}

// A stored row's value again from what it stores (price, items, item size):
// a row not seen this sweep keeps what an older reading wrote, except a
// capsule box an older reading counted as that many boxes (capsuleBox).
export function rowValue(row, product) {
  const b = product?.basis;
  if (!b || !(row?.price > 0) || !(row.pack > 0) || !(row.itemValue > 0) || row.itemUnit !== b.unit) return null;
  const box = capsuleBox(`${row.name || ''} ${row.sizeText || ''}`, { value: row.itemValue, unit: row.itemUnit });
  const pack = box && row.pack === box.count ? 1 : row.pack;
  return round4((row.price / pack) * (b.value / row.itemValue));
}

export function formatItem(item) {
  if (!item) return null;
  if (item.unit === 'ml') return item.value >= 1000 ? `${+(item.value / 1000).toFixed(3)} L` : `${item.value} ml`;
  if (item.unit === 'g') return item.value >= 1000 ? `${+(item.value / 1000).toFixed(3)} kg` : `${item.value} g`;
  if (item.unit === 'pcs') return `${item.value} pc`;
  return `${item.value} ${item.unit}`;
}

// "A x B unit" in a title, read against a known per-item size.
const UNIT_ALIAS = { 'ل': 'لتر', 'لت': 'لتر' };
function multipliedCount(text, item) {
  const re = /(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)\s*([\p{L}]+)/gu;
  const hay = packText(text).replace(/,/g, '.');
  for (const m of hay.matchAll(re)) {
    const unit = UNIT_ALIAS[m[3]] || m[3];
    for (const [count, value] of [[m[2], m[1]], [m[1], m[2]]]) {
      const n = Number(count);
      if (!(Number.isInteger(n) && n >= 2 && n <= 200)) continue;
      if (sameItemSize(singleSize(`${value} ${unit}`), item) === true) return n;
    }
  }
  return null;
}

// "18 x 330-355 مل" is read as its smaller size — narrow ranges only.
function collapseRange(text) {
  return String(text || '').replace(/(\d+(?:[.,]\d+)?)\s*[-–]\s*(\d+(?:[.,]\d+)?)(?=\s*[\p{L}])/gu, (m, a, b) => {
    const lo = Number(a.replace(',', '.'));
    const hi = Number(b.replace(',', '.'));
    return lo > 0 && hi > lo && hi <= lo * 1.2 ? a : m;
  });
}

// "2 × (4x1Ltr)", "12 × (1L)": an outer count around a bracketed size.
const NESTED = /^\s*(\d{1,3})\s*[x×*]\s*\((.+)\)\s*$/u;

// The size of one item and the number of items, as the listing's own text
// states them. `aiItems` (the judge's count) only corroborates a number the
// text already writes. Returns { each, pack, packSource, packs } where
// `packs` lists every distinct pack count the listing states (length > 1 =
// a contradiction the caller must refuse).
export function readQuantity(listing = {}, { aiItems = null } = {}) {
  const rawSize = sizeText(listing);
  const nested = NESTED.exec(packText(rawSize));
  if (nested) {
    const outer = Number(nested[1]);
    // The bracket alone: the title may describe one inner pack ("4's").
    const inner = readQuantity({ size: nested[2] }, { aiItems: null });
    if (inner.each && outer >= 1 && outer <= 200) {
      const pack = outer * inner.pack;
      // A title count that is neither the inner pack nor the total is a
      // second statement of the pack: a contradiction.
      const titled = titlePack(listing);
      const agrees = titled == null || titled === inner.pack || titled === pack;
      return { each: inner.each, pack, packSource: 'text', packs: agrees ? [pack] : [pack, titled] };
    }
  }
  const text = collapseRange(listingText(listing));
  const size = collapseRange(rawSize);
  let parsed = null;
  for (const raw of [listing.name, listing.fullName, listing.nameEn, listing.fullNameEn]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const p = parseSize(collapseRange(raw), size);
    if (p?.unit && p.unit !== 'pcs' && p.each) { parsed = p; break; }
  }
  if (!parsed) parsed = parseSize(text, size);
  const measured = parsed?.unit && parsed.unit !== 'pcs' && parsed.each ? parsed : null;
  let each = measured ? { value: Math.round(measured.each * 1000) / 1000, unit: measured.unit } : null;
  let pack = measured ? Math.max(1, Math.round(measured.pack || 1)) : 1;
  let packSource = measured && pack > 1 ? 'text' : 'single';
  const field = singleSize(size);
  if (field && (pack === 1 || (each && sameItemSize(each, field) === false))) {
    const count = multipliedCount(text, field);
    if (count) { each = field; pack = count; packSource = 'text'; }
  }
  // A box of capsules (capsuleBox): its count is what ONE box holds, from the
  // text, a piece word or the judge alike; any other count is still a pack.
  const box = capsuleBox(`${text} ${size}`, each);
  if (box && (pack === box.count || pack === 1)) { pack = 1; packSource = 'text'; }
  let phrase = readPackPhrase(`${text} ${size}`);
  if (box && phrase?.count === box.count) phrase = null;
  const written = (n) => new RegExp(`(^|[^0-9])${n}([^0-9]|$)`).test(packText(`${text} ${size}`));
  let ai = Number.isInteger(Number(aiItems)) && Number(aiItems) >= 1 ? Number(aiItems) : null;
  if (box && ai === box.count) ai = null;
  const packs = new Set();
  if (pack === 1 && phrase && !phrase.strong && each?.unit === 'ml' && volumeCount(`${text} ${size}`, phrase.count)) {
    // "4 حبات 1 لتر", "6 pcs x 200 ml": a count written beside a VOLUME is a
    // pack (no liquid comes as pieces inside one litre). Weights stay weak:
    // "20 قطعة 400 غ" is one box of nuggets.
    pack = phrase.count; packSource = 'text';
  } else if (pack === 1 && phrase) {
    if (phrase.strong && (ai == null || ai === phrase.count)) { pack = phrase.count; packSource = 'text'; }
    else if (ai === phrase.count) { pack = phrase.count; packSource = 'text+ai'; }
  } else if (pack === 1 && ai && ai > 1 && ai <= 200 && written(ai)) {
    pack = ai; packSource = 'ai';
  } else if (pack > 1 && phrase?.strong && phrase.count !== pack) {
    // "4 × 1 L (Pack of 2)" / "(عبوة من قطعتين)": Amazon sells two of the
    // 4-packs, so the container multiplies. Any other second count ("1L x12
    // … 4's") is a contradiction, refused by the caller.
    if (phrase.of && phrase.count * pack <= 400) pack *= phrase.count;
    else packs.add(phrase.count);
  }
  if (!each && parsed?.unit === 'pcs' && parsed.src === 'count' && parsed.pack > 1) {
    return { each: { value: 1, unit: 'pcs' }, pack: parsed.pack, packSource: 'text', packs: [parsed.pack] };
  }
  packs.add(pack);
  return { each, pack, packSource, packs: [...packs] };
}

// A count word right beside a volume, either order: "4 حبات 1 لتر",
// "1 لتر × 4 حبات", "6 pcs x 200ml".
const COUNT_WORD = String.raw`(?:حبه|حبات|pcs|pc|pieces|piece|قطع|قطعه)`;
const VOLUME = String.raw`\d+(?:[.,]\d+)?\s*(?:مل|ملي|ملل|لتر|ل|ml|l|ltr|liter|litre|lt)(?![\p{L}])`;
function volumeCount(text, count) {
  const hay = packText(text);
  const before = new RegExp(String.raw`(?:^|[^\d.,])${count}\s*${COUNT_WORD}\s*[x×*]?\s*${VOLUME}`, 'u');
  const after = new RegExp(String.raw`${VOLUME}\s*[x×*]?\s*${count}\s*${COUNT_WORD}(?![\p{L}])`, 'u');
  return before.test(hay) || after.test(hay);
}

// The pack count the TITLE alone states (null when it states none).
function titlePack(listing) {
  const title = listingText(listing);
  if (!title) return null;
  const q = readQuantity({ name: title }, {});
  if (q.packSource === 'text' && q.pack > 1) return q.pack;
  return null;
}

// The pack count a listing states beyond doubt, or null.
export function statedPack(listing = {}) {
  const q = readQuantity(listing);
  if (!q.each || q.packs.length > 1) return null;
  if (q.packSource === 'text') return q.pack;
  return readPackPhrase(`${listingText(listing)} ${sizeText(listing)}`) ? null : 1;
}

// The price per kg, litre or piece (a watch with a basis), else per item of
// the watched size.
//   { purchasePrice, pack, items, item, value, sizeVerified, note, values }
// `value` is null when it cannot be stated honestly; `note` says why:
//   'no_price' | 'other_size' | 'no_size' | 'pack_conflict'.
// `values` = the value under every pack reading (a contradiction keeps both so
// a possible deal can be ASKED about, never alerted).
export function valueOf(listing, reference, { aiItems = null, aiItem = null } = {}) {
  const purchasePrice = effectivePurchasePrice(listing);
  if (purchasePrice == null) return { value: null, note: 'no_price' };
  const terms = purchaseTerms(listing);
  const q = readQuantity(listing, { aiItems });
  const item = q.each || aiItem || null;
  const basis = reference?.basis || null;
  const same = comparableItem(item, reference);
  if (same === false) return { purchasePrice, item, pack: q.pack, value: null, note: 'other_size' };
  // Per kg, litre or piece: by the listing's own size. Per item: scaled to the
  // watched size when it is within 6% of it.
  const scale = basis ? (same ? basis.value / item.value : 1)
    : same && item.value !== reference.item.value ? reference.item.value / item.value : 1;
  const per = (pack) => round4((purchasePrice / (pack * Math.max(1, terms.received))) * scale);
  const values = q.packs.map(per);
  const verified = same === true || (!basis && !reference?.item && !item);
  const base = {
    purchasePrice, pack: q.pack, items: q.pack * Math.max(1, terms.received), packSource: q.packSource,
    item, sizeVerified: verified, values,
  };
  if (q.packs.length > 1) return { ...base, value: null, note: 'pack_conflict' };
  if (!verified) return { ...base, value: null, note: 'no_size' };
  return { ...base, value: per(q.pack), note: null };
}

// §6.1. `peers` = the values of this watch's other matched listings (the
// reference's own value included). 'ok' | 'high' | 'low' | null (too few peers).
export function plausibility(value, peers = []) {
  const list = peers.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!(value > 0) || list.length < PLAUSIBLE_MIN_PEERS) return null;
  const mid = list.length >> 1;
  const median = list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
  if (value > median * PLAUSIBLE_HIGH) return 'high';
  if (value < median * PLAUSIBLE_LOW) return 'low';
  return 'ok';
}
