// browse/freshOrFrozen.js — is this product sold fresh, or frozen?
//
// The owner, 2026-12-25: "in browser the fresh are mixed with frozen .. fix all
// mistakes you found there". That day 61 of the 199 cards under Chicken &
// Poultry were frozen goods, five butcher's burgers stood under Frozen Meat,
// and a few counter goods and chilled packs under Frozen.
//
// Two causes. The stores' own category is careless about it: 36 times in
// December a store filed one chicken product as fresh in one flyer and as frozen
// in another. And the check on top of it (mapping.js refineAisle) read the
// product's NAME only, where frozen food does not say so: "Seara Tender Chicken
// Breast" has a blue "مجمد Frozen" badge on its tile, and both the picture
// reader's notes and the store's own text had caught it.
//
// So the question is answered once, here, from everything known about the
// offer, when it is read (knowledge/classification.js), and the answer is saved
// with it. Each rule stands on what the flyers showed: "pictures" below are the
// 199 cards of that day, looked at one by one; "December" the 7,949 offers read
// from the 8th to the 25th. Where the evidence is silent, or speaks both ways,
// the product stays where the store filed it.

import { normalizeText } from '../matching.js';
import { resolveBrand } from '../lexicon/brands.js';
import { FRESH_TO_FROZEN, PROCESSED_MARK_TERMS, SAYS_THAWED } from './mapping.js';

// Only these have a fresh counter of their own. A store's frozen fruit and
// vegetables are not returned: nothing on a tile tells a bag from a crate. For
// the two exceptions see FROZEN_VEG below.
const FROZEN_TO_FRESH = { 'frozen-poultry': 'chicken-poultry', 'frozen-meat': 'meat', 'frozen-fish': 'fish' };
const FRESH_COUNTERS = new Set(Object.values(FROZEN_TO_FRESH));

// --- what the tile says ----------------------------------------------------------
// The word itself, with the misreadings seen on real tiles ("frazen", "frzn",
// "frozent", "freeen"). Pictures: 42 of the 42 cards that say it were frozen,
// and not one said it in its name.
const SAYS_FROZEN = /fr[aeiou]?z[aeiou]?n|freeen|مجمد/i;
// A chilled pack says so (Entaj: "Chilled 0°C to 4°C"). Pictures: 27 of 27 fresh.
const SAYS_CHILLED = /\bchill?ed\b|مبرد/i;
// "Fresh" proves something in the NAME only (pictures: 80 of 80). On frozen packs
// it is a boast: "freshly frozen", "resealable to keep fresh", "مجمدة وهي طازجة".
// An English name that says it overrules a store's "frozen" too, 26 times of 26
// since July: Carrefour's Haboor ("100% fresh local"), Al Wafa's fresh duck,
// Astra's fresh quail. The Arabic one does not: "سمك طازج زينج" was a frozen Zing.
// Nor does the meat inside: "breaded nuggets! made from FRESH Saudi chicken".
const FRESH_WORD = /\bfresh\b|طازج|butcher|بوتشر/i;
const MADE_FROM = /\bmade (?:from|with|of)\b.*|مصنوع\S* من.*/i;
const saysFresh = (name) => FRESH_WORD.test(name.replace(MADE_FROM, ''));
const TILE_SAYS_FRESH = /\bfresh chicken\b|دجاج طازج/i; // Sadia's and Al Bashayer's chilled lines

// A price per kilo (or per bunch) and no brand: weighed at a counter, not taken
// from a freezer.
const PER_KILO = /(?:^|[ (/])(?:per ?kg|per kilo|per bunch|للكيلو|بالكيلو|للحزمه|kg كيلو|كيلو kg|kilo الكيلو|الكيلو kilo|kilo كيلو|كيلو kilo)(?=[ )]|$)|\/ ?kg\b|\(kg\)/i;
const SMOKED = /smoked|مدخن/i; // sold packed, and filed both ways by the stores

