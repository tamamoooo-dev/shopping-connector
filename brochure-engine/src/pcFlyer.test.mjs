// A store's own website flyer, read on the PC (pcFlyer.js, 2026-12-04, VIVA):
// the pure rules, VIVA's page resolver, and the engine end to end — the PC
// posts its pages and "done", and the store gets an images brochure with tap
// boxes and one offer per crop, linked to its page.
import assert from 'node:assert/strict';
import {
  agreedOffer, boxInRegion, cleanOffer, flyerDates, flyerRefFromPdf, matchOffer, pageReading,
  regionAround, packageOffers, storedPageOffer, PC_FLYER_SOURCE,
} from './pcFlyer.js';
import { resolveVivaFlyers, vivaProvider } from './providers/viva.js';
import { handleRequest, isPublicAssetKey } from './engine.js';
import { createPipeline } from './pipeline.js';
import { createMemoryMetadataStore, createMemoryOfferStore } from './storage/local.js';
import { ENGINE_PUBLIC_URL, readOwnAsset, useOwnAssetStore } from './ownAssets.js';
import { websiteFlyerOffersOfShop, websiteFlyerTargetsOfShop } from './collectors/pcFlyer.js';

const close = (a, b) => a.every((n, i) => Math.abs(n - b[i]) < 1e-9);

// --- the flyer's id is its PDF's file name ------------------------------------------
assert.equal(
  flyerRefFromPdf('https://myviva.com/ksa/wp-content/uploads/2026/12/WK492026_KSA_LEAFLET_BSD_A4_8PP_Final.pdf'),
  'WK492026_KSA_LEAFLET_BSD_A4_8PP_Final',
);
assert.equal(flyerRefFromPdf('https://x.test/a/My%20Flyer (2).PDF?v=1'), 'My_Flyer_2_');
assert.equal(flyerRefFromPdf('https://x.test/a/flyer.jpg'), null);
assert.equal(flyerRefFromPdf('https://x.test/a/...pdf'), null);

// --- VIVA's promotions page -> its flipbook PDFs --------------------------------------
const page = `<div class="_df_book df-lite" id="df_36173"></div><script>window.option_df_36173 = {"outline":[],"source":"https:\\/\\/myviva.com\\/ksa\\/wp-content\\/uploads\\/2026\\/12\\/WK492026_KSA_LEAFLET_BSD_A4_8PP_Final.pdf","wpOptions":"true"};
window.option_df_2 = {"source":"https:\\/\\/myviva.com\\/ksa\\/wp-content\\/uploads\\/2026\\/12\\/WK492026_KSA_LEAFLET_BSD_A4_8PP_Final.pdf"};
window.option_df_3 = {"source":"https:\\/\\/evil.test\\/x.pdf"};</script>`;
assert.deepEqual(resolveVivaFlyers(page), [{
  pdfUrl: 'https://myviva.com/ksa/wp-content/uploads/2026/12/WK492026_KSA_LEAFLET_BSD_A4_8PP_Final.pdf',
  title: 'VIVA weekly offers',
}], 'one PDF, once; another host is never taken');
assert.deepEqual(resolveVivaFlyers('<html>no flyer</html>'), []);

// --- one offer as read ------------------------------------------------------------------
assert.deepEqual(cleanOffer({ name_en: 'Lemon 1kg', name_ar: 'ليمون', price: '3.99', old_price: 7.99, count: 1 }),
  { name_en: 'Lemon 1kg', name_ar: 'ليمون', price: 3.99, old_price: 7.99, count: 1 });
assert.equal(cleanOffer({ name_en: 'Lemon', price: '٣٫٩٩' }).price, 3.99, 'Arabic digits read');
assert.equal(cleanOffer({ name_en: 'Lemon', price: 3.99, old_price: 2 }).old_price, null, 'an old price must be higher');
assert.equal(cleanOffer({ name_en: 'Milk', price: 20, count: 4 }).count, 4);
assert.equal(cleanOffer({ name_en: 'Milk', price: 20, count: 0 }).count, 1);
assert.equal(cleanOffer({ name_en: '', name_ar: '', price: 3 }), null, 'a name is needed');
assert.equal(cleanOffer({ name_en: 'X', price: 0 }), null, 'a price is needed');

