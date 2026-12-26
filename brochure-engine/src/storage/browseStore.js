import { AISLES } from '../browse/taxonomy.js';
import { saleObservationSql } from '../offers/saleObservation.js';
import { priceSizeContextSql } from '../offers/priceSizeAssociation.js';
// storage/browseStore.js — the Browse read layer behind a narrow interface,
// backed by D1 (the same database as offers/price history — Browse is a VIEW
// over the existing substrate, it owns no tables of its own).
//
// Interface (all read-only):
//   categoryCounts(currentOn)          -> [{ source, category, n }]
//   list({ include?, excludeMapped?, store?, hasDrop?, maxValidTo?,
//          sort?, limit?, offset?, currentOn }) -> row[]
//   candidates(currentOn)              -> row[]   (history-joined, for scoring)
//
// Every row is an offers row with its price identity and history aggregates
// (weeks_seen, first_seen, min/max price, point count) — the shape
// browse/deals.js scores and badges. The key is offers.identity, written at
// ingest by the same derivation the price-history harvest uses.

import {
  FROZEN_MARK_TERMS, PROCESSED_MARK_TERMS, FRESH_GUARD_TERMS, FRESH_TO_FROZEN,
  providerCategoriesFor,
} from '../browse/mapping.js';
import { corroboratedPackCountSql } from '../offers/observedPackCount.js';
import {
  ENRICH_JOIN, CANON_NAME_SQL, SERVABLE_SQL, canonicalNameArSql,
} from './enrichStore.js';

// Slim projection: everything a Browse card needs, nothing more (search_text
// stays out — it is matching payload, ~600 chars/row of dead weight here).
// Names are the CANONICAL identity (vision-canonical, 2026-07-21): the
// servable vision reading via the one shared gate (enrichStore.js
// SERVABLE_SQL), OCR as extraction fallback — same names Search serves.
//
// The history aggregates are looked up per row (ix_ph_price), never joined as a
// GROUP BY over the whole table: that read all 530,000 price_history rows for
// every list, the heaviest work the live database did (2026-12-22).
const HISTORY_COLUMNS = `
    (SELECT MIN(price) FROM price_history WHERE identity = o.identity) AS min_price,
    (SELECT MAX(price) FROM price_history WHERE identity = o.identity) AS max_price,
    (SELECT NULLIF(COUNT(*), 0) FROM price_history WHERE identity = o.identity) AS points`;

// The SQL twin of mapping.isFrozenMarked, GENERATED from the same term lists
// so the two classifiers cannot drift (the JS regex and this expression MUST
// classify identically or tiles and listings diverge). Both test the
// space-joined "name nameAr" pair with NULLs coalesced to '' — a NULL column
// must read as "no mark", never as SQL NULL: `NOT (name LIKE ...)` over a
// NULL name is NULL, and three-valued logic silently dropped every NULL-named
// row from the fresh listings (all produce; production bug found 2026-07-17).
// ASCII LIKE is case-insensitive, matching the JS regex's /i.
// Classify over the CANONICAL names (vision when servable, OCR fallback) so
// fresh/frozen bucketing agrees with the names the cards actually show.
const SORTS = {
  discount: `(CASE WHEN o.old_price > o.price
               THEN (o.old_price - o.price) * 1.0 / o.old_price ELSE 0 END) DESC,
             o.price ASC`,
  price: 'o.price ASC',
  newest: 'o.detected_at DESC, o.price ASC',
  ending: 'o.valid_to ASC, o.price ASC',
};

