// Price Alert per kg / litre / piece (2026-12-08, PRICE-ALERT.md §6): moves
// every watch made per item of its own size to a basis (quantity.js basisOf).
// The owner: "1000 g for 30 sr is better than 800 at 28 .. the value of the
// product not the size that matters".
//
// Per watch, ONE factor = basis / item size (185 g → per kg: × 1000/185):
//   • product_json  + basis + match (the default ticks: brand and the stated
//                     variants on, the size off);
//   • target_each   × factor;
//   • listings      value × factor (what the new code computes from the row);
//   • open events   value and target × factor, item_label = the basis;
//   • state         a fresh start (as a new target): seed_pending = 1, the
//                     index due now, the deal and last alert cleared.
// Ended events keep their own label ("185 g") and values: still true.
//
// Every statement is guarded by "not moved yet" (no basis in product_json), and
// a watch's own row is updated last, so the file can run twice harmlessly. Run
// it with `d1 execute --file` (one transaction), when no sweep holds a lease
// and away from the 07:00 / 19:00 rounds.
//
// The SQL names watch ids: it is written OUTSIDE this public repository.
//
//   1. export (read-only), from brochure-engine/:
//        wrangler d1 execute brochure-engine --remote --env= --json \
//          --command "SELECT * FROM price_alerts" > <dir>/watches-full.json
//   2. node migrate-2026-12-08-price-alert-value.mjs <dir> <out.sql>
//   3. rehearse on a local copy (also <dir>/listings-<n>.json, <dir>/events.json):
//        node migrate-2026-12-08-price-alert-value.mjs --rehearse <dir> <out.sql>
//   4. wrangler d1 execute brochure-engine --remote --env= --file <out.sql>
//
// The way back, with a rollback to the engine before 2026-12-08 (it reads
// target_each and every value per item of the watched size: a tuna target of
// 32.43 a kilo would read as 32.43 a can). From an export taken then:
//        node migrate-2026-12-08-price-alert-value.mjs --back <dir> <back.sql>
//   the same factor the other way, product_json without basis and match, open
//   events back to the item's own label, a fresh start again. Guarded by
//   "moved" (a basis in product_json); --rehearse proves the round trip.

import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { basisOf, formatItem, rowValue } from './src/priceAlert/quantity.js';
import { normalizeMatch } from './src/priceAlert/identity.js';

