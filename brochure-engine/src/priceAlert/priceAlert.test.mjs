// Price Alert v5 — unit and end-to-end tests (PRICE-ALERT.md §15).
// Pure core first (quantity, identity, decide), then one watch's life on the
// memory store (sweep, schedule), then the API's profile walls.

import assert from 'node:assert/strict';
import {
  basisOf, comparableItem, formatItem, plausibility, readQuantity, referenceValue, rowValue, valueOf,
} from './quantity.js';
import {
  VERDICT, buildJudgeRequest, buildProduct, carryKey, combineVotes, conflictWith, judgeSizeOk, judgedVerdict,
  legacyKey, listingKey, namesBrand, normalizeMatch, otherForm, parseJudgeReply, queriesFor, ruleVerdict, sharesProductWord, statedVariants,
  withoutOtherSizeJudge,
} from './identity.js';
import {
  alertId, bestOf, decideRound, endedAlerts, endedQuestions, plausibilityOf, questionsFrom,
} from './decide.js';
import { createMemoryPriceAlertStore } from './store.js';
import { sizesJudgeMode, sweepWatch } from './sweep.js';
import {
  PC_JUDGE, SET_PRODUCTS, answerJudgeSet, decideSet, judgeQueue, judgeSets, judgeStatus, productHash, votePlan,
} from './pcJudge.js';
import { flyerPass, minuteTick, runPass, runRound } from './schedule.js';
import { eventItem, handlePriceAlerts, matchView } from './api.js';
import { flyerEntry } from './sources.js';
import { handleRequest } from '../engine.js';

let passed = 0;
const ok = (condition, message) => { assert.ok(condition, message); passed += 1; };
const eq = (actual, expected, message) => { assert.deepEqual(actual, expected, message); passed += 1; };

// --- fixtures ----------------------------------------------------------------------

const REF = {
  id: 'P1', name: 'المراعي حليب طويل الأجل كامل الدسم 1 لتر', nameEn: 'Almarai Long Life Full Fat Milk 1L',
  brand: 'المراعي', price: 5.25, barcodes: ['6281007000001'], link: 'https://example.test/p1',
};
const product = buildProduct({ listing: REF, provider: 'panda' });
// The owner ticked "same size only".
const sized = buildProduct({ listing: REF, provider: 'panda', match: { size: true } });
// A watch as stored before 2026-12-08: per item of its own size, no ticks.
const legacy = (() => { const { basis, match, typed, ...rest } = product; return rest; })();
const entry = (store, listing, source = 'online') => ({ store, source, listing, key: listingKey(source, store, listing) });

// --- 1. quantity -------------------------------------------------------------------

{
  eq(product.item, { value: 1000, unit: 'ml' }, 'the reference item is 1 L');
  eq(product.pack, 1, 'the reference is one item');
  const lulu = { id: 'L1', name: 'Almarai Long Life Milk Full Fat', size: '2 x (4x1Ltr)', price: 15.99 };
  eq(readQuantity(lulu).pack, 8, 'nested pack: 2 × (4 × 1 L) = 8 items (v4 read 4)');
  eq(valueOf(lulu, product).value, 1.9988, 'nested pack value 15.99 / 8');
  const amazon = { id: 'A1', name: 'المراعي حليب طويل الأجل كامل الدسم 4 × 1 لتر (عبوة من قطعتين)', price: 41.9 };
  eq(readQuantity(amazon).pack, 8, '"(عبوة من قطعتين)" multiplies the 4-pack (v4 dropped it)');
  eq(valueOf(amazon, product).value, 5.2375, 'Amazon two 4-packs value 41.90 / 8');
  const twelve = { id: 'T1', name: 'المراعي حليب طويل الأجل كامل الدسم 1 لتر × 12', price: 54 };
  eq(valueOf(twelve, product).value, 4.5, 'eachPrice = price / 12 items of the watched size');
  const conflict = { id: 'C1', name: "Almarai Milk 1L x12 4's", price: 40 };
  const cv = valueOf(conflict, product);
  eq([cv.value, cv.note], [null, 'pack_conflict'], 'two pack counts: refused, never guessed');
  eq(cv.values.length, 2, 'both readings kept for a question');
  const small = { id: 'S1', name: 'المراعي حليب طويل الأجل كامل الدسم 200 مل', price: 1.5 };
  // 2026-12-08: every size is compared per litre; "same size only" is a tick.
  eq([valueOf(small, product).value, valueOf(small, product).note], [7.5, null], 'another item size is valued per litre');
  eq(valueOf(small, sized).note, 'other_size', 'with the size ticked another size has no value');
  eq(valueOf(small, legacy).note, 'other_size', 'a watch made before the basis still compares one size');
  eq(readQuantity({ name: 'المراعي حليب كامل الدسم 1 لتر علبتين' }).pack, 2, 'a dual beside a volume is two items');
  eq(readQuantity({ name: 'نادك حليب كامل الدسم طويل الأجل 4 حبات 1 لتر' }).pack, 4, '"4 حبات 1 لتر" is four litres (v4 read one)');
  eq(readQuantity({ name: 'ناجتس دجاج 20 قطعة 400 غ' }).pack, 1, 'a count beside a weight stays one box (nuggets)');
  const dual = { id: 'D1', name: 'جبنة شرائح 200 غ قطعتين', price: 10 };
  eq(readQuantity(dual).pack, 1, 'a weak dual beside a weight is not read as a pack');
  eq(readQuantity(dual, { aiItems: 2 }).pack, 2, 'the judge confirms the dual the title writes');
  eq(readQuantity({ name: 'حليب المراعي 1 لتر' }, { aiItems: 6 }).pack, 1, 'the judge cannot invent a count the text does not write');
  eq(plausibility(2, [4, 4.2, 4.4]), 'low', 'far below the peers is too low');
  eq(plausibility(9, [4, 4.2, 4.4]), 'high', 'far above the peers is too high');
  eq(plausibility(4, [4, 4.2]), null, 'fewer than 3 peers says nothing');
}

// --- 1b. value per kg, litre or piece (2026-12-08) -------------------------------------
// The owner: "1000 g for 30 sr is better than 800 at 28 .. the value of the
// product not the size that matters".

{
  const cheese = buildProduct({ listing: { id: 'K1', name: 'المراعي جبنة شيدر 800 غ', price: 28 }, provider: 'panda' });
  eq([cheese.basis, referenceValue(cheese)], [{ value: 1000, unit: 'g' }, 35], 'an 800 g product at 28 is 35 per kg');
  eq(valueOf({ id: 'K2', name: 'المراعي جبنة شيدر 1 كغ', price: 30 }, cheese).value, 30, '1 kg at 30 is 30 per kg: the better value');
  eq(valueOf({ id: 'K3', name: 'المراعي جبنة شيدر 2 × 400 غ', price: 26 }, cheese).value, 32.5, 'two 400 g at 26 is 32.50 per kg');
  eq(valueOf({ id: 'K4', name: 'المراعي جبنة شيدر سائلة 1 لتر', price: 20 }, cheese).note, 'other_size', 'litres against kilograms are never compared');
  eq([basisOf({ value: 185, unit: 'g' }), basisOf({ value: 1, unit: 'pcs' }), basisOf(null)], [{ value: 1000, unit: 'g' }, { value: 1, unit: 'pcs' }, null], 'per kg, per piece, or nothing');
  eq([comparableItem({ value: 2000, unit: 'ml' }, product), comparableItem({ value: 2000, unit: 'ml' }, sized)], [true, false], 'any size in litres compares, unless the size is ticked');
  eq([comparableItem({ value: 980, unit: 'ml' }, sized), comparableItem(null, product)], [true, null], 'the ticked size allows 6%; an unread size is not known');
  eq(rowValue({ price: 8, pack: 1, itemValue: 2000, itemUnit: 'ml' }, product), 4, 'a stored 2 L row, per litre again');
  eq(rowValue({ price: 8, pack: 1, itemValue: null, itemUnit: null }, product), null, 'no stored size: no value');
  eq([referenceValue(product), referenceValue(legacy)], [5.25, 5.25], 'the reference per litre; per item without a basis');
  eq([formatItem(product.basis), formatItem(cheese.basis), formatItem(basisOf({ value: 1, unit: 'pcs' }))], ['1 L', '1 kg', '1 pc'], 'what a value is per');
  eq(eventItem({ itemLabel: '1 kg', value: 35, price: 28, pack: 1 }), { value: 800, unit: 'g' }, 'an alert per kg knows the size it sold');
  eq(eventItem({ itemLabel: '185 g', value: 6, price: 6, pack: 1 }), null, 'an alert per item of the watched size says nothing more');
  // Peers of the row's own size: a small carton costs more a litre, so it
  // must not make a 1 L deal look "too low" (live 2026-12-08: 125 ml Nadec
  // cartons at 10–14 a litre beside 1 L at 5).
  const L = (key, value, ml) => ({ key, verdict: VERDICT.MATCH, value, itemValue: ml, itemUnit: 'ml' });
  const mixed = [L('a', 5, 1000), L('b', 5.2, 1000), L('c', 4.9, 1000), L('d', 12, 125), L('e', 11, 125), L('f', 12.5, 200), L('g', 14, 125), L('h', 10, 200)];
  eq(plausibilityOf([...mixed, L('x', 3, 1000)], { target: 4.17 }).get('x'), 'ok', 'a 1 L deal is held to the 1 L peers, not the small cartons');
  eq(plausibilityOf([...mixed, L('y', 1.5, 125)], { target: 4.17 }).get('y'), 'low', 'a 125 ml at 1.50 a litre is far below its own size');
}

// --- 2. identity -------------------------------------------------------------------

