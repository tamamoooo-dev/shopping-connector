// priceAlert/pcJudge.js — the judge for other sizes, on the owner's PC
// (2026-12-08, owner: "no i prefer sdk you can use opus 5.5 medium / high then
// pick one qwen cost real money so i do not want to use it since i have claude
// subscription"). PRICE-ALERT.md §5.2 rung 10b.
//
// A sweep cannot wait for the PC, so another size is QUEUED: the sweep leaves
// it waiting and files it in a set (up to 60 store products, two votes: six
// requests of 20, asked exactly as the judge for the watched size is asked).
// pc-reader/judge.mjs asks Claude Opus 5.5 on the owner's Claude plan through
// the Agent SDK and posts the replies; the engine combines the two votes,
// holds them to the rules (judgedVerdict), saves the verdicts of listings
// still waiting and has the watch decide again on the next minute tick (a
// flyers pass: D1 only, no store asked).
//
//   GET  /price-alerts/judge/queue?sets=n    the next sets (also the heartbeat)
//   POST /price-alerts/judge/answers         { id, replies: [text | null, …] }
//
// The ops page shows how it is going (judgeStatus): the ops console's Vision
// tab card and GET /price-alerts/ops.

import { JUDGE_BATCH, buildJudgeRequest, combineVotes, judgedVerdict, parseJudgeReply } from './identity.js';
import { marketDate } from '../marketDate.js';
import { readClaudeAccount } from '../readerAccount.js';

// Measured 2026-12-08 on 472 hand-labelled other sizes
// (benchmarks/price-alert-value-2026-12-08): effort high found 30 of the 51
// that are the product, medium 28; both called nothing else the product.
export const PC_JUDGE = Object.freeze({ model: 'claude-opus-5-5', effort: 'high' });
export const SET_PRODUCTS = 60;
export const SET_LEASE_MS = 15 * 60 * 1000;
export const SET_MAX_TRIES = 3;
export const SET_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
export const QUEUE_MAX_SETS = 4;
// The PC counts as off after this long without asking (ops).
export const PC_QUIET_MS = 10 * 60 * 1000;

// Two votes over `chosen`: the first in order, the second over lanes in
// reverse, so each listing meets other neighbours. -> [{ pass, batch }]
export function votePlan(chosen) {
  const lanes = Math.ceil(chosen.length / JUDGE_BATCH);
  const second = [];
  for (let lane = 0; lane < lanes; lane += 1) for (let i = lane; i < chosen.length; i += lanes) second.push(chosen[i]);
  second.reverse();
  const batches = [];
  for (const [pass, list] of [chosen, second].entries()) {
    for (let i = 0; i < list.length; i += JUDGE_BATCH) batches.push({ pass, batch: list.slice(i, i + JUDGE_BATCH) });
  }
  return batches;
}

