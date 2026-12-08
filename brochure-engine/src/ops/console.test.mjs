// ops/console.test.mjs — offline tests for the Operations Console: auth
// (token, session cookie, rate limiting, bearer), route surface, the
// production-path dispatch rule (SELF fan-out when bound, per-store audit rows
// from the /ingest children), Repair Unhealthy / Retry Failed target
// resolution, Emergency Heal pipeline + typed confirmation, verification
// summaries, and the engine's /ingest mode param.
// Run: node src/ops/console.test.mjs

import { handleOps, OPS_PATH } from './console.js';
import { CONSOLE_HTML } from './ui.js';
import { handleRequest } from '../engine.js';
import {
  createMemoryMetadataStore,
  createMemoryOfferStore,
  createMemoryOpsStore,
  createMemoryHistoryStore,
  createMemoryWatchStore,
} from '../storage/local.js';
import { createMemoryPriceAlertStore } from '../priceAlert/store.js';
import { marketDate } from '../marketDate.js';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const enc = new TextEncoder();
const today = new Date().toISOString().slice(0, 10);
const inWeek = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
const lastMonth = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);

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

// Scripted providers driving the REAL ingest pipeline (engine.js ingestTarget):
//   held  — the collector confirms the pre-seeded current flyer (an unchanged
//           week: candidate.existing -> deduped, run succeeds)
//   empty — the collector finds nothing ("no brochure" -> failed target)
//   throw — the source is down (collector error -> failed target)
function provider(id, { collect = 'empty', held = null } = {}) {
  return {
    id,
    label: id.toUpperCase(),
    regions: { central: {} },
    strategies: [
      {
        name: 'stub',
        async collect() {
          if (collect === 'throw') throw new Error('stub source down');
          if (collect === 'held') return [{ existing: held }];
          return [];
        },
      },
    ],
  };
}

async function buildCtx({ withSelf = true } = {}) {
  const registry = {
    alpha: provider('alpha', {
      collect: 'held',
      held: { id: 'alpha:central:2026-W28', checksum: 'sha256:alpha', storage_key: 'alpha/central/2026-W28' },
    }),
    beta: provider('beta'),
    gamma: provider('gamma', { collect: 'throw' }),
  };
  const metadataStore = createMemoryMetadataStore();
  const offerStore = createMemoryOfferStore();
  const opsStore = createMemoryOpsStore();
  const objectStore = memoryObjectStore();

  // alpha: healthy — fresh flyer, 2/2 clickable spots, current offers.
  await metadataStore.upsert({
    id: 'alpha:central:2026-W28',
    store: 'alpha',
    region: 'central',
    edition: '2026-W28',
    title: null,
    valid_from: today,
    valid_to: inWeek,
    detected_at: new Date().toISOString(),
    source_type: 'images',
    source_url: 'https://agg.example/offers/alpha-9/111/weekly',
    pdf_url: null,
    checksum: 'sha256:alpha',
    collector: 'd4d',
    storage_key: 'alpha/central/2026-W28',
  });
  objectStore.objects.set('brochures/alpha/central/2026-W28/hotspots.json', {
    bytes: enc.encode(JSON.stringify({ pages: [{ index: 0, spots: [{ offerId: 'A' }, { offerId: 'B' }] }] })),
  });
  await offerStore.upsertMany([
    { id: 'alpha:central:d4d:A', store: 'alpha', region: 'central', source: 'd4d', offer_id: 'A', flyer_ref: '111', price: 5, valid_from: today, valid_to: inWeek, detected_at: 'x', search_text: 'x' },
    { id: 'alpha:central:d4d:B', store: 'alpha', region: 'central', source: 'd4d', offer_id: 'B', flyer_ref: '111', price: 6, valid_from: today, valid_to: inWeek, detected_at: 'x', search_text: 'x' },
  ]);

  // beta: unhealthy — its only flyer expired a month ago (STALE).
  await metadataStore.upsert({
    id: 'beta:central:2026-W23',
    store: 'beta',
    region: 'central',
    edition: '2026-W23',
    title: null,
    valid_from: lastMonth,
    valid_to: lastMonth,
    detected_at: `${lastMonth}T06:00:00Z`,
    source_type: 'link',
    source_url: 'https://beta.example/offers',
    pdf_url: null,
    checksum: 'sha256:beta',
    collector: 'officialLink',
    storage_key: 'beta/central/2026-W23',
  });

  // gamma: unhealthy — holds nothing (NO_FLYER) and its collector throws.

  const ctx = {
    registry,
    metadataStore,
    offerStore,
    opsStore,
    objectStore,
    historyStore: createMemoryHistoryStore(),
    watchStore: createMemoryWatchStore(),
    offersSource: null, // offers ingest skips cleanly (provider config carries no offers address)
    notifier: null,
    searchClient: null,
    pipeline: { ingest: async () => ({ status: 'new', doc: {} }) },
    ingestSecret: 'dev',
    opsToken: 'test-ops-token',
    crons: { pipeline: '0 6 * * 2,3,5', watches: '45 5 * * *' },
  };
  if (withSelf) {
    // The SELF service binding, faithfully: a fetch that re-enters this same
    // Worker's router in a "fresh invocation".
    ctx.selfCalls = [];
    ctx.self = {
      fetch: (url, init) => {
        ctx.selfCalls.push(String(url));
        return handleRequest(new Request(url, init), ctx);
      },
    };
  }
  return ctx;
}