{
  const rv = (store, listing, opts) => ruleVerdict(entry(store, listing), product, opts);
  eq(rv('panda', { ...REF }).reason, 'anchor', 'the picked listing is the anchor');
  const small200 = { id: 'X', name: 'المراعي حليب طويل الأجل كامل الدسم 200 مل', price: 1.5 };
  eq(rv('tamimi', small200).reason, 'same_title', 'another size of the same product matches (compared per litre)');
  eq(ruleVerdict(entry('tamimi', small200), sized).reason, 'other_size', 'with the size ticked, another size rejects');
  eq(ruleVerdict(entry('tamimi', small200), legacy).reason, 'other_size', 'so it does for a watch without a basis');
  eq(rv('tamimi', { id: 'X', name: 'المراعي حليب بودرة كامل الدسم 400 غ', price: 15 }).reason, 'other_size', 'grams against a litre watch: refused');
  eq(rv('tamimi', { id: 'X', name: 'المراعي حليب طويل الأجل قليل الدسم 1 لتر', price: 5 }).reason, 'conflict', 'low fat ≠ full fat');
  eq(rv('tamimi', { id: 'X', name: 'نادك حليب طويل الأجل كامل الدسم 1 لتر', price: 4.5 }).reason, 'other_brand', 'another brand');
  eq(rv('tamimi', { id: 'X', name: 'شامبو هيد اند شولدرز 1 لتر', price: 30 }).reason, 'nothing_in_common', 'nothing in common');
  const bc = rv('tamimi', { id: 'X', name: 'Almarai Long Life Full Fat Milk 1L', price: 5.1, barcodes: ['6281007000001'] }, { barcodes: { match: product.barcodes, reject: [] } });
  eq([bc.verdict, bc.by], [VERDICT.MATCH, 'barcode'], 'a settled barcode matches');
  const agree = rv('tamimi', { id: 'X', name: 'المراعي حليب طويل الامد كامل الدسم 1 لتر', price: 4.9 });
  eq([agree.verdict, agree.reason], [VERDICT.MATCH, 'agreement'], 'same brand, type, item, words: agreement');

  // An assortment is never a match: not by rules, not by the judge, not kept.
  const assorted = { id: 'AS', name: 'المراعي حليب طويل الأجل كامل الدسم متنوع 1 لتر', price: 3 };
  const ar = rv('tamimi', assorted);
  eq([ar.verdict, ar.assortment], [null, 'متنوع'], 'an assortment goes to the judge, flagged');
  const yes = { same: 'yes', items: null, item: null, why: 'same' };
  eq(judgedVerdict(assorted, product, yes, { assortment: ar.assortment }).verdict, VERDICT.UNSURE, 'a judge yes on an assortment is unsure');
  const keptMatch = { verdict: VERDICT.MATCH, verdictBy: 'judge', key: listingKey('online', 'tamimi', assorted) };
  const kept = { byKey: new Map([[keptMatch.key, keptMatch]]), byCarry: new Map(), owner: new Map(), ownerByCarry: new Map() };
  eq(rv('tamimi', assorted, { kept }).verdict, VERDICT.UNSURE, 'a kept match on an assortment is unsure');

  // Owner verdicts win and carry: by key, by the v4 key, by store + title + size.
  const lst = { id: '777', name: 'المراعي حليب كامل الدسم 1 لتر', price: 4 };
  const ownerNo = { verdict: VERDICT.REJECT, verdictBy: 'owner' };
  const viaLegacy = { ...kept, owner: new Map([[legacyKey('tamimi', '777'), ownerNo]]) };
  eq([rv('tamimi', lst, { kept: viaLegacy }).verdict, rv('tamimi', lst, { kept: viaLegacy }).by], [VERDICT.REJECT, 'owner'], 'a v4 owner verdict carries by its old key');
  const flyer = { id: 'offer:9', name: 'حليب المراعي 1 لتر', price: 4.6 };
  const viaCarry = { ...kept, owner: new Map(), ownerByCarry: new Map([[carryKey('othaim', flyer), { verdict: VERDICT.MATCH, verdictBy: 'owner' }]]) };
  eq(ruleVerdict(entry('othaim', { ...flyer, id: 'offer:10', price: 4.2 }, 'flyer'), product, { kept: viaCarry }).verdict, VERDICT.MATCH, 'an owner yes carries to a re-rendered flyer at a new price');
  const ownerYesSmall = { ...kept, owner: new Map([[listingKey('online', 'tamimi', lst), { verdict: VERDICT.MATCH, verdictBy: 'owner' }]]) };
  eq(rv('tamimi', lst, { kept: ownerYesSmall }).by, 'owner', 'owner beats every rule');

  // Kept judge verdict by carry key, with what was read.
  const judged = { verdict: VERDICT.MATCH, verdictBy: 'judge', pack: 2, itemValue: 1000, itemUnit: 'ml', reasonText: 'same' };
  const viaJudge = { ...kept, byKey: new Map(), byCarry: new Map([[carryKey('othaim', flyer), judged]]) };
  const k = ruleVerdict(entry('othaim', { ...flyer, id: 'offer:11', price: 4.4 }, 'flyer'), product, { kept: viaJudge });
  eq([k.verdict, k.reason, k.carried.items], [VERDICT.MATCH, 'kept', 2], 'a judge verdict carries to the same title and size, with its pack reading');

  // Votes: unsure never becomes yes by asking again.
  const no = { same: 'no', why: 'other brand' };
  const unsure = { same: 'unsure', why: '?' };
  eq(combineVotes(yes, yes).same, 'yes', 'two yeses: yes');
  eq(combineVotes(yes, no).same, 'unsure', 'yes against no: unsure');
  eq(combineVotes(yes, unsure).same, 'unsure', 'yes against unsure: unsure');
  eq(combineVotes(unsure, unsure).same, 'unsure', 'unsure twice stays unsure');
  eq(combineVotes(yes, null), null, 'a missing vote: waiting');
  eq(parseJudgeReply('not json at all', 2).results, [null, null], 'a broken reply is no answer, never a match');
  eq(judgedVerdict(lst, product, null).verdict, VERDICT.WAITING, 'no answer: waiting');
  eq(judgedVerdict(lst, product, no).verdict, VERDICT.REJECT, 'a judge no rejects');
  const read200 = { same: 'yes', items: null, item: { value: 200, unit: 'ml' } };
  const anyBrand = buildProduct({ listing: REF, provider: 'panda', match: { brand: false } });
  eq(judgedVerdict({ id: 'n', name: 'حليب المراعي', price: 2 }, product, read200).reason, 'other_size', "brand ticked: the judge's yes holds for the watched size only");
  eq(judgedVerdict({ id: 'n', name: 'حليب المراعي', price: 2 }, anyBrand, read200).verdict, VERDICT.MATCH, 'any brand: another size it reads is a match, per litre');
}

// The owner's ticks (2026-12-08): "the default is the value + the brand …
// full fat .. sub categories .. a tick if it does not matter .. the size".
{
  eq([product.match, matchView(product), matchView(legacy)], [
    { brand: true, size: false, open: [] }, { brand: true, size: false, open: [] }, { brand: true, size: true, open: [] },
  ], 'the default ticks: brand and variants on, size off; a watch without a basis keeps its size');
  eq(statedVariants(product), [{ group: 'fat', value: 'full fat' }, { group: 'freshness', value: 'long-life' }], 'the variants the name states');
  eq(normalizeMatch({ brand: false, open: ['fat', 'oil', 'nonsense'], size: 'yes' }, product), { brand: false, size: false, open: ['fat'] },
    'only a stated variant opens; the size needs true');
  const anyBrand = buildProduct({ listing: REF, provider: 'panda', match: { brand: false } });
  const fatOpen = buildProduct({ listing: REF, provider: 'panda', match: { open: ['fat'] } });
  const nadec = { id: 'X', name: 'نادك حليب طويل الأجل كامل الدسم 1 لتر', price: 4.5 };
  eq(ruleVerdict(entry('tamimi', nadec), product).reason, 'other_brand', 'brand ticked: Nadec is another brand');
  eq(ruleVerdict(entry('tamimi', nadec), anyBrand).verdict, null, 'any brand: Nadec goes to the judge');
  eq(ruleVerdict(entry('tamimi', { id: 'X', name: 'المراعي حليب طويل الامد كامل الدسم 1 لتر', price: 4.9 }), anyBrand).verdict, null,
    'any brand: no agreement on the brand, the judge decides');
  eq(namesBrand({ name: 'حليب كامل الدسم' }, anyBrand), true, 'any brand: every listing names it');
  const lowFat = { id: 'X', name: 'المراعي حليب طويل الأجل قليل الدسم 1 لتر', price: 3 };
  eq(conflictWith(lowFat, product)?.code, 'conflict', 'fat ticked: low fat is another product');
  eq(conflictWith(lowFat, fatOpen), null, 'fat open: low fat is the same product');
  eq(conflictWith({ name: 'المراعي حليب طازج قليل الدسم 1 لتر' }, fatOpen)?.detail, 'freshness: fresh ≠ long-life', 'the freshness still counts');
  // The judge's instructions: a default watch's are the benchmark's, word for word.
  const req = (p) => buildJudgeRequest(p, [{ store: 'x', listing: nadec }]).messages;
  eq(req(product), req(legacy), 'a default watch asks the judge exactly as before');
  ok(req(anyBrand)[0].content.includes('This shopper compares EVERY brand') && !req(anyBrand)[0].content.includes('Another brand is "no"')
    && req(anyBrand)[1].content.includes('Brand: any'), 'any brand: the brand rule gives way');
  ok(req(fatOpen)[0].content.includes('Not checked for this shopper (never a reason for "no" or "unsure"): full fat / low fat / skimmed')
    && !req(fatOpen)[0].content.includes('→ no (low fat)'), 'fat open: said so, and its example gone');
  // Search words leave out what does not matter, and come back with the ticks.
  ok(anyBrand.queries.length && anyBrand.queries.every((q) => !/المراعي|almarai/i.test(q)), 'any brand: no search names Almarai');
  ok(fatOpen.queries.length && fatOpen.queries.every((q) => !/كامل الدسم|full fat/i.test(q)), 'fat open: no search says full fat');
  const typed = buildProduct({ listing: REF, provider: 'panda', typed: 'حليب المراعي الطويل', match: { brand: false } });
  eq(queriesFor({ ...typed, match: product.match }), buildProduct({ listing: REF, provider: 'panda', typed: 'حليب المراعي الطويل' }).queries,
    'ticks set back: the default words again, the typed search too');
  // Another size: the judge for other sizes decides (2026-12-08: Claude Opus
  // 5.5 on the PC; the watched size's ministral-14b called other brands "the same"). With no
  // such judge, the brand ticked refuses another title; any brand asks the
  // watched size's judge, as before.
  const premium = { id: 'PR', name: 'Almarai Milk Premium 2L', price: 9 };
  eq([ruleVerdict(entry('tamimi', premium), product).verdict, ruleVerdict(entry('tamimi', premium), product).otherSize], [null, true],
    'brand ticked: another size with another title goes to the judge for other sizes');
  eq([withoutOtherSizeJudge(premium, product).reason, withoutOtherSizeJudge(premium, product).detail], ['other_size', '2 L ≠ 1 L, another title'],
    'no judge for other sizes: another title stays out, as the rules alone had it');
  eq(withoutOtherSizeJudge(premium, anyBrand), null, 'no judge for other sizes, any brand: the watched size’s judge decides');
  eq(ruleVerdict(entry('tamimi', premium), anyBrand).verdict, null, 'any brand: it goes to the judge');
  eq([ruleVerdict(entry('tamimi', premium), sized).verdict, ruleVerdict(entry('tamimi', premium), sized).reason, ruleVerdict(entry('tamimi', premium), sized).otherSize],
    [VERDICT.REJECT, 'other_size', undefined], 'the size ticked: another size never reaches a judge');
  eq(ruleVerdict(entry('tamimi', { id: 'OJ', name: 'المراعي عصير برتقال طازج 2 لتر', price: 9 }), product).reason, 'other_product',
    "another size naming none of the product's words is another product, brand ticked too");
  // A judge's yes holds for any size the store states, compared per kg, litre
  // or piece; a size only the judge read must be the watched one.
  eq([judgeSizeOk({ value: 2000, unit: 'ml' }, product, { own: { value: 2000, unit: 'ml' } }),
    judgeSizeOk({ value: 2000, unit: 'ml' }, product), judgeSizeOk({ value: 2000, unit: 'ml' }, sized, { own: { value: 2000, unit: 'ml' } }),
    judgeSizeOk({ value: 500, unit: 'g' }, product, { own: { value: 500, unit: 'g' } })], [true, false, false, false],
  "the store's own size: any of the same measure; the judge's read: the watched size; the size ticked: the watched size; grams ≠ litres");
  eq(judgedVerdict({ id: 'T2', name: 'Almarai Long Life Milk 2L', price: 9 }, product, { same: 'yes', items: null, item: null, why: 'same' }).verdict,
    VERDICT.MATCH, "a yes on another size the store states is a match");
  eq(judgedVerdict({ id: 'U', name: 'Almarai Long Life Milk', price: 9 }, product, { same: 'yes', items: null, item: { value: 2000, unit: 'ml' }, why: 'same' }).reason,
    'other_size', 'a yes on a size only the judge read must be the watched size');
  // Another size in another form (replay 2026-12-08: Puck slices and the
  // Tenderina sandwich tuna got two yeses): unsure, the owner decides.
  const puckRef = buildProduct({ listing: { id: 'PK9', name: 'PUCK MOZZARELLA', brand: 'Puck', size: '900GM', price: 28.76 }, provider: 'prime' });
  const yes = { same: 'yes', items: null, item: null, why: 'same brand and type' };
  const slices = { id: 'SL', name: 'Puck Mozzarella Slices Cheese 150 gm', price: 19.95 };
  const shredded = { id: 'SH', name: 'Puck Mozzarella Shredded Cheese 400g', price: 21.7 };
  eq([judgedVerdict(slices, puckRef, yes, { otherSize: true }).verdict, judgedVerdict(slices, puckRef, yes, { otherSize: true }).detail],
    [VERDICT.UNSURE, 'slices, which the watched name does not say · same brand and type'], 'slices of another size: unsure');
  eq(judgedVerdict(shredded, puckRef, yes, { otherSize: true }).verdict, VERDICT.MATCH, 'shredded of another size: a match (the owner said yes)');
  eq(judgedVerdict(slices, puckRef, yes).verdict, VERDICT.MATCH, "the watched size's judge is held as before");
  const tenderina = buildProduct({ listing: { id: 'GT', name: 'قودي تونة تندرينا في زيت دوار الشمس 80غرام', price: 6 }, provider: 'danube' });
  eq([otherForm({ name: 'تونة توندرينا للساندوتشات من جودي، 185 غ' }, tenderina), otherForm({ name: 'Goody Tenderina Sandwich Tuna- 185gm' }, tenderina),
    otherForm({ name: 'Goody Tenderina Tuna 185g' }, tenderina), otherForm({ name: 'المراعي شرائح جبنة شيدر 400 جم' }, { name: 'المراعي شرائح جبنة شيدر 200 جم' })],
  ['sandwich', 'sandwich', null, null], 'another form: said by the listing and not by the watched name');
  const twoLitre = { id: 'TL', name: 'المراعي حليب طويل الأجل كامل الدسم 2 لتر', price: 9 };
  eq([ruleVerdict(entry('tamimi', twoLitre), product).verdict, ruleVerdict(entry('tamimi', twoLitre), product).reason], [VERDICT.MATCH, 'same_title'], 'the same title in another size matches by the rules');
  const puck = buildProduct({ listing: { id: 'PK', name: 'PUCK MOZZARELLA', brand: 'Puck', size: '900GM', price: 31.95 }, provider: 'prime', match: { brand: false } });
  const triangles = { id: 'PT', name: 'Puck Triangle Cheese 8×120g', brand: 'Puck', price: 5.6 };
  eq([sharesProductWord(triangles, puck), ruleVerdict(entry('danube', triangles), puck).reason], [false, 'other_product'], "any brand: another size naming none of the product's words is another product");
  eq(sharesProductWord({ name: 'جبن موزاريلا 200 غ' }, puck), null, 'no script in common: the judge decides');
  // A judge's no for a size kept from before stays a no.
  const prior = { verdict: VERDICT.REJECT, verdictBy: 'judge', reason: 'other_size', reasonText: '200 ml ≠ 1 L', pack: 1, itemValue: 200, itemUnit: 'ml' };
  const tiny = { id: 'SM', name: 'حليب المراعي صغير', price: 1.5 };
  const keptSize = { byKey: new Map([[listingKey('online', 'tamimi', tiny), prior]]), byCarry: new Map(), owner: new Map(), ownerByCarry: new Map() };
  eq(ruleVerdict(entry('tamimi', tiny), product, { kept: keptSize }).verdict, VERDICT.REJECT, 'a kept size refusal stays refused');

  // A brand the lexicon does not know (Nature Land): a listing naming a brand
  // it knows that the reference does not name is another brand (dry run: the
  // judge called Goody and Maggi "same brand").
  const nature = buildProduct({ listing: { id: 'NL', name: 'زبدة الفول السوداني من ناتشر لاند، 250 غرام - عبوة من قطعة واحدة', price: 31.95 }, provider: 'amazon' });
  eq(nature.brand, null, 'Nature Land is not in the lexicon');
  eq(conflictWith({ name: 'قودي زبدة الفول السوداني 250 جم' }, nature)?.code, 'other_brand', 'Goody is another brand, at any size');
  eq(conflictWith({ name: 'زبدة الفول السوداني ناتشر لاند 500 غرام' }, nature), null, 'a listing naming no brand it knows is left to the rules and the judge');
  const jody = buildProduct({ listing: { id: 'JD', name: 'زبدة الفول السوداني من جودي 340 غرام', price: 20 }, provider: 'amazon' });
  eq([jody.brand, conflictWith({ name: 'قودي زبدة الفول السوداني 340 جم' }, jody)], [null, null], 'a brand the reference spells one letter apart (جودي / قودي) is its own');
  eq(conflictWith({ name: 'قودي زبدة الفول السوداني 250 جم' }, buildProduct({ listing: { id: 'NL', name: 'زبدة الفول السوداني من ناتشر لاند 250 غرام', price: 31.95 }, provider: 'amazon', match: { brand: false } })), null,
    'any brand: Goody is fine');
}

