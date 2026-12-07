// priceAlert/schedule.js — rounds, index passes and the flyer pass
// (PRICE-ALERT.md §8). Every job holds a D1 lease; every write is idempotent.
//
//   minute tick  → rounds: one durable row per (watch, slot); ≤3 claimed a
//                  minute, each in a SELF child; a failed store retries a
//                  minute later; after 15 attempts the round completes with
//                  the stores that answered.
//                → passes: index (creation, weekly, check now) and flyers
//                  (new flyer offers), ≤2 a minute, SELF children.
//                → flyer pass: offers Vision served since the watermark,
//                  matched in memory against every active watch.

import { latestRiyadhSlot } from '../watchPlan.js';
import { marketDate } from '../marketDate.js';
import { coreTokens } from './identity.js';
import { flyerEntry } from './sources.js';
import { sweepWatch } from './sweep.js';
import { pushProfile } from './push.js';

export const ROUND_CLAIM_LIMIT = 3;
export const PASS_CLAIM_LIMIT = 2;
export const PARTIAL_AFTER_ATTEMPTS = 15;
export const INDEX_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
export const INDEX_RETRY_MS = 5 * 60 * 1000;
export const INDEX_MAX_PASSES = 8;
export const CHECK_NOW_GAP_MS = 10 * 60 * 1000;
export const FLYER_SCAN_LIMIT = 500;
const FLYER_LEASE_MS = 50 * 1000;

const DISPATCH_ORIGIN = 'https://brochure-engine.internal';

