// priceFallback.test.mjs — the vision price fallback: rule, drain, ingest
// lifecycle and real SQL. No network: Mistral and the CDN are scripted.

import assert from 'node:assert/strict';
import {
  checkAgainstDescription,
  consecutiveAgreement,
  decideOneReading,
  decidePrice,
  descriptionNumbers,
  drainPriceFallback,
  priceReading,
} from './priceFallback.js';
import { ingestOffers } from './ingest.js';
import { isUnpriced, pricePendingRow, rowToOffer } from './contract.js';
import { buildMistralPools, createKeyChain } from './mistralKeys.js';
import { MISTRAL_URL } from './enrich.js';
import { createPriceFallbackDispatcher, priceFallbackLanes } from '../scheduler.js';
import { createMemoryMetadataStore, createMemoryOfferStore } from '../storage/local.js';
import { createD1OfferStore } from '../storage/offerStore.js';
import { createSqliteD1 } from '../storage/testSqliteD1.mjs';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const r = (current, old = null) => ({ current, old });
const today = new Date().toISOString().slice(0, 10);
const nextWeek = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

// --- one reading ------------------------------------------------------------------
assert.deepEqual(priceReading({ current_price: 16, old_price: null }), r(16));
assert.deepEqual(priceReading({ current_price: '39.96', old_price: 43.95 }), r(39.96, 43.95));
assert.equal(priceReading({ current_price: 0 }), null, 'zero is not a price');
assert.equal(priceReading({ current_price: null }), null);
assert.equal(priceReading({ current_price: 'abc' }), null);
assert.equal(priceReading({ current_price: 21.95, old_price: 11.5 }), null, 'old must be higher');
assert.equal(priceReading(null), null);

// --- consecutive agreement: the approved examples ----------------------------------
assert.equal(consecutiveAgreement([r(16)]), null, 'a single reading is never enough');
assert.equal(consecutiveAgreement([r(16), r(16)]).current, 16);
assert.equal(consecutiveAgreement([r(16), r(18), r(18)]).current, 18);
assert.equal(consecutiveAgreement([r(16), r(18), r(15), r(18), r(18)]).current, 18);
assert.equal(consecutiveAgreement([r(16), r(18), r(16), r(18)]), null, 'no consecutive pair -> reject');
assert.equal(consecutiveAgreement([r(16), null, r(16)]), null, 'an invalid reading breaks the run');
assert.equal(consecutiveAgreement([r(16), r(16.005)]).current, 16.005, 'within 0.01 agrees');
assert.equal(consecutiveAgreement([r(16), r(16.02)]), null, 'beyond 0.01 does not');
assert.deepEqual(consecutiveAgreement([r(30, 44.99), r(30, 44.99)]), { current: 30, old: 44.99, at: 2 });
assert.equal(consecutiveAgreement([r(30, 44.99), r(30)]).old, null, 'old kept only if both agree');

// --- the D4D description check (shapes copied from live D4D descriptions) --------
const riceDesc = '43.95 39,96 ال noora indian mazza sella rice $ 39.96 أرز نورا مازا سيلا الهندي 10 كج noora indian mazza sella rce 10kg';
assert.deepEqual(descriptionNumbers('farm milk 1.8kg 25.96'), [25.96], 'sizes are not prices');
assert.deepEqual(descriptionNumbers('٣٣٫٩٥ ريال'), [33.95], 'Arabic-Indic digits');
assert.deepEqual(checkAgainstDescription(riceDesc, r(39.96, 43.95)), { ok: true, current: 39.96, old: 43.95 });
assert.deepEqual(checkAgainstDescription(riceDesc, r(39.96)), { ok: true, current: 39.96, old: null });
assert.equal(checkAgainstDescription(riceDesc, r(43.95)).reason, 'lower_price_in_description',
  'the crossed-out price agreed as current is caught');
assert.equal(checkAgainstDescription(riceDesc, r(41.5)).reason, 'current_not_in_description');
assert.deepEqual(checkAgainstDescription(riceDesc, r(39.96, 55)), { ok: true, current: 39.96, old: null },
  'an unsupported old price is dropped, never kept');

