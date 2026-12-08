// priceAlert/sweep.js — one sweep of one watch (PRICE-ALERT.md §4–§7):
// gather listings → identify → value → decide → write.
//
// Modes: 'index' (creation, weekly, "check now"), 'round' (07:00/19:00),
// 'flyers' (new flyer offers, D1 only), 'observe' (a browser check).

import { MISTRAL_URL, postMistral } from '../offers/enrich.js';
import { createKeyChain, MISTRAL_POOL_DEFINITIONS, withFailover } from '../offers/mistralKeys.js';
import {
  JUDGE_BATCH, MAX_JUDGED_PER_SWEEP, SIZES_JUDGE_MODEL, VERDICT, barcodesOf, buildJudgeRequest, carryKey, combineVotes,
  REASON, judgeSizeOk, judgedVerdict, legacyKey, listingKey, parseJudgeReply, ruleVerdict, siblingBarcode, tokenOverlap,
  withoutOtherSizeJudge,
} from './identity.js';
import {
  comparableItem, formatItem, listingText, readQuantity, referenceValue, rowValue, sameItemSize, sizeText, statedPack, valueOf,
} from './quantity.js';
import {
  alertId, bestOf, dealStatusOf, decideRound, endedAlerts, endedQuestions, plausibilityOf, questionId, questionsFrom,
} from './decide.js';
import { BROWSER_FRESH_MS, searchFlyers, searchMinimarts, searchOnline } from './sources.js';
import { purchaseTerms } from '../priceWatch.js';

export const JUDGE_TIMEOUT_MS = 45 * 1000;
export const FORGET_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
export const QUESTIONS_PER_SWEEP = 3;
const JUDGE_BATCHES = { index: 3, round: 1, flyers: 1, observe: 1 };
// Other sizes (2026-12-08): a batch of 20 is ~200 neurons a vote on Workers AI;
// Qwen took 13 s for half its replies, at most 56 s (benchmark), hence its own
// time limit. A first index after the 2026-12-08 migration finds up to ~320
// other sizes on one watch: 60 a pass clears that in 6 of its 8 passes.
const SIZES_JUDGE_BATCHES = { index: 3, round: 1, flyers: 1, observe: 1 };
export const SIZES_JUDGE_TIMEOUT_MS = 90 * 1000;
const REFRESH_SEEN_MS = 24 * 60 * 60 * 1000;
const CONFLICT_REASONS = new Set(['other_brand', 'conflict', 'flavour', 'bundle']);

// The judge: ministral-14b on the shared pool, leaving `reserve` requests per
// key per minute to Vision. `ctx.priceAlertJudge` overrides (tests, benchmark).
export function createJudge(ctx, { fetchImpl = fetch } = {}) {
  if (ctx.priceAlertJudge !== undefined) return ctx.priceAlertJudge;
  const pool = ctx.mistralPools?.ministral14 || [];
  if (!pool.some((slot) => slot.key)) return null;
  const chain = createKeyChain(pool, { label: 'mistral-price-alert-judge', balance: true, reserve: 2 });
  const model = MISTRAL_POOL_DEFINITIONS.ministral14.model;
  return async (product, candidates) => {
    const body = buildJudgeRequest(product, candidates, { model });
    const { raw } = await withFailover(chain, async (apiKey) => {
      const response = await postMistral(MISTRAL_URL, body, { apiKey, fetchImpl, stage: 'price-alert-judge', timeoutMs: JUDGE_TIMEOUT_MS });
      return { raw: response.body?.choices?.[0]?.message?.content ?? null, rateLimit: response.rateLimit };
    }, { maxRateRetries: 1 });
    return parseJudgeReply(raw, candidates.length);
  };
}

// The judge for other sizes (2026-12-08, owner: "add ai either Claude through
// sdk or qwen in cloudflare"): Qwen on Workers AI through the Worker's AI binding
// (no key), asked exactly what the judge for the watched size is asked; the
// code compares the sizes per kg, litre or piece. Benchmark: 0 wrong yeses
// where ministral-14b gave 2 false deals. `ctx.priceAlertSizesJudge`
// overrides (tests, benchmark); with no binding there is none
// (withoutOtherSizeJudge).
export function createSizesJudge(ctx) {
  if (ctx.priceAlertSizesJudge !== undefined) return ctx.priceAlertSizesJudge;
  const ai = ctx.priceAlertAi;
  if (typeof ai?.run !== 'function') return null;
  return async (product, candidates) => {
    const body = buildJudgeRequest(product, candidates, { model: SIZES_JUDGE_MODEL });
    const result = await withTimeout(ai.run(SIZES_JUDGE_MODEL, workersAiInputs(body)), SIZES_JUDGE_TIMEOUT_MS, 'judge (sizes) timed out');
    const choice = result?.choices?.[0];
    if (choice?.finish_reason === 'length') throw new Error('judge (sizes): reply cut off');
    const content = choice?.message?.content ?? result?.response ?? null;
    return parseJudgeReply(typeof content === 'string' ? content : JSON.stringify(content), candidates.length);
  };
}

