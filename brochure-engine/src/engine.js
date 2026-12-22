import { marketDate } from './marketDate.js';
// engine.js — the Brochure Engine Core / framework (ARCHITECTURE.md §3, §6, §8).
//
// The stateful sibling of the search connector's connector.js. It knows NOTHING
// about any store. It:
//   1. handles CORS (a static GitHub Pages frontend calls the read API),
//   2. routes read requests (health, /brochures, /brochures/history, /asset),
//   3. runs the guarded write path (POST /ingest) and the Cron ingest,
//   4. dispatches to providers, running each provider's collectors best-first
//      (exactly like the connector's runProvider), and hands candidates to the
//      idempotent pipeline.
//
// Provider contract (the brochure analogue of the search provider):
//   { id, label, regions: { <canonicalRegion>: <regionConfig> },
//     strategies: [ { name, collect(ctx) -> Promise<Candidate[]> } ] }

import { rowToDoc } from './contract.js';
import { getQueryPricesDoc, getLowestDoc, recordOfferHistory, deriveIdentity } from './priceHistory.js';
import { ingestOffers } from './offers/ingest.js';
import { finishPcFlyer, pcFlyerStatus, pcFlyerTarget, savePcFlyerPage } from './pcFlyerReader.js';
import { rowToOffer, offerRelevance, queryTokens, relevanceScore } from './offers/contract.js';
import { drainEnrichment, drainOcrEnrichment, applyEnrichment, DEFAULT_MODEL } from './offers/enrich.js';
import { drainVisionVerification } from './offers/visionVerification.js';
import { decideOneReading, drainPriceFallback, settlePricePending } from './offers/priceFallback.js';
import { rebuildRow, summarize } from './offers/rebuild.js';
import { readVisionModelSetting } from './offers/visionModel.js';
import {
  createVisionReaderState, HAIKU_VISION_MODEL, observationsFromReadings, oneReadingStatements,
  setVisionReaderLimit, VISION_READER_BATCH_TEMPLATE, VISION_READER_MAX_QUEUE, VISION_READER_SECOND_TEMPLATE,
  VISION_READER_MAX_READINGS, visionReaderGate, visionReaderPrompt,
} from './offers/visionReader.js';
import { readClaudeAccount } from './readerAccount.js';
import { createKeyChain } from './offers/mistralKeys.js';
import { currentKeyUsage, noteKeyUsage, readKeyHealth } from './offers/mistralKeyHealth.js';
import { drainRecovery } from './recovery/runner.js';
import { readRecoveryPolicy } from './recovery/policy.js';
import { drainResolution } from './registry/drain.js';
import { runMaintenance } from './registry/lifecycle.js';
import { applyReviewAction } from './registry/review.js';
import { getRegistryPricesDoc } from './registry/history.js';
import { queryFamily, offerFamily, offerMatchItem, productType, freshProduceIntent, isProcessedProduce, producePresence, matchStage } from './matching.js';
import { pruneStoredBytes } from './retention.js';
import { compressStoredObjects } from './storage/r2Compression.js';
import {
  anchorWatch,
  buildWatch,
  buildWatchSettingsUpdate,
  checkWatch,
  checkWatches,
  confirmWatchProduct,
  confirmWatchSource,
  declineWatchCandidates,
  diagnoseWatch,
  repairWatch,
  resolveLegacyWatches,
  manualRefreshReason,
  watchCandidates,
  MAX_WATCHES,
  MAX_WATCHES_TOTAL,
  MAX_WATCH_ROWS,
} from './monitor.js';
import { getHotspotsDoc, hotspotsMaxAge } from './hotspots.js';
import { getBrowseSummaryDoc, getBrowseOffersDoc } from './browse/api.js';
import { classifyArchivedProduct } from './knowledge/classification.js';
import { detectBrand } from './browse/brands.js';
import { watchesWithSearchIdentity } from './watchSearchIdentity.js';
import { processWatchRuns } from './watchSchedule.js';
import { checkValueWatch, indexDueWatches, valueWatchSummary, watchListingsView, watchReference } from './watchIndex.js';
import { BROWSER_STORES, MAX_OBSERVED, RELAY_PATH, observePlan, readObservation, relayPage } from './watchObserve.js';
import { referenceQueries } from './watchValue.js';
import {
  collectD4dStore,
  isD4dRegion,
  publishD4dCollection,
  summarizeD4dResult,
} from './collectors/d4dResumable.js';
import {
  fetchProfile, resolveShopLink, shopSnaps, MAX_SHOPS, BATCH_READ_PROMPT, READER_MAX_PICTURES,
  claimForReader, saveReaderReadings, queueReread, setReaderLimit, ownerShopName, retireFlyerDuplicates,
} from './minimarts.js';
import { websiteFlyerOffersOfShop } from './collectors/pcFlyer.js';
import { PRESENTER, cropKeyFor, shopStyle } from './minimartCrop.js';
import { archiveDoc } from './storage/offerArchive.js';
import { valueLinesDoc } from './offers/valueLines.js';
import { CATEGORY_PROMPT, categoryOf } from './minimartCategory.js';
import { handlePriceAlerts } from './priceAlert/api.js';

// The honesty disclaimer every offers read carries (the aggregator machine-
// extracts prices from flyer images; the flyer prevails on any mismatch).
const OFFERS_NOTE =
  'Prices are machine-extracted from flyer images by the aggregator; the flyer itself prevails on any mismatch. Each offer links to its flyer page.';

// Only identities that the Registry either created or attached automatically
// are authoritative enough to bypass lexical admission. A review-band sighting
// is deliberately uncertain: it can still serve when its own text matches the
// query, but it must never pull unrelated siblings into another consumer.
const TRUSTED_CANONICAL_BANDS = new Set(['auto', 'created']);
// Mini marts product crops (minimartCrop.js): offers handed to the PC reader
// at a time, and the largest crop accepted.
const CROP_QUEUE_MAX = 40;
const CROP_MAX_BYTES = 1500 * 1024;
const CATEGORY_QUEUE_MAX = 60;

function isTrustedCanonicalBand(band) {
  return TRUSTED_CANONICAL_BANDS.has(band);
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Ingest-Secret',
};

// The only bucket keys GET /asset/<key> serves, unauthenticated: a brochure's
// manifest, its original PDF and its page images, all under
// brochures/<store>/<region>/<edition>/ — what the app's flyer viewer loads
// (live-shopping-assistant/src/brochure.js). Mini marts pictures have their own
// route (/minimarts/image). Everything else in the bucket stays private:
// backups/d1/ (every D1 table), ops-archive/, price-archive/, brochure-data/,
// vision-verification/, ops/, cache/, brochures/_resume/, each brochure's
// hotspots.json (served as /brochures/hotspots), and a PC-read flyer's
// package and pages under flyers/pc/ (its stored brochure serves the pages). Each path part must start
// with a letter or digit, so `..` and `_resume` never match.
const PUBLIC_ASSET_KEY =
  /^brochures\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/){3}(?:meta\.json|original\.pdf|page\d+\.(?:webp|jpg|jpeg|png|img))$/;
// …and an offer crop of a website flyer read on the PC (pcFlyer.js): the
// offer's picture in the app and the crop Vision reads.
const PUBLIC_FLYER_CROP_KEY = /^flyers\/pc\/(?:[A-Za-z0-9][A-Za-z0-9._-]*\/){3}crops\/p\d{2}-\d{2}\.jpg$/;
export function isPublicAssetKey(key) {
  return typeof key === 'string' && (PUBLIC_ASSET_KEY.test(key) || PUBLIC_FLYER_CROP_KEY.test(key));
}

// What earlier invocations learned about each key: the newest audit rows that
// carry `keyUsage`, merged with the durable record (offers/mistralKeyHealth.js)
// for when no such row is among them. The record read is kept per context so
// rememberKeyUsage can decide on a write without reading it again.
const keyHealthRead = new WeakMap();
async function mistralUsageSnapshot(ctx) {
  const stored = await readKeyHealth(ctx.objectStore);
  keyHealthRead.set(ctx, stored);
  return currentKeyUsage(ctx, { stored });
}

// Best-effort: losing one observation costs a recheck call, never a run.
async function rememberKeyUsage(ctx, keyUsage) {
  await noteKeyUsage(ctx.objectStore, keyUsage, { stored: keyHealthRead.get(ctx) || null }).catch(() => {});
}

function mistralPool(ctx, pool) {
  if (ctx.mistralPools?.[pool]) return ctx.mistralPools[pool];
  if (pool === 'ocr') return [ctx.mistralOcrKey, ctx.mistralOcrKeyBackup];
  if (pool === 'small') return [ctx.mistralSmallKey || ctx.mistralKey, ctx.mistralKeyBackup];
  return [ctx.mistralKey, ctx.mistralKeyBackup];
}

// Every pool is balanced (2026-10-09). The five keys are independent
// workspaces, 30 requests/minute each, and every pool lists all five
// (buildMistralPools), so primary-preferred pools sent every concurrent lane to
// the same first key until it 429'd. Balanced chains rank by what is left in
// the current minute and start at a random key among equals.
function createPoolChain(ctx, pool, usage = {}, { reserve = 0 } = {}) {
  return createKeyChain(mistralPool(ctx, pool), {
    label: `mistral-${pool}`,
    balance: true,
    usage,
    reserve,
  });
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });
}

// The edge-cached Browse documents (the /browse summary and every list), and
// how a write that reshapes them (offers ingest, backfill, a re-filing) makes
// the next read build new ones.
//
// A document is cached under a key WE build: its own parameters, its shape,
// the day and the data GENERATION, a stamp kept in the object store that every
// such write replaces. A new generation is a new key, so the next read in ANY
// Cloudflare location misses and rebuilds; the old entry ages out.
//
// What this replaces (found 2026-11-15): the write paths deleted the cache
// entry `/browse`, while the app reads `/browse?v=<its version>` and the
// entry was stored under that full URL -- a different key, so nothing was
// ever cleared. A Cache API delete also reaches only the location it runs
// in, and a cron-run ingest does not run where the owner's phone reads.
const BROWSE_SHAPE = '3'; // bump when a Browse document changes shape
const BROWSE_GENERATION_KEY = 'cache/browse-generation.txt';

async function browseGeneration(ctx) {
  try {
    const stored = ctx.objectStore ? await ctx.objectStore.get(BROWSE_GENERATION_KEY) : null;
    return (stored && new TextDecoder().decode(stored.bytes).trim()) || '0';
  } catch {
    return '0'; // an unreadable stamp must never take Browse down
  }
}

// One Browse document: this location's copy, or a new one from make(). When the
// database refuses (it is busiest while flyers come in), the last one made here
// answers instead of an error, for the browser to ask again soon.
async function browseDoc(ctx, url, params, maxAge, make) {
  const cache = globalThis.caches ? globalThis.caches.default : null;
  const address = (extra) => `${url.origin}${url.pathname}?${new URLSearchParams({ ...params, shape: BROWSE_SHAPE, ...extra })}`;
  const key = address({ day: todayISO(), gen: await browseGeneration(ctx) });
  const hit = cache && await cache.match(key);
  if (hit) return hit;
  let doc;
  try {
    doc = await make();
  } catch (err) {
    const last = cache && await cache.match(address({ last: 1 }));
    if (!last) throw err;
    const older = new Response(last.body, last);
    older.headers.set('Cache-Control', 'public, max-age=30');
    return older;
  }
  if (doc.error) return json(doc, 400);
  doc.note = OFFERS_NOTE;
  const lasting = (seconds) => json(doc, 200, { 'Cache-Control': `public, max-age=${maxAge}, s-maxage=${seconds}` });
  if (cache) await Promise.all([cache.put(key, lasting(3600)), cache.put(address({ last: 1 }), lasting(86400))]);
  return lasting(3600);
}

// Best-effort: a failed stamp leaves the documents to age out within the hour,
// which is what happened on every write before this existed.
export async function markBrowseChanged(ctx) {
  try {
    if (ctx.objectStore) {
      await ctx.objectStore.put(BROWSE_GENERATION_KEY, new TextEncoder().encode(String(Date.now())), {
        contentType: 'text/plain',
      });
    }
  } catch {
    /* best-effort */
  }
}

// --- write path: run a provider's collectors best-first (mirrors runProvider) -
// The first collector that yields candidates wins; failures are collected and
// non-fatal, so a later fallback collector (e.g. aggregator, a future milestone)
// still gets its turn. For M1 each provider declares a single [pdfIndex].
async function collectBestFirst(ctx, provider, region) {
  const regionConfig = provider.regions[region];
  // Lets a collector skip re-downloading a brochure the engine already holds
  // (matched by its source URL) — it stays store-agnostic; the collector only
  // sees "is this sourceUrl already held for my store+region?".
  const findHeld = (sourceUrl) =>
    sourceUrl && ctx.metadataStore.getBySourceUrl
      ? ctx.metadataStore.getBySourceUrl(provider.id, region, sourceUrl)
      : null;
  // Lets a collector compare a held edition's stored page set against what the
  // source advertises NOW (re-render detection): the aggregator can re-render a
  // flyer under the same URL, which findHeld alone can't see. KV read, zero
  // external subrequests. Null when the meta is unreadable (e.g. bytes pruned).
  const readHeldPages = async (heldRow) => {
    if (!heldRow || !heldRow.storage_key || !ctx.objectStore) return null;
    const obj = await ctx.objectStore.get(`brochures/${heldRow.storage_key}/meta.json`);
    if (!obj) return null;
    try {
      const meta = JSON.parse(new TextDecoder().decode(obj.bytes));
      return Array.isArray(meta.pages) ? meta.pages : null;
    } catch {
      return null;
    }
  };
  const failures = [];
  for (const strategy of provider.strategies) {
    try {
      const candidates = await strategy.collect({
        store: provider.id, region, regionConfig, findHeld, readHeldPages, objectStore: ctx.objectStore,
      });
      if (candidates && candidates.length) return { collector: strategy.name, candidates };
      failures.push(`${strategy.name}: no brochure`);
    } catch (err) {
      failures.push(`${strategy.name}: ${err.message}`);
    }
  }
  const error = new Error(`No collector produced a brochure for ${provider.id}/${region}`);
  error.failures = failures;
  throw error;
}

