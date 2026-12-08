// ops/status.test.mjs — pure, offline tests for the Ops Console status engine:
// per-store rows (coverage math, status precedence), subsystem checks, the
// System Confidence blend, scheduler heartbeat/next-fire, and self test.
// Run: node src/ops/status.test.mjs

import {
  computeStoreRows,
  subsystemChecks,
  systemConfidence,
  schedulerInfo,
  selfTest,
  cronNext,
  healthPct,
  unhealthyStores,
  failedStores,
  COVERAGE_THRESHOLD,
  visionProgress,
  enrichRate,
  queueSnapshot,
  cronMonitor,
  pipelineHealth,
  latencyStats,
} from './status.js';
import {
  createMemoryMetadataStore,
  createMemoryOfferStore,
  createMemoryOpsStore,
  createMemoryHistoryStore,
  createMemoryWatchStore,
} from '../storage/local.js';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const enc = new TextEncoder();
const NOW = new Date('2026-07-10T12:00:00Z');
const today = '2026-07-10';
const inWeek = '2026-07-17';
const lastWeek = '2026-07-03';

function memoryObjectStore() {
  const objects = new Map();
  return {
    objects,
    async put(key, bytes, { contentType } = {}) {
      objects.set(key, { bytes, contentType });
    },
    async get(key) {
      return objects.get(key) || null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

const provider = (id) => ({ id, label: id.toUpperCase(), regions: { central: {} }, strategies: [] });

async function buildFixture() {
  const registry = Object.fromEntries(
    ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map((id) => [id, provider(id)]),
  );
  const metadataStore = createMemoryMetadataStore();
  const offerStore = createMemoryOfferStore();
  const opsStore = createMemoryOpsStore();
  const objectStore = memoryObjectStore();

  const brochure = (store, edition, validTo, { flyer = null, sourceType = 'images' } = {}) => ({
    id: `${store}:central:${edition}`,
    store,
    region: 'central',
    edition,
    title: null,
    valid_from: lastWeek,
    valid_to: validTo,
    detected_at: `${today}T06:00:00Z`,
    source_type: sourceType,
    source_url: flyer ? `https://agg.example/offers/${store}-9/${flyer}/weekly` : `https://agg.example/${store}`,
    pdf_url: null,
    checksum: `sha256:${store}:${edition}`,
    collector: 'd4d',
    storage_key: `${store}/central/${edition}`,
  });
  const spots = (ids) => ({ pages: [{ index: 0, spots: ids.map((id) => ({ offerId: id, x: 0, y: 0, w: 0.1, h: 0.1 })) }] });
  const offerRow = (store, offerId, flyer) => ({
    id: `${store}:central:d4d:${offerId}`,
    store,
    region: 'central',
    source: 'd4d',
    offer_id: offerId,
    flyer_ref: flyer,
    price: 5,
    valid_from: lastWeek,
    valid_to: inWeek,
    detected_at: `${today}T06:00:00Z`,
    search_text: 'x',
  });

  // alpha: fresh flyer, 2/2 spots clickable, offers held -> OK.
  await metadataStore.upsert(brochure('alpha', '2026-W28', inWeek, { flyer: '111' }));
  objectStore.objects.set('brochures/alpha/central/2026-W28/hotspots.json', {
    bytes: enc.encode(JSON.stringify(spots(['A', 'B']))),
  });
  await offerStore.upsertMany([offerRow('alpha', 'A', '111'), offerRow('alpha', 'B', '111')]);

  // beta: holds a flyer but it EXPIRED last week -> STALE.
  await metadataStore.upsert(brochure('beta', '2026-W27', lastWeek));

  // gamma: nothing held at all -> NO_FLYER.

  // delta: fresh flyer, but its LATEST ingest run failed -> FAIL outranks all.
  // (origin 'ops' — manual retries — so the scheduler-heartbeat tests below
  // control their own cron rows; a cron CHILD row is a valid heartbeat too.)
  await metadataStore.upsert(brochure('delta', '2026-W28', inWeek));
  await opsStore.record({ ts: `${today}T05:00:00Z`, action: 'ingest', origin: 'ops', store: 'delta', ok: true, elapsed_ms: 900 });
  await opsStore.record({ ts: `${today}T06:00:00Z`, action: 'ingest', origin: 'ops', store: 'delta', ok: false, error: 'd4d: HTTP 503' });

  // epsilon: fresh flyer, 1/4 spots clickable (25% < threshold) -> LOW_COVERAGE.
  await metadataStore.upsert(brochure('epsilon', '2026-W28', inWeek, { flyer: '555' }));
  objectStore.objects.set('brochures/epsilon/central/2026-W28/hotspots.json', {
    bytes: enc.encode(JSON.stringify(spots(['P', 'Q', 'R', 'S']))),
  });
  await offerStore.upsertMany([offerRow('epsilon', 'P', '555')]);

  return {
    registry,
    metadataStore,
    offerStore,
    opsStore,
    objectStore,
    historyStore: createMemoryHistoryStore(),
    watchStore: createMemoryWatchStore(),
    notifier: null,
    searchClient: null,
    crons: { pipeline: '0 6 * * 2,3,5', watches: '45 5 * * *' },
  };
}

// --- store rows: coverage math + status precedence ------------------------------
{
  const ctx = await buildFixture();
  const rows = await computeStoreRows(ctx, { now: NOW });
  const by = Object.fromEntries(rows.map((r) => [r.store, r]));

  check('alpha is OK', by.alpha.status === 'OK', by.alpha.status);
  check('alpha coverage 100%', by.alpha.coverage === 100, String(by.alpha.coverage));
  check('alpha raw numbers exposed', by.alpha.hotspots === 2 && by.alpha.clickable === 2 && by.alpha.offers === 2);
  check('alpha flyer id surfaced', by.alpha.flyers[0].flyerRef === '111', JSON.stringify(by.alpha.flyers));
  check('beta is STALE (expired flyer)', by.beta.status === 'STALE', by.beta.status);
  check('gamma is NO_FLYER', by.gamma.status === 'NO_FLYER', by.gamma.status);
  check('delta is FAIL (latest run failed)', by.delta.status === 'FAIL', by.delta.status);
  check('delta carries the error + last ok run', by.delta.lastError === 'd4d: HTTP 503' && by.delta.lastOkMs === 900);
  check(
    'epsilon is LOW_COVERAGE at 25%',
    by.epsilon.status === 'LOW_COVERAGE' && by.epsilon.coverage === 25 && 25 < COVERAGE_THRESHOLD,
    `${by.epsilon.status} ${by.epsilon.coverage}`,
  );
  check('unhealthy stores sort first', rows[rows.length - 1].store === 'alpha', rows.map((r) => r.store).join(','));
  check(
    'unhealthyStores = everything but alpha',
    JSON.stringify(unhealthyStores(rows).sort()) === JSON.stringify(['beta', 'delta', 'epsilon', 'gamma']),
  );
  check(
    'failedStores = FAIL + NO_FLYER only',
    JSON.stringify(failedStores(rows).sort()) === JSON.stringify(['delta', 'gamma']),
  );
  console.log('store rows ✅');
}

// A resumable brochure intentionally leaves the expired flyer active until the
// final atomic commit. The Ops table must show durable progress, not mislabel
// that interval STALE, and Repair must not race a second coordinator over it.
{
  const ctx = await buildFixture();
  ctx.collectionStore = {
    async listPending() {
      return [{
        store: 'beta', region: 'central', advertised_flyers: 1,
        advertised_pages: 110, collected_pages: 40, last_error: null,
        updated_at: '2026-07-10T11:59:00Z',
      }];
    },
  };
  let rows = await computeStoreRows(ctx, { now: NOW });
  let beta = rows.find((row) => row.store === 'beta');
  check('active resumable publication is PUBLISHING, not STALE',
    beta.status === 'PUBLISHING' && beta.publishing === true,
    beta.status);
  check('publication progress exposes the durable 40/110 page state',
    beta.publication.collectedPages === 40 &&
      beta.publication.advertisedPages === 110 &&
      beta.publication.progress === 36.4,
    JSON.stringify(beta.publication));
  check('repair excludes a publication already in progress',
    !unhealthyStores(rows).includes('beta'),
    unhealthyStores(rows).join(','));

  ctx.collectionStore.listPending = async () => [{
    store: 'beta', region: 'central', advertised_flyers: 1,
    advertised_pages: 110, collected_pages: 40, last_error: null,
    updated_at: '2026-07-10T11:50:00Z',
  }];
  rows = await computeStoreRows(ctx, { now: NOW });
  beta = rows.find((row) => row.store === 'beta');
  check('publication with no resume progress becomes FAIL, not eternal PUBLISHING',
    beta.status === 'FAIL' && beta.publication.state === 'stalled' && beta.lastError.includes('stalled'),
    `${beta.status}/${beta.lastError}`);
  console.log('publication progress status passed');
}

// Regression 2026-09-30: store status read a newest-300 audit window, and the
// price drain writes three store-less rows a minute — within ~2 hours every
// store lost its last OK run and a failed store lost its FAIL (Retry Failed
// found nothing). Per-store outcomes must survive any volume of other rows.
{
  const ctx = await buildFixture();
  await ctx.opsStore.record({ ts: `${today}T04:00:00Z`, action: 'ingest', origin: 'cron', store: 'alpha', ok: false, error: 'old: HTTP 502' });
  await ctx.opsStore.record({ ts: `${today}T05:30:00Z`, action: 'ingest', origin: 'cron', store: 'alpha', ok: true, elapsed_ms: 700 });
  await ctx.opsStore.record({ ts: `${today}T06:00:00Z`, action: 'cron:fanout', origin: 'cron', ok: true, elapsed_ms: 50 });
  for (let i = 0; i < 450; i += 1) {
    await ctx.opsStore.record({ ts: `${today}T07:00:00Z`, action: 'price-fallback', origin: 'cron', ok: true });
  }
  const rows = await computeStoreRows(ctx, { now: NOW });
  const by = Object.fromEntries(rows.map((r) => [r.store, r]));
  check('a failed store stays FAIL behind 450 newer store-less rows',
    by.delta.status === 'FAIL' && by.delta.lastError === 'd4d: HTTP 503' && by.delta.lastOkMs === 900,
    `${by.delta.status}/${by.delta.lastError}/${by.delta.lastOkMs}`);
  check('Retry Failed still targets it', failedStores(rows).includes('delta'), failedStores(rows).join(','));
  check('a failure a later success superseded is history, not a current error',
    by.alpha.status === 'OK' && by.alpha.lastError === null &&
      by.alpha.lastFailAt === `${today}T04:00:00Z` && by.alpha.lastOkMs === 700,
    JSON.stringify({ s: by.alpha.status, e: by.alpha.lastError, f: by.alpha.lastFailAt }));

  const cm = await cronMonitor({ ...ctx, crons: { pipeline: '0 6 * * 2,3,5', verification: '5,25,45 * * * *' } }, { now: NOW });
  const pipeline = cm.crons.find((c) => c.name === 'pipeline');
  check('Cron Monitor still finds the weekly pipeline behind the price drain',
    pipeline.last && pipeline.last.ts === `${today}T06:00:00Z`, JSON.stringify(pipeline.last));
  check('verification is read from the action it actually writes',
    cm.crons.find((c) => c.name === 'verification').action === 'cron:vision-verification');
  console.log('audit flooding ✅');
}

// --- unpriced flyer products count as clickable (the viewer's rule) -------------
// hotspots.js serves a spot when its product has an offers row OR a
// price_pending row (price pending / unavailable), so ops must count the same
// spots as clickable, and report the priced ones separately.
{
  const ctx = await buildFixture();
  ctx.registry.zeta = provider('zeta');
  await ctx.metadataStore.upsert({
    id: 'zeta:central:2026-W28', store: 'zeta', region: 'central', edition: '2026-W28', title: null,
    valid_from: lastWeek, valid_to: inWeek, detected_at: `${today}T06:00:00Z`, source_type: 'images',
    source_url: 'https://agg.example/offers/zeta-9/777/weekly', pdf_url: null,
    checksum: 'sha256:zeta', collector: 'd4d', storage_key: 'zeta/central/2026-W28',
  });
  ctx.objectStore.objects.set('brochures/zeta/central/2026-W28/hotspots.json', {
    bytes: enc.encode(JSON.stringify({ pages: [{ index: 0, spots: ['U', 'V', 'W', 'X'].map((offerId) => ({ offerId, x: 0, y: 0, w: 0.1, h: 0.1 })) }] })),
  });
  await ctx.offerStore.upsertMany([{
    id: 'zeta:central:d4d:U', store: 'zeta', region: 'central', source: 'd4d', offer_id: 'U', flyer_ref: '777',
    price: 5, valid_from: lastWeek, valid_to: inWeek, detected_at: `${today}T06:00:00Z`, search_text: 'x',
  }]);
  const queued = (id) => ({
    id: `zeta:central:d4d:${id}`, store: 'zeta', region: 'central', source: 'd4d', offer_id: id, flyer_ref: '777',
    image_url: `https://cdn.example/${id}.jpg`, valid_to: inWeek, raw_json: '{}', detected_at: `${today}T06:00:00Z`,
  });
  await ctx.offerStore.upsertPricePending([queued('V'), queued('W')]);
  await ctx.offerStore.resolvePricePending('zeta:central:d4d:W', { status: 'rejected', reason: 'no_agreement', at: today });

  let zeta = (await computeStoreRows(ctx, { now: NOW, stores: ['zeta'] }))[0];
  check('priced + pending + unavailable spots are all clickable (X has nothing)',
    zeta.hotspots === 4 && zeta.clickable === 3 && zeta.priced === 1 && zeta.coverage === 75,
    JSON.stringify({ h: zeta.hotspots, c: zeta.clickable, p: zeta.priced, cov: zeta.coverage }));
  check('the flyer line carries the same split',
    zeta.flyers[0].clickable === 3 && zeta.flyers[0].priced === 1, JSON.stringify(zeta.flyers[0]));
  const alpha = (await computeStoreRows(ctx, { now: NOW, stores: ['alpha'] }))[0];
  check('a fully priced store is unchanged (clickable == priced)',
    alpha.clickable === 2 && alpha.priced === 2 && alpha.coverage === 100, JSON.stringify(alpha));

  // 2026-12-08: the overview read every current flyer's offers WITH their
  // Vision columns, about 70 flyers at once: "D1 DB is overloaded" on Home.
  // It reads offer ids only; the counts are the same.
  const viewerRead = ctx.offerStore.byFlyer;
  ctx.offerStore.byFlyer = async () => { throw new Error('the overview must not read the viewer rows'); };
  const lean = (await computeStoreRows(ctx, { now: NOW, stores: ['zeta'] }))[0];
  check('the overview counts from offer ids only, same numbers',
    lean.hotspots === 4 && lean.clickable === 3 && lean.priced === 1, JSON.stringify({ h: lean.hotspots, c: lean.clickable, p: lean.priced }));
  ctx.offerStore.byFlyer = viewerRead;
  const noIds = { ...ctx, offerStore: { ...ctx.offerStore, offerIdsByFlyer: undefined } };
  const old = (await computeStoreRows(noIds, { now: NOW, stores: ['zeta'] }))[0];
  check('a store without the id read still counts through byFlyer',
    old.clickable === 3 && old.priced === 1, JSON.stringify({ c: old.clickable, p: old.priced }));

  // No queue (migration not applied / lookup fails) -> priced spots only.
  ctx.offerStore.pricePendingIdsByFlyer = async () => { throw new Error('no such table: price_pending'); };
  zeta = (await computeStoreRows(ctx, { now: NOW, stores: ['zeta'] }))[0];
  check('a queue failure falls back to priced spots only',
    zeta.clickable === 1 && zeta.priced === 1, JSON.stringify({ c: zeta.clickable, p: zeta.priced }));
  console.log('unpriced clickable coverage passed');
}

// --- subsystem checks + scheduler heartbeat --------------------------------------
{
  const ctx = await buildFixture();
  let checks = await subsystemChecks(ctx, { now: NOW });
  const by = Object.fromEntries(checks.map((c) => [c.name, c]));
  check('D1 passes', by.D1.status === 'PASS');
  check('KV passes', by.KV.status === 'PASS');
  check('Brochure Engine passes with current flyers', by['Brochure Engine'].status === 'PASS');
  check('Offers Engine passes with current offers', by['Offers Engine'].status === 'PASS');
  check('Hotspots detail exposes clickable/total', by.Hotspots.detail === '3/6 spots clickable', by.Hotspots.detail);
  check('Search unconfigured without connector', by.Search.status === 'UNCONFIGURED');
  check('Notifier unconfigured without topic', by.Notifier.status === 'UNCONFIGURED');
  const offChecks = await subsystemChecks({ ...ctx, pushDisabled: true }, { now: NOW });
  check('Notifier DISABLED when push is switched off',
    offChecks.find((c) => c.name === 'Notifier').status === 'DISABLED');
  check('Scheduler UNKNOWN before any coordinator row', by.Scheduler.status === 'UNKNOWN', by.Scheduler.detail);

  // A recent cron coordinator row flips the heartbeat to PASS…
  await ctx.opsStore.record({ ts: '2026-07-10T06:00:00Z', action: 'cron:fanout', origin: 'cron', ok: true });
  checks = await subsystemChecks(ctx, { now: NOW });
  check('Scheduler PASS on a fresh heartbeat', checks.find((c) => c.name === 'Scheduler').status === 'PASS');

  // …and a stale one (3 days old, daily watch cron missing) reads FAIL.
  const staleCtx = await buildFixture();
  await staleCtx.opsStore.record({ ts: '2026-07-07T06:00:00Z', action: 'cron:fanout', origin: 'cron', ok: true });
  checks = await subsystemChecks(staleCtx, { now: NOW });
  check('Scheduler FAIL on a stale heartbeat', checks.find((c) => c.name === 'Scheduler').status === 'FAIL');
  check('healthPct excludes UNCONFIGURED/UNKNOWN', healthPct([
    { status: 'PASS' },
    { status: 'FAIL' },
    { status: 'UNCONFIGURED' },
    { status: 'UNKNOWN' },
    { status: 'DISABLED' },
  ]) === 50);
  console.log('subsystem checks ✅');
}

// --- System Confidence -------------------------------------------------------------
{
  const ctx = await buildFixture();
  await ctx.opsStore.record({ ts: '2026-07-10T06:00:00Z', action: 'cron:fanout', origin: 'cron', ok: true });
  const storeRows = await computeStoreRows(ctx, { now: NOW });
  const checks = await subsystemChecks(ctx, { storeRows, now: NOW });
  const conf = systemConfidence({ storeRows, checks });
  const comp = Object.fromEntries(conf.components.map((c) => [c.key, c]));

  // freshness: alpha, delta, epsilon fresh -> 3/5 = 60.
  check('freshness component 60', comp.freshness.score === 60, String(comp.freshness.score));
  // coverage: alpha 100 + epsilon 25 -> 62.5.
  check('coverage component 62.5', comp.coverage.score === 62.5, String(comp.coverage.score));
  // offers: alpha + epsilon have current offers -> 2/5 = 40.
  check('offers component 40', comp.offers.score === 40, String(comp.offers.score));
  check('scheduler component 100', comp.scheduler.score === 100);
  check('confidence within bounds', conf.score >= 0 && conf.score <= 100, String(conf.score));
  // exact blend: (60*30 + 62.5*25 + 40*15 + 100*15 + subsystems*15) / 100
  const subs = comp.subsystems.score;
  const expected = Math.round((60 * 30 + 62.5 * 25 + 40 * 15 + 100 * 15 + subs * 15) / 100);
  check('confidence blend exact', conf.score === expected, `${conf.score} != ${expected}`);

  // A component with no signal is excluded and weights renormalize.
  const noCov = systemConfidence({
    storeRows: storeRows.map((r) => ({ ...r, coverage: null, hotspots: 0, clickable: 0 })),
    checks,
  });
  check('missing coverage excluded, not zeroed', noCov.components.find((c) => c.key === 'coverage').score === null && noCov.score > 0);
  console.log('system confidence ✅');
}

// --- scheduler info + cronNext ------------------------------------------------------
{
  const ctx = await buildFixture();
  await ctx.opsStore.record({ ts: '2026-07-10T05:46:00Z', action: 'cron:watches', origin: 'cron', ok: true });
  const info = await schedulerInfo(ctx, { now: NOW });
  check('scheduler healthy with fresh heartbeat', info.healthy === true, info.detail);
  check('last cron runs listed', info.lastRuns.length === 1 && info.lastRuns[0].action === 'cron:watches');
  const pipeline = info.crons.find((c) => c.name === 'pipeline');
  // 2026-07-10 12:00Z is a Friday (dow 5, a cron day) — next fire is Tue 06:00Z.
  check('pipeline next fire Tue 06:00Z', pipeline.nextRun === '2026-07-14T06:00:00.000Z', pipeline.nextRun);
  const watches = info.crons.find((c) => c.name === 'watches');
  check('watches next fire tomorrow 05:45Z', watches.nextRun === '2026-07-11T05:45:00.000Z', watches.nextRun);

  check('cronNext same-day when before fire time', cronNext('0 6 * * 2,3,5', new Date('2026-07-10T04:00:00Z'))?.toISOString() === '2026-07-10T06:00:00.000Z');
  // Day names (production form): Thu 2026-10-08 06:01 -> next is Mon 10-12, skipping Fri-Sun.
  check('cronNext reads day names', cronNext('0 6 * * MON,TUE,WED,THU', new Date('2026-10-08T06:01:00Z'))?.toISOString() === '2026-10-12T06:00:00.000Z');
  check('cronNext day names are case-insensitive', cronNext('0 6 * * wed', new Date('2026-10-09T00:00:00Z'))?.toISOString() === '2026-10-14T06:00:00.000Z');
  check('cronNext rejects malformed exprs', cronNext('not a cron') === null && cronNext('0 6 * *') === null);
  console.log('scheduler info ✅');
}

// --- self test ------------------------------------------------------------------------
{
  const ctx = await buildFixture();
  await ctx.opsStore.record({ ts: '2026-07-10T06:00:00Z', action: 'cron:fanout', origin: 'cron', ok: true });
  ctx.searchClient = {
    async search() {
      return [{ name: 'x', price: 1 }];
    },
  };
  const st = await selfTest(ctx, { now: NOW });
  const by = Object.fromEntries(st.checks.map((c) => [c.name, c]));
  check('self test KV round-trip PASS', by.KV.status === 'PASS' && by.KV.detail.includes('round-trip'));
  check('self test live search PASS', by.Search.status === 'PASS' && by.Search.detail === 'live query ok');
  check('self test probe key cleaned up', !ctx.objectStore.objects.has('ops/selftest-probe'));
  check('self test carries confidence + rows', st.confidence.score > 0 && st.storeRows.length === 5);

  // A broken object store must read FAIL, never throw.
  const broken = await buildFixture();
  broken.objectStore.put = async () => {
    throw new Error('kv write refused');
  };
  const st2 = await selfTest(broken, { now: NOW });
  check('broken KV reads FAIL', st2.checks.find((c) => c.name === 'KV').status === 'FAIL');
  console.log('self test ✅');
}

// --- Operations Center: Vision Progress / Queue / Cron (§1,§4,§5) ---------------
{
  const OPS_ROWS = [
    { action: 'cron:enrich', origin: 'cron', ts: '2026-07-10T11:50:00Z', ok: 1, elapsed_ms: 4200, detail: JSON.stringify({ enriched: 30, batches: 4 }) },
    { action: 'cron:enrich', origin: 'cron', ts: '2026-07-10T11:20:00Z', ok: 1, elapsed_ms: 4000, detail: JSON.stringify({ enriched: 30 }) },
    { action: 'ingest', origin: 'cron', ts: '2026-07-10T06:00:00Z', ok: 1, elapsed_ms: 9000 },
  ];
  const stubCtx = (over = {}) => ({
    crons: { enrich: '10,30,50 * * * *', pipeline: '0 6 * * 2,3,5', watches: '45 5 * * *' },
    opsStore: {
      async list({ origin, limit } = {}) {
        const rows = origin ? OPS_ROWS.filter((r) => r.origin === origin) : OPS_ROWS;
        return rows.slice(0, limit || 50);
      },
    },
    offerStore: { async counts() { return { total: 100, current: 60, stores: 4 }; } },
    enrichStore: {
      async coverage() { return { withCrop: 50, attempted: 40, enriched: 35, servable: 30, declined: 5, remaining: 10, coverage: 80 }; },
      async countDebris() { return 10; },
      async verdictCounts() { return { minted: 80, unresolved: 5, declined: 3, low_corroboration: 2, too_few_tokens: 1, or_deal: 0 }; },
    },
    registryStore: {
      async productCount() { return 25; },
      async sightingsCount() { return 120; },
      async stats() { return { products: { active: 20, dormant: 3, merged: 2, flagged: 1, assortments: 0 }, bands: { auto: 50, review: 10, created: 20 } }; },
    },
    ...over,
  });

  const rate = await enrichRate(stubCtx(), { now: NOW });
  check('enrichRate sums detail.enriched over window', rate.enriched === 60 && rate.perHour === 2.5, JSON.stringify(rate));

  const prog = await visionProgress(stubCtx(), { now: NOW });
  check('visionProgress passes coverage + registry counts', prog.coverage === 80 && prog.remaining === 10 && prog.registryProducts === 25 && prog.sightings === 120);
  check('visionProgress ETA from rate', prog.rate === 2.5 && prog.etaHours === 4, `${prog.rate}/${prog.etaHours}`);
  check('visionProgress next enrich cron computed', prog.nextCron === '2026-07-10T12:10:00.000Z', prog.nextCron);
  check('visionProgress worker idle when last enrich is stale', prog.worker === 'idle', prog.worker);

  const verifiedProgress = await visionProgress(stubCtx({
    enrichStore: {
      async coverage() {
        return { withCrop: 50, attempted: 40, enriched: 35, verified: 12, servable: 12, declined: 5, remaining: 10, coverage: 80 };
      },
    },
  }), { now: NOW });
  check('visionProgress keeps Enrichment separate from two-match Verification',
    verifiedProgress.enriched === 35 && verifiedProgress.verified === 12,
    `${verifiedProgress.enriched}/${verifiedProgress.verified}`);

  const running = await visionProgress(
    stubCtx({
      opsStore: {
        async list({ origin, limit } = {}) {
          const rows = [{ action: 'cron:enrich', origin: 'cron', ts: '2026-07-10T11:59:30Z', ok: 1, elapsed_ms: 100, detail: '{}' }];
          return (origin ? rows.filter((r) => r.origin === origin) : rows).slice(0, limit || 50);
        },
      },
    }),
    { now: NOW },
  );
  check('visionProgress worker running on a <2min enrich row', running.worker === 'running');

  const q = await queueSnapshot(stubCtx(), { now: NOW });
  check('queueSnapshot vision + resolution + deferred sum', q.vision.queued === 10 && q.resolution.minted === 80 && q.resolution.deferred === 6, JSON.stringify(q.resolution));

  const cm = await cronMonitor(stubCtx(), { now: NOW });
  check('cronMonitor covers every schedule with a parsed last detail', cm.crons.length === 3 && cm.crons.find((c) => c.name === 'enrich').last.detail.enriched === 30);
  check('cronMonitor next fire for enrich', cm.crons.find((c) => c.name === 'enrich').nextRun === '2026-07-10T12:10:00.000Z');
  console.log('vision progress + queue + cron ✅');
}

// --- Operations Center: Pipeline Health + Diagnostics (§6,§7) -------------------
{
  const ctx = await buildFixture();
  ctx.crons = { ...ctx.crons, enrich: '10,30,50 * * * *' };
  ctx.enrichStore = {
    async coverage() { return { withCrop: 50, attempted: 40, enriched: 35, servable: 30, declined: 5, remaining: 10, coverage: 80 }; },
    async verdictCounts() { return { minted: 80, unresolved: 5, declined: 3, low_corroboration: 2, too_few_tokens: 1, or_deal: 0 }; },
    async countDebris() { return 10; },
  };
  ctx.registryStore = { async stats() { return { products: { active: 20, dormant: 3, merged: 2, flagged: 1, assortments: 0 }, bands: { auto: 50, review: 10, created: 20 } }; } };
  ctx.offerStore.oldestUnenrichedAge = async () => '2026-07-10T09:00:00Z';
  await ctx.opsStore.record({ ts: '2026-07-10T06:00:00Z', action: 'cron:fanout', origin: 'cron', ok: true, elapsed_ms: 9000 });
  await ctx.opsStore.record({ ts: '2026-07-10T11:50:00Z', action: 'cron:enrich', origin: 'cron', ok: true, elapsed_ms: 4200 });

  const ph = await pipelineHealth(ctx, { now: NOW });
  check('pipelineHealth emits the 7 stages in order', ph.stages.map((s) => s.name).join(',') === 'OCR,Vision,Resolve,Registry,Sightings,Price History,Search', ph.stages.map((s) => s.name).join(','));
  check('Vision stage reflects the backlog as warn', ph.stages.find((s) => s.name === 'Vision').status === 'warn');
  check('Registry stage warns on a flagged product', ph.stages.find((s) => s.name === 'Registry').status === 'warn');

  // The three grid-mirrored stages are judged without building the grid: no
  // store sweep, and the same verdict and wording the grid gives.
  {
    const listCurrent = ctx.metadataStore.listCurrent.bind(ctx.metadataStore);
    let sweeps = 0;
    ctx.metadataStore.listCurrent = async (...args) => { sweeps += 1; return listCurrent(...args); };
    const again = await pipelineHealth(ctx, { now: NOW });
    check('pipelineHealth does not sweep the stores', sweeps === 0, String(sweeps));
    const grid = await subsystemChecks(ctx, { now: NOW });
    const verdict = { PASS: 'healthy', FAIL: 'fail' };
    for (const [stage, name] of [['OCR', 'Offers Engine'], ['Price History', 'Price History'], ['Search', 'Search']]) {
      const check_ = grid.find((c) => c.name === name);
      const got = again.stages.find((s) => s.name === stage);
      check(`pipeline ${stage} agrees with the grid's ${name}`,
        got.status === (verdict[check_.status] || 'warn') && (stage === 'OCR' || got.detail === check_.detail),
        `${got.status}/${got.detail} vs ${check_.status}/${check_.detail}`);
    }
    ctx.metadataStore.listCurrent = listCurrent;

    const counts = ctx.offerStore.counts;
    ctx.offerStore.counts = async () => { throw new Error('D1 unavailable'); };
    const broken = await pipelineHealth(ctx, { now: NOW });
    check('a failed offer count fails the OCR stage, not the whole card',
      broken.stages.find((s) => s.name === 'OCR').status === 'fail' && broken.stages.length === 7);
    ctx.offerStore.counts = counts;
  }

  const ls = await latencyStats(ctx, { now: NOW });
  // ingest group = delta's ok ingest (900) + the cron:fanout (9000) -> 4950.
  check('latencyStats: D1 probe + ingest latency + queue age', typeof ls.probes.d1 === 'number' && ls.latency.ingest === 4950 && ls.queueAgeMs === 3 * 3600000, `${ls.latency.ingest}/${ls.queueAgeMs}`);
  check('latencyStats names the 3 un-instrumented metrics', ls.notInstrumented.length === 3);
  console.log('pipeline health + diagnostics ✅');
}

// --- Regression 2026-11-11: the readers that still shared a newest-N window ------
// The price lanes write three audit rows a minute, so a "newest 200 rows of
// every action" read holds about one hour. The enrich rate summed that hour and
// divided by 24; "Last enrich cron" read a newest-30 window and said "never";
// the latency averages found no ingest row at all. Each must survive the flood.
{
  const ctx = await buildFixture();
  ctx.crons = { ...ctx.crons, enrich: '10,30,50 * * * *' };
  ctx.enrichStore = {
    async coverage() { return { withCrop: 500, attempted: 400, enriched: 350, servable: 300, declined: 5, remaining: 100, coverage: 80 }; },
  };
  // Six fires over the last six hours, 20 offers each, then a busy price drain.
  for (let h = 6; h >= 1; h -= 1) {
    await ctx.opsStore.record({
      ts: new Date(NOW.getTime() - h * 3600000).toISOString(),
      action: 'cron:enrich', origin: 'cron', ok: true, elapsed_ms: 4000, detail: { enriched: 20 },
    });
  }
  await ctx.opsStore.record({ ts: '2026-07-10T11:00:00Z', action: 'ops:resolve', origin: 'ops', ok: true, elapsed_ms: 600 });
  for (let i = 0; i < 450; i += 1) {
    await ctx.opsStore.record({ ts: '2026-07-10T11:59:00Z', action: 'price-fallback', origin: 'cron', ok: true, elapsed_ms: 50000 });
  }
  const rate = await enrichRate(ctx, { now: NOW });
  check('enrichRate counts the whole day behind 450 newer rows', rate.enriched === 120 && rate.perHour === 5, JSON.stringify(rate));
  const prog = await visionProgress(ctx, { now: NOW });
  check('visionProgress still finds the last enrich cron',
    prog.lastCron && prog.lastCron.ts === '2026-07-10T11:00:00.000Z' && prog.rate === 5 && prog.etaHours === 20,
    JSON.stringify({ last: prog.lastCron && prog.lastCron.ts, rate: prog.rate, eta: prog.etaHours }));
  const ls = await latencyStats(ctx, { now: NOW });
  check('latency averages are read per action, not from the flooded window',
    ls.latency.ingest === 900 && ls.latency.vision === 4000 && ls.latency.resolve === 600,
    JSON.stringify(ls.latency));
  check('probes are timed without the full health grid', typeof ls.probes.d1 === 'number' && typeof ls.probes.kv === 'number');

  // A read that comes back FULL before the window starts (a background job
  // writes a row a minute): the rate is over the hours the rows really cover.
  const busy = await buildFixture();
  for (let m = 500; m >= 1; m -= 1) {
    await busy.opsStore.record({
      ts: new Date(NOW.getTime() - m * 60000).toISOString(),
      action: 'enrich', origin: 'ops', ok: true, detail: { job: 'vision', enriched: 3 },
    });
  }
  const busyRate = await enrichRate(busy, { now: NOW });
  check('a truncated read is rated over the span it covers, not over 24 h',
    busyRate.enriched === 1200 && busyRate.perHour === 180, JSON.stringify(busyRate));
  console.log('per-action audit reads ✅');
}

// --- Regression 2026-11-11: the Cron Monitor read actions nothing writes ---------
// `watches` -> cron:watches, `maintenance` -> cron:maintenance and `visionDrain`
// -> cron:visionDrain are not written by any code path, so those three rows
// said "no runs" forever. Watch rounds live in watch_runs (real SQL, real schema).
{
  const { createSqliteD1 } = await import('../storage/testSqliteD1.mjs');
  const { watchSlots } = await import('./status.js');
  const { db, raw, close } = createSqliteD1([new URL('../../schema.sql', import.meta.url)]);
  const run = raw.prepare(
    `INSERT INTO watch_runs (id, watch_id, slot_key, slot_period, scheduled_at, status,
       next_attempt_at, completed_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  const slot = (key, period, at, rows) => rows.forEach(([status, done], i) =>
    run.run(`${key}-${i}`, `w${i}`, key, period, at, status, at, done, at, at));
  slot('2026-07-09-PM', 'PM', '2026-07-09T16:00:00.000Z', [
    ['completed', '2026-07-09T16:01:00.000Z'], ['completed', '2026-07-09T16:04:00.000Z'], ['incomplete', null],
  ]);
  slot('2026-07-10-AM', 'AM', '2026-07-10T04:00:00.000Z', [
    ['completed', '2026-07-10T04:02:00.000Z'], ['completed', '2026-07-10T04:03:00.000Z'],
  ]);
  slot('2026-07-10-NOW', 'PM', '2026-07-10T11:45:00.000Z', [['completed', '2026-07-10T11:46:00.000Z'], ['retrying', null]]);

  const slots = await watchSlots(db, { now: NOW, limit: 8 });
  check('watchSlots lists rounds newest first with their counts',
    slots.map((s) => s.slot).join(',') === '2026-07-10-NOW,2026-07-10-AM,2026-07-09-PM' &&
      slots[0].open === 1 && slots[0].elapsedMs === null &&
      slots[1].completed === 2 && slots[1].elapsedMs === 180000 &&
      slots[2].incomplete === 1 && slots[2].elapsedMs === 240000,
    JSON.stringify(slots));
  const settled = await watchSlots(db, { now: NOW, minAgeMs: 3600000, limit: 1 });
  check('minAgeMs skips the round still inside its first hour (the digest read)',
    settled.length === 1 && settled[0].slot === '2026-07-10-AM', JSON.stringify(settled));
  check('no database bound -> no rounds, no throw', (await watchSlots(null, { now: NOW })).length === 0);

  const ctx = await buildFixture();
  ctx.db = db;
  ctx.crons = {
    watches: '* * * * *', maintenance: '45 5 * * *', visionDrain: '* * * * *',
    digest: '0 5 * * *', priceFallback: '* * * * *', minimarts: '*/2 * * * *',
  };
  await ctx.opsStore.record({ ts: '2026-07-06T05:45:00Z', action: 'registry:maintain', origin: 'cron', ok: true, detail: { dormant: 2 } });
  // An ops-tagged CHILD failure and a background-job fire share action+origin:
  // only the job's fire (detail.job) is the visionDrain schedule's run.
  await ctx.opsStore.record({ ts: '2026-07-10T09:00:00Z', action: 'enrich', origin: 'ops', ok: true, detail: { job: 'vision', enriched: 12 } });
  await ctx.opsStore.record({ ts: '2026-07-10T09:30:00Z', action: 'enrich', origin: 'ops', ok: false, error: 'child failed', detail: { scanned: 1 } });
  await ctx.opsStore.record({ ts: '2026-07-10T05:00:00Z', action: 'cron:digest', origin: 'cron', ok: true });
  await ctx.opsStore.record({ ts: '2026-07-10T11:58:00Z', action: 'cron:minimarts', origin: 'cron', ok: true });
  await ctx.opsStore.record({ ts: '2026-07-10T11:59:00Z', action: 'price-fallback', origin: 'cron', ok: true });
  const cm = await cronMonitor(ctx, { now: NOW });
  const row = (name) => cm.crons.find((c) => c.name === name);
  check('watches: last round from watch_runs, judged on what settled',
    row('watches').last && row('watches').last.ts === '2026-07-10T11:45:00.000Z' && row('watches').last.ok === true &&
      row('watches').runs.length === 3 && row('watches').runs[2].ok === false &&
      row('watches').runs[2].error === '1 of 3 watch(es) incomplete',
    JSON.stringify(row('watches')));
  check('maintenance reads registry:maintain',
    row('maintenance').action === 'registry:maintain' && row('maintenance').last?.detail.dormant === 2,
    JSON.stringify(row('maintenance').last));
  check('visionDrain reads the background job fires only',
    row('visionDrain').runs.length === 1 && row('visionDrain').last.detail.enriched === 12,
    JSON.stringify(row('visionDrain').runs));
  check('digest, minimarts and the price lanes each show their own last run',
    row('digest').last?.ts === '2026-07-10T05:00:00Z' && row('minimarts').last?.ts === '2026-07-10T11:58:00Z' &&
      row('priceFallback').last?.ts === '2026-07-10T11:59:00Z');
  const lsw = await latencyStats(ctx, { now: NOW });
  check('watch-round latency averages the settled rounds', lsw.latency.watches === 210000, String(lsw.latency.watches));
  close();
  console.log('cron monitor sources ✅');
}

// --- Regression 2026-11-11: the Scheduler check could not see a missed pipeline --
// Any cron row inside 30 h passed it, and the minute tick writes rows all day,
// so it stayed PASS while the pipeline fired on the wrong days (2026-10-09).
{
  const { cronPrev } = await import('./status.js');
  check('cronPrev: the latest scheduled minute at or before now',
    cronPrev('0 6 * * MON,TUE,WED,THU', NOW).toISOString() === '2026-07-09T06:00:00.000Z' &&
      cronPrev('0 6 * * 2,3,5', new Date('2026-07-10T06:00:30Z')).toISOString() === '2026-07-10T06:00:00.000Z' &&
      cronPrev('nonsense', NOW) === null);

  const sched = async (ctx) => (await subsystemChecks(ctx, { now: NOW })).find((c) => c.name === 'Scheduler');
  // The fixture's pipeline is Tue/Wed/Fri 06:00; NOW is Friday 12:00.
  const missed = await buildFixture();
  await missed.opsStore.record({ ts: '2026-07-08T06:00:05Z', action: 'cron:fanout', origin: 'cron', ok: true });
  await missed.opsStore.record({ ts: '2026-07-10T11:59:00Z', action: 'price-fallback', origin: 'cron', ok: true });
  const m = await sched(missed);
  check('a fresh heartbeat no longer hides a missed pipeline fire',
    m.status === 'FAIL' && /pipeline missed its 2026-07-10 06:00Z fire/.test(m.detail), m.detail);

  const fired = await buildFixture();
  await fired.opsStore.record({ ts: '2026-07-10T06:00:05Z', action: 'cron:fanout', origin: 'cron', ok: true });
  check('the fire that ran on time passes', (await sched(fired)).status === 'PASS');

  // 06:10 on a fire day: the coordinator has not written its row yet.
  const early = await buildFixture();
  await early.opsStore.record({ ts: '2026-07-08T06:00:05Z', action: 'cron:fanout', origin: 'cron', ok: true });
  await early.opsStore.record({ ts: '2026-07-10T06:09:00Z', action: 'price-fallback', origin: 'cron', ok: true });
  const e = (await subsystemChecks(early, { now: new Date('2026-07-10T06:10:00Z') })).find((c) => c.name === 'Scheduler');
  check('inside the grace after a fire, the run in flight is not "missed"', e.status === 'PASS', e.detail);

  const never = await buildFixture();
  await never.opsStore.record({ ts: '2026-07-10T11:59:00Z', action: 'price-fallback', origin: 'cron', ok: true });
  check('a pipeline that never recorded a fan-out is not judged', (await sched(never)).status === 'PASS');
  console.log('scheduler pipeline check ✅');
}

if (failures) {
  console.error(`\n${failures} test(s) failed.`);
  process.exit(1);
}
console.log('\nAll ops status tests passed.');
