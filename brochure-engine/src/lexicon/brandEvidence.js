// lexicon/brandEvidence.js — whose product is it when the reader misspelt the
// brand?
//
// An offer names its brand up to three times, each read separately:
//   · the flyer's own text, stamped at ingest (offers.brand_slug);
//   · the English brand the picture reader typed;
//   · the Arabic name the picture reader typed.
// brands.js knows exact spellings only, so one wrong letter in the typed field
// ("Langanese") made the brand unknown even when the other two said Langnese,
// and the offer left the brand's page and its count (2026-12-25: Othaim's
// honey, the cheapest per kilo of three).
//
// Two of the three must agree, and one of the two is always the typed field:
// it has to be NEARLY the brand's name. How nearly depends on who else says
// so. Measured on the 2,492 live offers with one unknown typed brand and the
// 1,961 of October; no single sign is enough on its own:
//   · flyer text alone: 60 of 88 were another company (Wow on cabbage);
//   · spelling alone: Al Arabi oil is two letters from Almarai;
//   · flyer text + a short near name: Battal tea is not Al Batal crisps, nor
//     Doves perfume Dove. Their Arabic says so, hence the longer minimum.
//
// FAILURE MODE (the project rule, unchanged): "no brand", never "wrong brand".

import { BRAND_BY_ID, BRAND_LEXICON, normalizeBrandKey } from './brands.js';
import { arabicSpellsBrand } from './productTitle.js';
import { normalizeText } from '../matching.js';

const isLatin = (s) => /[a-z]/.test(s);

// Real companies whose name is one letter from another brand's, and whose
// Arabic is the same word: printers are not towels, cat food is not chocolate.
const OWN_NAME = new Set(['canon', 'kitekat']);

// A name as letters only, whole and without its article: alsharqia, sharqia.
function spellings(name) {
  const words = (normalizeBrandKey(name) || '').split(' ').filter(Boolean);
  const whole = words.join('');
  if (words.length > 1 && ['al', 'el', 'ال'].includes(words[0])) words.shift();
  return [whole, words.join('').replace(/^(?:al(?=[a-z]{4})|ال(?=[ء-ي]{3}))/u, '')];
}

// Letters to add, drop, change or swap with a neighbour; Infinity past `max`.
function lettersApart(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return Infinity;
  let before = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    before = last;
    last = row;
  }
  return last[b.length] <= max ? last[b.length] : Infinity;
}

// "C.Garden", "C.G." and "HW" for California Garden and Home Way.
function abbreviates(name, alias) {
  const short = (normalizeBrandKey(name) || '').split(' ').filter(Boolean);
  const full = (normalizeBrandKey(alias) || '').split(' ').filter(Boolean);
  if (full.length < 2) return false;
  if (short.length === 1) return short[0] === full.map((w) => w[0]).join('');
  return short.length === full.length && short.every((w, i) => full[i].startsWith(w));
}

// Is `read` this brand's name with at most `allowed(length)` letters wrong?
function nearly(read, id, allowed) {
  const typed = spellings(read);
  return BRAND_BY_ID.get(id).aliases.some((alias) => spellings(alias).some((known, form) => {
    const length = Math.min(typed[form].length, known.length);
    if (length < 2 || isLatin(typed[form]) !== isLatin(known)) return false;
    return lettersApart(typed[form], known, allowed(length)) <= allowed(length);
  }));
}

// Every brand whose Arabic name stands in the text as whole words.
const ARABIC_NAMES = BRAND_LEXICON.flatMap((brand) => brand.aliases
  .filter((alias) => /\p{Script=Arabic}/u.test(alias))
  .map((alias) => ({ id: brand.id, name: ` ${normalizeText(alias)} ` })))
  .filter(({ name }) => name.trim());
function brandsSpeltIn(nameAr) {
  const text = ` ${normalizeText(nameAr)} `;
  return [...new Set(ARABIC_NAMES.filter(({ name }) => text.includes(name)).map(({ id }) => id))];
}

// Letters that may be wrong, by the length of the name (-1: it may not agree).
const ALL_THREE = (length) => (length >= 6 ? 3 : length === 5 ? 2 : 1);
const WITH_FLYER = (length) => (length >= 7 ? 1 : -1);
const WITH_ARABIC = (length) => (length >= 6 ? 1 : -1);

// The lexicon entry of the brand meant, or null. `read` is a typed brand that
// resolveBrand() does not know, `flyerBrand` the ingest slug if there is one.
export function confirmedBrand({ read, nameAr = null, flyerBrand = null } = {}) {
  if (!normalizeBrandKey(read) || OWN_NAME.has(spellings(read)[0])) return null;
  if (BRAND_BY_ID.has(flyerBrand)) {
    const arabic = !!nameAr && arabicSpellsBrand(nameAr, flyerBrand);
    if (nearly(read, flyerBrand, arabic ? ALL_THREE : WITH_FLYER)
      || (arabic && BRAND_BY_ID.get(flyerBrand).aliases.some((alias) => abbreviates(read, alias)))) return BRAND_BY_ID.get(flyerBrand);
  }
  const meant = nameAr ? brandsSpeltIn(nameAr).filter((id) => nearly(read, id, WITH_ARABIC)) : [];
  return meant.length === 1 ? BRAND_BY_ID.get(meant[0]) : null;
}
