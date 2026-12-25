// offers/printedName.js — which words of a flyer tile are the shop's own, and
// the product name the shop printed under the picture.
//
// The source sends a tile as ONE line: words from the package, the shop's
// labels and notices, the prices, and at the end the printed name, in Arabic
// and then in English. deriveNames (contract.js) keeps the first 80 characters
// of that line. On most tiles those are the package's words, which name the
// product well enough. Where the shop's own text comes first they name nothing:
//
//   • Tamimi prints the same price labels on every tile. "سعر ثماري themari
//     price الكيلو kilo السعر العادي reg price لحم غنم…" was the whole name of
//     New Zealand lamb AND of Brazilian beef.
//   • A notice about who may buy, how many, for how long or how to pay fills
//     the 80 characters: "عروض حاملي تطبيق مرحبا marhaba app holder's offer 1
//     piece per customer…", "now tamara tabby monthly payment installment…".
//
// The price id is made from that name (priceHistory.js deriveIdentity), so such
// products shared one id: Browse showed one card for both, and each wore the
// other's "lowest in N weeks" (measured 2026-12-26, HISTORY §81 in the app
// repository). Pure, and only the tile's own words: nothing is guessed.
import { normalizeText } from '../matching.js';

const wordSet = (...lists) => new Set(lists.join(' ').split(/\s+/));

// Words shops print around products, never what a product is. A word that also
// names a product (new, fresh, water…) does not belong here.
const SHOP_WORDS = wordSet(
  // the price and what it buys
  'now was sar each per price prices special offer offers deal deals killer happiness promotion promo save free best',
  'seller hurry limited stock stocks while last assorted item items selected specific store stores your choice shop',
  'الحبه للحبه الكيلو كيلو للكيلو العبوه للعبوه القطعه للقطعه للكيس للكرتون سعر السعر بسعر السمر سعاده خاص عرض عروض',
  'العرض العروض الترويجي خصم وفر توفير التوفير مجانا مجاني منوع متنوع متنوعه المتنوعه اصناف مختاره اسواق فروع متاجر',
  'حسب اختيارك تسوق الان الوزن الصافي',
  // who may buy, how many, when, where
  'only customer customers quantity card cards holder holders cardholder cardholders app marhaba exclusive reward',
  'rewards werewards we inaam inam inaw inmam day days valid available also not net weight wt',
  'فقط حصريا حصريه العملاء لعملاء عملاء للاعضاء عميل لكل كميه الكميه محدده محدوده اكتساب واحده قطعتين اليوم بهذا',
  'حاملي لحاملي لحاملين الحاملين الحاملي تحاملين لعاملين لعاملي بطاقه تطبيق مرحبا مرجبا مكافات المكافات الوفاء',
  'انعام العام ساريه لمده يوم ايام غير متوفر متجر القدس ايضا',
  'jan january feb february mar march apr april may jun june jul july aug august sep september oct october nov',
  'november dec december يناير فبراير مارس ابريل مايو يونيو يوليو اغسطس سبتمبر اكتوبر نوفمبر ديسمبر',
  // how to pay, how it is brought
  'tabby tamara tobby monthly payment installment installments emi interest fees pay delivery livery next توصيل التالي',
  'تقسيط شهريا',
  // the one sentence printed under every phone, and the endings of "9th", "23rd"
  'gb tb ram rom storage memory mah hz battery screen display front back rear camera mp network android st nd rd th',
);
const LINK_WORDS = wordSet('a an and at for from in of on or the this to until till with all no في من الي حتي علي او و ال مع');
const UNITS = wordSet(
  'gram grams g gm gms gr kg kgs kilo kilos ml l ltr liter liters litre cm mm inch pc pcs piece pieces count counts',
  'pack packs جرام غرام جم غم غ كجم كغم كغ لتر مل سم بوصه انش حبه حبات قطعه قطع عبوه رزمه',
);
const NUMBER_RE = /^\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)*$/;
// "50mp", "500g" and "9th" say as little as their unit; "g06" and "x7e" are
// models, and "7up" is a name.
const MODEL_RE = /^[a-z]+\d/;
const unitOf = (word) => word.replace(/^[\dx.]*\d/, '');

// The words of a text that can say what the product is.
export function productWords(text) {
  return new Set(normalizeText(text).split(' ').filter((word) => {
    const w = unitOf(word);
    return MODEL_RE.test(word)
      || (/\p{L}{2}/u.test(w) && !SHOP_WORDS.has(w) && !LINK_WORDS.has(w) && !UNITS.has(w));
  }));
}

// Tamimi's price labels as the source's reader spells them: one letter of
// "السعر" or of "العادي" is often misread.
const LABEL_RE = new RegExp(
  '(?<= )(?:سعر ثماري|themari? price|(?:السعر|السفر|الشعر|السهر|الشهر) (?:العادي|العامي|المادي)'
  + '|reg price|regprice)(?= )', 'g');
