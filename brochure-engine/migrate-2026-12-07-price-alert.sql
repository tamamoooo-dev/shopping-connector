-- Price Alert v5 (PRICE-ALERT.md §12). ADDITIVE: new tables, then copies.
-- Every old table (watches, watch_listings, alerts, watch_runs) is left
-- exactly as it was, so `wrangler rollback` to Value Watch v4 finds its own
-- data untouched. Re-runnable: CREATE … IF NOT EXISTS + INSERT OR IGNORE.
--
--   npx wrangler d1 execute brochure-engine --remote --file migrate-2026-12-07-price-alert.sql

CREATE TABLE IF NOT EXISTS price_alerts (
  id             TEXT PRIMARY KEY,           -- w_<random>, kept from v4
  profile_id     TEXT NOT NULL,              -- the isolation boundary
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',  -- active | paused
  product_json   TEXT NOT NULL,              -- the watched product (identity.js buildProduct)
  target_each    REAL NOT NULL,              -- SAR per item
  currency       TEXT NOT NULL DEFAULT 'SAR',
  close_pct      REAL,                       -- optional "tell me when within N%"
  search_extra   TEXT,                       -- optional extra search phrase
  state_json     TEXT,                       -- episode, deal, best, stores, last sweep
  checked_at     TEXT,
  index_state    TEXT NOT NULL DEFAULT 'due', -- due | running | ready | failed
  index_due_at   TEXT,
  index_passes   INTEGER NOT NULL DEFAULT 0,
  seed_pending   INTEGER NOT NULL DEFAULT 1, -- the next sweep seeds (never alerts on) a deal already there
  lease_until    TEXT,
  lease_token    TEXT,
  flyer_due_at   TEXT,                       -- a flyers-only sweep is due (new flyer offers)
  check_asked_at TEXT,                       -- last "check now" (at most one per 10 min)
  legacy_json    TEXT                        -- the v4 fields this row came from
);
CREATE INDEX IF NOT EXISTS ix_price_alerts_profile ON price_alerts(profile_id, created_at);
CREATE INDEX IF NOT EXISTS ix_price_alerts_index_due ON price_alerts(index_state, index_due_at);

CREATE TABLE IF NOT EXISTS price_alert_listings (
  watch_id       TEXT NOT NULL,
  listing_key    TEXT NOT NULL,              -- identity.js listingKey (§5.1)
  carry_key      TEXT,                       -- store|title|item size: rung 9's second key
  store          TEXT NOT NULL,
  source         TEXT NOT NULL,              -- online | flyer | minimart | browser
  listing_id     TEXT,                       -- the shop's latest id
  name           TEXT,
  brand          TEXT,
  size_text      TEXT,
  link           TEXT,
  image          TEXT,
  barcodes       TEXT,                       -- JSON array
  item_value     REAL,
  item_unit      TEXT,
  pack           INTEGER,
  price          REAL,                       -- the latest price paid
  value          REAL,                       -- per item; NULL = refused
  value_note     TEXT,                       -- why no value: no_size | pack_conflict | implausible_high | …
  verdict        TEXT NOT NULL,              -- match | reject | unsure | waiting
  verdict_by     TEXT,                       -- owner | anchor | rules | barcode | agree | judge
  reason         TEXT,                       -- a code the app translates
  reason_text    TEXT,                       -- the judge's / rule's own words (audit)
  asked_at       TEXT,                       -- a question was raised for it
  first_seen_at  TEXT,
  last_seen_at   TEXT,
  missing_rounds INTEGER NOT NULL DEFAULT 0,
  in_stock       INTEGER,
  PRIMARY KEY (watch_id, listing_key)
);
CREATE INDEX IF NOT EXISTS ix_price_alert_listings_verdict ON price_alert_listings(watch_id, verdict);
CREATE INDEX IF NOT EXISTS ix_price_alert_listings_carry ON price_alert_listings(watch_id, carry_key);

CREATE TABLE IF NOT EXISTS price_alert_events (
  id           TEXT PRIMARY KEY,             -- kept from v4 alerts; a_… / q_… for new ones
  watch_id     TEXT NOT NULL,
  profile_id   TEXT NOT NULL,
  kind         TEXT NOT NULL,                -- target | lower | close | question
  value        REAL,                         -- per item
  price        REAL,                         -- paid
  pack         INTEGER,
  item_label   TEXT,                         -- "1 L", "80 g"
  target_each  REAL,
  currency     TEXT NOT NULL DEFAULT 'SAR',
  store        TEXT,
  source       TEXT,
  name         TEXT,
  link         TEXT,
  image        TEXT,
  listing_key  TEXT,
  observed_at  TEXT NOT NULL,
  seen         INTEGER NOT NULL DEFAULT 0,
  hidden       INTEGER NOT NULL DEFAULT 0,
  ended_at     TEXT,
  answered_at  TEXT,                         -- questions: when the owner answered
  status       TEXT,                         -- NULL | doubtful (proved wrong by the v5 replay)
  note         TEXT
);
CREATE INDEX IF NOT EXISTS ix_price_alert_events_profile ON price_alert_events(profile_id, observed_at);
CREATE INDEX IF NOT EXISTS ix_price_alert_events_watch ON price_alert_events(watch_id, observed_at);

