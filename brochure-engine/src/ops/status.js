import { marketDate } from '../marketDate.js';
// ops/status.js — the Operations Console's read-only status engine.
//
// Pure orchestration over the engine's OWN interfaces (metadataStore,
// offerStore, historyStore, watchStore, objectStore, opsStore, registry):
// nothing here fetches externally, nothing writes engine data, and no store
// name is ever known — everything reasons over the registry, exactly like the
// Core. All numbers are derived from the same rows production serves, so the
// console can never disagree with reality.
//
// Exposes:
//   computeStoreRows(ctx)   — per-store operational snapshot (the coverage table)
//   subsystemChecks(ctx)    — PASS/FAIL per subsystem (the health grid)
//   systemConfidence(...)   — the weighted "can I trust production?" score
//   schedulerInfo(ctx)      — cron specs, next fires, last heartbeat
//   selfTest(ctx)           — the deep probe run (live round-trips)
//   cronNext(expr)          — 5-field cron "next fire" (UTC)

import { flyerRefFromUrl } from '../hotspots.js';

// Operational thresholds. COVERAGE_THRESHOLD: an image flyer whose tap targets
// resolve below this % is unhealthy (a D4D markup break or an offers/geometry
// mismatch). SCHEDULER_MAX_GAP_H: the daily watch cron means a healthy engine
// never goes a full day+ without a cron row.
export const COVERAGE_THRESHOLD = 70;
export const SCHEDULER_MAX_GAP_H = 30;
// The pipeline coordinator writes its audit row when the fan-out ENDS (a few
// minutes after the scheduled minute); only past this is a fire "missed".
export const PIPELINE_FIRE_GRACE_MS = 30 * 60 * 1000;
const PIPELINE_ACTION = 'cron:fanout'; // the pipeline coordinator's audit row
// The resume cron advances a pending brochure every two minutes. A job that has
// not moved for five minutes is stalled, not an indefinitely healthy publish.
export const PUBLICATION_PROGRESS_MAX_GAP_MS = 5 * 60 * 1000;

// System Confidence weights (renormalized over the components that apply).
export const CONFIDENCE_WEIGHTS = {
  freshness: 30, // stores holding a current, unexpired flyer
  coverage: 25, // tap targets that resolve to a real offer row
  offers: 15, // stores with current structured offers
  scheduler: 15, // cron heartbeat recency
  subsystems: 15, // PASS share of the health grid
};

const todayISO = (now) => marketDate(now || new Date());
const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);

// --- per-store operational snapshot ------------------------------------------
// One row per registered provider: current flyers (edition, flyer id, validity),
// hotspot/clickable/offers counts, coverage %, last ingest outcomes (from the
// ops_runs audit), and a single STATUS the UI can color by. `stores` narrows
// the sweep (the Store Inspector and post-operation verification).
export async function computeStoreRows(ctx, { now = new Date(), stores = null } = {}) {
  const today = todayISO(now);
  const wanted = stores ? new Set(stores) : null;
  const storeIds = Object.values(ctx.registry)
    .map((provider) => provider.id)
    .filter((id) => !wanted || wanted.has(id));
  const [current, offersByStore, lastRun, pendingCollections] = await Promise.all([
    ctx.metadataStore.listCurrent(),
    ctx.offerStore && ctx.offerStore.countsByStore
      ? ctx.offerStore.countsByStore(today)
      : Promise.resolve({}),
    ctx.opsStore ? latestRunsByStore(ctx.opsStore, storeIds) : Promise.resolve(new Map()),
    ctx.collectionStore && ctx.collectionStore.listPending
      ? ctx.collectionStore.listPending(24).catch(() => [])
      : Promise.resolve([]),
  ]);

  // Every flyer's snapshot + offer reads at once: done one flyer after another
  // they made the console wait ~12 s on ~70 flyers (measured 2026-09-30: under
  // 0.2 s of it was CPU, the rest sequential I/O).
  const flyerStats = new Map(await Promise.all(
    current
      .filter((row) => !wanted || wanted.has(row.store))
      .map(async (row) => [row.id, await flyerCoverage(ctx, row)]),
  ));

  const rows = [];
  for (const provider of Object.values(ctx.registry)) {
    if (wanted && !wanted.has(provider.id)) continue;
    const cur = current.filter((r) => r.store === provider.id);
    const flyers = [];
    let hotspots = 0;
    let clickable = 0;
    let priced = 0;
    for (const row of cur) {
      const { flyerRef, spots, linked, pricedSpots } = flyerStats.get(row.id);
      hotspots += spots;
      clickable += linked;
      priced += pricedSpots;
      flyers.push({
        id: row.id,
        edition: row.edition,
        flyerRef,
        sourceType: row.source_type,
        validFrom: row.valid_from,
        validTo: row.valid_to,
        detectedAt: row.detected_at,
        hotspots: spots,
        clickable: linked,
        priced: pricedSpots,
      });
    }

    const fresh = cur.some((r) => !r.valid_to || r.valid_to >= today);
    const coverage = hotspots ? pct(clickable, hotspots) : null;
    const slot = lastRun.get(provider.id) || { ok: null, fail: null };
    const failIsLatest = slot.fail && (!slot.ok || slot.fail.id > slot.ok.id);
    const pending = pendingCollections.filter((job) => job.store === provider.id);
    const publicationUpdatedAt = pending.reduce(
      (latest, job) => (job.updated_at > latest ? job.updated_at : latest),
      '',
    ) || null;
    const publicationError = pending.map((job) => job.last_error).find(Boolean) || null;
    const publicationAgeMs = publicationUpdatedAt
      ? now.getTime() - Date.parse(publicationUpdatedAt)
      : null;
    const publicationRecent =
      publicationAgeMs != null &&
      Number.isFinite(publicationAgeMs) &&
      publicationAgeMs <= PUBLICATION_PROGRESS_MAX_GAP_MS;
    // A new successful batch can legitimately follow an older failed attempt.
    // Only let the pending job override that failure when D1 proves the
    // publication progressed after the failed audit row.
    const publicationNewerThanFailure =
      !slot.fail || (publicationUpdatedAt && publicationUpdatedAt > slot.fail.ts);
    const publishing =
      pending.length > 0 &&
      !publicationError &&
      publicationRecent &&
      publicationNewerThanFailure;
    const publicationStalled = pending.length > 0 && !publicationError && !publicationRecent;
    const publication = pending.length
      ? {
          state: publicationError ? 'failed' : publicationStalled ? 'stalled' : 'publishing',
          regions: pending.length,
          advertisedFlyers: pending.reduce(
            (sum, job) => sum + Number(job.advertised_flyers || 0),
            0,
          ),
          advertisedPages: pending.reduce(
            (sum, job) => sum + Number(job.advertised_pages || 0),
            0,
          ),
          collectedPages: pending.reduce(
            (sum, job) => sum + Number(job.collected_pages || 0),
            0,
          ),
          updatedAt: publicationUpdatedAt,
          lastError: publicationError,
        }
      : null;
    if (publication) {
      publication.progress = publication.advertisedPages > 0
        ? pct(publication.collectedPages, publication.advertisedPages)
        : null;
    }

    // An explicitly failed/stalled publication outranks everything. A recently
    // advancing durable job is PUBLISHING, not STALE: the old flyer remains
    // active intentionally until the final atomic commit.
    const status = publicationError || publicationStalled
      ? 'FAIL'
      : publishing
        ? 'PUBLISHING'
        : failIsLatest
          ? 'FAIL'
          : !cur.length
            ? 'NO_FLYER'
            : !fresh
              ? 'STALE'
              : coverage != null && coverage < COVERAGE_THRESHOLD
                ? 'LOW_COVERAGE'
                : 'OK';

    rows.push({
      store: provider.id,
      label: provider.label || provider.id,
      status,
      healthy: status === 'OK',
      publishing,
      publication,
      flyers,
      currentFlyers: cur.length,
      fresh,
      hotspots,
      clickable,
      priced,
      offers: offersByStore[provider.id] || 0,
      coverage,
      lastDetectedAt: cur.reduce((m, r) => (r.detected_at > m ? r.detected_at : m), '') || null,
      lastOkAt: slot.ok ? slot.ok.ts : null,
      lastOkMs: slot.ok ? slot.ok.elapsed_ms : null,
      lastFailAt: slot.fail ? slot.fail.ts : null,
      // A failure a later successful run superseded is history (lastFailAt,
      // the Audit Timeline), not a current error under a healthy store.
      lastError:
        publicationError ||
        (publicationStalled
          ? `brochure publication stalled for ${Math.round(publicationAgeMs / 60000)} minutes`
          : failIsLatest ? slot.fail.error : null),
    });
  }
  // Unhealthy stores first — they must stand out on a phone screen.
  const rank = { FAIL: 0, NO_FLYER: 1, STALE: 2, PUBLISHING: 3, LOW_COVERAGE: 4, OK: 5 };
  rows.sort((a, b) => rank[a.status] - rank[b.status] || a.store.localeCompare(b.store));
  return rows;
}