// The known historical failure: crop 8 read 44.99 (the WAS price) on 5/5 readings.
const diapersDesc = 'fine baby diaper 5 maxi jumbo 40\'s 11-18kg 44.99 30.00';
const stableSwap = decidePrice([r(44.99), r(44.99), r(44.99)], diapersDesc);
assert.equal(stableSwap.status, 'rejected', 'stable agreement on the crossed-out price is rejected');
assert.equal(stableSwap.reason, 'lower_price_in_description');
assert.deepEqual(decidePrice([r(30, 44.99), r(30, 44.99)], diapersDesc), { status: 'accepted', price: 30, oldPrice: 44.99 });
assert.equal(decidePrice([r(30), r(31), r(30), r(31)], diapersDesc).reason, 'no_agreement');

// --- Othaim, flyer 817205 / 814028 (2026-12-16): live D4D descriptions --------------
// D4D writes Othaim's raised halalas with a dash: "24-99" is 24.99.
const gladeDesc = '1 free per pack معطر جو جلید ورد glade air freshener rose 37.99 24-99';
assert.deepEqual(descriptionNumbers(gladeDesc), [1, 37.99, 24.99], '"24-99" reads as 24.99');
assert.deepEqual(descriptionNumbers('signal fruity kids 2-6 2-6 signal 50ml each 15.99 10-99'), [2, 6, 2, 6, 15.99, 10.99],
  'a dash before ONE digit is not a decimal (ages 2-6)');
assert.deepEqual(descriptionNumbers('fairy dishwashing tablets -0-6-6-0 45pcs each 97.99 50'), [0, 6, 6, 0, 97.99, 50].filter((n) => n > 0),
  'a run of dashes is not a price');
assert.deepEqual(checkAgainstDescription(gladeDesc, r(24.99, 37.99)), { ok: true, current: 24.99, old: 37.99 },
  'the price Mistral read right (refused before as current_not_in_description) is accepted');
assert.equal(checkAgainstDescription(gladeDesc, r(37.99)).reason, 'lower_price_in_description',
  'the crossed-out 37.99 is still caught, now that 24-99 is a price');
// A lower WHOLE-riyal price right after the candidate: Gento went live at 57.99, the flyer says 40.
const gentoDesc = 'gento detergent blue original scent power of 28 التكيس 7kg per bag 57.99 40\nothaim markets';
assert.equal(checkAgainstDescription(gentoDesc, r(57.99)).reason, 'lower_price_in_description', 'Gento: 57.99 is the crossed-out price');
assert.deepEqual(checkAgainstDescription(gentoDesc, r(40, 57.99)), { ok: true, current: 40, old: 57.99 });
assert.deepEqual(checkAgainstDescription(gentoDesc, r(40)), { ok: true, current: 40, old: null }, 'a lower price BEFORE the candidate is not a swap');
assert.deepEqual(checkAgainstDescription('qamra bbq grill للحبة each 55 40', r(40, 55)), { ok: true, current: 40, old: 55 });
assert.equal(checkAgainstDescription('trolley each 200 150 100', r(200)).reason, 'lower_price_in_description');
// Al Wafa's Nikai TV (live): 899 is the price; "#849" lines later is a reward code, not a price after it.
const nikaiDesc = 'nikai\n43"\nmonthly payment\n1099\nnow\n224.75 4 899\nالمكافآت الوفاء\nrewards\n#849\nnikai 43in smart led tv';
assert.deepEqual(checkAgainstDescription(nikaiDesc, r(899, 1099)), { ok: true, current: 899, old: 1099 });
assert.deepEqual(checkAgainstDescription(nikaiDesc, r(899)), { ok: true, current: 899, old: null }, 'the next number must be on the same line');

