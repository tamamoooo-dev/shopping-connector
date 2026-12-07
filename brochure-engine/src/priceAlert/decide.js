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
import { plausibility } from './quantity.js';
import { VERDICT } from './identity.js';

export const EPS = 0.005;          // half a halala: 4.1667 at a 4.1667 target is a hit
export const LOWER_STEP = 0.05;    // a further 5% drop within an episode
export const GONE_AFTER_MISSED = 2; // rounds an `ok` store must miss a listing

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
export function plausibilityOf(rows, { baseline = null } = {}) {
  const peers = rows.filter((r) => r.verdict === VERDICT.MATCH && Number.isFinite(r.value)).map((r) => r.value);
  if (Number.isFinite(baseline)) peers.push(baseline);
  const out = new Map();
  for (const r of rows) out.set(r.key, Number.isFinite(r.value) ? plausibility(r.value, peers) : null);
  return out;
}

// A row may be the deal: matched, valued, plausible, not out of stock, and
// seen in this sweep (or kept while its store failed).
export function eligible(row, plausible = null) {
  return row.verdict === VERDICT.MATCH && Number.isFinite(row.value) && row.value > 0
    && row.inStock !== false && row.current !== false
    && plausible !== 'high' && plausible !== 'low';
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

export function alertId(watchId, episode, key, kind) {
  return `a_${watchId}_e${episode}_${fnv(key)}_${kind}`;
}

export function questionId(watchId, key) {
  return `q_${watchId}_${fnv(key)}`;
}

// Listings worth asking about (§7.5): unsure, or a value too low to trust,
// or two pack readings — whose most CAUTIOUS value is at or below the target.
// Never a listing already asked (`askedAt`) or answered by the owner.
export function questionsFrom(rows, target, plausible = new Map()) {
  const out = [];
  for (const r of rows) {
    if (r.askedAt || r.verdictBy === 'owner' || r.current === false || r.inStock === false) continue;
    const cautious = Array.isArray(r.values) && r.values.length ? Math.max(...r.values) : r.value;
    if (!Number.isFinite(cautious) || cautious > target + EPS) continue;
    const low = plausible.get(r.key) === 'low';
    const unsure = r.verdict === VERDICT.UNSURE;
    const conflict = r.verdict === VERDICT.MATCH && r.valueNote === 'pack_conflict';
    if (!unsure && !(r.verdict === VERDICT.MATCH && low) && !conflict) continue;
    out.push({ row: r, value: cautious, why: unsure ? 'identity' : low ? 'too_low' : 'pack' });
  }
  return out.sort((a, b) => a.value - b.value);
}

// Open alerts whose deal has ended: its listing gone (an `ok` store missed it
// twice, or it is no longer a match) or its value now above the target.
export function endedAlerts(openAlerts, rows, target) {
  const ended = [];
  for (const a of openAlerts) {
    if (a.kind === 'question') continue;
    const row = rows.find((r) => r.key === a.listingKey);
    if (!row) { ended.push(a.id); continue; }
    if (row.current === false && row.missingRounds >= GONE_AFTER_MISSED) { ended.push(a.id); continue; }
    if (row.verdict === VERDICT.REJECT || row.inStock === false) { ended.push(a.id); continue; }
    // Against the target the alert was raised under: a new target is a new
    // question, and never ends an offer that is still there at its price.
    const own = Number(a.targetEach) > 0 ? Number(a.targetEach) : target;
    const line = a.kind === 'close' ? Infinity : own + EPS;
    if (Number.isFinite(row.value) && row.value > line && a.kind !== 'close') ended.push(a.id);
  }
  return ended;
}