const read = pageReading(JSON.stringify({
  dates: '2 - 8 Dec 2026',
  offers: [
    { box: [77, 100, 177, 300], name_en: 'Lemon 1kg', name_ar: 'ليمون', price: 3.99, old_price: 7.99 },
    { box: [10, 10, 11, 11], name_en: 'Tiny', price: 1 }, // too small a box
    { box: [0, 0, 100, 100], name_en: 'No price' },
  ],
}), 772, 1092);
assert.equal(read.dates, '2 - 8 Dec 2026');
assert.equal(read.offers.length, 1);
assert.ok(close(read.offers[0].box, [77 / 772, 100 / 1092, 177 / 772, 300 / 1092]));

// --- the zoomed piece and a box inside it -----------------------------------------------------
const region = regionAround([0.4, 0.4, 0.5, 0.5]);
assert.ok(close(region, [0.34, 0.34, 0.56, 0.56]), 'at least REGION_MIN of the page each way');
assert.ok(close(regionAround([0.0, 0.0, 0.3, 0.1]).slice(0, 2), [0, 0]), 'kept on the page');
assert.ok(regionAround([0.8, 0.9, 1, 1]).every((n) => n >= 0 && n <= 1));
assert.ok(close(boxInRegion([0.2, 0.4, 0.6, 0.8], [100, 50, 300, 150], 400, 200), [0.3, 0.5, 0.5, 0.7]));
assert.equal(boxInRegion([0.2, 0.4, 0.6, 0.8], null, 400, 200), null);

// --- agreement: the crop shows the same price, count and name ----------------------------
const pageOffer = { name_en: 'Blueberry 125g', name_ar: 'توت العليق الأزرق 125 غ', price: 7.99, old_price: 9.99, count: 1 };
const cherry = { name_en: 'Cherry Tray 125g', name_ar: 'طبق كرز 125 غ', price: 7.99, old_price: 11.99, count: 1 };
const blueberry = { name_en: 'Blueberry 125g', name_ar: 'توت أزرق 125 غ', price: 7.99, old_price: 9.99, count: 1 };
assert.equal(matchOffer(pageOffer, [cherry]), null, 'the same price under another name is not this offer');
const m = matchOffer(pageOffer, [cherry, blueberry]);
assert.equal(m.offer, blueberry);
assert.equal(m.alone, false, 'the crop shows another offer too');
assert.equal(matchOffer(pageOffer, [{ ...blueberry, price: 9.99 }]), null, 'another price');
assert.equal(matchOffer({ ...pageOffer, count: 4 }, [blueberry]), null, 'another count');
assert.deepEqual(agreedOffer(pageOffer, blueberry), { ...blueberry, old_price: 9.99 });
assert.equal(agreedOffer({ ...pageOffer, old_price: 22.99 }, { ...blueberry, old_price: 21.99 }).old_price, null,
  'two old prices: none kept');

// --- printed dates --------------------------------------------------------------------------
assert.deepEqual(flyerDates(['2 - 8 Dec 2026', '٢ - ٨ ديسمبر ٢٠٢٦', null, '2 - 8 Dec 2026']), { validFrom: '2026-12-02', validTo: '2026-12-08' });
assert.deepEqual(flyerDates(['30 Dec - 5 Jan 2027']), { validFrom: '2026-12-30', validTo: '2027-01-05' });
assert.deepEqual(flyerDates(['2 - 8 Dec 2026', '4 - 5 Dec 2026']), { validFrom: null, validTo: null }, 'one page each: no vote');
assert.deepEqual(flyerDates([]), { validFrom: null, validTo: null });