// A unit ends where its word ends: these are prices, not 4.75 ml / 23.99 g / 8.99 l.
assert.deepEqual(descriptionNumbers('5.99 freshly fucked 4-75 ملوخية مونتانا'), [5.99, 4.75], 'ملوخية is not مل');
assert.deepEqual(descriptionNumbers('500ml each 45.75 23-99 غسول فم'), [45.75, 23.99], 'غسول is not غ');
assert.deepEqual(descriptionNumbers('fairy 8.99 lemon 10 large'), [8.99, 10], 'lemon is not l');
assert.deepEqual(descriptionNumbers('tuna 3 حبات 90 غ 1.5 كيلو 2 كيلوجرام 2x750ml 1.5l'), [], 'real units still are units');
assert.deepEqual(decideOneReading({ current_price: 4.75, old_price: 5.99 }, 'montana molokhia 5.99 freshly 4-75 ملوخية مونتانا').price, 4.75);

// --- one reading (Claude on the PC) ----------------------------------------------------
assert.deepEqual(decideOneReading({ current_price: 40, old_price: 57.99 }, gentoDesc),
  { status: 'accepted', price: 40, oldPrice: 57.99, reading: r(40, 57.99) }, 'one reading is enough for Claude');
assert.equal(decideOneReading({ current_price: 57.99, old_price: null }, gentoDesc).reason, 'lower_price_in_description');
assert.equal(decideOneReading({ current_price: 41 }, gentoDesc).reason, 'current_not_in_description', 'D4D must still print it');
assert.equal(decideOneReading({}, gentoDesc).reason, 'no_price_read', 'an empty reading prices nothing');
assert.equal(decideOneReading(undefined, gentoDesc).reason, 'no_price_read');
assert.equal(decideOneReading({ current_price: 40 }, null).reason, 'current_not_in_description', 'no description: refused');

// --- the old-price anchor (owner 2026-12-16): D4D garbled the sale price ---------------
{
  // Aljazera's D4D text: the old price clean, the sale price garbled ("8.9", "1999").
  const aquafina = 'أكوافينا مياه الشرب (٣٠ * ٣٣٠ مل) aquafina bottled drinking water 30 x 330ml 13.50 8.9\naljazera';
  const paratha = 'الكبير خبز براتا عادي (٢٠ * ٤٠٠ غ) al kabeer plain paratha 20.99 1599';
  assert.deepEqual(decideOneReading({ current_price: 8.99, old_price: 13.5 }, aquafina),
    { status: 'accepted', price: 8.99, oldPrice: 13.5, reading: r(8.99, 13.5), anchor: 'old_price' }, 'the printed old price anchors it');
  assert.equal(decideOneReading({ current_price: 15.99, old_price: 20.99 }, paratha).price, 15.99);
  assert.equal(decideOneReading({ current_price: 8.99 }, aquafina).reason, 'current_not_in_description', 'no old price read: still refused');
  assert.equal(decideOneReading({ current_price: 8.99, old_price: 14.5 }, aquafina).reason, 'current_not_in_description', 'old price not printed: refused');
  assert.equal(decideOneReading({ current_price: 3, old_price: 13.5 }, aquafina).reason, 'current_not_in_description', 'over 75% off: refused');
  assert.equal(decideOneReading({ current_price: 3.375, old_price: 13.5 }, aquafina).price, 3.38, '75% off exactly still stands');
  assert.equal(decideOneReading({ current_price: 300, old_price: 330 }, aquafina).reason, 'current_not_in_description', 'a size (330 ml) is no old price');
  assert.equal(decideOneReading({ current_price: 57.99, old_price: 60 }, gentoDesc).reason, 'lower_price_in_description', 'the swap check is untouched');
}

// --- the key pool: its own keys first, then the shared pool (2026-09-24) -----------
{
  const pools = buildMistralPools({ MISTRAL_API_KEY: 'legacy', MISTRAL_OCR_API_KEY: 'ocr', MISTRAL_SMALL_API_KEY: 'small' });
  assert.deepEqual(pools.ministral14.filter((s) => s.key).map((s) => s.key), ['small', 'legacy', 'ocr'],
    'with no Ministral secret set, every other configured key serves it (one shared pool)');
  assert.ok(pools.ministral14.every((s) => s.model === 'ministral-14b-2512'), 'the model is always Ministral 14B');
  const mine = buildMistralPools({ MINISTRAL_14B_API_KEY_1: 'mine', MISTRAL_SMALL_API_KEY: 'small' });
  assert.deepEqual(mine.ministral14.filter((s) => s.key).map((s) => s.key), ['mine', 'small'], 'its own key is tried first');
  const three = buildMistralPools({ MINISTRAL_14B_API_KEY_1: 'a', MINISTRAL_14B_API_KEY_2: 'b', MINISTRAL_14B_API_KEY_3: 'c' });
  assert.deepEqual(three.ministral14.map((s) => s.key), ['a', 'b', 'c']);
}

