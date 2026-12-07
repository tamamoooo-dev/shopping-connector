// Replay: the live watches through Price Alert v5, against what v4 holds now.
//   REPLAY_DIR=<folder with watches-full.json, wl-open.json, alerts.json> node replay.mjs
// Live data stays in REPLAY_DIR (outside the repo: it carries profile ids).
// Sources, as production would see them today:
//   online   the public search connector (the same calls a round makes; Lulu never);
//   flyers   the engine's public current offers (Vision-read ones only);
//   browser  the owner's last Lulu/Carrefour readings, as v4 stored them;
//   judge    the live ministral-14b, two votes (benchmark key pool).
// Out: REPLAY_DIR/replay-v5.json and a printed comparison per watch.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chat } from '../value-watch-judge-2026-11-03/mistral.mjs';
const E = new URL('../../src/', import.meta.url).href;
const { buildJudgeRequest, parseJudgeReply, JUDGE_MODEL, VERDICT } = await import(E + 'priceAlert/identity.js');
const { sweepWatch } = await import(E + 'priceAlert/sweep.js');
const { createMemoryPriceAlertStore } = await import(E + 'priceAlert/store.js');
const { plausibilityOf, eligible, EPS } = await import(E + 'priceAlert/decide.js');
const { createHttpSearchClient } = await import(E + 'searchClient.js');

const DIR = process.env.REPLAY_DIR;
if (!DIR) throw new Error('REPLAY_DIR is required');
const rows = (f) => JSON.parse(readFileSync(join(DIR, f), 'utf8'))[0].results;
const watches = rows('watches-full.json').filter((w) => w.reference_json && (!process.env.WATCH || w.id === process.env.WATCH));
const v4rows = rows('wl-open.json');
const ENGINE = 'https://brochure-engine.tamamoooo.workers.dev';
const CONNECTOR = 'https://shopping-connector.tamamoooo.workers.dev';

const offerCache = new Map();
async function offersFor(q) {
  if (!offerCache.has(q)) {
    const res = await fetch(`${ENGINE}/offers?q=${encodeURIComponent(q)}&limit=50`);
    offerCache.set(q, res.ok ? (await res.json()).offers || [] : []);
  }
  return offerCache.get(q);
}
// A read-API offer back into the row shape flyerEntry reads (Vision fields as e_*).
const asRow = (o) => ({
  id: o.id, store: o.store, region: o.region, source: o.source, name: o.name, name_ar: o.nameAr, price: o.price,
  currency: o.currency, image_url: o.imageUrl, valid_from: o.validFrom, valid_to: o.validTo,
  e_name: o.name, e_name_ar: o.nameAr, e_corroboration: o.enriched ? 1 : 0, e_brand: o.brandNameEn || o.brandNameAr || null, e_size: o.size,
});

const stats = { judgeCalls: 0 };
const judge = async (reference, candidates) => {
  const reply = await chat(buildJudgeRequest(reference, candidates, { model: JUDGE_MODEL }));
  stats.judgeCalls += 1;
  return parseJudgeReply(reply.content, candidates.length);
};