// --- 3. decide ----------------------------------------------------------------------

{
  const best = (key, value) => ({ key, value });
  let s = decideRound({}, { best: best('a', 4.0), target: 4.5, seed: true });
  eq([s.kind, s.inDeal, s.lastAlert.kind], [null, true, 'seed'], 'a deal already there at creation is remembered, not alerted');
  s = decideRound(s, { best: best('a', 4.0), target: 4.5, dealStatus: 'seen-below' });
  eq(s.kind, null, 'the seeded deal stays quiet');
  s = decideRound(s, { best: best('b', 3.79), target: 4.5, dealStatus: 'seen-below' });
  eq(s.kind, 'lower', 'a further 5% drop is news');
  s = decideRound(s, { best: best('b', 3.79), target: 4.5, dealStatus: 'seen-below' });
  eq(s.kind, null, 'the same deal twice: one alert');
  const ep = s.episode;
  s = decideRound(s, { best: best('c', 5.0), target: 4.5, dealStatus: 'seen-above' });
  eq([s.kind, s.inDeal, s.episode], [null, false, ep + 1], 'seen above the target ends the episode');
  s = decideRound(s, { best: best('b', 3.79), target: 4.5, dealStatus: null });
  eq(s.kind, 'target', 'back below after going up: a new alert');

  let g = decideRound({}, { best: best('a', 4.0), target: 4.5 });
  eq(g.kind, 'target', 'first time at the target');
  g = decideRound(g, { best: null, target: 4.5, dealStatus: 'unknown' });
  eq(g.inDeal, true, 'a store that did not answer does not end the deal');
  g = decideRound(g, { best: null, target: 4.5, dealStatus: 'gone' });
  eq(g.inDeal, false, 'gone ends the deal');
  g = decideRound(g, { best: best('a', 4.0), target: 4.5, dealStatus: null });
  eq(g.kind, null, 'gone and back unchanged is not news');

  eq(decideRound({}, { best: best('a', 4.1667), target: 4.1667 }).kind, 'target', 'at the target to the halala is a hit');
  eq(decideRound({}, { best: best('a', 4.3), target: 4.0, closePct: 10 }).kind, 'close', 'within the owner\'s close percent');
  eq(decideRound({}, { best: best('a', 4.5), target: 4.0, closePct: 10 }).kind, null, 'outside the close percent');
  ok(alertId('w', 1, 'k', 'target') !== alertId('w', 2, 'k', 'target'), 'an alert id is per episode');

  const rows = [
    { key: 'u', verdict: VERDICT.UNSURE, value: 3, current: true },
    { key: 'a', verdict: VERDICT.UNSURE, value: 3, current: true, askedAt: 'x' },
    { key: 'o', verdict: VERDICT.UNSURE, value: 3, current: true, verdictBy: 'owner' },
    { key: 'h', verdict: VERDICT.UNSURE, value: 9, current: true },
    { key: 'l', verdict: VERDICT.MATCH, value: 2, current: true },
    { key: 'p', verdict: VERDICT.MATCH, value: null, values: [2, 4], valueNote: 'pack_conflict', current: true },
    { key: 'q', verdict: VERDICT.MATCH, value: null, values: [2, 6], valueNote: 'pack_conflict', current: true },
  ];
  const qs = questionsFrom(rows, 4.5, new Map([['l', 'low']]));
  eq(qs.map((x) => [x.row.key, x.why]), [['l', 'too_low'], ['u', 'identity'], ['p', 'pack']], 'questions: unsure, too low, two packs; never asked twice, never the owner\'s, never above target by the cautious value');

  const open = [
    { id: 'e1', kind: 'target', listingKey: 'gone' },
    { id: 'e2', kind: 'target', listingKey: 'up' },
    { id: 'e3', kind: 'target', listingKey: 'still' },
    { id: 'e4', kind: 'target', listingKey: 'missed1' },
    { id: 'e5', kind: 'target', listingKey: 'missed2' },
    { id: 'e6', kind: 'target', listingKey: 'no' },
  ];
  const now = [
    { key: 'up', verdict: VERDICT.MATCH, value: 5 },
    { key: 'still', verdict: VERDICT.MATCH, value: 4 },
    { key: 'missed1', verdict: VERDICT.MATCH, value: 4, current: false, missingRounds: 1 },
    { key: 'missed2', verdict: VERDICT.MATCH, value: 4, current: false, missingRounds: 2 },
    { key: 'no', verdict: VERDICT.REJECT, value: 4 },
  ];
  eq(endedAlerts(open, now, 4.5), ['e1', 'e2', 'e5', 'e6'], 'alerts end when gone, above, missed twice or rejected');
  // The owner lowers the target from 5.4 to 4.5: an alert raised at 4.75
  // under 5.4 is still on while the offer is; it ends when the offer passes 5.4.
  const raised = [{ id: 'r1', kind: 'lower', listingKey: 'lulu', targetEach: 5.4 }];
  eq(endedAlerts(raised, [{ key: 'lulu', verdict: VERDICT.MATCH, value: 4.75 }], 4.5), [], 'a target change does not end an offer that is still there');
  eq(endedAlerts(raised, [{ key: 'lulu', verdict: VERDICT.MATCH, value: 5.6 }], 4.5), ['r1'], 'it ends above the target it was raised under');

  // A close alert ends above the owner's close line; a newer alert on the same
  // listing ends the older one: one card per listing, one price per link.
  const closeOpen = [{ id: 'c1', kind: 'close', listingKey: 'k', targetEach: 4 }];
  eq(endedAlerts(closeOpen, [{ key: 'k', verdict: VERDICT.MATCH, value: 4.35 }], 4, { closePct: 10 }), [], 'a close alert stays within the close line');
  eq(endedAlerts(closeOpen, [{ key: 'k', verdict: VERDICT.MATCH, value: 4.5 }], 4, { closePct: 10 }), ['c1'], 'and ends above it');
  eq(endedAlerts(closeOpen, [{ key: 'k', verdict: VERDICT.MATCH, value: 9 }], 4), [], 'with no close percent it waits for the listing to go');
  const two = [{ id: 't1', kind: 'target', listingKey: 'k', targetEach: 4 }, { id: 't2', kind: 'target', listingKey: 'm', targetEach: 4 }];
  const both = [{ key: 'k', verdict: VERDICT.MATCH, value: 3.5 }, { key: 'm', verdict: VERDICT.MATCH, value: 3.9 }];
  eq(endedAlerts(two, both, 4, { fresh: [{ id: 'l1', kind: 'lower', listingKey: 'k' }] }), ['t1'], 'a newer alert on the same listing ends the older one');
  eq(endedAlerts(two, both, 4, { fresh: [{ id: 't1', kind: 'target', listingKey: 'k' }] }), [], 'the same alert raised again ends nothing');
  eq(endedAlerts(two, both, 4, { fresh: [{ id: 'q1', kind: 'question', listingKey: 'k' }] }), [], 'a question ends no alert');
  ok(alertId('w', 1, 'k', 'lower', 0.1) !== alertId('w', 1, 'k', 'lower', 0.095), 'each further drop on one listing is its own alert');
  eq(alertId('w', 1, 'k', 'target', 3), alertId('w', 1, 'k', 'target'), 'a target alert id is unchanged');
}