// One current flyer's tap coverage: hotspots, spots that open a product (priced
// or price-pending — the viewer's rule), and spots with a priced offer.
async function flyerCoverage(ctx, row) {
  const flyerRef = flyerRefFromUrl(row.source_url);
  const stats = { flyerRef, spots: 0, linked: 0, pricedSpots: 0 };
  // Tap-geometry snapshots exist only for image-set flyers; reading them is
  // a KV/R2 get + D1 queries — zero external subrequests.
  if (row.source_type !== 'images' || !ctx.objectStore) return stats;
  const snap = await ctx.objectStore.get(`brochures/${row.storage_key}/hotspots.json`);
  if (!snap) return stats;
  let pages = [];
  try {
    pages = JSON.parse(new TextDecoder().decode(snap.bytes)).pages || [];
  } catch {
    pages = []; // corrupt snapshot reads as zero spots, never throws
  }
  const spotIds = [];
  for (const p of pages) for (const s of p.spots || []) spotIds.push(String(s.offerId));
  stats.spots = spotIds.length;
  const { offerStore } = ctx;
  if (!stats.spots || !flyerRef || !offerStore || !(offerStore.offerIdsByFlyer || offerStore.byFlyer)) return stats;
  const [offerIds, queued] = await Promise.all([
    // Offer ids only (2026-12-08): byFlyer's Vision columns for every current
    // flyer at once ran D1 past its 10-second budget ("D1 DB is overloaded").
    offerStore.offerIdsByFlyer
      ? offerStore.offerIdsByFlyer(row.store, row.region, flyerRef)
      : offerStore.byFlyer(row.store, row.region, flyerRef).then((rows) => rows.map((o) => o.offer_id)),
    // The viewer's rule (hotspots.js getHotspotsDoc): a spot is also tappable
    // when its product is queued unpriced (price pending / unavailable).
    // Best-effort like the viewer: no queue -> priced only.
    offerStore.pricePendingIdsByFlyer
      ? Promise.resolve(offerStore.pricePendingIdsByFlyer(row.store, row.region, flyerRef)).catch(() => [])
      : Promise.resolve([]),
  ]);
  const held = new Set(offerIds.map(String));
  stats.pricedSpots = spotIds.filter((id) => held.has(id)).length;
  for (const id of queued) held.add(id);
  stats.linked = spotIds.filter((id) => held.has(id)).length;
  return stats;
}

// Latest per-store ingest outcomes (store -> { ok: row|null, fail: row|null })
// from the audit rows the /ingest children write. Read per store: the older
// newest-300-rows window was flooded by store-less rows (the price drain writes
// three a minute), so every store's last OK — and a failed store's FAIL, which
// is what Retry Failed targets — vanished within ~2 hours. The window stays
// only as the fallback for an audit store without latestByStore.
async function latestRunsByStore(opsStore, storeIds) {
  if (typeof opsStore.latestByStore === 'function') {
    return new Map(Object.entries(await opsStore.latestByStore(storeIds)));
  }
  const lastRun = new Map();
  for (const r of await opsStore.list({ limit: 300 })) {
    if (!r.store) continue;
    const slot = lastRun.get(r.store) || { ok: null, fail: null };
    if (r.ok && !slot.ok) slot.ok = r;
    if (!r.ok && !slot.fail) slot.fail = r;
    lastRun.set(r.store, slot);
  }
  return lastRun;
}

// The stores an automated repair should target (the console's Repair Unhealthy
// and Retry Failed operations both resolve their target list here).
export function unhealthyStores(rows) {
  // A live durable publication already owns this repair. Dispatching another
  // coordinator would duplicate source downloads and race the same manifest.
  return rows.filter((r) => !r.healthy && r.status !== 'PUBLISHING').map((r) => r.store);
}

export function failedStores(rows) {
  return rows.filter((r) => r.status === 'FAIL' || r.status === 'NO_FLYER').map((r) => r.store);
}