// --- the drain, end to end with a scripted CDN + Mistral --------------------------
const CROP = (id) => `https://cdn.test/${id}.jpg`;
function harness(script, { cropStatus = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    if (url.startsWith('https://cdn.test/')) {
      const id = url.slice('https://cdn.test/'.length, -4);
      const status = cropStatus[id] || 200;
      return new Response(status === 200 ? new Uint8Array([1, 2, 3]) : 'gone', { status, headers: { 'content-type': 'image/jpeg' } });
    }
    assert.equal(url, MISTRAL_URL);
    const body = JSON.parse(init.body);
    calls.push({ model: body.model, temperature: body.temperature, auth: init.headers.authorization });
    const next = script.shift(); // one item per drain call: one reading queue
    if (next && next.status) return new Response(next.body || 'err', { status: next.status });
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(next) } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  return { calls, fetchImpl };
}
async function drainOne(offerStore, readings, extra = {}) {
  const { calls, fetchImpl } = harness([...readings], extra);
  const keyChain = createKeyChain(buildMistralPools({ MINISTRAL_14B_API_KEY_1: 'k1', MINISTRAL_14B_API_KEY_2: 'k2' }).ministral14, { log: () => {} });
  const report = await drainPriceFallback({ offerStore, keyChain }, {
    model: 'ministral-14b-2512', currentOn: today, limit: 1, maxReadings: 6, temperature: 0.3, fetchImpl,
    failover: { sleepImpl: async () => {} }, ...extra.opts,
  });
  return { report, calls };
}
const rawFor = (id, description) => ({
  offerId: id, flyerRef: '777', pageRef: 'p1', price: '0.000', wasPrice: '0.000', description,
  imageUrl: CROP(id), validFrom: today, validTo: nextWeek, storeWords: ['Test Store'],
});
async function queued(id, description) {
  const offerStore = createMemoryOfferStore();
  await offerStore.upsertPricePending([pricePendingRow(rawFor(id, description), { store: 'shop', region: 'central', source: 'd4d', detectedAt: '2026-09-24T06:00:00.000Z' })]);
  return offerStore;
}
const P = (current_price, old_price = null) => ({ name_en: 'x', current_price, old_price });

