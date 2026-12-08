// priceAlert/store.js — D1 + memory stores for Price Alert v5 (PRICE-ALERT.md §12).
// D1 binds at most 100 parameters a statement: every multi-row write is one
// statement per row inside db.batch(), chunked.

import { SET_LEASE_MS, SET_MAX_AGE_MS, SET_MAX_TRIES } from './pcJudge.js';

const BATCH = 50;
const now = () => new Date().toISOString();
const parse = (text, fallback = null) => {
  if (text == null || text === '') return fallback;
  if (typeof text === 'object') return text;
  try { return JSON.parse(text); } catch { return fallback; }
};

export function watchOut(row) {
  if (!row) return null;
  return {
    id: row.id,
    profileId: row.profile_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: row.status,
    product: parse(row.product_json, {}),
    targetEach: row.target_each,
    currency: row.currency || 'SAR',
    closePct: row.close_pct ?? null,
    searchExtra: row.search_extra || null,
    state: parse(row.state_json, {}),
    checkedAt: row.checked_at || null,
    indexState: row.index_state,
    indexDueAt: row.index_due_at || null,
    indexPasses: row.index_passes || 0,
    seedPending: Boolean(row.seed_pending),
    flyerDueAt: row.flyer_due_at || null,
    checkAskedAt: row.check_asked_at || null,
  };
}

const LISTING_COLUMNS = [
  'watch_id', 'listing_key', 'carry_key', 'store', 'source', 'listing_id', 'name', 'brand', 'size_text',
  'link', 'image', 'barcodes', 'item_value', 'item_unit', 'pack', 'price', 'value', 'value_note',
  'verdict', 'verdict_by', 'reason', 'reason_text', 'asked_at', 'first_seen_at', 'last_seen_at',
  'missing_rounds', 'in_stock',
];

// The columns a judge's verdict owns (upsertListings keeps them from a racing sweep).
const JUDGED_COLUMNS = ['verdict', 'verdict_by', 'reason', 'reason_text'];

export function listingOut(row) {
  if (!row) return null;
  return {
    watchId: row.watch_id,
    key: row.listing_key,
    carryKey: row.carry_key || null,
    store: row.store,
    source: row.source,
    listingId: row.listing_id,
    name: row.name,
    brand: row.brand,
    sizeText: row.size_text,
    link: row.link,
    image: row.image,
    barcodes: parse(row.barcodes, []),
    itemValue: row.item_value,
    itemUnit: row.item_unit,
    pack: row.pack,
    price: row.price,
    value: row.value,
    valueNote: row.value_note || null,
    verdict: row.verdict,
    verdictBy: row.verdict_by || null,
    reason: row.reason || null,
    reasonText: row.reason_text || null,
    askedAt: row.asked_at || null,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    missingRounds: row.missing_rounds || 0,
    inStock: row.in_stock == null ? null : Boolean(row.in_stock),
  };
}

function listingIn(watchId, r) {
  return {
    watch_id: watchId, listing_key: r.key, carry_key: r.carryKey ?? null, store: r.store, source: r.source,
    listing_id: r.listingId != null ? String(r.listingId) : null, name: r.name ?? null, brand: r.brand ?? null,
    size_text: r.sizeText ?? null, link: r.link ?? null, image: r.image ?? null,
    barcodes: r.barcodes?.length ? JSON.stringify(r.barcodes) : null,
    item_value: r.itemValue ?? null, item_unit: r.itemUnit ?? null, pack: r.pack ?? null,
    price: r.price ?? null, value: Number.isFinite(r.value) ? r.value : null, value_note: r.valueNote ?? null,
    verdict: r.verdict, verdict_by: r.verdictBy ?? null, reason: r.reason ?? null,
    reason_text: r.reasonText ? String(r.reasonText).slice(0, 200) : null, asked_at: r.askedAt ?? null,
    first_seen_at: r.firstSeenAt ?? null, last_seen_at: r.lastSeenAt ?? null,
    missing_rounds: r.missingRounds ?? 0, in_stock: r.inStock == null ? null : (r.inStock ? 1 : 0),
  };
}

// A set of other sizes filed for the judge on the owner's PC (pcJudge.js).
export function judgeSetOut(row) {
  if (!row) return null;
  return {
    id: row.id, watchId: row.watch_id, productHash: row.product_hash, priority: row.priority,
    keys: parse(row.keys, []), body: parse(row.body, { requests: [], members: [] }), createdAt: row.created_at,
    leaseUntil: row.lease_until || null, leaseToken: row.lease_token || null, tries: row.tries || 0,
  };
}

const EVENT_COLUMNS = [
  'id', 'watch_id', 'profile_id', 'kind', 'value', 'price', 'pack', 'item_label', 'target_each', 'currency',
  'store', 'source', 'name', 'link', 'image', 'listing_key', 'observed_at', 'seen', 'hidden', 'ended_at',
  'answered_at', 'status', 'note',
];

export function eventOut(row) {
  if (!row) return null;
  return {
    id: row.id, watchId: row.watch_id, profileId: row.profile_id, kind: row.kind,
    value: row.value, price: row.price, pack: row.pack, itemLabel: row.item_label,
    targetEach: row.target_each, currency: row.currency || 'SAR',
    store: row.store, source: row.source, name: row.name, link: row.link, image: row.image,
    listingKey: row.listing_key, observedAt: row.observed_at, seen: Boolean(row.seen),
    hidden: Boolean(row.hidden), endedAt: row.ended_at || null, answeredAt: row.answered_at || null,
    status: row.status || null, note: row.note || null,
  };
}