// --- the engine, end to end ------------------------------------------------------------------
const DAY = 86400000;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const from = new Date(Date.now() - DAY);
const to = new Date(Date.now() + 5 * DAY);
const printed = `${from.getUTCDate()} ${MON[from.getUTCMonth()]} - ${to.getUTCDate()} ${MON[to.getUTCMonth()]} ${to.getUTCFullYear()}`;
const iso = (d) => d.toISOString().slice(0, 10);

const objects = new Map();
const objectStore = {
  async get(key) {
    const hit = objects.get(key);
    return hit ? { bytes: hit.bytes, contentType: hit.contentType } : null;
  },
  async put(key, bytes, { contentType } = {}) {
    objects.set(key, { bytes: new Uint8Array(bytes), contentType: contentType || 'application/octet-stream' });
  },
  async delete(key) {
    objects.delete(key);
  },
};
const metadataStore = createMemoryMetadataStore();
const offerStore = createMemoryOfferStore();
const ctx = {
  registry: { viva: vivaProvider },
  objectStore,
  metadataStore,
  pipeline: createPipeline({ objectStore, metadataStore }),
  offerStore,
  ingestSecret: 'secret',
};
const BASE = 'https://engine.test';
const call = (path, body) => handleRequest(new Request(`${BASE}${path}`, {
  method: body ? 'POST' : 'GET',
  headers: { 'X-Ingest-Secret': 'secret', 'Content-Type': 'application/json' },
  body: body ? JSON.stringify(body) : undefined,
}), ctx);
const jpeg = (tag) => {
  const b = new Uint8Array(300).fill(tag);
  b[0] = 0xff;
  b[1] = 0xd8;
  return Buffer.from(b).toString('base64');
};
const FLYER = 'WK492026_KSA_LEAFLET_BSD_A4_8PP_Final';
const PDF = `https://myviva.com/ksa/wp-content/uploads/2026/12/${FLYER}.pdf`;
const who = { store: 'viva', region: 'central', flyer: FLYER };

assert.equal((await handleRequest(new Request(`${BASE}/flyers/reader/status?store=viva&region=central&flyer=${FLYER}`), ctx)).status, 403, 'the secret is required');
assert.equal((await call('/flyers/reader/status?store=lulu&region=central&flyer=x')).status, 400, 'only a website-flyer store');
assert.equal((await call('/flyers/reader/status?store=viva&region=central&flyer=../x')).status, 400);
let status = await (await call(`/flyers/reader/status?store=viva&region=central&flyer=${FLYER}`)).json();
assert.equal(status.done, false);
assert.deepEqual(status.pages, []);

// Before any flyer is read, VIVA shows its promotions page as a link.
await call('/ingest?store=viva', {});
let current = (await metadataStore.getCurrent('viva', 'central'));
assert.equal(current.length, 1);
assert.equal(current[0].source_type, 'link');
assert.equal(current[0].source_url, 'https://myviva.com/ksa/promotions/');

const offer = (k, name_en, price, extra = {}) => ({
  k, name_en, name_ar: `${name_en} ar`, price, old_price: null, count: 1, box: [0.1 * k, 0.1, 0.1 * k + 0.08, 0.3], alone: true, crop: jpeg(k), ...extra,
});
let res = await call('/flyers/reader/page', {
  ...who, index: 1, pageCount: 2, dates: printed, image: jpeg(9),
  offers: [offer(1, 'Lemon 1kg', 3.99, { old_price: 7.99 }), offer(2, 'Banana 1kg', 5.99), { k: 3, name_en: 'Broken', price: 1, box: [0, 0, 1, 1], crop: 'not a jpeg' }],
});
assert.equal(res.status, 200);
assert.deepEqual(await res.json(), { ok: true, offers: 2, skipped: 1 });
assert.equal((await call('/flyers/reader/page', { ...who, index: 2, pageCount: 2, image: jpeg(9), offers: [] })).status, 400, 'index past the pages');
assert.equal((await call('/flyers/reader/page', { ...who, index: 0, pageCount: 2, image: 'eHh4', offers: [] })).status, 400, 'a page must be a JPEG');

