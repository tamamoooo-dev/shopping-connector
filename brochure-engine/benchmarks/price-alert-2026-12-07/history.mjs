// History check: every alert v4 ever sent, through Price Alert v5's identity
// (rules, two-vote judge, size check) and per-item value.
//   REPLAY_DIR=<folder with watches-full.json, wl-open.json, alerts.json> node history.mjs
// Live data stays in REPLAY_DIR (outside the repo: it carries profile ids).
// An alert row keeps the name and the price paid; the size, barcodes and
// listing id come from v4's stored row of the same watch, store and name when
// it still exists. Out: REPLAY_DIR/history-v5.json and one line per alert.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chat } from '../value-watch-judge-2026-11-03/mistral.mjs';
const E = new URL('../../src/priceAlert/', import.meta.url).href;
const {
  buildJudgeRequest, parseJudgeReply, JUDGE_MODEL, VERDICT, combineVotes, judgedVerdict, ruleVerdict, siblingBarcode,
} = await import(E + 'identity.js');
const { valueOf } = await import(E + 'quantity.js');
const { EPS } = await import(E + 'decide.js');

const DIR = process.env.REPLAY_DIR;
if (!DIR) throw new Error('REPLAY_DIR is required');
const rows = (f) => JSON.parse(readFileSync(join(DIR, f), 'utf8'))[0].results;
const watches = new Map(rows('watches-full.json').filter((w) => w.reference_json).map((w) => [w.id, w]));
const v4rows = rows('wl-open.json');
const alerts = rows('alerts.json');
// Checked by hand on 2026-12-07 (the migration marks them doubtful): another item size.
const KNOWN_WRONG = new Set(['a_e014e790cc', 'a_wr_4932b9e772e3a5d2', 'a_wr_2b20045069dae8e2']);

let judgeCalls = 0;
const ask = async (product, listing, store) => {
  const req = buildJudgeRequest(product, [{ store, listing }], { model: JUDGE_MODEL });
  const votes = [];
  for (let i = 0; i < 2; i += 1) {
    try {
      judgeCalls += 1;
      votes.push(parseJudgeReply((await chat(req)).content, 1).results[0] || null);
    } catch { votes.push(null); }
  }
  return combineVotes(...votes);
};

const out = [];
for (const a of alerts) {
  const w = watches.get(a.watch_id);
  if (!w) { out.push({ id: a.id, note: 'watch gone' }); continue; }
  const product = JSON.parse(w.reference_json);
  const target = Number(product.targetValue);
  const stored = v4rows.find((r) => r.watch_id === a.watch_id && r.store === a.store && r.name === a.name);
  const listing = {
    id: stored?.listing_id || a.id,
    name: a.name,
    size: stored?.size_text || null,
    price: Number(a.purchase_price ?? a.price),
    barcodes: stored?.barcodes ? String(stored.barcodes).split(',').map((b) => b.trim()).filter(Boolean) : [],
  };
  const entry = { store: a.store, source: a.source, listing, key: `h:${a.id}` };
  const barcodes = { match: product.barcodes || [], reject: [] };
  let d = ruleVerdict(entry, product, { barcodes });
  if (!d.verdict) d = judgedVerdict(listing, product, await ask(product, listing, a.store), { assortment: d.assortment });
  const singleWatch = (Number(product.pack) || 1) === 1;
  if (singleWatch && d.verdict === VERDICT.MATCH && !['anchor', 'owner', 'barcode'].includes(d.by)
      && siblingBarcode(listing, barcodes.match)) d = { ...d, verdict: VERDICT.UNSURE, reason: 'barcode_sibling' };
  const priced = valueOf(listing, product, { aiItems: d.aiItems ?? null, aiItem: d.aiItem ?? null });
  const value = Number.isFinite(priced.value) ? priced.value : null;
  const alerts5 = d.verdict === VERDICT.MATCH && value != null && value <= target + EPS;
  const asks5 = d.verdict === VERDICT.UNSURE;
  const row = {
    id: a.id, watch: a.watch_id, store: a.store, source: a.source, name: a.name, size: listing.size,
    v4: { price: a.purchase_price ?? a.price, each: a.price, type: a.alert_type },
    v5: { verdict: d.verdict, by: d.by, reason: d.reason, value, note: priced.note || null, alerts: alerts5, asks: asks5 },
    knownWrong: KNOWN_WRONG.has(a.id),
  };
  out.push(row);
  const verdictText = alerts5 ? 'ALERT' : asks5 ? 'ASK' : 'no alert';
  console.log(`${a.id.padEnd(34)} ${a.store}/${a.source} ${String(a.name).slice(0, 44).padEnd(44)} | size ${listing.size || '-'} | v4 ${a.price} → v5 ${d.verdict}/${d.reason} value ${value ?? '-'} ${priced.note || ''} ⇒ ${verdictText}${row.knownWrong ? '  [known wrong]' : ''}`);
}
const wrongAlerted = out.filter((r) => r.knownWrong && r.v5?.alerts).length;
console.log(`\nv5 alerts ${out.filter((r) => r.v5?.alerts).length}, asks ${out.filter((r) => r.v5?.asks).length}, silent ${out.filter((r) => r.v5 && !r.v5.alerts && !r.v5.asks).length} of ${out.length}; known-wrong alerted again: ${wrongAlerted}; judge calls ${judgeCalls}`);
writeFileSync(join(DIR, 'history-v5.json'), JSON.stringify({ at: new Date().toISOString(), judgeCalls, out }, null, 1));