export function createD1BrowseStore(db, { builtArabicNamesEnabled = false } = {}) {
  const canonicalNameAr = canonicalNameArSql(builtArabicNamesEnabled);
  // Which offers, and what a question needs to know of each. MATERIALIZED: the
  // saved classification lies in 3 KB of JSON per offer, and SQLite reads it
  // again for every mention, a dozen times in a department's filter; here each
  // offer's is read once (2026-12-22). The tests below work on these columns.
  const offersWith = (columns, where) => `WITH offer AS MATERIALIZED (
      SELECT o.id, o.store, o.source, o.category, o.price, o.old_price, o.valid_to, o.detected_at,
             ${columns.join(', ')}
        FROM offers o ${ENRICH_JOIN}
       WHERE o.valid_to >= ? AND o.brochure_id IS NOT NULL AND o.page_index IS NOT NULL${where.map((w) => ` AND ${w}`).join('')}
    )`;
  // The saved classification drives tile counts, filters and card placement
  // together. Legacy rows retain their provider mapping until reprocessed.
  const titleVersion="json_extract(e.extraction_json, '$._arabic_builder.product_title.version')";
  const classRoot='$._arabic_builder.product_title.classification';
  const savedAisle=`json_extract(e.extraction_json, '${classRoot}.aisle')`;
  const titled=`${SERVABLE_SQL} AND json_valid(e.extraction_json) AND ${titleVersion}='dictionary-title-v1'`;
  const shelfColumn=`(CASE WHEN ${titled}
    AND json_extract(e.extraction_json, '${classRoot}.version')='archive-classification-v1'
    AND json_extract(e.extraction_json, '${classRoot}.status')='classified'
    AND ${savedAisle} IN (${AISLES.filter(a=>a.id!=='other').map(a=>"'"+a.id+"'").join(',')})
    THEN ${savedAisle} END) AS shelf`;
  const sourceSql="(CASE WHEN o.shelf IS NULL THEN o.source ELSE 'knowledge' END)";
  const categorySql='ifnull(o.shelf, o.category)';
  // The ONE brand a card shows: none on a tile that shows several.
  const canonicalBrandSql=`(CASE WHEN ${titled}
    THEN json_extract(e.extraction_json, '$._arabic_builder.product_title.brand.id') ELSE o.brand_slug END)`;
  // EVERY brand an offer is sold under, as the title's own list [{"id":...}].
  // "Mars / Snickers minis" belongs on both pages; filed by the one brand it
  // was on neither (2026-12-25: Twix showed 1 offer and hid 15, Snickers 6 and
  // 22). Brand counts, families and listings all read this list.
  const brandsSql=`(CASE WHEN ${titled}
    THEN json_extract(e.extraction_json, '$._arabic_builder.product_title.brands')
    ELSE json_array(json_object('id', o.brand_slug)) END)`;
  const soldUnderSql=`instr(${brandsSql}, '"id":"' || ? || '"') > 0`;

  const cardColumns = `
    o.id, o.store, o.region, o.source, o.offer_id, o.flyer_ref, o.page_ref,
    o.brochure_id, o.page_index, o.navigation_provenance, o.edition,
    ${CANON_NAME_SQL} AS name, ${canonicalNameAr} AS name_ar,
    o.price, o.old_price, o.currency, o.category,
    o.image_url, o.source_url, o.valid_from, o.valid_to, o.detected_at,
    o.identity, ${canonicalBrandSql} AS brand_slug, pi.weeks_seen, pi.first_seen,
    ${HISTORY_COLUMNS},
    -- The three enrichment fields the PER-ITEM price needs (browse/api.js
    -- cardDoc). Deliberately NOT o.search_text, which the /offers path also
    -- feeds to the projection: measured on all 74,173 priced offers, omitting it
    -- changes the each-price on ZERO of them -- it can only ever contribute a
    -- PRICE BASIS, which carries pack 1 and is refused by gate 4 regardless.
    -- It changes 1,488 UNIT prices, which is why Browse serves no unit price
    -- rather than a second, quieter one. The candidates() query scans up to
    -- 10,000 rows and search_text is the full OCR haystack; these three are
    -- small. NOTE: no backticks in this comment -- it lives inside a JS
    -- template literal, where one would end the string.
    ${SERVABLE_SQL} AS servable, e.model AS e_model, e.size AS e_size,
    json_extract(e.extraction_json, '$.unit') AS e_unit,
    ${corroboratedPackCountSql()} AS e_pack_count,
    ${saleObservationSql()} AS e_sale,
    ${priceSizeContextSql()} AS e_price_context,
    json_extract(e.extraction_json, '$._arabic_builder.product_title') AS e_product_title,
    json_extract(e.extraction_json, '$.package_type') AS e_package_type`;
  // The name pair is written ONCE and tested as the column mark_names. Writing
  // it out per term (41 terms) made the mark alone ~70 KB of SQL; a Fresh or
  // Frozen listing carries the mark twice, so its statement reached 163 KB and
  // D1 refused it (statement limit 100 KB) -- every Fresh and Frozen listing
  // answered 500 (found 2026-11-15). Same terms, same test, 0 or 1, never NULL.
  const markNamesColumn = `(ifnull(${CANON_NAME_SQL},'') || ' ' || ifnull(${canonicalNameAr},'')) AS mark_names`;
  const likeAny = (terms) => terms.map((t) => `o.mark_names LIKE '%${t}%'`).join(' OR ');
  const frozenMarkSql = `((${likeAny(FROZEN_MARK_TERMS)})
    OR ((${likeAny(PROCESSED_MARK_TERMS)}) AND NOT (${likeAny(FRESH_GUARD_TERMS)})))`;
  // For the counts: 1 on a frozen-marked row of a fresh category. The mark moves
  // no other row (mapping.FRESH_TO_FROZEN), and its 41 name tests on every
  // current offer took most of the time a count needed.
  const freshCategories = providerCategoriesFor(Object.keys(FRESH_TO_FROZEN)).flatMap((g) => g.categories);
  const movedToFrozenSql = `(CASE WHEN LOWER(${categorySql}) IN (${freshCategories.map((c) => `'${c}'`).join(',')})
    AND ${frozenMarkSql} THEN 1 ELSE 0 END)`;
  // SQL twin of browse/api.js dedupeRows. Brand counts, family counts and
  // paged brand cards must describe the same real-world deals. The identity is
  // strongest; identity-less OCR rows use the canonical displayed name/image.
  const dealColumn = `(CASE WHEN o.identity IS NOT NULL THEN
      'i:' || ifnull(o.store,'') || ':' || o.identity || ':' || printf('%.15g', o.price)
    ELSE 'f:' || ifnull(o.store,'') || ':' || printf('%.15g', o.price) || ':' ||
      coalesce(nullif(${CANON_NAME_SQL},''), nullif(${canonicalNameAr},''),
               nullif(o.image_url,''), o.id)
    END) AS deal`;

  return {
    // Live-offer counts per (source, provider category) — the market floor's
    // department/aisle tiles fold these through the canonical mapping in JS
    // (read-time canonicalization: mapping fixes apply retroactively).
    // The extra frozen_marked split lets the read-time fresh->frozen
    // refinement (mapping.FRESH_TO_FROZEN) fold counts onto the right aisle.
    async categoryCounts(currentOn) {
      const { results } = await db
        .prepare(
          `${offersWith([shelfColumn, markNamesColumn], [])}
           SELECT ${sourceSql} AS source, ${categorySql} AS category,
                  ${movedToFrozenSql} AS frozen_marked,
                  COUNT(*) AS n
             FROM offer o
            GROUP BY 1, 2, 3`,
        )
        .bind(currentOn)
        .all();
      return results || [];
    },

    // The universal Browse listing.
    //   include:       [{ source, categories: [...] }] — canonical-aisle
    //                  prefilter (from mapping.providerCategoriesFor)
    //   excludeMapped: [{ source, categories: [...] }] — the `other` aisle
    //                  ("everything this source does NOT map, incl. null")
    //   store, hasDrop, maxValidTo — additional narrows
    // Live-offer counts per canonical brand (the Brands entry point).
    async brandCounts(currentOn) {
      const { results } = await db
        .prepare(
          `${offersWith([`${brandsSql} AS brands`, dealColumn], [])}
           SELECT json_extract(b.value, '$.id') AS brand_slug, COUNT(DISTINCT o.deal) AS n,
                  COUNT(DISTINCT o.store) AS stores
             FROM offer o JOIN json_each(o.brands) b
            WHERE json_extract(b.value, '$.id') IS NOT NULL
            GROUP BY 1 ORDER BY n DESC`,
        )
        .bind(currentOn)
        .all();
      return results || [];
    },

    // One brand's live offers per (source, category, frozen_marked) — the
    // brand page's product-families facet folds these through the canonical
    // mapping exactly like categoryCounts.
    async brandFacets(brandSlug, currentOn) {
      const { results } = await db
        .prepare(
          `${offersWith([shelfColumn, markNamesColumn, dealColumn], [soldUnderSql])}
           SELECT ${sourceSql} AS source, ${categorySql} AS category,
                  ${movedToFrozenSql} AS frozen_marked, COUNT(*) AS n
             FROM (SELECT *, ROW_NUMBER() OVER (
                     PARTITION BY deal ORDER BY valid_to DESC, id ASC
                   ) AS deal_rank FROM offer) o
            WHERE o.deal_rank = 1
            GROUP BY 1, 2, 3`,
        )
        .bind(currentOn, brandSlug)
        .all();
      return results || [];
    },

    async list({
      include = null,
      excludeMapped = null,
      store = '',
      brand = '',
      hasDrop = false,
      maxValidTo = null,
      sort = 'discount',
      limit = 60,
      offset = 0,
      currentOn,
    }) {
      const where = [];
      const binds = [currentOn];
      if (store) {
        where.push('o.store = ?');
        binds.push(store);
      }
      if (brand) {
        where.push(soldUnderSql);
        binds.push(brand);
      }
      if (hasDrop) where.push('o.old_price IS NOT NULL AND o.old_price > o.price');
      if (maxValidTo) {
        where.push('o.valid_to <= ?');
        binds.push(maxValidTo);
      }
      const shelves = [];
      // Category lists are written into the statement, not bound. They are
      // OUR constants (browse/mapping.js slugs and taxonomy aisle ids), never
      // request input, and D1 refuses a statement with more than 100 bound
      // parameters: the `other` aisle excludes every mapped category of every
      // source (96 + 74), so the More department answered 500 from the day the
      // saved-classification source was added (2026-10-23; found 2026-11-15).
      const inList = (categories) => categories.map((c) => `'${String(c).replace(/'/g, "''")}'`).join(',');
      if (include) {
        if (!include.length) return []; // no source feeds these aisles
        // A group's optional `frozen` mode ('exclude' | 'only') applies the
        // fresh->frozen name refinement inside SQL, so pagination and counts
        // stay exact (browse/api.js categoryFilter builds the groups).
        const parts = include.map(({ source, categories, frozen }) => {
          binds.push(source);
          let p = `(${sourceSql} = ? AND ${categorySql} IN (${inList(categories)})`;
          if (frozen === 'exclude') p += ` AND NOT ${frozenMarkSql}`;
          else if (frozen === 'only') p += ` AND ${frozenMarkSql}`;
          return `${p})`;
        });
        shelves.push(`(${parts.join(' OR ')})`);
      }
      if (excludeMapped) {
        for (const { source, categories } of excludeMapped) {
          binds.push(source);
          shelves.push(
            `(${sourceSql} != ? OR ${categorySql} IS NULL OR ${categorySql} NOT IN (${inList(categories)}))`,
          );
        }
      }
      // The id settles equal deals, so a page never repeats or skips one.
      const order = `${SORTS[sort] || SORTS.discount}, o.id ASC`;
      // Brand listings dedupe BEFORE LIMIT/OFFSET. The previous API-level
      // dedupe ran after pagination, so a page requesting 24 cards could
      // return 22 and the next offset skipped real products. Other Browse
      // routes keep their established population; this fixes the brand surface
      // without widening the change.
      const matching = `FROM offer o${shelves.length ? ` WHERE ${shelves.join(' AND ')}` : ''}`;
      const from = brand
        ? `FROM (SELECT o.*, ROW_NUMBER() OVER (
                          PARTITION BY o.deal ORDER BY o.valid_to DESC, ${order}
                        ) AS deal_rank ${matching}) o
            WHERE o.deal_rank = 1`
        : matching;
      const columns = [
        shelves.length ? shelfColumn : 'NULL AS shelf',
        shelves.some((s) => s.includes('mark_names')) ? markNamesColumn : 'NULL AS mark_names',
        brand ? dealColumn : 'NULL AS deal',
      ];
      // The page is picked first; only its rows get a card's columns.
      const sql = `${offersWith(columns, where)}, page AS MATERIALIZED (
          SELECT o.id ${from} ORDER BY ${order} LIMIT ? OFFSET ?
        )
        SELECT ${cardColumns}
          FROM page CROSS JOIN offers o ON o.id = page.id
          ${ENRICH_JOIN}
          LEFT JOIN price_identities pi ON pi.id = o.identity
         ORDER BY ${order}`;
      binds.push(Math.max(1, Math.min(Number(limit) || 60, 120)));
      binds.push(Math.max(0, Math.min(Number(offset) || 0, 5000)));
      const { results } = await db.prepare(sql).bind(...binds).all();
      return results || [];
    },

    // Every current offer WITH a price identity — the Exceptional Deals /
    // history-rail candidate pool (qualification requires history signals, so
    // identity-less offers can never qualify and are prefiltered out here).
    async candidates(currentOn) {
      const sql = `SELECT ${cardColumns} FROM offers o
        ${ENRICH_JOIN}
        JOIN price_identities pi ON pi.id = o.identity
        WHERE o.valid_to >= ? AND o.identity IS NOT NULL
          AND o.brochure_id IS NOT NULL AND o.page_index IS NOT NULL
        LIMIT 10000`;
      const { results } = await db.prepare(sql).bind(currentOn).all();
      return results || [];
    },
  };
}