{
  // 16 -> 18 -> 15 -> 18 -> 18 : accept 18 (and it is printed in the description)
  const store = await queued('A', 'kasih liquid jameed 1kg 22.50 18.00');
  const { report, calls } = await drainOne(store, [P(16), P(18), P(15), P(18), P(18)]);
  assert.equal(report.accepted, 1);
  assert.equal(report.readings, 5);
  assert.ok(calls.every((c) => c.model === 'ministral-14b-2512' && c.temperature === 0.3), 'Ministral 14B only, at the set temperature');
  assert.ok(calls.every((c) => c.auth === 'Bearer k1' || c.auth === 'Bearer k2'), 'only the Ministral pool keys are used');
  const offer = rowToOffer(await store.getById('shop:central:d4d:A'));
  assert.equal(offer.price, 18);
  assert.equal(offer.priceSource, 'vision');
  const [p] = await store.pricePendingByIds(['shop:central:d4d:A']);
  assert.equal(p.status, 'accepted');
  assert.deepEqual(JSON.parse(p.audit_json).readings.map((x) => x[0]), [16, 18, 15, 18, 18]);
  assert.equal((await store.listPricePending({ currentOn: today })).length, 0, 'decided once, never re-read');
}
{
  // 16 -> 18 -> 16 -> 18 -> 16 -> 18 : bound reached without agreement -> rejected, no offer
  const store = await queued('B', 'x 16.00 18.00');
  const { report } = await drainOne(store, [P(16), P(18), P(16), P(18), P(16), P(18)]);
  assert.equal(report.rejected, 1);
  assert.equal(report.readings, 6, 'stops at the maximum');
  assert.equal(report.reasons.no_agreement, 1);
  assert.equal(await store.getById('shop:central:d4d:B'), null, 'no guessed price stored');
}
{
  // stable swap: agrees on the crossed-out price -> rejected by the description
  const store = await queued('C', 'fine baby diaper 44.99 30.00');
  const { report } = await drainOne(store, [P(44.99), P(44.99)]);
  assert.equal(report.rejected, 1);
  assert.equal(report.reasons.lower_price_in_description, 1);
  assert.equal(await store.getById('shop:central:d4d:C'), null);
}
{
  // a candidate the description does not print -> rejected
  const store = await queued('D', 'toblerone 6x100gm 32.96 39.95');
  const { report } = await drainOne(store, [P(33), P(33)]);
  assert.equal(report.reasons.current_not_in_description, 1);
}
{
  // a 500 on the first key is retried on the second at once (2026-09-30)
  const store = await queued('E2', 'x 9.95');
  const { report, calls } = await drainOne(store, [{ status: 500 }, P(9.95), P(9.95)]);
  assert.equal(report.accepted, 1, 'the healthy key finishes the item');
  assert.deepEqual(calls.map((c) => c.auth), ['Bearer k1', 'Bearer k2', 'Bearer k2'],
    'the failing key rests, later readings go straight to the healthy key');
}
{
  // transient provider error on EVERY key: deferred, counted, and rejected after the bound
  const store = await queued('E', 'x 9.95');
  for (let i = 1; i <= 3; i += 1) {
    const { report } = await drainOne(store, [{ status: 500 }, { status: 500 }]);
    const [p] = await store.pricePendingByIds(['shop:central:d4d:E']);
    assert.equal(p.attempts, i);
    if (i < 3) { assert.equal(report.deferred, 1); assert.equal(p.status, 'pending'); }
    else { assert.equal(report.reasons.transient_exhausted, 1); assert.equal(p.status, 'rejected'); }
  }
}
{
  // unknown model / bad request (every key rejects it): the drain STOPS; the
  // item stays pending untouched
  const store = await queued('F', 'x 9.95');
  const { report } = await drainOne(store, [{ status: 400, body: 'invalid model' }, { status: 400, body: 'invalid model' }]);
  assert.equal(report.stopped, 'model_or_keys_unavailable');
  const [p] = await store.pricePendingByIds(['shop:central:d4d:F']);
  assert.equal(p.status, 'pending');
  assert.equal(p.attempts, 0);
}
{
  // the crop is gone for good -> rejected without any model call
  const store = await queued('G', 'x 9.95');
  const { report, calls } = await drainOne(store, [P(9.95), P(9.95)], { cropStatus: { G: 404 } });
  assert.equal(report.reasons.crop_missing, 1);
  assert.equal(calls.length, 0);
}
{
  // no model configured -> inert
  const store = await queued('H', 'x 9.95');
  const { report } = await drainOne(store, [P(9.95), P(9.95)], { opts: { model: '' } });
  assert.equal(report.skipped, 'no_model');
  assert.equal((await store.pricePendingByIds(['shop:central:d4d:H']))[0].status, 'pending');
}
{
  // the subrequest budget is never overrun: an item that cannot finish is not started
  const store = await queued('I', 'x 9.95');
  const { report } = await drainOne(store, [P(9.95), P(9.95)], { opts: { subrequestBudget: 5 } });
  assert.equal(report.readings, 0);
  assert.equal((await store.pricePendingByIds(['shop:central:d4d:I']))[0].status, 'pending');
}

