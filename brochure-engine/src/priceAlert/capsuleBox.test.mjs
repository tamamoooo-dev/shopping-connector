// Price Alert v5 — a box of capsules is ONE item of its whole weight
// (2026-12-10). Live: two Starbucks capsule watches alerted at 68.30 and
// 61.39 a kg on boxes of ten capsules weighing 53 g and 57 g IN ALL, valued
// as ten 53 g boxes; the true values (683 and 614 a kg) are above both
// targets. The names below are the live listings', verbatim.

import assert from 'node:assert/strict';
import { capsuleBox, readQuantity, rowValue, valueOf } from './quantity.js';
import { VERDICT, buildProduct, listingKey } from './identity.js';
import { createMemoryPriceAlertStore } from './store.js';
import { sweepWatch } from './sweep.js';

let passed = 0;
const ok = (condition, message) => { assert.ok(condition, message); passed += 1; };
const eq = (actual, expected, message) => { assert.deepEqual(actual, expected, message); passed += 1; };

// The two watches as made on 2026-12-09 (Tamimi, "same size only" ticked).
const lungo = buildProduct({
  listing: { id: '435733', name: 'كبسولات قهوة هاوس بلند لونجو', size: '52 غرام', brand: 'ستاربكس', price: 25.99, barcodes: ['844529136371'] },
  provider: 'tamimi', match: { brand: true, size: true },
});
const espresso = buildProduct({
  listing: { id: '435732', name: 'كبسولات قهوة اسبريسو', size: '55 غرام', brand: 'ستاربكس', price: 25.99, barcodes: ['844529136745'] },
  provider: 'tamimi', match: { brand: true, size: true },
});

// --- 1. the live listings ----------------------------------------------------------

{
  eq([lungo.item, lungo.pack, lungo.basis], [{ value: 52, unit: 'g' }, 1, { value: 1000, unit: 'g' }], 'the watch: one 52 g box, per kg');
  const hunger = { id: '6200495', name: 'ستاربكس كبسولات قهوة بايك بليس لونجو من نسبريسو 10×53جرام', price: 36.2 };
  eq(capsuleBox(hunger.name, { value: 53, unit: 'g' }), { count: 10 }, '"10×53جرام" in a capsule title: ten capsules in one box');
  eq([readQuantity(hunger).each, readQuantity(hunger).pack], [{ value: 53, unit: 'g' }, 1], 'HungerStation: one box of 53 g, never 10 × 53 g');
  eq(readQuantity(hunger, { aiItems: 10 }).pack, 1, "the judge's count of ten capsules does not multiply the box");
  eq(valueOf(hunger, lungo, { aiItems: 10 }).value, 683.0189, 'HungerStation at 36.20: 683 a kg (was 68.30, a false target alert)');

  const panda = { id: '31763', name: 'ستاربكس هاوس بليند كبسولات من نسبريسو تحميص متوسط، 10 كبسولات، 57 جم', size: '10 قطع', price: 34.99 };
  eq(readQuantity(panda, { aiItems: 10 }).pack, 1, 'Panda "10 كبسولات، 57 جم" with "10 قطع": one box');
  eq(valueOf(panda, espresso, { aiItems: 10 }).value, 613.8596, 'Panda at 34.99: 614 a kg (was 61.39, a false lower alert)');

  const noonLungo = { id: 'N1', name: 'ستاربكس كبسولات قهوة نيسبريسو هاوس بليند لونجو', size: '(52جم) 10 كبسولات', price: 35.95 };
  const noonVerona = { id: 'N2', name: 'ستاربكس قهوة كافيه فيرونا من 10 كبسولات', size: '(55جم) 10 كبسولات', price: 35.95 };
  eq([valueOf(noonLungo, lungo, { aiItems: 10 }).value, valueOf(noonVerona, espresso, { aiItems: 10 }).value], [691.3462, 653.6364],
    'Noon "(52جم) 10 كبسولات" and "(55جم) 10 كبسولات": one box each, as their judge-matched twins read');
  eq(readQuantity({ name: 'Starbucks House Blend Nespresso 10 capsules, 57 g' }).pack, 1, '"N capsules, W g": one box');
  eq(readQuantity({ name: 'Nescafe Dolce Gusto Chococino 16 capsules 270.4 g' }, { aiItems: 16 }).pack, 1, 'Dolce Gusto: 17 g a capsule is still a box');
  eq(readQuantity({ name: 'ليبتون شاي العلامة الصفراء 100 كيس 200 جم' }, { aiItems: 100 }).pack, 1, 'tea: 100 bags in one 200 g box');
  eq(readQuantity({ name: 'نسكافيه 3 في 1 20 ظرف 400 جم' }, { aiItems: 20 }).pack, 1, 'sachets: 20 in one 400 g box');
}

// --- 2. what stays a pack ----------------------------------------------------------

