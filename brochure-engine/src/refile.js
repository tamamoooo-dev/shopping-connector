// refile.js — the hourly re-filing: current offers stand where today's rules
// put them (owner 2026-12-25: "in browser the fresh are mixed with frozen ..
// fix all mistakes you found there").
//
// An offer's Browse aisle is decided once, when the offer is read, and saved
// with it (knowledge/classification.js). A better rule therefore reached only
// the next flyers; the cards it was written for stayed wrong until their own
// flyer ended, unless someone called POST /enrich/refile-fresh.
//
// Once an hour (the */2 resume tick at minute REFILE_MINUTE) this takes the
// current offers whose aisle a rule decides: those a store files under Fresh or
// Frozen, and those it files nowhere. Each is classified again from everything
// stored about it. Where the answer differs, the saved classification is
// replaced; nothing else in the row is. No model is called. So a changed rule, a
// brand linked at minute 36 (brandLinks.js) and a category a store corrected
// all reach the page within the hour. A run moves only what changed: on
// 2026-12-25 the rules that had saved them gave back all 2,505 filings.

import { AISLE_BY_ID } from './browse/taxonomy.js';
import { PROVIDER_AISLES } from './browse/mapping.js';
import { classifyArchivedProduct } from './knowledge/classification.js';
import { marketDate } from './marketDate.js';

export const REFILE_MINUTE = 56; // '56 * * * *' — crons.js CRONS.refile

export function isRefileTick(scheduledMs) {
  return new Date(scheduledMs).getUTCMinutes() === REFILE_MINUTE;
}

// The store categories to look at; null is "the store named none".
const CATEGORIES = [null, ...Object.entries(PROVIDER_AISLES.d4d)
  .filter(([, aisle]) => ['fresh', 'frozen'].includes(AISLE_BY_ID.get(aisle).dept))
  .map(([category]) => category)];

const parsed = (json) => {
  try { return JSON.parse(json); } catch { return null; }
};

// One stored offer: its move, or null when it stands where it belongs.
export function moveOf(row) {
  const saved = parsed(row.classification);
  const next = classifyArchivedProduct({
    id: row.id, name: row.name, nameAr: row.name_ar, brand: row.brand, category: row.category,
    brands: (parsed(row.brands) || []).map((brand) => brand?.id).filter(Boolean),
    attributes: row.attributes, size: row.size, searchText: row.search_text,
  });
  if (saved?.version === next.version && saved.aisle === next.aisle) return null;
  return {
    id: row.id, name: row.name, nameAr: row.name_ar, brand: row.brand,
    from: saved?.aisle ?? null, to: next.aisle, by: next.movedBecause || next.source,
    // The whole field as it was: what it takes to put a row back.
    savedBefore: saved,
    classification: next,
  };
}

// `apply: false` writes nothing and only reports what would move.
export async function runRefile(ctx, { apply = true, origin = 'cron', markChanged = null, now = Date.now() } = {}) {
  const startedAt = new Date(now).toISOString();
  const report = { startedAt, read: 0, moves: [], error: null };
  try {
    // One category at a time: D1 answers one question at a time, and a visitor's
    // page must not wait for the whole job.
    for (const category of CATEGORIES) {
      const rows = await ctx.enrichStore.listFiled({ category, currentOn: marketDate(new Date(now)) });
      const moves = rows.map(moveOf).filter(Boolean);
      if (apply) await ctx.enrichStore.applyClassifications(moves);
      report.read += rows.length;
      report.moves.push(...moves);
    }
  } catch (err) {
    report.error = err?.message || String(err);
  }
  if (!apply) return report;
  if (report.moves.length && markChanged) await markChanged(ctx);
  if (ctx.opsStore) {
    const paths = {};
    for (const { from, to } of report.moves) paths[`${from} -> ${to}`] = (paths[`${from} -> ${to}`] || 0) + 1;
    await ctx.opsStore
      .record({
        ts: startedAt,
        action: 'cron:refile',
        origin,
        ok: !report.error,
        failed: report.error ? 1 : 0,
        elapsed_ms: Date.now() - now,
        error: report.error,
        detail: { read: report.read, moved: report.moves.length, paths,
          offers: report.moves.slice(0, 60).map((m) => `${m.name || m.nameAr}: ${m.from} -> ${m.to} (${m.by})`) },
      })
      .catch(() => {});
  }
  return report;
}