// --- what the product is ------------------------------------------------------------
// Houses that sell chicken frozen and nothing else, unless the name says fresh
// (Sadia's chilled line always does). December: 1,888 of their 1,978 chicken
// cards were filed or badged frozen; of the 90 silent ones, 14 are among the
// pictures and all 14 were frozen. Their fish is frozen too, 97 of 97, and so
// is that of the last two.
const FROZEN_HOUSES = new Set(['sadia', 'seara', 'doux', 'dari', 'americana', 'alkabeer', 'royal', 'herfy',
  'sunbulah', 'siniora', 'wafrah', 'archive-mayda', 'archive-chillberry', 'archive-haley', 'archive-osoul',
  'archive-albashayer', 'archive-bashayer', 'archive-kudu', 'archive-alalia', 'archive-perdix', 'archive-urussa',
  'archive-asmak', 'archive-siblou']);
// The same houses as the tile spells them, for a brand the reader left out, two
// brands on one tile, or a spelling the brand list does not know.
const FROZEN_HOUSE_NAMES = ['sadia', 'seara', 'doux', 'dari', 'americana', 'al kabeer', 'alkabeer', 'al kabir', 'royal',
  'herfy', 'sunbulah', 'siniora', 'wafra', 'wafrah', 'mayda', 'maida', 'chill berry', 'chillberry', 'chill bery',
  'haley', 'osoul', 'osool', 'al bashayer', 'albashayer', 'bashayer', 'kudu', 'al alia', 'd pollo',
  'perdix', 'urussa', 'eva', 'alzaeem', 'waseel', 'asmak', 'siblou', 'miza', 'arabian fisheries'];
// Houses with a fresh counter. Their marinated, shawarma and mandi packs are
// chilled (the Al Watania pack prints CHILLED), though Carrefour, Lulu and Al
// Jazera file the same packs both ways. All 11 filed frozen in December were
// looked at: see-through chilled packs, every one.
const FRESH_HOUSES = new Set(['tanmiah', 'alwatania', 'radwa', 'addoha', 'fakieh', 'archive-entaj', 'archive-alyoum',
  'archive-goldenchicken', 'archive-alnakheel']);
const CHILLED_PACK = /marinat|shawarma|shawerma|mandi|tandoori|متبل|شاورما|مندي|تندوري/i;

const PROCESSED = new RegExp(PROCESSED_MARK_TERMS.join('|'), 'i');
// "Tender chicken breast" is the industrial frozen fillet of every house
// (Radwa's too; December: 235 of 243 filed or badged frozen, pictures: 19 of 19)
// but Tanmiah's, whose "tender" is a marinated tray.
const TENDER = /\btender(?:i[sz]ed)?\b|صدور (?:\S+ ){0,3}طري/i;
// Minced chicken is a frozen 400 g roll from every maker, Al Watania included.
const MINCED = /\b(?:minced?|ground)\b/i;
const MINCED_AR = /مفروم/;
// And so is a maker's 350 or 400 g roll of minced meat, 63 of 63. (Viva's own
// "Beef Mince 400g", with no brand, stands on its chilled page.)
const ROLL = /\b(?:350|400) ?(?:g|gm|gms|gr|grams?)\b/i;
const KUBBA = /\bk[iue]bb/i; // a bag of frozen balls, never sold by the kilo
const SHELLED = /\bpeeled\b|\bdeveined\b|\bbattered\b/i; // shrimps: a freezer bag, 23 of 23 since July
// Two kinds of vegetables come back from the freezer. Farm's own 200 g bag of
// molokhia, with no brand, holds the fresh leaves (October and December); every
// frozen one weighs 400 g or more, 494 of 494 since July. And where no store
// named a category, the word alone (okra, molokhia, tapioca) said "frozen": by the
// kilo or the bunch they are fresh, as the stores filed them 59 times of 59.
const FROZEN_VEG = 'frozen-fruits-veg';
const FRESH_LEAVES = /^m[ou]l+[ou]+k+h?[iy]+h?a?h?\b(?!.*\bdr(?:y|ied)\b)[^/&+]*$/i;
const SMALL_BAG = /(?:^|[^\d.])(?:1\d\d|2[0-4]\d|250) ?(?:g|gm|gms|gr|grams?)\b/i;
// Whole chickens by the carton ("10 x 1000g") are frozen, 72 of 72, and so is
// every 2.5 kg bag of chicken, 36 of 36.
const CATERING = /\b2[.,]5 ?(?:kg|kilo)/i;
const CARTON = /(?:^|[^\d.])(?:[5-9]|[12]\d)\s*[x×*]\s*\d{3,4}\s*(?:g|gm|gms|gr|grams?|جم|غ|جرام|غرام)?(?![\d.a-z])/i;
// The delicatessen's goods carry the same brands and are chilled — but not the
// smoked franks (Seara 340 g: a frozen pack, filed frozen by every store).
const DELI = /mortadella|smoked|salami|luncheon|مرتديلا|مورتديلا|مدخن|لانشون|سلامي/i;
const FRANKS = /fra?nks?\b|hot ?dog|نقانق|مقانق|هوت دوج/i;
// Ready food that holds chicken goes where the stores file it, 13 times of 13:
// other frozen food.
const READY_FOOD = /\b(?:pizza|samosas?|spring rolls?|pasta)\b|بيتزا|سمبوس|مكرون/i;