// --- subsystem health grid -----------------------------------------------------
// status: 'PASS' | 'FAIL' | 'UNCONFIGURED' (not bound — excluded from scores)
//         | 'UNKNOWN' (no signal yet — excluded from scores)
export async function subsystemChecks(ctx, { storeRows, now = new Date() } = {}) {
  const today = todayISO(now);
  const rows = storeRows || (await computeStoreRows(ctx, { now }));
  const checks = [];
  const timed = async (name, fn) => {
    const t0 = Date.now();
    try {
      const c = await fn();
      checks.push({ name, status: 'PASS', ms: Date.now() - t0, ...c });
    } catch (err) {
      checks.push({ name, status: 'FAIL', ms: Date.now() - t0, detail: String(err.message || err) });
    }
  };

  await timed('D1', async () => {
    await ctx.metadataStore.existsByChecksum('sha256:ops-probe'); // cheap indexed read
    return { detail: 'metadata index readable' };
  });

  await timed('KV', async () => {
    // A get of a never-written key must resolve null without throwing.
    if (!ctx.objectStore) throw new Error('no object store bound');
    await ctx.objectStore.get('ops/never-written-probe');
    return { detail: 'object store readable' };
  });

  const freshCount = rows.filter((r) => r.fresh).length;
  const totalCurrent = rows.reduce((n, r) => n + r.currentFlyers, 0);
  checks.push({
    name: 'Brochure Engine',
    status: totalCurrent > 0 ? 'PASS' : 'FAIL',
    detail: `${totalCurrent} current flyers · ${freshCount}/${rows.length} stores fresh`,
  });

  await timed('Offers Engine', async () => {
    if (!ctx.offerStore) throw new Error('no offer store bound');
    const c = await ctx.offerStore.counts(today);
    if (!c.current) throw new Error('no current offers held');
    return { detail: `${c.current} current offers across ${c.stores} stores` };
  });

  // Policy B navigation trust: persisted provenance gives the current serving
  // mix; the latest ingest audit supplies the ambiguity/disagreement rates that
  // cannot be reconstructed after rejected mappings are discarded.
  if (
    ctx.offerStore &&
    typeof ctx.offerStore.navigationMetrics === 'function' &&
    ctx.opsStore
  ) {
    // Only /ingest children write the navigation audit; read them by action so
    // the price drain's rows cannot push the latest one out of the window.
    const [metrics, ...navRunLists] = await Promise.all([
      ctx.offerStore.navigationMetrics(today),
      ...['ingest', 'ingest:brochures'].map((action) => ctx.opsStore.list({ action, limit: 100 })),
    ]);
    const latest = navRunLists
      .flat()
      .sort((a, b) => b.id - a.id)
      .map((run) => ({ run, navigation: parseDetail(run).navigation }))
      .find((item) => item.navigation);
    if (!latest) {
      checks.push({
        name: 'Navigation Trust',
        status: 'UNKNOWN',
        detail: `${metrics.dual} dual · ${metrics.hotspotUnique} hotspot_unique · no policy audit yet`,
      });
    } else {
      const nav = latest.navigation;
      checks.push({
        name: 'Navigation Trust',
        status: nav.failClosed ? 'FAIL' : 'PASS',
        detail:
          `${metrics.dual} dual · ${metrics.hotspotUnique} hotspot_unique · ` +
          `ambiguity ${(Number(nav.ambiguityRate || 0) * 100).toFixed(4)}% · ` +
          `disagreement ${(Number(nav.disagreementRate || 0) * 100).toFixed(4)}%` +
          (nav.hotspotUniqueSuppressed
            ? ` · ${nav.hotspotUniqueSuppressed} fallback links suppressed`
            : ''),
      });
    }
  } else {
    checks.push({
      name: 'Navigation Trust',
      status: 'UNKNOWN',
      detail: 'navigation provenance metrics unavailable',
    });
  }

  const totalSpots = rows.reduce((n, r) => n + r.hotspots, 0);
  const totalClickable = rows.reduce((n, r) => n + r.clickable, 0);
  checks.push({
    name: 'Hotspots',
    status: totalSpots > 0 ? 'PASS' : 'FAIL',
    detail: `${totalClickable}/${totalSpots} spots clickable`,
  });

  checks.push(
    ctx.searchClient
      ? { name: 'Search', status: 'PASS', detail: 'connector bound' }
      : { name: 'Search', status: 'UNCONFIGURED', detail: 'CONNECTOR binding missing' },
  );

  await timed('Price History', async () => {
    if (!ctx.historyStore) throw new Error('no history store bound');
    const c = await ctx.historyStore.counts();
    return { detail: `${c.identities} identities · ${c.points} points` };
  });

  await timed('Watch System', async () => {
    if (!ctx.watchStore) throw new Error('no watch store bound');
    const monitored = await ctx.watchStore.count();
    const unseen = await ctx.watchStore.countUnseen();
    // MONITORED (anchored) and UNANCHORED are different facts and are reported
    // as such. A watch awaiting confirmation is not a failure — but it is also
    // not being watched, and a status line that added the two together would
    // recreate exactly the ambiguity this subsystem was rebuilt to remove.
    const unanchored = ctx.watchStore.countUnanchored
      ? await ctx.watchStore.countUnanchored()
      : 0;
    const rows = ctx.watchStore.countRows ? await ctx.watchStore.countRows() : monitored;
    const identity = ctx.watchStore.identityStats
      ? await ctx.watchStore.identityStats()
      : null;
    // Unanchored watches are expected DURING the migration and a smell after
    // it, so the count is always shown rather than folded into a total. It is
    // not a FAIL (the watches are fine, they are waiting on a person) and this
    // grid has no WARN, so the number itself is the signal.
    return {
      status: identity?.zeroCandidateConfirmations ? 'FAIL' : 'PASS',
      detail: `${monitored} monitored · ${unanchored} awaiting anchor · `
        + `${identity?.confirmationRequired || 0} confirmations · `
        + `${identity?.zeroCandidateConfirmations || 0} empty confirmations · `
        + `${rows} rows · ${unseen} unseen alerts`,
    };
  });

  checks.push(
    // DISABLED is a decision, not a fault: excluded from healthPct like
    // UNCONFIGURED (alerts are still recorded in-app; NTFY_PUSH="off").
    ctx.pushDisabled
      ? { name: 'Notifier', status: 'DISABLED', detail: 'push off (NTFY_PUSH) — alerts and digests recorded in-app only' }
      : ctx.notifier
        ? { name: 'Notifier', status: 'PASS', detail: 'ntfy configured' }
        : { name: 'Notifier', status: 'UNCONFIGURED', detail: 'NTFY_TOPIC not set' },
  );

  checks.push(await schedulerCheck(ctx, { now }));
  return checks;
}

// Two questions, both must hold. (1) Heartbeat: some cron wrote a row lately.
// (2) The pipeline fired when it was scheduled. The heartbeat alone cannot
// answer the second: the minute tick's price lanes write rows all day, so it
// stayed green through the weeks the pipeline fired on the wrong days
// (2026-10-09, day NUMBERS read differently by Cloudflare). A pipeline that
// has never recorded a fan-out is not judged (a fresh deployment).
export async function schedulerCheck(ctx, { now = new Date() } = {}) {
  if (!ctx.opsStore) return { name: 'Scheduler', status: 'UNKNOWN', detail: 'no audit store' };
  const cronRuns = await ctx.opsStore.list({ origin: 'cron', limit: 1 });
  if (!cronRuns.length) {
    return { name: 'Scheduler', status: 'UNKNOWN', detail: 'no cron run recorded yet' };
  }
  const ageH = (now.getTime() - Date.parse(cronRuns[0].ts)) / 3600000;
  const heartbeat = `last cron run ${ageH.toFixed(1)}h ago (${cronRuns[0].action})`;
  if (ageH > SCHEDULER_MAX_GAP_H) return { name: 'Scheduler', status: 'FAIL', detail: heartbeat };

  const due = ctx.crons?.pipeline ? cronPrev(ctx.crons.pipeline, now) : null;
  if (due && now.getTime() - due.getTime() > PIPELINE_FIRE_GRACE_MS) {
    const [fanout] = (await ctx.opsStore
      .list({ origin: 'cron', action: PIPELINE_ACTION, limit: 1 })
      .catch(() => []))
      .filter((r) => r.action === PIPELINE_ACTION);
    // The coordinator stamps its row with the fan-out's start, a little after
    // the scheduled minute; a row from before that minute is an older fire.
    if (fanout && Date.parse(fanout.ts) < due.getTime() - 60000) {
      return {
        name: 'Scheduler',
        status: 'FAIL',
        detail: `pipeline missed its ${due.toISOString().slice(0, 16).replace('T', ' ')}Z fire `
          + `(last ran ${String(fanout.ts).slice(0, 16).replace('T', ' ')}Z) · ${heartbeat}`,
      };
    }
  }
  return { name: 'Scheduler', status: 'PASS', detail: heartbeat };
}

