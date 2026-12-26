// storage/offerStore.js — the structured-offers store behind a narrow
// interface, backed by D1 (the SAME database as the brochure MetadataStore —
// offers are a feature of the Brochure Engine, not a separate service).
//
// Interface:
//   upsertMany(rows)                  -> Promise<{ stored }>   (idempotent)
//   updateNavigation(rows)            -> Promise<{ updated }>  (exact local relink)
//   search({ q?, store?, region?, currentOn?, limit? }) -> Promise<row[]>
//   counts(currentOn)                 -> Promise<{ total, current, stores }>
//   pruneExpiredBefore(cutoffISO, { limit }) -> Promise<number>  (retention)
//
// Rows keep the offers HISTORY (a price-per-week substrate, like brochure
// editions); "current" is derived from valid_to at read time, never stored.

import { queryTokens } from '../offers/contract.js';
import { printedForms } from '../matching.js';
import { CORROBORATION_FLOOR } from '../offers/enrich.js';
import { ENRICH_JOIN, enrichRowCols, CANON_HAYSTACK_SQL } from './enrichStore.js';

export function createD1OfferStore(db, { builtArabicNamesEnabled = false } = {}) {
  const enrichmentColumns = enrichRowCols(builtArabicNamesEnabled);
  const upsertStmt = `
    INSERT INTO offers
      (id, store, region, source, offer_id, flyer_ref, page_ref,
       brochure_id, page_index, navigation_provenance, edition,
       name, name_ar, price, old_price, currency, category_id, category,
       image_url, source_url, valid_from, valid_to, detected_at, search_text,
       identity, brand_slug, price_source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      flyer_ref=excluded.flyer_ref, page_ref=excluded.page_ref,
      brochure_id=excluded.brochure_id, page_index=excluded.page_index,
      navigation_provenance=excluded.navigation_provenance, edition=excluded.edition,
      name=excluded.name, name_ar=excluded.name_ar,
      price=excluded.price, old_price=excluded.old_price,
      currency=excluded.currency, category_id=excluded.category_id,
      category=excluded.category, image_url=excluded.image_url,
      source_url=excluded.source_url, valid_from=excluded.valid_from,
      valid_to=excluded.valid_to, search_text=excluded.search_text,
      identity=excluded.identity, brand_slug=excluded.brand_slug,
      price_source=excluded.price_source`;

  const bindRow = (r) =>
    db.prepare(upsertStmt).bind(
      r.id, r.store, r.region, r.source, r.offer_id, r.flyer_ref, r.page_ref,
      r.brochure_id, r.page_index, r.navigation_provenance ?? null, r.edition,
      r.name, r.name_ar, r.price, r.old_price, r.currency,
      r.category_id, r.category, r.image_url, r.source_url, r.valid_from,
      r.valid_to, r.detected_at, r.search_text, r.identity ?? null,
      r.brand_slug ?? null, r.price_source ?? null,
    );

  // Vision price fallback queue (schema.sql price_pending; offers/priceFallback.js).
  // A re-ingest refreshes the record but NEVER the decision: status, attempts
  // and the accepted price survive, so each item is decided exactly once.
  const pendingUpsertStmt = `
    INSERT INTO price_pending
      (id, store, region, source, offer_id, flyer_ref, image_url, valid_to,
       raw_json, detected_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      flyer_ref=excluded.flyer_ref, image_url=excluded.image_url,
      valid_to=excluded.valid_to, raw_json=excluded.raw_json`;
  const bindPending = (r) =>
    db.prepare(pendingUpsertStmt).bind(
      r.id, r.store, r.region, r.source, r.offer_id, r.flyer_ref ?? null,
      r.image_url, r.valid_to ?? null, r.raw_json, r.detected_at,
    );

  return {
    async upsertMany(rows) {
      // D1 batch in chunks — one bound statement per row keeps us far under the
      // per-statement parameter limit; a chunk is one network round-trip.
      // Upsert semantics make re-ingest idempotent (same id -> refresh, no dup).
      for (let i = 0; i < rows.length; i += 40) {
        await db.batch(rows.slice(i, i + 40).map(bindRow));
      }
      return { stored: rows.length };
    },

    async updateNavigation(rows) {
      for (let i = 0; i < rows.length; i += 40) {
        await db.batch(
          rows.slice(i, i + 40).map((row) =>
            db
              .prepare(
                `UPDATE offers
                    SET brochure_id = ?, page_index = ?,
                        navigation_provenance = ?, edition = ?
                  WHERE id = ?`,
              )
              .bind(
                row.brochureId ?? null,
                Number.isInteger(row.pageIndex) ? row.pageIndex : null,
                row.navigationProvenance ?? null,
                row.edition ?? null,
                row.id,
              )),
        );
      }
      return { updated: rows.length };
    },

    // Vision-canonical search (2026-07-21): every row is matched against its
    // best-available substrate — the servable vision haystack (the ONE gate,
    // storage/enrichStore.js SERVABLE_SQL) when present, else the OCR
    // search_text (extraction fallback). Rows carry the aliased enrichment
    // columns (ENRICH_ROW_COLS) so callers overlay display names with
    // offers/enrich.js applyEnrichment() — one query, one gate, no second
    // fetch.
    async search({ q = '', store = '', region = '', currentOn = null, limit = 60 } = {}) {
      const tokens = queryTokens(q);
      const col = (c) => `o.${c}`;
      const where = [];
      const binds = [];
      if (currentOn) {
        where.push(`${col('valid_to')} >= ?`);
        binds.push(currentOn);
      }
      if (store) {
        where.push(`${col('store')} = ?`);
        binds.push(store);
      }
      if (region) {
        where.push(`${col('region')} = ?`);
        binds.push(region);
      }
      // Public/search consumers only see offers with an exact, unpruned local
      // brochure and stored page. Raw unbacked D4D rows may remain as history,
      // but they are not browseable products.
      where.push(`${col('brochure_id')} IS NOT NULL AND ${col('page_index')} IS NOT NULL`);
      // The few hundred brochures are read once, not one for each offer. The
      // plus keeps them a check: the offers are still found by their dates.
      where.push(`+${col('brochure_id')} IN (
        SELECT b.id FROM brochures b
         WHERE b.pruned_at IS NULL
           AND b.source_type = 'images'
      )`);
      // Broad SQL prefilter only — final word-boundary relevance runs in JS
      // (engine.js). Each token ORs across its bilingual synonym variants so an
      // English query can reach Arabic-only OCR rows (and vice versa); rows the
      // prefilter lets through that don't match at word level are dropped by
      // offerRelevance.
      //
      // The fetch window MUST be filled word-boundary-matches-first: a plain
      // "cheapest substring matches" window starves real results, because a
      // substring like "rice" lives inside "price" (2,500+ rows) and "بيض"
      // (eggs) inside "بيضاء"/"ابيض" (white) — the cheapest N noise rows crowd
      // out every genuine match, which the JS filter then rejects, yielding
      // zero results for a query the data can answer. Per token, rows are
      // banded: exact whole-word match (2) > word-start match (1, catches
      // "eggs" via "egg" but also "eggplant") > substring-only (0); the bands
      // sum across tokens and fill the window best-first, price ordering
      // within each band. search_text is space-normalized, so padding it with
      // spaces (`hay` has one at each end) makes ' tok ' an exact-word test.
      const esc = (v) => v.replace(/[%_\\]/g, (c) => '\\' + c);
      const tests = [];
      const testBinds = [];
      const boundaryParts = [];
      const boundaryBinds = [];
      const groups = new Map();
      for (const tok of tokens) {
        const variants = printedForms(tok);
        const key = variants.join('\0');
        const group = groups.get(key);
        if (group) group.weight += 1;
        else groups.set(key, { variants, weight: 1 });
      }
      // Repeated translations express the same condition. Keep their exact
      // ranking weight without cloning a large expression for each spelling.
      for (const { variants, weight } of groups.values()) {
        const any = `(${variants.map(() => `hay LIKE ? ESCAPE '\\'`).join(' OR ')})`;
        tests.push(any);
        for (const v of variants) testBinds.push(`%${esc(v)}%`);
        boundaryParts.push(`(CASE WHEN ${any} THEN 2 WHEN ${any} THEN 1 ELSE 0 END) * ${weight}`);
        for (const v of variants) boundaryBinds.push(`% ${esc(v)} %`);
        for (const v of variants) boundaryBinds.push(`% ${esc(v)}%`);
      }
      const most = Math.max(1, Math.min(Number(limit) || 60, 300));
      const scope = `FROM offers o ${ENRICH_JOIN} WHERE ${where.join(' AND ')}`;
      if (!tokens.length) {
        const { results } = await db
          .prepare(`SELECT o.*, ${enrichmentColumns} ${scope} ORDER BY ${col('price')} ASC LIMIT ?`)
          .bind(...binds, most).all();
        return results || [];
      }
      // Two steps. The words of each offer are put together ONCE and compared,
      // with only what the ranking needs beside them; then the full rows are
      // read of the few that are wanted. LIMIT -1 is what makes it once: without
      // it SQLite pastes that long expression, JSON reading included, into every
      // comparison of every row (a second of D1's time for each search,
      // 2026-12). It also keeps the statement far below D1's 100 KB.
      const order = 'band DESC, price ASC, valid_to ASC, seq ASC';
      const { results } = await db.prepare(`
        WITH words AS (
          SELECT o.id, o.price, o.valid_to, o.rowid AS seq, ' ' || ${CANON_HAYSTACK_SQL} || ' ' AS hay
          ${scope} LIMIT -1
        ), found AS MATERIALIZED (
          SELECT id, price, valid_to, seq, ${boundaryParts.join(' + ')} AS band
            FROM words WHERE ${tests.join(' AND ')}
           ORDER BY ${order} LIMIT ?
        )
        SELECT o.*, ${enrichmentColumns}
          FROM found f CROSS JOIN offers o ON o.id = f.id ${ENRICH_JOIN}
         ORDER BY ${order.replace(/\b(?=band|price|valid_to|seq)/g, 'f.')}`)
        .bind(...binds, ...boundaryBinds, ...testBinds, most).all();
      return results || [];
    },

    // Canonical sibling fetch (/offers expansion): specific rows by id, same
    // enrichment-column shape as search() so applyEnrichment overlays vision
    // names identically. `currentOn` keeps expired flyers out; store/region
    // mirror the search filters so the expansion never widens them.
    async getByIds(ids, { currentOn = null, store = '', region = '' } = {}) {
      const out = [];
      for (let i = 0; i < ids.length; i += 40) {
        const chunk = ids.slice(i, i + 40);
        const where = [`o.id IN (${chunk.map(() => '?').join(',')})`];
        const binds = [...chunk];
        if (currentOn) {
          where.push('o.valid_to >= ?');
          binds.push(currentOn);
        }
        if (store) {
          where.push('o.store = ?');
          binds.push(store);
        }
        if (region) {
          where.push('o.region = ?');
          binds.push(region);
        }
        where.push('o.brochure_id IS NOT NULL AND o.page_index IS NOT NULL');
        where.push(`EXISTS (
          SELECT 1 FROM brochures b
           WHERE b.id = o.brochure_id
             AND b.pruned_at IS NULL
             AND b.source_type = 'images'
        )`);
        const { results } = await db
          .prepare(
            `SELECT o.*, ${enrichmentColumns} FROM offers o ${ENRICH_JOIN}
              WHERE ${where.join(' AND ')}`,
          )
          .bind(...binds)
          .all();
        out.push(...(results || []));
      }
      return out;
    },

    // Every offer of ONE flyer (the hotspots join): tap targets are keyed by
    // offer_id, so the whole flyer's products come back in a single query.
    //
    // Carries the aliased enrichment columns (ENRICH_ROW_COLS), exactly like
    // search() and getByIds(). Without them the flyer viewer was the one read
    // path that could not honour the 2026-07-21 canonical-identity directive:
    // the columns were never fetched, so hotspots.js had nothing to overlay and
    // every tapped product rendered its raw OCR debris (e.g. a Puck cheese tile
    // titled "Limitad Quentitias Par Customer") even when a servable vision
    // reading existed. No filters are added here — a flyer's own products are
    // the caller's scope, unlike the public search window.
    async byFlyer(store, region, flyerRef) {
      const { results } = await db
        .prepare(
          `SELECT o.*, ${enrichmentColumns} FROM offers o ${ENRICH_JOIN}
            WHERE o.store = ? AND o.region = ? AND o.flyer_ref = ? LIMIT 2000`,
        )
        .bind(store, region, String(flyerRef))
        .all();
      return results || [];
    },

    // The ops overview's tap coverage needs only which offers a flyer holds.
    // byFlyer's Vision columns (JSON read per row) for every current flyer at
    // once, about 70, ran D1 past its 10-second budget: "D1 DB is overloaded"
    // on every Home load (2026-12-08).
    async offerIdsByFlyer(store, region, flyerRef) {
      const { results } = await db
        .prepare('SELECT offer_id FROM offers WHERE store = ? AND region = ? AND flyer_ref = ? LIMIT 2000')
        .bind(store, region, String(flyerRef))
        .all();
      return (results || []).map((r) => String(r.offer_id));
    },

    // Exact D4D flyer references required by current indexed offers. These
    // rows include unavailable offers, so collection can restore their local
    // navigation rather than requiring an already-published brochure first.
    async requiredFlyerRefs(store, region, currentOn) {
      const { results } = await db
        .prepare(
          `SELECT DISTINCT flyer_ref
             FROM offers
            WHERE store = ? AND region = ? AND valid_to >= ?
              AND flyer_ref IS NOT NULL AND flyer_ref != ''`,
        )
        .bind(store, region, currentOn)
        .all();
      return (results || []).map((row) => String(row.flyer_ref));
    },

    // Every stored offer row of one store (or all) WITHOUT search_text — the
    // price-history backfill's read path (search_text is matching payload the
    // backfill doesn't need; leaving it out keeps the result set small).
    async listAll({ store = '' } = {}) {
      const sql = `SELECT id, store, region, source, offer_id, flyer_ref, page_ref,
          brochure_id, page_index, navigation_provenance, edition,
          name, name_ar, price, old_price, currency, category_id,
          category, image_url, source_url, valid_from, valid_to, detected_at,
          identity, brand_slug
        FROM offers ${store ? 'WHERE store = ?' : ''} LIMIT 20000`;
      const stmt = store ? db.prepare(sql).bind(store) : db.prepare(sql);
      const { results } = await stmt.all();
      return results || [];
    },

    async navigationMetrics(currentOn) {
      const row = await db
        .prepare(
          `SELECT
             COUNT(*) AS current,
             SUM(CASE WHEN brochure_id IS NULL OR page_index IS NULL THEN 1 ELSE 0 END) AS unlinked,
             SUM(CASE WHEN brochure_id IS NOT NULL AND page_index IS NOT NULL
                       AND navigation_provenance = 'dual' THEN 1 ELSE 0 END) AS dual,
             SUM(CASE WHEN brochure_id IS NOT NULL AND page_index IS NOT NULL
                       AND navigation_provenance = 'hotspot_unique' THEN 1 ELSE 0 END) AS hotspot_unique,
             SUM(CASE WHEN brochure_id IS NOT NULL AND page_index IS NOT NULL
                       AND navigation_provenance IS NULL THEN 1 ELSE 0 END) AS missing_provenance
           FROM offers
           WHERE valid_to >= ?`,
        )
        .bind(currentOn)
        .first();
      return {
        current: Number(row?.current) || 0,
        unlinked: Number(row?.unlinked) || 0,
        dual: Number(row?.dual) || 0,
        hotspotUnique: Number(row?.hotspot_unique) || 0,
        missingProvenance: Number(row?.missing_provenance) || 0,
      };
    },

    // Backfill: stamp the ingest-derived columns (identity, brand) onto rows
    // ingested before they existed (engine.js /prices/backfill). Idempotent.
    async updateDerived(rows) {
      for (let i = 0; i < rows.length; i += 80) {
        await db.batch(
          rows
            .slice(i, i + 80)
            .map((r) =>
              db
                .prepare('UPDATE offers SET identity = ?, brand_slug = ? WHERE id = ?')
                .bind(r.identity ?? null, r.brand_slug ?? null, r.id),
            ),
        );
      }
      return { updated: rows.length };
    },

    async counts(currentOn) {
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN valid_to >= ? THEN 1 ELSE 0 END) AS current,
                  COUNT(DISTINCT CASE WHEN valid_to >= ? THEN store END) AS stores
             FROM offers`,
        )
        .bind(currentOn, currentOn)
        .first();
      return {
        total: row?.total || 0,
        current: row?.current || 0,
        stores: row?.stores || 0,
      };
    },

    // Current-offer count per store in one query (the Ops Console's coverage
    // table paints every store from this + the metadata index).
    async countsByStore(currentOn) {
      const { results } = await db
        .prepare('SELECT store, COUNT(*) AS n FROM offers WHERE valid_to >= ? GROUP BY store')
        .bind(currentOn)
        .all();
      return Object.fromEntries((results || []).map((r) => [r.store, r.n]));
    },

    // Ops Vision Inspector: one offer row by full id (read-only drill-down).
    async upsertPricePending(rows) {
      for (let i = 0; i < rows.length; i += 40) {
        await db.batch(rows.slice(i, i + 40).map(bindPending));
      }
      return { stored: rows.length };
    },

    // The ingest's lookup: which of these records already have a decision.
    async pricePendingByIds(ids) {
      const out = [];
      for (let i = 0; i < ids.length; i += 40) {
        const chunk = ids.slice(i, i + 40);
        const { results } = await db
          .prepare(`SELECT * FROM price_pending WHERE id IN (${chunk.map(() => '?').join(',')})`)
          .bind(...chunk)
          .all();
        out.push(...(results || []));
      }
      return out;
    },

    // A flyer's queued (unpriced) products, whatever their decision — the
    // brochure viewer shows them as price pending / unavailable (hotspots.js).
    async pricePendingByFlyer(store, region, flyerRef) {
      const { results } = await db
        .prepare(
          `SELECT * FROM price_pending
            WHERE store = ? AND region = ? AND flyer_ref = ? LIMIT 2000`,
        )
        .bind(store, region, String(flyerRef))
        .all();
      return results || [];
    },

    // Just the ids of a flyer's queued products — the ops coverage sweep reads
    // every current flyer and needs no raw records (ops/status.js).
    async pricePendingIdsByFlyer(store, region, flyerRef) {
      const { results } = await db
        .prepare(
          `SELECT offer_id FROM price_pending
            WHERE store = ? AND region = ? AND flyer_ref = ? LIMIT 2000`,
        )
        .bind(store, region, String(flyerRef))
        .all();
      return (results || []).map((r) => String(r.offer_id));
    },

    // Is anything left to drain? One indexed probe (ix_price_pending_queue), so
    // an idle minute tick starts no lanes.
    async hasPricePending({ currentOn } = {}) {
      const row = await db
        .prepare(`SELECT 1 AS x FROM price_pending WHERE status = 'pending' AND valid_to >= ? LIMIT 1`)
        .bind(currentOn)
        .first();
      return !!row;
    },

    // The drain's queue: undecided, still valid, soonest-expiring first, and
    // never a record D4D has since priced (its offer row wins; see drain).
    async listPricePending({ currentOn, limit = 10, shard = 0, shards = 1 } = {}) {
      const n = Math.max(1, Math.min(Math.floor(Number(shards)) || 1, 16));
      const k = Math.max(0, Math.min(Math.floor(Number(shard)) || 0, n - 1));
      const { results } = await db
        .prepare(
          `SELECT p.* FROM price_pending p
            WHERE p.status = 'pending' AND p.valid_to >= ?
              AND NOT EXISTS (
                SELECT 1 FROM offers o WHERE o.id = p.id AND o.price_source IS NULL
              )
              -- D4D ids step by 3 and run consecutively per flyer, so id % n
              -- is degenerate. Knuth multiplicative hash (high bits of the low
              -- 32) spreads any stepping; the % 1000000007 first keeps the
              -- product inside SQLite's 64-bit integers. Mirrored in local.js.
              AND ((((CAST(p.offer_id AS INTEGER) % 1000000007) * 2654435761)
                    % 4294967296) / 65536) % ? = ?
            ORDER BY p.valid_to ASC, p.detected_at ASC LIMIT ?`,
        )
        // 200: the PC reader's queue asks for up to 200 crops at once.
        .bind(currentOn, n, k, Math.max(1, Math.min(Number(limit) || 10, 200)))
        .all();
      return results || [];
    },

    async resolvePricePending(id, { status, price = null, oldPrice = null, reason = null, audit = null, at }) {
      await db
        .prepare(
          `UPDATE price_pending
              SET status = ?, price = ?, old_price = ?, reason = ?, audit_json = ?, resolved_at = ?
            WHERE id = ?`,
        )
        .bind(status, price, oldPrice, reason, audit ? JSON.stringify(audit) : null, at, id)
        .run();
    },

    // A transient failure: count it; `reject` closes the item for good.
    async markPricePendingAttempt(id, { reason, reject = false, at }) {
      await db
        .prepare(
          `UPDATE price_pending
              SET attempts = attempts + 1, reason = ?,
                  status = CASE WHEN ? THEN 'rejected' ELSE status END,
                  resolved_at = CASE WHEN ? THEN ? ELSE resolved_at END
            WHERE id = ?`,
        )
        .bind(reason, reject ? 1 : 0, reject ? 1 : 0, at, id)
        .run();
    },

    async prunePricePendingBefore(cutoffISO) {
      const res = await db
        .prepare('DELETE FROM price_pending WHERE valid_to IS NOT NULL AND valid_to < ?')
        .bind(cutoffISO)
        .run();
      return res?.meta?.changes || 0;
    },

    async getById(id) {
      return (await db.prepare('SELECT * FROM offers WHERE id = ?').bind(id).first()) || null;
    },

    // Ops Vision Inspector list: current offers LEFT-joined to their vision
    // enrichment and registry sighting, filterable by pipeline state. Read-only
    // — the console never writes offers. `filter` names one lens (see WHERE
    // below); `q` is a plain substring over the OCR + vision names. The
    // corroboration floor (CORROBORATION_FLOOR, a code constant) is inlined,
    // exactly as search() inlines it — never user input.
    async inspectorFeed({ q = '', filter = 'all', currentOn = null, limit = 40 } = {}) {
      const F = CORROBORATION_FLOOR;
      const servable = `((e.name IS NOT NULL OR e.name_ar IS NOT NULL) AND e.corroboration >= ${F})`;
      const where = ['o.image_url IS NOT NULL'];
      const binds = [];
      if (currentOn) {
        where.push('o.valid_to >= ?');
        binds.push(currentOn);
      }
      const FILTERS = {
        all: null,
        unresolved: 'e.id IS NOT NULL AND e.mint_verdict IS NULL',
        deferred: "e.mint_verdict IS NOT NULL AND e.mint_verdict != 'minted'",
        reviewed: "s.match_band = 'review'",
        'low-confidence': '(e.name IS NOT NULL OR e.name_ar IS NOT NULL) AND e.corroboration < ' + F,
        'missing-product': 's.offer_id IS NULL',
        'ocr-fallback': 'e.id IS NOT NULL AND NOT ' + servable,
        'vision-enriched': servable,
      };
      const clause = FILTERS[filter];
      if (clause) where.push('(' + clause + ')');
      if (q) {
        const esc = (v) => v.replace(/[%_\\]/g, (c) => '\\' + c);
        const like = `%${esc(q)}%`;
        where.push(
          "(o.search_text LIKE ? ESCAPE '\\' OR o.name LIKE ? ESCAPE '\\' OR " +
            "o.name_ar LIKE ? ESCAPE '\\' OR e.name LIKE ? ESCAPE '\\' OR e.name_ar LIKE ? ESCAPE '\\')",
        );
        binds.push(like, like, like, like, like);
      }
      const sql = `SELECT o.id, o.store, o.region, o.category, o.price, o.old_price,
          o.currency, o.image_url, o.source_url, o.search_text, o.valid_to,
          o.detected_at, o.name AS o_name, o.name_ar AS o_name_ar,
          e.name AS e_name, e.name_ar AS e_name_ar, e.brand AS e_brand,
          e.size AS e_size, e.confidence AS e_confidence,
          e.corroboration AS e_corroboration, e.mint_verdict AS e_mint_verdict,
          e.model AS e_model,
          e.crop_url AS e_crop_url, e.enriched_at AS e_enriched_at,
          ${servable} AS e_servable,
          s.product_id AS s_product_id, s.match_band AS s_match_band,
          s.match_score AS s_match_score, s.resolved_at AS s_resolved_at
        FROM offers o
        LEFT JOIN offer_enrichments e ON e.id = o.id
        LEFT JOIN product_sightings s ON s.offer_id = o.id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY o.detected_at DESC LIMIT ?`;
      binds.push(Math.max(1, Math.min(Number(limit) || 40, 200)));
      const { results } = await db.prepare(sql).bind(...binds).all();
      return results || [];
    },

    // Ops Diagnostics "queue latency": the detection time of the OLDEST current
    // offer still awaiting vision (crop present, no enrichment row). null when
    // the queue is empty. Age is computed by the caller against now().
    async oldestUnenrichedAge(currentOn) {
      const row = await db
        .prepare(
          `SELECT MIN(o.detected_at) AS oldest
             FROM offers o LEFT JOIN offer_enrichments e ON e.id = o.id
            WHERE e.id IS NULL AND o.image_url IS NOT NULL AND o.valid_to >= ?`,
        )
        .bind(currentOn)
        .first();
      return row?.oldest || null;
    },

    // Retention: drop offer rows whose validity ended before the cutoff. The
    // useful history horizon is bounded (offers feed comparison + recent
    // history, not an archive); pruning keeps the D1 table lean.
    async pruneExpiredBefore(cutoffISO, { limit = 5000 } = {}) {
      const bounded = Math.max(1, Math.min(Number(limit) || 5000, 10000));
      const res = await db
        .prepare(
          `DELETE FROM offers WHERE rowid IN (
             SELECT rowid FROM offers
              WHERE valid_to IS NOT NULL AND valid_to < ?
              ORDER BY valid_to, id LIMIT ?
           )`,
        )
        .bind(cutoffISO, bounded)
        .run();
      return res?.meta?.changes || 0;
    },
  };
}