const report = [];
for (const w of watches) {
  const product = JSON.parse(w.reference_json);
  const targetEach = Number(product.targetValue);
  const store = createMemoryPriceAlertStore();
  const ctx = {
    priceAlertStore: store,
    searchClient: createHttpSearchClient(CONNECTOR),
    offerStore: { async search({ q }) { return (await offersFor(q)).filter((o) => !o.quantityReviewRequired && !o.sizeUnbound).map(asRow); } },
    minimartStore: null,
    priceAlertJudge: judge,
  };
  await store.createWatch({ id: w.id, profileId: 'replay-profile', createdAt: new Date().toISOString(), product, targetEach, closePct: w.close_threshold ?? null });
  await store.updateWatch(w.id, { seedPending: false });
  let sweeps = 0; let res;
  const failedSources = new Set();
  do {
    res = await sweepWatch(ctx, await store.getWatch(w.id), { mode: 'index', now: new Date(Date.now() + sweeps * 60000) });
    await store.updateWatch(w.id, { stateJson: JSON.stringify({ ...res.state, inDeal: false, lastAlert: null, deal: null }) });
    sweeps += 1;
    for (const [k, v] of Object.entries(res.status || {})) if (v.state !== 'ok') failedSources.add(`${k}:${v.state}`);
  } while (res.waiting > 0 && sweeps < 8);
  // The owner's last browser readings (Lulu, Carrefour), as v4 kept them.
  // An online store that refused every search during the replay (noon 403,
  // 2026-12-07) gets v4's last rows of it instead, so v5 still judges them.
  const downStores = new Set([...failedSources].filter((s) => s.endsWith(':failed')).map((s) => s.split(':')[0]).filter((s) => s !== 'minimarts'));
  const browser = v4rows.filter((r) => r.watch_id === w.id && (r.source === 'browser' || (r.source === 'online' && downStores.has(r.store))));
  const fedFromV4 = [...new Set(browser.filter((r) => r.source === 'online').map((r) => r.store))];
  for (const s of [...new Set(browser.map((r) => r.store))]) {
    const seen = await sweepWatch(ctx, await store.getWatch(w.id), {
      mode: 'observe',
      supplied: {
        store: s,
        complete: false,
        listings: browser.filter((r) => r.store === s).map((r) => ({
          id: r.listing_id, name: r.name, size: r.size_text, price: r.last_price,
          barcodes: r.barcodes ? String(r.barcodes).split(',').map((b) => b.trim()).filter(Boolean) : [],
        })),
      },
    });
    if (process.env.WATCH) console.log(`  pass ${s}: supplied ${browser.filter((r) => r.store === s).length}`, JSON.stringify(seen.counts), seen.notes.join(' | ').slice(0, 300));
  }
  // The next rounds judge what the browser pass left waiting, as production would.
  for (let extra = 0; extra < 4 && (await store.listListings(w.id)).some((r) => r.verdict === 'waiting'); extra += 1) {
    res = await sweepWatch(ctx, await store.getWatch(w.id), { mode: 'index', now: new Date(Date.now() + (sweeps + extra) * 60000) });
    await store.updateWatch(w.id, { stateJson: JSON.stringify({ ...res.state, inDeal: false, lastAlert: null, deal: null }) });
  }
  const v5 = await store.listListings(w.id);
  const current = v5.map((r) => ({ ...r, current: true }));
  const plausible = plausibilityOf(current, { baseline: null });
  const v5deals = current.filter((r) => eligible(r, plausible.get(r.key)) && r.value <= targetEach + EPS);
  const v5questions = current.filter((r) => r.verdict === VERDICT.UNSURE || (r.verdict === VERDICT.MATCH && plausible.get(r.key) === 'low') || r.valueNote === 'pack_conflict');
  const v4mine = v4rows.filter((r) => r.watch_id === w.id);
  const v4deals = v4mine.filter((r) => r.verdict === 'match' && r.last_value != null && r.last_value <= targetEach + EPS && !(r.missing_rounds > 0) && r.in_stock !== 0);
  const v4unsureBelow = v4mine.filter((r) => r.verdict === 'pending' && r.last_value != null && r.last_value <= targetEach + EPS);
  const line = (r) => `${r.store}/${r.source} ${r.listingId ?? r.listing_id} ${(r.name || '').slice(0, 60)} | ${r.sizeText ?? r.size_text ?? ''} | price ${r.price ?? r.last_price} value ${r.value ?? r.last_value} ${r.verdict}/${r.verdictBy ?? r.verdict_by}/${r.reason ?? r.verdict_reason ?? ''} ${r.valueNote || ''} ${plausible.get(r.key) || ''}`;
  const out = {
    id: w.id, name: product.name, targetEach, sweeps, failedSources: [...failedSources], fedFromV4,
    counts: v5.reduce((m, r) => ({ ...m, [r.verdict]: (m[r.verdict] || 0) + 1 }), {}),
    v5deals: v5deals.map(line), v4deals: v4deals.map(line), v4unsureBelow: v4unsureBelow.map(line),
    v5questionsBelow: v5questions.filter((r) => {
      const c = r.values?.length ? Math.max(...r.values) : r.value; return Number.isFinite(c) && c <= targetEach + EPS;
    }).map(line),
    v5matchAll: current.filter((r) => r.verdict === VERDICT.MATCH).sort((a, b) => (a.value ?? 99) - (b.value ?? 99)).map(line),
    // Every v4 deal (and v4 unsure below target) as v5 decided the same listing.
    v4dealsInV5: [...v4deals, ...v4unsureBelow].map((d) => {
      const r = current.find((x) => String(x.listingId) === String(d.listing_id) && x.store === d.store);
      return `${d.store}/${d.source} ${d.listing_id} → ${r ? line(r) : 'not seen by v5 now'}`;
    }),
  };
  report.push(out);
  console.log(`\n===== ${w.id} ${product.name} | target ${targetEach}/item | sweeps ${sweeps} | ${JSON.stringify(out.counts)}${out.failedSources.length ? ` | not ok: ${out.failedSources.join(', ')}` : ''}${fedFromV4.length ? ` | fed v4 rows: ${fedFromV4.join(', ')}` : ''}`);
  console.log('  v5 deals:', out.v5deals.length ? `\n    ${out.v5deals.join('\n    ')}` : 'none');
  console.log('  v5 questions at/below target:', out.v5questionsBelow.length ? `\n    ${out.v5questionsBelow.join('\n    ')}` : 'none');
  console.log('  v4 deals now:', out.v4deals.length ? `\n    ${out.v4deals.join('\n    ')}` : 'none');
  console.log('  v4 unsure at/below target:', out.v4unsureBelow.length ? `\n    ${out.v4unsureBelow.join('\n    ')}` : 'none');
  if (out.v4dealsInV5.length) console.log(`  v4 deals as v5 sees them:\n    ${out.v4dealsInV5.join('\n    ')}`);
}
writeFileSync(join(DIR, 'replay-v5.json'), JSON.stringify({ at: new Date().toISOString(), stats, report }, null, 1));
console.log(`\njudge calls ${stats.judgeCalls}`);