function eventIn(e) {
  return {
    id: e.id, watch_id: e.watchId, profile_id: e.profileId, kind: e.kind, value: e.value ?? null,
    price: e.price ?? null, pack: e.pack ?? null, item_label: e.itemLabel ?? null, target_each: e.targetEach ?? null,
    currency: e.currency || 'SAR', store: e.store ?? null, source: e.source ?? null, name: e.name ?? null,
    link: e.link ?? null, image: e.image ?? null, listing_key: e.listingKey ?? null,
    observed_at: e.observedAt, seen: e.seen ? 1 : 0, hidden: e.hidden ? 1 : 0, ended_at: e.endedAt ?? null,
    answered_at: e.answeredAt ?? null, status: e.status ?? null, note: e.note ?? null,
  };
}

const WATCH_PATCHABLE = {
  status: 'status', productJson: 'product_json', targetEach: 'target_each', closePct: 'close_pct',
  searchExtra: 'search_extra', stateJson: 'state_json', checkedAt: 'checked_at', indexState: 'index_state',
  indexDueAt: 'index_due_at', indexPasses: 'index_passes', seedPending: 'seed_pending',
  flyerDueAt: 'flyer_due_at', checkAskedAt: 'check_asked_at', profileId: 'profile_id',
};

function patchColumns(fields) {
  const cols = [];
  const vals = [];
  for (const [k, v] of Object.entries(fields)) {
    const col = WATCH_PATCHABLE[k];
    if (!col) continue;
    cols.push(`${col} = ?`);
    vals.push(k === 'seedPending' ? (v ? 1 : 0) : v);
  }
  return { cols, vals };
}

// --- D1 -------------------------------------------------------------------------

