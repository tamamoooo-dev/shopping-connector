// priceAlert/decide.js — when the owner hears (PRICE-ALERT.md §7). Pure.
//
//   best      the lowest trustworthy value among matched listings;
//   episodes  a stretch where the best stays at or below the target: one
//             "target" alert, then a "lower" alert per further 5% drop;
//   close     the owner's optional "tell me when within N%" (kept from v4);
//   seeding   a watch never alerts on what it already saw at creation;
//   ending    an alert is marked ended once its listing is gone or above;
//   questions an unsure listing that WOULD be a deal is asked about, once.

import { normalizeText } from '../matching.js';
import { plausibility, sameItemSize } from './quantity.js';
import { VERDICT, namesBrand } from './identity.js';

export const EPS = 0.005;          // half a halala: 4.1667 at a 4.1667 target is a hit
export const LOWER_STEP = 0.05;    // a further 5% drop within an episode
export const GONE_AFTER_MISSED = 2; // rounds an `ok` store must miss a listing
export const FAR_BELOW = 0.25;     // under a quarter of the target: another product or a misread count
export const NEAR_TARGET = 0.85;   // within 15% under the owner's own target is never "too low"

export function dealKey({ store, name, price }) {
  return `${store || ''}|${normalizeText(name || '').slice(0, 120)}|${Number(price).toFixed(2)}`;
}