const round4 = (n) => Math.round(n * 10000) / 10000;
const q = (v) => (v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const rowsOf = (file) => JSON.parse(readFileSync(file, 'utf8'))[0].results;

export function planWatch(w, nowIso) {
  const product = JSON.parse(w.product_json);
  if (product.basis) return { id: w.id, skip: 'already per kg, litre or piece' };
  const item = product.item;
  const basis = basisOf(item);
  if (!basis || !(item?.value > 0) || item.unit !== basis.unit) return { id: w.id, skip: 'no size to compare by' };
  const num = basis.value;
  const den = item.value;
  const factor = num / den;
  const next = { ...product, basis, match: normalizeMatch(null, product) };
  const state = w.state_json ? JSON.parse(w.state_json) : {};
  const best = state.best ? { ...state.best, value: Number.isFinite(state.best.value) ? round4(state.best.value * factor) : state.best.value } : null;
  const nextState = { ...state, inDeal: false, isClose: false, deal: null, lastAlert: null, episode: (state.episode || 0) + 1, best };
  const target = round4(w.target_each * factor);
  const notMoved = `EXISTS (SELECT 1 FROM price_alerts WHERE id = ${q(w.id)} AND json_extract(product_json, '$.basis') IS NULL)`;
  const sql = [`-- ${formatItem(item)} → per ${formatItem(basis)}: × ${num}/${den}; target ${w.target_each} → ${target}`];
  if (factor !== 1) {
    sql.push(`UPDATE price_alert_events SET value = ROUND(value * ${num}.0 / ${den}, 4), target_each = ROUND(target_each * ${num}.0 / ${den}, 4), item_label = ${q(formatItem(basis))} WHERE watch_id = ${q(w.id)} AND ended_at IS NULL AND ${notMoved};`);
    sql.push(`UPDATE price_alert_listings SET value = ROUND(value * ${num}.0 / ${den}, 4) WHERE watch_id = ${q(w.id)} AND value IS NOT NULL AND ${notMoved};`);
  } else {
    sql.push(`UPDATE price_alert_events SET item_label = ${q(formatItem(basis))} WHERE watch_id = ${q(w.id)} AND ended_at IS NULL AND ${notMoved};`);
  }
  sql.push(`UPDATE price_alerts SET product_json = ${q(JSON.stringify(next))}, target_each = ${target}, state_json = ${q(JSON.stringify(nextState))}, seed_pending = 1, index_state = 'due', index_due_at = ${q(nowIso)}, index_passes = 0, updated_at = ${q(nowIso)} WHERE id = ${q(w.id)} AND json_extract(product_json, '$.basis') IS NULL;`);
  return { id: w.id, factor, num, den, target, product: next, sql: sql.join('\n') };
}

// One watch back to per item of its own size (watches made after 2026-12-08
// included: every product with a basis).
export function planBack(w, nowIso) {
  const product = JSON.parse(w.product_json);
  if (!product.basis) return { id: w.id, skip: 'per item already' };
  const { basis, match, ...legacy } = product;
  const item = product.item;
  if (!(item?.value > 0) || item.unit !== basis.unit || !(basis.value > 0)) return { id: w.id, skip: 'no size to compare by' };
  const num = item.value;
  const den = basis.value;
  const factor = num / den;
  const state = w.state_json ? JSON.parse(w.state_json) : {};
  const best = state.best ? { ...state.best, value: Number.isFinite(state.best.value) ? round4(state.best.value * factor) : state.best.value } : null;
  const nextState = { ...state, inDeal: false, isClose: false, deal: null, lastAlert: null, episode: (state.episode || 0) + 1, best };
  const target = round4(w.target_each * factor);
  const moved = `EXISTS (SELECT 1 FROM price_alerts WHERE id = ${q(w.id)} AND json_extract(product_json, '$.basis') IS NOT NULL)`;
  const sql = [`-- per ${formatItem(basis)} → per ${formatItem(item)}: × ${num}/${den}; target ${w.target_each} → ${target}`];
  sql.push(`UPDATE price_alert_events SET value = ROUND(value * ${num}.0 / ${den}, 4), target_each = ROUND(target_each * ${num}.0 / ${den}, 4), item_label = ${q(formatItem(item))} WHERE watch_id = ${q(w.id)} AND ended_at IS NULL AND item_label = ${q(formatItem(basis))} AND ${moved};`);
  if (factor !== 1) sql.push(`UPDATE price_alert_listings SET value = ROUND(value * ${num}.0 / ${den}, 4) WHERE watch_id = ${q(w.id)} AND value IS NOT NULL AND ${moved};`);
  sql.push(`UPDATE price_alerts SET product_json = ${q(JSON.stringify(legacy))}, target_each = ${target}, state_json = ${q(JSON.stringify(nextState))}, seed_pending = 1, index_state = 'due', index_due_at = ${q(nowIso)}, index_passes = 0, updated_at = ${q(nowIso)} WHERE id = ${q(w.id)} AND json_extract(product_json, '$.basis') IS NOT NULL;`);
  return { id: w.id, factor, num, den, target, product: legacy, sql: sql.join('\n') };
}

export function buildBackSql(watches, nowIso = new Date().toISOString()) {
  const plans = watches.map((w) => planBack(w, nowIso));
  const body = plans.filter((p) => p.sql).map((p) => p.sql).join('\n\n');
  return { plans, sql: `-- Price Alert back to per item, generated ${nowIso} (migrate-2026-12-08-price-alert-value.mjs --back)\n\n${body}\n` };
}

export function buildSql(watches, nowIso = new Date().toISOString()) {
  const plans = watches.map((w) => planWatch(w, nowIso));
  const body = plans.filter((p) => p.sql).map((p) => p.sql).join('\n\n');
  return { plans, sql: `-- Price Alert per kg / litre / piece, generated ${nowIso} (migrate-2026-12-08-price-alert-value.mjs)\n\n${body}\n` };
}

// A local copy (node:sqlite) with the exported rows: run the SQL, check every
// number against the new code, run it again and check nothing moves.
async function rehearse(dir, sqlText, plans) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const schema = readFileSync(new URL('./migrate-2026-12-07-price-alert.sql', import.meta.url), 'utf8')
    .replace(/--[^\n]*/g, '').split(';').map((s) => s.trim()).filter((s) => /^CREATE (TABLE|INDEX)/i.test(s));
  for (const s of schema) db.exec(s);
  const insert = (table, row) => {
    const cols = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => row[c]));
  };
  for (const w of rowsOf(`${dir}/watches-full.json`)) insert('price_alerts', w);
  for (const f of readdirSync(dir).filter((n) => /^listings-\d+\.json$/.test(n))) for (const r of rowsOf(`${dir}/${f}`)) insert('price_alert_listings', r);
  for (const e of rowsOf(`${dir}/events.json`)) insert('price_alert_events', e);
  const snapshot = () => JSON.stringify(['price_alerts', 'price_alert_listings', 'price_alert_events']
    .map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()));
  const before = {
    listings: db.prepare('SELECT * FROM price_alert_listings').all(),
    events: db.prepare('SELECT * FROM price_alert_events').all(),
  };
  db.exec('BEGIN'); db.exec(sqlText); db.exec('COMMIT');
  const once = snapshot();
  db.exec('BEGIN'); db.exec(sqlText); db.exec('COMMIT');
  const problems = [];
  if (snapshot() !== once) problems.push('a second run changed rows');
  let checked = 0;
  for (const p of plans.filter((x) => x.sql)) {
    const w = db.prepare('SELECT * FROM price_alerts WHERE id = ?').get(p.id);
    const product = JSON.parse(w.product_json);
    if (!product.basis || w.target_each !== p.target || w.seed_pending !== 1 || w.index_state !== 'due') problems.push(`${p.id}: watch row`);
    for (const old of before.listings.filter((r) => r.watch_id === p.id)) {
      const now = db.prepare('SELECT value FROM price_alert_listings WHERE watch_id = ? AND listing_key = ?').get(p.id, old.listing_key).value;
      const want = old.value == null ? null : round4(old.value * p.factor);
      // SQLite and JavaScript may round the fourth decimal apart (64.70625).
      if (now !== want && !(now != null && Math.abs(now - want) <= 0.00015)) problems.push(`${p.id} ${old.listing_key}: ${now} ≠ ${want}`);
      // The new code from the row itself (rows valued per item of the watched size).
      const fresh = rowValue({ price: old.price, pack: old.pack, itemValue: old.item_value, itemUnit: old.item_unit }, product);
      if (now != null && fresh != null && Math.abs(now - fresh) > Math.max(0.002, fresh * 0.0005)) problems.push(`${p.id} ${old.listing_key}: stored ${now}, the row says ${fresh}`);
      checked += 1;
    }
    for (const old of before.events.filter((e) => e.watch_id === p.id)) {
      const now = db.prepare('SELECT value, target_each, item_label FROM price_alert_events WHERE id = ?').get(old.id);
      if (old.ended_at) {
        if (now.value !== old.value || now.target_each !== old.target_each || now.item_label !== old.item_label) problems.push(`${old.id}: an ended event changed`);
      } else if (now.item_label !== formatItem(product.basis)
        || (old.value != null && Math.abs(now.value - round4(old.value * p.factor)) > 0.0001)
        || Math.abs(now.target_each - round4(old.target_each * p.factor)) > 0.0001) {
        problems.push(`${old.id}: open event not moved`);
      }
    }
  }
  // The way back on the moved copy: every watch, listing and open event as it
  // was (to the fourth decimal), ended events untouched, a second run idle.
  const { sql: backSql } = buildBackSql(db.prepare('SELECT * FROM price_alerts').all());
  db.exec('BEGIN'); db.exec(backSql); db.exec('COMMIT');
  const back = snapshot();
  db.exec('BEGIN'); db.exec(backSql); db.exec('COMMIT');
  if (snapshot() !== back) problems.push('back: a second run changed rows');
  const near = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) <= 0.0002);
  for (const orig of rowsOf(`${dir}/watches-full.json`)) {
    const w = db.prepare('SELECT * FROM price_alerts WHERE id = ?').get(orig.id);
    if (JSON.stringify(JSON.parse(w.product_json)) !== JSON.stringify(JSON.parse(orig.product_json))) problems.push(`back ${orig.id}: product`);
    if (!near(w.target_each, orig.target_each)) problems.push(`back ${orig.id}: target ${w.target_each} ≠ ${orig.target_each}`);
  }
  for (const old of before.listings) {
    const now = db.prepare('SELECT value FROM price_alert_listings WHERE watch_id = ? AND listing_key = ?').get(old.watch_id, old.listing_key).value;
    if (!near(now, old.value)) problems.push(`back ${old.watch_id} ${old.listing_key}: ${now} ≠ ${old.value}`);
  }
  for (const old of before.events) {
    const now = db.prepare('SELECT value, target_each, item_label FROM price_alert_events WHERE id = ?').get(old.id);
    if (!near(now.value, old.value) || !near(now.target_each, old.target_each) || now.item_label !== old.item_label) problems.push(`back ${old.id}: event`);
  }
  return { problems, checked };
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('/migrate-2026-12-08-price-alert-value.mjs')) {
  const args = process.argv.slice(2);
  const rehearsing = args[0] === '--rehearse';
  const backing = args[0] === '--back';
  const [dir, out] = rehearsing || backing ? args.slice(1) : args;
  if (!dir || !out) {
    console.error('usage: node migrate-2026-12-08-price-alert-value.mjs [--rehearse | --back] <export dir> <out.sql>');
    process.exit(2);
  }
  if (backing) {
    const { plans, sql } = buildBackSql(rowsOf(`${dir}/watches-full.json`));
    writeFileSync(out, sql);
    for (const p of plans) console.log(p.skip ? `skip   ${p.skip}` : `back   × ${p.num}/${p.den} → target ${p.target} per ${formatItem(p.product.item)}`);
    console.log(`${plans.filter((p) => p.sql).length} of ${plans.length} watches; SQL written (${sql.length} bytes)`);
    process.exit(0);
  }
  const { plans, sql } = buildSql(rowsOf(`${dir}/watches-full.json`));
  writeFileSync(out, sql);
  for (const p of plans) console.log(p.skip ? `skip   ${p.skip}` : `move   × ${p.num}/${p.den} → target ${p.target} per ${formatItem(p.product.basis)}`);
  console.log(`${plans.filter((p) => p.sql).length} of ${plans.length} watches; SQL written (${sql.length} bytes)`);
  if (rehearsing) {
    const { problems, checked } = await rehearse(dir, sql, plans);
    console.log(`rehearsal: ${checked} listing rows checked, ${problems.length} problems`);
    for (const p of problems.slice(0, 20)) console.log('  ', p);
    process.exit(problems.length ? 1 : 0);
  }
}