// "done" with a page missing is refused, nothing published.
res = await call('/flyers/reader/done', { ...who, pdfUrl: PDF, pageCount: 2 });
assert.equal(res.status, 409);
status = await (await call(`/flyers/reader/status?store=viva&region=central&flyer=${FLYER}`)).json();
assert.deepEqual(status.pages, [1], 'the stored page is known, so a run carries on');

await call('/flyers/reader/page', {
  ...who, index: 0, pageCount: 2, dates: printed, image: jpeg(8),
  offers: [offer(1, 'Milba Milk UHT Low Fat 1L', 20, { count: 4, old_price: 27.96 })],
});
res = await call('/flyers/reader/done', { ...who, pdfUrl: PDF, pageCount: 2, title: 'VIVA weekly offers', validFrom: null, validTo: null });
assert.equal(res.status, 200);
const done = await res.json();
assert.deepEqual(done.package, { pages: 2, offers: 3, validFrom: iso(from), validTo: iso(to) }, 'dates from the pages');
assert.equal(done.brochures.new, 1);
assert.deepEqual(done.offers, { stored: 3, linked: 3, unbacked: 0, dropped: 0 });
assert.deepEqual(done.errors, []);

// The brochure: images, current, complete, its pages and tap boxes.
current = await metadataStore.getCurrent('viva', 'central');
assert.equal(current.length, 1, 'the link brochure is superseded');
const row = current[0];
assert.equal(row.source_type, 'images');
assert.equal(row.source_url, PDF);
assert.equal(row.collector, PC_FLYER_SOURCE);
assert.equal(row.valid_to, iso(to));
const meta = JSON.parse(new TextDecoder().decode(objects.get(`brochures/${row.storage_key}/meta.json`).bytes));
assert.equal(meta.complete, true);
assert.equal(meta.advertisedPageCount, 2);
assert.deepEqual(meta.pages.map((p) => [p.index, p.pageId]), [[0, `${FLYER}-0`], [1, `${FLYER}-1`]]);
assert.ok(objects.has(meta.pages[1].imageUrl), 'the page picture is stored with the brochure');
const hotspots = JSON.parse(new TextDecoder().decode(objects.get(`brochures/${row.storage_key}/hotspots.json`).bytes));
assert.deepEqual(hotspots.pages[1].spots.map((s) => s.offerId), [`${FLYER}-p1-1`, `${FLYER}-p1-2`]);
assert.ok(close([hotspots.pages[1].spots[0].x, hotspots.pages[1].spots[0].w], [0.1, 0.08]));

// The offers: one per crop, linked to its page, the crop as its picture.
const rows = await offerStore.byFlyer('viva', 'central', FLYER);
assert.equal(rows.length, 3);
const lemon = rows.find((r) => r.offer_id === `${FLYER}-p1-1`);
assert.equal(lemon.id, `viva:central:pcflyer:${FLYER}-p1-1`);
assert.equal(lemon.price, 3.99);
assert.equal(lemon.old_price, 7.99);
assert.equal(lemon.page_index, 1);
assert.equal(lemon.brochure_id, row.id);
assert.equal(lemon.navigation_provenance, 'dual');
assert.equal(lemon.valid_to, iso(to));
const cropUrl = `${ENGINE_PUBLIC_URL}/asset/flyers/pc/viva/central/${FLYER}/crops/p01-01.jpg`;
assert.equal(lemon.image_url, cropUrl);
const milk = rows.find((r) => r.page_index === 0);
assert.match(milk.search_text, /4 for 20/, 'a multi-buy keeps its count in the text');

// The app's flyer viewer (GET /brochures/hotspots, as for every D4D flyer):
// each tap box joins its offer, so a tap opens the same product card.
res = await handleRequest(new Request(`${BASE}/brochures/hotspots?id=${encodeURIComponent(row.id)}`), ctx);
assert.equal(res.status, 200);
const viewer = await res.json();
assert.equal(viewer.flyerRef, FLYER);
const spotIds = viewer.pages.flatMap((p) => p.spots.map((s) => s.offerId));
assert.equal(spotIds.length, 3);
for (const id of spotIds) assert.ok(viewer.offers[id], `spot ${id} opens its product`);
const tapped = viewer.offers[`${FLYER}-p1-1`];
assert.equal(tapped.price, 3.99);
assert.equal(tapped.oldPrice, 7.99);
assert.equal(tapped.imageUrl, cropUrl);
assert.equal(tapped.store, 'viva');