// Questions worth answering (live 2026-12-07: 6 of the first 10 were noise):
// the listing names the watched brand; never under a quarter of the target;
// paper by use; near the owner's target is not "too low"; the owner's yes
// lets a low value alert; an open question ends once it no longer applies.
{
  const uno = buildProduct({ listing: { id: 'U1', name: 'أونو مناديل مطبخ 12×28 عبوة 10+2 مجانًا 12 قطعة', brand: 'أونو', price: 31.99 }, provider: 'panda' });
  eq(uno.brand?.id, 'uno', 'the Uno reference resolves its brand');

  const use = (name, brand = 'Uno') => conflictWith({ name, brand }, uno)?.detail || null;
  eq(use('مناديل طاولة', 'أونو'), 'use: table ≠ kitchen', 'table napkins are not kitchen rolls');
  eq(use('Baby Pure Water Wipes'), 'use: wet ≠ kitchen', 'baby wipes are not kitchen rolls');
  eq(use('Plus Toilet Tissue 2 Ply'), 'use: toilet ≠ kitchen', 'toilet tissue is not kitchen rolls');
  eq(use('Uno Facial Tissues 3 Ply'), 'use: facial ≠ kitchen', 'face tissue is not kitchen rolls');
  eq(use('Uno Kitchen Roll / Maxi Roll / Toilet Roll'), null, 'a flyer naming kitchen AND toilet rolls is left to the judge');
  eq(use('UNO KITCHEN TOWEL 28 CM, 6 + 2 ROLLS'), null, 'a kitchen towel stays');
  eq(use('اونو مناشف  للمطبخ 8لفات'), null, '"for the kitchen" describes a use: never a veto');
  eq(use('مناديل مطبخ للتنظيف وازالة الشحوم، مثالية لسطح الطاولة والمواقد', null), null, '"the table" in a description is no type');
  eq(conflictWith({ name: 'Almarai Long Life Full Fat Milk 1L Kitchen Pack' }, product), null, 'a product that names no use is never vetoed by one');

  eq(namesBrand({ name: 'مناديل تنظيف المطبخ - 80 قطعة', brand: null }, uno), false, 'an Amazon title naming no brand does not name Uno');
  eq(namesBrand({ name: 'Uno Kitchen Roll / Maxi Roll / Toilet Roll', brand: 'Uno' }, uno), true, 'a flyer naming Uno does');
  eq(namesBrand({ name: 'مناديل مطبخ 6 رول من اونو', brand: null }, uno), true, 'so does an Arabic title alone');
  eq(namesBrand({ name: 'anything' }, { ...uno, brand: null }), true, 'a product without a brand is named by anything');

  // Uno's matched values per roll (production 2026-12-08): median 2.63, so
  // a 1.20 deal on a 1.25 target was "too low" and could never alert.
  const peers = [1.499, 1.499, 1.749, 2.061, 2.625, 2.666, 2.781, 2.996, 3.195].map((value, i) => ({ key: `m${i}`, verdict: VERDICT.MATCH, value }));
  const at = (value, target = 1.25, rows = peers) => plausibilityOf([...rows, { key: 'x', verdict: VERDICT.MATCH, value }], { target }).get('x');
  eq([at(1.2, null), at(1.2), at(0.9), at(0.3)], ['low', 'ok', 'low', 'low'], 'within 15% under the owner\'s target is never too low; under a quarter of it always is');
  eq([at(0.2, 1.25, []), at(1.0, 1.25, [])], ['low', null], 'too few peers for the median: only "under a quarter" applies');
  const lowRows = [
    { key: 'j', verdict: VERDICT.MATCH, verdictBy: 'judge', value: 0.8 },
    { key: 'o', verdict: VERDICT.MATCH, verdictBy: 'owner', value: 0.9 },
  ];
  eq(bestOf(lowRows, new Map([['j', 'low'], ['o', 'low']]))?.key, 'o', 'a value too low to trust alerts once the owner said yes, never on the judge\'s word');

  const asked = (rows, plausible = new Map()) => questionsFrom(rows, 1.25, plausible, uno).map((x) => [x.row.key, x.why]);
  eq(asked([
    { key: 'amazon', verdict: VERDICT.UNSURE, value: 0.89, name: 'مناديل مطبخ للتنظيف وازالة الشحوم 40 قطعة', brand: null },
    { key: 'lulu', verdict: VERDICT.UNSURE, value: 0.83, name: 'Uno Kitchen Roll / Maxi Roll / Toilet Roll', brand: 'Uno' },
    { key: 'tiny', verdict: VERDICT.UNSURE, value: 0.05, name: 'Uno Tissues', brand: 'Uno' },
  ]), [['lulu', 'identity']], 'an unsure listing is asked about only when it names the brand, never under a quarter of the target');
  eq(asked([{ key: 'm', verdict: VERDICT.MATCH, value: 0.9, name: 'Kitchen Towels', brand: null }], new Map([['m', 'low']])),
    [['m', 'too_low']], 'a matched listing too low to trust is asked about whatever its title says');

  const named = { name: 'Uno Kitchen Roll', brand: 'Uno', askedAt: '2026-12-07T16:00:00Z' };
  const open = [
    { id: 'q-gone', kind: 'question', listingKey: 'gone' },
    { id: 'q-still', kind: 'question', listingKey: 'still' },
    { id: 'q-rejected', kind: 'question', listingKey: 'rejected' },
    { id: 'q-up', kind: 'question', listingKey: 'up' },
    { id: 'q-failed', kind: 'question', listingKey: 'failed' },
    { id: 'q-missed', kind: 'question', listingKey: 'missed' },
    { id: 'q-nobrand', kind: 'question', listingKey: 'nobrand' },
    { id: 'q-owner', kind: 'question', listingKey: 'owner' },
    { id: 'a-alert', kind: 'target', listingKey: 'rejected' },
  ];
  const rows = [
    { key: 'still', verdict: VERDICT.UNSURE, value: 0.9, ...named },
    { key: 'rejected', verdict: VERDICT.REJECT, value: 0.9, ...named },
    { key: 'up', verdict: VERDICT.UNSURE, value: 1.4, ...named },
    { key: 'failed', verdict: VERDICT.UNSURE, value: 0.9, current: false, missingRounds: 0, ...named },
    { key: 'missed', verdict: VERDICT.UNSURE, value: 0.9, current: false, missingRounds: 2, ...named },
    { key: 'nobrand', verdict: VERDICT.UNSURE, value: 0.9, name: 'مناديل مطبخ', brand: null, askedAt: named.askedAt },
    { key: 'owner', verdict: VERDICT.MATCH, verdictBy: 'owner', value: 0.9, ...named },
  ];
  eq(endedQuestions(open, rows, 1.25, new Map(), uno), ['q-gone', 'q-rejected', 'q-up', 'q-missed', 'q-nobrand', 'q-owner'],
    'an open question ends once gone, settled, above the target or no longer worth asking; a failed store keeps it');
  // A sweep that did not look at the listing (a flyers-only pass, the look
  // after an answer) holds its question to the value it was asked with: a
  // pack read two ways keeps no readings between sweeps.
  const packRow = { key: 'pack', verdict: VERDICT.MATCH, valueNote: 'pack_conflict', value: null, values: [], ...named };
  const packQ = [{ id: 'q-pack', kind: 'question', listingKey: 'pack', value: 1.1 }];
  eq(endedQuestions(packQ, [packRow], 1.25, new Map(), uno, new Set()), [], 'not looked at: its question stays');
  eq(endedQuestions(packQ, [packRow], 1.25, new Map(), uno, new Set(['pack'])), ['q-pack'], 'looked at with no value left: it ends');
}

// --- 4. one watch's life on the memory store -----------------------------------------

const PROFILE_A = 'profile-aaaa-1111';
const PROFILE_B = 'profile-bbbb-2222';

function world() {
  const listings = {
    panda: [{ ...REF }],
    tamimi: [
      { id: 'T1', name: 'المراعي حليب طويل الأجل كامل الدسم 1 لتر × 12', price: 54 },
      { id: 'T3', name: 'المراعي حليب طويل الأجل قليل الدسم 1 لتر', price: 3 },
      { id: 'T5', name: 'Almarai Long Life Full Fat Milk 1L', price: 5.1, barcodes: ['6281007000001'] },
    ],
    danube: [{ id: 'D1', name: 'حليب المراعي 1 لتر', price: 3.5 }],
  };
  const calls = { search: [], judge: 0, judged: [] };
  const answers = { D1: 'unsure', F1: 'yes' };
  const failing = new Set();
  const flyers = [];
  const ctx = {
    priceAlertStore: createMemoryPriceAlertStore(),
    ingestSecret: 'secret',
    searchClient: {
      async search(store, query) {
        calls.search.push(store);
        if (failing.has(store)) throw new Error(`${store} down`);
        return (listings[store] || []).map((l) => ({ ...l }));
      },
    },
    offerStore: { async search() { return flyers.map((r) => ({ ...r })); }, async getByIds(ids) { return flyers.filter((r) => ids.includes(r.id)); } },
    minimartStore: { async liveOffers() { return []; } },
    priceAlertJudge: async (_product, candidates) => {
      calls.judge += 1;
      return {
        results: candidates.map((c) => {
          calls.judged.push(c.listing.id);
          const key = String(c.listing.id).replace(/^offer:/, '').replace(/-.*$/, '');
          return { same: answers[key] || 'no', items: null, item: null, why: 't' };
        }),
      };
    },
  };
  return { ctx, listings, calls, answers, failing, flyers };
}

// The seed holds until the index is complete (2026-12-08): a deal already on
// sale at creation that the judge only settles on the SECOND pass (its first
// answer was lost) is remembered, not alerted.
{
  const { ctx, answers } = world();
  const store = ctx.priceAlertStore;
  answers.D1 = 'yes';
  let lose = true;
  const judge = ctx.priceAlertJudge;
  ctx.priceAlertJudge = async (p, c) => {
    if (lose) throw new Error('judge down');
    return judge(p, c);
  };
  const t0 = new Date('2026-12-07T04:00:00Z');
  await store.createWatch({ id: 'ws', profileId: PROFILE_A, createdAt: t0.toISOString(), product, targetEach: 3.6 });
  const [p1] = await store.claimPasses(t0.toISOString(), { limit: 2 });
  const r1 = await runPass(ctx, {}, p1, { now: t0 });
  let w = await store.getWatch('ws');
  eq([r1.alerted, r1.again, w.seedPending], [[], true, true], 'an index pass the judge could not finish keeps the seed');
  // A round in between never clears the seed either.
  const rr = await runRound(ctx, {}, { id: 'run-x', watchId: 'ws', attempts: 1, leaseToken: 't', result: null }, { now: new Date('2026-12-07T04:02:00Z') });
  w = await store.getWatch('ws');
  eq([rr.alerted, w.seedPending], [[], true], 'a round before the index is complete stays seeded');
  lose = false;
  const t1 = new Date('2026-12-07T04:06:00Z');
  const [p2] = await store.claimPasses(t1.toISOString(), { limit: 2 });
  const r2 = await runPass(ctx, {}, p2, { now: t1 });
  w = await store.getWatch('ws');
  eq([r2.alerted, w.seedPending, w.state.lastAlert?.kind], [[], false, 'seed'], 'the deal the judge settled later was there at creation: seeded, not alerted');
}

// Other sizes go to their own judge (2026-12-08), two votes, never the
// watched size's; a yes is a match valued per litre. Asked at once here
// (`ctx.priceAlertSizesJudge`, as a replay asks); in production the PC
// answers between sweeps (below). With neither the rules alone decide.
{
  const twoLitre = { id: 'T7', name: 'حليب المراعي كامل الدسم 2 لتر', price: 8 };
  const premium2 = { id: 'T8', name: 'Almarai Milk Premium 2L', price: 7 };
  const sandwich2 = { id: 'T9', name: 'Almarai Milk For Sandwich 2L', price: 7 };
  const run = async (sizesJudge) => {
    const { ctx, listings, calls } = world();
    listings.tamimi.push(twoLitre, premium2, sandwich2);
    const sized = { calls: 0, ids: [], products: [] };
    if (!sizesJudge) ctx.priceAlertPcJudge = false;
    ctx.priceAlertSizesJudge = sizesJudge && (async (p, candidates) => {
      sized.calls += 1;
      sized.products.push(p);
      return { results: candidates.map((c) => { sized.ids.push(c.listing.id); return sizesJudge(c.listing); }) };
    });
    const store = ctx.priceAlertStore;
    await store.createWatch({ id: 'wz', profileId: PROFILE_A, createdAt: '2026-12-08T04:00:00Z', product, targetEach: 4.5 });
    const sweep = async (at) => {
      await sweepWatch(ctx, await store.getWatch('wz'), { mode: 'index', stores: ['tamimi'], now: new Date(at) });
      return new Map((await store.listListings('wz')).map((r) => [r.listingId, r]));
    };
    const rows = await sweep('2026-12-08T04:00:00Z');
    return { rows, calls, sized, sweep };
  };
  const yesNo = (l) => ({ same: l.id === 'T8' ? 'no' : 'yes', items: null, item: null, why: l.id === 'T8' ? 'premium line' : 'same milk' });
  const a = await run(yesNo);
  eq([a.sized.calls, [...new Set(a.sized.ids)].sort()], [2, ['T7', 'T8', 'T9']], 'the other sizes go to the judge for other sizes, two votes');
  ok(['T7', 'T8', 'T9'].every((id) => !a.calls.judged.includes(id)), "the watched size's judge never sees another size");
  eq([a.rows.get('T9').verdict, a.rows.get('T9').reason], [VERDICT.UNSURE, 'judge_unsure'], 'two yeses on another size in another form (sandwich): unsure');
  eq([a.rows.get('T7').verdict, a.rows.get('T7').verdictBy, a.rows.get('T7').reason, a.rows.get('T7').value],
    [VERDICT.MATCH, 'judge', 'judge_yes', 4], 'a yes on 2 L at 8.00 is a match at 4.00 a litre');
  eq([a.rows.get('T8').verdict, a.rows.get('T8').reason], [VERDICT.REJECT, 'judge_no'], "the judge's no on another line is a no");
  ok(a.sized.products.every((p) => p.basis?.unit === 'ml'), 'the judge is given the watch with its basis');
  // Kept: the next sweep asks nothing again, and the match holds at 2 L.
  const again = await a.sweep('2026-12-08T16:00:00Z');
  eq([a.sized.calls, again.get('T7').verdict, again.get('T7').value], [2, VERDICT.MATCH, 4], 'kept: not asked again, still a match at 4.00 a litre');
  const b = await run(null);
  eq([b.rows.get('T7').verdict, b.rows.get('T7').reason, b.rows.get('T7').reasonText], [VERDICT.REJECT, 'other_size', '2 L ≠ 1 L, another title'],
    'no judge for other sizes: another title stays out, as before');
  eq([sizesJudgeMode({ priceAlertSizesJudge: async () => null }), sizesJudgeMode({ priceAlertStore: createMemoryPriceAlertStore() }),
    sizesJudgeMode({ priceAlertStore: createMemoryPriceAlertStore(), priceAlertPcJudge: false }), sizesJudgeMode({ priceAlertStore: {} })],
  ['now', 'pc', null, null], 'asked at once, filed for the PC, or neither');
}