// FNV-1a, 32-bit, hex — stable short ids for alert rows.
export function fnv(text) {
  let h = 0x811c9dc5;
  for (const ch of String(text)) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

// Plausibility over the matched values (§6.1). Mutates nothing; returns
// Map(key → 'ok'|'high'|'low'|null). `baseline` = the reference's own value.
// The owner's target bounds "too low" both ways: a value within 15% under it
// is what the owner asked for, even where the median sits far above it (Uno
// 2026-12-08: target 1.25, median 2.63, so every deal was "too low"); one
// under a quarter of it is never the product at a real price, whatever the
// peers say, even with too few of them for the median.
// A value per kg, litre or piece differs by size (a 125 ml carton costs more a
// litre than a 1 L one, 2026-12-08), so a row is held to the matched rows of
// its own item size; `item` is the size the baseline is of. A row or peer
// whose size is not known is held to all.
export function plausibilityOf(rows, { baseline = null, target = null, item = null } = {}) {
  const itemOf = (r) => (r.itemValue > 0 && r.itemUnit ? { value: r.itemValue, unit: r.itemUnit } : null);
  const matched = rows.filter((r) => r.verdict === VERDICT.MATCH && Number.isFinite(r.value));
  const peersOf = (own) => {
    const peers = matched.filter((m) => sameItemSize(itemOf(m), own) !== false).map((m) => m.value);
    if (Number.isFinite(baseline) && sameItemSize(item, own) !== false) peers.push(baseline);
    return peers;
  };
  const line = Number.isFinite(target) && target > 0 ? target : null;
  const out = new Map();
  for (const r of rows) {
    if (!Number.isFinite(r.value)) { out.set(r.key, null); continue; }
    let p = plausibility(r.value, peersOf(itemOf(r)));
    if (line != null && r.value > 0 && r.value < line * FAR_BELOW) p = 'low';
    else if (line != null && p === 'low' && r.value >= line * NEAR_TARGET - EPS) p = 'ok';
    out.set(r.key, p);
  }
  return out;
}

// A row may be the deal: matched, valued, plausible, not out of stock, and
// seen in this sweep (or kept while its store failed). A value too low to
// trust stands once the owner has looked at the listing and said yes (§7.5).
export function eligible(row, plausible = null) {
  return row.verdict === VERDICT.MATCH && Number.isFinite(row.value) && row.value > 0
    && row.inStock !== false && row.current !== false
    && plausible !== 'high' && (plausible !== 'low' || row.verdictBy === 'owner');
}

export function bestOf(rows, plausible = new Map()) {
  let best = null;
  for (const r of rows) {
    if (!eligible(r, plausible.get(r.key))) continue;
    if (!best || r.value < best.value - 1e-9 || (Math.abs(r.value - best.value) < 1e-9 && r.source === 'online' && best.source !== 'online')) best = r;
  }
  return best;
}

// What happened to the previous deal's own listing this sweep:
// 'seen-below' | 'seen-above' | 'gone' | 'unknown'. Only this may end an episode.
export function dealStatusOf(prevDeal, rows, target) {
  if (!prevDeal?.key) return null;
  const row = rows.find((r) => r.key === prevDeal.key);
  if (!row) return 'gone';
  if (row.current === false) return row.missingRounds >= GONE_AFTER_MISSED ? 'gone' : 'unknown';
  if (row.verdict !== VERDICT.MATCH || row.inStock === false) return 'gone';
  if (!Number.isFinite(row.value)) return 'unknown';
  return row.value <= target + EPS ? 'seen-below' : 'seen-above';
}

// The episode state machine.
//   prev  = { episode, inDeal, isClose, deal: {key, value} | null, lastAlert: {key, value, kind} | null }
//   round = { best, target, closePct, dealStatus, seed }
// `seed` (the first pass after creation or a target change): a deal already
// there is remembered without an alert.
export function decideRound(prev = {}, round = {}) {
  const { best, target, closePct = null, dealStatus = null, seed = false } = round;
  const closeLine = Number.isFinite(closePct) && closePct > 0 ? target * (1 + closePct / 100) : null;
  const hit = Boolean(best) && best.value <= target + EPS;
  const close = !hit && Boolean(best) && closeLine != null && best.value <= closeLine + EPS;
  const conclusive = dealStatus === 'seen-above' || dealStatus === 'gone' || !prev.deal;
  let episode = Number(prev.episode) || 0;
  let inDeal = hit;
  let isClose = close;
  let lastAlert = prev.lastAlert || null;
  let kind = null;

  if (!hit && prev.inDeal) {
    if (conclusive) {
      episode += 1;
      // Gone and back unchanged is not news; seen going UP and back down is.
      if (dealStatus === 'seen-above') lastAlert = null;
    } else {
      inDeal = true;
      isClose = false;
    }
  }
  if (!hit && !close && prev.isClose && !conclusive) isClose = true;

  if (hit) {
    if (!prev.inDeal) {
      if (!lastAlert || lastAlert.key !== best.key) kind = 'target';
    } else if (lastAlert?.value != null && best.value <= lastAlert.value * (1 - LOWER_STEP) + 1e-9) {
      kind = 'lower';
    }
  } else if (close && !prev.isClose && !prev.inDeal && (!lastAlert || lastAlert.key !== best.key)) {
    kind = 'close';
  }
  if (kind && seed) {
    lastAlert = { key: best.key, value: best.value, kind: 'seed' };
    kind = null;
  } else if (kind) {
    lastAlert = { key: best.key, value: best.value, kind };
  }
  const deal = hit || close
    ? { key: best.key, value: best.value }
    : (inDeal || isClose) ? prev.deal || null : null;
  return { kind, inDeal, isClose, deal, lastAlert, episode };
}

// A "lower" alert carries its value: each further drop on one listing within
// an episode is an alert of its own (with one id per kind, INSERT OR IGNORE
// dropped the second drop on the same listing, its push too).
export function alertId(watchId, episode, key, kind, value = null) {
  const id = `a_${watchId}_e${episode}_${fnv(key)}_${kind}`;
  return kind === 'lower' && Number.isFinite(value) ? `${id}_${Math.round(value * 10000)}` : id;
}

export function questionId(watchId, key) {
  return `q_${watchId}_${fnv(key)}`;
}

// Whether a listing is worth asking about now (§7.5): unsure, or a value too
// low to trust, or two pack readings — whose most CAUTIOUS value is at or
// below the target, so that a yes could alert. Never the owner's own; never
// one under a quarter of the target (another product or a misread count);
// an unsure one only when the listing names the watched brand itself.
// → { value, why } | null
export function questionOf(r, target, plausible = new Map(), product = null) {
  if (r.verdictBy === 'owner' || r.current === false || r.inStock === false) return null;
  const cautious = Array.isArray(r.values) && r.values.length ? Math.max(...r.values) : r.value;
  if (!Number.isFinite(cautious) || cautious > target + EPS || cautious < target * FAR_BELOW) return null;
  const low = plausible.get(r.key) === 'low';
  const unsure = r.verdict === VERDICT.UNSURE;
  const conflict = r.verdict === VERDICT.MATCH && r.valueNote === 'pack_conflict';
  if (!unsure && !(r.verdict === VERDICT.MATCH && low) && !conflict) return null;
  if (unsure && product && !namesBrand({ name: r.name, brand: r.brand }, product)) return null;
  return { value: cautious, why: unsure ? 'identity' : low ? 'too_low' : 'pack' };
}

// Listings to ask about in this sweep: worth asking and never asked before
// (`askedAt`): each listing key is asked once.
export function questionsFrom(rows, target, plausible = new Map(), product = null) {
  const out = [];
  for (const r of rows) {
    if (r.askedAt) continue;
    const q = questionOf(r, target, plausible, product);
    if (q) out.push({ row: r, ...q });
  }
  return out.sort((a, b) => a.value - b.value);
}

// Open questions no longer worth asking: the listing gone (an `ok` store
// missed it twice) or forgotten, settled by a rule or the owner, out of
// stock, or above the target now. A listing its failed store could not
// show this time keeps its question. `seen` = the keys this sweep looked at
// (null: all): one it did not look at has no fresh readings (a pack read
// two ways keeps none), so it is held to the value it was asked with.
export function endedQuestions(openQuestions, rows, target, plausible = new Map(), product = null, seen = null) {
  const ended = [];
  for (const q of openQuestions) {
    if (q.kind !== 'question') continue;
    const row = rows.find((r) => r.key === q.listingKey);
    if (!row) { ended.push(q.id); continue; }
    if (row.current === false && !(row.missingRounds >= GONE_AFTER_MISSED)) continue;
    const fresh = !seen || seen.has(row.key);
    const held = fresh || Number.isFinite(row.value) ? row : { ...row, value: q.value };
    if (!questionOf(held, target, plausible, product)) ended.push(q.id);
  }
  return ended;
}

// Open alerts whose deal has ended: its listing gone (an `ok` store missed it
// twice, or it is no longer a match), its value now above the target (a
// "close" alert: above the owner's close line), or a newer alert raised on the
// same listing in this sweep (`fresh`): one card per listing, so one price per
// link (2026-12-08).
export function endedAlerts(openAlerts, rows, target, { closePct = null, fresh = [] } = {}) {
  const newer = new Map();
  for (const e of fresh) if (e.kind !== 'question' && e.listingKey) newer.set(e.listingKey, e.id);
  const ended = [];
  for (const a of openAlerts) {
    if (a.kind === 'question') continue;
    if (newer.has(a.listingKey) && newer.get(a.listingKey) !== a.id) { ended.push(a.id); continue; }
    const row = rows.find((r) => r.key === a.listingKey);
    if (!row) { ended.push(a.id); continue; }
    if (row.current === false && row.missingRounds >= GONE_AFTER_MISSED) { ended.push(a.id); continue; }
    if (row.verdict === VERDICT.REJECT || row.inStock === false) { ended.push(a.id); continue; }
    // Against the target the alert was raised under: a new target is a new
    // question, and never ends an offer that is still there at its price.
    const own = Number(a.targetEach) > 0 ? Number(a.targetEach) : target;
    const pct = Number(closePct);
    const line = a.kind === 'close' ? (pct > 0 ? own * (1 + pct / 100) : Infinity) : own;
    if (Number.isFinite(row.value) && row.value > line + EPS) ended.push(a.id);
  }
  return ended;
}