// --- ingest lifecycle: priced path unchanged, queue, rebuild, D4D wins ---------------
{
  const offerStore = createMemoryOfferStore();
  let feed = [];
  const ctx = {
    registry: { shop: { id: 'shop', regions: { central: { store: 'shop-1', city: 'riyadh' } } } },
    metadataStore: createMemoryMetadataStore(),
    objectStore: { get: async () => null },
    offerStore,
    offersSource: { name: 'd4d', async listOffers() { return feed; } },
  };
  const priced = { ...rawFor('P1', 'priced product 10.00'), price: 10, wasPrice: 12 };
  const unpriced = rawFor('U1', 'jameed 1kg 22.50 18.00');
  feed = [priced, unpriced, { ...rawFor('U2', 'no crop'), imageUrl: null }];

  let report = await ingestOffers(ctx, { store: 'shop' });
  let line = report.targets[0];
  assert.deepEqual(line.errors, []);
  assert.equal(line.stored, 1, 'only the D4D-priced record is an offer');
  assert.equal(line.unpriced, 1);
  assert.equal(line.dropped, 1, 'an unpriced record with no crop cannot be read');
  assert.equal(rowToOffer(await offerStore.getById('shop:central:d4d:P1')).priceSource, null, 'D4D path unchanged');
  assert.equal((await offerStore.listPricePending({ currentOn: today })).length, 1);

  // the fallback accepts 18; the NEXT ingest rebuilds it as a normal offer
  await offerStore.resolvePricePending('shop:central:d4d:U1', { status: 'accepted', price: 18, oldPrice: 22.5, at: 'now' });
  report = await ingestOffers(ctx, { store: 'shop' });
  line = report.targets[0];
  assert.equal(line.visionPriced, 1);
  assert.equal(line.stored, 2);
  let u1 = rowToOffer(await offerStore.getById('shop:central:d4d:U1'));
  assert.deepEqual([u1.price, u1.oldPrice, u1.priceSource], [18, 22.5, 'vision']);
  assert.equal((await offerStore.pricePendingByIds(['shop:central:d4d:U1']))[0].status, 'accepted', 're-ingest keeps the decision');

  // D4D later publishes a price for it -> D4D wins, the row is D4D's again
  feed = [priced, { ...unpriced, price: 17.5, wasPrice: 22.5 }];
  await ingestOffers(ctx, { store: 'shop' });
  u1 = rowToOffer(await offerStore.getById('shop:central:d4d:U1'));
  assert.deepEqual([u1.price, u1.priceSource], [17.5, null]);

  // a pending item D4D has priced is no longer drained
  const pendingOnly = rawFor('U3', 'x 5.00');
  feed = [pendingOnly];
  await ingestOffers(ctx, { store: 'shop' });
  assert.equal((await offerStore.listPricePending({ currentOn: today })).length, 1);
  feed = [{ ...pendingOnly, price: 5 }];
  await ingestOffers(ctx, { store: 'shop' });
  assert.equal((await offerStore.listPricePending({ currentOn: today })).length, 0, 'D4D-priced items leave the queue');

  // a failing queue write never fails the ingest
  offerStore.upsertPricePending = async () => { throw new Error('no such table: price_pending'); };
  feed = [priced, rawFor('U4', 'x 3.00')];
  report = await ingestOffers(ctx, { store: 'shop' });
  assert.deepEqual(report.targets[0].errors, []);
  assert.equal(report.totals.failed, 0);
  assert.match(report.targets[0].priceFallbackError, /no such table/);
}
assert.equal(isUnpriced({ price: '0.000' }), true);
assert.equal(isUnpriced({ price: 9.95 }), false);

