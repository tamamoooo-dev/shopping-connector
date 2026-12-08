// priceAlert/api.js — the Price Alert routes (PRICE-ALERT.md §13).
//
// Every user route is scoped to ?profile=<id> (the app's per-browser profile):
// a profile never sees or touches another's watches, events or devices.
// Internal routes (run, index, ops, the PC judge) need the ingest secret.

import { readObservation, BROWSER_STORES, MAX_OBSERVED } from '../watchObserve.js';
import {
  buildProduct, legacyKey, VERDICT, carryKey, listingKey, agreement, conflictWith, normalizeMatch, queriesFor, statedVariants,
} from './identity.js';
import { comparableItem, formatItem, readQuantity, referenceValue } from './quantity.js';
import { sweepWatch } from './sweep.js';
import { runPass, runRound, CHECK_NOW_GAP_MS } from './schedule.js';
import { validSubscription, vapidPublicKey } from './push.js';
import { PC_QUIET_MS, answerJudgeSet, judgeQueue } from './pcJudge.js';
import { readClaudeAccount } from '../readerAccount.js';

export const MAX_PER_PROFILE = 24;
export const MAX_TOTAL = 90;
export const TARGET_BELOW_BEST = 0.9; // the suggested target: 10% under today's best
const LINK_TTL_MS = 10 * 60 * 1000;
const LINK_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PROFILE_RE = /^[A-Za-z0-9-]{8,64}$/;
const LISTING_GROUPS = {
  match: [VERDICT.MATCH],
  unsure: [VERDICT.UNSURE, VERDICT.WAITING],
  reject: [VERDICT.REJECT],
};

const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;

async function body(request) {
  try { return await request.json(); } catch { return null; }
}