// A judge request as Workers AI's chat models take it: JSON mode, thinking off
// (it answers in ~13 s a batch of 20; measured 2026-12-08).
export function workersAiInputs(body) {
  return {
    messages: body.messages,
    response_format: { type: 'json_object' },
    chat_template_kwargs: { enable_thinking: false },
    max_completion_tokens: body.max_tokens + 400,
    temperature: 0,
  };
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Barcodes with SETTLED identity: the product's, the anchor's, the owner's.
// Never a barcode match's own other keys (stores file old and new codes on
// one listing), so no mistake can spread.
export function settledBarcodes(product, rows = []) {
  const match = new Set(product?.barcodes || []);
  const reject = new Set();
  for (const row of rows) {
    const keys = row.barcodes || [];
    if (!keys.length || !['anchor', 'owner'].includes(row.verdictBy)) continue;
    if (row.verdict === VERDICT.MATCH) for (const b of keys) match.add(b);
    else if (row.verdict === VERDICT.REJECT && row.verdictBy === 'owner') for (const b of keys) reject.add(b);
  }
  for (const b of [...match]) if (reject.has(b)) { match.delete(b); reject.delete(b); }
  return { match: [...match], reject: [...reject] };
}

function keptMaps(rows) {
  const byKey = new Map();
  const byCarry = new Map();
  const owner = new Map();
  const ownerByCarry = new Map();
  for (const r of rows) {
    if (r.verdictBy === 'owner') {
      owner.set(r.key, r);
      if (r.carryKey) ownerByCarry.set(r.carryKey, r);
      continue;
    }
    if (r.verdictBy !== 'judge') continue;
    byKey.set(r.key, r);
    if (r.carryKey && !byCarry.has(r.carryKey)) byCarry.set(r.carryKey, r);
  }
  return { byKey, byCarry, owner, ownerByCarry };
}


// Every source state that is `ok` lets the sweep conclude a listing it did not
// return is missing; anything else keeps the row as it was.
function sourceStateOf(row, status) {
  if (row.source === 'flyer') return status.flyers?.state || null;
  if (row.source === 'minimart') return status.minimarts?.state || null;
  if (row.source === 'browser') return null;
  return status[row.store]?.state || null;
}

export async function sweepWatch(ctx, watch, {
  mode = 'round',
  stores = undefined,
  supplied = null,
  now = new Date(),
  notes = [],
} = {}) {
  const nowIso = now.toISOString();
  const product = watch.product || {};
  const target = Number(watch.targetEach);
  const queries = [...new Set([watch.searchExtra, ...(product.queries || [])].filter(Boolean))].slice(0, 4);

  // 1. Gather.
  let status = {};
  let found = [];
  if (supplied) {
    status[`browser:${supplied.store}`] = { state: supplied.complete ? 'ok' : 'partial' };
    found = supplied.listings.map((listing) => ({ store: supplied.store, source: 'browser', listing }));
  } else {
    const wantOnline = mode !== 'flyers';
    const wantFlyers = !(Array.isArray(stores) && stores.length && !stores.includes('flyers'));
    const onlineStores = Array.isArray(stores) ? stores.filter((s) => s !== 'flyers' && s !== 'minimarts') : undefined;
    const [online, flyers, minis] = await Promise.all([
      wantOnline && (!onlineStores || onlineStores.length)
        ? searchOnline(ctx, queries, { stores: onlineStores, notes }) : Promise.resolve({ status: {}, found: [] }),
      wantFlyers ? searchFlyers(ctx, queries, { notes }) : Promise.resolve(null),
      wantFlyers ? searchMinimarts(ctx, queries, { nowIso, notes }) : Promise.resolve(null),
    ]);
    status = { ...online.status };
    found = [...online.found];
    if (flyers) { status.flyers = { state: flyers.ok ? 'ok' : 'failed' }; found.push(...flyers.found); }
    if (minis) { status.minimarts = { state: minis.ok ? 'ok' : 'failed' }; found.push(...minis.found); }
  }

  // 2. One candidate per listing key (eight copies of one flyer tile = one).
  const candidates = new Map();
  for (const entry of found) {
    const key = listingKey(entry.source, entry.store, entry.listing);
    if (!candidates.has(key)) candidates.set(key, { ...entry, key });
  }

  // 3. What was decided before.
  const existing = await ctx.priceAlertStore.listListings(watch.id);
  const existingByKey = new Map(existing.map((r) => [r.key, r]));
  const kept = keptMaps(existing);

  // A browser reading the judge could not settle (a vote failed) is judged
  // again from what the owner's check stored. No browser is opened; its price
  // (browser readings carry no promotion terms) and freshness stay the check's.
  if (!supplied) {
    for (const prev of existing) {
      if (prev.source !== 'browser' || prev.verdict !== VERDICT.WAITING || candidates.has(prev.key)) continue;
      if (!prev.lastSeenAt || Date.parse(nowIso) - Date.parse(prev.lastSeenAt) > BROWSER_FRESH_MS) continue;
      candidates.set(prev.key, {
        store: prev.store, source: 'browser', key: prev.key, rejudge: true,
        listing: {
          id: prev.listingId, name: prev.name, brand: prev.brand, size: prev.sizeText, price: prev.price,
          barcodes: prev.barcodes || [], link: prev.link, image: prev.image, inStock: prev.inStock ?? null,
        },
      });
    }
  }
  const barcodes = settledBarcodes(product, existing);

  // 4. Rules.
  const decided = new Map();
  const toJudge = [];
  for (const [key, entry] of candidates) {
    const rule = ruleVerdict(entry, product, { kept, barcodes });
    if (rule.verdict) decided.set(key, rule);
    else toJudge.push({ ...entry, assortment: rule.assortment || null, otherSize: Boolean(rule.otherSize) });
  }
  // A barcode twin of a listing that is provably another product is too.
  const twinClash = new Map();
  for (const [key, d] of decided) {
    if (d.verdict === VERDICT.REJECT && CONFLICT_REASONS.has(d.reason)) {
      for (const b of barcodesOf(candidates.get(key).listing)) twinClash.set(b, d);
    }
  }
  for (const c of [...toJudge]) {
    const twin = barcodesOf(c.listing).map((b) => twinClash.get(b)).find(Boolean);
    if (!twin) continue;
    decided.set(c.key, { verdict: VERDICT.REJECT, by: 'rules', reason: twin.reason, detail: `${twin.detail || ''} (same barcode)` });
    toJudge.splice(toJudge.indexOf(c), 1);
  }

  // 5. The judges: possible deals first, one judgement per product (a store's
  // pack sizes of one product share it), two votes each. The watched size
  // goes to `judge`; another size to the judge for other sizes (2026-12-08),
  // and with none it is left as the rules alone would have it.
  const judge = createJudge(ctx);
  const sizesJudge = createSizesJudge(ctx);
  if (!sizesJudge) {
    for (const c of [...toJudge]) {
      if (!c.otherSize) continue;
      const d = withoutOtherSizeJudge(c.listing, product);
      if (d) { decided.set(c.key, d); toJudge.splice(toJudge.indexOf(c), 1); } else c.otherSize = false;
    }
  }
  const rank = (c) => {
    const v = valueOf(c.listing, product);
    const val = Number.isFinite(v.value) ? v.value : v.values?.length ? Math.max(...v.values) : Infinity;
    return [val <= target * 1.25 ? 0 : 1, -tokenOverlap(c.listing, product)];
  };
  toJudge.sort((a, b) => { const x = rank(a); const y = rank(b); return x[0] - y[0] || x[1] - y[1]; });
  const groups = [
    { name: 'judge', fn: judge, list: toJudge.filter((c) => !c.otherSize), batches: JUDGE_BATCHES[mode] || 1 },
    { name: 'judge (sizes)', fn: sizesJudge, list: toJudge.filter((c) => c.otherSize), batches: SIZES_JUDGE_BATCHES[mode] || 1 },
  ];
  const judged = [];
  let judgeCalls = 0;
  let judgeErrors = 0;
  const baseOf = (c) => `${c.store}|${String(c.listing.id).split('~v')[0]}`;
  await Promise.all(groups.map(async (group) => {
    const packs = new Map();
    const products = [];
    for (const c of group.list) {
      if (packs.has(baseOf(c))) packs.get(baseOf(c)).push(c);
      else { packs.set(baseOf(c), [c]); products.push(c); }
    }
    const chosen = products.slice(0, group.fn ? Math.min(MAX_JUDGED_PER_SWEEP, JUDGE_BATCH * group.batches) : 0);
    judged.push(...chosen);
    const lanes = Math.ceil(chosen.length / JUDGE_BATCH);
    const second = [];
    for (let lane = 0; lane < lanes; lane += 1) for (let i = lane; i < chosen.length; i += lanes) second.push(chosen[i]);
    second.reverse();
    const batches = [];
    for (const [pass, list] of [chosen, second].entries()) {
      for (let i = 0; i < list.length; i += JUDGE_BATCH) batches.push({ pass, batch: list.slice(i, i + JUDGE_BATCH) });
    }
    const votes = new Map(chosen.map((c) => [c.key, [null, null]]));
    await Promise.all(batches.map(async ({ pass, batch }) => {
      try {
        judgeCalls += 1;
        const reply = await group.fn({ ...product, barcodes: barcodes.match }, batch.map((c) => ({ store: c.store, listing: c.listing })));
        batch.forEach((c, i) => { votes.get(c.key)[pass] = reply.results[i] || null; });
      } catch (err) {
        judgeErrors += 1;
        notes.push(`${group.name}: ${err?.message || String(err)}`.slice(0, 200));
      }
    }));
    for (const c of chosen) {
      const answer = combineVotes(...votes.get(c.key));
      for (const m of packs.get(baseOf(c)) || [c]) {
        const own = m === c || !answer ? answer : { ...answer, items: null, item: null };
        decided.set(m.key, judgedVerdict(m.listing, product, own, { assortment: m.assortment, otherSize: m.otherSize }));
      }
    }
  }));
  for (const c of toJudge) if (!decided.has(c.key)) decided.set(c.key, judgedVerdict(c.listing, product, null));

  // The same maker's other item (another barcode, one item, for a watch on
  // one item): a match by title, agreement or the judge (fresh or kept) stops
  // at unsure. A pack of several has a barcode of its own, on either side
  // (benchmark: the 1 L of a 12 × 1 L watch, the 330 ml of a 40 × 330 ml
  // one), so it is left as it is; so is a code a settled match also files.
  const SETTLED_BY = ['anchor', 'owner', 'barcode'];
  const singleWatch = (Number(product.pack) || 1) === 1;
  const matchedCodes = new Set();
  for (const [key, d] of decided) {
    if (d.verdict === VERDICT.MATCH && SETTLED_BY.includes(d.by)) {
      for (const b of barcodesOf(candidates.get(key).listing)) matchedCodes.add(b);
    }
  }
  for (const [key, d] of decided) {
    if (!singleWatch || d.verdict !== VERDICT.MATCH || SETTLED_BY.includes(d.by)) continue;
    const { listing } = candidates.get(key);
    const carried = d.carried?.items ?? null;
    const q = readQuantity(listing, { aiItems: d.aiItems ?? carried });
    if (q.pack > 1) continue;
    // Another size has a code of its own: only one of the watched size is a
    // sibling (2026-12-08: other sizes are compared by value).
    if (sameItemSize(q.each || d.aiItem || d.carried?.item || null, product.item) === false) continue;
    const sibling = siblingBarcode(listing, barcodes.match, matchedCodes);
    if (sibling) {
      decided.set(key, { ...d, verdict: VERDICT.UNSURE, reason: REASON.BARCODE_SIBLING, detail: `${sibling.own} ≠ ${sibling.settled}` });
    }
  }

  // Pack counts corroborated by a barcode twin that states them plainly.
  const twinPacks = new Map();
  for (const entry of candidates.values()) {
    const pack = statedPack(entry.listing);
    if (pack == null) continue;
    for (const b of barcodesOf(entry.listing)) twinPacks.set(b, twinPacks.has(b) && twinPacks.get(b) !== pack ? 0 : pack);
  }
  const twinItems = (listing) => {
    for (const b of barcodesOf(listing)) if (twinPacks.get(b) > 1) return twinPacks.get(b);
    return null;
  };

  // 6. Value every seen listing; carry every unseen one.
  const rows = [];
  const seenKeys = new Set();
  for (const [key, entry] of candidates) {
    const d = decided.get(key);
    const prev = existingByKey.get(key);
    // A kept verdict brings what was read before (the stored pack counts the
    // "buy 1 get 1" items too, so it is divided back; a fraction is ignored).
    const received = Math.max(1, purchaseTerms(entry.listing).received || 1);
    const carriedItems = d.carried?.items ? d.carried.items / received : null;
    const priced = valueOf(entry.listing, product, {
      aiItems: d.aiItems ?? (Number.isInteger(carriedItems) && carriedItems > 1 ? carriedItems : null) ?? twinItems(entry.listing),
      aiItem: d.aiItem ?? d.carried?.item ?? null,
    });
    let { verdict } = d;
    let reason = d.reason;
    // A kept verdict meets a listing whose stated size changed: size wins
    // over anything but the owner (a judge's yes holds for any size of the
    // same measure the store states; for a size only a judge read, the
    // watched size, unless the brand does not matter: judgeSizeOk).
    const own = readQuantity(entry.listing).each || null;
    const stated = own || d.aiItem || d.carried?.item || null;
    const sizeOk = d.by === 'judge' ? judgeSizeOk(stated, product, { own }) : comparableItem(stated, product) !== false;
    if (verdict === VERDICT.MATCH && d.by !== 'owner' && !sizeOk) {
      verdict = VERDICT.REJECT;
      reason = 'other_size';
    }
    seenKeys.add(key);
    rows.push({
      key,
      carryKey: carryKey(entry.store, entry.listing),
      store: entry.store,
      source: entry.source,
      listingId: String(entry.listing.id),
      name: String(entry.listing.fullName || entry.listing.name || entry.listing.nameEn || '').slice(0, 300),
      brand: entry.listing.brand || null,
      sizeText: sizeText(entry.listing) || null,
      link: entry.listing.link || null,
      image: entry.listing.image || null,
      barcodes: barcodesOf(entry.listing).slice(0, 6),
      itemValue: priced.item?.value ?? null,
      itemUnit: priced.item?.unit ?? null,
      pack: priced.items ?? priced.pack ?? null,
      price: priced.purchasePrice ?? null,
      value: Number.isFinite(priced.value) ? priced.value : null,
      values: priced.values || [],
      valueNote: priced.note || null,
      verdict,
      verdictBy: d.by || null,
      reason,
      reasonText: d.detail || null,
      askedAt: prev?.askedAt || null,
      firstSeenAt: prev?.firstSeenAt || nowIso,
      lastSeenAt: entry.rejudge ? prev.lastSeenAt : nowIso,
      missingRounds: 0,
      inStock: entry.listing.inStock == null ? null : Boolean(entry.listing.inStock),
      current: true,
      _changed: !prev || prev.verdict !== verdict || prev.price !== (priced.purchasePrice ?? null)
        || prev.value !== (Number.isFinite(priced.value) ? priced.value : null)
        || (prev.inStock ?? null) !== (entry.listing.inStock == null ? null : Boolean(entry.listing.inStock))
        || prev.reason !== reason || prev.missingRounds
        || !prev.lastSeenAt || Date.parse(nowIso) - Date.parse(prev.lastSeenAt) > REFRESH_SEEN_MS,
    });
  }
  for (const prev of existing) {
    if (seenKeys.has(prev.key)) continue;
    const row = { ...prev, values: [], current: true, _changed: false };
    // Per kg, litre or piece: from what the row stores, never a value an older
    // reading wrote per item.
    if (product.basis && prev.value != null) {
      row.value = rowValue(prev, product);
      if (row.value !== prev.value) row._changed = true;
    }
    if (prev.source === 'browser') {
      row.current = Boolean(prev.lastSeenAt) && Date.parse(nowIso) - Date.parse(prev.lastSeenAt) <= BROWSER_FRESH_MS;
    } else if (sourceStateOf(prev, status) === 'ok' && !supplied) {
      row.missingRounds = (prev.missingRounds || 0) + 1;
      row.current = false;
      row._changed = true;
    } else if (prev.missingRounds > 0) {
      row.current = false; // missed earlier and not looked at now
    }
    rows.push(row);
  }

  // 7. Plausibility (§6.1): too high = a pack the text missed, refused; too
  // low = never alerted on (it may be asked about) until the owner says yes.
  const plausible = plausibilityOf(rows.filter((r) => r.current), { baseline: referenceValue(product), target, item: product.item });
  for (const r of rows) {
    const p = plausible.get(r.key);
    if (p === 'high' && r.verdict === VERDICT.MATCH && r.current) {
      r.values = [r.value];
      r.value = null;
      r.valueNote = 'implausible_high';
      r._changed = true;
    } else if (p === 'low' && r.verdict === VERDICT.MATCH && r.current) {
      const note = r.verdictBy === 'owner' ? (r.valueNote === 'implausible_low' ? null : r.valueNote) : 'implausible_low';
      if (r.valueNote !== note) { r.valueNote = note; r._changed = true; }
    }
  }

  // 8. Decide.
  const state = watch.state || {};
  const best = bestOf(rows, plausible);
  const dealStatus = dealStatusOf(state.deal, rows, target);
  const decision = decideRound(state, {
    best, target, closePct: watch.closePct, dealStatus, seed: Boolean(watch.seedPending),
  });
  const events = [];
  // What every value is per: one kg, litre or piece (or one watched item).
  const itemLabel = formatItem(product.basis || product.item);
  const eventOf = (r, kind, id, extra = {}) => ({
    id, watchId: watch.id, profileId: watch.profileId, kind, value: r.value ?? extra.value ?? null, price: r.price,
    pack: r.pack, itemLabel, targetEach: target, currency: watch.currency || 'SAR', store: r.store, source: r.source,
    name: r.name, link: r.link, image: r.image, listingKey: r.key, observedAt: nowIso, ...extra,
  });
  if (decision.kind && best) events.push(eventOf(best, decision.kind, alertId(watch.id, decision.episode, best.key, decision.kind, best.value)));
  const questions = questionsFrom(rows, target, plausible, product).slice(0, QUESTIONS_PER_SWEEP);
  for (const q of questions) {
    events.push(eventOf(q.row, 'question', questionId(watch.id, q.row.key), { value: q.value, note: q.why }));
    q.row.askedAt = nowIso;
    q.row._changed = true;
  }
  const open = (await ctx.priceAlertStore.openEvents(watch.id)).filter((e) => e.listingKey);
  const ended = [
    ...endedAlerts(open, rows, target, { closePct: watch.closePct, fresh: events }),
    ...endedQuestions(open, rows, target, plausible, product, seenKeys),
  ];

  // 9. Write.
  const writes = rows.filter((r) => r._changed).map(({ _changed, current, values, ...r }) => r);
  if (writes.length) await ctx.priceAlertStore.upsertListings(watch.id, writes);
  await ctx.priceAlertStore.forgetListings(watch.id, new Date(now.getTime() - FORGET_AFTER_MS).toISOString());
  const inserted = events.length ? await ctx.priceAlertStore.insertEvents(events) : [];
  if (ended.length) await ctx.priceAlertStore.endEvents(ended, nowIso);

  const counts = { seen: candidates.size, match: 0, reject: 0, unsure: 0, waiting: 0, judged: judged.length, judgeCalls, judgeErrors };
  for (const r of rows) if (r.current !== false && seenKeys.has(r.key)) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
  const prevStores = state.stores || {};
  const storeStates = { ...prevStores };
  for (const [s, v] of Object.entries(status)) storeStates[s] = { ...v, at: nowIso };
  const bestOut = best ? {
    key: best.key, value: best.value, price: best.price, pack: best.pack, store: best.store, source: best.source,
    name: best.name, link: best.link, image: best.image, at: nowIso,
    item: best.itemValue > 0 && best.itemUnit ? { value: best.itemValue, unit: best.itemUnit } : null,
  } : null;
  const newState = {
    episode: decision.episode,
    inDeal: decision.inDeal,
    isClose: decision.isClose,
    deal: decision.deal,
    lastAlert: decision.lastAlert,
    best: bestOut,
    stores: storeStates,
    last: { at: nowIso, mode, counts, notes: notes.slice(0, 6) },
  };
  return {
    state: newState,
    status,
    counts,
    best: bestOut,
    alerted: inserted.filter((r) => r.inserted && !r.id.startsWith('q_')).map((r) => r.id),
    asked: inserted.filter((r) => r.inserted && r.id.startsWith('q_')).map((r) => r.id),
    ended,
    events: events.filter((e) => inserted.find((r) => r.id === e.id && r.inserted)),
    retryStores: Object.entries(status).filter(([, v]) => v.state === 'failed' || v.state === 'partial').map(([s]) => s),
    judgeErrors,
    waiting: counts.waiting || 0,
    notes,
  };
}

// Owner answers are carried under the legacy key too (migration §12).
export { legacyKey, listingText };