// --- real SQL: schema.sql + the D1 store --------------------------------------------
{
  const { db, close } = createSqliteD1(['schema.sql']);
  const store = createD1OfferStore(db);
  const built = { store: 'shop', region: 'central', source: 'd4d', detectedAt: '2026-09-24T06:00:00.000Z' };
  const row = pricePendingRow(rawFor('S1', 'x 9.95'), built);
  await store.upsertPricePending([row]);
  assert.equal((await store.listPricePending({ currentOn: today })).length, 1);
  await store.resolvePricePending(row.id, { status: 'accepted', price: 9.95, oldPrice: null, audit: { readings: [[9.95, null], [9.95, null]] }, at: 'now' });
  await store.upsertPricePending([{ ...row, raw_json: '{"refreshed":true}' }]);
  const [kept] = await store.pricePendingByIds([row.id]);
  assert.equal(kept.status, 'accepted', 'a re-ingest never resets a decision');
  assert.equal(kept.raw_json, '{"refreshed":true}');
  assert.equal((await store.listPricePending({ currentOn: today })).length, 0);

  // the offers upsert carries price_source both ways
  const base = {
    id: 'shop:central:d4d:S2', store: 'shop', region: 'central', source: 'd4d', offer_id: 'S2', flyer_ref: '1',
    page_ref: null, brochure_id: null, page_index: null, edition: null, name: 'n', name_ar: null, price: 5,
    old_price: null, currency: 'SAR', category_id: null, category: null, image_url: null, source_url: null,
    valid_from: today, valid_to: nextWeek, detected_at: 'now', search_text: 'n', identity: null, brand_slug: null,
  };
  await store.upsertMany([{ ...base, price_source: 'vision' }]);
  assert.equal((await store.getById(base.id)).price_source, 'vision');
  await store.upsertMany([base]);
  assert.equal((await store.getById(base.id)).price_source, null, 'a D4D upsert takes the row back');

  // attempts + bounded rejection
  const t = pricePendingRow(rawFor('S3', 'x'), built);
  await store.upsertPricePending([t]);
  await store.markPricePendingAttempt(t.id, { reason: 'transient', reject: false, at: 'now' });
  await store.markPricePendingAttempt(t.id, { reason: 'transient', reject: true, at: 'now' });
  const [tt] = await store.pricePendingByIds([t.id]);
  assert.deepEqual([tt.attempts, tt.status], [2, 'rejected']);
  assert.equal(await store.prunePricePendingBefore('2099-01-01'), 2); // S1 + S3 (S2 is an offer)
  close();
}
{
  // Upgrade path: the migration applies to a pre-fallback offers table.
  const legacy = new DatabaseSync(':memory:');
  legacy.exec(`CREATE TABLE offers (id TEXT PRIMARY KEY, price REAL NOT NULL, brand_slug TEXT);
               INSERT INTO offers VALUES ('old', 9.95, NULL);`);
  legacy.exec(readFileSync('migrate-2026-09-24-price-fallback.sql', 'utf8'));
  assert.equal(legacy.prepare(`SELECT price_source FROM offers WHERE id = 'old'`).get().price_source, null,
    'every existing row keeps meaning "source price"');
  legacy.prepare(`INSERT INTO price_pending (id, store, region, source, offer_id, image_url, raw_json, detected_at)
                  VALUES ('p', 's', 'r', 'd4d', '1', 'u', '{}', 'now')`).run();
  assert.throws(() => legacy.prepare(`UPDATE price_pending SET status = 'guessed' WHERE id = 'p'`).run(), /CHECK constraint failed/);
  legacy.close();
}

