// brandLinks.js — the hourly brand link: offers whose typed brand nobody knew
// are looked at again (owner 2026-12-25: "langnese honey show only two while
// we have many").
//
// A saved title keeps the brand the picture reader typed, and Browse files the
// offer under that brand alone. One wrong letter ("Langanese") and the offer
// was on no brand page and in no brand count for as long as the flyer ran,
// although its Arabic name and the flyer's own text both said Langnese.
//
// Once an hour (the */2 resume tick at minute LINK_MINUTE) this reads the
// current offers whose title names exactly ONE brand that was unknown, and
// links those
//   · that the brand list knows by now (a brand added since the offer was
//     read reached only later flyers before), or
//   · that two of the three readings of the brand agree on
//     (lexicon/brandEvidence.js).
// Only the brand inside the saved title is replaced; the typed brand stays in
// offer_enrichments.brand. No model is called.

import { BRAND_BY_ID, resolveBrand } from './lexicon/brands.js';
import { confirmedBrand } from './lexicon/brandEvidence.js';

export const LINK_MINUTE = 36; // '36 * * * *' — crons.js CRONS.brandLinks

export function isBrandLinkTick(scheduledMs) {
  return new Date(scheduledMs).getUTCMinutes() === LINK_MINUTE;
}

// The brand an offer with an unknown typed brand belongs to, or null.
export function brandOf({ read, nameAr, flyerBrand }) {
  return BRAND_BY_ID.get(resolveBrand(read).brand_id) || confirmedBrand({ read, nameAr, flyerBrand });
}

export async function runBrandLinks(ctx, { markChanged = null, now = Date.now() } = {}) {
  const startedAt = new Date(now).toISOString();
  const report = { startedAt, unknown: 0, linked: 0, links: [], error: null };
  try {
    const rows = await ctx.enrichStore.listUnknownBrands({ currentOn: startedAt.slice(0, 10) });
    report.unknown = rows.length;
    const linked = rows
      .map((row) => ({ id: row.id, read: row.read_brand,
        brand: brandOf({ read: row.read_brand, nameAr: row.name_ar, flyerBrand: row.brand_slug }) }))
      .filter((link) => link.brand);
    if (linked.length) {
      await ctx.enrichStore.applyBrands(linked);
      if (markChanged) await markChanged(ctx);
    }
    report.linked = linked.length;
    report.links = [...new Set(linked.map(({ read, brand }) => `${read} -> ${brand.display_en || brand.id}`))];
  } catch (err) {
    report.error = err?.message || String(err);
  }
  if (ctx.opsStore) {
    await ctx.opsStore
      .record({
        ts: startedAt,
        action: 'cron:brandLinks',
        origin: 'cron',
        ok: !report.error,
        failed: report.error ? 1 : 0,
        elapsed_ms: Date.now() - now,
        error: report.error,
        detail: { unknown: report.unknown, linked: report.linked, links: report.links.slice(0, 60) },
      })
      .catch(() => {});
  }
  return report;
}