// Ingest one (provider, region): collect best-first, then persist each candidate
// idempotently. Returns a per-target report line.
async function ingestTarget(ctx, provider, region) {
  const line = { store: provider.id, region, detected: 0, new: 0, deduped: 0, failed: 0, errors: [] };
  let collected;
  try {
    collected = await collectBestFirst(ctx, provider, region);
  } catch (err) {
    line.failed = 1;
    line.errors = err.failures || [err.message];
    return line;
  }
  // A store may hold SEVERAL current brochures at once (concurrent flyers), so
  // "current" is set per RUN, not per row: everything this run confirmed (new,
  // deduped, or already-held `existing`) is current; anything else for this
  // store+region is superseded — but only when nothing failed, so a partial
  // run never un-currents brochures it couldn't confirm.
  const confirmed = [];
  for (const candidate of collected.candidates) {
    line.detected += 1;
    if (candidate.existing) {
      line.deduped += 1;
      confirmed.push(candidate.existing.checksum);
      // Snapshot reconciliation for held flyers: the collector attaches
      // freshly parsed tap geometry only after confirming the held page set
      // still matches the source, so reconciling it here (write only when
      // missing/different) heals editions that predate ingest-time capture —
      // with zero re-downloads. See pipeline.ensureHotspots.
      if (candidate.hotspots && ctx.pipeline.ensureHotspots && candidate.existing.storage_key) {
        try {
          const r = await ctx.pipeline.ensureHotspots(candidate.existing.storage_key, candidate.hotspots);
          // 'refused-empty' = the parser produced NO spots for a flyer we hold
          // WITH spots (same bytes) — a likely D4D-markup break. Surface a count
          // in the ingest report so a manual/cron run shows it, not just the log.
          if (r === 'refused-empty') line.hotspotsSuspect = (line.hotspotsSuspect || 0) + 1;
        } catch (err) {
          line.errors.push(`hotspots ${candidate.existing.id}: ${err.message}`);
        }
      }
      continue;
    }
    try {
      const { status, doc } = await ctx.pipeline.ingest(candidate);
      line[status === 'new' ? 'new' : 'deduped'] += 1;
      if (doc && doc.checksum) confirmed.push(doc.checksum);
    } catch (err) {
      line.failed += 1;
      line.errors.push(err.message);
    }
  }
  if (confirmed.length && ctx.metadataStore.setCurrent) {
    await ctx.metadataStore.setCurrent(provider.id, region, confirmed, {
      supersedeOthers: line.failed === 0,
    });
  }
  return line;
}

// Ingest every provider/region in the registry (the Cron entry point, §6.1).
export async function ingestAll(ctx, { store } = {}) {
  const providers = store ? [ctx.registry[store]].filter(Boolean) : Object.values(ctx.registry);
  const report = { startedAt: new Date().toISOString(), targets: [] };
  for (const provider of providers) {
    for (const region of Object.keys(provider.regions)) {
      report.targets.push(await ingestTarget(ctx, provider, region));
    }
  }
  report.finishedAt = new Date().toISOString();
  report.totals = report.targets.reduce(
    (t, l) => ({
      detected: t.detected + l.detected,
      new: t.new + l.new,
      deduped: t.deduped + l.deduped,
      failed: t.failed + l.failed,
    }),
    { detected: 0, new: 0, deduped: 0, failed: 0 },
  );
  return report;
}

async function ingestD4dResumable(ctx, provider, region, mode) {
  const startedAt = new Date().toISOString();
  let result;
  try {
    // Persist the current source offers first, including unavailable rows. Their
    // flyer_ref values are the candidate policy for the resumable collector,
    // and null navigation fields revoke stale legacy/D4D links immediately.
    let offers = null;
    if (mode !== 'brochures' && ctx.offerStore && ctx.offersSource) {
      offers = await ingestOffers(ctx, { store: provider.id });
    }
    // Workers Paid: as many checkpointed hops as fit this invocation's budget,
    // so a store usually publishes in one invocation (collectD4dStore).
    result = await collectD4dStore(ctx, { store: provider.id, region });

    // Publication is atomic at brochure completion. Once the whole store's
    // advertised flyer set is complete, repeat the cheap offers ingest so every
    // exact page/hotspot mapping becomes navigable in the same invocation.
    if (result.storeComplete && ctx.offerStore && ctx.offersSource) {
      offers = await ingestOffers(ctx, { store: provider.id });
      if (offers.totals.failed) {
        throw new Error(
          `Exact offer linkage refresh failed for ${offers.totals.failed} target(s)`,
        );
      }
      await publishD4dCollection(ctx, result);
    } else if (result.storeComplete) {
      throw new Error('Exact offer linkage refresh is unavailable');
    }
    const counts = result.counts || summarizeD4dResult(result);
    const target = {
      store: provider.id,
      region,
      ...counts,
      failed: 0,
      errors: [],
    };
    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      targets: [target],
      totals: {
        detected: target.detected,
        new: target.new,
        deduped: target.deduped,
        failed: 0,
      },
      resumable: result,
      offers,
    };
  } catch (error) {
    await ctx.collectionStore
      ?.markPending(provider.id, region, { error: error.message })
      .catch((err) => {
        console.error('brochure-engine collection job write failed', provider.id, error.message, '|', err?.message || String(err));
      });
    return {
      startedAt,
      finishedAt: new Date().toISOString(),
      targets: [{
        store: provider.id,
        region,
        detected: 0,
        new: 0,
        deduped: 0,
        failed: 1,
        errors: [error.message],
      }],
      totals: { detected: 0, new: 0, deduped: 0, failed: 1 },
      resumable: { complete: false, error: error.message },
    };
  }
}

