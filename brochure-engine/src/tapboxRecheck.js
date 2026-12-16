// tapboxRecheck.js — the hourly tap-box re-check (owner 2026-12-16: "yes add
// the hourly re-check").
//
// D4D publishes a flyer's pages first and marks its products (the offers feed
// and each page's tap boxes) hours later. A flyer collected in between is
// stored with NO tap boxes, and until this check only the next Monday–Thursday
// 06:00 UTC pipeline (or an ops run) re-read it: a flyer saved early on a
// Thursday afternoon stayed untappable until Monday. On 2026-12-15/16 that was
// Carrefour 817220 (64 pages), Al Madina, Mark & Save, five Al Wafa flyers and
// Lulu USA Fest — all tagged by D4D within hours, all untappable on the phone.
//
// Once an hour (the */2 resume tick at minute RECHECK_MINUTE) this finds every
// current D4D image flyer whose stored snapshot has no tap box, asks that
// flyer's D4D page (one request each) whether it has tap boxes now, and when
// it does, dispatches the store's normal ingest — the cron fan-out's own
// child — which brings the products and rewrites the tap boxes of every flyer
// the store holds (d4dResumable re-reads each flyer page and re-finalizes it).
// A store already collecting is left to the */2 resume tick. A flyer D4D never
// tags (Tamimi's coupon flyers) costs one request an hour until it ends.
// Nothing is written here but one audit row per tick (the Cron Monitor's).

import { flyerRefFromUrl, parseHotspots } from './hotspots.js';

export const RECHECK_MINUTE = 16; // '16 * * * *' — crons.js CRONS.tapboxRecheck
export const RECHECK_MAX_FLYERS = 16; // D4D page requests per tick, at most

const HEADERS = {
  'User-Agent': 'BrochureEngine/0.1 (+https://github.com/tamamoooo-dev)',
  Accept: 'text/html',
};

export function isTapboxRecheckTick(scheduledMs) {
  return new Date(scheduledMs).getUTCMinutes() === RECHECK_MINUTE;
}

function snapshotSpots(object) {
  if (!object) return 0;
  try {
    const pages = JSON.parse(new TextDecoder().decode(object.bytes)).pages || [];
    return pages.reduce((n, p) => n + (Array.isArray(p.spots) ? p.spots.length : 0), 0);
  } catch {
    return 0; // a corrupt snapshot reads as none, like the viewer
  }
}

// Current D4D image flyers stored without a single tap box, oldest first.
export async function untappedFlyers(ctx, { today, registry }) {
  const rows = await ctx.metadataStore.listCurrent();
  const candidates = rows.filter((row) =>
    row.source_type === 'images'
    && registry[row.store]
    && /(^|\.)d4donline\.com\//.test(String(row.source_url || '').replace(/^https?:\/\//, ''))
    && flyerRefFromUrl(row.source_url)
    && !(row.valid_to && row.valid_to < today));
  const out = [];
  for (const row of candidates) {
    const snap = await ctx.objectStore.get(`brochures/${row.storage_key}/hotspots.json`);
    if (snapshotSpots(snap) === 0) out.push(row);
  }
  out.sort((a, b) => String(a.detected_at || '').localeCompare(String(b.detected_at || '')));
  return out;
}

// Tap boxes D4D's flyer page carries now (0 when it has none or cannot be read).
export async function d4dTapboxes(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`d4d flyer page -> HTTP ${res.status}`);
  return parseHotspots(await res.text()).reduce((n, p) => n + (p.spots || []).length, 0);
}

export async function runTapboxRecheck(ctx, {
  registry,
  dispatchStore,
  fetchImpl = fetch,
  now = Date.now(),
  maxFlyers = RECHECK_MAX_FLYERS,
} = {}) {
  const startedAt = new Date(now).toISOString();
  const today = startedAt.slice(0, 10);
  const untapped = await untappedFlyers(ctx, { today, registry });
  const collecting = new Set(
    ctx.collectionStore?.listPending
      ? (await ctx.collectionStore.listPending(50)).map((job) => job.store)
      : [],
  );
  const flyers = [];
  const due = new Set();
  for (const row of untapped.slice(0, maxFlyers)) {
    const flyer = { id: row.id, store: row.store, flyerRef: flyerRefFromUrl(row.source_url), d4dTapboxes: null };
    flyers.push(flyer);
    if (collecting.has(row.store)) {
      flyer.skipped = 'collecting';
      continue;
    }
    try {
      flyer.d4dTapboxes = await d4dTapboxes(row.source_url, fetchImpl);
    } catch (err) {
      flyer.error = err?.message || String(err);
      continue;
    }
    if (flyer.d4dTapboxes > 0) due.add(row.store);
  }
  const stores = [];
  for (const store of due) {
    try {
      await dispatchStore(store);
      stores.push({ store, ok: true });
    } catch (err) {
      stores.push({ store, ok: false, error: err?.message || String(err) });
    }
  }
  const report = {
    startedAt,
    untapped: untapped.length,
    checked: flyers.filter((f) => f.d4dTapboxes != null).length,
    dispatched: stores.length,
    failed: stores.filter((s) => !s.ok).length,
    flyers,
    stores,
  };
  if (ctx.opsStore) {
    await ctx.opsStore
      .record({
        ts: startedAt,
        action: 'cron:tapboxRecheck',
        origin: 'cron',
        stores: report.dispatched,
        ok: report.failed === 0 && !flyers.some((f) => f.error),
        failed: report.failed,
        elapsed_ms: Date.now() - now,
        error: stores.find((s) => !s.ok)?.error || flyers.find((f) => f.error)?.error || null,
        detail: {
          untapped: report.untapped,
          checked: report.checked,
          dispatched: stores.map((s) => s.store),
          flyers: flyers.map((f) => `${f.store} ${f.flyerRef}: ${f.skipped || f.error || `${f.d4dTapboxes} on D4D`}`),
        },
      })
      .catch(() => {});
  }
  return report;
}
