// The hourly brand link and the Browse pages it feeds, on real SQLite and the
// real schema. Run: node src/brandLinks.test.mjs
import assert from 'node:assert/strict';
import { isBrandLinkTick, LINK_MINUTE, runBrandLinks } from './brandLinks.js';
import { CRONS } from './crons.js';
import { cronNext } from './ops/status.js';
import { getBrowseOffersDoc, getBrowseSummaryDoc } from './browse/api.js';
import { productKnowledge } from './offers/enrich.js';
import { createD1BrowseStore } from './storage/browseStore.js';
import { createD1EnrichStore } from './storage/enrichStore.js';
import { createSqliteD1, insertOffers } from './storage/testSqliteD1.mjs';

const TODAY = '2026-12-25';
const NOW = Date.parse(`${TODAY}T10:36:00Z`);

{ // the listed schedule is the tick that runs it, and it is a */2 tick
  const next = cronNext(CRONS.brandLinks, new Date(`${TODAY}T10:00:00Z`));
  assert.equal(next.getTime(), NOW);
  assert.equal(isBrandLinkTick(NOW), true);
  assert.equal(isBrandLinkTick(NOW + 120000), false);
  assert.equal(LINK_MINUTE % 2, 0);
}

const { db, raw, close } = createSqliteD1(['schema.sql']);
// [id, store's flyer brand, English, Arabic, typed brand, retailer category, price]
const OFFERS = [
  ['tamimi:1', 'archive-langnese', 'LANGNESE BEE EASY ACACIA / FOREST HONEY', 'عسل لانجنيز', 'Langnese', 'sauces-spreads', 34.99],
  ['danube:1', 'archive-langnese', 'Langnese Bee Honey', 'عسل لانجنيز', 'Langnese', 'sauces-spreads', 117.99],
  ['othaim:1', 'archive-langnese', 'Langanese Pure BeeHoney', 'عسل نحل صافي لانجنيز', 'Langanese', 'sauces-spreads', 53.99],
  ['farm:1', 'archive-wow', 'Ujala Detergent Powder', 'مسحوق غسيل أوجالا', 'Ujala', 'laundry', 9.95],
  ['farm:2', 'archive-mars', 'MARS / SNICKERS / TWIX MINIATURES', 'مارس / سنيكرز / تويكس', 'Mars', 'chocolates-candies', 11.99],
  ['lulu:1', 'snickers', 'Snickers Bar 50g', 'سنيكرز', 'Snickers', 'chocolates-candies', 3],
  ['lulu:2', 'twix', 'Strawberries', null, null, 'fruits', 7], // the flyer's text alone
];
insertOffers(raw, OFFERS.map(([id, , name, , , category, price]) => ({ id: id.replace(':', ':central:d4d:'), name, price, category })));
const enrich = raw.prepare('INSERT INTO offer_enrichments(id,name,name_ar,brand,corroboration,enriched_at,extraction_json) VALUES(?,?,?,?,1,?,?)');
for (const [short, flyer, name, nameAr, brand, category, price] of OFFERS) {
  const id = short.replace(':', ':central:d4d:');
  raw.prepare("UPDATE offers SET brochure_id='b', page_index=0, brand_slug=?, valid_to='2026-12-29', store=? WHERE id=?").run(flyer, short.split(':')[0], id);
  const knowledge = productKnowledge({ productName: name, arabicName: nameAr, brand, size: null }, {}, { id, category, price });
  enrich.run(id, name, nameAr, brand, TODAY, JSON.stringify({ _arabic_builder: knowledge.arabicBuilder }));
}

const audit = [];
let changed = 0;
const ctx = {
  browseStore: createD1BrowseStore(db),
  enrichStore: createD1EnrichStore(db),
  opsStore: { record: async (row) => { audit.push(row); } },
};
const page = async (brand) => getBrowseOffersDoc(ctx, { brand }, TODAY);
const count = async (slug) => (await getBrowseSummaryDoc(ctx, TODAY)).brands.find((b) => b.slug === slug);

// A tile with several brands is on each one's page and in each one's count,
// before anything is linked: that is a reading, not a repair.
for (const slug of ['archive-mars', 'snickers', 'twix']) {
  const doc = await page(slug);
  assert.ok(doc.offers.some((o) => o.id === 'farm:central:d4d:2'), `the minis are on the ${slug} page`);
  assert.equal(doc.offers.length, (await count(slug)).offers, `${slug}: the count is the page`);
  assert.equal(doc.families.reduce((n, f) => n + f.offers, 0), doc.offers.length, `${slug}: the families add up`);
}
assert.equal((await page('snickers')).offers.length, 2);
assert.equal((await page('snickers')).offers.find((o) => o.id === 'farm:central:d4d:2').brand, null, 'the card itself names no single brand');
// The flyer's text alone is not believed over a title that names no brand.
assert.ok(!(await page('twix')).offers.some((o) => o.id === 'lulu:central:d4d:2'));

// Othaim's honey is missing, then linked, and stays the same offer.
assert.equal((await page('archive-langnese')).offers.length, 2);
const first = await runBrandLinks(ctx, { now: NOW, markChanged: async () => { changed += 1; } });
assert.deepEqual([first.unknown, first.linked, first.links], [2, 1, ['Langanese -> Langnese']]);
assert.equal(changed, 1, 'Browse is told');
const honey = await page('archive-langnese');
assert.equal(honey.offers.length, 3);
assert.deepEqual(await count('archive-langnese').then((b) => [b.offers, b.stores]), [3, 3]);
const othaim = honey.offers.find((o) => o.store === 'othaim');
assert.equal(othaim.price, 53.99);
assert.equal(othaim.brand.slug, 'archive-langnese');
assert.equal(othaim.name, 'Langanese Pure BeeHoney', 'the printed name is not rewritten');
assert.equal(raw.prepare("SELECT brand FROM offer_enrichments WHERE id LIKE 'othaim%'").get().brand, 'Langanese', 'the typed brand is kept');

// Nothing left to do: nothing written, Browse left alone, one audit row each.
const second = await runBrandLinks(ctx, { now: NOW + 3600000, markChanged: async () => { changed += 1; } });
assert.deepEqual([second.unknown, second.linked, changed], [1, 0, 1]);
assert.deepEqual(audit.map((a) => [a.action, a.ok, a.detail.linked]), [['cron:brandLinks', true, 1], ['cron:brandLinks', true, 0]]);

// A row read again between the listing and the write keeps its new brand.
await ctx.enrichStore.applyBrands([{ id: 'farm:central:d4d:1', read: 'an older reading', brand: { id: 'tide', display_en: 'Tide', display_ar: 'تايد' } }]);
assert.equal((await page('tide')).offers.length, 0);

// A database error is reported, never thrown into the shared tick.
const failed = await runBrandLinks({ enrichStore: { listUnknownBrands: async () => { throw new Error('D1 DB is overloaded'); } }, opsStore: ctx.opsStore }, { now: NOW });
assert.equal(failed.error, 'D1 DB is overloaded');
assert.equal(audit.at(-1).ok, false);
close();
console.log('brandLinks.test: all passed');