// The notices, numbers optional ("لمده 4 ايام", "for 4 days only").
const PAY_LATER = '(?:tabby|tamara|tobby)';
const NOTICE_RE = new RegExp(`(?<= )(?:${[
  // who may buy
  'only for (?:inaa?m|inaw|we|werewards)(?: card ?holders?| cards?)?', 'card ?holders?',
  '(?:marhaba )?app holder(?: s)?(?: offer)?', 'exclusive for(?: al wafa)?(?: rewards)?', 'we rewards',
  '(?:فقط )?(?:ل|ال|ت)?حاملين? (?:بطاقه|تطبيق)(?: \\S+)?', '(?:فقط )?لعاملين? بطاقه(?: \\S+)?',
  'حصريه? ?(?:ل|ال)عملاء', 'حصريا (?:ل|ال)?(?:عملاء|لاعضاء)', 'فقط (?:ل|ال)عملاء',
  // how many
  '(?:specific )?quantity per customer', 'per customer(?: per day)?(?: at this price)?',
  'per (?:bag|box|carton|ctn)', '(?:كميه محدده )?لكل عميل', 'كميه محدده',
  // when and where
  '(?:offers )?(?:available )?(?:for )?(?:\\d+ )?days only', 'happiness price',
  '(?:العروض )?(?:ساريه )?(?:لمده (?:\\d+ )?ايام(?: فقط)?|(?:\\d+ )?ايام فقط)',
  '(?:promotion )?not available ?in(?: al quds store)?', 'selected stores? only',
  '(?:العرض )?غير متوفر في(?: متجر القدس)?', 'متوفر في فروع(?: مختاره)?', 'متاجر محدده',
  // how to pay, how it is brought
  `${PAY_LATER}(?: ${PAY_LATER})+(?: monthly payment)?(?: installments?)?`,
  `${PAY_LATER}? ?monthly payment(?: installments?| emi)?`,
  '(?:free )?next day delivery', 'توصيل مجاني(?: في اليوم التالي)?',
  // the sentence printed under every phone
  'ram storage', 'front camera back camera',
].join('|')})(?= )`, 'g');
const has = (re, text) => { re.lastIndex = 0; return re.test(text); };

// normalizeText folds Arabic-Indic digits; the source also writes Persian ones
// ("۹۰۰ جرام"). Folded here only: matching.js must stay the app matcher's twin.
const asciiDigits = (s) => String(s || '').replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
  .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

// A line's words, a decimal kept whole ("1.5", "١,٤٢"): normalizeText makes a
// space of the point, and "1 5 liter" would read as five liters.
const DECIMAL_RE = /^[^\d\p{L}]*(\d+)(?:[.٫](\d+)|,(\d{1,2}))([a-z]*)$/iu;
function lineWords(line) {
  const words = [];
  for (const token of asciiDigits(line).split(/\s+/)) {
    const d = DECIMAL_RE.exec(token);
    if (d) words.push(`${d[1]}.${d[2] || d[3]}${d[4].toLowerCase()}`);
    else words.push(...normalizeText(token).split(' ').filter(Boolean));
  }
  return words;
}

const PRICE_RE = /^\d+\.\d\d$/;
const ARABIC_RE = /[ء-ي]/;
const LATIN_RE = /\p{Script=Latin}/u;

// The line as runs of one language, cut at every label, notice and price (a
// "1.55" in front of a unit is a size). A number stays with the words it
// follows, so "5 kilos" and "4 x 40 grams" are part of the name they size.
function languageRuns(words) {
  const runs = [];
  let run = null;
  words.forEach((word, i) => {
    if (word === '|' || (PRICE_RE.test(word) && !UNITS.has(words[i + 1]))) {
      run = null;
    } else if (NUMBER_RE.test(word) || word === 'x') {
      if (run) run.words.push(word);
    } else {
      const lang = ARABIC_RE.test(word) ? 'ar' : LATIN_RE.test(word) ? 'en' : null;
      if (!lang) return; // a stray sign of another script
      if (!run || run.lang !== lang) runs.push(run = { lang, words: [] });
      run.words.push(word);
    }
  });
  return runs;
}

// Two product words are a name, and so is one with its size ("كاجو 500 جرام");
// "حلال" or "each" alone is not.
function nameOf({ words }) {
  const own = productWords(words.join(' ')).size;
  return own >= 2 || (own === 1 && words.some((w) => UNITS.has(unitOf(w)))) ? words.join(' ') : '';
}

// { en, ar }: the printed name of a tile's line, '' where there is none.
export function printedName(line) {
  const cut = ` ${lineWords(line).join(' ')} `.replace(LABEL_RE, '|').replace(NOTICE_RE, '|');
  const last = { en: '', ar: '' };
  for (const run of languageRuns(cut.split(' ').filter(Boolean))) last[run.lang] = nameOf(run) || last[run.lang];
  return last;
}

// Does the shop's own text stand where the product's name should: a price label
// anywhere in the line, or a notice that fills half or more of `name`, the start
// of the line that deriveNames keeps? ("hisense tabby tamara شاشه تلفزيون ذكيه"
// names its product and stays as it is.)
export function isShopText(line, name) {
  if (has(LABEL_RE, ` ${normalizeText(line)} `)) return true;
  if (!name || !has(NOTICE_RE, ` ${normalizeText(name)} `)) return false;
  const words = name.replace('…', '').split(' ');
  return words.filter((w) => productWords(w).size).length * 2 <= words.length;
}