export function createD1PriceAlertStore(db) {
  const run = (sql, ...binds) => db.prepare(sql).bind(...binds).run();
  const first = (sql, ...binds) => db.prepare(sql).bind(...binds).first();
  const all = async (sql, ...binds) => (await db.prepare(sql).bind(...binds).all()).results || [];
  const batch = async (statements) => {
    for (let i = 0; i < statements.length; i += BATCH) await db.batch(statements.slice(i, i + BATCH));
  };

  return {
    kind: 'd1',
    // --- watches
    async listWatches(profileId) {
      return (await all('SELECT * FROM price_alerts WHERE profile_id = ? ORDER BY created_at DESC', profileId)).map(watchOut);
    },
    async countWatches(profileId = null) {
      const row = profileId
        ? await first('SELECT COUNT(*) n FROM price_alerts WHERE profile_id = ?', profileId)
        : await first('SELECT COUNT(*) n FROM price_alerts');
      return row?.n || 0;
    },
    async getWatch(id) { return watchOut(await first('SELECT * FROM price_alerts WHERE id = ?', id)); },
    async activeWatches() {
      return (await all("SELECT * FROM price_alerts WHERE status = 'active'")).map(watchOut);
    },
    async createWatch(w) {
      await run(`INSERT INTO price_alerts (id, profile_id, created_at, updated_at, status, product_json, target_each,
          currency, close_pct, search_extra, state_json, index_state, index_due_at, index_passes, seed_pending)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,1)`,
      w.id, w.profileId, w.createdAt, w.createdAt, w.status || 'active', JSON.stringify(w.product), w.targetEach,
      w.currency || 'SAR', w.closePct ?? null, w.searchExtra ?? null, JSON.stringify(w.state || {}),
      'due', w.createdAt);
      return this.getWatch(w.id);
    },
    async updateWatch(id, fields) {
      const { cols, vals } = patchColumns(fields);
      if (!cols.length) return this.getWatch(id);
      await run(`UPDATE price_alerts SET ${cols.join(', ')}, updated_at = ? WHERE id = ?`, ...vals, now(), id);
      return this.getWatch(id);
    },
    async deleteWatch(id) {
      await db.batch([
        db.prepare('DELETE FROM price_alert_listings WHERE watch_id = ?').bind(id),
        db.prepare('DELETE FROM price_alert_events WHERE watch_id = ?').bind(id),
        db.prepare('DELETE FROM price_alert_runs WHERE watch_id = ?').bind(id),
        db.prepare('DELETE FROM price_alert_judge_sets WHERE watch_id = ?').bind(id),
        db.prepare('DELETE FROM price_alerts WHERE id = ?').bind(id),
      ]);
    },
    // Index / flyer passes: due rows, claimed under a lease (CAS on lease_until).
    async claimPasses(nowIso, { limit = 2, leaseMs = 5 * 60 * 1000 } = {}) {
      const rows = await all(`SELECT id, index_state, index_due_at, flyer_due_at FROM price_alerts
         WHERE status = 'active' AND (lease_until IS NULL OR lease_until <= ?)
           AND ((index_state IN ('due','failed') AND index_due_at <= ?) OR (flyer_due_at IS NOT NULL AND flyer_due_at <= ?))
         ORDER BY COALESCE(index_due_at, flyer_due_at) LIMIT ?`, nowIso, nowIso, nowIso, Math.max(1, Math.min(limit, 6)));
      const claimed = [];
      const until = new Date(Date.parse(nowIso) + leaseMs).toISOString();
      for (const r of rows) {
        const token = crypto.randomUUID();
        const res = await run(`UPDATE price_alerts SET lease_until = ?, lease_token = ?
           WHERE id = ? AND (lease_until IS NULL OR lease_until <= ?)`, until, token, r.id, nowIso);
        if ((res?.meta?.changes || 0) > 0) {
          const index = ['due', 'failed'].includes(r.index_state) && r.index_due_at && r.index_due_at <= nowIso;
          claimed.push({ id: r.id, token, mode: index ? 'index' : 'flyers' });
        }
      }
      return claimed;
    },
    async releaseLease(id, token) {
      await run('UPDATE price_alerts SET lease_until = NULL, lease_token = NULL WHERE id = ? AND lease_token = ?', id, token);
    },
    async markFlyersDue(ids, atIso) {
      await batch(ids.map((id) => db.prepare(
        "UPDATE price_alerts SET flyer_due_at = ? WHERE id = ? AND status = 'active' AND (flyer_due_at IS NULL OR flyer_due_at > ?)",
      ).bind(atIso, id, atIso)));
    },

    // --- listings
    async listListings(watchId) {
      return (await all('SELECT * FROM price_alert_listings WHERE watch_id = ?', watchId)).map(listingOut);
    },
    async pageListings(watchId, { verdicts, offset = 0, limit = 50 }) {
      const ph = verdicts.map(() => '?').join(',');
      const rows = await all(`SELECT * FROM price_alert_listings WHERE watch_id = ? AND verdict IN (${ph})
          ORDER BY (value IS NULL), value, store, listing_key LIMIT ? OFFSET ?`, watchId, ...verdicts, limit, offset);
      const total = await first(`SELECT COUNT(*) n FROM price_alert_listings WHERE watch_id = ? AND verdict IN (${ph})`, watchId, ...verdicts);
      return { rows: rows.map(listingOut), total: total?.n || 0 };
    },
    async countListings(watchId) {
      const rows = await all('SELECT verdict, COUNT(*) n FROM price_alert_listings WHERE watch_id = ? GROUP BY verdict', watchId);
      return Object.fromEntries(rows.map((r) => [r.verdict, r.n]));
    },
    async upsertListings(watchId, rows) {
      const cols = LISTING_COLUMNS;
      // A sweep that read a listing as waiting before the PC's verdict for it
      // landed (pcJudge.js) never writes it back to waiting: a sweep writes
      // waiting over a judge's verdict in that race only (a kept one is KEPT).
      const keep = "excluded.verdict = 'waiting' AND price_alert_listings.verdict_by = 'judge'";
      const set = (c) => (JUDGED_COLUMNS.includes(c) ? `${c}=CASE WHEN ${keep} THEN price_alert_listings.${c} ELSE excluded.${c} END` : `${c}=excluded.${c}`);
      const sql = `INSERT INTO price_alert_listings (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})
        ON CONFLICT(watch_id, listing_key) DO UPDATE SET ${cols.filter((c) => !['watch_id', 'listing_key', 'first_seen_at'].includes(c)).map(set).join(', ')}`;
      await batch(rows.map((r) => { const v = listingIn(watchId, r); return db.prepare(sql).bind(...cols.map((c) => v[c])); }));
    },
    async getListing(watchId, key) {
      return listingOut(await first('SELECT * FROM price_alert_listings WHERE watch_id = ? AND listing_key = ?', watchId, key));
    },
    // The judge's answers, asked again (the watch's ticks changed). The
    // owner's answers and the rules' are kept: rules run every sweep anyway.
    async resetJudged(watchId) {
      await db.batch([
        db.prepare(`UPDATE price_alert_listings SET verdict = 'waiting', verdict_by = NULL, reason = 'judge_waiting',
          reason_text = NULL WHERE watch_id = ? AND verdict_by = 'judge'`).bind(watchId),
        // Asked about the product before the change: filed again by the next sweep.
        db.prepare('DELETE FROM price_alert_judge_sets WHERE watch_id = ?').bind(watchId),
      ]);
    },

    // --- the judge for other sizes on the owner's PC (pcJudge.js)
    async openJudgeKeys(watchId) {
      const rows = await all('SELECT keys FROM price_alert_judge_sets WHERE watch_id = ?', watchId);
      return new Set(rows.flatMap((r) => parse(r.keys, [])));
    },
    async addJudgeSets(watchId, productHash, sets, nowIso) {
      await batch(sets.map((s) => db.prepare(`INSERT INTO price_alert_judge_sets
          (id, watch_id, product_hash, priority, keys, body, created_at, tries) VALUES (?,?,?,?,?,?,?,0)`)
        .bind(crypto.randomUUID(), watchId, productHash, s.priority, JSON.stringify(s.keys), JSON.stringify(s.body), nowIso)));
    },
    // Sets too old, or leased SET_MAX_TRIES times and never answered, are
    // dropped (their listings stay waiting; the next sweep files them again).
    async leaseJudgeSets(nowIso, { limit = 1, leaseMs = SET_LEASE_MS, maxTries = SET_MAX_TRIES, maxAgeMs = SET_MAX_AGE_MS } = {}) {
      await run(`DELETE FROM price_alert_judge_sets WHERE created_at < ?
          OR (tries >= ? AND (lease_until IS NULL OR lease_until <= ?))`,
      new Date(Date.parse(nowIso) - maxAgeMs).toISOString(), maxTries, nowIso);
      const rows = await all(`SELECT id FROM price_alert_judge_sets WHERE lease_until IS NULL OR lease_until <= ?
          ORDER BY priority, created_at LIMIT ?`, nowIso, Math.max(1, Math.min(limit, 8)));
      const until = new Date(Date.parse(nowIso) + leaseMs).toISOString();
      const out = [];
      for (const r of rows) {
        const token = crypto.randomUUID();
        const res = await run(`UPDATE price_alert_judge_sets SET lease_until = ?, lease_token = ?, tries = tries + 1
            WHERE id = ? AND (lease_until IS NULL OR lease_until <= ?)`, until, token, r.id, nowIso);
        if ((res?.meta?.changes || 0) > 0) out.push(judgeSetOut(await first('SELECT * FROM price_alert_judge_sets WHERE id = ?', r.id)));
      }
      return out;
    },
    async getJudgeSet(id) { return judgeSetOut(await first('SELECT * FROM price_alert_judge_sets WHERE id = ?', id)); },
    async deleteJudgeSet(id) { await run('DELETE FROM price_alert_judge_sets WHERE id = ?', id); },
    async releaseJudgeSet(id) { await run('UPDATE price_alert_judge_sets SET lease_until = NULL, lease_token = NULL WHERE id = ?', id); },
    // Only a listing still waiting takes the verdict: the owner, a rule or a
    // newer sweep may have decided it meanwhile. -> listings changed
    async judgeListings(watchId, decisions) {
      const sql = `UPDATE price_alert_listings SET verdict = ?, verdict_by = ?, reason = ?, reason_text = ?
          WHERE watch_id = ? AND listing_key = ? AND verdict = 'waiting'`;
      let changed = 0;
      for (let i = 0; i < decisions.length; i += BATCH) {
        const res = await db.batch(decisions.slice(i, i + BATCH).map((d) => db.prepare(sql)
          .bind(d.verdict, d.by, d.reason, d.detail ? String(d.detail).slice(0, 200) : null, watchId, d.key)));
        for (const r of res || []) changed += r?.meta?.changes || 0;
      }
      return changed;
    },
    // judging: sets leased to the PC at nowIso (being asked now).
    async judgeQueueStats(nowIso = new Date().toISOString()) {
      const row = await first(`SELECT COUNT(*) AS sets, COALESCE(SUM(json_array_length(keys)), 0) AS listings,
          MIN(created_at) AS oldest, COALESCE(SUM(CASE WHEN lease_until > ? THEN 1 ELSE 0 END), 0) AS judging
          FROM price_alert_judge_sets`, nowIso);
      return { sets: row?.sets || 0, listings: row?.listings || 0, oldestAt: row?.oldest || null, judging: row?.judging || 0 };
    },
    async forgetListings(watchId, beforeIso) {
      await run(`DELETE FROM price_alert_listings WHERE watch_id = ? AND last_seen_at < ?
          AND COALESCE(verdict_by, '') <> 'owner'`, watchId, beforeIso);
    },

    // --- events
    async insertEvents(events) {
      const cols = EVENT_COLUMNS;
      const sql = `INSERT OR IGNORE INTO price_alert_events (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
      const results = [];
      for (let i = 0; i < events.length; i += BATCH) {
        const part = events.slice(i, i + BATCH);
        const out = await db.batch(part.map((e) => { const v = eventIn(e); return db.prepare(sql).bind(...cols.map((c) => v[c])); }));
        out.forEach((r, k) => results.push({ id: part[k].id, inserted: (r?.meta?.changes || 0) > 0 }));
      }
      return results;
    },
    async listEvents(profileId, { limit = 60 } = {}) {
      return (await all(`SELECT * FROM price_alert_events WHERE profile_id = ? AND hidden = 0
          ORDER BY observed_at DESC LIMIT ?`, profileId, limit)).map(eventOut);
    },
    async openEvents(watchId) {
      return (await all(`SELECT * FROM price_alert_events WHERE watch_id = ? AND ended_at IS NULL
          AND answered_at IS NULL`, watchId)).map(eventOut);
    },
    async endEvents(ids, atIso) {
      await batch(ids.map((id) => db.prepare('UPDATE price_alert_events SET ended_at = ? WHERE id = ? AND ended_at IS NULL').bind(atIso, id)));
    },
    async markSeen(profileId, ids = null) {
      if (Array.isArray(ids) && ids.length) {
        await batch(ids.map((id) => db.prepare('UPDATE price_alert_events SET seen = 1 WHERE id = ? AND profile_id = ?').bind(id, profileId)));
      } else {
        await run("UPDATE price_alert_events SET seen = 1 WHERE profile_id = ? AND seen = 0 AND kind <> 'question'", profileId);
      }
    },
    async hideEvent(profileId, id) {
      const res = await run('UPDATE price_alert_events SET hidden = 1, seen = 1 WHERE id = ? AND profile_id = ?', id, profileId);
      return (res?.meta?.changes || 0) > 0;
    },
    async answerQuestion(profileId, id, atIso) {
      await run('UPDATE price_alert_events SET answered_at = ?, seen = 1 WHERE id = ? AND profile_id = ?', atIso, id, profileId);
    },
    async getEvent(id) { return eventOut(await first('SELECT * FROM price_alert_events WHERE id = ?', id)); },
    async newestUnseen(profileId) {
      return eventOut(await first(`SELECT * FROM price_alert_events WHERE profile_id = ? AND seen = 0 AND hidden = 0
          AND answered_at IS NULL ORDER BY observed_at DESC LIMIT 1`, profileId));
    },

    // --- runs (a round = one row per watch and slot)
    async ensureRunsForSlot(slot, nowIso) {
      if (await first('SELECT id FROM price_alert_runs WHERE slot_key = ? LIMIT 1', slot.key)) return 0;
      await run(`UPDATE price_alert_runs SET status = 'incomplete', lease_token = NULL, lease_until = NULL, updated_at = ?
          WHERE slot_key <> ? AND status IN ('pending','running','retrying')`, nowIso, slot.key);
      const res = await run(`INSERT OR IGNORE INTO price_alert_runs
          (id, watch_id, slot_key, scheduled_at, status, attempts, next_attempt_at, created_at, updated_at)
        SELECT 'pr_' || lower(hex(randomblob(8))), id, ?, ?, 'pending', 0, ?, ?, ?
          FROM price_alerts WHERE status = 'active' AND created_at <= ?`,
      slot.key, slot.scheduledAt, slot.scheduledAt, nowIso, nowIso, slot.scheduledAt);
      return res?.meta?.changes || 0;
    },
    async claimRuns(nowIso, { limit = 3, leaseMs = 5 * 60 * 1000 } = {}) {
      const rows = await all(`SELECT id FROM price_alert_runs WHERE next_attempt_at <= ?
          AND (status IN ('pending','retrying') OR (status = 'running' AND (lease_until IS NULL OR lease_until <= ?)))
          ORDER BY scheduled_at, next_attempt_at LIMIT ?`, nowIso, nowIso, Math.max(1, Math.min(limit, 12)));
      const until = new Date(Date.parse(nowIso) + leaseMs).toISOString();
      const claimed = [];
      for (const r of rows) {
        const token = crypto.randomUUID();
        const res = await run(`UPDATE price_alert_runs SET status = 'running', attempts = attempts + 1,
            lease_token = ?, lease_until = ?, updated_at = ?
          WHERE id = ? AND next_attempt_at <= ?
            AND (status IN ('pending','retrying') OR (status = 'running' AND (lease_until IS NULL OR lease_until <= ?)))`,
        token, until, nowIso, r.id, nowIso, nowIso);
        if ((res?.meta?.changes || 0) > 0) claimed.push(await this.getRun(r.id));
      }
      return claimed;
    },
    async getRun(id) {
      const r = await first('SELECT * FROM price_alert_runs WHERE id = ?', id);
      return r ? {
        id: r.id, watchId: r.watch_id, slotKey: r.slot_key, scheduledAt: r.scheduled_at, status: r.status,
        attempts: r.attempts, leaseToken: r.lease_token, leaseUntil: r.lease_until, lastError: r.last_error,
        result: parse(r.result_json), completedAt: r.completed_at,
      } : null;
    },
    async finishRun(id, token, line, { retryable = false, nowIso = now(), retryMs = 60 * 1000 } = {}) {
      const next = retryable ? new Date(Date.parse(nowIso) + retryMs).toISOString() : nowIso;
      const res = await run(`UPDATE price_alert_runs SET status = ?, next_attempt_at = ?, completed_at = ?,
          lease_token = NULL, lease_until = NULL, last_error = ?, result_json = ?, updated_at = ?
        WHERE id = ? AND lease_token = ?`,
      retryable ? 'retrying' : 'completed', next, retryable ? null : nowIso,
      retryable ? String(line?.error || 'a store did not answer').slice(0, 300) : null,
      JSON.stringify(line || null).slice(0, 8000), nowIso, id, token);
      return (res?.meta?.changes || 0) > 0;
    },
    async recentRuns(limit = 20) {
      return all(`SELECT id, watch_id, slot_key, status, attempts, last_error, completed_at, updated_at
          FROM price_alert_runs ORDER BY updated_at DESC LIMIT ?`, limit);
    },
    async pruneRuns(beforeIso) {
      await db.batch([
        db.prepare(`DELETE FROM price_alert_runs WHERE scheduled_at < ? AND status IN ('completed','incomplete')`).bind(beforeIso),
        // Link codes live ten minutes; used or not, they go with the old rounds.
        db.prepare('DELETE FROM price_alert_links WHERE expires_at < ?').bind(beforeIso),
      ]);
    },

    // --- meta
    async getMeta(key) { return (await first('SELECT value FROM price_alert_meta WHERE key = ?', key))?.value ?? null; },
    async setMeta(key, value) {
      await run(`INSERT INTO price_alert_meta (key, value, updated_at) VALUES (?,?,?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, String(value), now());
    },
    // CAS: take a named lease only when it is free or expired.
    async takeLease(key, nowIso, leaseMs) {
      const until = new Date(Date.parse(nowIso) + leaseMs).toISOString();
      const res = await run(`INSERT INTO price_alert_meta (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
          WHERE price_alert_meta.value IS NULL OR price_alert_meta.value <= ?`, key, until, nowIso, nowIso);
      return (res?.meta?.changes || 0) > 0;
    },

    // --- push + links
    async addPush(profileId, sub, atIso) {
      await run(`INSERT INTO price_alert_push (endpoint, profile_id, keys_json, created_at) VALUES (?,?,?,?)
          ON CONFLICT(endpoint) DO UPDATE SET profile_id = excluded.profile_id, keys_json = excluded.keys_json, failures = 0`,
      sub.endpoint, profileId, JSON.stringify(sub.keys || null), atIso);
    },
    async removePush(profileId, endpoint = null) {
      if (endpoint) await run('DELETE FROM price_alert_push WHERE profile_id = ? AND endpoint = ?', profileId, endpoint);
      else await run('DELETE FROM price_alert_push WHERE profile_id = ?', profileId);
    },
    async pushTargets(profileId) {
      return all('SELECT endpoint, keys_json FROM price_alert_push WHERE profile_id = ?', profileId);
    },
    async notePush(endpoint, ok, atIso) {
      if (ok) await run('UPDATE price_alert_push SET last_sent_at = ?, failures = 0 WHERE endpoint = ?', atIso, endpoint);
      else await run('UPDATE price_alert_push SET failures = failures + 1 WHERE endpoint = ?', endpoint);
    },
    async dropPush(endpoint) { await run('DELETE FROM price_alert_push WHERE endpoint = ?', endpoint); },
    async createLink(code, profileId, atIso, expiresIso) {
      await run('INSERT INTO price_alert_links (code, profile_id, created_at, expires_at) VALUES (?,?,?,?)', code, profileId, atIso, expiresIso);
    },
    async useLink(code, atIso) {
      const row = await first('SELECT * FROM price_alert_links WHERE code = ?', code);
      if (!row || row.used_at || row.expires_at <= atIso) return null;
      const res = await run('UPDATE price_alert_links SET used_at = ? WHERE code = ? AND used_at IS NULL', atIso, code);
      return (res?.meta?.changes || 0) > 0 ? row.profile_id : null;
    },
    async moveWatches(fromProfile, toProfile) {
      await db.batch([
        db.prepare('UPDATE price_alerts SET profile_id = ? WHERE profile_id = ?').bind(toProfile, fromProfile),
        db.prepare('UPDATE price_alert_events SET profile_id = ? WHERE profile_id = ?').bind(toProfile, fromProfile),
        db.prepare('UPDATE price_alert_push SET profile_id = ? WHERE profile_id = ?').bind(toProfile, fromProfile),
      ]);
    },
  };
}

