// The judge for other sizes (2026-12-08), step 4: the first index after the
// migration, replayed. Every other size the sweep would ask ($DIR/other-sizes.json,
// toJudge), in the sweep's order (possible deals first, then words in common),
// one judgement per store product, up to 60 a pass and 8 passes, two votes,
// through createSizesJudge itself; Workers AI over REST stands in for the
// binding (the same inputs). Labels, where there are some, from $DIR/bench.json.
//   CF_ACCOUNT_ID=… CF_API_TOKEN=… DIR=<export dir> node replay-other-sizes.mjs
//   → $DIR/replay-other-sizes.json (never committed)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const E = new URL('../../src/priceAlert/', import.meta.url).href;
const { JUDGE_BATCH, MAX_JUDGED_PER_SWEEP, combineVotes, judgedVerdict, normalizeMatch, tokenOverlap, assortmentOf } = await import(E + 'identity.js');
const { basisOf, valueOf } = await import(E + 'quantity.js');
const { createSizesJudge } = await import(E + 'sweep.js');
const DIR = process.env.DIR;
if (!DIR) throw new Error('DIR=<export dir> please');
const PASSES = 8;
const PER_PASS = Math.min(MAX_JUDGED_PER_SWEEP, JUDGE_BATCH * 3);
const watches = JSON.parse(readFileSync(`${DIR}/watches.json`, 'utf8'))[0].results;
const all = JSON.parse(readFileSync(`${DIR}/other-sizes.json`, 'utf8')).filter((o) => o.toJudge);
const truth = new Map(existsSync(`${DIR}/bench.json`) ? JSON.parse(readFileSync(`${DIR}/bench.json`, 'utf8')).map((b) => [b.id, b.truth]) : []);

const usage = { calls: 0, failed: 0, neurons: 0, ms: 0 };
const ai = {
  async run(model, inputs) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const t0 = Date.now();
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/ai/run/${model}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(inputs),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success) {
        usage.calls += 1; usage.ms += Date.now() - t0; usage.neurons += json.result?.usage?.neurons || 0;
        return json.result;
      }
      const err = (json.errors || []).map((e) => e.message).join('; ') || `HTTP ${res.status}`;
      if (attempt === 3 || !/(rate|capacity|429|3040|5\d\d|timeout)/i.test(err + res.status)) throw new Error(err.slice(0, 300));
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
    throw new Error('no reply');
  },
};
const judge = createSizesJudge({ priceAlertAi: ai });

const out = [];
for (const w of [...new Set(all.map((o) => o.watch))]) {
  const legacy = JSON.parse(watches[w - 1].product_json);
  const product = { ...legacy, basis: basisOf(legacy.item), match: normalizeMatch(null, legacy) };
  const list = all.filter((o) => o.watch === w);
  const target = list[0].target;
  const rank = (c) => {
    const v = valueOf(c.listing, product);
    const val = Number.isFinite(v.value) ? v.value : v.values?.length ? Math.max(...v.values) : Infinity;
    return [val <= target * 1.25 ? 0 : 1, -tokenOverlap(c.listing, product)];
  };
  list.sort((a, b) => { const x = rank(a); const y = rank(b); return x[0] - y[0] || x[1] - y[1]; });
  const baseOf = (c) => `${c.store}|${String(c.listing.id).split('~v')[0]}`;
  const packs = new Map();
  const products = [];
  for (const c of list) {
    if (packs.has(baseOf(c))) packs.get(baseOf(c)).push(c);
    else { packs.set(baseOf(c), [c]); products.push(c); }
  }
  const answers = new Map();
  for (let pass = 1; pass <= PASSES; pass += 1) {
    const chosen = products.filter((c) => !answers.has(c.id)).slice(0, PER_PASS);
    if (!chosen.length) break;
    const lanes = Math.ceil(chosen.length / JUDGE_BATCH);
    const second = [];
    for (let lane = 0; lane < lanes; lane += 1) for (let i = lane; i < chosen.length; i += lanes) second.push(chosen[i]);
    second.reverse();
    const batches = [];
    for (const [vote, order] of [chosen, second].entries()) {
      for (let i = 0; i < order.length; i += JUDGE_BATCH) batches.push({ vote, batch: order.slice(i, i + JUDGE_BATCH) });
    }
    const votes = new Map(chosen.map((c) => [c.id, [null, null]]));
    await Promise.all(batches.map(async ({ vote, batch }) => {
      try {
        const reply = await judge(product, batch.map((c) => ({ store: c.store, listing: c.listing })));
        batch.forEach((c, i) => { votes.get(c.id)[vote] = reply.results[i] || null; });
      } catch (err) {
        usage.failed += 1;
        console.log(`  #${w} pass ${pass}: ${String(err.message || err).slice(0, 120)}`);
      }
    }));
    for (const c of chosen) {
      const [a, b] = votes.get(c.id);
      const answer = combineVotes(a, b);
      if (answer) answers.set(c.id, { answer, a, b, pass });
    }
    process.stdout.write(`#${w} pass ${pass}: ${chosen.length} asked\n`);
  }
  for (const c of products) {
    const got = answers.get(c.id);
    for (const m of packs.get(baseOf(c))) {
      const own = !got ? null : m === c ? got.answer : { ...got.answer, items: null, item: null };
      const d = judgedVerdict(m.listing, product, own, { assortment: assortmentOf(m.listing, product), otherSize: true });
      out.push({
        id: m.id, watch: w, store: m.store, name: m.name, item: m.item, pack: m.pack, value: m.value, target,
        deal: m.value != null && m.value <= target, truth: truth.get(m.id) || null, pass: got?.pass ?? null,
        v1: got?.a?.same ?? null, v2: got?.b?.same ?? null, verdict: d.verdict, reason: d.reason,
        why: [got?.a?.why, got?.b?.why].filter(Boolean).join(' / '),
      });
    }
  }
}
writeFileSync(`${DIR}/replay-other-sizes.json`, JSON.stringify({ usage, rows: out }, null, 1));
const f = (p) => out.filter(p).length;
console.log(`\n${usage.calls} requests, ${usage.failed} failed, ${Math.round(usage.neurons)} neurons, ${(usage.ms / Math.max(1, usage.calls) / 1000).toFixed(1)} s a request`);
console.log(`${out.length} other sizes: ${f((r) => r.verdict === 'match')} match (${f((r) => r.verdict === 'match' && r.deal)} at or under the target), ${f((r) => r.verdict === 'unsure')} unsure (${f((r) => r.verdict === 'unsure' && r.deal)} under), ${f((r) => r.verdict === 'reject')} rejected, ${f((r) => r.verdict === 'waiting')} waiting`);
console.log(`labelled: match on "not" ${f((r) => r.verdict === 'match' && r.truth === 'no')}, match on "yes" ${f((r) => r.verdict === 'match' && r.truth === 'yes')}/${f((r) => r.truth === 'yes')}, unlabelled matches ${f((r) => r.verdict === 'match' && !r.truth)}`);
for (const r of out.filter((x) => x.verdict === 'match' || (x.verdict === 'unsure' && x.deal))) {
  console.log(`  ${r.verdict.padEnd(6)} ${String(r.truth).padEnd(4)} ${r.deal ? 'DEAL' : '    '} #${r.watch} ${r.store} ${r.pack}x${r.item} ${r.value} | ${String(r.name).slice(0, 60)} | ${r.why.slice(0, 80)}`);
}
