// Price Alert v5 on the 2026-11-03 identity benchmark (PRICE-ALERT.md §15):
// buildProduct → sweepWatch (rules, twins, per-product judging, two votes,
// size check) on the memory store, the live ministral-14b judge, each store
// answering with the reference's recorded candidates (50 per query, as in
// production). Index sweeps repeat until nothing waits for the judge.
//   TAG=r1 node run.mjs  → results_v5_r1.json
//   node ../value-watch-judge-2026-11-03/score.mjs results_v5_r1.json
import { readFileSync, writeFileSync } from 'node:fs';
import { chat } from '../value-watch-judge-2026-11-03/mistral.mjs';
const E = new URL('../../src/priceAlert/', import.meta.url).href;
const { buildProduct, buildJudgeRequest, parseJudgeReply, JUDGE_MODEL } = await import(E + 'identity.js');
const { sweepWatch } = await import(E + 'sweep.js');
const { createMemoryPriceAlertStore } = await import(E + 'store.js');
const { referenceValue } = await import(E + 'quantity.js');
const tag = process.env.TAG || 'v1';
const data = JSON.parse(readFileSync(new URL('../value-watch-judge-2026-11-03/candidates.json', import.meta.url), 'utf8'));
const out = {};
const raws = [];
const stats = { calls: 0, ms: 0, promptTokens: 0, completionTokens: 0, sweeps: {} };
for (const d of data) {
  const L = d.refListing;
  const product = buildProduct({ listing: L, provider: L.provider, typed: L.fullName || L.name });
  if (!product.item) throw new Error(`${d.key}: no item size`);
  const byStore = {};
  for (const c of d.candidates) (byStore[c.store] ||= []).push(c.listing);
  const asked = {};
  const searchClient = { async search(store, query) {
    const qs = (asked[store] ||= []);
    if (!qs.includes(query)) qs.push(query);
    const page = qs.indexOf(query);
    return (byStore[store] || []).slice(page * 50, page * 50 + 50).map((l) => ({ ...l }));
  } };
  const priceAlertJudge = async (reference, candidates) => {
    const body = buildJudgeRequest(reference, candidates, { model: JUDGE_MODEL });
    const reply = await chat(body);
    stats.calls += 1; stats.ms += reply.ms;
    stats.promptTokens += reply.usage?.prompt_tokens || 0; stats.completionTokens += reply.usage?.completion_tokens || 0;
    const parsed = parseJudgeReply(reply.content, candidates.length);
    raws.push({ ref: d.key, finish: reply.finish, items: candidates.map((c, i) => ({ store: c.store, id: c.listing.id, name: c.listing.fullName || c.listing.name, size: c.listing.size, answer: parsed.results[i] })) });
    return parsed;
  };
  const store = createMemoryPriceAlertStore();
  const ctx = { priceAlertStore: store, searchClient, priceAlertJudge };
  // Per kg, litre or piece since 2026-12-08 (per item before).
  const value = referenceValue(product) ?? product.price / product.pack;
  const watch = await store.createWatch({ id: `w_${d.key.split('-')[0]}`, profileId: 'bench-profile-1', createdAt: new Date().toISOString(), product, targetEach: Math.round(value * 0.9 * 10000) / 10000 });
  let sweeps = 0; let waiting = 0;
  do {
    const res = await sweepWatch(ctx, await store.getWatch(watch.id), { mode: 'index', stores: Object.keys(byStore), now: new Date(Date.now() + sweeps * 60000) });
    await store.updateWatch(watch.id, { stateJson: JSON.stringify(res.state), seedPending: false });
    sweeps += 1;
    waiting = res.waiting;
    process.stdout.write(`${d.key.split('-')[0]}:${waiting} `);
  } while (waiting > 0 && sweeps < 12);
  stats.sweeps[d.key] = sweeps;
  for (const row of await store.listListings(watch.id)) {
    out[`${d.key}|${row.store}|${row.listingId}`] = { verdict: row.verdict, by: row.verdictBy, reason: row.reason, value: row.value, note: row.valueNote };
  }
}
writeFileSync(new URL(`raw_v5_${tag}.json`, import.meta.url), JSON.stringify(raws, null, 1));
writeFileSync(new URL(`results_v5_${tag}.json`, import.meta.url), JSON.stringify({ stats, out }, null, 1));
console.log(`\nv5/${tag}: ${Object.keys(out).length} decisions, ${stats.calls} calls, ${Math.round(stats.ms / 1000)} s, sweeps ${JSON.stringify(stats.sweeps)}`);