export function healthPct(checks) {
  const scored = checks.filter((c) => c.status === 'PASS' || c.status === 'FAIL');
  if (!scored.length) return 0;
  return Math.round((scored.filter((c) => c.status === 'PASS').length / scored.length) * 100);
}

// --- System Confidence -----------------------------------------------------------
// One number answering "can I trust production data right now?". Weighted blend;
// a component with no signal (e.g. no image flyers yet -> no coverage) is
// EXCLUDED and the remaining weights renormalized, so a fresh deployment isn't
// punished for what it can't measure yet.
export function systemConfidence({ storeRows, checks }) {
  const total = storeRows.length || 1;
  const withCoverage = storeRows.filter((r) => r.coverage != null);
  const scheduler = checks.find((c) => c.name === 'Scheduler');

  const components = [
    {
      key: 'freshness',
      label: 'Store freshness',
      score: pct(storeRows.filter((r) => r.fresh).length, total),
      detail: `${storeRows.filter((r) => r.fresh).length}/${total} stores hold a current flyer`,
    },
    {
      key: 'coverage',
      label: 'Hotspot coverage',
      score: withCoverage.length
        ? Math.round((withCoverage.reduce((s, r) => s + r.coverage, 0) / withCoverage.length) * 10) / 10
        : null,
      detail: withCoverage.length
        ? `avg over ${withCoverage.length} stores with tap targets`
        : 'no tap-geometry snapshots held',
    },
    {
      key: 'offers',
      label: 'Offers availability',
      score: pct(storeRows.filter((r) => r.offers > 0).length, total),
      detail: `${storeRows.filter((r) => r.offers > 0).length}/${total} stores have current offers`,
    },
    {
      key: 'scheduler',
      label: 'Scheduler heartbeat',
      score: !scheduler || scheduler.status === 'UNKNOWN' ? null : scheduler.status === 'PASS' ? 100 : 0,
      detail: scheduler ? scheduler.detail : 'no signal',
    },
    {
      key: 'subsystems',
      label: 'Subsystem health',
      score: healthPct(checks),
      detail: `${checks.filter((c) => c.status === 'PASS').length} passing / ${
        checks.filter((c) => c.status === 'FAIL').length
      } failing`,
    },
  ].map((c) => ({ ...c, weight: CONFIDENCE_WEIGHTS[c.key] }));

  const applicable = components.filter((c) => c.score != null);
  const weightSum = applicable.reduce((s, c) => s + c.weight, 0) || 1;
  const score = Math.round(applicable.reduce((s, c) => s + c.score * c.weight, 0) / weightSum);
  return { score, components };
}

// --- scheduler info ---------------------------------------------------------------
export async function schedulerInfo(ctx, { now = new Date(), check = null } = {}) {
  const crons = Object.entries(ctx.crons || {}).map(([name, expr]) => {
    const next = cronNext(expr, now);
    return { name, cron: expr, nextRun: next ? next.toISOString() : null };
  });
  const last = ctx.opsStore ? await ctx.opsStore.list({ origin: 'cron', limit: 5 }) : [];
  // The caller's own Scheduler check, when it has one: the same two reads.
  check = check || (await schedulerCheck(ctx, { now }));
  return { crons, lastRuns: last, healthy: check.status === 'PASS' ? true : check.status === 'FAIL' ? false : null, detail: check.detail };
}

// Minimal 5-field cron "next fire" (UTC, minute resolution, 28-day scan cap —
// plenty for weekly schedules; null for anything it can't parse).
// Day-of-week NUMBERS are ambiguous: Cloudflare counts Sunday = 1 (measured
// 2026-10-09: "2,3,5" fired Mon/Tue/Thu) while this parser, like standard
// cron, counts Sunday = 0. Production schedules therefore use day NAMES,
// which both read the same way.
const DOW_NAMES = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
export function cronNext(expr, from = new Date()) {
  return cronScan(expr, from, 1);
}

// The latest scheduled minute at or before `from` (same parser, same cap).
export function cronPrev(expr, from = new Date()) {
  return cronScan(expr, from, -1);
}

function cronScan(expr, from, direction) {
  const fields = String(expr || '').trim().split(/\s+/);
  if (fields.length !== 5) return null;
  fields[4] = fields[4].toUpperCase().replace(/\b(SUN|MON|TUE|WED|THU|FRI|SAT)\b/g, (n) => String(DOW_NAMES[n]));
  const parse = (f, min, max) => {
    const set = new Set();
    for (const part of f.split(',')) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
      if (!m) return null;
      const step = m[2] ? Number(m[2]) : 1;
      let lo = min;
      let hi = max;
      if (m[1] !== '*') {
        const [a, b] = m[1].split('-').map(Number);
        lo = a;
        hi = b === undefined ? a : b;
      }
      for (let v = lo; v <= hi; v += step) set.add(v);
    }
    return set;
  };
  const mi = parse(fields[0], 0, 59);
  const ho = parse(fields[1], 0, 23);
  const dom = parse(fields[2], 1, 31);
  const mo = parse(fields[3], 1, 12);
  const dow = parse(fields[4], 0, 6);
  if (!mi || !ho || !dom || !mo || !dow) return null;
  const d = new Date(from);
  d.setUTCSeconds(0, 0);
  // Next: strictly after `from`. Previous: the minute `from` is in counts.
  if (direction > 0) d.setUTCMinutes(d.getUTCMinutes() + 1);
  const domAll = fields[2] === '*';
  const dowAll = fields[4] === '*';
  for (let i = 0; i < 40320; i++) {
    // standard cron OR-semantics when both day fields are restricted
    const dayOk =
      domAll && dowAll
        ? true
        : domAll
          ? dow.has(d.getUTCDay())
          : dowAll
            ? dom.has(d.getUTCDate())
            : dom.has(d.getUTCDate()) || dow.has(d.getUTCDay());
    if (mo.has(d.getUTCMonth() + 1) && dayOk && ho.has(d.getUTCHours()) && mi.has(d.getUTCMinutes())) return d;
    d.setUTCMinutes(d.getUTCMinutes() + direction);
  }
  return null;
}