// The crop is public (the app and the Vision reader load it); the rest is not.
assert.equal(isPublicAssetKey(`flyers/pc/viva/central/${FLYER}/crops/p01-01.jpg`), true);
assert.equal(isPublicAssetKey(`flyers/pc/viva/central/${FLYER}/package.json`), false);
assert.equal(isPublicAssetKey(`flyers/pc/viva/central/${FLYER}/page01.jpg`), false);
assert.equal(isPublicAssetKey('flyers/pc/viva/central/index.json'), false);
res = await handleRequest(new Request(`${BASE}/asset/flyers/pc/viva/central/${FLYER}/crops/p01-01.jpg`), ctx);
assert.equal(res.status, 200);
assert.equal(res.headers.get('content-type'), 'image/jpeg');

// Inside the Worker the crop is read from the bucket, not fetched.
useOwnAssetStore(objectStore);
const own = await readOwnAsset(cropUrl);
assert.equal(own.contentType, 'image/jpeg');
assert.equal(own.bytes[0], 0xff);
assert.deepEqual(await readOwnAsset(`${ENGINE_PUBLIC_URL}/asset/flyers/pc/viva/central/${FLYER}/crops/p09-09.jpg`), { missing: true });
assert.equal(await readOwnAsset('https://cdn.d4donline.com/u/a/x.jpg'), null, 'another host is fetched as before');
useOwnAssetStore(null);

// Read once: the status says done, and the weekly ingest keeps the same
// brochure current (held, not stored again) and the offers linked.
status = await (await call(`/flyers/reader/status?store=viva&region=central&flyer=${FLYER}`)).json();
assert.equal(status.done, true);
const again = await (await call('/ingest?store=viva', {})).json();
assert.equal(again.targets[0].deduped, 1);
assert.equal(again.targets[0].new, 0);
assert.equal((await metadataStore.getCurrent('viva', 'central'))[0].id, row.id);
assert.equal((await offerStore.byFlyer('viva', 'central', FLYER)).filter((r) => r.brochure_id === row.id).length, 3);

// The raw records the offers ingest takes.
const pkg = JSON.parse(new TextDecoder().decode(objects.get(`flyers/pc/viva/central/${FLYER}/package.json`).bytes));
const raws = packageOffers(pkg, { engineUrl: ENGINE_PUBLIC_URL, storeWords: ['VIVA'] });
assert.equal(raws.length, 3);
assert.equal(raws[0].description, 'Milba Milk UHT Low Fat 1L\nMilba Milk UHT Low Fat 1L ar\n4 for 20');
assert.equal(storedPageOffer({ k: 1, name_en: 'X', price: 2, box: [0.5, 0.5, 0.4, 0.6] }, 0), null, 'an upside-down box');

// VIVA's Snapchat shop is told what its website flyer has (Mini marts skips those).
assert.deepEqual(websiteFlyerTargetsOfShop(ctx.registry, 'MyVivaSaudi'), [{ store: 'viva', region: 'central' }]);
assert.deepEqual(websiteFlyerTargetsOfShop(ctx.registry, 'someoneelse'), []);
const known = await websiteFlyerOffersOfShop(ctx.registry, objectStore, 'myvivasaudi');
assert.equal(known.length, 3);
assert.deepEqual(known.find((k) => k.price === 3.99), { name: 'Lemon 1kg', names: ['Lemon 1kg ar', 'Lemon 1kg Lemon 1kg ar'], price: 3.99, count: 1 });
assert.deepEqual(await websiteFlyerOffersOfShop(ctx.registry, objectStore, 'someoneelse'), []);

console.log('pcFlyer.test.mjs OK');
