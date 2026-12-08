-- Price Alert: the judge for other sizes on the owner's PC (2026-12-08;
-- priceAlert/pcJudge.js, PRICE-ALERT.md §5.2 rung 10b).
--
-- ADDITIVE: one new table, nothing else read or changed. Run it BEFORE the
-- Worker that files sets is deployed (a sweep that cannot file leaves its
-- other sizes waiting and says so in its notes; it never fails):
--   npx wrangler d1 execute brochure-engine --remote --file migrate-2026-12-08-price-alert-judge.sql
-- Rollback (after the Worker is rolled back): DROP TABLE price_alert_judge_sets;

CREATE TABLE IF NOT EXISTS price_alert_judge_sets (
  id            TEXT PRIMARY KEY,
  watch_id      TEXT NOT NULL,
  product_hash  TEXT NOT NULL,              -- pcJudge.js productHash: a set for a product since changed is dropped
  priority      INTEGER NOT NULL,           -- 0 = holds a possible deal (≤ 1.25 × target), 1 = the rest
  keys          TEXT NOT NULL,              -- JSON array: every listing key the set decides
  body          TEXT NOT NULL,              -- JSON: { requests: [{ pass, keys, system, user }], members: [{ key, pack }] }
  created_at    TEXT NOT NULL,
  lease_until   TEXT,                       -- leased to the PC until then (15 min)
  lease_token   TEXT,
  tries         INTEGER NOT NULL DEFAULT 0  -- times leased; dropped after 3 unanswered
);
CREATE INDEX IF NOT EXISTS ix_price_alert_judge_sets_queue ON price_alert_judge_sets(priority, created_at);
CREATE INDEX IF NOT EXISTS ix_price_alert_judge_sets_watch ON price_alert_judge_sets(watch_id);