// --- self test -------------------------------------------------------------------
// The deep probe run (the console's Run Self Test button): everything the
// health grid checks PLUS live round-trips — an object-store write/read/delete
// and, when the connector is bound, one real search call.
export async function selfTest(ctx, { now = new Date() } = {}) {
  const t0 = Date.now();
  const storeRows = await computeStoreRows(ctx, { now });
  const checks = await subsystemChecks(ctx, { storeRows, now });

  // Object-store round-trip under the console's own prefix.
  const probe = async () => {
    const key = 'ops/selftest-probe';
    const payload = new TextEncoder().encode(String(t0));
    await ctx.objectStore.put(key, payload, { contentType: 'text/plain' });
    const back = await ctx.objectStore.get(key);
    await ctx.objectStore.delete?.(key);
    if (!back || new TextDecoder().decode(back.bytes) !== String(t0)) {
      throw new Error('round-trip mismatch');
    }
  };
  const kvIdx = checks.findIndex((c) => c.name === 'KV');
  const rt0 = Date.now();
  try {
    await probe();
    checks[kvIdx] = { name: 'KV', status: 'PASS', ms: Date.now() - rt0, detail: 'write/read/delete round-trip' };
  } catch (err) {
    checks[kvIdx] = { name: 'KV', status: 'FAIL', ms: Date.now() - rt0, detail: String(err.message || err) };
  }

  // Live search probe (one connector subrequest) — only in the explicit self
  // test, never on dashboard loads.
  if (ctx.searchClient) {
    const sIdx = checks.findIndex((c) => c.name === 'Search');
    const st0 = Date.now();
    try {
      await ctx.searchClient.search('panda', 'milk');
      checks[sIdx] = { name: 'Search', status: 'PASS', ms: Date.now() - st0, detail: 'live query ok' };
    } catch (err) {
      checks[sIdx] = { name: 'Search', status: 'FAIL', ms: Date.now() - st0, detail: String(err.message || err) };
    }
  }

  return {
    checks,
    healthPct: healthPct(checks),
    storeRows,
    confidence: systemConfidence({ storeRows, checks }),
    elapsedMs: Date.now() - t0,
  };
}

// --- Operations Center reads (Ops plan §1,§4–§7) --------------------------------
// The same discipline as everything above: pure orchestration over the store
// interfaces, zero writes, zero external fetches. The audit-timeline `detail`
// column comes back as a JSON string (opsStore serializes it); parse defensively.

function parseDetail(row) {
  if (!row || row.detail == null) return {};
  if (typeof row.detail === 'object') return row.detail;
  try {
    return JSON.parse(row.detail) || {};
  } catch {
    return {};
  }
}

// The audit actions that carry enrichment work, across every origin.
const ENRICH_ACTIONS = new Set(['enrich', 'cron:enrich', 'ops:enrich']);

// Audit rows of the given actions, newest first, ONE READ PER ACTION. A shared
// newest-N window cannot answer "what did action X do today": the price lanes
// write three rows a minute, so 200 rows cover about an hour and everything
// rarer than that falls out. `truncatedAt` is the newest "oldest row" among
// the reads that came back full — before it, the lists are incomplete.
async function auditRowsFor(opsStore, actions, { limit = 50, origin = '' } = {}) {
  if (!opsStore) return { rows: [], truncatedAt: null };
  let truncatedAt = null;
  const lists = await Promise.all([...actions].map(async (action) => {
    const got = await opsStore.list({ action, origin, limit }).catch(() => []);
    if (got.length >= limit) {
      const oldest = Date.parse(got[got.length - 1].ts);
      if (Number.isFinite(oldest) && (truncatedAt == null || oldest > truncatedAt)) truncatedAt = oldest;
    }
    // Filtered again here: a store that ignores `action` must not triple-count.
    return got.filter((r) => r.action === action);
  }));
  const rows = lists.flat().sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return { rows, truncatedAt };
}

// Average offers/hour vision has enriched over a trailing window, from the
// audit rows' own `detail.enriched` counters. null when nothing ran in-window
// (so ETA reads "n/a" rather than dividing by zero). When a read came back
// full before reaching the window's start (a background job writes a row a
// minute), the rate is taken over the hours the rows really cover. It used to
// read the newest 200 rows of EVERY action — about an hour — and divide by 24.
const ENRICH_RATE_ROWS = 400;
export async function enrichRate(ctx, { now = new Date(), windowHours = 24, audit = null } = {}) {
  if (!ctx.opsStore) return { perHour: null, enriched: 0, windowHours };
  const { rows, truncatedAt } = audit
    || (await auditRowsFor(ctx.opsStore, ENRICH_ACTIONS, { limit: ENRICH_RATE_ROWS }));
  const since = Math.max(now.getTime() - windowHours * 3600 * 1000, truncatedAt ?? 0);
  const hours = Math.max((now.getTime() - since) / 3600000, 1 / 60);
  let enriched = 0;
  for (const r of rows) {
    if (Date.parse(r.ts) < since) continue;
    enriched += Number(parseDetail(r).enriched) || 0;
  }
  return {
    perHour: enriched > 0 ? Math.round((enriched / hours) * 10) / 10 : null,
    enriched,
    windowHours: Math.round(hours * 10) / 10,
  };
}

