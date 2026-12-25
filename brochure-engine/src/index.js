import { marketDate } from './marketDate.js';
// index.js — Cloudflare Worker entry point for the Brochure Engine.
//
// Wires the provider registry and the storage backends into the Core. To add a
// PDF-index store later, import its provider and add one registry line — nothing
// else changes (the collector, pipeline and Core are store-agnostic).
//
// Bindings (wrangler.toml):
//   DB           D1 database    -> MetadataStore (index + history + dedupe)
//   BROCHURES    R2 bucket      -> ObjectStore (preferred, if bound)
//   BROCHURES_KV KV namespace   -> ObjectStore (fallback when R2 is unavailable)
//   SELF         Service binding (this Worker) -> cron fan-out (Architecture C)
//   INGEST_SECRET  Worker secret guarding POST /ingest
//
// Storage lives behind narrow interfaces (§5), so which object backend is bound
// is invisible to everything above it.

import { handleRequest, markBrowseChanged } from './engine.js';
import { enqueueBackground, consumeBackground } from './backgroundContinuation.js';
import { handleOps } from './ops/console.js';
import { CRONS, CRON_TRIGGERS } from './crons.js';
import { handleIdentityBuilderDebug } from './offers/identityDebug.js';
import { handleArabicBuilderDebug } from './offers/arabicBuilderDebug.js';
import { handleRegistryCandidateDebug } from './registry/debug.js';
import {
  runFanOut,
  PIPELINE_FANOUT_LANES,
  createServiceBindingDispatcher,
  runEnrichDrain,
  runDrainLanes,
  createEnrichDispatcher,
  CPU_SAFE_BACKGROUND_DRAIN,
  isDailyEmptyResolutionTick,
  runVisionVerificationDrain,
  createVisionVerificationDispatcher,
  createResolutionDispatcher,
  createOcrEnrichDispatcher,
  createPriceFallbackDispatcher,
  priceFallbackLanes,
  PRICE_FALLBACK_LANE_DEADLINE_MS,
  HEARTBEAT_LEASE_MS,
  startLeaseHeartbeat,
} from './scheduler.js';
import { isD4dRegion } from './collectors/d4dResumable.js';
import { createD1MetadataStore } from './storage/metadataStore.js';
import {
  createR2ObjectStore,
  createKvObjectStore,
  createTieredObjectStore,
} from './storage/objectStore.js';
import { createD1CollectionStore } from './storage/collectionStore.js';
import { createD1HistoryStore } from './storage/historyStore.js';
import { createOfferArchive } from './storage/offerArchive.js';
import { createD1OfferStore } from './storage/offerStore.js';
import { createD1BrowseStore } from './storage/browseStore.js';
import { createD1WatchStore } from './storage/watchStore.js';
import { createD1WatchListingStore } from './storage/watchListingStore.js';
import { createD1WatchRunStore } from './storage/watchRunStore.js';
import { createD1OpsStore } from './storage/opsStore.js';
import { createD1EnrichStore } from './storage/enrichStore.js';
import { createD1VisionVerificationStore } from './storage/visionVerificationStore.js';
import { createR2VisionVerificationHistoryStore } from './storage/visionVerificationHistoryStore.js';
import { createRecoveryQueue } from './storage/recoveryQueue.js';
import { recoveryRegistry } from './recovery/processors/index.js';
import { createD1VisionJobStore } from './storage/visionJobStore.js';
import { createD1RegistryStore } from './storage/registryStore.js';
import { createMinimartStore } from './storage/minimartStore.js';
import { runMinimartTick, createSnapAsker, readerCutoffs } from './minimarts.js';
import { readClaudeAccount } from './readerAccount.js';
import { builtArabicNamesEnabled } from './lexicon/arabicRollout.js';
import { createNtfyNotifier, ntfyPushDisabled } from './monitor.js';
import { createD1PriceAlertStore, createEnrichmentFeed } from './priceAlert/store.js';
import { createSelfDispatcher, minuteTick as priceAlertMinuteTick } from './priceAlert/schedule.js';
import { runMaintenance } from './registry/lifecycle.js';
import { createPipeline } from './pipeline.js';
import { isTapboxRecheckTick, runTapboxRecheck } from './tapboxRecheck.js';
import { isStaleRecheckTick, runStaleRecheck } from './staleRecheck.js';
import { isBrandLinkTick, runBrandLinks } from './brandLinks.js';
import { isRefileTick, runRefile } from './refile.js';
import { createServiceBindingSearchClient } from './searchClient.js';
import { createD4dOffersSource } from './offers/d4dOffers.js';
import { isD1RetentionTick, pruneStoredBytes } from './retention.js';
import { isDigestTick, runDailyDigest } from './ops/digest.js';
import { isBackupStartTick, runBackupStep, startBackup } from './backup.js';
import { othaimProvider } from './providers/othaim.js';
import { hyperpandaProvider } from './providers/hyperpanda.js';
import { carrefourProvider } from './providers/carrefour.js';
import { luluProvider } from './providers/lulu.js';
import { danubeProvider } from './providers/danube.js';
import { tamimiProvider } from './providers/tamimi.js';
import { nestoProvider } from './providers/nesto.js';
import { vivaProvider } from './providers/viva.js';
import { useOwnAssetStore } from './ownAssets.js';
import { d4dStoreProviders } from './providers/d4dStores.js';
import { buildMistralPools, createKeyChain, isTerminalMistralLimit, MISTRAL_POOL_DEFINITIONS } from './offers/mistralKeys.js';
import { PRICE_FALLBACK_DEFAULTS } from './offers/priceFallback.js';
import { visionReaderGate } from './offers/visionReader.js';
import { readRejudgeSweepState, runRejudgeSweep } from './offers/visionVerification.js';
import { BUSINESS_ACCEPTANCE_VERSION } from './offers/businessAcceptance.js';
import { latestRiyadhSlot } from './watchPlan.js';

// M1: Othaim via the official PdfIndexCollector. The other stores via the
// reusable AggregatorCollector (D4D adapter) with an official-offers-page
// fallback; d4dStoreProviders carries the Coverage Expansion stores (one
// config line each). Adding a store = one import + one line; the Core,
// collectors, adapter, pipeline and storage never change.
const registry = Object.fromEntries(
  [
    othaimProvider,
    hyperpandaProvider,
    carrefourProvider,
    luluProvider,
    danubeProvider,
    tamimiProvider,
    nestoProvider,
    ...d4dStoreProviders,
    // A website flyer read on the PC (2026-12-04): src/pcFlyer.js.
    vivaProvider,
  ].map((p) => [p.id, p]),
);

// The weekly D1 export's audit row (`cron:backup`): one when a set finishes,
// one when a step throws. A failing export retries every minute, so a repeat
// of the same failure inside six hours is not written again.
const BACKUP_FAILURE_REPEAT_MS = 6 * 60 * 60 * 1000;
export async function recordBackupRun(context, step, err = null, { now = new Date() } = {}) {
  if (!context?.opsStore) return false;
  if (err) {
    const error = String(err?.message || err).slice(0, 300);
    const [last] = (await context.opsStore.list({ origin: 'cron', action: 'cron:backup', limit: 1 }).catch(() => []))
      .filter((row) => row.action === 'cron:backup');
    if (last && !last.ok && last.error === error
        && now.getTime() - Date.parse(last.ts) < BACKUP_FAILURE_REPEAT_MS) return false;
    await context.opsStore.record({
      ts: now.toISOString(), action: 'cron:backup', origin: 'cron', ok: false, failed: 1, error,
    });
    return true;
  }
  const started = Date.parse(step.startedAt || '');
  const finished = Date.parse(step.finishedAt || '') || now.getTime();
  await context.opsStore.record({
    ts: new Date(finished).toISOString(),
    action: 'cron:backup',
    origin: 'cron',
    ok: true,
    elapsed_ms: Number.isFinite(started) ? Math.max(0, finished - started) : null,
    detail: {
      id: step.id, rows: step.rows, tables: step.tables,
      rotated: step.rotated || [], startedAt: step.startedAt || null,
    },
  });
  return true;
}