// --- HTTP router -------------------------------------------------------------
// ctx = { registry, objectStore, metadataStore, pipeline, ingestSecret }
export async function handleRequest(request, ctx) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  const url = new URL(request.url);
  const path = url.pathname;

  // Health / discovery (§8).
  if (path === '/' || path === '/health') {
    const held = (await ctx.metadataStore.listCurrent()).map((r) => ({
      store: r.store,
      region: r.region,
      edition: r.edition,
      detectedAt: r.detected_at,
    }));
    return json({
      service: 'brochure-engine',
      status: 'ok',
      stateful: true,
      providers: Object.keys(ctx.registry),
      held,
      offers: ctx.offerStore ? await ctx.offerStore.counts(todayISO()) : null,
      watches: ctx.watchStore
        ? { active: await ctx.watchStore.count(), unseenAlerts: await ctx.watchStore.countUnseen() }
        : null,
      priceHistory: ctx.historyStore ? await ctx.historyStore.counts() : null,
      usage:
        '/brochures?store=<id>&region=<key>  ·  /offers?q=<query>  ·  /prices?q=<query>',
    });
  }

  // --- Mini marts (minimarts.js): offers shops post on their public Snapchat
  // story, shown on the Brochures page. The shop list is shared by every
  // profile (the owner's list); no account or login anywhere. Reads are a
  // couple of D1 queries, so nothing here is edge-cached.
  if (path === '/minimarts' && request.method === 'GET') {
    if (!ctx.minimartStore) return json({ error: 'Mini marts unavailable.' }, 503);
    const nowIso = new Date().toISOString();
    const [shops, offers] = await Promise.all([ctx.minimartStore.listShops(), ctx.minimartStore.liveOffers(nowIso)]);
    return json({
      shops,
      offers: offers.map(({ shownName, sizePrinted, cropKey, cropOf, shopStyle: style, ...o }) => {
        // A presenter shop's card shows the product crop made from this very
        // picture, never the frame with the person in it (owner, 2026-11-14);
        // no crop yet, or none stood: no picture.
        const pictureKey = style === PRESENTER ? (cropOf && cropOf === o.imageKey ? cropKey : null) : o.imageKey;
        return {
          ...o,
          // Only words printed in the picture; a guess is never shown (owner, 2026-11-05).
          name: shownName == null ? o.name : shownName || null,
          size: sizePrinted === 0 ? null : o.size,
          perUnit: o.count > 1 ? Math.round((o.price / o.count) * 100) / 100 : null,
          image: pictureKey ? `/minimarts/image?key=${encodeURIComponent(pictureKey)}` : null,
          imageKey: undefined,
        };
      }),
      generatedAt: nowIso,
    });
  }

  if (path === '/minimarts/image' && request.method === 'GET') {
    const key = url.searchParams.get('key') || '';
    if (!/^minimarts\/[a-z0-9._-]+\/[A-Za-z0-9._:-]+\.jpg$/.test(key) || !ctx.storageBucket) {
      return json({ error: 'Not found.' }, 404);
    }
    const object = await ctx.storageBucket.get(key);
    if (!object) return json({ error: 'Not found.' }, 404);
    return new Response(object.body, {
      headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=604800, immutable', ...CORS },
    });
  }

  // Which Claude account both PC readers use (readerAccount.js: the ops
  // switch 50 · Off · 60). Each reader asks at the start of its run.
  if (path === '/reader/account' && request.method === 'GET') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    return json(await readClaudeAccount(ctx.objectStore));
  }

  // The Vision PC reader (offers/visionReader.js, pc-reader/vision.mjs):
  // Claude Haiku 5.5 reads Stage-1 flyer crops on the owner's PC, ONE reading
  // a crop, and posts each reading back; the engine saves it through the
  // Stage-1 path Mistral readings take. Guarded by the ingest secret.
  if (path.startsWith('/vision/reader/')) {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.db || !ctx.enrichStore) return json({ error: 'Vision reader unavailable.' }, 503);
    const state = createVisionReaderState(ctx.db);

    // Asking is the heartbeat. With the switch on Mistral, or the Claude
    // account switch off, the PC gets no work. `account`: the account switch.
    if (path === '/vision/reader/queue' && request.method === 'GET') {
      const now = new Date();
      await state.note(now.toISOString());
      const gate = await visionReaderGate({ objectStore: ctx.objectStore, db: ctx.db, now });
      const account = gate.claude.account;
      if (gate.setting.mode !== 'haiku' || account === 'off') {
        return json({ mode: gate.setting.mode, account, reader: gate.reader, why: gate.why, offers: [] });
      }
      const asked = Number(url.searchParams.get('crops'));
      const limit = Number.isFinite(asked) && asked >= 1 ? Math.min(VISION_READER_MAX_QUEUE, Math.floor(asked)) : 100;
      // The unpriced queue first (2026-12-16, owner: "i did choose claude +
      // claude is the default"): a product D4D sent without a price is not on
      // a card until a reading prices it, so it goes before the crops waiting
      // for a name. `price: null`: no D4D price, so no second read is asked.
      const unpriced = ctx.offerStore?.listPricePending
        ? await ctx.offerStore.listPricePending({ currentOn: todayISO(), limit }).catch(() => [])
        : [];
      const rows = unpriced.length < limit
        ? await ctx.enrichStore.listDebris({ currentOn: todayISO(), limit: limit - unpriced.length })
        : [];
      return json({
        mode: 'haiku',
        account,
        reader: gate.reader,
        why: gate.why,
        model: HAIKU_VISION_MODEL,
        prompt: visionReaderPrompt(1),
        batchPrompt: VISION_READER_BATCH_TEMPLATE,
        // A difficult crop is read once more on its own, told D4D's price
        // (offers/secondRead.js; at most 5% of a run's crops).
        secondPrompt: VISION_READER_SECOND_TEMPLATE,
        offers: [
          ...unpriced.map((p) => ({ id: p.id, imageUrl: p.image_url, price: null, unpriced: true })),
          ...rows.map((r) => ({ id: r.id, imageUrl: r.image_url, price: r.price ?? null })),
        ],
      });
    }

    // { readings: [{ id, reading: {name_en, ...} }], run?, final? }. Each
    // reading is saved once; an offer already read (by anyone) is skipped.
    if (path === '/vision/reader/readings' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Body must be JSON.' }, 400);
      }
      if (!Array.isArray(body?.readings)) return json({ error: "Missing 'readings'." }, 400);
      // reread: the owner's fix-up pass (2026-11-19, "re-read the bad ones"):
      // these offers WERE read, by a 10-crop call that put readings on the
      // neighbouring offer. Selected by id, so the saved reading is replaced
      // (and re-resolved: the upsert clears mint_verdict). Otherwise an offer
      // already read is skipped, as before.
      const reread = body.reread === true;
      const started = new Date();
      const readings = body.readings.slice(0, VISION_READER_MAX_READINGS);
      const observed = observationsFromReadings(readings, { observedAt: started.toISOString() });
      // Unpriced products (the price_pending queue) are priced from their one
      // reading first (priceFallback.js decideOneReading: D4D's description
      // must print the price). An accepted one becomes a normal offer row,
      // then its reading names it like any other crop; a refused one stays
      // off the cards with its reason.
      const priceRows = ctx.offerStore?.pricePendingByIds
        ? (await ctx.offerStore.pricePendingByIds(Object.keys(observed)).catch(() => [])).filter((p) => p?.status === 'pending')
        : [];
      const priced = { accepted: 0, rejected: 0, superseded: 0, reasons: {} };
      const refusedIds = new Set();
      for (const row of priceRows) {
        const reading = readings.find((r) => typeof r?.id === 'string' && r.id.trim() === row.id)?.reading;
        let description = null;
        try {
          description = JSON.parse(row.raw_json)?.description ?? null;
        } catch {
          description = null;
        }
        const decision = decideOneReading(reading, description);
        const audit = {
          readings: [decision.reading ? [decision.reading.current, decision.reading.old] : null],
          model: HAIKU_VISION_MODEL,
          reader: 'pc',
          ...(decision.anchor ? { anchor: decision.anchor } : {}),
        };
        const outcome = await settlePricePending(ctx.offerStore, row, decision, { audit, at: new Date().toISOString() })
          .catch(() => 'failed');
        if (outcome === 'accepted' || outcome === 'superseded') {
          priced[outcome] += 1;
        } else {
          refusedIds.add(row.id);
          if (outcome !== 'failed') {
            priced.rejected += 1;
            const why = outcome === 'unbuildable' ? 'unbuildable' : decision.reason;
            priced.reasons[why] = (priced.reasons[why] || 0) + 1;
          }
        }
      }
      if (priced.accepted) await markBrowseChanged(ctx).catch(() => {});
      const observations = Object.fromEntries(Object.entries(observed).filter(([id]) => !refusedIds.has(id)));
      const ids = Object.keys(observations);
      let report = null;
      if (ids.length) {
        report = await drainEnrichment(
          {
            enrichStore: ctx.enrichStore,
            verificationHistoryStore: ctx.visionVerificationHistoryStore,
            // Unused: every offer here carries its reading.
            keyChain: createKeyChain([]),
          },
          {
            limit: ids.length,
            currentOn: todayISO(),
            ...(reread ? { offerIds: ids } : { queueOfferIds: ids }),
            observations,
            strategy: ctx.extractionStrategy,
            identityNormalizationMode: ctx.identityNormalizationMode,
            model: HAIKU_VISION_MODEL,
          },
        );
        // ONE READING: Stage 2 never re-reads these.
        await ctx.db.batch(oneReadingStatements(ctx.db, ids, new Date().toISOString())).catch(() => {});
      }
      // This post's own counts. The PC's final post carries its whole run
      // (readings, saved, published over every post), so there its totals
      // stand and only this post's save failures are added.
      const post = {
        posted: readings.length,
        readings: ids.length,
        saved: report?.stored ?? 0,
        published: report?.enriched ?? 0,
        failed: report?.failed ?? 0,
        // Unpriced products this post priced or refused.
        ...(priceRows.length ? { priced: priced.accepted, refused: priced.rejected, superseded: priced.superseded, reasons: priced.reasons } : {}),
      };
      const pcRun = body.run && typeof body.run === 'object' && !Array.isArray(body.run) ? body.run : null;
      // Every other post carries the run so far (2026-12-02, the ops card's
      // live bar and finish time): its counts before this post, and its speed.
      const pcLive = !pcRun && body.live && typeof body.live === 'object' && !Array.isArray(body.live) ? body.live : null;
      const run = pcRun
        ? { ...pcRun, failed: (Number(pcRun.failed) || 0) + post.failed }
        : pcLive
          ? { ...pcLive, live: true, published: (Number(pcLive.published) || 0) + post.published, failed: post.failed }
          : post;
      // A re-read pass is not a Stage-1 run: the ops card keeps the last real one.
      if (!reread && (body.final === true || ids.length)) await state.noteRun(started.toISOString(), run).catch(() => {});
      // One audit row per PC run (its final post), and one for any save failure.
      if (ctx.opsStore && (body.final === true || run.failed > 0)) {
        await ctx.opsStore.record({
          ts: started.toISOString(),
          action: reread ? 'reader:vision-reread' : 'reader:vision',
          origin: 'pc',
          ok: run.failed === 0 && !(Array.isArray(run.errors) && run.errors.length),
          offers: Number(run.published) || 0,
          failed: run.failed,
          elapsed_ms: Number(run.ms) || null,
          error: report?.errors?.[0] || (Array.isArray(run.errors) ? run.errors[0] : null) || null,
          detail: { run },
        }).catch(() => {});
      }
      // `post`: this post's own counts (the PC adds them up; `run` may hold its totals).
      return json({ run, post, errors: (report?.errors || []).slice(0, 5) });
    }

    // Every Claude account is at its limit until { until }; a time already
    // past means it reads again. { accounts } is kept as a note.
    if (path === '/vision/reader/limit' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Body must be JSON.' }, 400);
      }
      const set = await setVisionReaderLimit(state, { until: body?.until, note: body?.accounts ?? null });
      if (!set) return json({ error: "Missing 'until' (a time)." }, 400);
      await ctx.opsStore?.record({
        ts: new Date().toISOString(),
        action: 'reader:vision-limit',
        origin: 'pc',
        ok: true,
        detail: { ...set, accounts: body?.accounts ?? null },
      }).catch(() => {});
      return json(set);
    }

    if (path === '/vision/reader/status' && request.method === 'GET') {
      const gate = await visionReaderGate({ objectStore: ctx.objectStore, db: ctx.db });
      return json(gate);
    }
    return json({ error: 'Not found.' }, 404);
  }

  // A store's own website flyer, read on the PC (pcFlyer.js, 2026-12-04,
  // VIVA): the PC asks whether a flyer is read, posts its pages one by one,
  // then "done"; the engine then ingests that store at once (the brochure with
  // its tap boxes, and one offer per crop). Guarded by the ingest secret.
  if (path.startsWith('/flyers/reader/')) {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.objectStore) return json({ error: 'Storage unavailable.' }, 503);
    if (path === '/flyers/reader/status' && request.method === 'GET') {
      const target = pcFlyerTarget(ctx.registry, {
        store: url.searchParams.get('store'),
        region: url.searchParams.get('region') || 'central',
        flyer: url.searchParams.get('flyer'),
      });
      if (target.error) return json({ error: target.error }, 400);
      return json(await pcFlyerStatus(ctx.objectStore, target));
    }
    if ((path === '/flyers/reader/page' || path === '/flyers/reader/done') && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Body must be JSON.' }, 400);
      }
      const target = pcFlyerTarget(ctx.registry, { store: body?.store, region: body?.region || 'central', flyer: body?.flyer });
      if (target.error) return json({ error: target.error }, 400);
      if (path === '/flyers/reader/page') {
        const out = await savePcFlyerPage(ctx.objectStore, target, body);
        return json(out, out.error ? 400 : 200);
      }
      const t0 = Date.now();
      const out = await finishPcFlyer(ctx.objectStore, target, body);
      if (out.error) return json(out, 409);
      const brochures = await ingestAll(ctx, { store: target.store });
      const offers = ctx.offerStore ? await ingestOffers(ctx, { store: target.store }) : null;
      if (offers) await markBrowseChanged(ctx);
      // The same offers saved earlier from the shop's Snapchat are retired:
      // they are in the store's flyer now (minimarts.js alreadyInFlyer).
      let retiredFromMinimarts = 0;
      const shops = target.store && ctx.minimartStore
        ? (ctx.registry[target.store].regions[target.region].pcFlyer.minimartShops || []) : [];
      for (const username of shops) {
        const knownHere = await websiteFlyerOffersOfShop(ctx.registry, ctx.objectStore, username);
        retiredFromMinimarts += await retireFlyerDuplicates({ store: ctx.minimartStore, username, known: knownHere })
          .catch(() => 0);
      }
      const line = offers?.targets?.find((t) => t.region === target.region) || null;
      const errors = [...brochures.targets.flatMap((t) => t.errors || []), ...(line?.errors || [])];
      await ctx.opsStore?.record({
        ts: new Date(t0).toISOString(),
        action: 'reader:flyer',
        origin: 'pc',
        store: target.store,
        stores: 1,
        ok: errors.length === 0,
        detected: brochures.totals.detected,
        new: brochures.totals.new,
        deduped: brochures.totals.deduped,
        failed: brochures.totals.failed,
        offers: line ? line.stored : null,
        elapsed_ms: Date.now() - t0,
        error: errors[0] || null,
        detail: { flyer: target.flyerRef, package: out.package },
      }).catch(() => {});
      return json({
        ...out,
        brochures: brochures.totals,
        offers: line && { stored: line.stored, linked: line.linked, unbacked: line.unbacked, dropped: line.dropped },
        retiredFromMinimarts,
        errors,
      });
    }
    return json({ error: 'Not found.' }, 404);
  }

  // The PC reader (pc-reader/: Claude Haiku 5.5 on the owner's PC, through
  // the Agent SDK): it claims prepared snaps and posts its two copies of every
  // picture back; the engine turns them into offers (minimarts.js). Guarded by
  // the ingest secret.
  if (path.startsWith('/minimarts/reader/')) {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.minimartStore || !ctx.storageBucket) return json({ error: 'Mini marts unavailable.' }, 503);
    const store = ctx.minimartStore;

    if (path === '/minimarts/reader/queue' && request.method === 'GET') {
      // The Claude account switch off: nothing claimed and no heartbeat, so
      // the tick hands the snaps to Mistral (readerAccount.js).
      const { account } = await readClaudeAccount(ctx.objectStore);
      if (account === 'off') return json({ account, prompt: BATCH_READ_PROMPT, snaps: [] });
      const asked = Number(url.searchParams.get('pictures'));
      const maxPictures = Number.isFinite(asked) && asked >= 1 ? Math.min(READER_MAX_PICTURES, Math.floor(asked)) : READER_MAX_PICTURES;
      const snaps = await claimForReader({ store, maxPictures });
      return json({
        account,
        prompt: BATCH_READ_PROMPT,
        snaps: snaps.map((snap) => ({
          ...snap,
          pictures: snap.pictures.map((p) => ({ ref: p.ref, url: `/minimarts/image?key=${encodeURIComponent(p.key)}` })),
        })),
      });
    }

    if (path === '/minimarts/reader/readings' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Body must be JSON.' }, 400);
      }
      if (!Array.isArray(body?.snaps)) return json({ error: "Missing 'snaps'." }, 400);
      const started = new Date();
      // A shop whose flyer is also read from its own site (VIVA): an offer
      // already there is not saved again (minimarts.js alreadyInFlyer).
      const known = new Map();
      const knownOffers = (username) => {
        if (!known.has(username)) {
          known.set(username, websiteFlyerOffersOfShop(ctx.registry, ctx.objectStore, username).catch(() => []));
        }
        return known.get(username);
      };
      const results = await saveReaderReadings({ store, bucket: ctx.storageBucket, readings: body.snaps, knownOffers });
      const read = results.filter((r) => r.status === 'read');
      const run = {
        ...(body.run && typeof body.run === 'object' ? body.run : {}),
        snaps: results.length,
        read: read.length,
        offers: read.reduce((n, r) => n + (r.offers || 0), 0),
        rewritten: read.reduce((n, r) => n + (r.rewritten || 0), 0),
        retired: read.reduce((n, r) => n + (r.retired || 0), 0),
        refused: results.length - read.length,
      };
      await store.noteReaderRun(started.toISOString(), run).catch(() => {});
      await ctx.opsStore?.record({
        ts: started.toISOString(),
        action: 'reader:minimarts',
        origin: 'pc',
        ok: run.refused === 0 && !run.errors?.length,
        offers: run.offers,
        failed: run.refused,
        elapsed_ms: Number(run.ms) || null,
        error: results.find((r) => r.error)?.error || run.errors?.[0] || null,
        detail: { run, results },
      }).catch(() => {});
      return json({ results, run });
    }

    // The owner's one-time Haiku re-read (2026-11-05): { all: true } or { snapIds: [...] }.
    if (path === '/minimarts/reader/reread' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Body must be JSON.' }, 400);
      }
      const snapIds = Array.isArray(body?.snapIds) ? body.snapIds.filter(Boolean).map(String) : [];
      if (body?.all !== true && !snapIds.length) return json({ error: "Send { all: true } or { snapIds: [...] }." }, 400);
      const queued = await queueReread({ store, snapIds: body.all === true ? null : snapIds });
      return json({ queued });
    }

    // Every Claude account the reader has is at its limit until { until }
    // (a time already past: it reads again). { accounts } is kept as a note.
    if (path === '/minimarts/reader/limit' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Body must be JSON.' }, 400);
      }
      const set = await setReaderLimit({ store, until: body?.until, note: body?.accounts ?? null });
      if (!set) return json({ error: "Missing 'until' (a time)." }, 400);
      await ctx.opsStore?.record({
        ts: new Date().toISOString(),
        action: 'reader:minimarts-limit',
        origin: 'pc',
        ok: true,
        detail: { ...set, accounts: body?.accounts ?? null },
      }).catch(() => {});
      return json(set);
    }

    // A presenter shop's offers whose picture has no product crop yet
    // (minimartCrop.js): the reader crops them on the PC and posts them back.
    if (path === '/minimarts/reader/crops' && request.method === 'GET') {
      const asked = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(asked) && asked >= 1 ? Math.min(CROP_QUEUE_MAX, Math.floor(asked)) : CROP_QUEUE_MAX;
      const offers = await store.cropQueue(new Date().toISOString(), limit);
      return json({
        offers: offers.map((o) => ({
          offerId: o.id,
          imageKey: o.imageKey,
          name: [o.name, o.size].filter(Boolean).join(' ') || null,
          url: `/minimarts/image?key=${encodeURIComponent(o.imageKey)}`,
        })),
      });
    }

    // Offer groups (2026-11-15, minimartCategory.js): live offers not sorted
    // yet, with the picture their card shows (else the frame) and the name
    // they were read as (a guess included: it only sorts, it is not shown).
    if (path === '/minimarts/reader/categories' && request.method === 'GET') {
      const asked = Number(url.searchParams.get('limit'));
      const limit = Number.isFinite(asked) && asked >= 1 ? Math.min(CATEGORY_QUEUE_MAX, Math.floor(asked)) : CATEGORY_QUEUE_MAX;
      const offers = await store.categoryQueue(new Date().toISOString(), limit);
      return json({
        prompt: CATEGORY_PROMPT,
        offers: offers.map((o) => {
          const key = o.shopStyle === PRESENTER && o.cropKey && o.cropOf === o.imageKey ? o.cropKey : o.imageKey;
          return {
            offerId: o.id, name: o.name ?? null, brand: o.brand ?? null, size: o.size ?? null,
            url: key ? `/minimarts/image?key=${encodeURIComponent(key)}` : null,
          };
        }),
      });
    }

    // { categories: [{ offerId, category, name }] }: `name` is the name the
    // queue gave; an offer re-read to another name since is left for later.
    if (path === '/minimarts/reader/categories' && request.method === 'POST') {
      let body = {};
      try { body = await request.json(); } catch { body = {}; }
      const list = Array.isArray(body?.categories) ? body.categories.slice(0, CATEGORY_QUEUE_MAX) : [];
      const asked = list.map((c) => ({ id: c?.offerId ? String(c.offerId) : null, category: categoryOf(c?.category), name: c?.name ?? null }));
      const valid = asked.filter((c) => c.id && c.category);
      const saved = new Set(await store.saveCategories(valid));
      const results = asked.map((c) => (c.id && c.category
        ? { offerId: c.id, category: c.category, status: saved.has(c.id) ? 'saved' : 'conflict' }
        : { offerId: c.id, status: 'invalid' }));
      await ctx.opsStore?.record({
        ts: new Date().toISOString(),
        action: 'reader:minimarts-categories',
        origin: 'pc',
        ok: results.every((r) => r.status === 'saved'),
        offers: saved.size,
        failed: results.filter((r) => r.status === 'invalid').length,
        detail: { results: results.slice(0, 60) },
      }).catch(() => {});
      return json({ results });
    }

    // { crops: [{ offerId, imageKey, image: base64 JPEG | null, kind, rect }] }:
    // image null = no crop stood (the card shows no picture). A crop is kept
    // only while imageKey is still the offer's picture.
    if (path === '/minimarts/reader/crops' && request.method === 'POST') {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: 'Body must be JSON.' }, 400);
      }
      if (!Array.isArray(body?.crops)) return json({ error: "Missing 'crops'." }, 400);
      const results = [];
      for (const crop of body.crops.slice(0, CROP_QUEUE_MAX)) {
        const offerId = String(crop?.offerId || '');
        const imageKey = String(crop?.imageKey || '');
        if (!offerId || !imageKey.startsWith('minimarts/')) {
          results.push({ offerId, status: 'invalid' });
          continue;
        }
        let cropKey = null;
        if (crop.image != null) {
          let bytes;
          try {
            bytes = Uint8Array.from(atob(String(crop.image)), (c) => c.charCodeAt(0));
          } catch {
            bytes = null;
          }
          if (!bytes || bytes.length < 100 || bytes.length > CROP_MAX_BYTES || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
            results.push({ offerId, status: 'invalid', error: 'not a JPEG' });
            continue;
          }
          cropKey = cropKeyFor(imageKey, offerId);
          await ctx.storageBucket.put(cropKey, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
        }
        const { saved, oldCropKey } = await store.saveCrop(offerId, imageKey, cropKey);
        if (!saved) {
          if (cropKey) await ctx.storageBucket.delete(cropKey).catch(() => {});
          results.push({ offerId, status: 'conflict' });
          continue;
        }
        if (oldCropKey) await ctx.storageBucket.delete(oldCropKey).catch(() => {});
        results.push({ offerId, status: cropKey ? 'cropped' : 'none', kind: cropKey ? String(crop.kind || '') || null : null });
      }
      await ctx.opsStore?.record({
        ts: new Date().toISOString(),
        action: 'reader:minimarts-crops',
        origin: 'pc',
        ok: results.every((r) => r.status === 'cropped' || r.status === 'none'),
        offers: results.filter((r) => r.status === 'cropped').length,
        failed: results.filter((r) => r.status === 'invalid').length,
        detail: { results },
      }).catch(() => {});
      return json({ results });
    }

    if (path === '/minimarts/reader/status' && request.method === 'GET') {
      const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      return json({
        reader: await store.readerStatus(),
        snaps: await store.readerQueueCounts(),
        // Story checks that did not answer "ok" in the last 7 days.
        checkProblems: await store.checkProblems(weekAgo),
      });
    }
    return json({ error: 'Not found.' }, 404);
  }

  // Add a shop by its Snapchat link (or username). Its public page is read
  // once here so the owner learns at once whether it can be followed; its
  // story snaps are queued for the next */2 tick.
  if (path === '/minimarts/shops' && request.method === 'POST') {
    if (!ctx.minimartStore) return json({ error: 'Mini marts unavailable.' }, 503);
    let body = {};
    try { body = await request.json(); } catch { body = {}; }
    let username = null;
    try {
      username = await resolveShopLink(body.link ?? body.username);
    } catch {
      username = null;
    }
    if (!username) return json({ error: 'bad_link' }, 400);
    const existing = await ctx.minimartStore.listShops();
    if (!existing.some((s) => s.username === username) && existing.length >= MAX_SHOPS) {
      return json({ error: 'too_many_shops', max: MAX_SHOPS }, 409);
    }
    const page = await fetchProfile(username);
    if (page.status === 'not_found') return json({ error: 'not_found', username }, 404);
    if (page.status === 'not_public') return json({ error: 'not_public', username }, 422);
    const now = new Date();
    const nowIso = now.toISOString();
    await ctx.minimartStore.addShop(username, nowIso);
    // { style: 'presenter' }: a person presents its offers (minimartCrop.js);
    // { style: 'flyer' }: its flyer pages come as Spotlight videos (minimarts.js);
    // { style: null } turns it off. Left out: unchanged.
    let style = existing.find((s) => s.username === username)?.style ?? null;
    if (body && Object.prototype.hasOwnProperty.call(body, 'style')) {
      style = shopStyle(body.style);
      await ctx.minimartStore.setShopStyle(username, style);
    }
    // { nameAr, nameEn }: the owner's name for the shop, shown instead of its
    // profile name (Q: "محمد عمر / كيو🛒" → كيو / Q); null clears it, left out
    // is unchanged.
    const names = {};
    if (body && Object.prototype.hasOwnProperty.call(body, 'nameAr')) names.ar = ownerShopName(body.nameAr);
    if (body && Object.prototype.hasOwnProperty.call(body, 'nameEn')) names.en = ownerShopName(body.nameEn);
    if (Object.keys(names).length) await ctx.minimartStore.setShopNames(username, names);
    if (page.status === 'ok') {
      const snaps = shopSnaps(page, style, now);
      const added = await ctx.minimartStore.addSnaps(username, snaps, nowIso);
      await ctx.minimartStore.recordCheck(username, {
        status: 'ok',
        error: null,
        profile: page.profile,
        lastPostAt: snaps.map((s) => s.postedAt).filter(Boolean).sort().pop() || null,
        checkedAt: nowIso,
        nextCheckAt: new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString(),
      });
      const shop = (await ctx.minimartStore.listShops()).find((s) => s.username === username);
      return json({ shop, queued: added }, 201);
    }
    // blocked / error: kept, and the */2 tick checks it again.
    const shop = (await ctx.minimartStore.listShops()).find((s) => s.username === username);
    return json({ shop, queued: 0, status: page.status }, 202);
  }

  if (path === '/minimarts/shops' && request.method === 'DELETE') {
    if (!ctx.minimartStore) return json({ error: 'Mini marts unavailable.' }, 503);
    const username = String(url.searchParams.get('username') || '').toLowerCase();
    if (!username) return json({ error: 'username required' }, 400);
    const removed = await ctx.minimartStore.removeShop(username);
    return json({ removed }, removed ? 200 : 404);
  }

  // --- Browse (the product-discovery pillar; BROWSE-DESIGN.md) ---------------
  // Read-only views over the offers/price-history substrate, speaking ONLY
  // canonical taxonomy ids (browse/taxonomy.js). /browse is the market floor
  // (departments + rails, one payload); /browse/offers the universal listing.
  // Both are edge-cached for an hour (browseDoc): the request's own query string
  // is not the key, so the app's `?v=` cannot hide an entry from the writes that
  // replace it. The browser keeps the summary 2 minutes (max-age) and a list 10:
  // a browser holding one for an hour would undo the generation for the one
  // person who uses it.
  if (path === '/browse' && request.method === 'GET') {
    if (!ctx.browseStore) return json({ error: 'Browse unavailable.' }, 503);
    return browseDoc(ctx, url, {}, 120, () => getBrowseSummaryDoc(ctx, todayISO()));
  }

  if (path === '/browse/offers' && request.method === 'GET') {
    if (!ctx.browseStore) return json({ error: 'Browse unavailable.' }, 503);
    const store = (url.searchParams.get('store') || '').trim();
    if (store && !ctx.registry[store]) return json({ error: `Unknown store '${store}'.` }, 404);
    const params = {};
    for (const name of ['dept', 'aisle', 'rail', 'brand', 'store', 'sort', 'limit', 'offset']) {
      const value = (url.searchParams.get(name) || '').trim();
      if (value) params[name] = value;
    }
    return browseDoc(ctx, url, params, 600, () => getBrowseOffersDoc(ctx, params, todayISO()));
  }

  // Structured flyer offers — the price-comparison substrate (§8). Current by
  // default (validity contains today); `q` is a normalized token-AND search
  // over the offer's OCR text, ranked by the Search Roadmap stage first.
  if (path === '/offers' && request.method === 'GET') {
    if (!ctx.offerStore) return json({ error: 'Offers unavailable.' }, 503);
    const q = (url.searchParams.get('q') || '').trim();
    const store = (url.searchParams.get('store') || '').trim();
    const region = (url.searchParams.get('region') || '').trim();
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 60, 200));
    if (store && !ctx.registry[store]) return json({ error: `Unknown store '${store}'.` }, 404);

    // Vision-canonical search (2026-07-21): one path. Retrieval matched each
    // row's canonical haystack in SQL (offerStore.search); here the SAME gate
    // (offers/enrich.js applyEnrichment -> servable) overlays vision display
    // names, with per-offer OCR extraction fallback. Rows carry their
    // enrichment columns, so there is no second fetch.
    const rows = await ctx.offerStore.search({
      q,
      store,
      region,
      currentOn: todayISO(),
      // Over-fetch when searching so the name-first re-rank has material —
      // floor of 120 so a small `limit` never shrinks the candidate window
      // (the JS relevance filter needs slack to drop prefilter noise).
      limit: q ? Math.min(Math.max(limit * 3, 120), 300) : limit,
    });
    const tokens = queryTokens(q);
    const qFamily = q ? queryFamily(q) : null;
    const freshFam = q ? freshProduceIntent(q) : null;
    const scored = rows
      .map((r) => {
        const offer = rowToOffer(r);
        const matchHay = applyEnrichment(offer, r);
        const rel = offerRelevance(offer, tokens, matchHay);
        // Family tier: when the query names a product family ("بيض" -> eggs),
        // offers OF that family outrank derived look-alikes (an egg-pastry is
        // pastry, not eggs); family-less offers sit between. The offer's own
        // aggregator category backs up a debris-named offer (name-first).
        const fam = qFamily ? offerFamily(offer) : null;
        let famRank = !qFamily ? 1 : fam === qFamily ? 2 : fam ? 0 : 1;
        // A bare produce query means FRESH: a same-family offer with a FORM
        // word ("رول فراولة") drops to the bottom tier, a processed one
        // (frozen/canned/peeled) to the middle, and a family-less offer that
        // mentions the produce only as a FLAVOUR ("مصاصات بالفراولة") drops
        // to the bottom — mirrors the frontend grid and comparison gates.
        if (freshFam) {
          const text = `${offer.name || ''} ${offer.nameAr || ''}`;
          if (famRank === 2) {
            if (productType(text)) famRank = 0;
            else if (isProcessedProduce(text)) famRank = 1;
          } else if (famRank === 1 && producePresence(text, freshFam) === 'flavored') {
            famRank = 0;
          }
        }
        // The Search Roadmap stage over the offer's bilingual NAME — the
        // primary sort key. Deterministic: a primary product-name match
        // always precedes flavour/ingredient look-alikes (single word) and
        // full-coverage matches always precede offers missing a query term
        // (multi word); famRank/score/price only order within a stage. It
        // subsumes the old name-tier key: any stage ≥1 is a name match, and
        // OCR-text-only matches (stage 0) stay ranked last as before.
        const stage = q ? matchStage({ ...offerMatchItem(offer), brand: r.e_brand || offer.brandSlug || '' }, q) : 0;
        return { offer, stage, score: relevanceScore(rel), famRank };
      })
      .filter((s) => s.score > 0);
    // Roadmap stage first; within a stage the query's own product family
    // first, then the strongest match (whole-word beats prefix, compound
    // look-alikes are demoted), then cheapest first.
    scored.sort(
      (a, b) =>
        b.stage - a.stage ||
        b.famRank - a.famRank ||
        b.score - a.score ||
        a.offer.price - b.offer.price,
    );
    // TEMPORARY (pipeline evaluation): ?diag=1 exposes the ranking keys the
    // sort above actually used, so the comparison tool can explain WHY a row
    // moved. Absent the param, both payloads keep their normal shape.
    const diag = url.searchParams.get('diag') === '1';
    const offers = scored.slice(0, limit).map((s) => {
      if (diag) s.offer._diag = { stage: s.stage, famRank: s.famRank, score: Math.round(s.score) };
      return s.offer;
    });

    // Registry annotation (REGISTRY-DESIGN §7 /offers) — the sighting's
    // productId on every resolved result, enabling cross-store same-product
    // grouping. Read-only decoration; ranking above is already final.
    if (ctx.registryStore && offers.length) {
      const sightings = await ctx.registryStore
        .getSightingsForIds(offers.map((o) => o.id))
        .catch(() => new Map());
      for (const o of offers) {
        const s = sightings.get(o.id);
        if (s) {
          o.matchBand = s.match_band;
          // Review-band edges remain operator evidence, never a Known Product
          // assertion. Keeping productId absent prevents Compare, Watch, and
          // other consumers from treating an untrusted review as canonical.
          if (isTrustedCanonicalBand(s.match_band)) o.productId = s.product_id;
        }
      }

      // CANONICAL SIBLING EXPANSION (2026-07-21): a query that matched one
      // retailer's offer must surface the SAME canonical product at every
      // retailer — even a sibling whose extracted name is generic ("Milk" on
      // a tile whose brand lives only in the artwork) and therefore can never
      // match the query lexically. The Registry already joined them; serve
      // that knowledge. Additive only: ranking above stays final, siblings
      // append after it, capped, current-and-filter-respecting.
      if (
        q &&
        offers.length &&
        typeof ctx.registryStore.sightingsForProducts === 'function' &&
        typeof ctx.offerStore.getByIds === 'function'
      ) {
        // Trust is required on BOTH sides of the identity edge. An uncertain
        // lexical hit must not authorize expansion, and an uncertain sibling
        // must not bypass the lexical/family gates merely because its brand is
        // shared with the matched product.
        const canonicalSeeds = offers.filter(
          (o) => o.productId && isTrustedCanonicalBand(o.matchBand),
        );
        const pids = [...new Set(canonicalSeeds.map((o) => o.productId))];
        // BRAND GUARD: 'review'-band sightings can wrongly co-locate brands
        // under one productId (observed live: Al Safi rows on the Nadec UHT
        // product). A sibling is only served when its ingest-stamped brand
        // matches a brand the query actually matched for that product —
        // canonical identity expands reach, never brand.
        const brandsByPid = new Map();
        for (const o of canonicalSeeds) {
          if (!o.productId || !o.brandSlug) continue;
          const set = brandsByPid.get(o.productId) || new Set();
          set.add(o.brandSlug);
          brandsByPid.set(o.productId, set);
        }
        if (pids.length) {
          const served = new Set(offers.map((o) => o.id));
          const sibs = await ctx.registryStore.sightingsForProducts(pids).catch(() => []);
          const bandById = new Map();
          for (const s of sibs) {
            if (!isTrustedCanonicalBand(s.match_band)) continue;
            if (!served.has(s.offer_id)) bandById.set(s.offer_id, s);
          }
          const wantIds = [...bandById.keys()].slice(0, 40);
          if (wantIds.length) {
            const rows = await ctx.offerStore
              .getByIds(wantIds, { currentOn: todayISO(), store, region })
              .catch(() => []);
            let added = 0;
            for (const r of rows) {
              if (added >= 20) break;
              const offer = rowToOffer(r);
              const s = bandById.get(offer.id);
              const okBrands = brandsByPid.get(s.product_id);
              if (!okBrands || !offer.brandSlug || !okBrands.has(offer.brandSlug)) continue;
              added += 1;
              applyEnrichment(offer, r);
              offer.productId = s.product_id;
              offer.matchBand = s.match_band;
              offer.canonicalSibling = true; // reached via Registry identity, not the query text
              offers.push(offer);
            }
          }
        }
      }
    }

    return json({ query: q || null, count: offers.length, note: OFFERS_NOTE, offers });
  }

  // Recompute the PURE derived fields of stored enrichments (offers/rebuild.js)
  // against the current lexicons. No model is called — every input is already in
  // the row — so this costs no Mistral quota and can be run freely while the
  // extraction model stays pinned to Budget Mode.
  //
  //   ?dryRun=1     write nothing; report exactly what would change (DEFAULT
  //                 for the first call an operator should make)
  //   ?reresolve=1  ALSO clear mint_verdict, handing the rows back to the
  //                 registry drain. That DOES mint and attach products, so it
  //                 is opt-in and reported separately.
  //   ?after=<id>&limit=N   cursor paging; the response carries `nextAfter`.
  if (path === '/enrich/rebuild' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.enrichStore?.listForRebuild) return json({ error: 'Rebuild unavailable.' }, 503);
    const dryRun = url.searchParams.get('dryRun') === '1';
    const reresolve = url.searchParams.get('reresolve') === '1';
    const after = url.searchParams.get('after') || '';
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 500, 2000));
    const rows = await ctx.enrichStore.listForRebuild({ after, limit });
    const results = rows.map((r) => rebuildRow(r, {
      identityNormalizationMode: ctx.identityNormalizationMode,
    }));
    const report = summarize(results);
    const writable = results.filter((r) => r.changed.candidate || r.changed.arabic);
    if (!dryRun && writable.length) {
      await ctx.enrichStore.applyRebuild(writable, { reresolve });
    }
    return json({
      mode: dryRun ? 'dry-run (nothing written)' : reresolve ? 'applied + re-resolve' : 'applied',
      reresolve,
      ...report,
      wouldWrite: writable.length,
      written: dryRun ? 0 : writable.length,
      nextAfter: rows.length === limit ? rows[rows.length - 1].id : null,
      // A handful of real before/after pairs so the operator can judge the
      // change by eye rather than by counters alone.
      samples: writable.slice(0, 8).map((r) => ({
        id: r.id,
        dimensions: `${r.dimensionsBefore} -> ${r.dimensionsAfter}`,
        arabicBefore: r.builtArabicBefore,
        arabicAfter: r.builtArabicAfter,
      })),
    });
  }

  // Re-file saved classifications that put a product in Fresh (or its frozen
  // counterpart) on the strength of a word in its name, against the current
  // rule (knowledge/classification.js freshGuessChallenge). A saved
  // classification is written once, when the offer is read, so a better rule
  // reaches the offers already on the page only through this.
  //
  // Narrow on purpose: it touches only current offers, only rows the challenge
  // itself moves, and only the one saved field. Everything else a full
  // recompute would change is left alone. No model is called.
  //
  //   (default)  write nothing; list every row that would move, from -> to
  //   ?apply=1   write those rows, then mark Browse changed
  if (path === '/enrich/refile-fresh' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.enrichStore?.listNameWordFresh) return json({ error: 'Re-filing unavailable.' }, 503);
    const apply = url.searchParams.get('apply') === '1';
    const after = url.searchParams.get('after') || '';
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 500, 2000));
    const rows = await ctx.enrichStore.listNameWordFresh({ currentOn: todayISO(), after, limit });
    const changes = [];
    for (const row of rows) {
      let saved = null;
      try { saved = JSON.parse(row.classification); } catch { /* an unreadable field is re-filed like any other */ }
      const next = classifyArchivedProduct({
        id: row.id, name: row.name, nameAr: row.name_ar, brand: row.brand, category: row.category, source: row.source,
      });
      // This rule's doing only: the guess lost now, it lost before (the row
      // may come back out of review), or the name carries a frozen mark.
      if (next.challenge !== 'fresh_name_word' && saved?.challenge !== 'fresh_name_word'
        && next.department !== 'frozen') continue;
      if (saved?.status === next.status && saved?.aisle === next.aisle) continue;
      changes.push({
        id: row.id, name: row.name, nameAr: row.name_ar, brand: row.brand,
        from: saved?.aisle ?? null, to: next.aisle, by: next.source, classification: next,
        // The whole field as it was, so a dry run's output is also the record
        // needed to put a row back.
        savedBefore: saved,
      });
    }
    if (apply && changes.length) {
      await ctx.enrichStore.applyClassifications(changes);
      await markBrowseChanged(ctx);
    }
    return json({
      mode: apply ? 'applied' : 'dry-run (nothing written)',
      scanned: rows.length,
      wouldMove: changes.length,
      written: apply ? changes.length : 0,
      nextAfter: rows.length === limit ? rows[rows.length - 1].id : null,
      changes: changes.map(({ classification, ...shown }) => shown),
    });
  }

  // Per-product tap targets for a held brochure's pages (see hotspots.js):
  // parsed once from the flyer source, cached in KV, joined to the flyer's
  // offers rows so one call powers the whole tappable-brochure experience.
  if (path === '/brochures/hotspots' && request.method === 'GET') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!id) return json({ error: "Missing required parameter 'id'." }, 400);
    const { status, doc } = await getHotspotsDoc(ctx, id, { rowToOffer });
    if (doc && doc.offers) doc.note = OFFERS_NOTE;
    return json(doc, status, { 'Cache-Control': `public, max-age=${hotspotsMaxAge(doc)}` });
  }

  // Current brochures (§8). Omit store -> all current (a "this week's flyers" grid).
  if (path === '/brochures' && request.method === 'GET') {
    const store = (url.searchParams.get('store') || '').trim();
    const region = (url.searchParams.get('region') || '').trim();
    let rows;
    if (!store) rows = await ctx.metadataStore.listCurrent();
    else if (!region) return json({ error: "Missing required parameter 'region'." }, 400);
    else rows = await ctx.metadataStore.getCurrent(store, region);
    if (store && region && rows.length === 0) {
      if (!ctx.registry[store]) return json({ error: `Unknown store '${store}'.` }, 404);
    }
    return json({ count: rows.length, brochures: rows.map(rowToDoc) });
  }

  // History — prior editions retained for Pillar 3 (§8).
  if (path === '/brochures/history' && request.method === 'GET') {
    const store = (url.searchParams.get('store') || '').trim();
    const region = (url.searchParams.get('region') || '').trim();
    if (!store || !region) return json({ error: "Missing 'store' and 'region'." }, 400);
    if (!ctx.registry[store]) return json({ error: `Unknown store '${store}'.` }, 404);
    const rows = await ctx.metadataStore.getHistory(store, region);
    return json({ count: rows.length, brochures: rows.map(rowToDoc) });
  }

  // Asset streaming — serve the stored PDF/meta bytes from the object store (§8).
  // Only a brochure's own files (isPublicAssetKey); every other key in the
  // bucket answers 404 without being read.
  if (path.startsWith('/asset/') && request.method === 'GET') {
    let key = null;
    try { key = decodeURIComponent(path.slice('/asset/'.length)); } catch { /* malformed %-escape */ }
    if (!isPublicAssetKey(key)) return json({ error: 'Asset not found' }, 404);
    const obj = await ctx.objectStore.get(key);
    if (!obj) return json({ error: 'Asset not found' }, 404);
    return new Response(obj.bytes, {
      status: 200,
      headers: { 'Content-Type': obj.contentType, 'Cache-Control': 'public, max-age=3600', ...CORS },
    });
  }

  // --- Price History (Pillar 3) read API -------------------------------------
  // Catalog-wide and query-driven: statistics are derived at read time from the
  // offers-harvested identity/point rows (§ priceHistory). The legacy `product`
  // parameter is accepted as a query for compatibility.
  const historyQuery = () =>
    (url.searchParams.get('q') || url.searchParams.get('product') || '').trim();

  // Price History is REGISTRY-FIRST (vision-canonical, 2026-07-21): the
  // registry doc (points = sightings, market-wide) answers whenever it has
  // data for the query. The V1 OCR-identity doc serves only as fallback while
  // registry depth accrues (sightings exist only since resolution went live).
  // TODO: remove the V1 fallback once registry depth covers the catalog.
  const registryPricesDoc = async (q) => {
    if (!ctx.registryStore) return null;
    const doc = await getRegistryPricesDoc(ctx.registryStore, q, { today: todayISO() })
      .catch(() => null);
    const empty = !doc || (!doc.lowest && !(doc.variants && doc.variants.length));
    return empty ? null : doc;
  };

  // Headline: lowest historical price + where (store) + when (week/observedAt).
  if (path === '/lowest' && request.method === 'GET') {
    const q = historyQuery();
    if (!q) return json({ error: "Missing required parameter 'q'." }, 400);
    const doc = await registryPricesDoc(q);
    if (doc) return json({ product: q, lowest: doc.lowest });
    if (!ctx.historyStore) return json({ error: 'Price history unavailable.' }, 503);
    return json({ product: q, lowest: await getLowestDoc(ctx.historyStore, q) });
  }

  // The permanent flyer price archive (storage/offerArchive.js): every flyer
  // offer kept, one dated line per store, since the beginning. Pages of old
  // brochures are deleted only once their products are saved here.
  if (path === '/prices/archive' && request.method === 'GET') {
    const q = historyQuery();
    if (!q) return json({ error: "Missing required parameter 'q'." }, 400);
    if (!ctx.offerArchive) return json({ error: 'Price archive unavailable.' }, 503);
    const limit = Number(url.searchParams.get('limit')) || 500;
    return json(archiveDoc(q, await ctx.offerArchive.search({ q, limit })));
  }

  // Every saved flyer price for a search, priced per kg / L / piece by the
  // read path (offers/valueLines.js) — the brochure card's lowest-value
  // history. Read only; the card decides which lines are the same product.
  if (path === '/prices/lines' && request.method === 'GET') {
    const q = historyQuery();
    if (!q) return json({ error: "Missing required parameter 'q'." }, 400);
    if (!ctx.offerArchive && !ctx.offerStore) return json({ error: 'Price archive unavailable.' }, 503);
    const limit = Number(url.searchParams.get('limit')) || 1000;
    const doc = await valueLinesDoc(q, { offerArchive: ctx.offerArchive, offerStore: ctx.offerStore, limit });
    return json(doc, 200, { 'Cache-Control': 'public, max-age=3600' });
  }

  if (path === '/prices/archive/stats' && request.method === 'GET') {
    if (!ctx.offerArchive) return json({ error: 'Price archive unavailable.' }, 503);
    return json(await ctx.offerArchive.stats());
  }

  // Guarded one-time backfill of offers recovered from older copies. Rows are
  // validated and append-only; re-sending a chunk inserts nothing twice.
  if (path === '/prices/archive/import' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.offerArchive) return json({ error: 'Price archive unavailable.' }, 503);
    const body = await request.json().catch(() => null);
    if (!Array.isArray(body?.rows) || body.rows.length > 1000) {
      return json({ error: 'Expected { rows: [...] } with at most 1000 rows' }, 400);
    }
    return json(await ctx.offerArchive.importRows(body.rows));
  }

  // Full picture: per-size/variant records (lowest ever, highest, latest per
  // store, first seen, weeks observed, trend), stage-gated to the query's best
  // match band. Flyer prices are aggregator-extracted — the disclaimer rides.
  if (path === '/prices' && request.method === 'GET') {
    const q = historyQuery();
    if (!q) return json({ error: "Missing required parameter 'q'." }, 400);
    const regDoc = await registryPricesDoc(q);
    if (regDoc) {
      regDoc.note = OFFERS_NOTE;
      return json(regDoc);
    }
    if (!ctx.historyStore) return json({ error: 'Price history unavailable.' }, 503);
    const doc = await getQueryPricesDoc(ctx.historyStore, q);
    doc.note = OFFERS_NOTE;
    return json(doc);
  }

  // Guarded backfill — seed/repair the history from the offers rows ALREADY in
  // D1 (no external fetches). One store per call keeps a run cheap; without
  // `store` every registered store is processed sequentially.
  if (path === '/prices/backfill' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.historyStore || !ctx.offerStore) {
      return json({ error: 'Price history unavailable.' }, 503);
    }
    const store = (url.searchParams.get('store') || '').trim();
    if (store && !ctx.registry[store]) return json({ error: `Unknown store '${store}'.` }, 404);
    const stores = store ? [store] : Object.keys(ctx.registry);
    const report = { startedAt: new Date().toISOString(), targets: [] };
    for (const s of stores) {
      const rows = await ctx.offerStore.listAll({ store: s });
      const offers = rows.map(rowToOffer);
      const h = await recordOfferHistory(ctx.historyStore, offers, {
        observedAt: rows[0]?.detected_at,
      });
      // Browse: stamp the ingest-derived columns (identity + brand) onto rows
      // that predate them (ingest writes both for new rows; this heals the
      // back catalog once). Idempotent: already-derived rows are skipped.
      let stamped = 0;
      if (ctx.offerStore.updateDerived) {
        const updates = [];
        for (let i = 0; i < rows.length; i++) {
          const ident = rows[i].identity || deriveIdentity(offers[i])?.id || null;
          const brand = rows[i].brand_slug || detectBrand(offers[i]);
          if (ident === rows[i].identity && brand === rows[i].brand_slug) continue;
          updates.push({ id: rows[i].id, identity: ident, brand_slug: brand });
        }
        if (updates.length) await ctx.offerStore.updateDerived(updates);
        stamped = updates.length;
      }
      report.targets.push({ store: s, ...h, offersStamped: stamped });
    }
    report.finishedAt = new Date().toISOString();
    await markBrowseChanged(ctx); // identities/brands just changed shape
    return json(report);
  }

  // --- Price Alert v5 (priceAlert/api.js, PRICE-ALERT.md §13) ----------------
  const priceAlertResponse = await handlePriceAlerts(request, url, ctx, ctx.priceAlertEnv || {}, json);
  if (priceAlertResponse) return priceAlertResponse;
  // Browser checks keep their old address: the relay page and the owner's
  // browser-check skill post here. Forwarded to v5.
  if (path === '/watches/observe') {
    const forwarded = new URL(url);
    forwarded.pathname = '/price-alerts/observe';
    return handlePriceAlerts(request, forwarded, ctx, ctx.priceAlertEnv || {}, json);
  }
  // Value Watch v4's routes are retired (2026-12-07): an app still showing the
  // old page is told to reload. Two alert systems never run side by side.
  if ((path === '/watches' || path.startsWith('/watches/') || path === '/alerts' || path === '/alerts/seen') && path !== RELAY_PATH) {
    return json({ error: 'Price alerts were updated — reload the app.', moved: '/price-alerts' }, 410);
  }

  // --- Price Monitoring (Personal Alerts) -------------------------------------
  // Watches + alerts (see monitor.js). Every user-facing route is scoped to a
  // LOCAL PROFILE (the frontend's per-browser profile.js id): ?profile=<id> on
  // reads/deletes, body.profileId on create — browsers never see each other's
  // watches, and the MAX_WATCHES cap applies per profile (MAX_WATCHES_TOTAL is
  // the global cron-budget backstop). Writes stay strictly validated; the
  // check runner stays secret-guarded because it spends the subrequest budget.
  const profileParam = (url.searchParams.get('profile') || '').trim();

  // The profile's watch list with its current state, plus its unseen-alert
  // count (the frontend's badge). One call paints the whole Alerts page.
  if (path === '/watches' && request.method === 'GET') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    // Legacy adoption: watches created before profiles existed (profile_id
    // NULL) belong to this personal tool's single pre-profile user — the
    // first profile to list watches claims them. Idempotent no-op after.
    await ctx.watchStore.adoptOrphans(profileParam);
    const storedWatches = await ctx.watchStore.list({ profileId: profileParam });
    const enrichedWatches = await watchesWithSearchIdentity(ctx.registryStore, storedWatches);
    const latestRuns = ctx.watchRunStore
      ? await ctx.watchRunStore.latestForWatchIds(enrichedWatches.map((watch) => watch.id))
      : new Map();
    const watches = enrichedWatches.map((watch) => ({
      ...watch,
      run: latestRuns.get(watch.id) || null,
      value: watch.watchTrack === 'indexed_value' ? valueWatchSummary(watch) : null,
    }));
    return json({
      count: watches.length,
      max: MAX_WATCHES,
      unseenAlerts: await ctx.watchStore.countUnseen(profileParam),
      identity: ctx.watchStore.identityStats
        ? await ctx.watchStore.identityStats(profileParam)
        : null,
      watches,
    });
  }

  // Create a watch. Validation (incl. required profileId) lives in buildWatch;
  // the per-profile cap and the global backstop live here.
  if (path === '/watches' && request.method === 'POST') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Body must be JSON.' }, 400);
    }
    const { watch, error } = buildWatch(body);
    if (error) return json({ error }, 400);
    // The COMPUTE cap: monitored watches only. An unanchored watch does no
    // daily work, so it never occupies one of these slots.
    if ((await ctx.watchStore.count(watch.profileId)) >= MAX_WATCHES) {
      return json({ error: `Watch limit reached (${MAX_WATCHES}). Delete one first.` }, 409);
    }
    if ((await ctx.watchStore.countActiveTotal()) >= MAX_WATCHES_TOTAL) {
      return json({ error: 'Watch service is at capacity. Try again later.' }, 409);
    }
    // The STORAGE bound, which the compute cap deliberately does not enforce.
    // The error names WHY the rows are there, so the pressure arrives with an
    // explanation the user can act on rather than a bare refusal.
    if (ctx.watchStore.countRows &&
        (await ctx.watchStore.countRows(watch.profileId)) >= MAX_WATCH_ROWS) {
      const pending = ctx.watchStore.countUnanchored
        ? await ctx.watchStore.countUnanchored(watch.profileId)
        : 0;
      return json({
        error: `${MAX_WATCH_ROWS} watches stored`
          + (pending ? `, ${pending} awaiting identity resolution` : '')
          + '. Resolve or delete some first.',
      }, 409);
    }
    // IDENTITY IS RESOLVED HERE — once, in the foreground, while the user is
    // still looking at the product. That is the whole safety argument of the
    // design: an ambiguous identity gets adjudicated by a human at the moment
    // of creation, instead of by an unattended cron that could only choose
    // between guessing and going quiet. The watch is still CREATED either way;
    // an unconfirmed one simply holds an explicit state and monitors nothing.
    const anchored = await anchorWatch(ctx, watch, body.listing || null);
    await ctx.watchStore.create(anchored.watch);
    return json({
      watch: anchored.watch,
      confirmationRequired: anchored.confirmationRequired === true,
      needsConfirmation: anchored.needsConfirmation === true,
      candidates: anchored.candidates || [],
      candidateVersion: anchored.candidateVersion || null,
      createdProduct: anchored.created ? anchored.created.id : null,
    }, 201);
  }

  // Update only the v2 controls on an owned watch. Matching changes re-arm the
  // crossing detector because they may select a different comparison pool.
  if (path === '/watches' && request.method === 'PATCH') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const id = (url.searchParams.get('id') || '').trim();
    if (!id) return json({ error: "Missing required parameter 'id'." }, 400);
    const watch = await ctx.watchStore.get(id);
    if (!watch || watch.profileId !== profileParam) return json({ error: 'Watch not found.' }, 404);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Body must be JSON.' }, 400);
    }
    // CONFIRMATION: the user answering "which product is this?" for a watch the
    // resolver could not settle alone. One write, owner-scoped.
    if (body && body.registryProductId != null) {
      if (!ctx.registryStore) return json({ error: 'Registry unavailable.' }, 503);
      const result = await confirmWatchProduct(
        ctx, watch, body.registryProductId, body.candidateVersion,
      );
      if (result.error) return json({ error: result.error }, 400);
      return json({ watch: await ctx.watchStore.get(id) });
    }
    if (body && body.sourceProvider != null && body.sourceProductId != null) {
      const result = await confirmWatchSource(ctx, watch, {
        provider: body.sourceProvider,
        productId: body.sourceProductId,
        candidateVersion: body.candidateVersion,
      });
      if (result.error) return json({ error: result.error }, 400);
      return json({ watch: await ctx.watchStore.get(id) });
    }
    if (body?.confirmationAction === 'none') {
      const result = await declineWatchCandidates(ctx, watch, body.candidateVersion);
      if (result.error) return json({ error: result.error }, 400);
      return json({ watch: await ctx.watchStore.get(id) });
    }
    const { fields, error } = buildWatchSettingsUpdate(body, watch);
    if (error) return json({ error }, 400);
    await ctx.watchStore.updateSettings(id, profileParam, fields);
    if (watch.watchTrack === 'indexed_value' && 'customSearchQuery' in fields) {
      // New search wording: the value contract's queries follow it and the
      // index runs again at the next minute tick.
      const reference = watchReference(watch);
      const queries = referenceQueries({
        name: reference.name,
        nameEn: reference.nameEn,
        brand: reference.brand ? { display_ar: reference.brand.ar, display_en: reference.brand.en } : null,
        customQuery: fields.customSearchQuery,
        userQuery: watch.query,
      });
      await ctx.watchStore.updateValueState(id, {
        referenceJson: JSON.stringify({ ...reference, queries }),
        systemSearchQuery: queries[0] || watch.systemSearchQuery,
        indexState: 'pending',
        indexDueAt: new Date().toISOString(),
      });
    }
    return json({ watch: await ctx.watchStore.get(id) });
  }

  // Value Watch: what the watch is tracking — the value contract, the last
  // index pass per store, and every listing with its verdict.
  if (path === '/watches/listings' && request.method === 'GET') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const id = (url.searchParams.get('id') || '').trim();
    const watch = id ? await ctx.watchStore.get(id) : null;
    if (!watch || watch.profileId !== profileParam) return json({ error: 'Watch not found.' }, 404);
    if (watch.watchTrack !== 'indexed_value') return json({ error: 'This watch has no listing index.' }, 409);
    return json(await watchListingsView(ctx, watch));
  }

  // Value Watch: the owner's own answer. `{ store, listingId, verdict }` says
  // "this listing is / is not my product" (never overwritten by the checker);
  // `{ item: { value, unit } }` picks the size per item when the stores list
  // several and the picked listing did not say. Either re-runs the index.
  if (path === '/watches/listings' && request.method === 'PATCH') {
    if (!ctx.watchStore || !ctx.watchListingStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const id = (url.searchParams.get('id') || '').trim();
    const watch = id ? await ctx.watchStore.get(id) : null;
    if (!watch || watch.profileId !== profileParam) return json({ error: 'Watch not found.' }, 404);
    if (watch.watchTrack !== 'indexed_value') return json({ error: 'This watch has no listing index.' }, 409);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Body must be JSON.' }, 400);
    }
    if (body?.item) {
      const value = Number(body.item.value);
      const unit = String(body.item.unit || '');
      if (!(value > 0 && value < 100000) || !['g', 'ml', 'pcs'].includes(unit)) {
        return json({ error: 'item must be { value > 0, unit: g | ml | pcs }' }, 400);
      }
      const reference = watchReference(watch);
      await ctx.watchStore.updateValueState(id, {
        referenceJson: JSON.stringify({ ...reference, item: { value, unit }, itemLearned: false, itemChosen: true }),
      });
    } else {
      const verdict = String(body?.verdict || '');
      if (!['match', 'reject'].includes(verdict)) return json({ error: "verdict must be 'match' or 'reject'" }, 400);
      const ok = await ctx.watchListingStore.setVerdict(id, String(body.store || ''), String(body.listingId || ''), {
        verdict,
        by: 'user',
        reason: verdict === 'match' ? 'confirmed by you' : 'rejected by you',
      });
      if (!ok) return json({ error: 'Listing not found in this watch.' }, 404);
    }
    await ctx.watchStore.updateValueState(id, { indexState: 'pending', indexDueAt: new Date().toISOString() });
    return json(await watchListingsView(ctx, await ctx.watchStore.get(id)));
  }

  // Value Watch "check with my browser" (watchObserve.js), run only when the
  // owner asks. GET = what to look for: the profile's Value Watches and their
  // search wording. POST ?id= = the listings the owner's browser read from ONE
  // store (Lulu, Carrefour), swept through the same rules and two-vote judge as
  // every store, then evaluated like a round: it may alert. One check at a
  // time per watch: the evaluation rewrites the watch's deal state.
  // The hand-off window a Lulu tab opens (watchObserve.js relayPage).
  if (path === RELAY_PATH && request.method === 'GET') {
    return new Response(relayPage(), {
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  if (path === '/watches/observe' && request.method === 'GET') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const watches = await ctx.watchStore.list({ profileId: profileParam });
    return json({ stores: BROWSER_STORES, max: MAX_OBSERVED, watches: observePlan(watches, watchReference) });
  }

  if (path === '/watches/observe' && request.method === 'POST') {
    if (!ctx.watchStore || !ctx.watchListingStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const id = (url.searchParams.get('id') || '').trim();
    const watch = id ? await ctx.watchStore.get(id) : null;
    if (!watch || watch.profileId !== profileParam) return json({ error: 'Watch not found.' }, 404);
    if (watch.watchTrack !== 'indexed_value') return json({ error: 'This watch has no listing index.' }, 409);
    if (!watch.active) return json({ error: 'This watch is paused.' }, 409);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Body must be JSON.' }, 400);
    }
    const observation = readObservation(body);
    if (observation.error) return json({ error: observation.error }, 400);
    const line = await checkValueWatch(ctx, watch, { mode: 'observe', supplied: observation, acceptPartialSweep: true });
    const after = await ctx.watchStore.get(id);
    return json({
      watch: id,
      store: observation.store,
      received: body.listings.length,
      kept: observation.listings.length,
      complete: observation.complete,
      status: line.status,
      resolution: line.resolution,
      price: line.price,
      alerted: line.alerted,
      alertType: line.alertType,
      notes: line.notes.slice(0, 6),
      observed: line.observed || null,
      value: after ? valueWatchSummary(after) : null,
    });
  }

  // Guarded Value Watch index pass (the minute tick's SELF child).
  if (path === '/watches/index' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.watchStore || !ctx.watchListingStore) return json({ error: 'Watches unavailable.' }, 503);
    const ids = (url.searchParams.get('ids') || '').split(',').map((v) => v.trim()).filter(Boolean).slice(0, 5);
    if (!ids.length) return json({ error: "Missing required parameter 'ids'." }, 400);
    return json(await indexDueWatches(ctx, { ids }));
  }

  // The products a user may choose from when confirming an ambiguous watch.
  // Read-only; picking is the PATCH above.
  if (path === '/watches/candidates' && request.method === 'GET') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const id = (url.searchParams.get('id') || '').trim();
    const watch = id ? await ctx.watchStore.get(id) : null;
    if (!watch || watch.profileId !== profileParam) return json({ error: 'Watch not found.' }, 404);
    return json(await watchCandidates(ctx, watch));
  }

  // "Why is this watch quiet?" — the real retrieval and the real identity
  // decision, reported per candidate instead of selecting one. Read-only, so
  // it is profile-scoped rather than secret-guarded: it exposes nothing the
  // owner cannot already see, and it is the first thing to reach for when a
  // watch reports not-found against a product that is visibly on sale.
  if (path === '/watches/diagnose' && request.method === 'GET') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const id = (url.searchParams.get('id') || '').trim();
    const watch = id ? await ctx.watchStore.get(id) : null;
    if (!watch || watch.profileId !== profileParam) return json({ error: 'Watch not found.' }, 404);
    return json(await diagnoseWatch(ctx, watch));
  }

  // User-initiated identity/monitoring repair. Established anchors are never
  // erased: Registry/spec anchors return diagnostics and a source anchor may
  // only rebind after passing the same continuity safety gates as monitoring.
  if (path === '/watches/repair' && request.method === 'POST') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const id = (url.searchParams.get('id') || '').trim();
    const watch = id ? await ctx.watchStore.get(id) : null;
    if (!watch || watch.profileId !== profileParam) return json({ error: 'Watch not found.' }, 404);
    if (['amazon_exact', 'market_general', 'indexed_value'].includes(watch.watchTrack)) {
      return json({ error: 'This scheduled watch has a fixed identity.' }, 409);
    }
    const result = await repairWatch(ctx, watch);
    return json({ ...result, watch: await ctx.watchStore.get(id) });
  }

  // User-initiated monitoring retry for ONE owned watch. This intentionally
  // calls the same evaluator as cron but not the batch wrapper: batch retry may
  // resolve identity, while Refresh Now is forbidden from changing identity.
  if (path === '/watches/refresh' && request.method === 'POST') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const id = (url.searchParams.get('id') || '').trim();
    if (!id) return json({ error: "Missing required parameter 'id'." }, 400);
    const watch = await ctx.watchStore.get(id);
    if (!watch || watch.profileId !== profileParam) return json({ error: 'Watch not found.' }, 404);
    if (watch.watchTrack === 'indexed_value') {
      // "Check every store again now": the next minute tick re-indexes, at
      // most once per 10 minutes per watch.
      let last = NaN;
      try { last = Date.parse(JSON.parse(watch.indexJson || 'null')?.lastSweepAt || ''); } catch { /* none yet */ }
      if (watch.indexState === 'indexing' || (Number.isFinite(last) && Date.now() - last < 10 * 60 * 1000)) {
        return json({ error: 'This watch was checked in the last 10 minutes.' }, 409);
      }
      await ctx.watchStore.updateValueState(id, { indexState: 'pending', indexDueAt: new Date().toISOString() });
      return json({ reason: 'reindex', queued: true, watch: await ctx.watchStore.get(id) });
    }
    if (watch.watchTrack === 'amazon_exact' || watch.watchTrack === 'market_general') {
      return json({ error: 'Scheduled watch results stay fixed until the next 07:00/19:00 round.' }, 409);
    }
    const reason = manualRefreshReason(watch);
    if (!reason) return json({ error: 'This watch does not need a manual refresh.' }, 409);
    const result = await checkWatch(ctx, watch, { allowIdentityRebind: false });
    return json({ reason, result, watch: await ctx.watchStore.get(id) });
  }

  // The ONE-TIME legacy backfill: settle every pre-anchor watch into an
  // explicit state. Guarded like the other maintenance routes; idempotent.
  if (path === '/watches/resolve-legacy' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    if (!ctx.registryStore) return json({ error: 'Registry unavailable.' }, 503);
    // Small by default — resolution is CPU-heavy against a large registry and
    // a big batch dies at the Worker CPU limit. Idempotent and resumable, so
    // the caller loops until `scanned` is 0. See resolveLegacyWatches.
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 3, 500));
    // ?dryRun=1 reports exactly what WOULD happen and writes nothing — no
    // anchor, no mint. A minted product survives an engine rollback, so the
    // operator gets to see the list before it exists rather than after.
    const dryRun = url.searchParams.get('dryRun') === '1';
    // ?retry=1 re-visits watches already settled into needs-confirmation or
    // unresolvable. Off by default so a plain loop always makes progress.
    const retry = url.searchParams.get('retry') === '1';
    return json(await resolveLegacyWatches(ctx, { limit, dryRun, retry }));
  }

  // Delete a watch (and its alerts) — only the owning profile's.
  if (path === '/watches' && request.method === 'DELETE') {
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    const id = (url.searchParams.get('id') || '').trim();
    if (!id) return json({ error: "Missing required parameter 'id'." }, 400);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const removed = await ctx.watchStore.remove(id, profileParam);
    return removed ? json({ removed: id }) : json({ error: 'Watch not found.' }, 404);
  }

  // The profile's recent alerts (newest first). `unseen=1` narrows to unread.
  if (path === '/alerts' && request.method === 'GET') {
    if (!ctx.watchStore) return json({ error: 'Alerts unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    const unseenOnly = url.searchParams.get('unseen') === '1';
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 200));
    const alerts = await ctx.watchStore.listAlerts({ limit, unseenOnly, profileId: profileParam });
    return json({ count: alerts.length, unseen: await ctx.watchStore.countUnseen(profileParam), alerts });
  }

  // Mark the profile's alerts read (the Alerts page calls this when viewed).
  if (path === '/alerts/seen' && request.method === 'POST') {
    if (!ctx.watchStore) return json({ error: 'Alerts unavailable.' }, 503);
    if (!profileParam) return json({ error: "Missing required parameter 'profile'." }, 400);
    return json({ marked: await ctx.watchStore.markAlertsSeen(profileParam) });
  }

  // Guarded check runner — evaluates watches NOW. The daily cron fans out to
  // this route in batches (?ids=a,b,c) so each batch gets its own subrequest
  // budget; a bare call checks every active watch (manual/backfill).
  if (path === '/watches/check' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.watchStore) return json({ error: 'Watches unavailable.' }, 503);
    const idsParam = (url.searchParams.get('ids') || '').trim();
    const ids = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : null;
    return json(await checkWatches(ctx, { ids }));
  }

  // Guarded durable-round child. The minute coordinator claims D1 leases and
  // passes run ids here; failed retrieval is scheduled for +60 seconds.
  if (path === '/watches/run' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.watchStore || !ctx.watchRunStore) {
      return json({ error: 'Watch scheduling unavailable.' }, 503);
    }
    const idsParam = (url.searchParams.get('ids') || '').trim();
    const ids = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (!ids.length) return json({ error: "Missing required parameter 'ids'." }, 400);
    return json(await processWatchRuns(ctx, { ids }));
  }

  // Guarded manual ingest (§8) — for testing/backfill without the cron. Shared
  // secret header; the cron's fan-out children hit this same route. Brochures
  // first (offers link to the freshly-committed editions), then that store's
  // structured offers — both fit one child's Free-plan subrequest budget.
  // `mode=offers|brochures` runs only that half (the Ops Console's partial
  // fan-outs); default runs both, exactly as before.
  if (path === '/ingest' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    const store = (url.searchParams.get('store') || '').trim() || undefined;
    if (store && !ctx.registry[store]) return json({ error: `Unknown store '${store}'.` }, 404);
    const mode = (url.searchParams.get('mode') || '').trim();
    if (mode && mode !== 'offers' && mode !== 'brochures') {
      return json({ error: `Unknown mode '${mode}'.` }, 400);
    }
    const t0 = Date.now();
    const resumableTarget =
      store && mode !== 'offers'
        ? Object.keys(ctx.registry[store].regions)
            .map((region) => ({ provider: ctx.registry[store], region }))
            .find(({ provider, region }) => isD4dRegion(provider, region))
        : null;
    const report =
      mode === 'offers'
        ? { startedAt: new Date().toISOString(), targets: [], totals: { detected: 0, new: 0, deduped: 0, failed: 0 } }
        : resumableTarget
          ? await ingestD4dResumable(ctx, resumableTarget.provider, resumableTarget.region, mode)
          : await ingestAll(ctx, { store });
    if (
      !resumableTarget &&
      mode !== 'brochures' &&
      ctx.offerStore &&
      // D4D's offers source, or the store's own (a website flyer read on the PC).
      (ctx.offersSource || (store && ctx.registry[store].offersSource)) &&
      url.searchParams.get('offers') !== '0'
    ) {
      report.offers = await ingestOffers(ctx, { store });
      await markBrowseChanged(ctx); // fresh offers reshape the market floor
    }
    if (resumableTarget && report.offers) {
      await markBrowseChanged(ctx);
    }
    // Audit (Ops Console timeline): every ingest run — cron child or manual —
    // records one row. Best-effort: a failed write never fails the ingest.
    if (ctx.opsStore) {
      const bt = report.totals;
      const ot = report.offers?.totals;
      const navigation = ot?.navigation || null;
      const errors = [
        ...report.targets.flatMap((t) => t.errors || []),
        ...(report.offers?.targets || []).flatMap((t) => t.errors || []),
      ];
      await ctx.opsStore
        .record({
          ts: report.startedAt,
          action: 'ingest' + (mode ? ':' + mode : ''),
          origin: request.headers.get('X-Ops-Origin') === 'ops' ? 'ops' : 'cron',
          store: store || null,
          stores: store ? 1 : Object.keys(ctx.registry).length,
          ok:
            bt.failed === 0 &&
            !(ot && ot.failed > 0) &&
            navigation?.failClosed !== true,
          detected: bt.detected,
          new: bt.new,
          deduped: bt.deduped,
          failed: bt.failed,
          offers: ot ? ot.stored : null,
          elapsed_ms: Date.now() - t0,
          error:
            errors[0] ||
            (navigation?.failClosed
              ? `Navigation trust circuit open: ambiguity=${navigation.ambiguityRate}, disagreement=${navigation.disagreementRate}`
              : null),
          detail: navigation ? { navigation } : null,
        })
        .catch((err) => {
          console.error('brochure-engine ingest audit write failed', store || 'all', errors[0] || '', '|', err?.message || String(err));
        });
    }
    return json(report);
  }

  // Guarded vision-enrichment drain (offers/enrich.js): one PACED batch of
  // debris-offer name extraction. The daily cron dispatches a few of these
  // children sequentially (scheduler.runEnrichDrain), each with its own fresh
  // subrequest budget; callable manually for backfill. Names only — the price
  // path is unreachable from here by construction.
  if (path === '/enrich' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.enrichStore) return json({ error: 'Enrichment unavailable (no store).' }, 503);
    // One crop fetch + Vision + possible OCR = at most three subrequests per
    // offer. Cap at 16 so fallback-heavy Vision First stays within the Worker budget.
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 15, 16));
    const queueOfferIds = url.searchParams.has('ids')
      ? [...new Set(url.searchParams.get('ids').split(',').map((id) => id.trim()).filter(Boolean))].slice(0, 16)
      : null;
    // Scope (pipeline milestone): 'all' = every current offer with a crop
    // (full-catalog vision coverage, the default per the evaluation plan);
    // 'debris' = the original deriveNames-defeated subset only.
    const scope = url.searchParams.get('scope') === 'debris' ? 'debris' : 'all';
    // Runtime-only extraction switch. The default is Vision First; operators
    // can set EXTRACTION_STRATEGY on the Worker or override one guarded drain
    // with ?strategy=vision-first|ocr-first|vision-only|ocr-only.
    const strategy = url.searchParams.get('strategy') || ctx.extractionStrategy;
    const identityNormalizationMode = url.searchParams.get('identityMode') || ctx.identityNormalizationMode;
    // Vision Model Selection Policy (offers/visionModel.js). EVERY drain — the
    // enrich cron, the ops Vision Drain, and the background Vision job — reaches
    // Mistral through this one route, so reading the operator's selection here
    // covers all of them and there is no second place to keep in sync.
    //
    // INERT UNTIL ARMED: with no stored selection we pass no `model` key at all,
    // so drainEnrichment's own `model = DEFAULT_MODEL` default applies and this
    // route behaves exactly as it did before the selector existed. Only an
    // explicit operator choice overrides it. Deliberate — the selector ships
    // AHEAD of the frozen extraction baseline, and defaulting to Medium here
    // would silently move production onto a model/prompt pairing nobody has
    // measured. A read failure is inert too, by construction.
    const visionModel = await readVisionModelSetting(ctx.objectStore);
    const activePool = visionModel.armed && visionModel.tier === 'small' ? 'small' : 'medium';
    const keyChain = createPoolChain(ctx, activePool, await mistralUsageSnapshot(ctx));
    if (!keyChain.hasKeys()) {
      return json({ error: `Enrichment unavailable (no ${activePool} model key).` }, 503);
    }
    const t0 = Date.now();
    const report = await drainEnrichment(
      {
        enrichStore: ctx.enrichStore,
        verificationHistoryStore: ctx.visionVerificationHistoryStore,
        keyChain,
      },
      {
        limit,
        currentOn: todayISO(),
        scope,
        queueOfferIds,
        strategy,
        identityNormalizationMode,
        ...(visionModel.armed ? { model: visionModel.model } : {}),
      },
    );
    // Which model produced this batch, on the report itself: the per-offer rows
    // already carry it, but the console reads the report. This is the model that
    // ACTUALLY ran — while inert that is enrich.js's DEFAULT_MODEL, not the tier
    // the selector happens to be proposing.
    const activeVisionModel = visionModel.armed ? visionModel.model : DEFAULT_MODEL;
    report.visionModel = {
      tier: visionModel.armed ? visionModel.tier : null,
      model: activeVisionModel,
      budget: visionModel.armed ? visionModel.budget : false,
      armed: visionModel.armed,
    };
    // ENRICHMENT ONLY (2026-07-20): resolution is DECOUPLED — it no longer rides
    // this child (the combined enrichment + resolution CPU tripped the per-
    // invocation limit under load). Each cron coordinator (index.js) now runs one
    // drainResolution pass after its enrich children finish; standalone /resolve
    // covers the backlog. Same drainResolution code, just a different caller.
    // The fan-out coordinator writes the aggregate success row. Persisting one
    // more success per child made ops_runs grow once per offer; child failures
    // remain valuable and are the only child events retained here.
    if (ctx.opsStore && report.failed > 0) {
      await ctx.opsStore
        .record({
          ts: report.startedAt,
          action: 'enrich',
          origin: request.headers.get('X-Ops-Origin') === 'ops' ? 'ops' : 'cron',
          ok: report.failed === 0,
          failed: report.failed,
          elapsed_ms: Date.now() - t0,
          error: report.errors[0] || null,
          detail: {
            scanned: report.scanned,
            enriched: report.enriched,
            declined: report.declined,
            pruned: report.pruned,
            // Audited per run so a quality regression can always be traced back
            // to the model that was active when the rows were written.
            model: activeVisionModel,
            budgetMode: visionModel.armed && visionModel.budget,
            keyUsage: report.keyUsage,
            providerLimit: report.providerLimit,
            providerError: report.providerError,
            resolved: report.resolution
              ? {
                  scanned: report.resolution.scanned,
                  attached: report.resolution.attached,
                  reviewed: report.resolution.reviewed,
                  created: report.resolution.created,
                  deferred: report.resolution.deferred,
                }
              : null,
          },
        })
        .catch(() => {});
    }
    await rememberKeyUsage(ctx, report.keyUsage);
    return json(report);
  }

  // S5.7 · AUTO recovery drain (VISION-PIPELINE.md C-8). Machine-guarded like
  // every other drain, and PAID WORK is inert by default: the execution policy
  // resolves to Manual/disarmed unless an operator armed it. Free as-is
  // non-grocery reconciliation may still close stale rows without a provider
  // call.
  //
  // NOT WIRED TO A CRON, deliberately. This is left as an operator decision
  // rather than piled onto the enrich cron, whose per-invocation CPU and
  // subrequest budget has been exhausted before (drainResolution, 2026-07-20) —
  // adding a paid drain to that child is how you rediscover that limit. Manual
  // dispatch and "Run Auto now" in the Operations Center both work without it.
  if (path === '/vision-verification' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.visionVerificationStore || !ctx.enrichStore) {
      return json({ error: 'Vision verification unavailable (no store).' }, 503);
    }
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 15, 16));
    const offerIds = url.searchParams.has('ids')
      ? [...new Set(url.searchParams.get('ids').split(',').map((id) => id.trim()).filter(Boolean))].slice(0, 16)
      : null;
    const visionModel = await readVisionModelSetting(ctx.objectStore);
    const activePool = visionModel.armed && visionModel.tier === 'small' ? 'small' : 'medium';
    const keyChain = createPoolChain(ctx, activePool, await mistralUsageSnapshot(ctx));
    if (!keyChain.hasKeys()) {
      return json({ error: `Vision verification unavailable (no ${activePool} model key).` }, 503);
    }
    const t0 = Date.now();
    const report = await drainVisionVerification(
      {
        verificationStore: ctx.visionVerificationStore,
        verificationHistoryStore: ctx.visionVerificationHistoryStore,
        enrichStore: ctx.enrichStore,
        keyChain,
      },
      {
        limit,
        offerIds,
        currentOn: todayISO(),
        identityNormalizationMode: ctx.identityNormalizationMode,
        ...(visionModel.armed ? { model: visionModel.model } : {}),
      },
    );
    report.visionModel = {
      tier: visionModel.armed ? visionModel.tier : null,
      model: visionModel.armed ? visionModel.model : DEFAULT_MODEL,
      budget: visionModel.armed ? visionModel.budget : false,
      armed: visionModel.armed,
    };
    if (ctx.opsStore && report.failed > 0) {
      await ctx.opsStore.record({
        ts: report.startedAt,
        action: 'vision-verification',
        origin: request.headers.get('X-Ops-Origin') === 'ops' ? 'ops' : 'cron',
        ok: report.failed === 0,
        failed: report.failed,
        elapsed_ms: Date.now() - t0,
        error: report.errors?.[0] || null,
        detail: {
          scanned: report.scanned,
          attempted: report.attempted,
          verified: report.verified,
          unmatched: report.unmatched,
          keyUsage: report.keyUsage,
          providerLimit: report.providerLimit,
          providerError: report.providerError,
        },
      }).catch(() => {});
    }
    await rememberKeyUsage(ctx, report.keyUsage);
    return json(report);
  }

  if (path === '/recovery-drain' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.recoveryQueue || !ctx.recoveryRegistry) {
      return json({ error: 'Recovery Queue unavailable.' }, 503);
    }
    // Free first pass: named/priced non-grocery is accepted from retailer data
    // and must never consume a Medium call. This also drains stale v1 verdicts
    // in bounded chunks after a deploy.
    const reconciledAsIs = await ctx.enrichStore
      ?.reconcileNonGroceryAcceptance({ currentOn: todayISO(), limit: 500 })
      .catch(() => ({ available: false, scanned: 0, resolved: 0 }));
    // Same zero-cost principle, different rule: a price that states its own
    // denominator ("PER KG") never needed a model call either (gate v3).
    const reconciledBasis = await ctx.enrichStore
      ?.reconcilePriceBasisAcceptance({ currentOn: todayISO(), limit: 500 })
      .catch(() => ({ available: false, scanned: 0, resolved: 0 }));
    const policy = await readRecoveryPolicy(ctx.objectStore, { registry: ctx.recoveryRegistry });
    // Resolved PER PROCESSOR from the credential each descriptor declares, and
    // a processor declaring none gets none. Built once for the run, it would
    // hand every processor the first one's keys; defaulted to the vision chain,
    // it would hand a provider-less rung (the human one) a live API key.
    const usage = await mistralUsageSnapshot(ctx);
    const chains = {
      ocr: () => createPoolChain(ctx, 'ocr', usage),
      'vision-small': () => createPoolChain(ctx, 'small', usage),
      vision: () => createPoolChain(ctx, 'medium', usage),
    };
    const report = await drainRecovery(
      {
        queue: ctx.recoveryQueue,
        registry: ctx.recoveryRegistry,
        enrichStore: ctx.enrichStore,
        policy,
        contextFor: (processor) => ({
          keyChain: processor.credential ? (chains[processor.credential]?.() ?? null) : null,
          identityNormalizationMode: ctx.identityNormalizationMode,
        }),
      },
      { currentOn: todayISO() },
    );
    report.reconciledAsIs = reconciledAsIs || { available: false, scanned: 0, resolved: 0 };
    report.reconciledPriceBasis = reconciledBasis || { available: false, scanned: 0, resolved: 0 };
    if (ctx.opsStore && !report.skipped) {
      await ctx.opsStore.record({
        ts: report.startedAt,
        action: 'recovery-drain',
        origin: 'cron',
        ok: true,
        failed: report.runs.reduce((n, r) => n + (r.failed || 0), 0),
        elapsed_ms: Date.parse(report.finishedAt) - Date.parse(report.startedAt),
        detail: {
          processors: [...policy.processors],
          recovered: report.runs.reduce((n, r) => n + (r.recovered || 0), 0),
        },
      }).catch(() => {});
    }
    return json(report);
  }

  // Vision price fallback (offers/priceFallback.js): drain the queue of source
  // records that arrived without a usable price, reading each crop with
  // Ministral 3 14B from its OWN key pool until two consecutive readings agree,
  // then checking the candidate against D4D's description. Cron-driven (index.js
  // one-minute tick, parallel lanes on disjoint shards); inert until a model
  // and a key exist.
  if (path === '/price-fallback' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.offerStore?.listPricePending) return json({ error: 'Offer store unavailable.' }, 503);
    const cfg = ctx.priceFallback || {};
    // The drain leaves `reserve` requests per key per minute to Stage-1 Vision
    // and verification, which share these keys (one shared pool).
    const keyChain = createPoolChain(ctx, 'ministral14', await mistralUsageSnapshot(ctx), {
      reserve: cfg.reserve || 0,
    });
    if (!cfg.model || !keyChain.hasKeys()) {
      return json({ skipped: true, reason: !cfg.model ? 'no_model' : 'no_ministral14_key' });
    }
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 10, 25));
    // Optional parallel-drain shard (?shard=k&shards=n): concurrent callers
    // take disjoint items. Omitted = the whole queue, as before.
    const shards = Math.max(1, Math.min(Math.floor(Number(url.searchParams.get('shards'))) || 1, 16));
    const shard = Math.max(0, Math.min(Math.floor(Number(url.searchParams.get('shard'))) || 0, shards - 1));
    // Optional ?deadlineMs=: start no new item after this long (minute-tick lanes).
    const deadlineMs = Math.max(0, Math.min(Math.floor(Number(url.searchParams.get('deadlineMs'))) || 0, 600000)) || null;
    const report = await drainPriceFallback(
      { offerStore: ctx.offerStore, keyChain },
      {
        model: cfg.model,
        currentOn: todayISO(),
        limit,
        shard,
        shards,
        maxReadings: cfg.maxReadings,
        temperature: cfg.temperature,
        deadlineMs,
      },
    );
    // Every reading yields everything it can (user directive 2026-09-24): the
    // agreeing reading behind each accepted price is a full extraction (same
    // prompt and model as Stage 1), so it is committed through the normal
    // Stage-1 path — validation, one-reading publish, Stage-2 re-check queue —
    // with NO second Vision call. Best-effort: prices never depend on it.
    const observations = report.observations || {};
    const acceptedIds = Object.keys(observations);
    if (acceptedIds.length && ctx.enrichStore?.saveVisionOutcome) {
      try {
        const enrichment = await drainEnrichment(
          {
            enrichStore: ctx.enrichStore,
            verificationHistoryStore: ctx.visionVerificationHistoryStore,
            keyChain,
          },
          {
            limit: acceptedIds.length,
            currentOn: todayISO(),
            queueOfferIds: acceptedIds,
            observations,
            strategy: ctx.extractionStrategy,
            identityNormalizationMode: ctx.identityNormalizationMode,
            model: cfg.model,
          },
        );
        report.enrichment = {
          scanned: enrichment.scanned,
          enriched: enrichment.enriched,
          stored: enrichment.stored,
          failed: enrichment.failed,
        };
      } catch (err) {
        report.enrichment = { error: String(err?.message || err).slice(0, 160) };
      }
    }
    if (report.accepted) await markBrowseChanged(ctx); // new offers reshape the market floor
    if (ctx.opsStore) {
      await ctx.opsStore.record({
        ts: report.startedAt,
        action: 'price-fallback',
        origin: 'cron',
        ok: !report.stopped,
        failed: report.errors.length,
        elapsed_ms: Date.parse(report.finishedAt) - Date.parse(report.startedAt),
        error: report.errors[0] || null,
        detail: {
          model: report.model,
          scanned: report.scanned,
          accepted: report.accepted,
          rejected: report.rejected,
          superseded: report.superseded,
          deferred: report.deferred,
          readings: report.readings,
          reasons: report.reasons,
          stopped: report.stopped || null,
          yielded: report.yielded || null,
          keyUsage: report.keyUsage,
        },
      }).catch(() => {});
    }
    await rememberKeyUsage(ctx, report.keyUsage);
    return json(report);
  }

  // Guarded asynchronous OCR escalation. This route never calls Vision and
  // returns a successful unavailable report when no OCR credential is present,
  // leaving all rejected offers durably marked ocr_pending.
  if (path === '/ocr-enrich' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.enrichStore) return json({ error: 'OCR enrichment store unavailable.' }, 503);
    if (ctx.ocrFallbackEnabled === false) {
      return json({
        skipped: true,
        reason: 'ocr_disabled',
        pending: await ctx.enrichStore.countPendingOcr(todayISO()),
      });
    }
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 5, 10));
    const identityNormalizationMode = url.searchParams.get('identityMode') || ctx.identityNormalizationMode;
    const keyChain = createPoolChain(ctx, 'ocr', await mistralUsageSnapshot(ctx));
    const report = await drainOcrEnrichment(
      {
        enrichStore: ctx.enrichStore,
        keyChain,
      },
      { limit, currentOn: todayISO(), identityNormalizationMode },
    );
    if (ctx.opsStore && report.failed > 0) {
      await ctx.opsStore.record({
        ts: report.startedAt,
        action: 'ocr-enrich',
        origin: 'cron',
        ok: report.failed === 0,
        failed: report.failed,
        elapsed_ms: Date.parse(report.finishedAt) - Date.parse(report.startedAt),
        error: report.errors?.[0] || null,
        detail: {
          scanned: report.scanned,
          completed: report.completed,
          remaining: report.remaining ?? report.pending,
          unavailable: report.unavailable || false,
          keyUsage: report.keyUsage,
          providerLimit: report.providerLimit,
          providerError: report.providerError,
        },
      }).catch(() => {});
    }
    await rememberKeyUsage(ctx, report.keyUsage);
    return json(report);
  }

  // Guarded registry-resolution drain (registry/drain.js): resolve the
  // backlog of stored-but-unresolved enrichments WITHOUT any vision calls —
  // D1-only, so large limits are safe. The backfill path after upload-shadow /
  // backfill-enrich populate offer_enrichments.
  if (path === '/resolve' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.registryStore || !ctx.enrichStore) {
      return json({ error: 'Registry unavailable.' }, 503);
    }
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 200, 500));
    const t0 = Date.now();
    const report = await drainResolution(
      { enrichStore: ctx.enrichStore, registryStore: ctx.registryStore },
      { limit, currentOn: todayISO() },
    );
    if (ctx.opsStore && report.errors.length > 0) {
      await ctx.opsStore
        .record({
          ts: report.startedAt,
          action: 'resolve',
          origin: request.headers.get('X-Ops-Origin') === 'ops' ? 'ops' : 'cron',
          ok: report.errors.length === 0,
          failed: report.errors.length,
          elapsed_ms: Date.now() - t0,
          error: report.errors[0] || null,
          detail: {
            scanned: report.scanned,
            attached: report.attached,
            reviewed: report.reviewed,
            created: report.created,
            deferred: report.deferred,
            verdicts: report.verdicts,
          },
        })
        .catch(() => {});
    }
    return json(report);
  }

  // Registry §8 standing metrics — a dashboard read, never an investigation
  // (IDENTITY-V2 §3.1 rationale). Public read-only aggregates.
  if (path === '/registry/stats' && request.method === 'GET') {
    if (!ctx.registryStore) return json({ error: 'Registry unavailable.' }, 503);
    const stats = await ctx.registryStore.stats();
    const verdicts = ctx.enrichStore
      ? await ctx.enrichStore.verdictCounts().catch(() => ({}))
      : {};
    return json(
      { ...stats, verdicts },
      200,
      { 'Cache-Control': 'public, max-age=60' },
    );
  }

  // Guarded registry maintenance (registry/lifecycle.js): §5.1 dormancy sweep,
  // §5.4 conservative consolidation, dangling-sighting healing — the manual
  // twin of the weekly cron duty (index.js). D1-only.
  if (path === '/registry/maintain' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.registryStore) return json({ error: 'Registry unavailable.' }, 503);
    return json(await runMaintenance(ctx, { today: todayISO() }));
  }

  // The §5.4/§6 review surface — the human side of the split asymmetry (merge
  // automated, split human-gated). GET lists what needs eyes: flagged products
  // (size/brand conflicts, split suspicion) and a sample of review-band
  // sightings with their flyer crops for adjudication. Guarded: operator data.
  if (path === '/registry/review' && request.method === 'GET') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.registryStore) return json({ error: 'Registry unavailable.' }, 503);
    const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 200));
    const [flagged, sightings, pending] = await Promise.all([
      ctx.registryStore.listFlagged(limit),
      ctx.registryStore.listReviewSightings(limit),
      ctx.enrichStore?.listPendingReviews
        ? ctx.enrichStore.listPendingReviews(limit)
        : Promise.resolve([]),
    ]);
    // Keep the public operator contract unchanged: pending decisions and
    // historical review-band sightings share the existing reviewSightings
    // collection. `review_state`/`trusted` are additive diagnostics.
    return json({ flagged, reviewSightings: [...pending, ...sightings].slice(0, limit) });
  }

  // Review actions (guarded): the bounded human loop the design accepts
  // (REGISTRY-DESIGN §9 trade-off 3).
  //   clear_flag — the suspicion was benign; the product resumes learning.
  //   reassign   — move ONE sighting to the right product (band `review`:
  //                attached, never teaching — a human fix must not poison a
  //                profile either).
  //   split      — the split repair: re-mint a NEW product from the sighting's
  //                own enrichment read and move the sighting onto it.
  if (path === '/registry/review' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!ctx.registryStore) return json({ error: 'Registry unavailable.' }, 503);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Body must be JSON.' }, 400);
    }
    const report = await applyReviewAction(ctx, body || {});
    return json(report, report.error ? 400 : 200);
  }

  // Guarded retention run (see retention.js) — the cron coordinator calls
  // pruneStoredBytes directly; this route exists for manual/backfill runs.
  if (path === '/prune' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    return json(await pruneStoredBytes(ctx));
  }

  if (path === '/compress-storage' && request.method === 'POST') {
    if (!ctx.ingestSecret || request.headers.get('X-Ingest-Secret') !== ctx.ingestSecret) {
      return json({ error: 'Forbidden' }, 403);
    }
    const body = await request.json().catch(() => null);
    if (!ctx.storageBucket || !Array.isArray(body?.keys) || body.keys.length > 200) {
      return json({ error: 'Expected at most 200 archive keys' }, 400);
    }
    try { return json(await compressStoredObjects(ctx.storageBucket, body.keys)); }
    catch (error) { return json({ error: error.message }, 400); }
  }

  return json({ error: 'Not found' }, 404);
}

const todayISO = () => marketDate();