// The judge for other sizes on the owner's PC (2026-12-08, pcJudge.js): the
// sets, two votes over lanes in reverse, one judgement per store product.
{
  const chosen = Array.from({ length: 45 }, (_, i) => i);
  const plan = votePlan(chosen);
  eq(plan.map((b) => [b.pass, b.batch.length]), [[0, 20], [0, 20], [0, 5], [1, 20], [1, 20], [1, 5]], 'two votes, batches of 20');
  eq([0, 1].map((pass) => plan.filter((b) => b.pass === pass).flatMap((b) => b.batch).sort((x, y) => x - y)), [chosen, chosen], 'each listing once a vote');
  ok(plan.filter((b) => b.pass === 1).every((b) => !plan.filter((x) => x.pass === 0).some((x) => JSON.stringify(x.batch) === JSON.stringify(b.batch))),
    'the second vote meets other neighbours');
  eq([productHash(product) === productHash({ ...product, queries: ['other'] }), productHash(product) === productHash({ ...product, match: { ...product.match, brand: false } })],
    [true, false], 'a set is tied to what the judge is asked: the ticks, not the search words');
  const cand = (id, price, extra = {}) => ({ store: 'tamimi', key: `on:tamimi:${id}`, listing: { id, name: `حليب المراعي كامل الدسم 2 لتر ${id}`, price }, assortment: null, ...extra });
  const baseOf = (c) => `${c.store}|${String(c.listing.id).split('~v')[0]}`;
  const list = [cand('A~v1', 8), cand('A~v2', 15, { listing: { id: 'A~v2', name: 'حليب المراعي كامل الدسم 2 لتر × 2', price: 15 } }),
    ...Array.from({ length: SET_PRODUCTS }, (_, i) => cand(`P${i}`, 9))];
  const sets = judgeSets(product, list, { baseOf, isDeal: (c) => c.listing.price <= 8 });
  eq(sets.map((x) => [x.priority, x.body.members.length, x.body.requests.length, x.keys.length]), [[0, 60, 6, 61], [1, 1, 2, 1]],
    'up to 60 store products a set (6 requests), a pack size decided with its product, the set with a deal first');
  eq(sets[0].body.members[0].pack.map((p) => p.key), ['on:tamimi:A~v1', 'on:tamimi:A~v2'], 'the other pack size rides along, never asked');
  const asked = buildJudgeRequest(product, list.slice(0, 1).map((c) => ({ store: c.store, listing: c.listing })));
  eq(sets[0].body.requests[0].system, asked.messages[0].content, 'asked exactly as the judge for the watched size is asked');
  ok(sets[0].body.requests[0].user.includes('Size per item: 1 L'), 'the watched size is stated; the code compares other sizes per litre');
  eq(PC_JUDGE, { model: 'claude-opus-5-5', effort: 'high' }, 'Claude Opus 5.5 at effort high (measured 2026-12-08)');
  // Replies → decisions: two yeses a match (the pack size too, its own count
  // unread), a missing vote leaves the product waiting.
  const body = { requests: [{ pass: 0, keys: ['k1', 'k2'] }, { pass: 1, keys: ['k2', 'k1'] }],
    members: [{ key: 'k1', pack: [{ key: 'k1', listing: { id: 'k1', name: 'حليب المراعي كامل الدسم 2 لتر', price: 8 } }, { key: 'k1b', listing: { id: 'k1~v2', name: 'حليب المراعي كامل الدسم 2 لتر × 2', price: 15 } }] },
      { key: 'k2', pack: [{ key: 'k2', listing: { id: 'k2', name: 'Almarai Milk For Sandwich 2L', price: 7 } }] }] };
  const yes = (n) => JSON.stringify({ results: Array.from({ length: n }, (_, i) => ({ i: i + 1, same: 'yes', items: null, itemSize: null, why: 'same' })) });
  eq(decideSet(body, product, [yes(2), yes(2)]).map((d) => [d.key, d.verdict, d.reason]),
    [['k1', 'match', 'judge_yes'], ['k1b', 'match', 'judge_yes'], ['k2', 'unsure', 'judge_unsure']], 'two yeses: a match; sandwich, which the name does not say, stops at unsure');
  eq(decideSet(body, product, [yes(2), null]), [], 'one vote: nothing decided');
  eq(decideSet(body, product, ['not json', yes(2)]), [], 'a reply that cannot be read is no vote');
}

// One other size's life with the PC: filed by a sweep and left waiting, handed
// out once, answered, applied, and the watch alerts on its next minute tick.
{
  const twoLitre = { id: 'T7', name: 'حليب المراعي كامل الدسم 2 لتر', price: 8 };
  const premium2 = { id: 'T8', name: 'Almarai Milk Premium 2L', price: 7 };
  const sandwich2 = { id: 'T9', name: 'Almarai Milk For Sandwich 2L', price: 7 };
  const { ctx, listings, calls } = world();
  listings.tamimi.push(twoLitre, premium2, sandwich2);
  const store = ctx.priceAlertStore;
  await store.createWatch({ id: 'wq', profileId: PROFILE_A, createdAt: '2026-12-08T04:00:00Z', product, targetEach: 4.2 });
  await store.updateWatch('wq', { seedPending: false, indexState: 'ready', indexDueAt: '2026-12-15T04:00:00Z' });
  const rows = async () => new Map((await store.listListings('wq')).map((r) => [r.listingId, r]));
  const r1 = await sweepWatch(ctx, await store.getWatch('wq'), { mode: 'round', stores: ['tamimi'], now: new Date('2026-12-08T05:00:00Z') });
  let m = await rows();
  eq(['T7', 'T8', 'T9'].map((id) => m.get(id).verdict), ['waiting', 'waiting', 'waiting'], 'other sizes wait for the PC');
  ok(['T7', 'T8', 'T9'].every((id) => !calls.judged.includes(id)), "the watched size's judge never sees another size");
  eq([r1.counts.filed, r1.counts.waiting, r1.alerted], [3, 3, []], 'filed: three listings; nothing alerted yet');
  eq([(await store.judgeQueueStats()).sets, (await store.judgeQueueStats()).listings], [1, 3], 'one set');
  const r2 = await sweepWatch(ctx, await store.getWatch('wq'), { mode: 'round', stores: ['tamimi'], now: new Date('2026-12-08T05:05:00Z') });
  eq([r2.counts.filed, (await store.judgeQueueStats()).sets], [0, 1], 'a listing already filed is not filed again');
  eq((await judgeQueue(ctx, { account: 'off', sets: 2, now: new Date('2026-12-08T05:06:00Z') })).sets, [], 'Claude switched off on ops: nothing handed out');
  const q = await judgeQueue(ctx, { account: 'main', sets: 2, now: new Date('2026-12-08T05:06:00Z') });
  eq([q.model, q.effort, q.sets.length, q.sets[0].requests.length, q.waiting.listings], ['claude-opus-5-5', 'high', 1, 2, 3], 'the PC gets the set: two votes');
  eq((await judgeQueue(ctx, { account: 'main', sets: 2, now: new Date('2026-12-08T05:07:00Z') })).sets, [], 'a set handed out is not handed out again while leased');
  eq(await store.getMeta('judge_pc_seen'), '2026-12-08T05:07:00.000Z', 'asking is the heartbeat');
  const set = await store.getJudgeSet(q.sets[0].id);
  const say = { T7: 'yes', T8: 'no', T9: 'yes' };
  const idOf = new Map([twoLitre, premium2, sandwich2].map((l) => [listingKey('online', 'tamimi', l), l.id]));
  const replies = set.body.requests.map((r) => JSON.stringify({ results: r.keys.map((k, i) => ({ i: i + 1, same: say[idOf.get(k)], items: null, itemSize: null, why: 't' })) }));
  eq((await answerJudgeSet(ctx, { id: set.id, replies: [null, null] })).status, 'retry', 'replies that decide nothing: back in the queue');
  const out = await answerJudgeSet(ctx, { id: set.id, replies }, { now: new Date('2026-12-08T05:08:00Z') });
  eq([out.status, out.applied, out.verdicts], ['ok', 3, { match: 1, reject: 1, unsure: 1 }], 'applied');
  m = await rows();
  eq([['T7', 'T8', 'T9'].map((id) => [m.get(id).verdict, m.get(id).verdictBy, m.get(id).reason]), m.get('T7').value],
    [[['match', 'judge', 'judge_yes'], ['reject', 'judge', 'judge_no'], ['unsure', 'judge', 'judge_unsure']], 4], 'a match at 4.00 a litre, a no, and sandwich unsure');
  eq([(await store.judgeQueueStats()).sets, (await store.getWatch('wq')).flyerDueAt], [0, '2026-12-08T05:08:00.000Z'], 'the set is done; the watch decides again on the next tick');
  eq((await answerJudgeSet(ctx, { id: set.id, replies })).status, 'gone', 'a set answered twice is applied once');
  // A sweep that read T7 as waiting before the verdict landed writes it back: the verdict holds.
  await store.upsertListings('wq', [{ ...m.get('T7'), verdict: 'waiting', verdictBy: null, reason: 'judge_waiting', reasonText: null, price: 7.9 }]);
  eq([(await store.getListing('wq', m.get('T7').key)).verdict, (await store.getListing('wq', m.get('T7').key)).price], ['match', 7.9], 'a racing sweep keeps the verdict and brings its price');
  const [pass] = await store.claimPasses('2026-12-08T05:09:00.000Z', { limit: 2 });
  eq(pass?.mode, 'flyers', 'a flyers pass: no store asked');
  const r3 = await runPass(ctx, {}, pass, { now: new Date('2026-12-08T05:09:00Z') });
  const alert = (await store.listEvents(PROFILE_A)).find((e) => e.watchId === 'wq' && e.kind === 'target');
  eq([r3.alerted.length, alert?.listingKey, alert?.value], [1, m.get('T7').key, 3.95], 'the 2 L (7.90 by then: 3.95 a litre) alerts a minute after the PC answered');
  const r4 = await sweepWatch(ctx, await store.getWatch('wq'), { mode: 'round', stores: ['tamimi'], now: new Date('2026-12-08T07:00:00Z') });
  m = await rows();
  eq([r4.counts.filed, m.get('T7').verdict, m.get('T7').reason], [0, 'match', 'kept'], 'the next round keeps the verdict: never asked again');
  // A set asked about the product before the owner changed its ticks is dropped.
  listings.tamimi.push({ id: 'T10', name: 'حليب المراعي كامل الدسم 1.5 لتر', price: 6.5 });
  await sweepWatch(ctx, await store.getWatch('wq'), { mode: 'round', stores: ['tamimi'], now: new Date('2026-12-08T08:00:00Z') });
  const [late] = (await judgeQueue(ctx, { account: 'main', sets: 1, now: new Date('2026-12-08T08:01:00Z') })).sets;
  await store.updateWatch('wq', { productJson: JSON.stringify({ ...product, match: { ...product.match, brand: false } }) });
  eq((await answerJudgeSet(ctx, { id: late.id, replies: late.requests.map(() => yes(1)) })).status, 'dropped', 'the ticks changed since: dropped, never applied');
  eq((await rows()).get('T10').verdict, 'waiting', 'and the listing waits for the next sweep');
  function yes(n) { return JSON.stringify({ results: Array.from({ length: n }, (_, i) => ({ i: i + 1, same: 'yes', items: null, itemSize: null, why: 'same' })) }); }
}