// §1 Vision Progress: the live enrichment dashboard in one read.
export async function visionProgress(ctx, { now = new Date() } = {}) {
  const today = todayISO(now);
  // The enrichment audit rows, read by action (see auditRowsFor): the rate,
  // the last cron fire and the worker heuristic all come from these. The
  // newest-30 window they used to share held ten minutes of price-lane rows,
  // so "Last enrich cron" read "never" between fires.
  const [offers, cov, products, sightings, audit, recentRows] = await Promise.all([
    ctx.offerStore ? ctx.offerStore.counts(today) : Promise.resolve({ total: 0, current: 0, stores: 0 }),
    ctx.enrichStore ? ctx.enrichStore.coverage(today) : Promise.resolve(null),
    ctx.registryStore ? ctx.registryStore.productCount() : Promise.resolve(0),
    ctx.registryStore ? ctx.registryStore.sightingsCount() : Promise.resolve(0),
    auditRowsFor(ctx.opsStore, ENRICH_ACTIONS, { limit: ENRICH_RATE_ROWS }),
    // Every action, newest first: only the provider-limit signal below.
    ctx.opsStore ? ctx.opsStore.list({ limit: 30 }).catch(() => []) : Promise.resolve([]),
  ]);
  const rate = await enrichRate(ctx, { now, audit });
  const lastCronEnrich = audit.rows.find((r) => r.action === 'cron:enrich') || null;
  const nextEnrich = cronNext(ctx.crons?.enrich, now);

  // Worker status heuristic: an enrich audit row younger than 2 minutes means a
  // drain is (or just was) in flight. The console's own client-driven drain
  // sets its state locally; this catches the cron path too.
  const recentEnrich = audit.rows[0] || null;
  const running = !!recentEnrich && now.getTime() - Date.parse(recentEnrich.ts) < 120000;

  // Provider rate-limit surface (Vision Milestone 2 §3). The free-tier quota is
  // ACCOUNT-SPECIFIC and unpublished, so the only ground truth is what Mistral
  // returned at runtime (a 429 + its headers). Surface the most recent one — the
  // active job row first (freshest), else the newest enrich audit detail — with
  // a computed resume time, so the console shows the real limit/remaining/reset
  // and expected resume instead of a silent stall. The account's CONFIGURED
  // quota lives in Mistral's Admin Console → Limits (a static note in the UI).
  const job = ctx.visionJobStore ? await ctx.visionJobStore.get().catch(() => null) : null;
  let providerLimit = job?.provider_limit || null;
  if (!providerLimit) {
    for (const r of recentRows) {
      const d = parseDetail(r);
      if (d && d.providerLimit) { providerLimit = d.providerLimit; break; }
      const limitedKey = d?.keyUsage?.find((key) =>
        key?.rateLimit && (key.status === 'limited' || key.status === 'restricted'));
      if (limitedKey) {
        providerLimit = {
          ...limitedKey.rateLimit,
          category: limitedKey.restrictionCategory ||
            (Number(limitedKey.rateLimit.limitRequestsMinute) === 0
              ? 'request_allowance_zero'
              : limitedKey.rateLimit.category || 'unknown_429'),
        };
        break;
      }
    }
  }
  let resumeAt = null;
  if (providerLimit && providerLimit.retryAfter != null && providerLimit.observedAt) {
    resumeAt = new Date(Date.parse(providerLimit.observedAt) + providerLimit.retryAfter * 1000).toISOString();
  }

  const remaining = cov ? cov.remaining : 0;
  return {
    offers: { current: offers.current, total: offers.total, stores: offers.stores },
    withCrop: cov ? cov.withCrop : 0,
    attempted: cov ? cov.attempted : 0,
    // Enrichment and Verification are independent stages. Enriched means the
    // basic name+price contract passed (including a later Stage-2 rescue), while
    // verified means two normalized observations matched.
    enriched: cov ? cov.enriched : 0,
    stageOneEnriched: cov ? cov.enriched : 0,
    verified: cov ? (cov.verified || 0) : 0,
    servable: cov ? cov.servable : 0,
    declined: cov ? cov.declined : 0,
    remaining,
    coverage: cov ? cov.coverage : null,
    registryProducts: products,
    sightings,
    queueDepth: remaining,
    rate: rate.perHour,
    etaHours: rate.perHour && remaining > 0 ? Math.round((remaining / rate.perHour) * 10) / 10 : null,
    lastCron: lastCronEnrich
      ? { ts: lastCronEnrich.ts, ok: !!lastCronEnrich.ok, elapsedMs: lastCronEnrich.elapsed_ms, detail: parseDetail(lastCronEnrich) }
      : null,
    nextCron: nextEnrich ? nextEnrich.toISOString() : null,
    worker: running ? 'running' : 'idle',
    // Background Manual Vision job snapshot (§2) + provider rate-limit surface (§3).
    job: job || null,
    providerLimit: providerLimit || null,
    resumeAt,
    generatedAt: now.toISOString(),
  };
}

// §4 Queue Monitor: the vision backlog + the resolution verdict breakdown.
export async function queueSnapshot(ctx, { now = new Date() } = {}) {
  const today = todayISO(now);
  const [debris, verdicts, rstats] = await Promise.all([
    ctx.enrichStore ? ctx.enrichStore.countDebris(today) : Promise.resolve(0),
    ctx.enrichStore ? ctx.enrichStore.verdictCounts().catch(() => ({})) : Promise.resolve({}),
    ctx.registryStore ? ctx.registryStore.stats().catch(() => ({ bands: {} })) : Promise.resolve({ bands: {} }),
  ]);
  const v = (k) => Number(verdicts[k]) || 0;
  const deferred = v('declined') + v('low_corroboration') + v('too_few_tokens') + v('or_deal');
  return {
    vision: { queued: debris },
    resolution: {
      unresolved: v('unresolved'),
      minted: v('minted'),
      declined: v('declined'),
      low_corroboration: v('low_corroboration'),
      too_few_tokens: v('too_few_tokens'),
      or_deal: v('or_deal'),
      deferred,
    },
    bands: rstats.bands || {},
    generatedAt: now.toISOString(),
  };
}

// --- S5.7 · Recovery Queue snapshot (C-8, C-9) ------------------------------
// THE ONE READ the Recovery panel needs, and the number C-8 hands the operator.
//
// Everything here is processor-agnostic by construction: the processor list
// comes from the REGISTRY (so a processor added tomorrow appears with no change
// to this function), and the effectiveness table comes from the attempt history
// keyed by opaque id (so it gains a row the first time an unknown processor
// runs). Nothing in this file names a processor.
//
// WHY PER-CONDITION AND NOT A TOTAL. Queue depth alone cannot distinguish a
// well-tuned gate from one rejecting everything for a single reason, which is
// exactly the judgement an operator has to make before authorising spend. The
// buckets OVERLAP — an offer missing two conditions is counted in both — so
// they must never be summed. `onlyCondition` (from acceptanceSummary) is the
// actionable companion: offers a SINGLE condition is keeping out.
export async function recoverySnapshot(ctx, { now = new Date() } = {}) {
  const today = todayISO(now);
  const queue = ctx.recoveryQueue;
  if (!queue) {
    return { available: false, reason: 'recovery_queue_unavailable', generatedAt: now.toISOString() };
  }
  // A missing migration is a NORMAL state to render, not an error: the feature
  // ships ahead of the migration by design, and the panel must say so plainly
  // rather than showing zeros that look like an empty queue.
  if (!(await queue.ready().catch(() => false))) {
    return {
      available: false,
      reason: 'migration_missing',
      message: 'Recovery Queue migration has not been applied — nothing is being queued yet.',
      generatedAt: now.toISOString(),
    };
  }
  const [depth, effectiveness, acceptance] = await Promise.all([
    queue.depth({ currentOn: today }).catch(() => ({ byStatus: {}, byMissingCondition: {}, total: 0 })),
    queue.effectiveness().catch(() => ({})),
    ctx.enrichStore?.acceptanceSummary
      ? ctx.enrichStore.acceptanceSummary().catch(() => null)
      : Promise.resolve(null),
  ]);
  return {
    available: true,
    depth,
    // Per processor: attempts, and how many of them actually produced a
    // servable canonical product. THE number that should drive recovery spend —
    // and the reason a processor cannot be judged by its own self-report.
    effectiveness,
    acceptance,
    generatedAt: now.toISOString(),
  };
}