// What the judge is asked and its answer held to: a set filed for a product
// the owner has since changed (its ticks) is dropped, never applied.
export function productHash(product = {}) {
  const text = JSON.stringify([product.name, product.nameEn, product.brand, product.item, product.pack, product.basis, product.match]);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// Sets for these other sizes, in the sweep's order (possible deals first):
// one judgement per store product, its other pack sizes decided with it.
// candidates: [{ key, store, listing, assortment }]; `baseOf(c)` names the
// store product; `isDeal(c)`: the set goes first in the queue.
export function judgeSets(product, candidates, { baseOf, isDeal = () => false }) {
  const packs = new Map();
  const products = [];
  for (const c of candidates) {
    const base = baseOf(c);
    if (packs.has(base)) packs.get(base).push(c);
    else { packs.set(base, [c]); products.push(c); }
  }
  const sets = [];
  for (let s = 0; s < products.length; s += SET_PRODUCTS) {
    const chosen = products.slice(s, s + SET_PRODUCTS);
    const requests = votePlan(chosen).map(({ pass, batch }) => {
      const body = buildJudgeRequest(product, batch.map((c) => ({ store: c.store, listing: c.listing })), { model: PC_JUDGE.model });
      return { pass, keys: batch.map((c) => c.key), system: body.messages[0].content, user: body.messages[1].content };
    });
    const members = chosen.map((c) => ({
      key: c.key,
      pack: packs.get(baseOf(c)).map((m) => ({ key: m.key, listing: m.listing, assortment: m.assortment || null })),
    }));
    sets.push({
      priority: chosen.some((c) => packs.get(baseOf(c)).some(isDeal)) ? 0 : 1,
      keys: members.flatMap((m) => m.pack.map((p) => p.key)),
      body: { requests, members },
    });
  }
  return sets;
}

// The replies (one per request; null = not answered) → a decision for every
// listing whose store product got both votes. The rest stay waiting: a later
// sweep files them again. -> [{ key, verdict, by, reason, detail }]
export function decideSet(body, product, replies) {
  const votes = new Map(body.members.map((m) => [m.key, [null, null]]));
  body.requests.forEach((r, i) => {
    const raw = replies?.[i];
    if (typeof raw !== 'string' || !raw.trim()) return;
    const { results } = parseJudgeReply(raw, r.keys.length);
    r.keys.forEach((key, j) => { if (votes.has(key) && results[j]) votes.get(key)[r.pass] = results[j]; });
  });
  const out = [];
  for (const m of body.members) {
    const answer = combineVotes(...votes.get(m.key));
    if (!answer) continue;
    for (const p of m.pack) {
      const own = p.key === m.key ? answer : { ...answer, items: null, item: null };
      const d = judgedVerdict(p.listing, product, own, { assortment: p.assortment, otherSize: true });
      out.push({ key: p.key, verdict: d.verdict, by: d.by, reason: d.reason, detail: d.detail || null });
    }
  }
  return out;
}

// POST /price-alerts/judge/answers: a set's replies, applied. A set that is
// gone (answered already, too old) or asked about a product since changed is
// not applied; a listing decided meanwhile (owner, rules) keeps its verdict.
// Replies that decide nothing (none came, none read) put the set back in the
// queue (at most SET_MAX_TRIES leases in all); otherwise the set is done and
// what got only one vote is filed again by a later sweep.
export async function answerJudgeSet(ctx, { id, replies }, { now = new Date() } = {}) {
  const store = ctx.priceAlertStore;
  const set = await store.getJudgeSet(String(id || ''));
  if (!set) return { id, status: 'gone' };
  const out = await applyJudgeSet(store, set, replies, now);
  await noteAnswer(store, out, now).catch(() => {}); // the ops tally never fails an answer
  return out;
}

async function applyJudgeSet(store, set, replies, now) {
  const { id } = set;
  const listings = set.keys.length;
  const watch = await store.getWatch(set.watchId);
  if (!watch || watch.status !== 'active' || productHash(watch.product || {}) !== set.productHash) {
    await store.deleteJudgeSet(set.id);
    return { id, status: 'dropped', watch: set.watchId, listings };
  }
  const decisions = decideSet(set.body, watch.product || {}, replies);
  if (!decisions.length) {
    await store.releaseJudgeSet(set.id);
    return { id, status: 'retry', watch: watch.id, listings, tries: set.tries };
  }
  const applied = await store.judgeListings(watch.id, decisions);
  await store.deleteJudgeSet(set.id);
  if (applied) await store.markFlyersDue([watch.id], now.toISOString());
  const verdicts = {};
  for (const d of decisions) verdicts[d.verdict] = (verdicts[d.verdict] || 0) + 1;
  return { id, status: 'ok', watch: watch.id, listings, decided: decisions.length, applied, verdicts };
}

// --- the ops page (2026-12-08, owner: "show the judge status on the ops page") ---
//
// The judge's days in numbers, in meta judge_tally: sets answered and the
// listings they decided (by verdict), sets sent back to the queue (no usable
// reply) or dropped (the watch changed), for today and the last day before it
// (the Riyadh day, as offers), plus the last answer. One small row, written
// once per answered set.
export const TALLY_KEY = 'judge_tally';

function readTally(raw) {
  try {
    const t = JSON.parse(raw || 'null');
    return t && typeof t === 'object' && !Array.isArray(t) ? t : {};
  } catch {
    return {};
  }
}

const emptyDay = (day) => ({ day, sets: 0, decided: 0, verdicts: {}, retries: 0, dropped: 0 });

// -> { today, prev }: a stored day that is not today becomes the day before.
function daysOf(tally, day) {
  if (tally.today?.day === day) return { today: tally.today, prev: tally.prev || null };
  return { today: emptyDay(day), prev: tally.today || tally.prev || null };
}

async function noteAnswer(store, out, now) {
  const tally = readTally(await store.getMeta(TALLY_KEY));
  const { today, prev } = daysOf(tally, marketDate(now));
  if (out.status === 'ok') {
    today.sets += 1;
    today.decided += out.decided || 0;
    for (const [k, n] of Object.entries(out.verdicts || {})) today.verdicts[k] = (today.verdicts[k] || 0) + n;
  } else if (out.status === 'retry') {
    today.retries += 1;
  } else if (out.status === 'dropped') {
    today.dropped += 1;
  }
  const last = { at: now.toISOString(), status: out.status, listings: out.listings ?? null, decided: out.decided || 0, verdicts: out.verdicts || {} };
  await store.setMeta(TALLY_KEY, JSON.stringify({ today, prev, last }));
}

// What the ops page shows: the model, the Claude account switch (Off: no sets
// handed out), the queue (sets, listings, the oldest, `judging` = leased to
// the PC now), whether the PC asked in the last 10 minutes, and the tally.
export async function judgeStatus(ctx, { now = new Date() } = {}) {
  const store = ctx.priceAlertStore;
  const [queue, pcSeenAt, raw, claude] = await Promise.all([
    store.judgeQueueStats(now.toISOString()),
    store.getMeta('judge_pc_seen'),
    store.getMeta(TALLY_KEY),
    readClaudeAccount(ctx.objectStore),
  ]);
  const tally = readTally(raw);
  const seen = Date.parse(pcSeenAt ?? '');
  return {
    ...PC_JUDGE,
    account: claude.account,
    ...queue,
    pcSeenAt,
    pcOn: Number.isFinite(seen) && now.getTime() - seen < PC_QUIET_MS,
    ...daysOf(tally, marketDate(now)),
    last: tally.last || null,
  };
}

// GET /price-alerts/judge/queue: the next sets, leased for 15 minutes. With
// the Claude account switch off (ops), none: the other sizes keep waiting.
export async function judgeQueue(ctx, { account, sets = 1, now = new Date() } = {}) {
  const store = ctx.priceAlertStore;
  const nowIso = now.toISOString();
  await store.setMeta('judge_pc_seen', nowIso);
  const waiting = await store.judgeQueueStats(nowIso);
  if (account === 'off') return { account, ...PC_JUDGE, waiting, sets: [] };
  const limit = Number.isFinite(sets) && sets >= 1 ? Math.min(QUEUE_MAX_SETS, Math.floor(sets)) : 1;
  const leased = await store.leaseJudgeSets(nowIso, { limit });
  return {
    account,
    ...PC_JUDGE,
    waiting,
    sets: leased.map((s) => ({ id: s.id, requests: s.body.requests.map((r) => ({ system: r.system, user: r.user })) })),
  };
}