CREATE TABLE IF NOT EXISTS price_alert_runs (
  id              TEXT PRIMARY KEY,
  watch_id        TEXT NOT NULL,
  slot_key        TEXT NOT NULL,
  scheduled_at    TEXT NOT NULL,
  status          TEXT NOT NULL,             -- pending | running | retrying | completed | incomplete
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  lease_token     TEXT,
  lease_until     TEXT,
  last_error      TEXT,
  result_json     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  completed_at    TEXT,
  UNIQUE (watch_id, slot_key)
);
CREATE INDEX IF NOT EXISTS ix_price_alert_runs_due ON price_alert_runs(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS ix_price_alert_runs_slot ON price_alert_runs(slot_key);

CREATE TABLE IF NOT EXISTS price_alert_meta (
  key        TEXT PRIMARY KEY,               -- flyer_watermark | flyer_lease
  value      TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS price_alert_push (
  endpoint     TEXT PRIMARY KEY,
  profile_id   TEXT NOT NULL,
  keys_json    TEXT,
  created_at   TEXT NOT NULL,
  last_sent_at TEXT,
  failures     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_price_alert_push_profile ON price_alert_push(profile_id);

CREATE TABLE IF NOT EXISTS price_alert_links (
  code       TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at    TEXT
);

-- 1. Every Value Watch (v4 track `indexed_value`) with an owner. Product =
--    reference_json; target per item = its targetValue (else target_price ÷
--    pack). A paused v4 watch stays paused. Due for a v5 index pass now; the
--    first sweep SEEDS (no alert for what was already there: the owner was
--    told under v4).
INSERT OR IGNORE INTO price_alerts
  (id, profile_id, created_at, updated_at, status, product_json, target_each,
   currency, close_pct, search_extra, state_json, checked_at, index_state,
   index_due_at, index_passes, seed_pending, legacy_json)
SELECT w.id, w.profile_id, COALESCE(w.created_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
       strftime('%Y-%m-%dT%H:%M:%fZ','now'),
       CASE WHEN w.active = 1 THEN 'active' ELSE 'paused' END,
       w.reference_json,
       ROUND(COALESCE(json_extract(w.reference_json, '$.targetValue'),
                      w.target_price / MAX(1, COALESCE(json_extract(w.reference_json, '$.pack'), 1))), 4),
       COALESCE(w.currency, 'SAR'),
       w.close_threshold,
       w.custom_search_query,
       NULL, NULL, 'due', strftime('%Y-%m-%dT%H:%M:%fZ','now'), 0, 1,
       json_object('target_price', w.target_price, 'close_threshold', w.close_threshold,
                   'watch_track', w.watch_track, 'deal_json', w.deal_json,
                   'migrated_at', strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  FROM watches w
 WHERE w.watch_track = 'indexed_value' AND w.profile_id IS NOT NULL
   AND w.reference_json IS NOT NULL AND json_valid(w.reference_json);

-- 2. The owner's own verdicts, under the legacy key the ladder honours as the
--    owner's answer (identity.js legacyKey). There were 0 on 2026-12-07; the
--    statement is kept so a re-run carries any made since.
INSERT OR IGNORE INTO price_alert_listings
  (watch_id, listing_key, carry_key, store, source, listing_id, name, brand, size_text, link, image,
   barcodes, item_value, item_unit, pack, price, value, verdict, verdict_by, reason, reason_text,
   first_seen_at, last_seen_at, missing_rounds, in_stock)
SELECT l.watch_id, 'id:' || lower(l.store) || ':' || l.listing_id, NULL, l.store,
       CASE WHEN l.source = 'flyer' THEN 'flyer' WHEN l.source = 'browser' THEN 'browser' ELSE 'online' END,
       -- v4 kept barcode keys comma-joined; v5 keeps a JSON array.
       l.listing_id, l.name, l.brand, l.size_text, l.link, l.image,
       CASE WHEN l.barcodes IS NULL OR trim(l.barcodes) = '' THEN NULL
            ELSE '["' || replace(replace(trim(l.barcodes), ' ', ''), ',', '","') || '"]' END,
       l.item_value, l.item_unit, l.pack_count, l.last_price, l.last_value,
       l.verdict, 'owner', CASE WHEN l.verdict = 'match' THEN 'owner_yes' ELSE 'owner_no' END,
       l.verdict_reason, l.first_seen_at, l.last_seen_at, l.missing_rounds, l.in_stock
  FROM watch_listings l
  JOIN price_alerts p ON p.id = l.watch_id
 WHERE l.verdict_by = 'user' AND l.verdict IN ('match', 'reject');

-- 3. Every alert, with its id, seen flag and time.
INSERT OR IGNORE INTO price_alert_events
  (id, watch_id, profile_id, kind, value, price, pack, item_label, target_each, currency,
   store, source, name, link, image, listing_key, observed_at, seen, hidden, ended_at, status, note)
SELECT a.id, a.watch_id, p.profile_id,
       CASE WHEN a.alert_type IN ('target', 'lower', 'close') THEN a.alert_type ELSE 'target' END,
       -- v4 kept the value per item in `price` and the paid price in
       -- `purchase_price`; the target shown is the watch's per-item one.
       a.price, a.purchase_price, NULL, a.unit_label, p.target_each, COALESCE(a.currency, 'SAR'),
       a.store, a.source, a.name, a.link, NULL, NULL, a.observed_at, a.seen, 0,
       -- History before today is history: its deal is not claimed to be on.
       a.observed_at, NULL, 'v4'
  FROM alerts a
  JOIN price_alerts p ON p.id = a.watch_id;

-- 4. The three v4 alerts the 2026-12-07 audit proved wrong (another item
--    size: Saudia 125 ml on the 1 L milk watch; Tamimi 185 g tuna on the 80 g
--    watch, twice). Marked, never deleted; their `seen` flag is untouched.
UPDATE price_alert_events
   SET status = 'doubtful', note = 'v4 · checked 2026-12-07: another item size'
 WHERE id IN ('a_e014e790cc', 'a_wr_4932b9e772e3a5d2_target', 'a_wr_2b20045069dae8e2_target')
   AND status IS NULL;