// Price Monitoring rounds write no audit row: their durable record is
// watch_runs, one row per watch per 07:00/19:00 Riyadh slot. Newest slot
// first; `minAgeMs` skips a slot still inside its main round. A slot's
// elapsedMs (scheduled -> last watch settled) exists once nothing is open.
const WATCH_SLOT_LOOKBACK_MS = 5 * 24 * 3600 * 1000;
export async function watchSlots(db, { now = new Date(), minAgeMs = 0, limit = 1 } = {}) {
  if (!db) return [];
  const { results } = await db.prepare(
    `SELECT slot_key, MIN(scheduled_at) AS scheduled_at, COUNT(*) AS total,
            SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN status = 'incomplete' THEN 1 ELSE 0 END) AS incomplete,
            MAX(completed_at) AS last_completed_at
       FROM watch_runs
      WHERE scheduled_at <= ? AND scheduled_at >= ?
      GROUP BY slot_key ORDER BY MIN(scheduled_at) DESC LIMIT ?`,
  ).bind(
    new Date(now.getTime() - minAgeMs).toISOString(),
    new Date(now.getTime() - WATCH_SLOT_LOOKBACK_MS).toISOString(),
    Math.max(1, Math.min(Number(limit) || 1, 20)),
  ).all();
  return (results || []).map((r) => {
    const total = Number(r.total || 0);
    const completed = Number(r.completed || 0);
    const incomplete = Number(r.incomplete || 0);
    const open = total - completed - incomplete;
    const span = r.last_completed_at ? Date.parse(r.last_completed_at) - Date.parse(r.scheduled_at) : NaN;
    return {
      slot: r.slot_key,
      scheduledAt: r.scheduled_at,
      total,
      completed,
      incomplete,
      open,
      elapsedMs: open === 0 && Number.isFinite(span) && span >= 0 ? span : null,
    };
  });
}

// §5 Cron Monitor: every scheduled task with its last run, next fire, and a
// short execution log — from the rows each schedule REALLY writes. A name
// mapped to an action nothing records reads "no runs" forever: `cron:watches`,
// `cron:maintenance` and `cron:visionDrain` all did. enrich and verification
// write only on fires that had work; brochureResume is its per-store children;
// visionDrain is the Background Vision job's fires (origin ops, detail.job);
// watches come from watch_runs, not the audit log. crons.test.mjs holds every
// name in crons.js CRONS to an entry here.
export const CRON_SOURCE = {
  pipeline: { action: PIPELINE_ACTION },
  maintenance: { action: 'registry:maintain' },
  enrich: { action: 'cron:enrich' },
  verification: { action: 'cron:vision-verification' },
  brochureResume: { action: 'ingest:brochures' },
  visionDrain: { action: 'enrich', origin: 'ops', limit: 40, match: (detail) => detail.job === 'vision' },
  retention: { action: 'cron:retention' },
  digest: { action: 'cron:digest' },
  backup: { action: 'cron:backup' },
  minimarts: { action: 'cron:minimarts' },
  tapboxRecheck: { action: 'cron:tapboxRecheck' },
  staleRecheck: { action: 'cron:staleRecheck' },
  brandLinks: { action: 'cron:brandLinks' },
  refile: { action: 'cron:refile' },
  priceFallback: { action: 'price-fallback' },
  watches: { action: 'watch_runs', watchRounds: true },
};
const CRON_LOG_ROWS = 8;

async function cronRuns(ctx, source, now) {
  if (source.watchRounds) {
    const slots = await watchSlots(ctx.db, { now, limit: CRON_LOG_ROWS }).catch(() => []);
    return slots.map((s) => ({
      ts: s.scheduledAt,
      // Judged on what settled: an open watch is still on its minute retries.
      ok: s.incomplete === 0,
      elapsedMs: s.elapsedMs,
      failed: s.incomplete,
      error: s.incomplete ? `${s.incomplete} of ${s.total} watch(es) incomplete` : null,
      detail: { slot: s.slot, total: s.total, completed: s.completed, incomplete: s.incomplete, open: s.open },
    }));
  }
  if (!ctx.opsStore) return [];
  // One read per action: a shared newest-200 window was filled by the price
  // drain and the resume children, so the weekly pipeline fell out of it.
  const rows = await ctx.opsStore
    .list({ origin: source.origin || 'cron', action: source.action, limit: source.limit || CRON_LOG_ROWS })
    .catch(() => []);
  return rows
    .filter((r) => r.action === source.action)
    .map((r) => ({
      ts: r.ts,
      ok: !!r.ok,
      elapsedMs: r.elapsed_ms,
      failed: r.failed,
      error: r.error,
      detail: parseDetail(r),
    }))
    .filter((r) => !source.match || source.match(r.detail))
    .slice(0, CRON_LOG_ROWS);
}

export async function cronMonitor(ctx, { now = new Date() } = {}) {
  const schedules = Object.entries(ctx.crons || {}).map(([name, expr]) => [
    name,
    expr,
    CRON_SOURCE[name] || { action: `cron:${name}` },
  ]);
  const runLists = await Promise.all(schedules.map(([, , source]) => cronRuns(ctx, source, now)));
  const crons = schedules.map(([name, expr, source], index) => {
    const runs = runLists[index];
    const next = cronNext(expr, now);
    return {
      name,
      cron: expr,
      action: source.action,
      nextRun: next ? next.toISOString() : null,
      last: runs[0] || null,
      runs: runs.map(({ ts, ok, elapsedMs, error, detail }) => ({ ts, ok, elapsedMs, error, detail })),
    };
  });
  return { crons, generatedAt: now.toISOString() };
}

// Map a subsystem PASS/FAIL/UNCONFIGURED/UNKNOWN to a pipeline stage verdict.
function stageStatus(check) {
  if (!check) return 'warn';
  if (check.status === 'PASS') return 'healthy';
  if (check.status === 'FAIL') return 'fail';
  return 'warn'; // UNCONFIGURED / UNKNOWN
}