// The PC's routes need the ingest secret.
{
  const { ctx } = world();
  const call = async (path, init = {}) => {
    const req = new Request(`https://x.test${path}`, init);
    const res = await handlePriceAlerts(req, new URL(req.url), ctx, {}, (b, status = 200) => new Response(JSON.stringify(b), { status }));
    return [res.status, await res.json()];
  };
  eq((await call('/price-alerts/judge/queue?sets=2'))[0], 401, 'no secret: no queue');
  eq((await call('/price-alerts/judge/answers', { method: 'POST', body: '{}' }))[0], 401, 'no secret: no answers');
  const [status, q] = await call('/price-alerts/judge/queue?sets=2', { headers: { 'X-Ingest-Secret': 'secret' } });
  eq([status, q.account, q.model, q.sets], [200, 'main', 'claude-opus-5-5', []], 'with the secret: the queue, the account switch, the model');
  eq((await call('/price-alerts/judge/answers', { method: 'POST', headers: { 'X-Ingest-Secret': 'secret' }, body: '{"id":"x"}' }))[0], 400, 'answers need replies');
  const [, ops] = await call('/price-alerts/ops', { headers: { 'X-Ingest-Secret': 'secret' } });
  eq([ops.judge.sets, ops.judge.judging, ops.judge.pcOn, ops.judge.model, ops.judge.account, ops.judge.last],
    [0, 0, true, 'claude-opus-5-5', 'main', null], 'ops: the queue, whether the PC asked lately, the model and the switch');
}

// The ops page (2026-12-08, owner: "show the judge status on the ops page"):
// the queue, what is being judged now, the PC's last ask, and what the judge
// decided today (the Riyadh day) and on the last day before it.
{
  const { ctx, listings } = world();
  listings.tamimi.push({ id: 'T7', name: 'حليب المراعي كامل الدسم 2 لتر', price: 8 }, { id: 'T8', name: 'Almarai Milk Premium 2L', price: 7 });
  const store = ctx.priceAlertStore;
  await store.createWatch({ id: 'wj', profileId: PROFILE_A, createdAt: '2026-12-08T04:00:00Z', product, targetEach: 4.2 });
  await store.updateWatch('wj', { seedPending: false, indexState: 'ready', indexDueAt: '2026-12-15T04:00:00Z' });
  const at = (iso) => ({ now: new Date(iso) });
  const day = (d, rest = {}) => ({ day: d, sets: 0, decided: 0, verdicts: {}, retries: 0, dropped: 0, ...rest });
  let s = await judgeStatus(ctx, at('2026-12-08T05:00:00Z'));
  eq([s.model, s.effort, s.account, s.sets, s.listings, s.judging, s.pcSeenAt, s.pcOn, s.today, s.prev, s.last],
    ['claude-opus-5-5', 'high', 'main', 0, 0, 0, null, false, day('2026-12-08'), null, null], 'nothing yet: an empty day, the PC never asked');
  await sweepWatch(ctx, await store.getWatch('wj'), { mode: 'round', stores: ['tamimi'], ...at('2026-12-08T05:00:00Z') });
  const [leased] = (await judgeQueue(ctx, { account: 'main', sets: 1, ...at('2026-12-08T05:01:00Z') })).sets;
  s = await judgeStatus(ctx, at('2026-12-08T05:02:00Z'));
  eq([s.sets, s.listings, s.judging, s.oldestAt, s.pcOn], [1, 2, 1, '2026-12-08T05:00:00.000Z', true], 'a set leased to the PC is being judged; the PC asked a minute ago');
  s = await judgeStatus(ctx, at('2026-12-08T05:20:00Z'));
  eq([s.judging, s.pcOn], [0, false], 'its lease over, the set waits again; ten minutes without asking: the PC is off');
  const set = await store.getJudgeSet(leased.id);
  const say = new Map([['T7', 'yes'], ['T8', 'no']].map(([id, v]) => [listingKey('online', 'tamimi', { id }), v]));
  const replies = set.body.requests.map((r) => JSON.stringify({ results: r.keys.map((k, i) => ({ i: i + 1, same: say.get(k), items: null, itemSize: null, why: 't' })) }));
  await answerJudgeSet(ctx, { id: set.id, replies: set.body.requests.map(() => null) }, at('2026-12-08T05:03:00Z'));
  await answerJudgeSet(ctx, { id: set.id, replies }, at('2026-12-08T05:04:00Z'));
  s = await judgeStatus(ctx, at('2026-12-08T05:05:00Z'));
  eq([s.sets, s.today, s.prev, s.last],
    [0, day('2026-12-08', { sets: 1, decided: 2, verdicts: { match: 1, reject: 1 }, retries: 1 }), null,
      { at: '2026-12-08T05:04:00.000Z', status: 'ok', listings: 2, decided: 2, verdicts: { match: 1, reject: 1 } }],
    'today: one set sent back, then answered (a match and a no); the last answer');
  s = await judgeStatus(ctx, at('2026-12-08T21:30:00Z'));
  eq([s.today, s.prev?.day, s.prev?.sets], [day('2026-12-09'), '2026-12-08', 1], 'midnight in Riyadh: a new day, the last one kept beside it');
  await store.setMeta('judge_tally', 'not json');
  eq((await judgeStatus(ctx, at('2026-12-09T05:00:00Z'))).today, day('2026-12-09'), 'a tally that cannot be read starts again, never an error');
}

const flyerRow = (id, price) => ({
  id, store: 'othaim', name: 'Almarai Milk 1L', name_ar: 'حليب المراعي 1 لتر', price, currency: 'SAR',
  e_name: 'Almarai Milk 1L', e_name_ar: 'حليب المراعي 1 لتر', e_corroboration: 1, e_brand: 'Almarai', e_size: '1 L',
});

{
  const { ctx, listings, calls, failing, flyers } = world();
  const store = ctx.priceAlertStore;
  const t0 = new Date('2026-12-07T04:00:00Z');
  await store.createWatch({ id: 'w1', profileId: PROFILE_A, createdAt: t0.toISOString(), product, targetEach: 4.5 });

  // Index pass at creation: T1 is already at the target (4.50) → seeded, no alert.
  const [pass] = await store.claimPasses(t0.toISOString(), { limit: 2 });
  eq(pass.mode, 'index', 'a new watch is indexed first');
  const r1 = await runPass(ctx, {}, pass, { now: t0 });
  eq(r1.alerted, [], 'a new watch does not alert on what it already sees');
  eq(r1.asked.length, 1, 'the unsure Danube listing at 3.50 is asked about');
  ok(!calls.search.includes('lulu'), 'Lulu is never called');
  let w = await store.getWatch('w1');
  eq([w.seedPending, w.state.lastAlert.kind, w.state.inDeal], [false, 'seed', true], 'the seed is recorded and cleared');
  eq(w.state.stores.lulu.state, 'blocked', 'Lulu shows as blocked');
  const rows = await store.listListings('w1');
  const by = Object.fromEntries(rows.map((r) => [r.listingId, r]));
  eq([by.P1.verdict, by.T1.verdict, by.T3.verdict, by.T5.verdict, by.D1.verdict], ['match', 'match', 'reject', 'match', 'unsure'], 'verdicts');
  eq(by.T1.value, 4.5, 'T1 per item');
  const judgeCalls = calls.judge;
  ok(judgeCalls >= 2, 'the judge was asked twice for D1 (two votes)');

  // A round with nothing new: no alert, no new question, no judge call.
  const t1 = new Date('2026-12-07T04:30:00Z');
  let r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'round', now: t1 });
  eq([r.alerted, r.asked, calls.judge], [[], [], judgeCalls], 'a quiet round is quiet and asks the judge nothing');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });

  // A further 5% drop: one "lower" alert, once.
  listings.tamimi[0].price = 48;
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'round', now: new Date('2026-12-07T05:00:00Z') });
  eq(r.alerted.length, 1, 'a further drop alerts');
  ok(r.alerted[0].includes('_lower_'), 'as a lower alert');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'round', now: new Date('2026-12-07T05:30:00Z') });
  eq(r.alerted, [], 'the same deal again: no second alert');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });
  // A second further drop on the same listing: an alert of its own, and the
  // first one ends (one card per listing, at today's price).
  const firstLower = (await store.openEvents('w1')).filter((e) => e.kind === 'lower').map((e) => e.id);
  listings.tamimi[0].price = 45;
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'round', now: new Date('2026-12-07T05:40:00Z') });
  eq([r.alerted.length, r.ended], [1, firstLower], 'a second drop alerts again and ends the first');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });

  // A store that fails keeps its listings; only `ok` stores conclude "gone".
  failing.add('tamimi');
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'round', now: new Date('2026-12-07T06:00:00Z') });
  eq([r.state.inDeal, r.retryStores], [true, ['tamimi']], 'a failed store does not end the deal');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });
  failing.delete('tamimi');

  // The price goes back up: the episode ends and the alert is marked ended.
  listings.tamimi[0].price = 60;
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'round', now: new Date('2026-12-07T06:30:00Z') });
  eq(r.state.inDeal, false, 'above the target ends the deal');
  eq(r.ended.length, 1, 'the open alert is ended');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });

  // And back down: a new episode, a new alert.
  listings.tamimi[0].price = 48;
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'round', now: new Date('2026-12-07T07:00:00Z') });
  eq(r.alerted.length, 1, 'back below the target alerts again');
  ok(r.alerted[0].endsWith('_target'), 'as a target alert');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });

  // A flyer the judge says yes to; re-rendered at a new price it keeps its verdict.
  flyers.push(flyerRow('F1', 4.6));
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'flyers', now: new Date('2026-12-07T07:10:00Z') });
  ok(calls.judged.includes('offer:F1'), 'a new flyer offer is judged');
  ok(!calls.search.slice(-1).length || r.counts.seen >= 1, 'flyers mode reads D1 only');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });
  const before = calls.judge;
  flyers.length = 0;
  flyers.push(flyerRow('F1-rerender', 4.4));
  const searchesBefore = calls.search.length;
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'flyers', now: new Date('2026-12-07T07:20:00Z') });
  eq(calls.judge, before, 'a re-rendered flyer at a new price reuses the verdict (no judge call)');
  eq(calls.search.length, searchesBefore, 'flyers mode calls no store');
  const fl = (await store.listListings('w1')).filter((x) => x.source === 'flyer' && x.price === 4.4);
  eq([fl.length, fl[0]?.verdict, fl[0]?.reason], [1, 'match', 'kept'], 'kept by store + title + size');
  await store.updateWatch('w1', { stateJson: JSON.stringify(r.state) });

  // The owner answers the question "yes": Danube at 3.50 becomes the best, a lower alert.
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const call = (method, path, profile, b) => handlePriceAlerts(
    new Request(`https://e.test${path}${path.includes('?') ? '&' : '?'}profile=${profile}`, { method, body: b ? JSON.stringify(b) : undefined, headers: { 'content-type': 'application/json' } }),
    new URL(`https://e.test${path}${path.includes('?') ? '&' : '?'}profile=${profile}`), ctx, {}, json,
  );
  let res = await call('GET', '/price-alerts', PROFILE_A);
  let body = await res.json();
  eq(body.questions.length, 1, 'one open question');
  const qn = body.questions[0];
  res = await call('POST', '/price-alerts/answer?id=w1', PROFILE_B, { key: qn.key, answer: 'yes', question: qn.id });
  eq(res.status, 404, 'another profile cannot answer');
  res = await call('POST', '/price-alerts/answer?id=w1', PROFILE_A, { key: qn.key, answer: 'yes', question: qn.id });
  body = await res.json();
  eq(body.verdict, 'match', 'the owner yes is stored');
  eq(body.alerted.length, 1, 'and alerts when it is the new best');
  res = await call('GET', '/price-alerts', PROFILE_A);
  body = await res.json();
  eq(body.questions.length, 0, 'the answered question is gone');
  // The badge counts what can still be acted on: an ended alert (a migrated
  // v4 one, a deal that ended unseen) is listed as new but not counted.
  const unseenBefore = body.unseen;
  await store.insertEvents([{ id: 'a_old_v4', watchId: 'w1', profileId: PROFILE_A, kind: 'target', value: 5, price: 5, targetEach: 4.5, currency: 'SAR', observedAt: '2026-10-01T04:00:00Z', endedAt: '2026-10-01T04:00:00Z', note: 'v4' }]);
  res = await call('GET', '/price-alerts', PROFILE_A);
  body = await res.json();
  eq([body.alerts.some((a) => a.id === 'a_old_v4' && !a.seen), body.unseen], [true, unseenBefore], 'an ended alert is listed as new, not counted on the badge');
  await store.hideEvent(PROFILE_A, 'a_old_v4');
  const d1 = (await store.listListings('w1')).find((x) => x.listingId === 'D1');
  eq([d1.verdict, d1.verdictBy], ['match', 'owner'], 'owner verdict wins');
  // A later round keeps the owner's verdict whatever the judge would say.
  const judgedBefore = calls.judged.length;
  r = await sweepWatch(ctx, await store.getWatch('w1'), { mode: 'round', now: new Date('2026-12-07T08:00:00Z') });
  eq((await store.listListings('w1')).find((x) => x.listingId === 'D1').verdictBy, 'owner', 'the owner verdict carries through rounds');
  ok(!calls.judged.slice(judgedBefore).includes('D1'), 'the owner-answered listing is never judged again');
}