{
  // Amazon sells twelve boxes: the count is pieces, not capsules (329 SAR = 27 a box).
  const amazon = { id: 'A1', name: 'قهوة من ستاربكس بالكبسولة في علبة لحشوة ماكينة تحضير القهوة بالتحميص المتوسط بايك بليس بوزن 53 جرام، 12 قطعة', price: 329 };
  eq([readQuantity(amazon, { aiItems: 12 }).pack, valueOf(amazon, espresso, { aiItems: 12 }).value], [12, 517.2956], '"53 جرام، 12 قطعة": twelve boxes, as before');
  const amazon2 = { id: 'A2', name: 'كبسولات قهوة نسبريسو جواتيمالا سينجل اوريجين من ستاربكس، 53 جرام، عبوة من 12 قطعة', price: 329 };
  eq(readQuantity(amazon2).pack, 12, '"عبوة من 12 قطعة": a pack of twelve boxes');
  eq(readQuantity({ name: 'ستاربكس كبسولات 10 كبسولات 57 جم (عبوة من 3)' }).pack, 3, 'three boxes of ten capsules: three items');
  eq(readQuantity({ name: 'Nespresso capsules 10 x 5.7 g' }).pack, 10, '"10 x 5.7 g" states the capsule: ten of them');
  eq(readQuantity({ name: 'نسكافيه 3 في 1 30 ظرف × 20 جم' }).pack, 30, 'thirty 20 g sachets stay thirty');
  eq(readQuantity({ name: 'المراعي حليب طويل الأجل كامل الدسم 12 × 1 لتر' }).pack, 12, '"12 × 1 L" milk stays twelve');
  eq(readQuantity({ name: 'قودي تونة خفيفة 6 × 185 جم' }).pack, 6, '"6 × 185 g" tuna stays six');
  eq(capsuleBox('قودي تونة خفيفة 6 × 185 جم', { value: 185, unit: 'g' }), null, 'tuna names no capsule');
  eq(readQuantity({ name: 'شيبس ليز 14 كيس 23 جم' }, { aiItems: 14 }).pack, 14, 'bags of chips are not tea bags');
  eq(capsuleBox('Tide pods 42 pods 1.1 kg', { value: 1100, unit: 'g' }), null, 'a 26 g laundry pod is no capsule');
}

// --- 3. a stored row an older reading wrote ----------------------------------------

{
  const row = (name, sizeText, price, pack, itemValue) => ({ name, sizeText, price, pack, itemValue, itemUnit: 'g' });
  eq(rowValue(row('ستاربكس كبسولات قهوة نيسبريسو هاوس بليند لونجو', '(52جم) 10 كبسولات', 35.95, 10, 52), lungo), 691.3462,
    'a stored Noon row of "10" boxes is valued as one box again');
  eq(rowValue(row('قهوة من ستاربكس بالكبسولة … بوزن 53 جرام، 12 قطعة', null, 329, 12, 53), espresso), 517.2956, 'twelve boxes stay twelve');
  eq(rowValue({ price: 36.2, pack: 10, itemValue: 53, itemUnit: 'g' }, lungo), 68.3019, 'a row without its words is left as stored');
}

// --- 4. the false alert ends -------------------------------------------------------
// The live state of w_6bab7deff0 on 2026-12-10: the owner said yes to the
// HungerStation box, stored as ten items at 68.30 a kg, with a target alert
// open. The next sweep reads one box and the alert ends; nothing new alerts.

{
  const hunger = { id: '6200495', name: 'ستاربكس كبسولات قهوة بايك بليس لونجو من نسبريسو 10×53جرام', price: 36.2 };
  const key = listingKey('online', 'hungerstation', hunger);
  const store = createMemoryPriceAlertStore();
  const ctx = {
    priceAlertStore: store,
    priceAlertPcJudge: false,
    searchClient: { async search(s) { return s === 'hungerstation' ? [{ ...hunger }] : []; } },
    offerStore: { async search() { return []; }, async getByIds() { return []; } },
    minimartStore: { async liveOffers() { return []; } },
    priceAlertJudge: async (_p, candidates) => ({ results: candidates.map(() => ({ same: 'no', items: null, item: null, why: 't' })) }),
  };
  const was = { key, value: 68.3019 };
  await store.createWatch({
    id: 'wc', profileId: 'profile-cccc-3333', createdAt: '2026-12-09T23:53:00Z', product: lungo, targetEach: 425,
    state: { episode: 0, inDeal: true, isClose: false, deal: was, lastAlert: { ...was, kind: 'target' } },
  });
  await store.updateWatch('wc', { seedPending: false, indexState: 'ready', indexDueAt: '2026-12-16T23:53:00Z' });
  await store.upsertListings('wc', [{
    key, store: 'hungerstation', source: 'online', listingId: hunger.id, name: hunger.name, sizeText: null,
    itemValue: 53, itemUnit: 'g', pack: 10, price: 36.2, value: 68.3019, valueNote: null,
    verdict: VERDICT.MATCH, verdictBy: 'owner', reason: 'owner_yes', firstSeenAt: '2026-12-10T00:00:00Z', lastSeenAt: '2026-12-10T06:03:00Z', missingRounds: 0,
  }]);
  await store.insertEvents([{
    id: 'a_hs', watchId: 'wc', profileId: 'profile-cccc-3333', kind: 'target', value: 68.3019, price: 36.2, pack: 10,
    itemLabel: '1 kg', targetEach: 425, currency: 'SAR', store: 'hungerstation', source: 'online', listingKey: key, observedAt: '2026-12-10T06:03:00Z',
  }]);
  const r = await sweepWatch(ctx, await store.getWatch('wc'), { mode: 'round', stores: ['hungerstation'], now: new Date('2026-12-10T18:00:00Z') });
  const after = await store.getListing('wc', key);
  eq([after.verdict, after.verdictBy, after.pack, after.value], [VERDICT.MATCH, 'owner', 1, 683.0189], "the owner's yes holds; one box at 683 a kg");
  eq([r.ended, r.alerted, r.state.inDeal], [['a_hs'], [], false], 'the false target alert ends and nothing new alerts');
  ok((await store.listEvents('profile-cccc-3333')).every((e) => !e.seen), "the owner's alerts are never marked seen");
}

console.log(`capsuleBox.test: ${passed} checks passed`);
