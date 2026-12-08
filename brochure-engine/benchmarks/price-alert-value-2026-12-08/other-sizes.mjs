// The judge for other sizes (2026-12-08), step 1: every listing of another
// item size that no rule settles, from a read-only export of the live watches
// (DIR, outside the repo: it holds the owner's data). One row per store +
// title + size + pack (the same listing found by several searches).
//   DIR=<export dir> node other-sizes.mjs → $DIR/other-sizes.json (never committed)
// Labels are added outside the repo ($DIR/bench.json: { ...row, truth: yes|no|amb, set }).
import { readFileSync, writeFileSync } from 'node:fs';
const E = new URL('../../src/priceAlert/', import.meta.url).href;
const { normalizeMatch, ruleVerdict } = await import(E + 'identity.js');
const { basisOf, formatItem, rowValue } = await import(E + 'quantity.js');
const { settledBarcodes } = await import(E + 'sweep.js');
const DIR = process.env.DIR;
if (!DIR) throw new Error('DIR=<export dir> please');
const watches = JSON.parse(readFileSync(`${DIR}/watches.json`, 'utf8'))[0].results;
const out = [];
for (const [n, w] of watches.entries()) {
  const legacy = JSON.parse(w.product_json);
  const basis = basisOf(legacy.item);
  if (!basis) continue;
  const product = { ...legacy, basis, match: normalizeMatch(null, legacy) };
  const target = w.target_each * (basis.value / legacy.item.value);
  const rows = JSON.parse(readFileSync(`${DIR}/listings-${n + 1}.json`, 'utf8'))[0].results.map((r) => ({
    key: r.listing_key, carryKey: r.carry_key, store: r.store, source: r.source, listingId: r.listing_id, name: r.name,
    nameEn: r.name_en, brand: r.brand, sizeText: r.size_text, barcodes: r.barcodes ? JSON.parse(r.barcodes) : [],
    itemValue: r.item_value, itemUnit: r.item_unit, pack: r.pack, price: r.price, verdict: r.verdict, verdictBy: r.verdict_by,
    missingRounds: r.missing_rounds || 0,
  }));
  // The owner's answers count; the judge's earlier ones do not (asked afresh).
  const kept = { byKey: new Map(), byCarry: new Map(), owner: new Map(), ownerByCarry: new Map() };
  for (const r of rows) if (r.verdictBy === 'owner') { kept.owner.set(r.key, r); if (r.carryKey) kept.ownerByCarry.set(r.carryKey, r); }
  const barcodes = settledBarcodes(product, rows);
  const seen = new Set();
  let judged = 0, noWord = 0;
  for (const r of rows) {
    if (r.missingRounds > 0) continue;
    const listing = { id: r.listingId, name: r.name, nameEn: r.nameEn, brand: r.brand, size: r.sizeText, price: r.price, barcodes: r.barcodes };
    const v = ruleVerdict({ listing, store: r.store, source: r.source, key: r.key }, product, { kept, barcodes });
    const toJudge = v.verdict === null && v.otherSize;
    const kept0 = v.verdict === 'reject' && v.reason === 'other_product' && /^another size/.test(v.detail || '');
    if (!toJudge && !kept0) continue;
    const dedupe = `${r.store}|${r.name}|${r.itemValue}|${r.pack}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    if (toJudge) judged += 1; else noWord += 1;
    const value = rowValue(r, product);
    out.push({
      id: `${n + 1}:${r.key}`, watch: n + 1, ref: formatItem(legacy.item), per: formatItem(basis), target: +target.toFixed(4),
      store: r.store, name: r.name, nameEn: r.nameEn || null, brandField: r.brand || null, size: r.sizeText || null,
      item: formatItem({ value: r.itemValue, unit: r.itemUnit }), pack: r.pack, price: r.price,
      value: value == null ? null : +value.toFixed(4), toJudge, listing,
    });
  }
  console.log(`#${n + 1} [${formatItem(legacy.item)} → per ${formatItem(basis)}] target ${target.toFixed(2)}: ${judged} to the judge for other sizes, ${noWord} naming none of the product's words`);
}
writeFileSync(`${DIR}/other-sizes.json`, JSON.stringify(out, null, 1));
console.log(`${out.length} other sizes; ${out.filter((o) => o.toJudge).length} to judge`);
