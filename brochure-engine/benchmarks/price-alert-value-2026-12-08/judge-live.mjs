// Value per kg/L/piece (2026-12-08): the listings another size used to keep
// out, now judged. Input: a read-only export of the live watches and their
// listing rows (DIR, outside the repo: they hold the owner's data). Each
// candidate the rules leave to the judge and that the sweep would judge first
// (≤ 1.25 × the target per kg/L/piece) is asked twice, as the sweep asks.
//   DIR=<export dir> node judge-live.mjs → $DIR/judged.json (never committed)
import { readFileSync, writeFileSync } from 'node:fs';
import { chat } from '../value-watch-judge-2026-11-03/mistral.mjs';
const E = new URL('../../src/priceAlert/', import.meta.url).href;
const { buildJudgeRequest, combineVotes, judgedVerdict, normalizeMatch, parseJudgeReply, ruleVerdict, JUDGE_BATCH, JUDGE_MODEL } = await import(E + 'identity.js');
const { basisOf, formatItem, rowValue } = await import(E + 'quantity.js');
const { settledBarcodes } = await import(E + 'sweep.js');
const DIR = process.env.DIR;
const watches = JSON.parse(readFileSync(`${DIR}/watches.json`, 'utf8'))[0].results;
const out = [];
let calls = 0;
for (const [n, w] of watches.entries()) {
  const legacy = JSON.parse(w.product_json);
  const basis = basisOf(legacy.item);
  const product = { ...legacy, basis, match: normalizeMatch(null, legacy) };
  const target = w.target_each * (basis.value / legacy.item.value);
  const rows = JSON.parse(readFileSync(`${DIR}/listings-${n + 1}.json`, 'utf8'))[0].results.map((r) => ({
    key: r.listing_key, carryKey: r.carry_key, store: r.store, source: r.source, listingId: r.listing_id, name: r.name,
    brand: r.brand, sizeText: r.size_text, barcodes: r.barcodes ? JSON.parse(r.barcodes) : [], itemValue: r.item_value,
    itemUnit: r.item_unit, pack: r.pack, price: r.price, verdict: r.verdict, verdictBy: r.verdict_by, reason: r.reason,
    reasonText: r.reason_text, missingRounds: r.missing_rounds || 0,
  }));
  const kept = { byKey: new Map(), byCarry: new Map(), owner: new Map(), ownerByCarry: new Map() };
  for (const r of rows) {
    if (r.verdictBy === 'owner') { kept.owner.set(r.key, r); if (r.carryKey) kept.ownerByCarry.set(r.carryKey, r); }
    else if (r.verdictBy === 'judge') { kept.byKey.set(r.key, r); if (r.carryKey && !kept.byCarry.has(r.carryKey)) kept.byCarry.set(r.carryKey, r); }
  }
  const barcodes = settledBarcodes(product, rows);
  const todo = [];
  for (const r of rows) {
    if (r.missingRounds > 0) continue;
    const listing = { id: r.listingId, name: r.name, brand: r.brand, size: r.sizeText, price: r.price, barcodes: r.barcodes };
    const v = ruleVerdict({ listing, store: r.store, source: r.source, key: r.key }, product, { kept, barcodes });
    const value = rowValue(r, product);
    if (!v.verdict && value != null && value <= target * 1.25) todo.push({ r, listing, value, assortment: v.assortment || null });
  }
  todo.sort((a, b) => a.value - b.value);
  const votes = todo.map(() => [null, null]);
  const lanes = Math.ceil(todo.length / JUDGE_BATCH);
  const second = [];
  for (let lane = 0; lane < lanes; lane += 1) for (let i = lane; i < todo.length; i += lanes) second.push(i);
  second.reverse();
  for (const [pass, order] of [todo.map((_, i) => i), second].entries()) {
    for (let i = 0; i < order.length; i += JUDGE_BATCH) {
      const idx = order.slice(i, i + JUDGE_BATCH);
      const cands = idx.map((k) => ({ store: todo[k].r.store, listing: todo[k].listing }));
      const reply = await chat(buildJudgeRequest({ ...product, barcodes: barcodes.match }, cands, { model: JUDGE_MODEL }));
      calls += 1;
      const parsed = parseJudgeReply(reply.content, cands.length);
      idx.forEach((k, j) => { votes[k][pass] = parsed.results[j]; });
      process.stdout.write('.');
    }
  }
  todo.forEach((t, k) => {
    const answer = combineVotes(...votes[k]);
    const d = judgedVerdict(t.listing, product, answer, { assortment: t.assortment });
    out.push({
      watch: n + 1, product: legacy.name.slice(0, 50), per: formatItem(basis), target: +target.toFixed(4),
      store: t.r.store, name: t.r.name, size: t.r.sizeText, item: formatItem({ value: t.r.itemValue, unit: t.r.itemUnit }),
      price: t.r.price, pack: t.r.pack, value: t.value, verdict: d.verdict, reason: d.reason, why: d.detail,
      votes: votes[k].map((v) => v?.same ?? null),
    });
  });
  console.log(` #${n + 1}: ${todo.length} judged`);
}
writeFileSync(`${DIR}/judged.json`, JSON.stringify({ calls, out }, null, 1));
const yes = out.filter((o) => o.verdict === 'match');
console.log(`\n${out.length} judged in ${calls} calls: ${yes.length} match, ${out.filter((o) => o.verdict === 'unsure').length} unsure, ${out.filter((o) => o.verdict === 'reject').length} reject, ${out.filter((o) => o.verdict === 'waiting').length} waiting`);
for (const o of yes) console.log(`  #${o.watch} ${o.value <= o.target + 0.005 ? 'DEAL' : '    '} ${o.store.padEnd(13)} ${o.price} → ${o.value}/${o.per} [${o.pack}× ${o.item}] ${String(o.name).slice(0, 60)} | ${o.why}`);
