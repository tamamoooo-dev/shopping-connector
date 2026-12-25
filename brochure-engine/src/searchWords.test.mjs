// The words shoppers type for what our dictionary calls something else, on real
// SQLite and the real schema. Run: node src/searchWords.test.mjs
import assert from 'node:assert/strict';
import { offerRelevance, queryTokens, relevanceScore, rowToOffer } from './offers/contract.js';
import { applyEnrichment } from './offers/enrich.js';
import { matchStage, normalizeText, printedForms } from './matching.js';
import { createD1OfferStore } from './storage/offerStore.js';
import { createSqliteD1, insertOffers } from './storage/testSqliteD1.mjs';

const { db, raw, close } = createSqliteD1(['schema.sql']);
// [id, English, Arabic (the dictionary's word)] — live offers of 2026-12-25
const OFFERS = [
  ['flour', 'Foom White Flour', 'دقيق أبيض'],
  ['flour-printed', 'FIRST MILLS', 'طحين سوبر فاخر'],
  ['tahini', 'Al Jameel Finest Tahini', 'طحينة الجميل'],
  ['pasta', 'AL JOUD MACARONI', 'معكرونة الجود'],
  ['shrimp', 'Al Kabeer Medium Shrimp', 'روبيان متوسط'],
  ['mushroom', 'WHITE MUSHROOM', 'فطر أبيض'],
  ['peas', 'Countryside Taste Green Peas', 'بازلاء'],
  ['chickpeas', 'AFTA CHICK PEAS', 'حمص حب'],
  ['cake', 'Bells Rich Plum Cake', 'كيك برقوق'],
  ['biscuit', 'Memories Tea Biscuit', 'بسكويت ميموريز'],
  ['liver', 'Golden Fresh Liver', 'كبد دجاج طازج'],
  ['ketchup', 'RANA KETCHUP 340GM', 'كاتشب رانا'],
  ['franks', 'Seara Chicken Franks', 'نقانق دجاج'],
  ['trash', 'Rex Garbage Bag', 'أكياس قمامة'],
  ['cornflakes', "Natur's Corn Flakes", 'رقائق الذرة'],
  ['icecream', 'Al Amal Ice Cream', 'آيس كريم'],
  ['cream', 'NIVEA CREAM TIN 400ML', 'كريم نيفيا'],
  ['mango', 'Montana Mango Pulp', 'لب مانجو'],
];
insertOffers(raw, OFFERS.map(([id, name]) => ({ id: `farm:central:d4d:${id}`, name, price: 9.95 })));
raw.exec("INSERT INTO brochures (id, store, region, edition, source_type, storage_key, detected_at, checksum, collector) VALUES ('b','farm','central','e','images','k','2026-12-20','c','d4d')");
const enrich = raw.prepare('INSERT INTO offer_enrichments(id,name,name_ar,corroboration,enriched_at,match_text,extraction_json) VALUES(?,?,?,1,?,?,?)');
for (const [id, name, nameAr] of OFFERS) {
  raw.prepare("UPDATE offers SET brochure_id='b', page_index=0, valid_to='2026-12-29', search_text=? WHERE id=?")
    .run(normalizeText(name), `farm:central:d4d:${id}`);
  enrich.run(`farm:central:d4d:${id}`, name, nameAr, '2026-12-24', normalizeText(`${name} ${nameAr}`), '{}');
}
const store = createD1OfferStore(db);

// What /offers?q= answers: the SQL window, then the same relevance gate.
async function found(q) {
  const tokens = queryTokens(q);
  const rows = await store.search({ q, currentOn: '2026-12-25', limit: 300 });
  return rows.filter((r) => { const offer = rowToOffer(r); return relevanceScore(offerRelevance(offer, tokens, applyEnrichment(offer, r))) > 0; })
    .map((r) => r.id.split(':').pop()).sort();
}
const FLOUR = ['flour', 'flour-printed'];
for (const [q, want] of [
  ['طحين', FLOUR], ['دقيق', FLOUR], ['flour', FLOUR], ['طحينة', ['tahini']],
  ['مكرونة', ['pasta']], ['باستا', ['pasta']], ['pasta', ['pasta']], ['جمبري', ['shrimp']], ['ربيان', ['shrimp']], ['مشروم', ['mushroom']],
  ['بازيلا', ['peas']], ['peas', ['peas']], ['كيكة', ['cake']], ['بسكوت', ['biscuit']], ['كبدة', ['liver']], ['كتشب', ['ketchup']],
  ['هوت دوج', ['franks']], ['اكياس زبالة', ['trash']], ['كورن فليكس', ['cornflakes']], ['آيسكريم', ['icecream']], ['ice cream', ['icecream']], ['منقا', ['mango']],
]) assert.deepEqual(await found(q), want, q);

// "Ice cream" is one thing: a body cream is not half of it.
assert.equal(matchStage({ name: 'NIVEA CREAM TIN 400ML', brand: 'NIVEA' }, 'ice cream'), 0);
assert.deepEqual(printedForms('دقيق'), ['flour', 'دقيق', 'طحين']);
close();
console.log('searchWords.test: all passed');