// --- memory (tests, the benchmark, the replay) -------------------------------------

export function createMemoryPriceAlertStore() {
  const watches = new Map();
  const listings = new Map(); // watchId → Map(key → row)
  const events = new Map();
  const runs = new Map();
  const meta = new Map();
  const push = new Map();
  const links = new Map();
  const sets = new Map(); // the judge for other sizes (pcJudge.js)
  const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
  const lw = (id) => { if (!listings.has(id)) listings.set(id, new Map()); return listings.get(id); };
  return {
    kind: 'memory',
    _dump: () => ({ watches, listings, events, runs, meta, push, links }),
    async listWatches(profileId) {
      return [...watches.values()].filter((w) => w.profileId === profileId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(clone);
    },
    async countWatches(profileId = null) {
      return [...watches.values()].filter((w) => !profileId || w.profileId === profileId).length;
    },
    async getWatch(id) { return clone(watches.get(id)) || null; },
    async activeWatches() { return [...watches.values()].filter((w) => w.status === 'active').map(clone); },
    async createWatch(w) {
      watches.set(w.id, {
        id: w.id, profileId: w.profileId, createdAt: w.createdAt, updatedAt: w.createdAt, status: w.status || 'active',
        product: clone(w.product), targetEach: w.targetEach, currency: w.currency || 'SAR', closePct: w.closePct ?? null,
        searchExtra: w.searchExtra ?? null, state: clone(w.state || {}), checkedAt: null, indexState: 'due',
        indexDueAt: w.createdAt, indexPasses: 0, seedPending: true, flyerDueAt: null, checkAskedAt: null,
      });
      return this.getWatch(w.id);
    },
    async updateWatch(id, fields) {
      const w = watches.get(id);
      if (!w) return null;
      for (const [k, v] of Object.entries(fields)) {
        if (k === 'productJson') w.product = JSON.parse(v);
        else if (k === 'stateJson') w.state = JSON.parse(v);
        else if (k === 'seedPending') w.seedPending = Boolean(v);
        else if (k in WATCH_PATCHABLE) w[k] = v;
      }
      w.updatedAt = now();
      return this.getWatch(id);
    },
    async deleteWatch(id) {
      watches.delete(id); listings.delete(id);
      for (const [k, s] of sets) if (s.watchId === id) sets.delete(k);
      for (const [k, e] of events) if (e.watchId === id) events.delete(k);
      for (const [k, r] of runs) if (r.watchId === id) runs.delete(k);
    },
    async claimPasses(nowIso, { limit = 2 } = {}) {
      const out = [];
      for (const w of watches.values()) {
        if (out.length >= limit || w.status !== 'active' || (w.leaseUntil && w.leaseUntil > nowIso)) continue;
        const index = ['due', 'failed'].includes(w.indexState) && w.indexDueAt && w.indexDueAt <= nowIso;
        const flyers = w.flyerDueAt && w.flyerDueAt <= nowIso;
        if (!index && !flyers) continue;
        w.leaseUntil = new Date(Date.parse(nowIso) + 300000).toISOString();
        w.leaseToken = `t${Math.random()}`;
        out.push({ id: w.id, token: w.leaseToken, mode: index ? 'index' : 'flyers' });
      }
      return out;
    },
    async releaseLease(id, token) { const w = watches.get(id); if (w && w.leaseToken === token) { w.leaseUntil = null; w.leaseToken = null; } },
    async markFlyersDue(ids, atIso) {
      for (const id of ids) { const w = watches.get(id); if (w && w.status === 'active' && (!w.flyerDueAt || w.flyerDueAt > atIso)) w.flyerDueAt = atIso; }
    },
    async listListings(watchId) { return [...lw(watchId).values()].map(clone); },
    async pageListings(watchId, { verdicts, offset = 0, limit = 50 }) {
      const rows = [...lw(watchId).values()].filter((r) => verdicts.includes(r.verdict))
        .sort((a, b) => (a.value ?? Infinity) - (b.value ?? Infinity));
      return { rows: rows.slice(offset, offset + limit).map(clone), total: rows.length };
    },
    async countListings(watchId) {
      const out = {};
      for (const r of lw(watchId).values()) out[r.verdict] = (out[r.verdict] || 0) + 1;
      return out;
    },
    async upsertListings(watchId, rows) {
      const m = lw(watchId);
      for (const r of rows) {
        const prev = m.get(r.key);
        const keep = r.verdict === 'waiting' && prev?.verdictBy === 'judge'
          ? { verdict: prev.verdict, verdictBy: prev.verdictBy, reason: prev.reason, reasonText: prev.reasonText } : {};
        m.set(r.key, { ...clone(r), ...keep, watchId, firstSeenAt: prev?.firstSeenAt || r.firstSeenAt });
      }
    },
    async getListing(watchId, key) { return clone(lw(watchId).get(key)) || null; },
    async resetJudged(watchId) {
      for (const r of lw(watchId).values()) {
        if (r.verdictBy === 'judge') Object.assign(r, { verdict: 'waiting', verdictBy: null, reason: 'judge_waiting', reasonText: null });
      }
      for (const [k, s] of sets) if (s.watchId === watchId) sets.delete(k);
    },
    async openJudgeKeys(watchId) {
      return new Set([...sets.values()].filter((s) => s.watchId === watchId).flatMap((s) => s.keys));
    },
    async addJudgeSets(watchId, productHash, list, nowIso) {
      for (const s of list) {
        const id = `js${sets.size + 1}_${Math.random().toString(36).slice(2, 8)}`;
        sets.set(id, { id, watchId, productHash, priority: s.priority, keys: clone(s.keys), body: clone(s.body), createdAt: nowIso, leaseUntil: null, leaseToken: null, tries: 0 });
      }
    },
    async leaseJudgeSets(nowIso, { limit = 1, leaseMs = SET_LEASE_MS, maxTries = SET_MAX_TRIES, maxAgeMs = SET_MAX_AGE_MS } = {}) {
      const oldest = new Date(Date.parse(nowIso) - maxAgeMs).toISOString();
      for (const [k, s] of sets) {
        if (s.createdAt < oldest || (s.tries >= maxTries && (!s.leaseUntil || s.leaseUntil <= nowIso))) sets.delete(k);
      }
      const free = [...sets.values()].filter((s) => !s.leaseUntil || s.leaseUntil <= nowIso)
        .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt)).slice(0, Math.max(1, Math.min(limit, 8)));
      for (const s of free) {
        s.leaseUntil = new Date(Date.parse(nowIso) + leaseMs).toISOString();
        s.leaseToken = `t${Math.random()}`;
        s.tries += 1;
      }
      return free.map(clone);
    },
    async getJudgeSet(id) { return clone(sets.get(id)) || null; },
    async deleteJudgeSet(id) { sets.delete(id); },
    async releaseJudgeSet(id) { const s = sets.get(id); if (s) { s.leaseUntil = null; s.leaseToken = null; } },
    async judgeListings(watchId, decisions) {
      let changed = 0;
      for (const d of decisions) {
        const r = lw(watchId).get(d.key);
        if (!r || r.verdict !== 'waiting') continue;
        Object.assign(r, { verdict: d.verdict, verdictBy: d.by, reason: d.reason, reasonText: d.detail ? String(d.detail).slice(0, 200) : null });
        changed += 1;
      }
      return changed;
    },
    async judgeQueueStats(nowIso = new Date().toISOString()) {
      const all = [...sets.values()];
      return {
        sets: all.length,
        listings: all.reduce((n, s) => n + s.keys.length, 0),
        oldestAt: all.map((s) => s.createdAt).sort()[0] || null,
        judging: all.filter((s) => s.leaseUntil && s.leaseUntil > nowIso).length,
      };
    },
    async forgetListings(watchId, beforeIso) {
      const m = lw(watchId);
      for (const [k, r] of m) if (r.lastSeenAt && r.lastSeenAt < beforeIso && r.verdictBy !== 'owner') m.delete(k);
    },
    async insertEvents(list) {
      return list.map((e) => {
        if (events.has(e.id)) return { id: e.id, inserted: false };
        events.set(e.id, { seen: false, hidden: false, endedAt: null, answeredAt: null, status: null, ...clone(e) });
        return { id: e.id, inserted: true };
      });
    },
    async listEvents(profileId, { limit = 60 } = {}) {
      return [...events.values()].filter((e) => e.profileId === profileId && !e.hidden)
        .sort((a, b) => b.observedAt.localeCompare(a.observedAt)).slice(0, limit).map(clone);
    },
    async openEvents(watchId) {
      return [...events.values()].filter((e) => e.watchId === watchId && !e.endedAt && !e.answeredAt).map(clone);
    },
    async endEvents(ids, atIso) { for (const id of ids) { const e = events.get(id); if (e && !e.endedAt) e.endedAt = atIso; } },
    async markSeen(profileId, ids = null) {
      for (const e of events.values()) {
        if (e.profileId !== profileId) continue;
        if (Array.isArray(ids) && ids.length ? ids.includes(e.id) : e.kind !== 'question') e.seen = true;
      }
    },
    async hideEvent(profileId, id) { const e = events.get(id); if (!e || e.profileId !== profileId) return false; e.hidden = true; e.seen = true; return true; },
    async answerQuestion(profileId, id, atIso) { const e = events.get(id); if (e && e.profileId === profileId) { e.answeredAt = atIso; e.seen = true; } },
    async getEvent(id) { return clone(events.get(id)) || null; },
    async newestUnseen(profileId) {
      return clone([...events.values()].filter((e) => e.profileId === profileId && !e.seen && !e.hidden && !e.answeredAt)
        .sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0]) || null;
    },
    async ensureRunsForSlot(slot, nowIso) {
      if ([...runs.values()].some((r) => r.slotKey === slot.key)) return 0;
      for (const r of runs.values()) if (['pending', 'running', 'retrying'].includes(r.status)) r.status = 'incomplete';
      let n = 0;
      for (const w of watches.values()) {
        if (w.status !== 'active' || w.createdAt > slot.scheduledAt) continue;
        const id = `pr_${w.id}_${slot.key}`;
        runs.set(id, { id, watchId: w.id, slotKey: slot.key, scheduledAt: slot.scheduledAt, status: 'pending', attempts: 0, nextAttemptAt: slot.scheduledAt });
        n += 1;
      }
      return n;
    },
    async claimRuns(nowIso, { limit = 3 } = {}) {
      const out = [];
      for (const r of runs.values()) {
        if (out.length >= limit || r.nextAttemptAt > nowIso) continue;
        if (!(['pending', 'retrying'].includes(r.status) || (r.status === 'running' && (!r.leaseUntil || r.leaseUntil <= nowIso)))) continue;
        r.status = 'running'; r.attempts += 1; r.leaseToken = `t${Math.random()}`;
        r.leaseUntil = new Date(Date.parse(nowIso) + 300000).toISOString();
        out.push(clone(r));
      }
      return out;
    },
    async getRun(id) { return clone(runs.get(id)) || null; },
    async finishRun(id, token, line, { retryable = false, nowIso = now(), retryMs = 60000 } = {}) {
      const r = runs.get(id);
      if (!r || r.leaseToken !== token) return false;
      Object.assign(r, {
        status: retryable ? 'retrying' : 'completed', leaseToken: null, leaseUntil: null, result: clone(line),
        nextAttemptAt: retryable ? new Date(Date.parse(nowIso) + retryMs).toISOString() : nowIso,
        completedAt: retryable ? null : nowIso,
      });
      return true;
    },
    async recentRuns(limit = 20) { return [...runs.values()].slice(-limit).map(clone); },
    async pruneRuns() {},
    async getMeta(key) { return meta.has(key) ? meta.get(key) : null; },
    async setMeta(key, value) { meta.set(key, String(value)); },
    async takeLease(key, nowIso, leaseMs) {
      const v = meta.get(key);
      if (v && v > nowIso) return false;
      meta.set(key, new Date(Date.parse(nowIso) + leaseMs).toISOString());
      return true;
    },
    async addPush(profileId, sub, atIso) { push.set(sub.endpoint, { endpoint: sub.endpoint, profileId, keys: sub.keys || null, createdAt: atIso, failures: 0 }); },
    async removePush(profileId, endpoint = null) { for (const [k, p] of push) if (p.profileId === profileId && (!endpoint || k === endpoint)) push.delete(k); },
    async pushTargets(profileId) { return [...push.values()].filter((p) => p.profileId === profileId).map((p) => ({ endpoint: p.endpoint, keys_json: JSON.stringify(p.keys) })); },
    async notePush(endpoint, ok) { const p = push.get(endpoint); if (p) p.failures = ok ? 0 : p.failures + 1; },
    async dropPush(endpoint) { push.delete(endpoint); },
    async createLink(code, profileId, atIso, expiresIso) { links.set(code, { code, profileId, expiresAt: expiresIso, usedAt: null }); },
    async useLink(code, atIso) {
      const l = links.get(code);
      if (!l || l.usedAt || l.expiresAt <= atIso) return null;
      l.usedAt = atIso;
      return l.profileId;
    },
    async moveWatches(fromProfile, toProfile) {
      for (const w of watches.values()) if (w.profileId === fromProfile) w.profileId = toProfile;
      for (const e of events.values()) if (e.profileId === fromProfile) e.profileId = toProfile;
      for (const p of push.values()) if (p.profileId === fromProfile) p.profileId = toProfile;
    },
  };
}

// The flyer pass's feed (§8.2): offer enrichments Vision wrote after a rowid.
// A rowid range scan — offer_enrichments is a rowid table, so this reads only
// the new rows.
export function createEnrichmentFeed(db) {
  return {
    async maxRowid() {
      return (await db.prepare('SELECT MAX(rowid) AS m FROM offer_enrichments').first())?.m || 0;
    },
    async after(rowid, limit = 500) {
      const { results } = await db.prepare(
        'SELECT rowid AS rowid, id FROM offer_enrichments WHERE rowid > ? ORDER BY rowid LIMIT ?',
      ).bind(rowid, limit).all();
      return results || [];
    },
  };
}
