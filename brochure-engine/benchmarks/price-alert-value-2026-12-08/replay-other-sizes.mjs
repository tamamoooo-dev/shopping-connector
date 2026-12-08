// The judge for other sizes (2026-12-08), step 4: the first index after the
// migration, replayed through the production path. Every other size the
// sweep would file ($DIR/other-sizes.json, toJudge), in the sweep's order
// (possible deals first, then words in common), filed in sets by pcJudge.js
// judgeSets, each request asked through pc-reader/judgeAsk.mjs (the PC's own
// call: the model and effort of PC_JUDGE, the owner's plan), the replies
// decided by decideSet. Labels, where there are some, from $DIR/bench.json.
//   DIR=<export dir> [ACCOUNT=main|backup] [PAR=3] [DRY=1] node replay-other-sizes.mjs
//   → $DIR/replay-other-sizes-<model>-<effort>.json (never committed)
// (The first replay, of Qwen on Workers AI, is in REPORT.md.)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const ENGINE = new URL('../../', import.meta.url);
const E = new URL('src/priceAlert/', ENGINE).href;
const { normalizeMatch, tokenOverlap, assortmentOf } = await import(E + 'identity.js');
const { basisOf, valueOf } = await import(E + 'quantity.js');
const { PC_JUDGE, decideSet, judgeSets } = await import(E + 'pcJudge.js');
const { LimitError, askJudge } = await import(new URL('pc-reader/judgeAsk.mjs', ENGINE).href);
const { allAccounts } = await import(new URL('pc-reader/login.mjs', ENGINE).href);
const DIR = process.env.DIR;
if (!DIR) throw new Error('DIR=<export dir> please');
const PAR = Number(process.env.PAR || 3);
const account = allAccounts().find((a) => a.name === (process.env.ACCOUNT || 'main'));
if (!account) throw new Error('no such account on this PC');
const watches = JSON.parse(readFileSync(`${DIR}/watches.json`, 'utf8'))[0].results;
const all = JSON.parse(readFileSync(`${DIR}/other-sizes.json`, 'utf8')).filter((o) => o.toJudge);
const truth = new Map(existsSync(`${DIR}/bench.json`) ? JSON.parse(readFileSync(`${DIR}/bench.json`, 'utf8')).map((b) => [b.id, b.truth]) : []);

// Every set of every watch, as the first index files them.
const work = [];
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
  const candidates = list.map((c) => ({ ...c, key: c.id, assortment: assortmentOf(c.listing, product) }));
  const sets = judgeSets(product, candidates, {
    baseOf: (c) => `${c.store}|${String(c.listing.id).split('~v')[0]}`,
    isDeal: (c) => rank(c)[0] === 0,
  });
  for (const set of sets) work.push({ w, product, target, set, byKey: new Map(candidates.map((c) => [c.key, c])), replies: new Array(set.body.requests.length).fill(null) });
}
const jobs = work.flatMap((x) => x.set.body.requests.map((request, i) => ({ x, i, request })));
console.log(`${work.length} sets, ${jobs.length} requests, ${all.length} other sizes; ${PC_JUDGE.model} at ${PC_JUDGE.effort}, account ${account.name}`);
if (process.env.DRY === '1') process.exit(0);

const usage = { calls: 0, failed: 0, in: 0, out: 0, usd: 0, ms: [] };
let stopped = null;
let next = 0;
await Promise.all(Array.from({ length: PAR }, async () => {
  while (!stopped && next < jobs.length) {
    const job = jobs[next];
    next += 1;
    for (let attempt = 1; attempt <= 2 && !stopped; attempt += 1) {
      try {
        const r = await askJudge({ system: job.request.system, user: job.request.user, ...PC_JUDGE, account });
        usage.calls += 1; usage.in += r.usage.in; usage.out += r.usage.out; usage.usd += r.usage.usd; usage.ms.push(r.ms);
        job.x.replies[job.i] = r.text;
        process.stdout.write('.');
        break;
      } catch (err) {
        if (err instanceof LimitError) { stopped = `limit: ${err.message.slice(0, 120)}`; break; }
        if (attempt === 2) { usage.failed += 1; process.stdout.write('x'); }
      }
    }
  }
}));

const out = [];
for (const x of work) {
  const decided = new Map(decideSet(x.set.body, x.product, x.replies).map((d) => [d.key, d]));
  for (const key of x.set.keys) {
    const c = x.byKey.get(key);
    const d = decided.get(key);
    out.push({
      id: c.id, watch: x.w, store: c.store, name: c.name, item: c.item, pack: c.pack, value: c.value, target: x.target,
      deal: c.value != null && c.value <= x.target, truth: truth.get(c.id) || null,
      verdict: d?.verdict || 'waiting', reason: d?.reason || 'judge_waiting', why: d?.detail || '',
    });
  }
}
const ms = usage.ms.sort((a, b) => a - b);
const at = (p) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] / 1000 : 0).toFixed(1);
const file = `${DIR}/replay-other-sizes-${PC_JUDGE.model}-${PC_JUDGE.effort}.json`;
writeFileSync(file, JSON.stringify({ judge: PC_JUDGE, usage: { ...usage, ms: undefined }, stopped, rows: out, replies: work.map((x) => ({ w: x.w, replies: x.replies })) }, null, 1));
const f = (p) => out.filter(p).length;
console.log(`\n${usage.calls} requests, ${usage.failed} failed${stopped ? `, STOPPED (${stopped})` : ''}; ${at(0.5)} s half, ${at(0.9)} s nine in ten, ${at(1)} s slowest; tokens ${usage.in}/${usage.out}`);
console.log(`${out.length} other sizes: ${f((r) => r.verdict === 'match')} match (${f((r) => r.verdict === 'match' && r.deal)} at or under the target), ${f((r) => r.verdict === 'unsure')} unsure (${f((r) => r.verdict === 'unsure' && r.deal)} under), ${f((r) => r.verdict === 'reject')} rejected, ${f((r) => r.verdict === 'waiting')} waiting`);
console.log(`labelled: match on "not" ${f((r) => r.verdict === 'match' && r.truth === 'no')}, match on "yes" ${f((r) => r.verdict === 'match' && r.truth === 'yes')}/${f((r) => r.truth === 'yes')}, unlabelled matches ${f((r) => r.verdict === 'match' && !r.truth)}`);
for (const r of out.filter((x) => x.verdict === 'match' || (x.verdict === 'unsure' && x.deal))) {
  console.log(`  ${r.verdict.padEnd(6)} ${String(r.truth).padEnd(4)} ${r.deal ? 'DEAL' : '    '} #${r.watch} ${r.store} ${r.pack}x${r.item} ${r.value} | ${String(r.name).slice(0, 60)} | ${String(r.why).slice(0, 80)}`);
}
console.log(`→ ${file}`);