// §6 Pipeline Health: the seven stages, each healthy|warn|fail with throughput
// and last execution. The three stages that mirror a health-grid check (Offers
// Engine, Price History, Search) are judged by the grid's own rules from the
// counts this function reads anyway. It used to build the whole grid for
// them: every store's status plus eight subsystem probes, a second time on
// each console load, to use three results that never depended on the stores.
export async function pipelineHealth(ctx, { now = new Date() } = {}) {
  const today = todayISO(now);
  const cronRowsFor = (action) => (ctx.opsStore
    ? ctx.opsStore.list({ origin: 'cron', action, limit: 1 }).catch(() => [])
    : Promise.resolve([]));
  const [offers, cov, verdicts, rstats, hist, fanoutRows, enrichRows] = await Promise.all([
    ctx.offerStore ? ctx.offerStore.counts(today).catch(() => null) : Promise.resolve(null),
    ctx.enrichStore ? ctx.enrichStore.coverage(today) : Promise.resolve(null),
    ctx.enrichStore ? ctx.enrichStore.verdictCounts().catch(() => ({})) : Promise.resolve({}),
    ctx.registryStore ? ctx.registryStore.stats().catch(() => null) : Promise.resolve(null),
    ctx.historyStore ? ctx.historyStore.counts().catch(() => null) : Promise.resolve(null),
    cronRowsFor('cron:fanout'),
    cronRowsFor('cron:enrich'),
  ]);
  const cronRows = [...fanoutRows, ...enrichRows];
  // Same verdicts as subsystemChecks (status.test.mjs holds the two together).
  const gridChecks = {
    'Offers Engine': !ctx.offerStore
      ? { status: 'FAIL', detail: 'no offer store bound' }
      : !offers
        ? { status: 'FAIL', detail: 'offer counts unavailable' }
        : !offers.current
          ? { status: 'FAIL', detail: 'no current offers held' }
          : { status: 'PASS', detail: `${offers.current} current offers across ${offers.stores} stores` },
    'Price History': !ctx.historyStore
      ? { status: 'FAIL', detail: 'no history store bound' }
      : !hist
        ? { status: 'FAIL', detail: 'history counts unavailable' }
        : { status: 'PASS', detail: `${hist.identities} identities · ${hist.points} points` },
    Search: ctx.searchClient
      ? { status: 'PASS', detail: 'connector bound' }
      : { status: 'UNCONFIGURED', detail: 'CONNECTOR binding missing' },
  };
  const byName = (n) => gridChecks[n];
  const lastOf = (action) => {
    const r = cronRows.find((x) => x.action === action);
    return r ? r.ts : null;
  };
  const v = (k) => Number(verdicts[k]) || 0;
  // A partial stats object must read as "unavailable", not throw and blank
  // the whole Pipeline card.
  const products = rstats?.products || null;
  const bands = rstats?.bands || {};
  const totalSightings = Object.values(bands).reduce((s, n) => s + (Number(n) || 0), 0);

  // Vision-stage verdict from coverage: fail if eligible offers exist but none
  // attempted; warn while a backlog remains; healthy once caught up.
  const visionStatus = !cov || cov.withCrop === 0
    ? 'warn'
    : cov.attempted === 0
      ? 'fail'
      : cov.remaining > 0
        ? 'warn'
        : 'healthy';

  const stages = [
    {
      name: 'OCR',
      status: stageStatus(byName('Offers Engine')),
      throughput: `${offers?.current || 0} current offers`,
      lastAt: lastOf('cron:fanout'),
      detail: byName('Offers Engine')?.detail || '',
    },
    {
      name: 'Vision',
      status: visionStatus,
      throughput: cov ? `${cov.attempted}/${cov.withCrop} read · ${cov.remaining} queued` : 'no eligible offers',
      lastAt: lastOf('cron:enrich'),
      detail: cov && cov.coverage != null ? `${cov.coverage}% coverage · ${cov.servable} servable` : '',
    },
    {
      name: 'Resolve',
      status: v('unresolved') > 0 ? 'warn' : 'healthy',
      throughput: `${v('minted')} minted · ${v('unresolved')} unresolved`,
      lastAt: lastOf('cron:enrich'),
      detail: `deferred ${v('declined') + v('low_corroboration') + v('too_few_tokens') + v('or_deal')}`,
    },
    {
      name: 'Registry',
      status: products ? (products.flagged > 0 ? 'warn' : 'healthy') : 'warn',
      throughput: products ? `${products.active} active products` : 'unavailable',
      lastAt: lastOf('cron:enrich'),
      detail: products ? `${products.dormant} dormant · ${products.flagged} flagged` : '',
    },
    {
      name: 'Sightings',
      status: !rstats || (bands.review || 0) > (totalSightings * 0.25) ? 'warn' : 'healthy',
      throughput: rstats ? `${totalSightings} sightings` : 'unavailable',
      lastAt: lastOf('cron:enrich'),
      detail: rstats
        ? `auto ${bands.auto || 0} · review ${bands.review || 0} · created ${bands.created || 0}`
        : '',
    },
    {
      name: 'Price History',
      status: stageStatus(byName('Price History')),
      throughput: hist ? `${hist.identities} identities · ${hist.points} points` : 'unavailable',
      lastAt: lastOf('cron:fanout'),
      detail: byName('Price History')?.detail || '',
    },
    {
      name: 'Search',
      status: stageStatus(byName('Search')),
      throughput: byName('Search')?.detail || '',
      lastAt: null,
      detail: byName('Search')?.detail || '',
    },
  ];
  return { stages, generatedAt: now.toISOString() };
}

// §7 Diagnostics: the latencies a Worker CAN measure — probe round-trips + the
// audit log's own elapsed_ms by stage + how long the oldest offer has waited in
// the vision queue. Metrics with no Worker runtime API are named, not faked.
// Each group lists the actions that are REALLY written: resolve children
// record only failures, so the console's own `ops:resolve` runs are the
// signal, and watch rounds are timed from watch_runs (nothing ever wrote the
// `cron:watches` / `ops:watches` rows the old groups looked for).
const LATENCY_GROUPS = {
  ingest: ['ingest', 'ingest:offers', 'ingest:brochures', PIPELINE_ACTION],
  vision: [...ENRICH_ACTIONS],
  resolve: ['resolve', 'ops:resolve'],
};
const LATENCY_ROWS = 50;

// One timed read of a store; null when it throws or is not bound.
async function probeMs(fn) {
  const t0 = Date.now();
  try {
    await fn();
    return Date.now() - t0;
  } catch {
    return null;
  }
}

export async function latencyStats(ctx, { now = new Date() } = {}) {
  const today = todayISO(now);
  const average = (values) => (values.length
    ? Math.round(values.reduce((s, x) => s + x, 0) / values.length)
    : null);
  // Per action, like the Cron Monitor: the old shared newest-200 window was an
  // hour of price-lane rows, so these averages read "—". The two probes are
  // timed directly — the whole health grid (every store's coverage) was being
  // computed only to read these two numbers.
  const groupAvg = async (actions) => {
    const { rows } = await auditRowsFor(ctx.opsStore, actions, { limit: LATENCY_ROWS });
    return average(rows.filter((r) => r.elapsed_ms != null).map((r) => Number(r.elapsed_ms)));
  };
  const [d1, kv, ingest, vision, resolve, slots, oldest] = await Promise.all([
    probeMs(() => ctx.metadataStore.existsByChecksum('sha256:ops-probe')),
    probeMs(() => {
      if (!ctx.objectStore) throw new Error('no object store bound');
      return ctx.objectStore.get('ops/never-written-probe');
    }),
    groupAvg(LATENCY_GROUPS.ingest),
    groupAvg(LATENCY_GROUPS.vision),
    groupAvg(LATENCY_GROUPS.resolve),
    watchSlots(ctx.db, { now, limit: CRON_LOG_ROWS }).catch(() => []),
    ctx.offerStore?.oldestUnenrichedAge
      ? ctx.offerStore.oldestUnenrichedAge(today).catch(() => null)
      : Promise.resolve(null),
  ]);
  return {
    probes: { d1, kv },
    latency: {
      ingest,
      vision,
      resolve,
      // Scheduled -> last watch settled, over the recent settled rounds.
      watches: average(slots.filter((s) => s.elapsedMs != null).map((s) => s.elapsedMs)),
    },
    queueAgeMs: oldest ? Math.max(0, now.getTime() - Date.parse(oldest)) : null,
    notInstrumented: ['Worker CPU usage', 'Cache hit rate', 'KV quota usage'],
    generatedAt: now.toISOString(),
  };
}