// An open question ends on its own in the next sweep that no longer finds
// it worth asking (2026-12-08); it is never asked again.
{
  const { ctx, listings } = world();
  const store = ctx.priceAlertStore;
  const t0 = new Date('2026-12-07T04:00:00Z');
  await store.createWatch({ id: 'wq', profileId: PROFILE_A, createdAt: t0.toISOString(), product, targetEach: 4.5 });
  const r1 = await sweepWatch(ctx, await store.getWatch('wq'), { mode: 'index', now: t0 });
  eq(r1.asked.length, 1, 'the unsure Danube listing at 3.50 is asked about');
  await store.updateWatch('wq', { stateJson: JSON.stringify(r1.state), seedPending: false });
  listings.danube[0].price = 5;
  const r2 = await sweepWatch(ctx, await store.getWatch('wq'), { mode: 'round', now: new Date('2026-12-07T05:00:00Z') });
  eq(r2.ended, r1.asked, 'above the target now: its question ends');
  eq((await store.openEvents('wq')).filter((e) => e.kind === 'question'), [], 'and is no longer open');
  await store.updateWatch('wq', { stateJson: JSON.stringify(r2.state) });
  listings.danube[0].price = 3.5;
  const r3 = await sweepWatch(ctx, await store.getWatch('wq'), { mode: 'round', now: new Date('2026-12-07T06:00:00Z') });
  eq(r3.asked, [], 'back at 3.50 it is not asked twice');
}

// A live alert carries what its listing costs now and when that was checked,
// so the card shows the price its link opens (2026-12-08: the owner opened
// alerts and found other prices); an ended one carries nothing.
{
  const { ctx, listings } = world();
  const store = ctx.priceAlertStore;
  await store.createWatch({ id: 'wn', profileId: PROFILE_A, createdAt: '2026-12-07T04:00:00Z', product, targetEach: 4.5 });
  const step = async (iso, mode = 'round') => {
    const r = await sweepWatch(ctx, await store.getWatch('wn'), { mode, now: new Date(iso) });
    await store.updateWatch('wn', { stateJson: JSON.stringify(r.state), seedPending: false });
    return r;
  };
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const list = async () => {
    const u = `https://e.test/price-alerts?profile=${PROFILE_A}`;
    return (await (await handlePriceAlerts(new Request(u), new URL(u), ctx, {}, json)).json()).alerts;
  };
  await step('2026-12-07T04:00:00Z', 'index');
  listings.tamimi[0].price = 48;
  const r = await step('2026-12-07T05:00:00Z');
  eq(r.alerted.length, 1, 'a drop alerts');
  listings.tamimi[0].price = 47;
  await step('2026-12-07T06:00:00Z');
  let a = (await list()).find((x) => x.id === r.alerted[0]);
  eq([a.value, a.now.value, a.now.price, a.now.pack, a.now.checkedAt], [4, 3.9167, 47, 12, '2026-12-07T06:00:00.000Z'],
    'the card has today\'s price (still a deal, no new alert) and when it was read');
  await step('2026-12-07T07:00:00Z');
  a = (await list()).find((x) => x.id === r.alerted[0]);
  eq(a.now.checkedAt, '2026-12-07T07:00:00.000Z', 'a quiet round that saw it again moves the check time on');
  listings.tamimi[0].price = 60;
  await step('2026-12-07T08:00:00Z');
  a = (await list()).find((x) => x.id === r.alerted[0]);
  eq([Boolean(a.endedAt), a.now], [true, undefined], 'above the target it ends and carries no price of today');
}

// Value across sizes (2026-12-08): a 2 L of the watched milk at 8.00 is 4.00
// a litre, the best deal on a 4.50 target; with the size ticked it is another
// size. A row carried unseen is valued again per litre from what it stores.
{
  const { ctx, listings } = world();
  listings.danube = [{ id: 'D2', name: 'المراعي حليب طويل الأجل كامل الدسم 2 لتر', price: 8 }];
  const store = ctx.priceAlertStore;
  for (const [id, p] of [['wv', product], ['wz', sized]]) {
    await store.createWatch({ id, profileId: PROFILE_A, createdAt: '2026-12-07T04:00:00Z', product: p, targetEach: 4.5 });
    await store.updateWatch(id, { seedPending: false });
  }
  await store.upsertListings('wv', [{
    key: 'browser|lulu|L9', store: 'lulu', source: 'browser', listingId: 'L9', name: 'المراعي حليب طويل الأجل كامل الدسم 2 لتر',
    price: 9, pack: 1, itemValue: 2000, itemUnit: 'ml', value: 9, verdict: 'match', verdictBy: 'judge', reason: 'judge_yes',
    firstSeenAt: '2026-12-07T03:00:00.000Z', lastSeenAt: '2026-12-07T03:30:00.000Z',
  }]);
  const rv = await sweepWatch(ctx, await store.getWatch('wv'), { mode: 'index', now: new Date('2026-12-07T04:00:00Z') });
  eq([rv.best.store, rv.best.value, rv.best.item, rv.alerted.length], ['danube', 4, { value: 2000, unit: 'ml' }, 1], 'the 2 L at 4.00 a litre is the deal');
  const [alert] = await store.openEvents('wv');
  eq([alert.itemLabel, alert.value, alert.price], ['1 L', 4, 8], 'the alert is per litre, at the price the store asks');
  const l9 = (await store.listListings('wv')).find((x) => x.listingId === 'L9');
  eq(l9.value, 4.5, 'a carried 2 L row is valued per litre again (9.00 → 4.50)');
  const rz = await sweepWatch(ctx, await store.getWatch('wz'), { mode: 'index', now: new Date('2026-12-07T04:00:00Z') });
  const d2 = (await store.listListings('wz')).find((x) => x.listingId === 'D2');
  eq([d2.verdict, d2.reason, rz.best.store], ['reject', 'other_size', 'tamimi'], 'with the size ticked the 2 L is another size');
}

// The same maker's other item: another barcode on ONE item stops at unsure
// (replay 2026-12-07: Goody light tuna 628101480042 vs Tenderina 628101480047).
{
  const { ctx, listings, answers } = world();
  Object.assign(answers, { S1: 'yes', S3: 'yes', S5: 'yes', S6: 'yes' });
  listings.tamimi = [
    { id: 'S1', name: 'حليب المراعي 1 لتر', price: 3, barcodes: ['6281007000094'] },
    { id: 'S4', name: 'Almarai Long Life Full Fat Milk 1L', price: 5.2, barcodes: ['6281007000001', '6281007000070'] },
    { id: 'S3', name: 'Almarai Milk 1 L', price: 3.1, barcodes: ['6281007000070'] },
  ];
  listings.danube = [
    { id: 'S5', name: 'حليب المراعي 6 × 1 لتر', price: 18, barcodes: ['6281007000063'] },
    { id: 'S6', name: 'حليب المراعي 1 لتر', price: 3.2, barcodes: ['6290001000001'] },
  ];
  const store = ctx.priceAlertStore;
  await store.createWatch({ id: 'ws', profileId: PROFILE_A, createdAt: '2026-12-07T04:00:00Z', product, targetEach: 4.5 });
  await sweepWatch(ctx, await store.getWatch('ws'), { mode: 'index', now: new Date('2026-12-07T04:00:00Z') });
  const by = Object.fromEntries((await store.listListings('ws')).map((x) => [x.listingId, x]));
  eq([by.S1.verdict, by.S1.reason], ['unsure', 'barcode_sibling'], 'the same maker’s other barcode on one item stops at unsure');
  eq(by.S4.verdict, 'match', 'a listing filing the watch’s barcode matches');
  eq(by.S3.verdict, 'match', 'a code that a barcode-matched listing also files is no sibling');
  eq(by.S5.verdict, 'match', 'a pack of several has a barcode of its own: left as it is');
  eq(by.S6.verdict, 'match', 'another maker’s code is left to the judge');

  // A watch on a pack: its single item has a code of its own and is no sibling.
  await store.createWatch({ id: 'wp', profileId: PROFILE_A, createdAt: '2026-12-07T04:00:00Z', product: { ...product, pack: 12 }, targetEach: 4.5 });
  await sweepWatch(ctx, await store.getWatch('wp'), { mode: 'index', now: new Date('2026-12-07T04:00:00Z') });
  const s1 = (await store.listListings('wp')).find((x) => x.listingId === 'S1');
  eq(s1.verdict, 'match', 'a watch on a 12-pack keeps the single item with its own code');
}

// A browser reading left waiting by a failed judge is settled at the next
// round from what the check stored; no browser is opened, its time is kept.
{
  const { ctx, answers, calls } = world();
  answers.L1 = 'yes';
  const store = ctx.priceAlertStore;
  await store.createWatch({ id: 'wb', profileId: PROFILE_A, createdAt: '2026-12-07T04:00:00Z', product, targetEach: 4.5 });
  const judge = ctx.priceAlertJudge;
  ctx.priceAlertJudge = async () => { throw new Error('judge down'); };
  const checkedAt = new Date('2026-12-07T05:00:00Z');
  await sweepWatch(ctx, await store.getWatch('wb'), {
    mode: 'observe', now: checkedAt,
    supplied: { store: 'lulu', complete: false, listings: [{ id: 'L1', name: 'حليب المراعي 1 لتر', price: 4.2, barcodes: [] }] },
  });
  let l1 = (await store.listListings('wb')).find((x) => x.listingId === 'L1');
  eq(l1.verdict, 'waiting', 'a failed judge leaves the browser reading waiting');
  ctx.priceAlertJudge = judge;
  const searched = calls.search.length;
  await sweepWatch(ctx, await store.getWatch('wb'), { mode: 'round', now: new Date('2026-12-07T07:00:00Z') });
  l1 = (await store.listListings('wb')).find((x) => x.listingId === 'L1');
  eq([l1.verdict, l1.price, l1.lastSeenAt], ['match', 4.2, checkedAt.toISOString()], 'the next round settles it and keeps the check’s price and time');
  ok(!calls.search.slice(searched).includes('lulu'), 'and opens no browser (Lulu is never called)');
}

// --- 5. the API: profile walls, targets, duplicates, links ----------------------------