// offers.search_text is the tile's printed text, then the store category's slug
// words ("frozen chicken poultry") with their translations. Only the tile may
// speak, or everything filed as frozen would "say frozen". The column is cut at
// 600 characters, now and then in the middle of the slug ("fresh chicken pou").
const slugCuts = new Map();
export function printedText(searchText, category) {
  const text = String(searchText || '');
  const slug = normalizeText(String(category || '').replace(/-/g, ' '));
  if (!slug) return text;
  if (!slugCuts.has(slug)) slugCuts.set(slug, new RegExp(`(?:^| )${slug}(?= [^a-z0-9]|$)`));
  const at = text.search(slugCuts.get(slug));
  if (at >= 0) return text.slice(0, at);
  for (let n = slug.length - 1; n > 3; n--) if (text.endsWith(` ${slug.slice(0, n)}`)) return text.slice(0, -n);
  return text;
}

const textOf = (value) => (Array.isArray(value) ? value.join(' ') : String(value || ''));

// `aisle` is where the store's category (or, without one, the name) puts the
// product. Returns where it belongs, and the reason when that is elsewhere:
//   { aisle, why: null | 'says_frozen' | 'frozen_house' | 'frozen_form'
//                      | 'thawed' | 'by_the_kilo' | 'says_fresh' | 'chilled_pack'
//                      | 'fresh_leaves' }
//
//   name, nameAr   the names the card shows
//   brand          the brand as typed by the reader
//   brands         ids of every brand on the tile, when the title knows them
//   attributes     the reader's notes (["frozen", "boneless"])
//   size           the reader's size
//   searchText     offers.search_text; category — the store's category, or null
export function freshOrFrozen(aisle, seen = {}) {
  const stay = { aisle, why: null };
  const frozenAisle = FRESH_TO_FROZEN[aisle];
  const freshAisle = FROZEN_TO_FRESH[aisle];
  if (!frozenAisle && !freshAisle && aisle !== FROZEN_VEG) return stay;

  const en = String(seen.name || ''), ar = String(seen.nameAr || ''), name = `${en} ${ar}`;
  // Thawed goods ("Defrosted beef kidney") lie on the fresh counter whatever
  // the Arabic beside them says, and 137 times of 138 the store files them there.
  // Read in the name only: frozen packs print "no need to defrost the whole pack".
  if (SAYS_THAWED.test(name)) return freshAisle ? { aisle: freshAisle, why: 'thawed' } : stay;
  const tile = printedText(seen.searchText, seen.category);
  const said = `${name} ${textOf(seen.attributes)} ${tile}`;
  const saysFrozen = SAYS_FROZEN.test(said);
  const saysChilled = SAYS_CHILLED.test(said);
  // An English name that says frozen settles it ("Fresh Frozen Chicken", "freshly
  // frozen"). Otherwise a chilled or fresh said beside a frozen proves neither;
  // and "طازج" beside an English "tender" is that word mistranslated.
  const calledFresh = !SAYS_FROZEN.test(en) && (saysChilled || saysFresh(en)
    || (saysFresh(ar) && !SAYS_FROZEN.test(ar) && !TENDER.test(en)));

  const poultry = aisle === 'chicken-poultry' || aisle === 'frozen-poultry';
  const ids = (seen.brands?.length ? seen.brands
    : String(seen.brand || '').split(/\/| or /i).map((brand) => resolveBrand(brand).brand_id)).filter(Boolean);
  const words = ` ${normalizeText(`${seen.brand || ''} ${en}`)} `;
  const freshHouse = ids.some((id) => FRESH_HOUSES.has(id));
  const branded = ids.length > 0 || !!String(seen.brand || '').trim();
  const byTheKilo = !branded && !SMOKED.test(name) && (PER_KILO.test(name) || PER_KILO.test(tile));

  if (frozenAisle) {
    const frozen = (why) => ({
      aisle: poultry && READY_FOOD.test(name) && !PROCESSED.test(name) ? 'frozen-food' : frozenAisle, why,
    });
    if (calledFresh) return stay;
    if (saysFrozen) return frozen('says_frozen');
    if (byTheKilo || TILE_SAYS_FRESH.test(tile) || (DELI.test(name) && !FRANKS.test(name))) return stay;
    // A store's word for fresh meat, fish, fruit or vegetables stands: its burgers
    // and sausages are the butcher's own. Its word for fresh chicken is worth
    // little; and without a store, only a word in the name put the product here.
    if (!poultry && seen.category) return stay;
    const frozenHouse = ids.some((id) => FROZEN_HOUSES.has(id))
      || FROZEN_HOUSE_NAMES.some((house) => words.includes(` ${house} `));
    if (frozenHouse && !freshHouse && FRESH_COUNTERS.has(aisle)) return frozen('frozen_house');
    const minced = en ? MINCED.test(en) : MINCED_AR.test(ar);
    const pack = `${en} ${seen.size || ''}`;
    const form = PROCESSED.test(name)
      || (poultry && (KUBBA.test(name) || minced || CARTON.test(pack) || CATERING.test(pack) || (TENDER.test(name) && !ids.includes('tanmiah'))))
      || (aisle === 'meat' && minced && branded && ROLL.test(pack))
      || (aisle === 'fish' && SHELLED.test(en));
    return form ? frozen('frozen_form') : stay;
  }

  if (saysFrozen) return stay;
  if (aisle === FROZEN_VEG) {
    if (byTheKilo && !seen.category) return { aisle: 'vegetables', why: 'by_the_kilo' };
    const leaves = !branded && FRESH_LEAVES.test(en) && SMALL_BAG.test(`${en} ${seen.size || ''}`);
    return leaves ? { aisle: 'vegetables', why: 'fresh_leaves' } : stay;
  }
  if (byTheKilo) return { aisle: freshAisle, why: 'by_the_kilo' };
  if (saysFresh(en || ar)) return { aisle: freshAisle, why: 'says_fresh' };
  if (poultry && freshHouse && CHILLED_PACK.test(name) && !PROCESSED.test(name) && !TENDER.test(name)) {
    return { aisle: freshAisle, why: 'chilled_pack' };
  }
  // Filed by a word in the name, no store behind it, and the pack says chilled.
  if (!seen.category && saysChilled) return { aisle: freshAisle, why: 'chilled_pack' };
  return stay;
}