// --- Background Manual Vision (continuous cron-driven drain) --------------------
// The one-minute tick drains an operator-started job to empty. Every SELF child
// handles one crop/model/commit unit (CPU_SAFE_BACKGROUND_DRAIN), preventing
// fifteen CPU-heavy base64/normalization operations from sharing one limit.
// Single-writer lease held while a fire is draining. It MUST exceed a fire's
// worst-case wall time, else it expires mid-drain and a second fire could write
// concurrently. Keep it comfortably above the configured child ceiling and
// provider retry window. A normal fire RELEASES the lease
// on completion (the next tick continues at once); the lease only bounds a
// crashed/stalled fire (≤5-min recovery).
const VISION_LEASE_MS = 900000;
// Resolution has its own SELF invocation. It was 25 items under the Free
// plan's CPU limit; measured on Workers Paid 2026-09-30, 25 items = 89 ms CPU
// and 4.5 s wall, so 200 (~0.7 s CPU, ~1,300 of the 10,000 subrequests)
// drains the Registry backlog 8x faster per fire.
const RESOLVE_LIMIT = 200;

// Vision throughput (2026-10-08). Measured before: every Stage 1 and Stage 2
// fire read 50 offers one after another (240-660 s), 3 fires/hour each, using
// ~5% of the two keys' 60 requests/minute while 5,919 current offers sat
// unread (46% served). Now a fire reads its full 112-offer capacity in
// parallel lanes, and Stage 1 fires every 10 minutes: the 10,30,50 trigger
// plus the minute tick at 0,20,40, under ONE lease so two fires never select
// the same candidates. A lane meeting a spent minute window stops and leaves
// its offers unread for the next fire, so the shared keys pace themselves;
// the price fallback keeps its own reserve. The dispatch window ends a fire
// before the next one is due.
const STAGE_ONE_LANES = 3;
const STAGE_TWO_LANES = 2;
const STAGE_ONE_TICK_MINUTES = [0, 20, 40];
const DRAIN_DISPATCH_WINDOW_MS = 8 * 60 * 1000;

function terminalProviderFailure(drain) {
  const category = drain?.providerLimit?.category || drain?.providerError?.category || null;
  return isTerminalMistralLimit(category);
}

// Keep the CPU-heavy Registry scorer outside the cron coordinator. This is a
// sibling SELF invocation, not post-processing inside the Vision invocation.
async function runDetachedResolution(env, { tag = '' } = {}) {
  // Vision and Verification may now run concurrently; Registry remains a
  // single writer across both coordinators.
  const lease = createD1VisionJobStore(env.DB, { id: 'background-resolution' });
  await lease.ensureRunning({ scope: 'all', total: 0, origin: 'ops' });
  if (!(await lease.tryLease({ nowMs: Date.now(), leaseMs: VISION_LEASE_MS }))) {
    return { ok: true, skipped: 'resolution-already-running' };
  }
  try {
    const result = await createResolutionDispatcher({
      self: env.SELF,
      ingestSecret: env.INGEST_SECRET,
      tag,
    })(RESOLVE_LIMIT);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    await lease.update({ lease_until: null });
  }
}

// The re-judge sweep's own task (2026-10-09), on the */2 trigger: a separate
// invocation, so its R2/D1 calls never share the minute tick's six
// connections with the price lanes, a watch round or a Stage 1/2 coordinator.
// Measured inline in the Stage 2 coordinator first: ~3 s a row, so one
// 200-row page held the coordinator 9.5 minutes. Here a fire works at most
// REJUDGE_SWEEP_DEADLINE_MS, REJUDGE_SWEEP_CONCURRENCY rows at once, under its
// own lease, and every page is audited (cron:vision-rejudge). It stands aside
// for a watch round's first half-hour (monitoring first), the retention
// minute and a brochure resume. Once the rule version is done, a warm isolate
// costs nothing and a cold one one R2 read.
const REJUDGE_SWEEP_DEADLINE_MS = 90 * 1000;
const REJUDGE_SWEEP_CONCURRENCY = 4;
const REJUDGE_SWEEP_LEASE_MS = 3 * 60 * 1000;
const WATCH_ROUND_QUIET_MS = 30 * 60 * 1000;
let rejudgeSweepDoneVersion = null;

async function runRejudgeSweepTick(env, { scheduledTime = Date.now() } = {}) {
  if (rejudgeSweepDoneVersion === BUSINESS_ACCEPTANCE_VERSION) return;
  if (isD1RetentionTick(scheduledTime)) return;
  if (scheduledTime - latestRiyadhSlot(scheduledTime).scheduledMs < WATCH_ROUND_QUIET_MS) return;
  const context = buildContext(env);
  const state = await readRejudgeSweepState(context.objectStore);
  if (state?.version === BUSINESS_ACCEPTANCE_VERSION && state.done) {
    rejudgeSweepDoneVersion = BUSINESS_ACCEPTANCE_VERSION;
    return;
  }
  if ((await context.collectionStore.listPending(1)).length) return;
  const lease = createD1VisionJobStore(env.DB, { id: 'rejudge-sweep' });
  await lease.ensureRunning({ scope: 'all', origin: 'cron' });
  if (!(await lease.tryLease({ nowMs: Date.now(), leaseMs: REJUDGE_SWEEP_LEASE_MS }))) return;
  const startedAt = new Date();
  try {
    const sweep = await runRejudgeSweep({
      verificationStore: context.visionVerificationStore,
      verificationHistoryStore: context.visionVerificationHistoryStore,
      enrichStore: context.enrichStore,
    }, {
      objectStore: context.objectStore,
      currentOn: marketDate(startedAt),
      now: startedAt,
      deadlineMs: REJUDGE_SWEEP_DEADLINE_MS,
      concurrency: REJUDGE_SWEEP_CONCURRENCY,
    }).catch((err) => ({ status: 'error', error: String(err?.message || err).slice(0, 200), errors: [] }));
    if (sweep.status === 'done' || sweep.state?.done) rejudgeSweepDoneVersion = BUSINESS_ACCEPTANCE_VERSION;
    if (sweep.status !== 'ran' && !sweep.error) return;
    const errors = sweep.errors || [];
    console.log('brochure-engine vision rejudge sweep', JSON.stringify({
      status: sweep.status, scanned: sweep.scanned, published: sweep.published,
      errors: errors.length, cursor: sweep.state?.cursor, done: sweep.state?.done,
    }));
    await context.opsStore.record({
      ts: startedAt.toISOString(),
      action: 'cron:vision-rejudge',
      origin: 'cron',
      ok: !sweep.error && !errors.length,
      offers: sweep.published ?? 0,
      failed: errors.length + (sweep.error ? 1 : 0),
      elapsed_ms: Date.now() - startedAt.getTime(),
      error: sweep.error || errors[0] || null,
      detail: {
        scanned: sweep.scanned, passing: sweep.passing, published: sweep.published,
        skipped: sweep.skipped, staleClaims: sweep.staleClaims, cutShort: sweep.cutShort,
        samples: sweep.samples, state: sweep.state,
      },
    }).catch(() => {});
  } finally {
    await lease.update({ lease_until: null }).catch(() => {});
  }
}

// Mini marts (minimarts.js) on the */2 tick: the shops that are due (every
// 2 h) are checked, then queued snaps are prepared for the PC reader (while it
// is on) or read by Mistral until the deadline. One D1
// lease, so overlapping fires never read the same snap twice. The reader
// leaves MINIMART_KEY_RESERVE requests per key per minute for everyone else
// on the shared Mistral keys. A quiet fire (nothing due, nothing queued)
// costs two D1 reads and records nothing.
const MINIMART_DEADLINE_MS = 80 * 1000;
const MINIMART_LEASE_MS = 4 * 60 * 1000;
const MINIMART_KEY_RESERVE = 2;

async function runMinimartsTick(env, { scheduledTime = Date.now() } = {}) {
  const context = buildContext(env);
  const store = context.minimartStore;
  if (!store) return;
  const nowIso = new Date(scheduledTime).toISOString();
  const due = await store.dueShops(nowIso, 1);
  const queued = await store.pendingSnaps(1, { reread: true });
  // The ops Claude account switch off (readerAccount.js): the PC reader is off now.
  const readerOff = (await readClaudeAccount(context.objectStore)).account === 'off';
  // Prepared snaps the PC reader left (or it is off): Mistral's.
  const late = due.length || queued.length ? [] : await store.lateSnaps({ ...readerCutoffs(new Date(scheduledTime), { off: readerOff }), limit: 1 });
  if (!due.length && !queued.length && !late.length) return;
  const lease = createD1VisionJobStore(env.DB, { id: 'minimarts' });
  await lease.ensureRunning({ scope: 'all', origin: 'cron' });
  if (!(await lease.tryLease({ nowMs: Date.now(), leaseMs: MINIMART_LEASE_MS }))) return;
  const startedAt = new Date();
  try {
    const pool = context.mistralPools.ministral14;
    const ask = pool.some((slot) => slot.key)
      ? createSnapAsker({
        keyChain: createKeyChain(pool, { label: 'mistral-minimarts', balance: true, reserve: MINIMART_KEY_RESERVE }),
        model: MISTRAL_POOL_DEFINITIONS.ministral14.model,
      })
      : null;
    const report = await runMinimartTick({
      store,
      bucket: env.BROCHURES || null,
      media: env.MEDIA || null,
      ask,
      deadlineMs: MINIMART_DEADLINE_MS,
      readerOff,
    }).catch((err) => ({ checked: [], read: 0, offers: 0, failed: 1, errors: [String(err?.message || err).slice(0, 200)] }));
    console.log('brochure-engine minimarts', JSON.stringify(report));
    await context.opsStore.record({
      ts: startedAt.toISOString(),
      action: 'cron:minimarts',
      origin: 'cron',
      ok: !report.errors?.length,
      offers: report.offers ?? 0,
      failed: report.failed ?? 0,
      elapsed_ms: Date.now() - startedAt.getTime(),
      error: report.errors?.[0] || null,
      detail: report,
    }).catch(() => {});
  } finally {
    await lease.update({ lease_until: null }).catch(() => {});
  }
}

