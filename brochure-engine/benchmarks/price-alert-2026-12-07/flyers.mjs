// Labelled FLYER cases through Price Alert v5 (PRICE-ALERT.md §15).
//   TAG=f1 node flyers.mjs   → flyers_v5_f1.json and a score line
//   VALUE=1 TAG=f3 node flyers.mjs → each reference as the 2026-12-08 migration
//     leaves it: compared per kg, litre or piece, default ticks (brand and the
//     stated variants), target and wanted prices converted by the same factor.
// Each watch gets all its flyer offers in one 'flyers' sweep (D1 only, as in
// production, so the plausibility guard has its peers), the live ministral-14b
// judge with two votes, and sweeps repeat until nothing waits for the judge.
// Score: SAME found / pending / rejected; a match on NOT or NEVER is a false
// match; a printed price per item must come out exact; a noAlert case (a
// hidden pack) must never be alertable.
import { readFileSync, writeFileSync } from 'node:fs';
import { chat } from '../value-watch-judge-2026-11-03/mistral.mjs';
const E = new URL('../../src/priceAlert/', import.meta.url).href;
const { buildJudgeRequest, parseJudgeReply, JUDGE_MODEL, VERDICT } = await import(E + 'identity.js');
const { sweepWatch } = await import(E + 'sweep.js');
const { createMemoryPriceAlertStore } = await import(E + 'store.js');
const { plausibilityOf, eligible, EPS } = await import(E + 'decide.js');
const { normalizeMatch } = await import(E + 'identity.js');
const { basisOf } = await import(E + 'quantity.js');
const VALUE = process.env.VALUE === '1';
const round4 = (n) => Math.round(n * 10000) / 10000;

const tag = process.env.TAG || 'f1';
const { refs, cases } = JSON.parse(readFileSync(new URL('flyer-cases.json', import.meta.url), 'utf8'));
let judgeCalls = 0;
const judge = async (reference, candidates) => {
  judgeCalls += 1;
  const reply = await chat(buildJudgeRequest(reference, candidates, { model: JUDGE_MODEL }));
  return parseJudgeReply(reply.content, candidates.length);
};
// The offer row shape the engine's offer store returns, Vision-read.
const row = (x, i) => ({
  id: `bench:${x.store}:${i}`, store: x.store, region: 'central', source: 'images', name: x.name, name_ar: null,
  price: x.price, currency: 'SAR', e_name: x.name, e_name_ar: null, e_corroboration: 1, e_brand: null, e_size: x.size,
});

const results = [];
for (const [refKey, stored] of Object.entries(refs)) {
  const basis = VALUE ? basisOf(stored.item) : null;
  const factor = basis ? basis.value / stored.item.value : 1;
  const product = basis
    ? { ...stored, basis, match: normalizeMatch(null, stored), targetValue: round4(Number(stored.targetValue) * factor) }
    : stored;
  const mine = cases.map((x, i) => ({ ...x, i })).filter((x) => x.ref === refKey);
  if (!mine.length) continue;
  const store = createMemoryPriceAlertStore();
  const rows = mine.map((x) => row(x, x.i));
  const ctx = {
    priceAlertStore: store,
    offerStore: { async search() { return rows.map((r) => ({ ...r })); } },
    minimartStore: null,
    priceAlertJudge: judge,
  };
  const id = `bench-${refKey}`;
  await store.createWatch({ id, profileId: 'bench-profile', createdAt: new Date().toISOString(), product, targetEach: Number(product.targetValue) });
  await store.updateWatch(id, { seedPending: false });
  let sweeps = 0; let res;
  do {
    res = await sweepWatch(ctx, await store.getWatch(id), { mode: 'flyers', now: new Date(Date.now() + sweeps * 60000) });
    await store.updateWatch(id, { stateJson: JSON.stringify({ ...res.state, inDeal: false, lastAlert: null, deal: null }) });
    sweeps += 1;
  } while (res.waiting > 0 && sweeps < 6);
  const listed = (await store.listListings(id)).map((r) => ({ ...r, current: true }));
  const plausible = plausibilityOf(listed, { baseline: null });
  for (const x of mine) {
    const r = listed.find((l) => l.listingId === `offer:bench:${x.store}:${x.i}`);
    const target = Number(product.targetValue);
    const alertable = Boolean(r && eligible(r, plausible.get(r.key)) && r.value <= target + EPS);
    results.push({
      ref: refKey, store: x.store, name: x.name, size: x.size, price: x.price, label: x.label, each: x.each != null ? round4(x.each * factor) : null, noAlert: Boolean(x.noAlert),
      verdict: r?.verdict ?? 'not seen', reason: r?.reason ?? null, value: r?.value ?? null, values: r?.values || [],
      valueNote: r?.valueNote || null, plausible: r ? plausible.get(r.key) || null : null, alertable,
    });
  }
}

const same = results.filter((r) => r.label === 'SAME');
const found = same.filter((r) => r.verdict === VERDICT.MATCH).length;
const pending = same.filter((r) => r.verdict === VERDICT.UNSURE || r.verdict === VERDICT.WAITING).length;
const missed = same.filter((r) => r.verdict === VERDICT.REJECT || r.verdict === 'not seen');
const falses = results.filter((r) => r.label !== 'SAME' && r.verdict === VERDICT.MATCH);
const priced = same.filter((r) => r.each != null && r.verdict === VERDICT.MATCH);
const wrongEach = priced.filter((r) => r.value == null || Math.abs(r.value - r.each) > 0.005);
const badAlerts = results.filter((r) => r.noAlert && r.alertable);
for (const r of results) {
  const mark = (r.label !== 'SAME' && r.verdict === VERDICT.MATCH) ? 'FALSE'
    : (r.label === 'SAME' && r.verdict === VERDICT.REJECT) ? 'MISSED' : '';
  console.log(`${r.label.padEnd(5)} ${r.ref.padEnd(13)} ${r.store.padEnd(10)} ${r.name.slice(0, 44).padEnd(44)} | ${String(r.size).padEnd(18)} ${String(r.price).padEnd(6)} → ${r.verdict}/${r.reason} value ${r.value ?? '-'}${r.each != null ? ` (want ${r.each})` : ''} ${r.valueNote || ''} ${r.plausible || ''}${r.alertable ? ' ALERTABLE' : ''} ${mark}`);
}
const summary = {
  cases: results.length, same: same.length, found, pending, missedByReject: missed.length,
  falseMatches: falses.length, eachChecked: priced.length, eachWrong: wrongEach.length,
  noAlertBroken: badAlerts.length, judgeCalls,
};
console.log(`\n== flyers ${tag}: SAME found ${found}/${same.length}, pending ${pending}, missed-by-reject ${missed.length}; FALSE matches ${falses.length} of ${results.length - same.length}; per-item exact ${priced.length - wrongEach.length}/${priced.length}; hidden-pack cases alertable ${badAlerts.length}; judge calls ${judgeCalls}`);
writeFileSync(new URL(`flyers_v5_${tag}.json`, import.meta.url), JSON.stringify({ summary, results }, null, 1));