function newId(prefix, bytes = 5) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return `${prefix}${[...a].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

// The ticks as the app shows them (identity.js normalizeMatch). A watch
// without a basis (made before 2026-12-08 and not moved yet) still compares
// one item of its own size.
export function matchView(product) {
  const m = normalizeMatch(product?.match ?? null, product);
  return { ...m, size: product?.basis ? m.size : true };
}

// The card the app draws (no listing rows: those load when a card opens).
export function watchView(w, counts = null) {
  const s = w.state || {};
  const best = s.best || null;
  return {
    id: w.id,
    status: w.status,
    createdAt: w.createdAt,
    product: {
      name: w.product.name, nameEn: w.product.nameEn, brand: w.product.brand, item: w.product.item,
      itemLabel: formatItem(w.product.item), pack: w.product.pack, store: w.product.store, link: w.product.link,
      image: w.product.image, price: w.product.price,
      // What the target and every value are per: 1 kg, 1 L or 1 pc.
      basis: w.product.basis || null, basisLabel: formatItem(w.product.basis || w.product.item),
      match: matchView(w.product), variants: statedVariants(w.product),
    },
    targetEach: w.targetEach,
    currency: w.currency,
    closePct: w.closePct,
    searchExtra: w.searchExtra,
    best,
    state: best && best.value <= w.targetEach + 0.005 ? 'deal'
      : s.isClose ? 'close' : w.indexState === 'due' || w.indexState === 'running' ? 'indexing' : 'watching',
    seeded: s.lastAlert?.kind === 'seed' && Boolean(best) && best.key === s.lastAlert.key,
    indexing: ['due', 'running', 'failed'].includes(w.indexState) && !s.last,
    checkedAt: w.checkedAt,
    stores: s.stores || {},
    last: s.last ? { at: s.last.at, mode: s.last.mode, counts: s.last.counts } : null,
    counts,
  };
}

// The size of one item an event's listing sells, from its price, item count
// and value per kg, litre or piece ("30 SAR for 1 kg"). null for an event
// valued per item of the watched size (before 2026-12-08).
const BASIS_OF_LABEL = { '1 kg': { value: 1000, unit: 'g' }, '1 L': { value: 1000, unit: 'ml' }, '1 pc': { value: 1, unit: 'pcs' } };
export function eventItem(e) {
  const b = BASIS_OF_LABEL[e?.itemLabel];
  if (!b || !(e.value > 0) || !(e.price > 0) || !(e.pack > 0)) return null;
  return { value: Math.round(((e.price / e.pack) * b.value / e.value) * 10) / 10, unit: b.unit };
}

function eventView(e) {
  return {
    id: e.id, watchId: e.watchId, kind: e.kind, value: e.value, price: e.price, pack: e.pack, itemLabel: e.itemLabel,
    item: eventItem(e),
    targetEach: e.targetEach, currency: e.currency, store: e.store, source: e.source, name: e.name, link: e.link,
    image: e.image, key: e.listingKey, observedAt: e.observedAt, seen: e.seen, endedAt: e.endedAt,
    answeredAt: e.answeredAt, status: e.status, note: e.note,
  };
}

// What a live alert's listing costs now, and when that was last confirmed: its
// source answered in full then and did not miss it (a listing row is only
// rewritten when it changes). The card shows these, so its price is the one
// its link opens (2026-12-08: alerts kept the price they were raised at).
function nowOf(row, stores = {}) {
  if (!row) return null;
  const st = row.source === 'flyer' ? stores.flyers : row.source === 'minimart' ? stores.minimarts
    : row.source === 'browser' ? stores[`browser:${row.store}`] : stores[row.store];
  const times = [row.lastSeenAt];
  if (st?.state === 'ok' && st.at && !(row.missingRounds > 0)) times.push(st.at);
  return {
    price: row.price, value: row.value, pack: row.pack, inStock: row.inStock,
    item: row.itemValue > 0 && row.itemUnit ? { value: row.itemValue, unit: row.itemUnit } : null,
    checkedAt: times.filter(Boolean).sort().pop() || null,
  };
}

function listingView(r) {
  return {
    key: r.key, store: r.store, source: r.source, name: r.name, brand: r.brand, sizeText: r.sizeText, link: r.link,
    image: r.image, item: r.itemValue ? { value: r.itemValue, unit: r.itemUnit } : null, pack: r.pack, price: r.price,
    value: r.value, valueNote: r.valueNote, verdict: r.verdict, by: r.verdictBy, reason: r.reason,
    detail: r.reasonText, lastSeenAt: r.lastSeenAt, missing: r.missingRounds > 0, inStock: r.inStock,
  };
}

// The same product twice: the same anchor, or an agreement match on brand
// + type + variant (and the size, for a watch per item or with the size ticked:
// another size of a product watched by value is the same watch).
function sameProductWatch(watches, product) {
  const anchorKey = `${product.store}|${product.listingId}`;
  const as = { name: product.name, nameEn: product.nameEn, brand: product.brand?.ar || product.brand?.en };
  return watches.find((w) => `${w.product.store}|${w.product.listingId}` === anchorKey
    || (comparableItem(product.item, w.product) === true && !conflictWith(as, w.product)
      && agreement({ ...as, size: formatItem(product.item) }, w.product, readQuantity({ size: formatItem(product.item) })))) || null;
}

function productFrom(b) {
  const listing = b.listing;
  return buildProduct({
    listing, provider: b.provider || listing.provider || listing.store || null, typed: b.query || null,
    extra: b.searchExtra || null, match: b.match && typeof b.match === 'object' ? b.match : null,
  });
}

// A new target or new ticks are a new question: the next index pass seeds
// instead of alerting on what is already there.
function freshStart(w, nowIso) {
  return {
    seedPending: true,
    stateJson: JSON.stringify({ ...w.state, inDeal: false, isClose: false, deal: null, lastAlert: null, episode: (w.state?.episode || 0) + 1 }),
    indexState: 'due',
    indexDueAt: nowIso,
    indexPasses: 0,
  };
}

export async function handlePriceAlerts(request, url, ctx, env, json) {
  const path = url.pathname;
  if (!path.startsWith('/price-alerts')) return null;
  const store = ctx.priceAlertStore;
  if (!store) return json({ error: 'Price alerts unavailable.' }, 503);
  const method = request.method;
  const profile = (url.searchParams.get('profile') || '').trim();
  const id = (url.searchParams.get('id') || '').trim();
  const internal = () => ctx.ingestSecret && request.headers.get('X-Ingest-Secret') === ctx.ingestSecret;
  const own = async () => {
    const w = id ? await store.getWatch(id) : null;
    return w && w.profileId === profile ? w : null;
  };

  // --- internal (minute tick children, ops) ---------------------------------------
  if (path === '/price-alerts/run' && method === 'POST') {
    if (!internal()) return json({ error: 'Unauthorized.' }, 401);
    const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 12);
    const out = [];
    for (const runId of ids) {
      const run = await store.getRun(runId);
      if (!run || run.status !== 'running' || !run.leaseToken) continue;
      out.push(await runRound(ctx, env, run));
    }
    return json({ processed: out.length, completed: out.filter((l) => !l.retryable).length, retrying: out.filter((l) => l.retryable).length, lines: out });
  }
  if (path === '/price-alerts/index' && method === 'POST') {
    if (!internal()) return json({ error: 'Unauthorized.' }, 401);
    const [watchId, mode, token] = (url.searchParams.get('ids') || '').split(':');
    if (!watchId || !token || !['index', 'flyers'].includes(mode)) return json({ error: 'ids=<id>:<mode>:<token>' }, 400);
    return json(await runPass(ctx, env, { id: watchId, token, mode }));
  }
  if (path === '/price-alerts/ops' && method === 'GET') {
    if (!internal()) return json({ error: 'Unauthorized.' }, 401);
    const pcSeenAt = await store.getMeta('judge_pc_seen');
    return json({
      watches: await store.countWatches(),
      runs: await store.recentRuns(20),
      flyerWatermark: await store.getMeta('flyer_watermark'),
      push: Boolean(vapidPublicKey(env)),
      // The judge for other sizes on the owner's PC (pcJudge.js).
      judge: {
        ...(await store.judgeQueueStats()),
        pcSeenAt,
        pcOn: Boolean(pcSeenAt) && Date.now() - Date.parse(pcSeenAt) < PC_QUIET_MS,
      },
    });
  }

  // --- the judge for other sizes on the owner's PC (pcJudge.js, pc-reader/judge.mjs) ---
  // Asking is the heartbeat. With the ops Claude account switch off, no sets.
  if (path === '/price-alerts/judge/queue' && method === 'GET') {
    if (!internal()) return json({ error: 'Unauthorized.' }, 401);
    const { account } = await readClaudeAccount(ctx.objectStore);
    return json(await judgeQueue(ctx, { account, sets: Number(url.searchParams.get('sets')) }));
  }
  // { id, replies: [text | null, …] }: one reply per request of the set, in order.
  if (path === '/price-alerts/judge/answers' && method === 'POST') {
    if (!internal()) return json({ error: 'Unauthorized.' }, 401);
    const payload = await body(request);
    if (!payload?.id || !Array.isArray(payload.replies)) return json({ error: 'Body must be { id, replies }.' }, 400);
    return json(await answerJudgeSet(ctx, { id: payload.id, replies: payload.replies.map((r) => (typeof r === 'string' ? r.slice(0, 40000) : null)) }));
  }

  // --- browser checks (Lulu, Carrefour; the owner's own Chrome, on request) ----------
  if (path === '/price-alerts/observe' && method === 'GET') {
    if (!PROFILE_RE.test(profile)) return json({ error: "Missing required parameter 'profile'." }, 400);
    const watches = (await store.listWatches(profile)).filter((w) => w.status === 'active');
    return json({
      stores: BROWSER_STORES,
      max: MAX_OBSERVED,
      watches: watches.map((w) => ({
        id: w.id, label: w.product.name, name: w.product.name, nameEn: w.product.nameEn,
        brand: w.product.brand?.en || w.product.brand?.ar || null, item: w.product.item, targetValue: w.targetEach,
        basis: w.product.basis || null,
        queries: (w.product.queries || []).slice(0, 4),
      })),
    });
  }
  if (path === '/price-alerts/observe' && method === 'POST') {
    if (!PROFILE_RE.test(profile)) return json({ error: "Missing required parameter 'profile'." }, 400);
    const w = await own();
    if (!w) return json({ error: 'Watch not found.' }, 404);
    if (w.status !== 'active') return json({ error: 'This watch is paused.' }, 409);
    const payload = await body(request);
    if (!payload) return json({ error: 'Body must be JSON.' }, 400);
    const observation = readObservation(payload);
    if (observation.error) return json({ error: observation.error }, 400);
    const result = await sweepWatch(ctx, w, { mode: 'observe', supplied: observation });
    await store.updateWatch(w.id, { stateJson: JSON.stringify(result.state), checkedAt: new Date().toISOString() });
    return json({ watch: w.id, store: observation.store, received: payload.listings.length, kept: observation.listings.length, counts: result.counts, alerted: result.alerted, asked: result.asked, best: result.best });
  }

  // --- user routes -------------------------------------------------------------------
  if (path === '/price-alerts/push-key' && method === 'GET') return json({ key: vapidPublicKey(env) });
  if (path === '/price-alerts/link/join' && method === 'POST') {
    const b = await body(request);
    const from = String(b?.profileId || '').trim();
    const code = String(b?.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!PROFILE_RE.test(from) || code.length !== 6) return json({ error: 'A 6-character code is needed.' }, 400);
    const target = await store.useLink(code, new Date().toISOString());
    if (!target) return json({ error: 'This code is wrong or has expired.' }, 404);
    if (target === from) return json({ profileId: target, moved: 0 });
    let moved = 0;
    if (b?.move) {
      const mine = await store.countWatches(from);
      const theirs = await store.countWatches(target);
      if (mine + theirs > MAX_PER_PROFILE) return json({ error: `Together that is more than ${MAX_PER_PROFILE} watches.` }, 409);
      await store.moveWatches(from, target);
      moved = mine;
    }
    return json({ profileId: target, moved });
  }

  if (!PROFILE_RE.test(profile)) return json({ error: "Missing required parameter 'profile'." }, 400);

  if (path === '/price-alerts' && method === 'GET') {
    const watches = await store.listWatches(profile);
    const events = await store.listEvents(profile, { limit: 60 });
    const alerts = events.filter((e) => e.kind !== 'question').map(eventView);
    const questions = events.filter((e) => e.kind === 'question' && !e.answeredAt && !e.endedAt).map(eventView);
    const storesOf = new Map(watches.map((w) => [w.id, w.state?.stores || {}]));
    await Promise.all(alerts.filter((a) => !a.endedAt && a.key).slice(0, 20).map(async (a) => {
      a.now = nowOf(await store.getListing(a.watchId, a.key), storesOf.get(a.watchId));
    }));
    // A question's listing may have two pack readings: its item size is read
    // from the listing, not worked out from one reading.
    await Promise.all(questions.filter((q) => q.key).slice(0, 20).map(async (q) => {
      const row = await store.getListing(q.watchId, q.key);
      q.item = row?.itemValue > 0 && row.itemUnit ? { value: row.itemValue, unit: row.itemUnit } : q.item;
    }));
    return json({
      watches: watches.map((w) => watchView(w)),
      alerts,
      questions,
      // The badge counts what can still be acted on: a deal that is still on,
      // or a question. An ended alert stays marked new in the list, uncounted.
      unseen: alerts.filter((a) => !a.seen && !a.endedAt).length + questions.length,
      max: MAX_PER_PROFILE,
      push: Boolean(vapidPublicKey(env)),
    });
  }

  // What the dialog shows before a target is chosen: the item size, what the
  // price is compared per (1 kg, 1 L, 1 pc), today's price per that, a
  // suggested target, and the ticks (the brand, the variants the name states,
  // the size) with their defaults.
  if (path === '/price-alerts/preview' && method === 'POST') {
    const b = await body(request);
    if (!b?.listing || typeof b.listing !== 'object') return json({ error: 'listing is required.' }, 400);
    const product = productFrom(b);
    const today = product.item ? referenceValue(product) : null;
    const same = product.item ? sameProductWatch(await store.listWatches(profile), product) : null;
    return json({
      name: product.name, nameEn: product.nameEn, item: product.item, itemLabel: formatItem(product.item),
      basis: product.basis, basisLabel: formatItem(product.basis || product.item),
      brand: product.brand, match: matchView(product), variants: statedVariants(product),
      pack: product.pack, price: product.price, todayEach: today,
      suggested: today != null ? round2(today * TARGET_BELOW_BEST) : null, existing: same?.id || null,
    });
  }

  if (path === '/price-alerts' && method === 'POST') {
    const b = await body(request);
    if (!b?.listing || typeof b.listing !== 'object') return json({ error: 'listing is required.' }, 400);
    const listing = b.listing;
    if (!(listing.name || listing.nameEn || listing.fullName) || !(Number(listing.price) > 0)) {
      return json({ error: 'The listing needs a name and a price.' }, 400);
    }
    const product = productFrom(b);
    if (!product.item) return json({ error: "This product's size could not be read, so its price per kg, litre or piece cannot be compared." }, 422);
    const today = referenceValue(product);
    const targetEach = Number(b.targetEach);
    if (!(targetEach > 0)) return json({ error: 'targetEach must be a positive number.' }, 400);
    if (today != null && targetEach >= today - 0.005) {
      return json({ error: 'The target must be below today\'s price.', best: today, suggested: round2(today * TARGET_BELOW_BEST) }, 422);
    }
    if (await store.countWatches(profile) >= MAX_PER_PROFILE) return json({ error: `At most ${MAX_PER_PROFILE} watches.` }, 409);
    if (await store.countWatches() >= MAX_TOTAL) return json({ error: 'The watch list is full.' }, 409);
    const same = sameProductWatch(await store.listWatches(profile), product);
    if (same) return json({ error: 'You already watch this product.', existing: same.id }, 409);
    const watch = await store.createWatch({
      id: newId('w_'), profileId: profile, createdAt: new Date().toISOString(), product, targetEach: round4(targetEach),
      closePct: Number(b.closePct) > 0 && Number(b.closePct) <= 50 ? Number(b.closePct) : null,
      searchExtra: b.searchExtra ? String(b.searchExtra).slice(0, 80) : null,
    });
    return json({ watch: watchView(watch) }, 201);
  }

  if (path === '/price-alerts' && method === 'PATCH') {
    const w = await own();
    if (!w) return json({ error: 'Watch not found.' }, 404);
    const b = (await body(request)) || {};
    const fields = {};
    const nowIso = new Date().toISOString();
    if (b.targetEach != null) {
      const t = Number(b.targetEach);
      if (!(t > 0)) return json({ error: 'targetEach must be a positive number.' }, 400);
      fields.targetEach = round4(t);
      // A new target is a new question: the next sweep seeds instead of alerting
      // on what is already there, and the card shows "already at your target".
      Object.assign(fields, freshStart(w, nowIso));
    }
    // New ticks (brand, variants, size): new search words, the judge's answers
    // asked again (an answer given for "Nadec only" says nothing about "any
    // brand"), and a fresh start as for a new target. The owner's own answers stay.
    let rejudge = false;
    if (b.match != null) {
      if (typeof b.match !== 'object') return json({ error: 'match must be an object.' }, 400);
      if (!w.product.basis) return json({ error: 'This watch compares one size only; it can change after it is updated.' }, 409);
      const product = { ...w.product, match: normalizeMatch(b.match, w.product) };
      const was = matchView(w.product);
      const next = matchView(product);
      if (JSON.stringify(was) !== JSON.stringify(next)) {
        product.queries = queriesFor(product, { extra: w.searchExtra });
        fields.productJson = JSON.stringify(product);
        Object.assign(fields, freshStart(w, nowIso));
        rejudge = was.brand !== next.brand || [...was.open].sort().join() !== [...next.open].sort().join();
      }
    }
    if (b.status != null) {
      if (!['active', 'paused'].includes(b.status)) return json({ error: 'status must be active or paused.' }, 400);
      fields.status = b.status;
      if (b.status === 'active' && w.status === 'paused') { fields.indexState = 'due'; fields.indexDueAt = new Date().toISOString(); }
    }
    if ('closePct' in b) fields.closePct = Number(b.closePct) > 0 && Number(b.closePct) <= 50 ? Number(b.closePct) : null;
    if ('searchExtra' in b) {
      fields.searchExtra = b.searchExtra ? String(b.searchExtra).slice(0, 80) : null;
      fields.indexState = 'due';
      fields.indexDueAt = new Date().toISOString();
    }
    const updated = await store.updateWatch(w.id, fields);
    if (rejudge) await store.resetJudged(w.id);
    return json({ watch: watchView(updated) });
  }

  if (path === '/price-alerts' && method === 'DELETE') {
    const w = await own();
    if (!w) return json({ error: 'Watch not found.' }, 404);
    await store.deleteWatch(w.id);
    return json({ deleted: w.id });
  }

  if (path === '/price-alerts/listings' && method === 'GET') {
    const w = await own();
    if (!w) return json({ error: 'Watch not found.' }, 404);
    const group = LISTING_GROUPS[url.searchParams.get('group')] ? url.searchParams.get('group') : 'match';
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const page = await store.pageListings(w.id, { verdicts: LISTING_GROUPS[group], offset, limit: 50 });
    return json({ group, offset, total: page.total, counts: await store.countListings(w.id), listings: page.rows.map(listingView) });
  }

  // The owner's answer: "this is it" / "not this". Final, carried by key and
  // by store + title + size, and it answers the question that asked.
  if (path === '/price-alerts/answer' && method === 'POST') {
    const w = await own();
    if (!w) return json({ error: 'Watch not found.' }, 404);
    const b = (await body(request)) || {};
    const key = String(b.key || '');
    const answer = b.answer === 'yes' ? VERDICT.MATCH : b.answer === 'no' ? VERDICT.REJECT : null;
    if (!key || !answer) return json({ error: 'key and answer (yes|no) are required.' }, 400);
    const row = await store.getListing(w.id, key);
    if (!row) return json({ error: 'Listing not found.' }, 404);
    const nowIso = new Date().toISOString();
    await store.upsertListings(w.id, [{
      ...row, verdict: answer, verdictBy: 'owner', reason: answer === VERDICT.MATCH ? 'owner_yes' : 'owner_no',
      reasonText: null, askedAt: row.askedAt || nowIso,
    }]);
    const qid = b.question ? String(b.question) : null;
    if (qid) await store.answerQuestion(profile, qid, nowIso);
    // A "yes" may be the new best: look again now (D1 only, no store calls).
    let result = null;
    if (answer === VERDICT.MATCH) {
      result = await sweepWatch(ctx, await store.getWatch(w.id), { mode: 'flyers' });
      await store.updateWatch(w.id, { stateJson: JSON.stringify(result.state), checkedAt: nowIso });
    }
    return json({ key, verdict: answer, alerted: result?.alerted || [] });
  }

  if (path === '/price-alerts/seen' && method === 'POST') {
    const b = (await body(request)) || {};
    const ids = Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === 'string').slice(0, 100) : null;
    await store.markSeen(profile, ids);
    return json({ ok: true });
  }

  if (path === '/price-alerts/hide' && method === 'POST') {
    const eventId = (url.searchParams.get('event') || '').trim();
    if (!eventId) return json({ error: 'event is required.' }, 400);
    return (await store.hideEvent(profile, eventId)) ? json({ hidden: eventId }) : json({ error: 'Alert not found.' }, 404);
  }

  if (path === '/price-alerts/check' && method === 'POST') {
    const w = await own();
    if (!w) return json({ error: 'Watch not found.' }, 404);
    const last = w.checkAskedAt ? Date.parse(w.checkAskedAt) : 0;
    if (Date.now() - last < CHECK_NOW_GAP_MS) {
      return json({ error: 'Checked a moment ago — try again in a few minutes.', retryAt: new Date(last + CHECK_NOW_GAP_MS).toISOString() }, 429);
    }
    const nowIso = new Date().toISOString();
    await store.updateWatch(w.id, { indexState: 'due', indexDueAt: nowIso, checkAskedAt: nowIso, indexPasses: 0 });
    return json({ queued: w.id });
  }

  if (path === '/price-alerts/push' && method === 'POST') {
    if (!vapidPublicKey(env)) return json({ error: 'Push is not set up.' }, 503);
    const b = await body(request);
    if (!validSubscription(b?.subscription)) return json({ error: 'Not a push subscription.' }, 400);
    await store.addPush(profile, { endpoint: b.subscription.endpoint, keys: b.subscription.keys || null }, new Date().toISOString());
    return json({ ok: true });
  }
  if (path === '/price-alerts/push' && method === 'DELETE') {
    const b = (await body(request)) || {};
    await store.removePush(profile, b.endpoint || null);
    return json({ ok: true });
  }
  // What the service worker shows when a push wakes it.
  if (path === '/price-alerts/latest' && method === 'GET') {
    const e = await store.newestUnseen(profile);
    return json({ event: e ? eventView(e) : null });
  }

  if (path === '/price-alerts/link' && method === 'POST') {
    let code = '';
    const a = new Uint8Array(6);
    crypto.getRandomValues(a);
    for (const b of a) code += LINK_ALPHABET[b % LINK_ALPHABET.length];
    const now = Date.now();
    await store.createLink(code, profile, new Date(now).toISOString(), new Date(now + LINK_TTL_MS).toISOString());
    return json({ code, expiresAt: new Date(now + LINK_TTL_MS).toISOString() });
  }

  return json({ error: 'Not found.' }, 404);
}

export { legacyKey, carryKey, listingKey };