// One steady-state Stage 1 fire (the 10,30,50 trigger and the minute tick at
// STAGE_ONE_TICK_MINUTES). It yields to a running Background Vision job,
// which owns the drain and the resolution writer while it runs.
async function runSteadyStateVision(env, { scheduledTime = Date.now() } = {}) {
  const context = buildContext(env);
  // Haiku on the PC reads Stage 1 while the ops switch says Haiku and the PC
  // is asking for work (offers/visionReader.js); Mistral is the backup. This
  // fire then only runs Registry resolution for what the PC saved.
  const gate = await visionReaderGate({ objectStore: context.objectStore, db: env.DB }).catch(() => null);
  if (gate?.reader === 'haiku') {
    const te = Date.now();
    const resolution = await runDetachedResolution(env);
    await context.opsStore
      .record({
        ts: new Date(te).toISOString(),
        action: 'cron:enrich',
        origin: 'cron',
        ok: resolution.ok,
        failed: resolution.ok ? 0 : 1,
        elapsed_ms: Date.now() - te,
        error: resolution.error || null,
        detail: { reader: 'haiku', why: gate.why, resolution },
      })
      .catch(() => {});
    return;
  }
  if (!context.mistralPools.medium.some((slot) => slot.key)) return;
  const bgJob = await context.visionJobStore.get().catch(() => null);
  if (bgJob && bgJob.status === 'running') return;
  const lease = createD1VisionJobStore(env.DB, { id: 'steady-vision' });
  await lease.ensureRunning({ scope: 'all', origin: 'cron' });
  // Short lease kept alive by a heartbeat (scheduler.js startLeaseHeartbeat):
  // a fire that dies frees the drain within minutes, not 15.
  if (!(await lease.tryLease({ nowMs: Date.now(), leaseMs: HEARTBEAT_LEASE_MS }))) return;
  const heartbeat = startLeaseHeartbeat(lease);
  let released = false;
  try {
    const te = Date.now();
    const today = marketDate();
    const candidates = await context.enrichStore.listDebris({
      currentOn: today,
      limit: CPU_SAFE_BACKGROUND_DRAIN.batchSize * CPU_SAFE_BACKGROUND_DRAIN.maxBatches,
    }).catch(() => []);
    if (!candidates.length) {
      // Empty vision queue does NOT mean an empty RESOLUTION queue: a
      // data repair / re-opened verdicts can leave unresolved
      // enrichments with nothing left to enrich (2026-07-21 — the
      // brand-veto repair sat undrained because this fire returned here).
      // One daily D1-only safety pass preserves that repair path without
      // paying the current-offer join on every empty Stage 1 fire.
      if (isDailyEmptyResolutionTick(scheduledTime)) {
        await runDetachedResolution(env);
      }
      return;
    }
    const drain = await runDrainLanes(
      runEnrichDrain,
      createEnrichDispatcher({ self: env.SELF, ingestSecret: env.INGEST_SECRET }),
      {
        lanes: STAGE_ONE_LANES,
        candidateIds: candidates.map((offer) => offer.id),
        ...CPU_SAFE_BACKGROUND_DRAIN,
        deadlineMs: DRAIN_DISPATCH_WINDOW_MS,
        shouldContinue: async () => !heartbeat.lost,
      },
    );
    // Every child has answered, so the Vision lease is free: the next fire
    // may read while Registry resolution (its own single-writer lease) runs.
    await heartbeat.stop();
    await lease.update({ lease_until: null }).catch(() => {});
    released = true;
    // This fire only runs when no Background Vision job is active.
    const resolution = await runDetachedResolution(env);
    console.log(
      'brochure-engine enrich drain',
      JSON.stringify({
        pending: drain.pending,
        lanes: drain.lanes,
        batches: drain.batches,
        ok: drain.ok,
        failed: drain.failed,
        enriched: drain.enriched,
      }),
    );
    await context.opsStore
      .record({
        ts: drain.startedAt,
        action: 'cron:enrich',
        origin: 'cron',
        ok: drain.failed === 0 && resolution.ok,
        failed: drain.failed + (resolution.ok ? 0 : 1),
        elapsed_ms: Date.now() - te,
        error: drain.lines?.find((l) => !l.ok)?.error || resolution.error || null,
        detail: {
          pending: drain.pending,
          lanes: drain.lanes,
          batches: drain.batches,
          enriched: drain.enriched,
          providerLimit: drain.providerLimit,
          providerError: drain.providerError,
          resolution,
        },
      })
      .catch(() => {});
  } finally {
    await heartbeat.stop();
    if (!released) await lease.update({ lease_until: null }).catch(() => {});
  }
}

// PRICE_FALLBACK_MODEL (default: the ministral14 pool's pinned model),
// PRICE_FALLBACK_MAX_READINGS (2..10), PRICE_FALLBACK_TEMPERATURE (0..1],
// PRICE_FALLBACK_LANES (parallel children per minute tick, 0 disables, max 8),
// PRICE_FALLBACK_RESERVE (requests per key per minute the drain leaves to
// Stage-1 Vision and verification, 0..29).
function priceFallbackConfig(env) {
  const num = (v, lo, hi, dflt) => {
    const n = Number(v);
    return v != null && v !== '' && Number.isFinite(n) && n >= lo && n <= hi ? n : dflt;
  };
  return {
    model: String(env.PRICE_FALLBACK_MODEL || MISTRAL_POOL_DEFINITIONS.ministral14.model).trim(),
    maxReadings: Math.floor(num(env.PRICE_FALLBACK_MAX_READINGS, 2, 10, PRICE_FALLBACK_DEFAULTS.maxReadings)),
    temperature: num(env.PRICE_FALLBACK_TEMPERATURE, 0.01, 1, PRICE_FALLBACK_DEFAULTS.temperature),
    lanes: Math.floor(num(env.PRICE_FALLBACK_LANES, 0, 8, 3)),
    reserve: Math.floor(num(env.PRICE_FALLBACK_RESERVE, 0, 29, 6)),
  };
}

