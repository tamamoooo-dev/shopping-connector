// staleRecheck.js — Wednesday's stale-store check (owner 2026-12-16: "add 2
// hours check for any stale store on WED").
//
// Wednesday is when most stores' new flyers land on D4D, often after the
// 06:00 UTC pipeline has already looked. A store whose flyers have all ended
// and whose new one was not there yet stays STALE until the next pipeline day
// (or an ops run). Every 2 hours through Wednesday (UTC, the */2 resume tick
// at minute STALE_MINUTE: 03:46 Wednesday to 01:46 Thursday in Riyadh) this
// computes the store rows exactly as the Ops Console does and dispatches the
// normal store ingest for every store it shows as STALE. FAIL, NO_FLYER and
// PUBLISHING stores are left alone (Retry Failed and the resume tick own them).
// One cron:staleRecheck audit row per run.

import { computeStoreRows } from './ops/status.js';

export const STALE_MINUTE = 46; // '46 */2 * * WED' — crons.js CRONS.staleRecheck

export function isStaleRecheckTick(scheduledMs) {
  const at = new Date(scheduledMs);
  return at.getUTCDay() === 3 && at.getUTCHours() % 2 === 0 && at.getUTCMinutes() === STALE_MINUTE;
}

export async function runStaleRecheck(ctx, { dispatchStore, now = Date.now() } = {}) {
  const startedAt = new Date(now).toISOString();
  const rows = await computeStoreRows(ctx, { now: new Date(now) });
  const stale = rows.filter((row) => row.status === 'STALE').map((row) => row.store);
  const stores = [];
  for (const store of stale) {
    try {
      await dispatchStore(store);
      stores.push({ store, ok: true });
    } catch (err) {
      stores.push({ store, ok: false, error: err?.message || String(err) });
    }
  }
  const report = { startedAt, stale, dispatched: stores.length, failed: stores.filter((s) => !s.ok).length, stores };
  if (ctx.opsStore) {
    await ctx.opsStore
      .record({
        ts: startedAt,
        action: 'cron:staleRecheck',
        origin: 'cron',
        stores: report.dispatched,
        ok: report.failed === 0,
        failed: report.failed,
        elapsed_ms: Date.now() - now,
        error: stores.find((s) => !s.ok)?.error || null,
        detail: { stale, dispatched: stores.filter((s) => s.ok).map((s) => s.store) },
      })
      .catch(() => {});
  }
  return report;
}