{
  const { ctx } = world();
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  const call = (method, path, profile, b, headers = {}) => {
    const u = `https://e.test${path}${profile ? `${path.includes('?') ? '&' : '?'}profile=${profile}` : ''}`;
    return handlePriceAlerts(new Request(u, { method, body: b ? JSON.stringify(b) : undefined, headers: { 'content-type': 'application/json', ...headers } }), new URL(u), ctx, {}, json);
  };
  let res = await call('POST', '/price-alerts', PROFILE_A, { listing: { ...REF, provider: 'panda' }, targetEach: 6 });
  let body = await res.json();
  eq([res.status, body.suggested], [422, 4.73], 'a target at or above today\'s price is refused with a suggestion');
  res = await call('POST', '/price-alerts/preview', PROFILE_A, { listing: { ...REF, name: 'المراعي حليب طويل الأجل كامل الدسم 1 لتر × 12', price: 54 }, provider: 'panda' });
  body = await res.json();
  eq([body.pack, body.todayEach, body.suggested, body.existing, body.item], [12, 4.5, 4.05, null, { value: 1000, unit: 'ml' }], 'the preview: pack, price per litre, a suggested target');
  eq([body.basis, body.basisLabel, body.match, body.variants.map((v) => v.group)],
    [{ value: 1000, unit: 'ml' }, '1 L', { brand: true, size: false, open: [] }, ['fat', 'freshness']], 'the preview: per litre, the ticks and their defaults');
  res = await call('POST', '/price-alerts', PROFILE_A, { listing: { id: 'z', name: 'حليب', price: 5 }, targetEach: 1 });
  eq(res.status, 422, 'a product whose size cannot be read is refused');
  res = await call('POST', '/price-alerts', PROFILE_A, { listing: { ...REF, provider: 'panda' }, targetEach: 4.5 });
  body = await res.json();
  eq(res.status, 201, 'created');
  const wid = body.watch.id;
  res = await call('POST', '/price-alerts', PROFILE_A, { listing: { ...REF, provider: 'panda' }, targetEach: 4 });
  eq(res.status, 409, 'the same product twice is refused');
  res = await call('POST', '/price-alerts', PROFILE_A, { listing: { id: 'Q9', name: 'Almarai Long Life Full Fat Milk 1L', brand: 'Almarai', price: 5.4 }, provider: 'tamimi', targetEach: 4 });
  eq(res.status, 409, 'the same product from another store is refused too');
  res = await call('GET', '/price-alerts', PROFILE_B);
  eq((await res.json()).watches, [], 'another profile sees nothing');
  for (const [method, path] of [['PATCH', '/price-alerts'], ['DELETE', '/price-alerts'], ['GET', '/price-alerts/listings'], ['POST', '/price-alerts/check']]) {
    res = await call(method, `${path}?id=${wid}`, PROFILE_B, method === 'PATCH' ? { targetEach: 1 } : null);
    eq(res.status, 404, `${method} ${path}: another profile gets 404`);
  }
  res = await call('GET', '/price-alerts', null);
  eq(res.status, 400, 'no profile: 400');
  res = await call('POST', '/price-alerts/run?ids=x', null);
  eq(res.status, 401, 'internal routes need the secret');
  res = await call('PATCH', `/price-alerts?id=${wid}`, PROFILE_A, { targetEach: 4.2 });
  body = await res.json();
  const w = await ctx.priceAlertStore.getWatch(wid);
  eq([body.watch.targetEach, w.seedPending, w.indexState], [4.2, true, 'due'], 'a new target re-seeds and re-indexes');
  res = await call('POST', `/price-alerts/check?id=${wid}`, PROFILE_A);
  eq(res.status, 200, 'check now');
  res = await call('POST', `/price-alerts/check?id=${wid}`, PROFILE_A);
  eq(res.status, 429, 'check now twice in 10 minutes is refused');

  // New ticks: new search words, the judge's answers asked again (the owner's
  // kept), and a fresh start as for a new target.
  await ctx.priceAlertStore.updateWatch(wid, { seedPending: false, indexState: 'ready' });
  await ctx.priceAlertStore.upsertListings(wid, [
    { key: 'k-judge', store: 'tamimi', source: 'online', listingId: 'J', verdict: 'reject', verdictBy: 'judge', reason: 'judge_no' },
    { key: 'k-owner', store: 'tamimi', source: 'online', listingId: 'O', verdict: 'reject', verdictBy: 'owner', reason: 'owner_no' },
  ]);
  res = await call('PATCH', `/price-alerts?id=${wid}`, PROFILE_A, { match: { brand: false } });
  body = await res.json();
  const wm = await ctx.priceAlertStore.getWatch(wid);
  const lm = Object.fromEntries((await ctx.priceAlertStore.listListings(wid)).map((x) => [x.key, x]));
  eq([body.watch.product.match.brand, wm.seedPending, wm.indexState, lm['k-judge'].verdict, lm['k-owner'].verdict],
    [false, true, 'due', 'waiting', 'reject'], 'new ticks: re-seeded, the judge asked again, the owner\'s answer kept');
  ok(wm.product.queries.every((q) => !/المراعي|almarai/i.test(q)), 'and new search words');
  res = await call('PATCH', `/price-alerts?id=${wid}`, PROFILE_A, { match: 'any' });
  eq(res.status, 400, 'ticks must be an object');
  await ctx.priceAlertStore.createWatch({ id: 'wl', profileId: PROFILE_A, createdAt: new Date().toISOString(), product: { ...legacy, listingId: 'legacy' }, targetEach: 4 });
  res = await call('PATCH', '/price-alerts?id=wl', PROFILE_A, { match: { brand: false } });
  eq(res.status, 409, 'a watch made before the basis changes no ticks until it is moved');
  res = await call('POST', '/price-alerts', PROFILE_A, { listing: { id: 'N7', name: 'نادك حليب طازج كامل الدسم 1 لتر', price: 6.5 }, provider: 'noon', targetEach: 5, match: { open: ['fat'] } });
  body = await res.json();
  eq([res.status, body.watch.product.match], [201, { brand: true, size: false, open: ['fat'] }], 'a watch is made with its ticks');

  // Linking a second device: B's watches move to A only with a code A made.
  await ctx.priceAlertStore.createWatch({ id: 'wb', profileId: PROFILE_B, createdAt: new Date().toISOString(), product: { ...product, listingId: 'other' }, targetEach: 3 });
  res = await call('POST', '/price-alerts/link', PROFILE_A);
  const { code } = await res.json();
  ok(/^[A-Z0-9]{6}$/.test(code), 'a 6-character code');
  res = await call('POST', '/price-alerts/link/join', null, { profileId: PROFILE_B, code: 'ZZZZZZ', move: true });
  eq(res.status, 404, 'a wrong code moves nothing');
  res = await call('POST', '/price-alerts/link/join', null, { profileId: PROFILE_B, code, move: true });
  body = await res.json();
  eq([body.profileId, body.moved], [PROFILE_A, 1], 'joined, one watch moved');
  res = await call('POST', '/price-alerts/link/join', null, { profileId: PROFILE_B, code, move: true });
  eq(res.status, 404, 'a code works once');
  res = await call('DELETE', `/price-alerts?id=${wid}`, PROFILE_A);
  eq(res.status, 200, 'deleted by its owner');
}

// --- 6. schedule: the minute tick, retries, the flyer pass ----------------------------

{
  const { ctx, failing, calls, flyers } = world();
  const store = ctx.priceAlertStore;
  await store.createWatch({ id: 'w2', profileId: PROFILE_A, createdAt: '2026-12-06T00:00:00Z', product, targetEach: 4.5 });
  const dispatched = [];
  const nowMs = Date.parse('2026-12-07T04:05:00Z'); // 07:05 Riyadh: the AM slot
  const report = await minuteTick(ctx, { nowMs, dispatch: async (path, ids) => { dispatched.push([path, ids]); return {}; } });
  eq([report.created, report.runs], [1, 1], 'one round run per watch per slot');
  ok(dispatched.some(([p]) => p === '/price-alerts/run'), 'the round runs in a SELF child');
  ok(dispatched.some(([p, ids]) => p === '/price-alerts/index' && /^w2:index:/.test(ids[0])), 'the index pass runs in a SELF child');
  const again = await minuteTick(ctx, { nowMs: nowMs + 60000, dispatch: async () => ({}) });
  eq([again.created, again.runs], [0, 0], 'the same slot is not run twice');

  // A failed store is retried a minute later, alone.
  const [runRow] = await store.recentRuns(5);
  failing.add('noon');
  const claimed = (await store.getRun(runRow.id));
  const line = await runRound(ctx, {}, claimed, { now: new Date(nowMs) });
  eq([line.retryable, line.retryStores], [true, ['noon']], 'noon failed: retry');
  failing.delete('noon');
  const [retry] = await store.claimRuns(new Date(nowMs + 61000).toISOString(), { limit: 3 });
  calls.search.length = 0;
  const done = await runRound(ctx, {}, retry, { now: new Date(nowMs + 61000) });
  eq([...new Set(calls.search)], ['noon'], 'the retry asks only the store that failed');
  eq(done.retryable, false, 'and completes');

  // The flyer pass: starts at the watermark, then marks watches with likely offers.
  let fp = await flyerPass({ ...ctx, enrichmentFeed: { maxRowid: async () => 100, after: async () => [] } }, { now: new Date(nowMs) });
  eq(fp.started, true, 'the first flyer pass starts from now');
  await store.setMeta('flyer_lease', new Date(nowMs).toISOString());
  flyers.push(flyerRow('F7', 4.1));
  fp = await flyerPass({ ...ctx, enrichmentFeed: { maxRowid: async () => 101, after: async (mark) => (mark < 101 ? [{ rowid: 101, id: 'F7' }] : []) } }, { now: new Date(nowMs + 120000) });
  eq(fp.due, ['w2'], 'a new Almarai milk flyer marks the watch');
  eq(await store.getMeta('flyer_watermark'), '101', 'the watermark moves');
  ok(flyerEntry({ ...flyerRow('F8', 4), e_corroboration: 0 }) === null, 'an offer Vision has not served is never used');
}

// --- 7. browser checks keep their address: /watches/observe → v5 -----------------------

{
  const { ctx } = world();
  await ctx.priceAlertStore.createWatch({ id: 'w3', profileId: PROFILE_A, createdAt: '2026-12-06T00:00:00Z', product, targetEach: 4.5 });
  await ctx.priceAlertStore.updateWatch('w3', { seedPending: false });
  const call = (method, path, b) => handleRequest(new Request(`https://engine.test${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: b == null ? undefined : JSON.stringify(b),
  }), ctx);
  const plan = await (await call('GET', `/watches/observe?profile=${PROFILE_A}`)).json();
  eq([plan.stores, plan.watches.map((w) => w.id), plan.watches[0].basis], [['lulu', 'carrefour', 'noon'], ['w3'], { value: 1000, unit: 'ml' }], 'the browser-check plan lists this profile’s watches');
  eq((await (await call('GET', `/watches/observe?profile=${PROFILE_B}`)).json()).watches, [], 'and never another profile’s');
  eq((await call('POST', `/watches/observe?profile=${PROFILE_B}&id=w3`, { store: 'lulu', listings: [] })).status, 404, 'another profile cannot post');
  const res = await call('POST', `/watches/observe?profile=${PROFILE_A}&id=w3`, {
    store: 'lulu', complete: true,
    listings: [{ id: '807168', name: 'المراعي حليب طويل الأجل كامل الدسم 1 لتر × 12', price: 49.2 }],
  });
  const out = await res.json();
  eq([res.status, out.store, out.kept, out.counts.match], [200, 'lulu', 1, 1], 'a Lulu reading is judged like every store');
  eq(out.alerted.length, 1, 'and alerts at 4.10 per litre');
  eq((await call('GET', `/watches?profile=${PROFILE_A}`)).status, 410, 'the old list route is retired');

  // www.noon.com through the owner's browser (2026-12-10): its own rows, apart
  // from the online 'noon' rows (Noon Minutes); a link must stay on www.noon.com.
  const noonRes = await call('POST', `/price-alerts/observe?profile=${PROFILE_A}&id=w3`, {
    store: 'noon', complete: true,
    listings: [
      { id: 'N31429651A', name: 'المراعي حليب طويل الأجل كامل الدسم 1 لتر × 12', price: 48, link: 'https://www.noon.com/saudi-ar/x/N31429651A/p/', inStock: true },
      { id: 'N99', name: 'المراعي حليب طويل الأجل كامل الدسم 1 لتر × 12', price: 47, link: 'https://evil.example/N99' },
    ],
  });
  const noonOut = await noonRes.json();
  eq([noonRes.status, noonOut.store, noonOut.kept], [200, 'noon', 2], 'a noon.com reading is accepted');
  const noonRows = (await ctx.priceAlertStore.listListings('w3')).filter((r) => r.store === 'noon');
  eq(noonRows.map((r) => [r.key, r.source]).sort(), [['br:noon:N31429651A', 'browser'], ['br:noon:N99', 'browser']], 'keyed br:noon:…, source browser');
  eq(noonRows.find((r) => r.key === 'br:noon:N99').link, null, 'a link off www.noon.com is dropped');
  eq((await call('POST', `/price-alerts/observe?profile=${PROFILE_A}&id=w3`, { store: 'amazon', listings: [] })).status, 400, 'a store the browser does not read is refused');
}

console.log(`priceAlert.test: ${passed} passed, 0 failed`);