// --- rate limits are the provider's, never the item's (2026-09-24) ---------------
{
  // Before: every drain that hit 429 counted an attempt, and the third one
  // rejected an item that was never read. Now: no attempt, pending, run ends.
  const store = await queued('RL', 'x 9.95');
  for (let i = 0; i < 4; i += 1) {
    const { report } = await drainOne(store, Array.from({ length: 10 }, () => ({ status: 429, body: '{"message":"Rate limit exceeded","type":"rate_limited","code":"1300"}' })));
    assert.equal(report.yielded, 'rate_limited');
    assert.equal(report.deferred, 1);
    assert.equal(report.rejected, 0);
    assert.equal(report.stopped, undefined, 'a throttled provider is not a broken one');
  }
  const [p] = await store.pricePendingByIds(['shop:central:d4d:RL']);
  assert.equal(p.status, 'pending');
  assert.equal(p.attempts, 0, 'no attempt was spent on the throttle');
}
{
  // Every key has spent this minute's window: the drain starts nothing.
  const store = await queued('RW', 'x 9.95');
  const { calls, fetchImpl } = harness([P(9.95), P(9.95)]);
  const keyChain = createKeyChain(['k1', 'k2'], { log: () => {} });
  keyChain.markRateLimited(0, Date.now() + 30_000);
  keyChain.markRateLimited(1, Date.now() + 30_000);
  const report = await drainPriceFallback({ offerStore: store, keyChain }, {
    model: 'ministral-14b-2512', currentOn: today, limit: 5, fetchImpl,
  });
  assert.equal(report.yielded, 'rate_window');
  assert.equal(calls.length, 0);
  assert.equal(report.subrequests, 0, 'not even the crop is fetched');
}
{
  // A lane past its deadline starts no new item; the item waits, untouched.
  const store = await queued('DL', 'x 9.95');
  const { report } = await drainOne(store, [P(9.95), P(9.95)], { opts: { deadlineMs: 0 } });
  assert.equal(report.yielded, 'deadline');
  assert.equal(report.readings, 0);
  assert.equal((await store.pricePendingByIds(['shop:central:d4d:DL']))[0].status, 'pending');
}
{
  // Minute-tick lanes: disjoint shards, alternating halves on even/odd minutes,
  // so a lane that overruns its minute never shares items with the next tick.
  assert.deepEqual(priceFallbackLanes(3, 10), [{ shard: 0, shards: 6 }, { shard: 1, shards: 6 }, { shard: 2, shards: 6 }]);
  assert.deepEqual(priceFallbackLanes(3, 11), [{ shard: 3, shards: 6 }, { shard: 4, shards: 6 }, { shard: 5, shards: 6 }]);
  const urls = [];
  const dispatch = createPriceFallbackDispatcher({
    self: { fetch: async (url) => { urls.push(url); return new Response('{"scanned":0}'); } },
    ingestSecret: 's',
  });
  await dispatch(25, { shard: 4, shards: 6, deadlineMs: 35000 });
  await dispatch(10);
  assert.match(urls[0], /\/price-fallback\?limit=25&shard=4&shards=6&deadlineMs=35000$/);
  assert.match(urls[1], /\/price-fallback\?limit=10$/);
}
{
  // hasPricePending: the idle-tick probe, memory and D1 agree.
  const { db, close } = createSqliteD1(['schema.sql']);
  for (const store of [createMemoryOfferStore(), createD1OfferStore(db)]) {
    assert.equal(await store.hasPricePending({ currentOn: today }), false);
    await store.upsertPricePending([pricePendingRow(rawFor('HP', 'x 1.00'), { store: 'shop', region: 'central', source: 'd4d', detectedAt: 'now' })]);
    assert.equal(await store.hasPricePending({ currentOn: today }), true);
    assert.equal(await store.hasPricePending({ currentOn: '2999-01-01' }), false, 'expired items do not count');
  }
  close();
}
// --- parallel drains (2026-09-24): shards partition the queue, rules untouched ----
{
  const later = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const rows = Array.from({ length: 9 }, (_, i) => ({
    // Real D4D ids step by 3 (97714464, …467, …470) — the case that breaks id % 3.
    id: `s:r:d4d:${97714464 + 3 * i}`, store: 's', region: 'r', source: 'd4d', offer_id: String(97714464 + 3 * i),
    flyer_ref: 'f', image_url: `https://cdn.test/${i}.jpg`, valid_to: later, raw_json: '{}', detected_at: 'now',
  }));
  const ids = (list) => list.map((r) => r.offer_id).sort();
  const { db, close } = createSqliteD1(['schema.sql']);
  for (const store of [createMemoryOfferStore(), createD1OfferStore(db)]) {
    await store.upsertPricePending(rows);
    const all = ids(await store.listPricePending({ currentOn: today, limit: 50 }));
    assert.equal(all.length, 9, 'no shard = the whole queue, as before');
    const parts = [0, 1, 2].map(async (k) => ids(await store.listPricePending({ currentOn: today, limit: 50, shard: k, shards: 3 })));
    const got = await Promise.all(parts);
    assert.deepEqual(got.flat().sort(), all, 'the three shards together cover every item');
    assert.equal(new Set(got.flat()).size, 9, 'and never the same item twice');
    assert.ok(got.every((p) => p.length >= 2), `every shard gets work: ${got.map((p) => p.length)}`);
  }
  close();
}

console.log('priceFallback.test: all passed');