function buildContext(env) {
  const useBuiltArabicNames = builtArabicNamesEnabled(env.BUILT_ARABIC_NAMES_ENABLED);
  const r2Store = env.BROCHURES ? createR2ObjectStore(env.BROCHURES) : null;
  const kvStore = env.BROCHURES_KV ? createKvObjectStore(env.BROCHURES_KV) : null;
  const objectStore =
    r2Store && kvStore
      ? createTieredObjectStore(r2Store, kvStore)
      : r2Store || kvStore || (() => {
          throw new Error('No object store binding (BROCHURES R2 or BROCHURES_KV).');
        })();
  // Crops the engine stores itself are read from the bucket (ownAssets.js).
  useOwnAssetStore(objectStore);
  const metadataStore = createD1MetadataStore(env.DB);
  const collectionStore = createD1CollectionStore(env.DB);
  const pipeline = createPipeline({ objectStore, metadataStore });
  // Price History (Pillar 3) shares this Worker's D1 database. It is harvested
  // from the structured-offers ingest (priceHistory.js) — catalog-wide, no
  // watchlist. The CONNECTOR search client only serves Price Monitoring now.
  const historyStore = createD1HistoryStore(env.DB);
  const searchClient = env.CONNECTOR
    ? createServiceBindingSearchClient({ connector: env.CONNECTOR })
    : null;
  // Structured offers (the price-comparison substrate) share the same D1.
  const offerStore = createD1OfferStore(env.DB, {
    builtArabicNamesEnabled: useBuiltArabicNames,
  });
  const offersSource = createD4dOffersSource();
  // Browse (product discovery, BROWSE-DESIGN.md): a read-only VIEW over the
  // offers + price-history tables — no tables of its own.
  const browseStore = createD1BrowseStore(env.DB, {
    builtArabicNamesEnabled: useBuiltArabicNames,
  });
  // Price Monitoring (watches + alerts) shares the same D1 too. Push delivery
  // is optional: set the NTFY_TOPIC secret to a private ntfy.sh topic and the
  // monitor pushes each alert to the user's phone; absent, alerts are in-app.
  // NTFY_PUSH="off" turns push off while keeping the secret (2026-10-09).
  const watchStore = createD1WatchStore(env.DB);
  const watchRunStore = createD1WatchRunStore(env.DB);
  // The Value Watch listing index (watchIndex.js): one row per store listing a
  // watch has seen, with its identity verdict and last price.
  const watchListingStore = createD1WatchListingStore(env.DB);
  const pushDisabled = ntfyPushDisabled(env);
  const notifier = env.NTFY_TOPIC && !pushDisabled
    ? createNtfyNotifier({ topic: env.NTFY_TOPIC, server: env.NTFY_SERVER || 'https://ntfy.sh' })
    : null;
  // The Operations Console (ops/ subsystem): its audit store shares D1, its
  // auth uses the dedicated OPS_TOKEN secret (human operators only —
  // INGEST_SECRET stays machine-only), and its multi-store operations reuse
  // the SELF fan-out, so it needs the binding in context.
  const opsStore = createD1OpsStore(env.DB);
  // Vision enrichment (offers/enrich.js): the debris-name side-car. The store
  // shares D1; the drain runs only when the MISTRAL_API_KEY secret is set —
  // absent, the whole feature is inert (route 503s, cron skips, reads overlay
  // nothing) with zero behavior change elsewhere.
  const enrichStore = createD1EnrichStore(env.DB);
  const visionVerificationStore = createD1VisionVerificationStore(env.DB);
  const visionVerificationHistoryStore = createR2VisionVerificationHistoryStore(env.BROCHURES);
  // Legacy Recovery storage remains bound for rollback/audit compatibility,
  // but no cron or visible Operations path drains it. Stage 2 below is the
  // active replacement.
  const recoveryQueue = createRecoveryQueue(env.DB);
  // Background Manual Vision job (Vision Milestone 2 §2): one durable 'active'
  // row the 1-minute `visionDrain` cron updates each fire, so a manual drain
  // runs to empty server-side and its progress survives the browser closing.
  // Shares D1; inert until an operator starts a job.
  const visionJobStore = createD1VisionJobStore(env.DB);
  // The retired Recovery coordinator row is retained for backward-compatible
  // operator API reads. Stage 2 owns the active verification row.
  const recoveryJobStore = createD1VisionJobStore(env.DB, { id: 'recovery' });
  const visionVerificationJobStore = createD1VisionJobStore(env.DB, { id: 'verification' });
  // Product Registry (REGISTRY-DESIGN.md): products + sightings, shared D1.
  const registryStore = createD1RegistryStore(env.DB);
  // Model-scoped Mistral credentials. Dedicated bindings isolate Small, OCR,
  // and Medium quota. Legacy MISTRAL_API_KEY[_BACKUP] remain fallback aliases
  // until all dedicated secrets have been rotated into production.
  const mistralPools = buildMistralPools(env);
  const mediumKeys = mistralPools.medium.filter((slot) => slot.key);
  const smallKeys = mistralPools.small.filter((slot) => slot.key);
  const ocrKeys = mistralPools.ocr.filter((slot) => slot.key);
  return {
    // Raw D1 for the few read-only counts that have no store (ops/digest.js).
    db: env.DB || null,
    registry,
    objectStore,
    storageBucket: env.BROCHURES,
    metadataStore,
    collectionStore,
    pipeline,
    historyStore,
    offerArchive: env.DB ? createOfferArchive(env.DB) : null,
    offerStore,
    offersSource,
    browseStore,
    watchStore,
    watchRunStore,
    watchListingStore,
    notifier,
    pushDisabled,
    searchClient,
    ingestSecret: env.INGEST_SECRET,
    opsStore,
    opsToken: env.OPS_TOKEN,
    opsReadToken: env.OPS_READ_TOKEN || null, // optional: GET-only console access
    enrichStore,
    visionVerificationStore,
    visionVerificationHistoryStore,
    recoveryQueue,
    recoveryRegistry,
    visionJobStore,
    backgroundDrainQueue: env.BACKGROUND_DRAINS,
    recoveryJobStore,
    visionVerificationJobStore,
    mistralPools,
    // Compatibility fields for older local/tests/callers. Production routing
    // consumes mistralPools directly and can therefore use all three Medium
    // slots rather than truncating the pool to primary + backup.
    mistralKey: mediumKeys[0]?.key || null,
    mistralKeyBackup: mediumKeys[1]?.key || null,
    mistralSmallKey: smallKeys[0]?.key || null,
    mistralOcrKey: ocrKeys[0]?.key || null,
    mistralOcrKeyBackup: ocrKeys[1]?.key || null,
    ocrFallbackEnabled: String(env.OCR_FALLBACK_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
    // Vision price fallback (offers/priceFallback.js). Vars override the
    // measured defaults; out-of-range values fall back to them.
    priceFallback: priceFallbackConfig(env),
    // Runtime extraction policy; normalized inside offers/enrich.js. Unset or
    // invalid values safely retain the validated Vision First default.
    extractionStrategy: env.EXTRACTION_STRATEGY,
    // Identity Builder policy is independent from extraction strategy. It is
    // pure normalization and defaults to strict when this variable is absent.
    identityNormalizationMode: env.IDENTITY_NORMALIZATION_MODE,
    // Policy B navigation circuit breakers. Rates are fractions in [0,1].
    // Defaults are zero: the first ambiguous source id or corroboration
    // disagreement suppresses every hotspot-only fallback for that target,
    // while existing dual links retain their original contract.
    navigationPolicy: {
      ambiguityRateThreshold: env.NAVIGATION_AMBIGUITY_RATE_THRESHOLD,
      disagreementRateThreshold: env.NAVIGATION_DISAGREEMENT_RATE_THRESHOLD,
    },
    builtArabicNamesEnabled: useBuiltArabicNames,
    isDevelopment: env.ENVIRONMENT === 'development',
    registryStore,
    // Mini marts (minimarts.js): shops' public Snapchat stories.
    minimartStore: env.DB ? createMinimartStore(env.DB) : null,
    // Price Alert v5 (priceAlert/, PRICE-ALERT.md): its own tables, the flyer
    // pass's enrichment feed, and the optional Web Push key.
    priceAlertStore: env.DB ? createD1PriceAlertStore(env.DB) : null,
    enrichmentFeed: env.DB ? createEnrichmentFeed(env.DB) : null,
    priceAlertEnv: { VAPID_PRIVATE_JWK: env.VAPID_PRIVATE_JWK || null },
    self: env.SELF,
    crons: CRONS,
  };
}

const worker = {
  async queue(batch, env) {
    await consumeBackground(batch, env, worker.scheduled);
  },
  async fetch(request, env) {
    const ctx = buildContext(env);
    // The Operations Console — a hidden, OPS_TOKEN-guarded admin subsystem
    // mounted at /__ops (ops/console.js). Returns null for any other path.
    return (await handleIdentityBuilderDebug(request, ctx))
      ?? (await handleArabicBuilderDebug(request, ctx))
      ?? (await handleRegistryCandidateDebug(request, ctx))
      ?? (await handleOps(request, ctx))
      ?? handleRequest(request, ctx);
  },

  // Cron trigger (§6.3) — Architecture C: Self Service-Binding Fan-out.
  // On each fire the coordinator fans out to EVERY registered store CONCURRENTLY
  // via the SELF service binding (see scheduler.js). Each store is ingested in
  // its OWN child invocation (POST /ingest?store=<id>), which carries its own
  // fresh 50-subrequest budget — so all stores refresh together, in the same
  // minute, on the Workers Free plan (the coordinator itself makes only N
  // service-binding calls and touches no storage). This replaces M2's one-store-
  // per-day rotation, which spread the refresh across ~8 days — unacceptable
  // because Saudi brochures drop on a single publication day (Tue/Wed). The
  // pipeline's checksum dedupe keeps the Tue+Wed double-fire free of extra writes.
  // The fan-out mechanism is isolated behind dispatchStore() so it can be swapped
  // (e.g. for a Queue producer) without touching collectors, pipeline or storage.
  async scheduled(event, env, ctx) {
    // Resumable brochure recovery: D1 is the durable queue and each child
    // advances one D4D store for up to D4D_INVOCATION_BUDGET_MS of checkpointed
    // hops (Workers Paid — usually the whole store). At most 20 SELF calls stay
    // below the scheduled-event invocation cap; each child has its own external
    // subrequest budget. Failed/interrupted jobs remain pending automatically.
    if (event.cron === CRON_TRIGGERS.brochureResume) {
      ctx.waitUntil(
        (async () => {
          const context = buildContext(env);
          const pending = await context.collectionStore.listPending(20);
          if (!pending.length) return;
          const pendingRegistry = Object.fromEntries(
            pending
              .filter((job) => registry[job.store])
              .map((job) => [job.store, registry[job.store]]),
          );
          if (!Object.keys(pendingRegistry).length) return;
          const dispatchStore = createServiceBindingDispatcher({
            self: env.SELF,
            ingestSecret: env.INGEST_SECRET,
            mode: 'brochures',
          });
          const report = await runFanOut(pendingRegistry, dispatchStore);
          console.log(
            'brochure-engine resumable collection',
            JSON.stringify({
              dispatched: report.dispatched,
              ok: report.ok,
              failed: report.failed,
            }),
          );
        })(),
      );
      ctx.waitUntil(
        runRejudgeSweepTick(env, { scheduledTime: event.scheduledTime || Date.now() }).catch((err) => {
          console.error('brochure-engine vision rejudge sweep unavailable', err?.message || String(err));
        }),
      );
      ctx.waitUntil(
        runMinimartsTick(env, { scheduledTime: event.scheduledTime || Date.now() }).catch((err) => {
          console.error('brochure-engine minimarts unavailable', err?.message || String(err));
        }),
      );
      // Hourly tap-box re-check (tapboxRecheck.js, 2026-12-16): a current D4D
      // flyer stored before D4D marked its products is collected again as soon
      // as D4D's page has tap boxes, instead of waiting for the next 06:00 run.
      if (isTapboxRecheckTick(event.scheduledTime || Date.now())) {
        ctx.waitUntil(
          runTapboxRecheck(buildContext(env), {
            registry,
            dispatchStore: createServiceBindingDispatcher({ self: env.SELF, ingestSecret: env.INGEST_SECRET }),
          })
            .then((report) => console.log('brochure-engine tap-box re-check', JSON.stringify({
              untapped: report.untapped, checked: report.checked, dispatched: report.dispatched, failed: report.failed,
            })))
            .catch((err) => {
              console.error('brochure-engine tap-box re-check unavailable', err?.message || String(err));
            }),
        );
      }
      // Wednesday's stale-store check (staleRecheck.js, 2026-12-16): every 2
      // hours, a store the Ops Console shows STALE is ingested again.
      if (isStaleRecheckTick(event.scheduledTime || Date.now())) {
        ctx.waitUntil(
          runStaleRecheck(buildContext(env), {
            dispatchStore: createServiceBindingDispatcher({ self: env.SELF, ingestSecret: env.INGEST_SECRET }),
          })
            .then((report) => console.log('brochure-engine stale-store check', JSON.stringify({
              stale: report.stale, dispatched: report.dispatched, failed: report.failed,
            })))
            .catch((err) => {
              console.error('brochure-engine stale-store check unavailable', err?.message || String(err));
            }),
        );
      }
      // Hourly brand link (brandLinks.js, 2026-12-25): current offers whose
      // brand was misspelt, or unknown when they were read, join its page.
      if (isBrandLinkTick(event.scheduledTime || Date.now())) {
        ctx.waitUntil(
          runBrandLinks(buildContext(env), { markChanged: markBrowseChanged }).then((report) => {
            console.log('brochure-engine brand links', JSON.stringify({
              unknown: report.unknown, linked: report.linked, error: report.error,
            }));
          }),
        );
      }
      // Hourly re-filing (refile.js, 2026-12-25): a better fresh/frozen rule
      // reaches the offers already on the page, not only the next flyers.
      if (isRefileTick(event.scheduledTime || Date.now())) {
        ctx.waitUntil(
          runRefile(buildContext(env), { markChanged: markBrowseChanged }).then((report) => {
            console.log('brochure-engine re-filing', JSON.stringify({
              read: report.read, moved: report.moves.length, error: report.error,
            }));
          }),
        );
      }
      return;
    }

    // FOUR schedules share this handler (wrangler.toml [triggers]):
    //   • "* * * * *"    — shared background tick: Manual Vision when its job
    //     is running; otherwise armed Recovery, plus free non-grocery cleanup.
    //   • "10,30,50 * * * *" — the steady-state vision-enrichment drain (below).
    //   • "* * * * *" — durable Price Monitoring rounds at 07:00/19:00
    //     Riyadh, with a failed lookup retried on subsequent minute ticks.
    //   • "* * * * *" — the vision price fallback's parallel lanes.
    //   • "45 5 * * *" — Monday registry maintenance.
    //   • "0 6 * * MON,TUE,WED,THU" — the brochure/offers pipeline (fan-out ->
    //     price capture -> retention), unchanged below.
    // Shared one-minute background tick. Manual Vision has first priority while
    // its job runs. Otherwise armed Recovery drains through fresh SELF children.
    // Both paths hold their own D1 lease so cron fires cannot overlap.
    if (event.cron === CRON_TRIGGERS.minute) {
      // Price Alert v5 (priceAlert/schedule.js, PRICE-ALERT.md §8): the
      // 07:00/19:00 Riyadh rounds (durable rows, ≤3 SELF children a minute,
      // failed stores retried a minute later), index and flyer passes (≤2 SELF
      // children), and the flyer pass over offers Vision served since the
      // last tick. Each job holds its own D1 lease. Value Watch v4 no longer
      // runs: two alert systems never run side by side.
      if (!event.backgroundStage) ctx.waitUntil(
        (async () => {
          const context = buildContext(env);
          if (!context.priceAlertStore) return;
          const dispatch = createSelfDispatcher({ self: env.SELF, ingestSecret: env.INGEST_SECRET });
          const report = await priceAlertMinuteTick(context, { nowMs: event.scheduledTime || Date.now(), dispatch });
          if (report.runs || report.passes?.length || report.flyers?.due?.length || report.runError || report.flyerError) {
            console.log('brochure-engine price alerts', JSON.stringify(report));
          }
        })().catch((err) => {
          console.error('brochure-engine price alerts tick', err?.message || String(err));
        }),
      );
      // Vision price fallback: `lanes` parallel SELF children per minute, on
      // disjoint shards, matching Mistral's fixed one-minute request window.
      // Each child leaves PRICE_FALLBACK_RESERVE requests per key per minute
      // for Stage-1 Vision and verification (shared keys) and ends early when
      // its keys have spent their window. Its own waitUntil task, so it can
      // never delay the background tick below.
      if (!event.backgroundStage) ctx.waitUntil(
        (async () => {
          const context = buildContext(env);
          const cfg = context.priceFallback;
          if (!cfg.lanes || !context.mistralPools.ministral14.some((slot) => slot.key)) return;
          const today = marketDate();
          if (!(await context.offerStore.hasPricePending({ currentOn: today }))) return;
          // The Vision reader switch decides who reads this queue too (owner,
          // 2026-12-16: "i did choose claude + claude is the default"): while
          // Claude on the PC reads Stage 1, it reads the unpriced products with
          // it (engine.js /vision/reader/queue), and Mistral stands aside. Mistral
          // reads them when the switch says Mistral, or the PC is off, failing
          // or limited (visionReader.js whoReadsVision).
          const gate = await visionReaderGate({ objectStore: context.objectStore, db: env.DB }).catch(() => null);
          if (gate?.reader === 'haiku') return;
          const dispatch = createPriceFallbackDispatcher({ self: env.SELF, ingestSecret: env.INGEST_SECRET });
          const minute = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
          const lines = await Promise.all(priceFallbackLanes(cfg.lanes, minute).map(({ shard, shards }) =>
            dispatch(25, { shard, shards, deadlineMs: PRICE_FALLBACK_LANE_DEADLINE_MS })
              .then((r) => ({
                shard,
                scanned: r.scanned,
                accepted: r.accepted,
                rejected: r.rejected,
                readings: r.readings,
                yielded: r.yielded || null,
                stopped: r.stopped || null,
              }))
              .catch((err) => ({ shard, error: err?.message || String(err) }))));
          console.log('brochure-engine price fallback lanes', JSON.stringify({ lines }));
        })().catch((err) => {
          console.error('brochure-engine price fallback unavailable', err?.message || String(err));
        }),
      );
      // Weekly D1 export to R2 (backup.js): starts Sunday 02:00 UTC (or at once
      // when no export has ever run), then a few parts a minute until done.
      // Idle minutes cost one R2 read and no D1 write.
      if (!event.backgroundStage && env.BROCHURES) ctx.waitUntil(
        (async () => {
          const at = event.scheduledTime || Date.now();
          if (isBackupStartTick(at) || !(await env.BROCHURES.head('backups/d1/active.json'))) {
            const started = await startBackup(env.DB, env.BROCHURES, { now: new Date(at) });
            console.log('brochure-engine d1 backup start', JSON.stringify(started));
          }
          const active = await env.BROCHURES.get('backups/d1/active.json');
          if (!active || JSON.parse(await active.text()).done) return;
          const lease = createD1VisionJobStore(env.DB, { id: 'd1-backup' });
          await lease.ensureRunning({ scope: 'all', origin: 'cron' });
          if (!(await lease.tryLease({ nowMs: Date.now(), leaseMs: 5 * 60 * 1000 }))) return;
          try {
            const step = await runBackupStep(env.DB, env.BROCHURES, { now: new Date() });
            console.log('brochure-engine d1 backup step', JSON.stringify(step));
            // One audit row per finished export: the Worker log was its only
            // record, and that is gone within days.
            if (step.done) await recordBackupRun(buildContext(env), step);
          } finally {
            await lease.update({ lease_until: null }).catch(() => {});
          }
        })().catch(async (err) => {
          console.error('brochure-engine d1 backup unavailable', err?.message || String(err));
          await recordBackupRun(buildContext(env), null, err).catch(() => {});
        }),
      );
      // Daily health digest (ops/digest.js) at 05:00 UTC: recorded as a
      // cron:digest ops row every day, pushed only while push is on. A
      // once-a-day lease, because a tick can be delivered twice.
      if (!event.backgroundStage) ctx.waitUntil(
        (async () => {
          const at = event.scheduledTime || Date.now();
          if (!isDigestTick(at)) return;
          const context = buildContext(env);
          const lease = createD1VisionJobStore(env.DB, { id: 'daily-digest' });
          await lease.ensureRunning({ scope: 'all', origin: 'cron' });
          if (!(await lease.tryLease({ nowMs: Date.now(), leaseMs: 20 * 60 * 60 * 1000 }))) return;
          const digest = await runDailyDigest(context, { now: new Date(at) });
          console.log('brochure-engine daily digest', JSON.stringify({ ok: digest.ok, problems: digest.problems, push: digest.push }));
        })().catch((err) => {
          console.error('brochure-engine daily digest unavailable', err?.message || String(err));
        }),
      );
      // Stage 1 also fires at STAGE_ONE_TICK_MINUTES, interleaved with the
      // 10,30,50 trigger; the steady-vision lease keeps the two from overlapping.
      // The daily retention minute (03:00 UTC) stays retention-only.
      if (!event.backgroundStage) ctx.waitUntil(
        (async () => {
          const at = event.scheduledTime || Date.now();
          if (!STAGE_ONE_TICK_MINUTES.includes(new Date(at).getUTCMinutes()) || isD1RetentionTick(at)) return;
          await runSteadyStateVision(env, { scheduledTime: at });
        })().catch((err) => {
          console.error('brochure-engine enrich drain unavailable', err?.message || String(err));
        }),
      );
      ctx.waitUntil(
        (async () => {
          const context = buildContext(env);
          // Capacity safety outranks background model work for one minute per
          // day. A long-running/stuck manual job must never be able to starve
          // retention indefinitely; it resumes on the next minute tick.
          const scheduledAt = event.scheduledTime || Date.now();
          if (!event.backgroundStage && isD1RetentionTick(scheduledAt)) {
            const retentionStarted = Date.now();
            const pruneReport = await pruneStoredBytes(context).catch((err) => ({
              errors: [`retention: ${err?.message || String(err)}`],
            }));
            const retentionCounts = {
              brochures: pruneReport.pruned || 0,
              brochureFiles: pruneReport.deletes || 0,
              brochuresHeld: pruneReport.skipped || 0,
              ops: pruneReport.ops?.deleted || 0,
              offers: pruneReport.offersPruned || 0,
              sidecars: pruneReport.offerSidecarsPruned || 0,
              evidence: pruneReport.evidenceCompacted || 0,
              pricePending: pruneReport.pricePendingPruned || 0,
              history: pruneReport.historyPruned || 0,
              watchRuns: pruneReport.watchRunsPruned || 0,
            };
            const retentionErrors = pruneReport.errors || [];
            console.log('brochure-engine daily D1 retention', JSON.stringify({ ...retentionCounts, errors: retentionErrors }));
            // The audit row is what the Cron Monitor and the daily digest
            // read: retention used to leave its result in the Worker log only.
            await context.opsStore.record({
              ts: new Date(retentionStarted).toISOString(),
              action: 'cron:retention',
              origin: 'cron',
              ok: retentionErrors.length === 0,
              failed: retentionErrors.length,
              elapsed_ms: Date.now() - retentionStarted,
              error: retentionErrors[0] ? String(retentionErrors[0]).slice(0, 300) : null,
              detail: { ...retentionCounts, errors: retentionErrors.slice(0, 10) },
            }).catch((err) => {
              console.error('brochure-engine retention audit unavailable', err?.message || String(err));
            });
            return;
          }
          const today = marketDate();
          // Cron is a recovery watchdog; queue messages drive normal progress.
          if (!event.backgroundStage && env.BACKGROUND_DRAINS) {
            let running = false;
            for (const [stage, store] of [
              ['vision', context.visionJobStore],
              ['verification', context.visionVerificationJobStore],
            ]) {
              const active = await store.get();
              if (active?.status !== 'running') continue;
              running = true;
              if (!active.lease_until || Date.parse(active.lease_until) <= Date.now()) {
                await enqueueBackground(env.BACKGROUND_DRAINS, store, stage);
              }
            }
            if (running) return;
          }
          const job = event.backgroundStage === 'verification'
            ? null : await context.visionJobStore.get();
          if (event.backgroundStage === 'vision' && job?.status !== 'running') return;
          if (!job || job.status !== 'running') {
            const verificationJob = await context.visionVerificationJobStore.get().catch(() => null);
            if (event.backgroundStage && verificationJob?.status !== 'running') return;
            if (!verificationJob || verificationJob.status !== 'running') {
              // The Free plan permits five account cron triggers. The shared
              // one-minute tick services the logical 5/25/45 Stage 2 schedule
              // while preserving Stage 1's independent 10/30/50 trigger.
              const minute = new Date(scheduledAt).getUTCMinutes();
              if (![5, 25, 45].includes(minute)) return;
              if (!context.mistralPools.medium.some((slot) => slot.key)) return;
              // Same single-fire discipline as Stage 1: a late or duplicated
              // tick (two fires 59 s apart were measured on 2026-10-08) must
              // not select the same queue rows twice.
              const stageTwoLease = createD1VisionJobStore(env.DB, { id: 'steady-verification' });
              await stageTwoLease.ensureRunning({ scope: 'all', origin: 'cron' });
              if (!(await stageTwoLease.tryLease({ nowMs: Date.now(), leaseMs: VISION_LEASE_MS }))) return;
              try {
                // The re-judge sweep runs on the */2 trigger
                // (runRejudgeSweepTick); every due row is re-judged against
                // its stored read inside the drain before any paid read.
                const candidates = await context.visionVerificationStore.listPending({
                  currentOn: today,
                  limit: CPU_SAFE_BACKGROUND_DRAIN.batchSize * CPU_SAFE_BACKGROUND_DRAIN.maxBatches,
                }).catch(() => []);
                if (!candidates.length) return;
                const t0 = Date.now();
                const drain = await runDrainLanes(
                  runVisionVerificationDrain,
                  createVisionVerificationDispatcher({
                    self: env.SELF,
                    ingestSecret: env.INGEST_SECRET,
                  }),
                  {
                    lanes: STAGE_TWO_LANES,
                    candidateIds: candidates.map((item) => item.offerId),
                    ...CPU_SAFE_BACKGROUND_DRAIN,
                    deadlineMs: DRAIN_DISPATCH_WINDOW_MS,
                  },
                );
                const resolution = await runDetachedResolution(env);
                console.log('brochure-engine vision verification drain', JSON.stringify({
                  pending: drain.pending,
                  batches: drain.batches,
                  ok: drain.ok,
                  failed: drain.failed,
                  verified: drain.verified,
                  unmatched: drain.unmatched,
                }));
                await context.opsStore.record({
                  ts: drain.startedAt,
                  action: 'cron:vision-verification',
                  origin: 'cron',
                  ok: drain.failed === 0 && resolution.ok,
                  failed: drain.failed + (resolution.ok ? 0 : 1),
                  elapsed_ms: Date.now() - t0,
                  error: drain.lines?.find((line) => !line.ok)?.error || resolution.error || null,
                  detail: {
                    pending: drain.pending,
                    batches: drain.batches,
                    verified: drain.verified,
                    unmatched: drain.unmatched,
                    providerLimit: drain.providerLimit,
                    providerError: drain.providerError,
                    resolution,
                  },
                }).catch(() => {});
              } finally {
                await stageTwoLease.update({ lease_until: null }).catch(() => {});
              }
              return;
            }
            if (!(await context.visionVerificationJobStore
              .tryLease({ nowMs: Date.now(), leaseMs: VISION_LEASE_MS })
              .catch(() => false))) return;
            const tr = Date.now();
            let verificationCompleted = false;
            try {
              const candidates = await context.visionVerificationStore.listPending({
                currentOn: today,
                limit: CPU_SAFE_BACKGROUND_DRAIN.batchSize * CPU_SAFE_BACKGROUND_DRAIN.maxBatches,
              }).catch(() => []);
              if (!candidates.length) {
                await context.visionVerificationJobStore.update({
                  status: 'done', remaining: 0,
                  finished_at: new Date().toISOString(), lease_until: null,
                }).catch(() => {});
                return;
              }
              const drain = await runDrainLanes(
                runVisionVerificationDrain,
                createVisionVerificationDispatcher({
                  self: env.SELF,
                  ingestSecret: env.INGEST_SECRET,
                  tag: 'ops',
                }),
                {
                  lanes: STAGE_TWO_LANES,
                  candidateIds: candidates.map((item) => item.offerId),
                  ...CPU_SAFE_BACKGROUND_DRAIN,
                  deadlineMs: DRAIN_DISPATCH_WINDOW_MS,
                  shouldContinue: async () => (await context.visionVerificationJobStore.get())?.status === 'running',
                },
              );
              const resolution = await runDetachedResolution(env, { tag: 'ops' });
              const remaining = await context.visionVerificationStore.countPending(today).catch(() => null);
              const done = remaining != null && remaining <= 0;
              const terminal = terminalProviderFailure(drain);
              // Re-read after the drain: an operator may have stopped the job
              // while this fire was in flight. Never overwrite that stop with
              // the stale `verificationJob` snapshot captured above.
              const currentJob = await context.visionVerificationJobStore.get().catch(() => null);
              if (currentJob?.status === 'running') {
                await context.visionVerificationJobStore.update({
                  status: done ? 'done' : terminal ? 'error' : 'running',
                  processed: remaining == null
                    ? currentJob.processed
                    : Math.max(0, (currentJob.total || 0) - remaining),
                  // Physical column names come from the generic legacy job
                  // schema. The Verification API maps these to `verified` and
                  // `continuingAttempts`; unmatched attempts are never declines.
                  enriched: (currentJob.enriched || 0) + drain.verified,
                  declined: (currentJob.declined || 0) + drain.unmatched,
                  failed: (currentJob.failed || 0) + drain.failed,
                  remaining: remaining == null ? currentJob.remaining : remaining,
                  hops: (currentJob.hops || 0) + drain.batches,
                  last_error: drain.lines?.find((line) => !line.ok)?.error || resolution.error || null,
                  provider_limit: drain.providerLimit || currentJob.provider_limit || null,
                  finished_at: done || terminal ? new Date().toISOString() : null,
                  lease_until: null,
                }).catch(() => {});
              }
              await context.opsStore
                .record({
                  ts: drain.startedAt,
                  action: 'vision-verification',
                  origin: 'ops',
                  ok: drain.failed === 0 && resolution.ok,
                  failed: drain.failed + (resolution.ok ? 0 : 1),
                  elapsed_ms: Date.now() - tr,
                  error: drain.lines?.find((line) => !line.ok)?.error || resolution.error || null,
                  detail: {
                    batches: drain.batches,
                    verified: drain.verified,
                    unmatched: drain.unmatched,
                    remaining,
                    providerLimit: drain.providerLimit,
                    providerError: drain.providerError,
                    resolution,
                  },
                })
                .catch(() => {});
              verificationCompleted = true;
            } finally {
              await context.visionVerificationJobStore.update({ lease_until: null });
              if (verificationCompleted) await enqueueBackground(env.BACKGROUND_DRAINS, context.visionVerificationJobStore, 'verification');
            }
            return;
          }
          // Haiku on the PC reads Stage 1 (offers/visionReader.js): the job
          // waits for it instead of paying Mistral. It only keeps its numbers
          // current, every 10 minutes so the queue count is not paid each
          // minute, and finishes when nothing is left to read.
          const readerGate = await visionReaderGate({ objectStore: context.objectStore, db: env.DB }).catch(() => null);
          if (readerGate?.reader === 'haiku') {
            const last = Date.parse(job.updated_at || '');
            if (Number.isFinite(last) && Date.now() - last < 10 * 60 * 1000) return;
            const remaining = await context.enrichStore.countDebris(today).catch(() => null);
            const current = remaining == null ? null : await context.visionJobStore.get().catch(() => null);
            if (current?.status !== 'running') return;
            await context.visionJobStore
              .update({
                status: remaining <= 0 ? 'done' : 'running',
                processed: Math.max(0, (current.total || 0) - remaining),
                remaining,
                last_error: null,
                finished_at: remaining <= 0 ? new Date().toISOString() : null,
              })
              .catch(() => {});
            return;
          }
          if (!context.mistralPools.medium.some((slot) => slot.key)) return;
          // Single-writer: only one fire drains at a time (atomic CAS lease).
          // Short lease kept alive by a heartbeat (scheduler.js
          // startLeaseHeartbeat): a hop that dies frees the job within
          // minutes, and the one-minute tick above starts the next hop.
          if (!(await context.visionJobStore.tryLease({ nowMs: Date.now(), leaseMs: HEARTBEAT_LEASE_MS }).catch(() => false))) return;
          const heartbeat = startLeaseHeartbeat(context.visionJobStore);
          const te = Date.now();
          let released = false;
          try {
            const candidates = await context.enrichStore.listDebris({
              currentOn: today,
              limit: CPU_SAFE_BACKGROUND_DRAIN.batchSize * CPU_SAFE_BACKGROUND_DRAIN.maxBatches,
            }).catch(() => []);
            if (!candidates.length) {
              await context.visionJobStore
                .update({ status: 'done', remaining: 0, finished_at: new Date().toISOString(), lease_until: null })
                .catch(() => {});
              return;
            }
            const drain = await runDrainLanes(
              runEnrichDrain,
              createEnrichDispatcher({ self: env.SELF, ingestSecret: env.INGEST_SECRET, tag: 'ops' }),
              {
                lanes: STAGE_ONE_LANES,
                candidateIds: candidates.map((offer) => offer.id),
                ...CPU_SAFE_BACKGROUND_DRAIN,
                deadlineMs: DRAIN_DISPATCH_WINDOW_MS,
                shouldContinue: async () => !heartbeat.lost
                  && (await context.visionJobStore.get())?.status === 'running',
              },
            );
            const remaining = await context.enrichStore.countDebris(today).catch(() => null);
            const done = remaining != null && remaining <= 0;
            const terminal = terminalProviderFailure(drain);
            await heartbeat.stop();
            const currentJob = await context.visionJobStore.get().catch(() => null);
            if (currentJob?.status === 'running') {
              await context.visionJobStore
                .update({
                  status: done ? 'done' : terminal ? 'error' : 'running',
                  // total was the queue depth at start; cleared = total − remaining.
                  processed: remaining == null
                    ? currentJob.processed
                    : Math.max(0, (currentJob.total || 0) - remaining),
                  enriched: (currentJob.enriched || 0) + drain.enriched,
                  failed: (currentJob.failed || 0) + drain.failed,
                  remaining: remaining == null ? currentJob.remaining : remaining,
                  hops: (currentJob.hops || 0) + drain.batches,
                  last_error: drain.lines?.find((l) => !l.ok)?.error || null,
                  provider_limit: drain.providerLimit || currentJob.provider_limit || null,
                  finished_at: done || terminal ? new Date().toISOString() : null,
                  lease_until: null,
                })
                .catch(() => {});
            }
            // Hand off BEFORE resolution (2026-11-19). Every child has
            // answered, so the next hop can start reading now; Registry
            // resolution keeps its own single-writer lease and took 40-200 s
            // a hop on 2026-11-18, time the Mistral keys used to sit idle.
            await context.visionJobStore.update({ lease_until: null });
            released = true;
            await enqueueBackground(env.BACKGROUND_DRAINS, context.visionJobStore, 'vision');
            // Resolution runs in its own SELF child so its CPU is isolated too.
            const resolution = await runDetachedResolution(env, { tag: 'ops' });
            await context.opsStore
              .record({
                ts: drain.startedAt,
                action: 'enrich',
                origin: 'ops',
                ok: drain.failed === 0 && resolution.ok,
                failed: drain.failed + (resolution.ok ? 0 : 1),
                elapsed_ms: Date.now() - te,
                error: drain.lines?.find((l) => !l.ok)?.error || resolution.error || null,
                detail: {
                  job: 'vision',
                  batches: drain.batches,
                  enriched: drain.enriched,
                  remaining,
                  providerLimit: drain.providerLimit,
                  providerError: drain.providerError,
                  resolution,
                },
              })
              .catch(() => {});
          } finally {
            await heartbeat.stop();
            // A hop that failed before its hand-off frees the job; the
            // one-minute tick re-enqueues it.
            if (!released) await context.visionJobStore.update({ lease_until: null });
          }
        })(),
      );
      return;
    }

    // Steady-state vision-enrichment drain (its OWN schedule, 2026-07-19). Vision
    // is an INGESTION step: every new offer passes through it exactly once, then
    // everything downstream (registry, search, history) reads the stored
    // enrichment — no reuse gates in front of Vision (user directive). Each fire
    // is its own invocation/subrequest budget (up to 112 offers in
    // STAGE_ONE_LANES parallel lanes, runSteadyStateVision), 6 fires/hour with
    // the minute tick. Self-limiting (empty queue = one D1 query; expiry-first;
    // expired offers leave the queue). Resolution runs as a detached child; with
    // the 05:45 Monday maintenance this is the registry-
    // writing set — and it YIELDS to a running Background Vision job (below) so
    // there is never more than one resolution writer (§2 single-writer discipline).
    if (event.cron === CRON_TRIGGERS.enrich) {
      // Shadow-mode rollout backfill: bounded, D1-only, and idempotent. It
      // populates the existing extraction_json carrier without a schema
      // migration. The conditional UPDATE cannot overwrite a concurrent fresh
      // enrichment that already wrote rollout metadata.
      ctx.waitUntil(
        (async () => {
          const context = buildContext(env);
          const backfilled = await context.enrichStore.backfillArabicBuilderShadows(200);
          if (backfilled) {
            console.log('brochure-engine Arabic Builder shadow backfill', JSON.stringify({ backfilled }));
          }
        })().catch((err) => {
          console.error('brochure-engine Arabic Builder shadow backfill unavailable', err?.message || String(err));
        }),
      );
      // (The vision price fallback drains on the one-minute tick, not here:
      // Mistral's allowance is a per-minute window.)
      // OCR escalation is a separate waitUntil task. Its provider, quota, or
      // authentication failure cannot reject or delay the Vision drain below.
      ctx.waitUntil(
        (async () => {
          const context = buildContext(env);
          if (!context.ocrFallbackEnabled || !context.mistralOcrKey) return;
          const today = marketDate();
          const pending = await context.enrichStore.countPendingOcr(today).catch(() => 0);
          if (pending <= 0) return;
          const drain = await runEnrichDrain(
            createOcrEnrichDispatcher({ self: env.SELF, ingestSecret: env.INGEST_SECRET }),
            { pending, batchSize: 5, maxBatches: 1 },
          );
          console.log('brochure-engine OCR escalation drain', JSON.stringify({
            pending: drain.pending,
            batches: drain.batches,
            ok: drain.ok,
            failed: drain.failed,
          }));
        })().catch((err) => {
          console.error('brochure-engine OCR escalation unavailable', err?.message || String(err));
        }),
      );
      ctx.waitUntil(
        runSteadyStateVision(env, { scheduledTime: event.scheduledTime || Date.now() }).catch((err) => {
          console.error('brochure-engine enrich drain unavailable', err?.message || String(err));
        }),
      );
      return;
    }

    if (event.cron === CRON_TRIGGERS.maintenance) {
      ctx.waitUntil(
        (async () => {
          const context = buildContext(env);
          // Registry maintenance (registry/lifecycle.js): §5.1 dormancy sweep,
          // §5.4 conservative consolidation, dangling-sighting healing. WEEKLY
          // (Mondays — the quiet day between the Tue/Wed/Fri pipeline fires),
          // riding this existing fire: pure D1 work, zero subrequests, no
          // new schedule. runMaintenance writes its own ops audit row.
          // Yield to an active Background Vision job (single-writer): a running
          // drain is writing the registry; defer this week's maintenance rather
          // than write concurrently (weekly + non-urgent, so a one-week slip is fine).
          const bgJobM = await context.visionJobStore.get().catch(() => null);
          const bgActive = bgJobM && bgJobM.status === 'running';
          if (new Date().getUTCDay() === 1 && context.registryStore && !bgActive) {
            const maint = await runMaintenance(context).catch((err) => ({ error: err.message }));
            console.log('brochure-engine registry maintain', JSON.stringify({
              dormant: maint.dormant,
              merges: maint.consolidation?.merges,
              healed: maint.healed,
              error: maint.error,
            }));
          }
        })(),
      );
      return;
    }

    ctx.waitUntil(
      (async () => {
        const t0 = Date.now();
        const dispatchStore = createServiceBindingDispatcher({
          self: env.SELF,
          ingestSecret: env.INGEST_SECRET,
          returnReport: true, // whole reports, so a child's own failure is seen
        });
        // PIPELINE_FANOUT_LANES stores at a time, not all at once (scheduler.js).
        const report = await runFanOut(registry, dispatchStore, { concurrency: PIPELINE_FANOUT_LANES });
        const failedStores = report.stores.filter((s) => !s.ok).map((s) => ({ store: s.store, error: s.error }));
        console.log(
          'brochure-engine cron fan-out',
          JSON.stringify({ dispatched: report.dispatched, ok: report.ok, failed: report.failed, failedStores }),
        );

        // Price History (Pillar 3) is captured INSIDE each store's ingest
        // child (offers/ingest.js -> recordOfferHistory) — every flyer offer
        // is a price observation, so no separate capture step runs here.
        const ctx = buildContext(env);

        // A D4D store whose child failed (or never answered) goes to the */2
        // resume tick, which finishes its collection. The child marks its own
        // job pending on failure, but that write is lost when D1 itself is the
        // failure, as it was on the 2026-12-16 morning.
        const requeued = [];
        for (const s of report.stores) {
          if (s.ok || (s.result && !(Number(s.result.totals?.failed) > 0))) continue;
          const provider = registry[s.store];
          const region = provider && Object.keys(provider.regions).find((r) => isD4dRegion(provider, r));
          if (!region || !ctx.collectionStore) continue;
          try {
            await ctx.collectionStore.markPending(s.store, region, { error: s.error });
            requeued.push(s.store);
          } catch (err) {
            console.error('brochure-engine fan-out requeue failed', s.store, err?.message || String(err));
          }
        }

        // Watch results are intentionally not re-evaluated during ingest. A
        // completed 07:00/19:00 round is immutable until the next slot.

        // Retention has one permanent owner: the shared 03:00 UTC tick above.
        // Pipeline fan-out used to run the same D1/KV sweep again, making
        // cleanup frequency depend on ingest days and duplicating row reads.

        // Ops Console audit + scheduler heartbeat: the coordinator's summary
        // row (each store's child wrote its own row via /ingest). Best-effort.
        await ctx.opsStore
          .record({
            ts: report.startedAt,
            action: 'cron:fanout',
            origin: 'cron',
            stores: report.dispatched,
            ok: report.failed === 0,
            failed: report.failed,
            elapsed_ms: Date.now() - t0,
            error: report.stores?.find((s) => !s.ok)?.error || null,
            detail: {
              retention: 'daily-03:00-utc',
              lanes: PIPELINE_FANOUT_LANES,
              ...(failedStores.length ? { failedStores, requeued } : {}),
            },
          })
          .catch((err) => {
            console.error('brochure-engine fan-out audit write failed', err?.message || String(err));
          });
      })(),
    );
  },
};
export default worker;