export function createSelfDispatcher({ self, ingestSecret }) {
  if (!self || typeof self.fetch !== 'function') throw new Error('price alerts: a SELF service binding is required');
  return async (path, ids) => {
    const res = await self.fetch(`${DISPATCH_ORIGIN}${path}?ids=${encodeURIComponent(ids.join(','))}`, {
      method: 'POST',
      headers: { 'X-Ingest-Secret': ingestSecret || '' },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${path} ${ids.join(',')} -> HTTP ${res.status}`);
    return body;
  };
}

async function notify(ctx, env, watch, result) {
  if (!(result.alerted.length || result.asked.length)) return;
  try { await pushProfile(ctx, env, watch.profileId); } catch { /* push is best effort */ }
}

// An index or flyers pass of one claimed watch (SELF child).
export async function runPass(ctx, env, { id, token, mode }, { now = new Date() } = {}) {
  const store = ctx.priceAlertStore;
  const watch = await store.getWatch(id);
  if (!watch || watch.status !== 'active') {
    if (watch) await store.releaseLease(id, token);
    return { id, status: 'inactive' };
  }
  const nowIso = now.toISOString();
  let result;
  try {
    result = await sweepWatch(ctx, watch, { mode, now });
  } catch (err) {
    const passes = watch.indexPasses + 1;
    await store.updateWatch(id, mode === 'index' ? {
      indexState: passes >= INDEX_MAX_PASSES ? 'ready' : 'failed',
      indexPasses: passes,
      indexDueAt: new Date(now.getTime() + (passes >= INDEX_MAX_PASSES ? INDEX_REFRESH_MS : INDEX_RETRY_MS)).toISOString(),
      stateJson: JSON.stringify({ ...watch.state, last: { at: nowIso, mode, error: String(err?.message || err).slice(0, 200) } }),
    } : { flyerDueAt: null });
    await store.releaseLease(id, token);
    return { id, status: 'error', error: String(err?.message || err) };
  }
  // An index pass that left listings waiting for the judge (or met a failed
  // store) is due again in 5 minutes, at most 8 times; otherwise in a week.
  const incomplete = mode === 'index' && (result.waiting > 0 || result.retryStores.length > 0);
  const passes = mode === 'index' ? watch.indexPasses + 1 : watch.indexPasses;
  const again = incomplete && passes < INDEX_MAX_PASSES;
  const fields = {
    stateJson: JSON.stringify(result.state),
    checkedAt: nowIso,
    flyerDueAt: null,
  };
  if (mode === 'index') {
    Object.assign(fields, {
      indexState: again ? 'due' : 'ready',
      indexPasses: again ? passes : 0,
      indexDueAt: new Date(now.getTime() + (again ? INDEX_RETRY_MS : INDEX_REFRESH_MS)).toISOString(),
    });
  }
  // The seed holds until the index is complete: nothing left waiting for the
  // judge and every store answered (or the passes ran out). A listing the
  // judge settles on a later pass was there at creation too: not news.
  if (watch.seedPending && mode === 'index' && !again) fields.seedPending = false;
  await store.updateWatch(id, fields);
  await store.releaseLease(id, token);
  await notify(ctx, env, watch, result);
  return { id, status: 'ok', mode, counts: result.counts, alerted: result.alerted, asked: result.asked, again };
}

// One claimed round run (SELF child).
export async function runRound(ctx, env, run, { now = new Date() } = {}) {
  const store = ctx.priceAlertStore;
  const nowIso = now.toISOString();
  const watch = await store.getWatch(run.watchId);
  if (!watch || watch.status !== 'active') {
    await store.finishRun(run.id, run.leaseToken, { id: run.watchId, status: 'inactive' }, { nowIso });
    return { id: run.watchId, status: 'inactive', retryable: false };
  }
  // A retry asks only the stores that failed last time.
  const prev = run.result?.retryStores;
  const stores = run.attempts > 1 && Array.isArray(prev) && prev.length ? prev : undefined;
  let line;
  let retryable = false;
  try {
    const result = await sweepWatch(ctx, watch, { mode: 'round', stores, now });
    retryable = result.retryStores.length > 0 && run.attempts < PARTIAL_AFTER_ATTEMPTS;
    // A round never clears the seed: only a complete index pass does (runPass).
    await store.updateWatch(watch.id, { stateJson: JSON.stringify(result.state), checkedAt: nowIso });
    await notify(ctx, env, watch, result);
    line = {
      id: watch.id, status: 'ok', counts: result.counts, alerted: result.alerted, asked: result.asked,
      retryStores: result.retryStores, error: result.retryStores.length ? `stores: ${result.retryStores.join(', ')}` : null,
    };
  } catch (err) {
    retryable = run.attempts < PARTIAL_AFTER_ATTEMPTS;
    line = { id: watch.id, status: 'error', error: String(err?.message || err).slice(0, 300), retryStores: prev || [] };
  }
  await store.finishRun(run.id, run.leaseToken, line, { retryable, nowIso });
  return { ...line, retryable };
}

// The flyer pass (§8.2): offers Vision served since the watermark, scored
// against every active watch's phrases in memory; likely ones mark the watch
// `flyer_due` (a D1-only sweep runs on a later tick).
export async function flyerPass(ctx, { now = new Date() } = {}) {
  const store = ctx.priceAlertStore;
  const nowIso = now.toISOString();
  if (!ctx.enrichmentFeed || !(await store.takeLease('flyer_lease', nowIso, FLYER_LEASE_MS))) return { skipped: true };
  try {
    const mark = await store.getMeta('flyer_watermark');
    if (mark == null) {
      // First run: start from now; the index passes already saw the past.
      await store.setMeta('flyer_watermark', String(await ctx.enrichmentFeed.maxRowid()));
      return { started: true };
    }
    const fresh = await ctx.enrichmentFeed.after(Number(mark), FLYER_SCAN_LIMIT);
    if (!fresh.length) return { offers: 0 };
    const rows = await ctx.offerStore.getByIds(fresh.map((r) => r.id), { currentOn: marketDate() });
    const offers = rows.map(flyerEntry).filter(Boolean);
    const watches = await store.activeWatches();
    const due = [];
    for (const w of watches) {
      const words = new Set([w.searchExtra, ...(w.product?.queries || [])].filter(Boolean).flatMap((q) => [...coreTokens(q)]));
      const hit = offers.some((o) => {
        let shared = 0;
        for (const t of coreTokens(`${o.listing.name} ${o.listing.nameAr || ''} ${o.listing.brand || ''}`)) if (words.has(t)) shared += 1;
        return shared >= 2;
      });
      if (hit) due.push(w.id);
    }
    if (due.length) await store.markFlyersDue(due, nowIso);
    await store.setMeta('flyer_watermark', String(fresh[fresh.length - 1].rowid));
    return { offers: offers.length, scanned: fresh.length, due };
  } finally {
    await store.setMeta('flyer_lease', nowIso);
  }
}

// The minute tick. `dispatch(path, ids)` runs work in SELF children.
export async function minuteTick(ctx, { nowMs = Date.now(), dispatch } = {}) {
  const store = ctx.priceAlertStore;
  const nowIso = new Date(nowMs).toISOString();
  const slot = latestRiyadhSlot(nowMs);
  const report = { slot: slot.key };
  report.created = await store.ensureRunsForSlot(slot, nowIso);
  const runs = await store.claimRuns(nowIso, { limit: ROUND_CLAIM_LIMIT });
  report.runs = runs.length;
  if (runs.length) {
    try {
      await dispatch('/price-alerts/run', runs.map((r) => r.id));
    } catch (err) {
      await Promise.all(runs.map((r) => store.finishRun(r.id, r.leaseToken, { error: `dispatch: ${err?.message || err}` }, { retryable: true, nowIso })));
      report.runError = String(err?.message || err);
    }
  }
  try { report.flyers = await flyerPass(ctx, { now: new Date(nowMs) }); } catch (err) { report.flyerError = String(err?.message || err); }
  const passes = await store.claimPasses(nowIso, { limit: PASS_CLAIM_LIMIT });
  report.passes = passes.map((p) => `${p.id}:${p.mode}`);
  if (passes.length) {
    const results = await Promise.allSettled(passes.map((p) => dispatch('/price-alerts/index', [`${p.id}:${p.mode}:${p.token}`])));
    await Promise.all(results.map((r, i) => (r.status === 'rejected' ? store.releaseLease(passes[i].id, passes[i].token) : null)));
  }
  return report;
}
