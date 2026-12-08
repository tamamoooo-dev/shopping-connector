// Price Alert v5 — unit and end-to-end tests (PRICE-ALERT.md §15).
// Pure core first (quantity, identity, decide), then one watch's life on the
// memory store (sweep, schedule), then the API's profile walls.

import assert from 'node:assert/strict';
import { plausibility, readQuantity, valueOf } from './quantity.js';
import {
  VERDICT, buildProduct, carryKey, combineVotes, conflictWith, judgedVerdict, legacyKey, listingKey, namesBrand,
  parseJudgeReply, ruleVerdict,
} from './identity.js';
import {
  alertId, bestOf, decideRound, endedAlerts, endedQuestions, plausibilityOf, questionsFrom,
} from './decide.js';
import { createMemoryPriceAlertStore } from './store.js';
import { sweepWatch } from './sweep.js';
import { flyerPass, minuteTick, runPass, runRound } from './schedule.js';
import { handlePriceAlerts } from './api.js';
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
  eq(valueOf(small, product).note, 'other_size', 'another item size has no value');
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

// --- 2. identity -------------------------------------------------------------------

{
  const rv = (store, listing, opts) => ruleVerdict(entry(store, listing), product, opts);
  eq(rv('panda', { ...REF }).reason, 'anchor', 'the picked listing is the anchor');
  eq(rv('tamimi', { id: 'X', name: 'المراعي حليب طويل الأجل كامل الدسم 200 مل', price: 1.5 }).reason, 'other_size', 'other size rejects');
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
  eq(judgedVerdict({ id: 'n', name: 'حليب المراعي', price: 2 }, product, { same: 'yes', items: null, item: { value: 200, unit: 'ml' } }).reason, 'other_size', 'the judge reading another size rejects');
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
  eq([body.pack, body.todayEach, body.suggested, body.existing, body.item], [12, 4.5, 4.05, null, { value: 1000, unit: 'ml' }], 'the preview: pack, price per item, a suggested target');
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
  eq([plan.stores, plan.watches.map((w) => w.id)], [['lulu', 'carrefour'], ['w3']], 'the browser-check plan lists this profile’s watches');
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
}

console.log(`priceAlert.test: ${passed} passed, 0 failed`);
