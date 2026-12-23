// tapboxRecheck.test.mjs — the hourly tap-box re-check (2026-12-16).
// Run: node src/tapboxRecheck.test.mjs
import assert from 'node:assert/strict';
import { isTapboxRecheckTick, runTapboxRecheck, untappedFlyers, RECHECK_MINUTE } from './tapboxRecheck.js';
import { CRONS, CRON_TRIGGERS } from './crons.js';
import { cronNext } from './ops/status.js';

// The listed schedule is the tick that runs it, and that tick is a */2 fire.
{
  const next = cronNext(CRONS.tapboxRecheck, new Date('2026-12-16T06:20:00Z'));
  assert.equal(next.toISOString(), '2026-12-16T07:16:00.000Z');
  assert.equal(isTapboxRecheckTick(next.getTime()), true);
  assert.equal(CRON_TRIGGERS.brochureResume, '*/2 * * * *');
  assert.equal(RECHECK_MINUTE % 2, 0, 'minute 16 is one of the */2 fires');
  assert.equal(isTapboxRecheckTick(Date.parse('2026-12-16T07:18:00Z')), false);
}

const page = (ids) => `
<main id="offer-pages" class="carousel">
  <figure class="carousel-cell is-selected" data-index="0">
    <figure class="image-container flyer-container" data-coords-json='${JSON.stringify(ids.map((id) => ({
      id_product: id,
      coordinates: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }, { x: 0, y: 0 }],
    })))}'>
      <picture class="offer-page" data-width="1000" data-height="1500" data-page-no="1" data-index="0">
        <img src="https://cdn.d4donline.com/u/a.webp" alt="Page 1">
      </picture>
    </figure>
  </figure>
</main>`;

// Every case runs on this day: with today's date the flyers below had ended after
// 2026-12-22, and a red test stops every deploy.
const NOW = Date.parse('2026-12-16T07:16:00Z');
const d4d = (store, ref) => `https://d4donline.com/en/saudi-arabia/riyadh/offers/${store}/${ref}/riyadh-offers`;
const row = (id, store, ref, extra = {}) => ({
  id, store, region: 'central', source_type: 'images', source_url: d4d(store, ref),
  storage_key: id.replace(/:/g, '/'), valid_to: '2026-12-22', detected_at: '2026-12-16T04:46:00Z', ...extra,
});
const rows = [
  row('carrefour:central:2026-W51-817220', 'carrefour-62', '817220'),
  row('carrefour:central:2026-W51-817211', 'carrefour-62', '817211', { store: 'carrefour' }),
  row('tamimi:central:2026-W51-816788', 'tamimi-market-68', '816788'),
  row('almadina:central:2026-W51-817121', 'al-madina-hypermarket-212', '817121', { detected_at: '2026-12-15T22:02:00Z' }),
  row('lulu:central:2026-W50-1', 'lulu-hypermarket-63', '810001', { valid_to: '2026-12-15' }), // ended
  row('viva:central:pdf', 'x', '1', { source_type: 'pdf' }),
  row('viva:central:link', 'x', '2', { source_url: 'https://www.myviva.com/promotions' }),
  row('gone:central:2026-W51-9', 'gone-1', '9'), // a store no longer in the registry
].map((r) => ({ ...r, store: r.id.split(':')[0] }));
const registry = { carrefour: {}, tamimi: {}, almadina: {}, lulu: {}, viva: {} };
const snapshots = {
  'brochures/carrefour/central/2026-W51-817211/hotspots.json': { pages: [{ index: 0, spots: [{ offerId: '1' }] }] },
  'brochures/tamimi/central/2026-W51-816788/hotspots.json': { pages: [] },
};
const enc = new TextEncoder();
const ctx = (pending = []) => {
  const audit = [];
  return {
    audit,
    metadataStore: { listCurrent: async () => rows },
    objectStore: { get: async (key) => (snapshots[key] ? { bytes: enc.encode(JSON.stringify(snapshots[key])) } : null) },
    collectionStore: { listPending: async () => pending.map((store) => ({ store })) },
    opsStore: { record: async (r) => audit.push(r) },
  };
};
const d4dPages = { 817220: page([5, 6, 7]), 816788: page([]), 817121: page([8]) };
const fetched = [];
const fetchImpl = async (url) => {
  fetched.push(url);
  const ref = url.split('/').slice(-2, -1)[0];
  return { ok: true, text: async () => d4dPages[ref] || '' };
};

{
  const found = await untappedFlyers(ctx(), { today: '2026-12-16', registry });
  assert.deepEqual(found.map((r) => r.id), [
    'almadina:central:2026-W51-817121', // oldest first
    'carrefour:central:2026-W51-817220',
    'tamimi:central:2026-W51-816788',
  ], 'current D4D image flyers with no tap box; tapped, ended, PDF, link and unknown stores left out');
}
{
  const c = ctx();
  const dispatched = [];
  fetched.length = 0;
  const report = await runTapboxRecheck(c, { registry, fetchImpl, dispatchStore: async (s) => dispatched.push(s), now: NOW });
  assert.deepEqual(dispatched.sort(), ['almadina', 'carrefour'], 'D4D has tap boxes now: those stores are collected again');
  assert.equal(fetched.length, 3, 'one D4D page request per untapped flyer');
  assert.equal(report.flyers.find((f) => f.flyerRef === '816788').d4dTapboxes, 0, 'D4D has none yet: left for the next hour');
  assert.equal(c.audit.length, 1);
  assert.equal(c.audit[0].action, 'cron:tapboxRecheck');
  assert.equal(c.audit[0].ok, true);
  assert.deepEqual(c.audit[0].detail.dispatched.sort(), ['almadina', 'carrefour']);
}
{
  const c = ctx(['carrefour']);
  const dispatched = [];
  fetched.length = 0;
  const report = await runTapboxRecheck(c, { registry, fetchImpl, dispatchStore: async (s) => dispatched.push(s), now: NOW });
  assert.deepEqual(dispatched, ['almadina'], 'a store already collecting is left to the */2 resume tick');
  assert.equal(report.flyers.find((f) => f.flyerRef === '817220').skipped, 'collecting');
  assert.equal(fetched.length, 2, 'and its flyer page is not asked for');
}
{
  const c = ctx();
  const report = await runTapboxRecheck(c, {
    registry,
    fetchImpl: async (url) => (url.includes('817121') ? { ok: false, status: 503 } : fetchImpl(url)),
    dispatchStore: async (s) => { if (s === 'carrefour') throw new Error('ingest carrefour -> HTTP 500'); },
    now: NOW,
  });
  assert.equal(report.failed, 1);
  assert.equal(c.audit[0].ok, false);
  assert.match(report.flyers.find((f) => f.flyerRef === '817121').error, /503/, 'a D4D page error is recorded, not thrown');
}
{
  const c = ctx();
  const report = await runTapboxRecheck(c, { registry, fetchImpl, dispatchStore: async () => {}, maxFlyers: 1, now: NOW });
  assert.equal(report.flyers.length, 1, 'at most maxFlyers D4D requests a tick');
}
console.log('tapboxRecheck.test: all passed');