const B = 'https://engine.test' + OPS_PATH;
const req = (ctx, path, opts = {}) => handleOps(new Request(B + path, opts), ctx);
const post = (ctx, path, body, headers = {}) =>
  req(ctx, path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

// --- mount + auth ------------------------------------------------------------------
{
  const ctx = await buildCtx();

  check('non-ops paths return null (engine handles them)', (await handleOps(new Request('https://engine.test/brochures'), ctx)) === null);
  check('prefix look-alike is not captured', (await handleOps(new Request('https://engine.test/__opsx'), ctx)) === null);

  let r = await req(ctx, '');
  const html = await r.text();
  check('UI served with strict CSP', r.status === 200 && html.includes('System Confidence') && (r.headers.get('Content-Security-Policy') || '').includes("default-src 'none'"));
  check('UI explains a source with no current brochure', html.includes('No current brochure advertised by the source'));
  check('UI distinguishes zero request allowance from monthly quota and transient limits',
    html.includes('Workspace/model request allowance is zero') &&
    html.includes('Monthly/account quota exhausted') &&
    html.includes('Short-term request rate limit') &&
    html.includes('This is not monthly usage exhaustion'));
  check('UI never cached or indexed', r.headers.get('Cache-Control') === 'no-store' && (r.headers.get('X-Robots-Tag') || '').includes('noindex'));
  check('no CORS on ops responses', !r.headers.get('Access-Control-Allow-Origin'));

  r = await req(ctx, '/api/overview');
  check('unauthenticated API -> 401', r.status === 401);

  r = await post(ctx, '/api/login', { token: 'wrong' });
  check('bad login -> 401', r.status === 401);

  // Regression 2026-11-11: a body that parses to null (or a list, or a string)
  // threw on `body.token` and answered 500 instead of refusing the login.
  for (const [label, body] of [['null', null], ['a list', ['x']], ['a string', 'x']]) {
    r = await post(ctx, '/api/login', body, { 'CF-Connecting-IP': '7.7.7.' + label.length });
    check(`login with ${label} for a body -> 401, not 500`, r.status === 401, String(r.status));
  }

  r = await post(ctx, '/api/login', { token: 'test-ops-token' });
  const cookie = (r.headers.get('Set-Cookie') || '').split(';')[0];
  check('good login sets persistent HttpOnly Strict cookie', r.status === 200 && cookie.startsWith('ops_session=') && /HttpOnly/.test(r.headers.get('Set-Cookie')) && /SameSite=Strict/.test(r.headers.get('Set-Cookie')) && /Max-Age=315360000(?:;|$)/.test(r.headers.get('Set-Cookie')));

  r = await req(ctx, '/api/overview', { headers: { Cookie: cookie } });
  check('cookie auth works', r.status === 200);

  r = await req(ctx, '/api/overview', { headers: { Authorization: 'Bearer test-ops-token' } });
  check('bearer auth works', r.status === 200);

  r = await req(ctx, '/api/overview', { headers: { Cookie: 'ops_session=' + (Date.now() + 9e6) + '.deadbeef' } });
  check('tampered cookie rejected', r.status === 401);

  // Rate limiting: 5 bad attempts lock the IP even with the right token.
  const ip = { 'CF-Connecting-IP': '9.9.9.9' };
  for (let i = 0; i < 5; i++) await post(ctx, '/api/login', { token: 'nope' }, ip);
  r = await post(ctx, '/api/login', { token: 'test-ops-token' }, ip);
  check('login rate limit locks after 5 fails', r.status === 429);
  r = await post(ctx, '/api/login', { token: 'test-ops-token' }, { 'CF-Connecting-IP': '8.8.8.8' });
  check('other IPs unaffected', r.status === 200);

  // Locked console without the secret.
  const locked = await buildCtx();
  locked.opsToken = undefined;
  r = await req(locked, '');
  check('missing OPS_TOKEN -> 503 locked', r.status === 503);
  console.log('mount + auth ✅');
}

// --- overview + inspector + diagnostics ----------------------------------------------
{
  const ctx = await buildCtx();
  const auth = { Authorization: 'Bearer test-ops-token' };

  const o = await (await req(ctx, '/api/overview', { headers: auth })).json();
  check('overview: registry drives the store list', o.stores.length === 3 && o.stores.some((s) => s.store === 'alpha'));
  check('overview: alpha healthy at 100% coverage', o.stores.find((s) => s.store === 'alpha').status === 'OK');
  check('overview: beta STALE, gamma NO_FLYER', o.stores.find((s) => s.store === 'beta').status === 'STALE' && o.stores.find((s) => s.store === 'gamma').status === 'NO_FLYER');
  check('overview carries confidence + checks + scheduler', typeof o.confidence.score === 'number' && o.checks.length >= 9 && o.scheduler.crons.length === 2);
  check('overview: scheduler verdict is the grid\'s own',
    o.scheduler.detail === o.checks.find((c) => c.name === 'Scheduler').detail);
  check('overview: no digest recorded yet -> null', o.digest === null);
  await ctx.opsStore.record({
    ts: '2026-11-12T05:00:00.000Z', action: 'cron:digest', origin: 'cron', ok: true, failed: 1,
    detail: { healthy: false, title: 'Super Search: 1 issue(s)', body: 'Needs attention: backup overdue', problems: ['backup overdue'], push: 'disabled' },
  });
  const withDigest = await (await req(ctx, '/api/overview', { headers: auth })).json();
  check('overview: the newest daily digest is carried for Home',
    withDigest.digest.healthy === false && withDigest.digest.problems[0] === 'backup overdue'
      && withDigest.digest.body.includes('backup overdue') && withDigest.digest.ts === '2026-11-12T05:00:00.000Z');

  const s = await (await req(ctx, '/api/store?id=alpha', { headers: auth })).json();
  check('inspector: flyer id + edition + counts', s.flyers[0].flyerRef === '111' && s.flyers[0].edition === '2026-W28' && s.hotspots === 2 && s.clickable === 2);
  check('inspector: unknown store -> 404', (await req(ctx, '/api/store?id=nope', { headers: auth })).status === 404);

  const d = await (await req(ctx, '/api/diagnostics', { headers: auth })).json();
  check('diagnostics: no errors yet, counts present', d.latestError === null && d.counts.currentFlyers === 2);
  ctx.mistralPools = {
    medium: [
      { id: 'medium-1', label: 'Medium key 1', key: 'secret-a' },
      { id: 'medium-2', label: 'Medium key 2', key: 'secret-b' },
      { id: 'medium-3', label: 'Medium key 3', key: 'secret-c' },
    ],
    small: [{ id: 'small-1', label: 'Small key', key: 'secret-s' }],
    ocr: [{ id: 'ocr-1', label: 'OCR key', key: 'secret-o' }],
  };
  await ctx.opsStore.record({
    action: 'enrich',
    ok: true,
    detail: {
      keyUsage: [
        { id: 'medium-1', status: 'ready', remainingPct: 88, observedAt: new Date().toISOString() },
      ],
    },
  });
  const vm = await (await req(ctx, '/api/vision/model', { headers: auth })).json();
  check('developer tool lists model-scoped key slots with remaining percentage',
    vm.keyPools.find((p) => p.pool === 'medium').keys[0].remainingPct === 88 &&
    vm.keyPools.find((p) => p.pool === 'medium').keys.length === 3);
  check('developer tool never serializes secret material', !JSON.stringify(vm).includes('secret-a'));
  console.log('read routes ✅');
}

// --- operations: production path, verification, audit ---------------------------------
{
  const ctx = await buildCtx();
  const auth = { Authorization: 'Bearer test-ops-token' };

  let r = await post(ctx, '/api/run', { op: 'all' }, auth);
  check('run without confirm -> 428', r.status === 428);

  r = await post(ctx, '/api/run', { op: 'all', confirm: true }, auth);
  const all = await r.json();
  check('Run All dispatches every store through SELF', ctx.selfCalls.length === 3 && ctx.selfCalls.every((u) => u.includes('/ingest?store=')), JSON.stringify(ctx.selfCalls));
  check('ops origin tagged on children', (await ctx.opsStore.list({ origin: 'ops' })).some((row) => row.action === 'ingest' && row.store === 'alpha'));
  check('run report carries per-store verification', all.verification.lines.length === 3 && all.verification.lines.find((l) => l.store === 'alpha').pass === true);
  check('run not ok while beta/gamma unhealthy', all.ok === false && all.verification.failures.sort().join(',') === 'beta,gamma');

  const coord = (await ctx.opsStore.list({})).find((row) => row.action === 'ops:all');
  check('coordinator audit row written', !!coord && coord.stores === 3 && coord.ok === 0);

  // Single store: still the same production path (SELF bound -> fan-out of 1).
  ctx.selfCalls.length = 0;
  r = await post(ctx, '/api/run', { op: 'store', stores: ['alpha'], confirm: true }, auth);
  const one = await r.json();
  check('single store rides the same child route', ctx.selfCalls.length === 1 && ctx.selfCalls[0].includes('store=alpha') && one.verification.lines.length === 1);

  // Regression: after brochure collection became resumable, the manual
  // single-store operation still dispatched exactly one child and verified the
  // old active flyer. A brochure larger than the 20-page batch therefore
  // returned before publication. The operator path must continue with
  // brochures-only children until `storeComplete:true`.
  const resumable = await buildCtx();
  resumable.selfCalls.length = 0;
  const scripted = [
    {
      totals: { detected: 0, new: 0, deduped: 0, failed: 0 },
      resumable: { storeComplete: false, flyerRef: '751686', nextPage: 20, pagesCollected: 20, batch: {} },
    },
    {
      totals: { detected: 0, new: 0, deduped: 0, failed: 0 },
      resumable: { storeComplete: false, flyerRef: '751686', nextPage: 40, pagesCollected: 20, batch: {} },
    },
    {
      totals: { detected: 1, new: 1, deduped: 0, failed: 0 },
      resumable: { storeComplete: true, flyerRef: '751686', pagesCollected: 10, batch: {} },
    },
  ];
  resumable.self.fetch = async (url) => {
    resumable.selfCalls.push(String(url));
    return new Response(JSON.stringify(scripted.shift()), {
      headers: { 'content-type': 'application/json' },
    });
  };
  r = await post(resumable, '/api/run', { op: 'store', stores: ['alpha'], confirm: true }, auth);
  const completed = await r.json();
  check(
    'single-store run drains resumable brochure through publication before verification',
    r.status === 200 &&
      resumable.selfCalls.length === 3 &&
      !resumable.selfCalls[0].includes('mode=brochures') &&
      resumable.selfCalls.slice(1).every((url) => url.includes('mode=brochures')) &&
      completed.fanout[0].result.publication.complete === true &&
      completed.fanout[0].result.publication.invocations === 3,
    JSON.stringify(completed.fanout),
  );

  // A successful D4D source check can legitimately find no active flyer. It
  // must carry that state explicitly instead of claiming new=1 and then
  // looking like a contradictory dispatch failure when verification is STALE.
  const noCurrent = await buildCtx();
  noCurrent.selfCalls.length = 0;
  noCurrent.self.fetch = async (url) => {
    noCurrent.selfCalls.push(String(url));
    return new Response(JSON.stringify({
      totals: { detected: 0, new: 0, deduped: 0, failed: 0 },
      resumable: {
        complete: false,
        storeComplete: true,
        status: 'no-current-source',
        advertisedBrochures: 0,
        pagesCollected: 0,
      },
    }), { headers: { 'content-type': 'application/json' } });
  };
  r = await post(noCurrent, '/api/run', {
    op: 'store', stores: ['beta'], confirm: true,
  }, auth);
  const noCurrentReport = await r.json();
  const noCurrentAudit = (await noCurrent.opsStore.list({ limit: 20 }))
    .find((row) => row.action === 'ops:store');
  check(
    'no-current-source is explicit and the stale verification remains authoritative',
    r.status === 200 &&
      noCurrentReport.ok === false &&
      noCurrentReport.fanout[0].ok === true &&
      noCurrentReport.fanout[0].result.totals.new === 0 &&
      noCurrentReport.source.noCurrentBrochure.join(',') === 'beta' &&
      noCurrentReport.verification.lines[0].status === 'STALE' &&
      noCurrentAudit?.error === 'no current brochure at source: beta',
    JSON.stringify(noCurrentReport),
  );

  // Regression: Repair Unhealthy Stores commonly targets more than one store.
  // The first resumable fix only drained when targets.length === 1, so a
  // multi-store repair verified stale flyers after one page batch and failed.
  const multiResumable = await buildCtx();
  multiResumable.selfCalls.length = 0;
  const scriptsByStore = {
    beta: [
      {
        totals: { detected: 0, new: 0, deduped: 0, failed: 0 },
        resumable: { storeComplete: false, flyerRef: '751836', nextPage: 20, pagesCollected: 20, batch: {} },
      },
      {
        totals: { detected: 0, new: 0, deduped: 0, failed: 0 },
        resumable: { storeComplete: false, flyerRef: '751836', nextPage: 40, pagesCollected: 20, batch: {} },
      },
      {
        totals: { detected: 1, new: 1, deduped: 0, failed: 0 },
        resumable: { storeComplete: true, flyerRef: '751836', pagesCollected: 6, batch: {} },
      },
    ],
    gamma: [
      {
        totals: { detected: 0, new: 0, deduped: 0, failed: 0 },
        resumable: { storeComplete: false, flyerRef: '751788', nextPage: 20, pagesCollected: 20, batch: {} },
      },
      {
        totals: { detected: 1, new: 1, deduped: 0, failed: 0 },
        resumable: { storeComplete: true, flyerRef: '751788', pagesCollected: 11, batch: {} },
      },
    ],
  };
  multiResumable.self.fetch = async (url) => {
    const parsed = new URL(url);
    const store = parsed.searchParams.get('store');
    multiResumable.selfCalls.push(String(url));
    return new Response(JSON.stringify(scriptsByStore[store].shift()), {
      headers: { 'content-type': 'application/json' },
    });
  };
  r = await post(multiResumable, '/api/run', { op: 'repair', confirm: true }, auth);
  const multiCompleted = await r.json();
  const multiFanout = Object.fromEntries(multiCompleted.fanout.map((line) => [line.store, line]));
  check(
    'multi-store repair drains every resumable brochure before verification',
    r.status === 200 &&
      multiResumable.selfCalls.length === 5 &&
      multiFanout.beta.ok === true &&
      multiFanout.beta.result.publication.invocations === 3 &&
      multiFanout.gamma.ok === true &&
      multiFanout.gamma.result.publication.invocations === 2 &&
      multiResumable.selfCalls.filter((url) => url.includes('mode=brochures')).length === 3,
    JSON.stringify(multiCompleted.fanout),
  );

  // Regression 2026-09-30: Run All split the 48-call budget evenly — 18 stores
  // got 2 calls each — and threw "did not complete within 2 invocations" for
  // every store whose flyers needed more batches, although each durable job was
  // advancing and the */2 resume cron published all of them minutes later.
  // The budget is now shared, and a store still advancing when it runs out is
  // handed off and verifies as PUBLISHING, not failed.
  const handoff = await buildCtx();
  handoff.selfCalls.length = 0;
  const hops = {};
  handoff.self.fetch = async (url) => {
    const store = new URL(url).searchParams.get('store');
    handoff.selfCalls.push(String(url));
    hops[store] = (hops[store] || 0) + 1;
    // alpha publishes on its second hop; beta and gamma are huge but advance.
    const done = store === 'alpha' && hops[store] === 2;
    return new Response(JSON.stringify({
      totals: { detected: done ? 1 : 0, new: done ? 1 : 0, deduped: 0, failed: 0 },
      resumable: done
        ? { storeComplete: true, flyerRef: '1', pagesCollected: 5, batch: {} }
        : { storeComplete: false, flyerRef: '1', nextPage: hops[store] * 8, pagesCollected: 8, batch: {} },
    }), { headers: { 'content-type': 'application/json' } });
  };
  handoff.collectionStore = {
    async listPending() {
      return ['beta', 'gamma'].map((store) => ({
        store, region: 'central', advertised_flyers: 1, advertised_pages: 400,
        collected_pages: 120, last_error: null, updated_at: new Date().toISOString(),
      }));
    },
  };
  r = await post(handoff, '/api/run', { op: 'all', confirm: true }, auth);
  const handed = await r.json();
  const handedFanout = Object.fromEntries(handed.fanout.map((line) => [line.store, line]));
  check(
    'Run All shares one budget and hands still-advancing stores to the resume cron',
    r.status === 200 &&
      handoff.selfCalls.length === 48 &&
      handed.fanout.every((line) => line.ok) &&
      handedFanout.alpha.result.publication.complete === true &&
      handedFanout.alpha.result.publication.invocations === 2 &&
      handedFanout.beta.result.publication.handedOff === true &&
      handedFanout.gamma.result.publication.handedOff === true &&
      handedFanout.beta.result.publication.invocations + handedFanout.gamma.result.publication.invocations === 46 &&
      handed.handedOff.sort().join(',') === 'beta,gamma',
    JSON.stringify(handed.fanout.map((line) => [line.store, line.ok, line.error || line.result?.publication])),
  );
  check(
    'handed-off stores verify as PUBLISHING, not failures, and the run passes',
    handed.ok === true &&
      handed.verification.failures.length === 0 &&
      handed.verification.publishing.sort().join(',') === 'beta,gamma' &&
      handed.verification.lines.find((line) => line.store === 'beta').progress === 30,
    JSON.stringify(handed.verification),
  );

  // A hop that makes no progress is still a loud failure, never a hand-off.
  const stuck = await buildCtx();
  stuck.self.fetch = async () => new Response(JSON.stringify({
    totals: { detected: 0, new: 0, deduped: 0, failed: 0 },
    resumable: { storeComplete: false, flyerRef: '9', nextPage: 16, pagesCollected: 0, batch: {} },
  }), { headers: { 'content-type': 'application/json' } });
  r = await post(stuck, '/api/run', { op: 'store', stores: ['alpha'], confirm: true }, auth);
  const stuckReport = await r.json();
  check(
    'a publication that stops advancing still fails the store',
    stuckReport.ok === false &&
      stuckReport.fanout[0].ok === false &&
      /made no progress at flyer 9/.test(stuckReport.fanout[0].error),
    JSON.stringify(stuckReport.fanout),
  );

  // Partial runs carry the mode through to the child URL.
  ctx.selfCalls.length = 0;
  await post(ctx, '/api/run', { op: 'offers', confirm: true }, auth);
  check('Offers Only children run mode=offers', ctx.selfCalls.length === 3 && ctx.selfCalls.every((u) => u.includes('mode=offers')));

  // Detection-driven targeting.
  ctx.selfCalls.length = 0;
  r = await post(ctx, '/api/run', { op: 'repair', confirm: true }, auth);
  const repair = await r.json();
  check('Repair targets ONLY unhealthy stores', repair.targets.sort().join(',') === 'beta,gamma', JSON.stringify(repair.targets));
  ctx.selfCalls.length = 0;
  r = await post(ctx, '/api/run', { op: 'retry-failed', confirm: true }, auth);
  const retry = await r.json();
  check('Retry Failed targets FAIL/NO_FLYER stores', retry.targets.includes('gamma') && !retry.targets.includes('alpha'), JSON.stringify(retry.targets));

  check('unknown store in selection -> 404', (await post(ctx, '/api/run', { op: 'selected', stores: ['zzz'], confirm: true }, auth)).status === 404);
  check('unknown op -> 400', (await post(ctx, '/api/run', { op: 'zap', confirm: true }, auth)).status === 400);

  // Verify: read-only, no confirm needed, audited.
  r = await post(ctx, '/api/verify', {}, auth);
  const v = await r.json();
  check('verify summarizes without ingesting', v.action === 'ops:verify' && v.verification.lines.length === 3 && v.ok === false);

  // Repair on an all-healthy system is a clean no-op.
  const healthy = await buildCtx();
  delete healthy.registry.beta;
  delete healthy.registry.gamma;
  r = await post(healthy, '/api/run', { op: 'repair', confirm: true }, auth);
  const noop = await r.json();
  check('repair with nothing to do says so', noop.ok === true && noop.nothingToDo === true, JSON.stringify(noop));
  console.log('operations ✅');
}

// --- Emergency Heal ---------------------------------------------------------------------
{
  const ctx = await buildCtx();
  const auth = { Authorization: 'Bearer test-ops-token' };

  check('heal without typed confirm -> 428', (await post(ctx, '/api/heal', { confirm: true }, auth)).status === 428);

  const r = await post(ctx, '/api/heal', { confirm: 'HEAL' }, auth);
  const heal = await r.json();
  const names = heal.steps.map((s) => s.name);
  check(
    'heal runs the full pipeline in order',
    names[0] === 'Pre-heal verification' &&
      names[1].startsWith('Ingest fan-out') &&
      names[2] === 'Coverage validation' &&
      names[3] === 'Hotspot validation' &&
      names[4] === 'Notification' &&
      names[5] === 'Final verification',
    names.join(' | '),
  );
  check('heal dispatched every store via SELF', ctx.selfCalls.length === 3);
  check('heal reports final health + confidence', heal.health && typeof heal.health.confidence === 'number');
  check('heal not ok while stores are unhealthy', heal.ok === false && heal.verification.failures.length === 2);
  check('heal audit row written', (await ctx.opsStore.list({})).some((row) => row.action === 'ops:heal'));

  // One store sweep before the fan-out and ONE after it, shared by Coverage
  // validation, Hotspot validation and Final verification (it was four).
  {
    const sctx = await buildCtx();
    const listCurrent = sctx.metadataStore.listCurrent.bind(sctx.metadataStore);
    let sweeps = 0;
    sctx.metadataStore.listCurrent = async (...args) => { sweeps += 1; return listCurrent(...args); };
    const swept = await (await post(sctx, '/api/heal', { confirm: 'HEAL', notify: false }, auth)).json();
    check('heal sweeps the stores twice, not four times', sweeps === 2, String(sweeps));
    check('heal verdicts are unchanged by the shared sweep',
      swept.verification.failures.join(',') === heal.verification.failures.join(',')
        && swept.verification.coverage === heal.verification.coverage
        && swept.health.confidence === heal.health.confidence);
  }

  // Notification step reports the notifier outcome and heal notifies by default.
  const notified = [];
  const nctx = await buildCtx();
  nctx.notifier = { async send(n) { notified.push(n); } };
  const heal2 = await (await post(nctx, '/api/heal', { confirm: 'HEAL' }, auth)).json();
  check('heal sends the ntfy report through the engine notifier', notified.length === 1 && heal2.steps[4].detail === 'sent' && notified[0].title.includes('HEAL'));
  console.log('emergency heal ✅');
}

// --- engine /ingest mode param + in-process dev fallback ---------------------------------
{
  const ctx = await buildCtx();
  const ingest = (qs) =>
    handleRequest(new Request('https://engine.test/ingest' + qs, { method: 'POST', headers: { 'X-Ingest-Secret': 'dev' } }), ctx);

  let r = await ingest('?store=alpha&mode=offers');
  const body = await r.json();
  check('mode=offers skips brochures', r.status === 200 && body.totals.detected === 0 && body.targets.length === 0);
  r = await ingest('?store=alpha&mode=brochures');
  const body2 = await r.json();
  check('mode=brochures skips offers', r.status === 200 && body2.offers === undefined);
  check('bad mode rejected', (await ingest('?store=alpha&mode=zap')).status === 400);
  check('child ingest wrote audit rows', (await ctx.opsStore.list({ store: 'alpha' })).length >= 2);

  // No SELF binding (dev.mjs): the same functions run in-process.
  const dev = await buildCtx({ withSelf: false });
  const auth = { Authorization: 'Bearer test-ops-token' };
  const rr = await post(dev, '/api/run', { op: 'store', stores: ['alpha'], confirm: true }, auth);
  const rep = await rr.json();
  check('dev fallback runs in-process with audit', rep.verification.lines.length === 1 && (await dev.opsStore.list({ store: 'alpha' })).length === 1);
  console.log('engine mode + dev fallback ✅');
}

// --- manual vision drain (developer tool, NOT normal operations) -------------------
{
  const auth = { Authorization: 'Bearer test-ops-token' };
  const ctx = await buildCtx();

  check('enrich requires confirmation', (await post(ctx, '/api/enrich', {}, auth)).status === 428);
  check('enrich unavailable without MISTRAL_API_KEY -> 503',
    (await post(ctx, '/api/enrich', { confirm: true }, auth)).status === 503);

  // A drained queue is a result, not an error — and it is audited.
  ctx.mistralKey = 'k';
  ctx.enrichStore = {
    countDebris: async () => 0,
    listDebris: async () => [],
    pruneOrphans: async () => 0,
    upsertMany: async () => ({ stored: 0 }),
    saveVisionOutcome: async () => ({ stored: 1, queued: 0 }),
  };
  const idle = await (await post(ctx, '/api/enrich', { confirm: true }, auth)).json();
  check('empty queue -> nothingToDo, audited',
    idle.nothingToDo === true && (await ctx.opsStore.list({ limit: 50 })).some((r) => r.action === 'ops:enrich'));

  // A pending queue dispatches /enrich children through SELF — the exact cron
  // path — with the ops origin tag. Only the summary lands in the audit;
  // successful child rows are intentionally suppressed to keep D1 bounded.
  ctx.enrichStore.countDebris = async () => 17; // ceil(17/15) = 2 children
  ctx.selfCalls.length = 0;
  const run = await (await post(ctx, '/api/enrich', { confirm: true }, auth)).json();
  check('pending queue -> SELF /enrich children (cron-identical path)',
    run.ok === true && run.batches === 2 && ctx.selfCalls.length === 2 &&
    ctx.selfCalls.every((u) => u.includes('/enrich?limit=15')));
  const auditRows = await ctx.opsStore.list({ limit: 50 });
  check('drain writes one ops summary and no successful child rows',
    auditRows.some((r) => r.action === 'ops:enrich' && r.origin === 'ops') &&
    !auditRows.some((r) => r.action === 'enrich' && r.origin === 'ops'));
  check('report carries queue depth + remaining', run.pending === 17 && 'remaining' in run);
  console.log('manual vision drain ✅');
}

// --- Background Manual Vision job (§2, cron-driven redesign 2026-07-20):
// vision/start just ARMS a running job — the 1-minute `visionDrain` cron (index.js
// scheduled(), single-writer lease) drains it, so start no longer kicks any chain.
// vision/stop halts it; vision/job reports it; a second start is refused.
{
  const auth = { Authorization: 'Bearer test-ops-token' };
  const ctx = await buildCtx();
  function memVisionJobStore() {
    let row = null;
    return {
      async start({ scope = 'all', total = 0, origin = 'ops' } = {}) {
        const now = new Date().toISOString();
        row = { id: 'active', status: 'running', scope, total, processed: 0, enriched: 0, declined: 0, failed: 0, remaining: total, hops: 0, started_at: now, updated_at: now, finished_at: null, last_error: null, provider_limit: null, origin, lease_until: null };
        return { ...row };
      },
      async get() { return row ? { ...row } : null; },
      async update(patch = {}) { if (row) row = { ...row, ...patch, updated_at: new Date().toISOString() }; return row ? { ...row } : null; },
      async stop() { if (row && row.status === 'running') { const now = new Date().toISOString(); row = { ...row, status: 'stopped', finished_at: now, updated_at: now }; } return row ? { ...row } : null; },
    };
  }

  check('vision/start needs confirmation -> 428', (await post(ctx, '/api/vision/start', {}, auth)).status === 428);
  check('vision/start unavailable without MISTRAL_API_KEY -> 503', (await post(ctx, '/api/vision/start', { confirm: true }, auth)).status === 503);

  ctx.mistralKey = 'k';
  ctx.visionJobStore = memVisionJobStore();
  let n = 0;
  ctx.enrichStore = { countDebris: async () => n };

  const empty = await (await post(ctx, '/api/vision/start', { confirm: true }, auth)).json();
  check('empty queue -> nothingToDo, no job armed', empty.nothingToDo === true && empty.job === null);

  n = 42;
  ctx.selfCalls.length = 0;
  const started = await (await post(ctx, '/api/vision/start', { confirm: true }, auth)).json();
  check('vision/start ARMS a running job (no chain kick — the cron drains it)',
    started.ok === true && started.job.status === 'running' && started.job.total === 42 && ctx.selfCalls.length === 0);
  check('vision/start audited', (await ctx.opsStore.list({ limit: 50 })).some((r) => r.action === 'ops:vision-start'));

  const jobRead = (await (await req(ctx, '/api/vision/job', { headers: auth })).json()).job;
  check('vision/job returns the running job', jobRead.status === 'running' && jobRead.total === 42);

  const again = await (await post(ctx, '/api/vision/start', { confirm: true }, auth)).json();
  check('vision/start refuses a second job while one is running', again.alreadyRunning === true);

  const stopped = await (await post(ctx, '/api/vision/stop', {}, auth)).json();
  check('vision/stop halts the running job', stopped.job.status === 'stopped');
  console.log('background manual vision ✅');
}

// --- Operations Center routes (Ops plan §1–§8) --------------------------------
{
  const auth = { Authorization: 'Bearer test-ops-token' };
  const ctx = await buildCtx();
  ctx.crons = { pipeline: '0 6 * * 2,3,5', watches: '45 5 * * *', enrich: '10,30,50 * * * *' };
  // The vision/registry stores the new panels read (memory twins in
  // storage/local.js cover only the classic stores).
  ctx.enrichStore = {
    coverage: async () => ({ withCrop: 50, attempted: 40, enriched: 35, servable: 30, declined: 5, remaining: 10, coverage: 80 }),
    countDebris: async () => 10,
    verdictCounts: async () => ({ minted: 80, unresolved: 5, declined: 3, low_corroboration: 2, too_few_tokens: 1, or_deal: 0 }),
    getForIds: async () => new Map(),
    resetVerdicts: async () => {},
  };
  ctx.registryStore = {
    productCount: async () => 25,
    sightingsCount: async () => 120,
    stats: async () => ({ products: { active: 20, dormant: 3, merged: 2, flagged: 1, assortments: 0 }, bands: { auto: 50, review: 10, created: 20 } }),
    searchProducts: async ({ q }) => (q === 'milk' ? [{ id: 'pr_1', display_name: 'Milk', brand_slug: 'x', status: 'active', sightings: 4 }] : []),
    getProducts: async (ids) => (ids.includes('pr_1') ? [{ id: 'pr_1', status: 'active', kind: 'product', display_name: 'Milk', size_unit: null, sightings: 4, first_seen: '2026-07-01', last_seen: '2026-07-10' }] : []),
    getSighting: async () => null,
    mergedLoserIds: async () => new Map(),
    sightingsForProducts: async () => [],
  };
  ctx.offerStore.getById = async (id) =>
    id === 'alpha:central:d4d:A'
      ? { id, store: 'alpha', region: 'central', name: 'A', name_ar: null, price: 5, currency: 'SAR', image_url: null, source_url: null, valid_to: inWeek, detected_at: 'x', search_text: 'x', category: null, old_price: null }
      : null;
  ctx.offerStore.inspectorFeed = async () => [
    { id: 'alpha:central:d4d:A', store: 'alpha', price: 5, currency: 'SAR', image_url: null, o_name: 'A', e_name: null, e_servable: 0, e_model: 'mistral-medium-latest', e_enriched_at: null, s_match_band: null, e_corroboration: null },
  ];
  ctx.offerStore.oldestUnenrichedAge = async () => new Date(Date.now() - 3600000).toISOString();

  check('progress needs auth -> 401', (await req(ctx, '/api/progress')).status === 401);

  // Read-only token (2026-11-12): GET routes only, Bearer only.
  {
    const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
    const post = (token, body = {}) => ({
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const withRead = { ...ctx, opsReadToken: 'read-only-token' };
    check('read token: GET is allowed', (await req(withRead, '/api/crons', bearer('read-only-token'))).status === 200);
    check('read token: POST is refused -> 403',
      (await req(withRead, '/api/maintain', post('read-only-token', { confirm: true }))).status === 403);
    check('read token: logout is refused -> 403', (await req(withRead, '/api/logout', post('read-only-token'))).status === 403);
    const login = await req(withRead, '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'read-only-token' }),
    });
    check('read token: cannot log in (no session cookie)', login.status === 401 && !login.headers.get('Set-Cookie'));
    check('read token: unset means no read access', (await req(ctx, '/api/crons', bearer('read-only-token'))).status === 401);
    check('read token: a wrong value -> 401', (await req(withRead, '/api/crons', bearer('nope'))).status === 401);
    const same = { ...ctx, opsReadToken: ctx.opsToken };
    check('read token equal to the operator token is ignored: still admin',
      (await req(same, '/api/logout', post(ctx.opsToken))).status === 200);
    check('operator token is unaffected', (await req(withRead, '/api/crons', bearer(ctx.opsToken))).status === 200);
  }

  const prog = await (await req(ctx, '/api/progress', { headers: auth })).json();
  check('progress shape', prog.coverage === 80 && prog.registryProducts === 25 && prog.sightings === 120 && prog.remaining === 10 && prog.nextCron !== null);

  const live = await (await req(ctx, '/api/vision/live', { headers: auth })).json();
  check('vision/live: who reads + the bar from the same counts as progress',
    live.reader && live.live && live.live.waiting === prog.remaining && live.live.withCrop > 0 && 'finishAt' in live.live);

  // The Claude account switch (owner 2026-12-03: "right activate 60 .. left
  // activate 50 .. the middle is the off button").
  const unconfirmed = await post(ctx, '/api/claude/account', { account: 'off' }, auth);
  const switched = await (await post(ctx, '/api/claude/account', { account: 'off', confirm: true }, auth)).json();
  const unknown = await post(ctx, '/api/claude/account', { account: 'both', confirm: true }, auth);
  const liveOff = await (await req(ctx, '/api/vision/live', { headers: auth })).json();
  check('Claude account switch: confirm-gated, off hands Stage 1 to Mistral, an unknown place refused',
    unconfirmed.status >= 400 && switched.claude.account === 'off' && switched.why === 'claude-off' &&
    unknown.status === 400 && liveOff.claude.account === 'off' && liveOff.reader === 'mistral');
  await post(ctx, '/api/claude/account', { account: 'main', confirm: true }, auth);
  check('the switch on the Vision card: Claude 50 · Off · Claude 60, left to right',
    /data-account="backup">Claude 50<\/button>\s*<button data-account="off">Off<\/button>\s*<button data-account="main">Claude 60/.test(CONSOLE_HTML) &&
    CONSOLE_HTML.includes('api("claude/account"') && CONSOLE_HTML.includes('"claude-off"'));

  // The price alert judge card (2026-12-08, owner: "show the judge status on
  // the ops page"): one read-only route, polled with the Vision tab.
  check('judge: no price alert store -> not available',
    (await (await req(ctx, '/api/judge', { headers: auth })).json()).available === false);
  const withJudge = { ...ctx, priceAlertStore: createMemoryPriceAlertStore() };
  check('judge: needs auth -> 401', (await req(withJudge, '/api/judge')).status === 401);
  await post(withJudge, '/api/claude/account', { account: 'off', confirm: true }, auth);
  const judge = await (await req(withJudge, '/api/judge', { headers: auth })).json();
  await post(withJudge, '/api/claude/account', { account: 'main', confirm: true }, auth);
  check('judge: the model, the Claude switch, the queue and today',
    judge.model === 'claude-opus-5-5' && judge.effort === 'high' && judge.account === 'off' && judge.sets === 0 &&
    judge.judging === 0 && judge.pcOn === false && judge.today?.day === marketDate() && judge.last === null,
    JSON.stringify(judge));
  // 2026-12-08: an overloaded D1 failed the overview and the boot showed the
  // sign-in to a signed-in owner. Only "unauthorized" (a 401) signs out.
  const boot = CONSOLE_HTML.slice(CONSOLE_HTML.indexOf('/* boot:'));
  check('boot: only a 401 shows the sign-in; any other failure opens the console with the error',
    !/\.catch\(function \(\) \{ showLogin\(\); \}\)/.test(CONSOLE_HTML) &&
    boot.includes('if (e.message === "unauthorized") return;') && boot.includes('overviewFailed(e)') &&
    CONSOLE_HTML.includes('}).catch(overviewFailed);'));
  check('the judge card: on the Vision tab under the Claude switch, polled with it every 30 s',
    CONSOLE_HTML.indexOf('id="acSeg"') < CONSOLE_HTML.indexOf('id="jgPanel"') &&
    CONSOLE_HTML.indexOf('id="jgPanel"') < CONSOLE_HTML.indexOf('id="vmPanel"') &&
    CONSOLE_HTML.includes('api("judge")') && CONSOLE_HTML.includes('function renderJudge(') &&
    CONSOLE_HTML.includes('loadVisionReader().then(loadJudge)'));

  const q = await (await req(ctx, '/api/queue', { headers: auth })).json();
  check('queue snapshot buckets', q.vision.queued === 10 && q.resolution.minted === 80 && q.resolution.deferred === 6);

  const cr = await (await req(ctx, '/api/crons', { headers: auth })).json();
  check('cron monitor lists every schedule', cr.crons.length === 3 && cr.crons.every((c) => 'nextRun' in c));

  const pipe = await (await req(ctx, '/api/pipeline', { headers: auth })).json();
  check('pipeline health has the 7 stages', pipe.stages.length === 7 && pipe.stages[0].name === 'OCR' && pipe.stages[6].name === 'Search');

  const diag = await (await req(ctx, '/api/diagnostics2', { headers: auth })).json();
  check('diagnostics names the un-instrumented metrics', diag.notInstrumented.length === 3 && 'd1' in diag.probes && diag.queueAgeMs > 0);

  const ins = await (await req(ctx, '/api/inspector?filter=all', { headers: auth })).json();
  check('inspector feed returns items + enrichment model + echoes filter', ins.filter === 'all' && ins.items.length === 1 && ins.items[0].e_model === 'mistral-medium-latest');
  // The Vision tab rebuilt 2026-11-19 (owner: "keep only what matters").
  check('inspector badges name the reader (Haiku / Mistral), no retired-model legend',
    CONSOLE_HTML.includes('function readerOf(') && !CONSOLE_HTML.includes('enrichDot'));
  // The live bar and finish time (owner, 2026-12-02): who reads + the bar
  // every 30 seconds, the other corpus-wide counts every 10 minutes.
  check('Vision polling: who reads, the live bar and the judge every 30 s, corpus-wide counts every 10 minutes',
    /startPoll\(loadVisionTick, 30000, loadProgress, 600000\)/.test(CONSOLE_HTML) &&
    CONSOLE_HTML.includes('api("vision/live")') && CONSOLE_HTML.includes('function renderVisionLive(') &&
    CONSOLE_HTML.includes('Estimated finish') && CONSOLE_HTML.includes('"pc-failing"'));
  check('Mistral keys shown once each, no per-minute "remaining %", limits only while under a day old',
    CONSOLE_HTML.includes('function renderMistralBackup(') && !CONSOLE_HTML.includes('remainingPct') &&
    /Date\.now\(\) - Date\.parse\(pl\.observedAt\) > 86400000/.test(CONSOLE_HTML));
  check('no Vision buttons that run Mistral past the Haiku/Mistral switch, no Stage-2 or queue cards',
    !CONSOLE_HTML.includes('drainLiveBtn') && !CONSOLE_HTML.includes('vjStartBtn') &&
    !CONSOLE_HTML.includes('vvStartBtn') && !CONSOLE_HTML.includes('qResolveBtn'));

  const one = await (await req(ctx, '/api/inspect?id=alpha:central:d4d:A', { headers: auth })).json();
  check('inspect composes offer + ocr + vision(none) + registry', one.offer.id === 'alpha:central:d4d:A' && one.ocr.name === 'A' && one.vision === null && one.product === null);
  check('inspect unknown offer -> 404', (await req(ctx, '/api/inspect?id=zzz', { headers: auth })).status === 404);

  const ps = await (await req(ctx, '/api/productsearch?q=milk', { headers: auth })).json();
  check('product search returns matches', ps.products.length === 1 && ps.products[0].id === 'pr_1');

  const pd = await (await req(ctx, '/api/product?id=pr_1', { headers: auth })).json();
  check('product detail composes a sightings list', pd.product.id === 'pr_1' && Array.isArray(pd.sightings));
  check('product unknown -> 404', (await req(ctx, '/api/product?id=nope', { headers: auth })).status === 404);

  // The three new mutations keep the confirmation gate.
  check('resolve needs confirm -> 428', (await post(ctx, '/api/resolve', {}, auth)).status === 428);
  check('maintain needs confirm -> 428', (await post(ctx, '/api/maintain', {}, auth)).status === 428);
  check('reopen needs confirm -> 428', (await post(ctx, '/api/reopen', { ids: ['x'] }, auth)).status === 428);
  check('reopen with no ids -> 400', (await post(ctx, '/api/reopen', { confirm: true, ids: [] }, auth)).status === 400);
  check('a confirmed mutation with null for a body is refused, not a 500',
    (await post(ctx, '/api/resolve', null, auth)).status === 428);

  // CSP now permits Inspector images while connect-src stays same-origin.
  const csp = (await req(ctx, '')).headers.get('Content-Security-Policy') || '';
  check('CSP allows images, keeps connect-src self', csp.includes("img-src 'self' data: https:") && csp.includes("connect-src 'self'"));

  // The console's whole client is one inline script inside a template string:
  // a stray backtick or brace ships a page that renders and does nothing. This
  // only proves it PARSES — the cheapest guard there is for 80 KB of UI code.
  const html = await (await req(ctx, '')).text();
  const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  let parseError = null;
  try { new Function(script); } catch (err) { parseError = err.message; }
  check('the console page script parses', script.length > 10000 && parseError === null, String(parseError));
  console.log('operations center routes ✅');
}

if (failures) {
  console.error(`\n${failures} test(s) failed.`);
  process.exit(1);
}
console.log('\nAll ops console tests passed.');
