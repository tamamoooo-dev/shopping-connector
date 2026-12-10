# Price Alert (v5)

The single source of truth for price alerts. It replaces PRICE-WATCH.md (Value
Watch v4 and the July product-anchored design), which is kept as history only.
The audit behind this design is `Desktop/claude/PRICE-ALERT-AUDIT-2026-12-07.md`.

Last validated: 2026-12-08

## 1. The promise

The owner picks one product they buy. The engine then keeps one question
answered: **"where is this product cheapest per kilo, litre or piece right now,
and is that at or below my target?"** When the answer becomes yes, the owner is
told once, and the alert shows whether the deal is still on.

- **This product:** the same brand, line, type and variant, in any size and any
  pack (one can, 4 cans, 12 cans; 800 g or 1 kg), at any store, online or in
  this week's flyers. Brand, each variant the name states and size are ticks
  the owner can change (§3.1).
- **Value first (owner, 2026-12-08):** "1000 g for 30 is better than 800 g at
  28". 1 kg at 30.00 (30.00 a kilo) beats 800 g at 28.00 (35.00 a kilo);
  12 × 1 L at 50.00 (4.17 a litre) beats 1 L at 5.00.
- **Never a false alert:**
  - a wrong product never alerts; with the size ticked, neither does another
    size;
  - a price the engine cannot tie to a size never alerts;
  - an assortment price ("full fat / low fat / skimmed") is never a match.
- **Never a lost deal in silence:** a listing that might be the product and
  would be a deal is shown to the owner as a **question** ("Is this your
  product? 12 × 1 L for 47.99 at Carrefour = 4.00 a litre"). It is never quietly
  parked.

## 2. Words

| Word | Meaning |
|---|---|
| **watch** | one product + one target per kilo, litre or piece, owned by one profile |
| **listing** | one thing a store sells: an online product page, a flyer offer, a Mini mart offer, or a browser-check row |
| **listing key** | the listing's stable identity (§5.1); verdicts are kept by it |
| **item** | one unit of the product (one 1 L carton, one 80 g can, one roll) |
| **basis** | what every price is compared per: 1 kg (sizes in grams), 1 L (millilitres) or 1 piece |
| **value** | price per basis, in SAR (a watch made before 2026-12-08 and not moved yet: per item of its size) |
| **ticks** | what must match: the brand, each variant the name states, the size (§3.1) |
| **deal** | a matched listing whose value is at or below the target |
| **question** | a listing the engine is unsure about that would be a deal if it is the product |
| **round** | the 07:00 / 19:00 Riyadh check of every watch |

## 3. What a watch is

- **Product:** taken from the listing the owner picked. Stored as
  `product_json` and fixed for the life of the watch:
  - names (Arabic, English), brand `{id, ar, en}`;
  - the item size `{value, unit}` and the pack it was sold in;
  - the **basis** `{value, unit}`: 1000 g, 1000 ml or 1 pcs (`quantity.js
    basisOf`);
  - the **ticks** `match: {brand, size, open}` (§3.1);
  - barcodes, the store and listing id it came from, link, image;
  - what the owner typed (`typed`, ≤80 characters), and up to 4 search
    phrases.
- **Target:** SAR **per basis** (`target_each`): per kilo, litre or piece. The
  dialog shows it both ways ("4.17 a litre = 50.00 for 12 × 1 L") and refuses a
  target at or above today's value (§7.4).
- **Status:** `active` or `paused`. A paused watch is skipped by rounds and
  keeps everything.
- **Search extra (optional):** an extra phrase that only widens the search and
  never changes the product.
- **Limits:** 24 per profile, 90 in total (unchanged).
- **No readable size:** a product whose size cannot be read is refused ("its
  price per kg, litre or piece cannot be compared").
- **Duplicates:** creating a watch for a product the profile already watches
  (same anchor listing, or same brand + item size + an agreement match, §5.3)
  is refused. The dialog offers "change its target" instead.

### 3.1 Ticks (owner, 2026-12-08)
"Nadec Full Fat Milk 1 L: Nadec is the brand and we should look for it, then a
tick if it does not matter; full fat … then a tick if it does not matter; then
the size; the value should be our priority."

| Tick | Default | Ticked | Unticked |
|---|---|---|---|
| **Brand** (named, or "same brand" when the product has none) | ✓ | the listing must be the watched brand | any brand: the search drops the brand, the judge is told "Brand: any" |
| **Each variant the name states**: fat (full fat / low fat / skimmed), freshness (fresh / long-life), medium (oil / water or brine), oil (sunflower / olive / corn / soy) | ✓ | that value only | that group is open: no conflict on it, the judge is told any value is fine |
| **Size** | ☐ | the item size only (±6%), as before 2026-12-08 | any size of the same measure, compared per kilo, litre or piece |

- Only the groups the name states get a tick. A name that states one value of a
  group (full fat) states it; one naming two (full fat / low fat) states none.
- Grams never compare with litres, whatever the ticks.
- **Changing ticks** (`PATCH … {match}`): new search phrases, a fresh start (the
  next index pass seeds, §7.4, so nothing already there alerts), and when the
  brand or a variant changed, the judge's answers are asked again. The owner's
  own answers stay.
- With every default tick the watched size's judge prompt is byte for byte the
  benchmarked one (`identity.js judgeSystemFor`). The judge for other sizes
  gets the very same request (§5.2 rung 10b).
- A watch without a basis (made before 2026-12-08 and not moved yet) shows the
  size ticked and locked; `PATCH {match}` answers 409.

## 4. Where listings come from

| Source | How | When | Cost |
|---|---|---|---|
| Online stores: Panda, Tamimi, Danube, Ninja, Amazon, Noon, **HungerStation** | the connector's search, ≤4 phrases, 50 results each, wide | index pass + each round | ≤28 connector calls a watch |
| **Lulu** online | not called: Lulu blocks Workers (403). Shown as "blocked" and never worked around | — | 0 |
| **Flyers** (D4D, VIVA PC flyers, all `source_type = 'images'`) | `offerStore.search` with the same phrases, current offers only; an offer counts only after Vision has read it (`offer.enriched`) | index pass, each round, and the **flyer pass** (§8.2) | D1 only |
| **Mini marts** (Snapchat shop offers) | live `minimart_offers`, filtered in memory by the phrases' words | index pass, each round | 1 D1 read |
| **Browser checks** (Lulu, Carrefour, **www.noon.com**) | the owner's Chrome, only when the owner asks: the app's Check now through the relay extension, or the skill `browser-price-check` → `POST /price-alerts/observe` (`/watches/observe` forwards). noon.com (added 2026-12-10) is Noon's marketplace, which refuses servers; the online "Noon" above is Noon Minutes. Its rows are `br:noon:<sku>`, apart from the online `on:noon:…` rows | on request only | 0 |

A store answers `ok`, `partial`, `failed` or `blocked`. Only an `ok` answer can
tell that a listing is gone.

## 5. Identity: is this listing the product?

### 5.1 The listing key
A verdict belongs to the **listing key**, not the shop's id, so flyer re-renders,
site moves and duplicate flyer tiles reuse one verdict:

- **Online:** `on:<store>:<barcode>` when the listing has a barcode, else
  `on:<store>:<shop id>`.
- **Flyer:** `fl:<store>:<normalized name>:<item size>x<pack>:<price>`. The
  price is part of the key, so another price is a new listing; the verdict
  carries over by name (rung 9).
- **Mini mart:** `mm:<shop>:<normalized name>:<size>:<price>`.
- **Browser:** `br:<store>:<shop id>`.

### 5.2 The ladder (first rung that answers wins)
1. **Owner:** the owner said "this is it" or "not this". Final, and carried to
   every listing with the same key, or the same store + normalized name +
   item size.
2. **Anchor:** the listing the watch was created from → match.
3. **Other product:** the listing shares no product word with the reference
   (UNO card game vs kitchen towel, Arduino UNO board) → reject. This rung runs
   **before** the assortment hold, so junk never becomes a question.
4. **Size:** an item of another measure (litres against kilos) → reject. With
   the size ticked, an item size more than 6% off → reject (80 g vs 185 g).
   Another size with the size unticked goes on down the ladder (rung 8b).
5. **Barcode:** shares a barcode with the reference, the anchor or an
   owner-confirmed listing → match. A barcode only ever proves; it never
   disproves.
6. **Conflict:** a stated attribute differs: brand, bundle, fat, freshness,
   dairy, medium, oil, use (paper and wipes: kitchen, toilet, facial, table,
   wet), flavour → reject. An unticked brand or variant group is skipped (§3.1).
   - **A reference with no brand the engine can read** (Nature Land on Amazon,
     "زبدة الفول السوداني من ناتشر لاند"): a listing naming a brand the lexicon
     knows that the reference does not name, in any spelling one letter apart
     (جودي / قودي), → reject (other brand). Dry run 2026-12-08: the judge called
     Goody, Maggi and Rana "the same brand" as Nature Land. A reference whose
     store names a brand the lexicon does not know (بيرين, الترادو) is left to
     the judge: the rule would split barcode twins (6 of 1,060). A listing that states two values of a group (a flyer
   naming kitchen AND toilet rolls) is no conflict. Use words count bare only:
   "للمطبخ" (for the kitchen) describes where a product is used, not what it
   is. Measured 2026-12-08 on the 2,280 live listings: 53 tissue listings
   rejected, 45 of them already rejected by the judge, 0 matches vetoed.
7. **Assortment:** a "/", "or", "assorted" or "selected" price of the same brand
   and type → **unsure** (never a match).
8. **Same title, agreement (deterministic).** Same title: the listing's name
   apart from its size is the reference's, at the item size of the reference
   (or any size, size unticked), in one plain pack → match. Agreement: match
   only when all hold:
   - same resolved brand id (never with the brand unticked);
   - the same item size, or any size of the same measure when unticked;
   - every attribute group the reference states is stated equally by the listing;
   - the listing's remaining words are all words of the reference, after
     dropping the brand, sizes, pack words and stop words, and folding
     synonyms (منزوع/خالي الدسم = skimmed).

   It ships only with 0 false matches on the benchmark.

   **8b. Another size (2026-12-08):** a listing of another item size that no rung
   above matched (the size unticked):
   - naming none of the product's words beyond the brand → reject (other
     product: Goody mayonnaise on a Goody tuna watch);
   - the rest go to **the judge for other sizes** (rung 10b), the brand ticked
     or not. Without it (a store with no judge queue, as in some tests) the
     brand ticked refuses another title ("other size, another title") and any
     brand asks rung 10's judge, as before 10b.
9. **Kept verdict:** the same listing key, or the same store + normalized name +
   size, was decided before → reuse it.
10. **Judge (the watched size):** `ministral-14b-2512`, two votes, batches of
    20, at most 60 listings per sweep.
    - two yeses → match;
    - two noes → reject;
    - anything else → **unsure**, and unsure is kept: it is never asked again.
    - A "yes" holds for a size only it read when that is the watched size;
      with any brand, for any size of the same measure (`judgeSizeOk`).

    **10b. Judge for other sizes (2026-12-08): Claude Opus 5.5 at effort high,
    on the owner's PC** (`pcJudge.js PC_JUDGE`), through the Agent SDK on his
    Claude plan: no API key and no bill per call. The owner asked for "Claude
    through sdk or qwen in cloudflare"; Qwen on Workers AI was built and
    measured first, then dropped (owner: "qwen cost real money … i have claude
    subscription"; Opus "medium / high then pick one").
    - It is asked word for word what rung 10 asks (the prompt says size and
      pack count are checked by code). Two votes, batches of 20, the second
      vote over the lanes reversed (`votePlan`), the two votes combined as
      rung 10 combines them (`combineVotes`): a yes needs both; a listing that
      got only one vote stays waiting and is filed again.
    - It answers **between sweeps** (§8.4): a sweep files the listings in the
      queue and leaves them **waiting** (no verdict, never shown as a deal,
      never alerting); the PC's answer decides them and the next minute's
      flyer pass alerts if one is a deal. Without the PC nothing is guessed:
      the listings wait.
    - A "yes" holds for any size of the same measure the store itself states,
      except **another form**: a title saying slices or sandwich (شرائح,
      ساندوتش, …) that the watched name does not say stops at unsure
      (`otherForm`), so the owner decides. A pack sibling (the same shop item
      sold as a pack) takes its single's verdict.
    - Measured on the live watches' other sizes (§15): 0 wrong yeses at both
      efforts (Qwen 0, `ministral-14b` 2 false deals: other brands called "the
      same"). A prompt telling the judge any size is the same product was
      dropped: one vote of Qwen then called six cheap jars of another brand the
      watched peanut butter.

Rules carried from v4: pack count is never identity; size per item is identity
only with the size ticked (2026-12-08); an assortment is never a match; an unsure never becomes a yes by re-asking;
a conflict rule ships only with 0 vetoes on the benchmark's true listings and
twin pairs. The alert pool stays inside the Shopping Summary pool: the same
`matching.js` normalization and size parsing (mirrored by `match.js` in the app).

## 6. Price per kilo, litre or piece (value)

- **Quantity:** item size and pack count are read once, by one parser
  (`priceAlert/quantity.js`), from the size field and the title together.
  - "12x1L", "1 لتر × 12", "4's", "6+2", "عبوة من قطعتين" and "2 × (4x1L)" are
    all read; nested packs multiply.
  - A pack in the title that contradicts the pack in the size field →
    **refused**.
  - **A box of capsules, pods, tea bags or sachets is ONE item of its whole
    weight** (2026-12-10): "10 كبسولات، 57 جم", "(52جم) 10 كبسولات",
    "كبسولات … 10×53جرام", "100 كيس 200 جم" in a tea title. The count is what
    the box holds when the weight is too much for one capsule (over 20 g; tea
    bag 10 g; sachet 50 g) but fits W ÷ N (1 g up to that). Neither the text,
    a piece word nor the judge's count multiplies it. A count of pieces or
    packs ("53 جرام، 12 قطعة", "عبوة من 3") is still boxes; "12 × 1 L" and
    "6 × 185 g" name no capsule. Live before the fix: ten-capsule boxes valued
    at 61–69 a kg instead of 614–691, two false alerts.
- **Value** = `purchase price ÷ items × basis ÷ item size`: 800 g at 28.00 is
  28.00 × 1000/800 = 35.00 a kilo; 2 × 400 g at 26.00 is 32.50 a kilo. Every
  size is compared the same way, so no size is scaled to another. A listing of
  another measure has no value.
- A watch not moved yet (no basis) keeps the old rule: `purchase price ÷
  items`, scaled to the reference item size within 6%
  (`eachPrice = unitPrice × reference/pack`, never `price/pack` on another
  size).
- Carried rows (a browser check, a store that failed this round) are revalued
  per basis from their own price, pack and item size.
- **Refuse rather than guess:** no size, or no pack where the price shows one
  (§6.1), → no value. The listing is shown with "size not readable" and can
  never alert.

### 6.1 Plausibility guard (new)
The baseline is the median value of this watch's matched listings **of the same
item size**, the reference's own value included for its own size. Small packs
cost more per litre (Nadec 125 ml at 10 a litre against 12 × 1 L at 4.17), so a
1 L deal is never "too low" next to cartons of 125 ml.

- **Too high:** a value more than 1.8× the baseline means a missed pack
  ("Nadec Milk 1L" at 63.99 is a 12-pack). It is refused ("price doesn't fit
  the size").
- **Too low:** a value under 0.55× the baseline is never an alert. If it is under
  the target, it becomes a **question** ("check the picture"). Example: a flyer
  that read "2 × (4x1L)" for 15.99. Once the owner says yes, the value stands
  and alerts like any other.
- **The owner's target bounds "too low" both ways:**
  - a value within 15% under the target (≥ 0.85× target) is never too low: it is
    what the owner asked for. Uno, 2026-12-08: target 1.25 a roll, median 2.63,
    so every deal at the target was "too low" and could never alert;
  - a value under a quarter of the target is always too low and never asked
    about: it is another product or a misread count (Tamimi table napkins at
    0.05 "a piece" on a kitchen-roll watch).
- Fewer than 3 values → the median is not applied; the quarter-of-target line is.

## 7. When the owner hears

### 7.1 The deal now
**Best** = the lowest value among matched listings that:
- have a value;
- are in stock, or of unknown stock;
- are current: seen in the last sweep of their source, or within 2 missed rounds
  when their store failed.

### 7.2 Alerts
- **target:** the best value reaches the target (≤ target + 0.005). One per
  **episode**, where an episode is a stretch in which the best stays at or below
  the target.
- **lower:** within an episode, the best falls at least 5% below the last
  alerted value. Each such drop gives one alert.
- **No repeats:** the alert id is `a_<watch>_e<episode>_<hash(deal key)>_<kind>`,
  inserted with `INSERT OR IGNORE`. A re-run round cannot alert twice. A
  "lower" id also carries its value (`_<value × 10000>`): a second drop on the
  same listing in one episode is an alert of its own (2026-12-08; one id per
  kind had dropped it, its push too).
- **Episode end:** for two rounds in a row no listing is at or below the target.
  The next dip starts a new episode and alerts again.

### 7.3 Ending
Each round re-checks the deal behind every open alert. When that listing is gone
or its value rose above the target, the alert is marked **ended** with the time.
The tab shows "ended" instead of pretending the deal is still on.

Added 2026-12-08, after the owner opened alerts and found other prices:
- A "close" alert ends when its value rises above the owner's close line
  (target × (1 + close %)). It used to wait for its listing to go.
- A newer alert on the same listing ends the older one: one card per listing,
  so one price per link.
- A live alert's card shows the price its listing has today (`now`, §13),
  not the one it was raised at. Within the target the price may move without
  a new alert; the card follows it.

### 7.4 Creation never alerts on itself
- The dialog suggests a target 10% under today's value (per kilo, litre or
  piece) and refuses a target at or above it.
- If the first index pass still finds a deal at or below the target, the
  episode is **seeded** without an alert: the card says "already at your target
  at X".

### 7.5 Questions
An unsure listing, or a too-low value (§6.1), whose value is at or below the
target becomes a question. Each listing key is asked once.

- **An unsure listing must name the watched brand itself** (its brand field or
  its title, any spelling the lexicon knows) when the product has a brand. The
  judge guessed "same brand" for Amazon titles that name none; the owner could
  only guess too. The first live questions (2026-12-07) were 6 noise in 10.
- **Never under a quarter of the target** (§6.1).
- **Yes** → the listing becomes a match; if it is the best deal, the normal
  target alert follows, even for a value too low to trust.
- **No** → the listing is rejected.
- **An open question ends on its own** once it no longer applies: the listing is
  gone (an `ok` store missed it twice) or forgotten, settled by a rule or by the
  owner on the listings screen, out of stock, above the target, or no longer
  worth asking under the rules above. A store that failed keeps it open. It is
  never asked again.

Questions are listed first on the card and counted on the badge. Every other
unsure listing stays in "Not decided" and is never pushed.

### 7.6 How the owner is told
1. **The badge on the Alerts tab:** new alerts + open questions. It is refreshed
   at app start, on every visit and every 5 minutes while the app is open.
2. **The tab:** alerts first (unseen marked), then questions, then watches.
   Viewing marks only this profile's alerts seen.
3. **Web Push, opt-in:** "Tell me on this device" on the Alerts tab.
   - It registers a minimal service worker (push and notification click only,
     no caching) and stores the subscription for the profile.
   - A new alert or question sends one push without a payload. The service
     worker fetches the profile's newest alert or question and shows it.
   - It needs the `VAPID_PRIVATE_KEY` secret. Without the secret the button is
     hidden and nothing else changes.
   - ntfy stays off.
4. **One profile on several devices:** "Link another device".
   - Device A shows a 6-character code, valid for 10 minutes, single use.
   - Device B enters it and adopts A's profile. B's own watches move with it,
     after B confirms.
   - Profiles stay isolated: only the holder of the code can join.

## 8. Schedules

### 8.1 Rounds and index passes
- **Rounds:** at 07:00 and 19:00 Asia/Riyadh, one durable row per (watch, slot)
  in `price_alert_runs`.
  - The minute tick claims at most 3 due runs, each under a 5-minute lease, and
    runs each in a SELF child.
  - A run with a failed store retries a minute later. After 15 attempts it
    completes with the stores that answered.
- **Index pass:** at creation (the next minute tick), after a target or extra
  phrase changes, weekly, and on "check now" (at most once per 10 minutes).
  - Claimed under a lease, at most 2 per tick.
  - A failed pass is due again in 5 minutes, at most 8 times.

### 8.2 The flyer pass (new: flyer deals in minutes, not hours)
Every minute tick does the following:
1. Read the offers Vision has served since the last watermark:
   `offer_enrichments.rowid > watermark`, at most 500 rows. This is a rowid range
   scan.
2. Score each served offer against every active watch in memory, using the
   phrases' words. Mark the watches with a likely candidate `flyer_due`.
3. Run a flyers-only sweep (D1 only, no store calls) for at most 3 due watches
   under a lease.

### 8.3 Leases and idempotency
Every scheduled job holds a D1 lease (`lease_until`). Its writes are idempotent:
- listings are upserted by key;
- alerts use `INSERT OR IGNORE`;
- a round row is unique per (watch, slot).

Every network call has a timeout: store search 20 s, judge 45 s.

### 8.4 The judge for other sizes on the owner's PC (2026-12-08)
The PC asks; the engine never calls the PC (the Vision reader's pull model).

- **Filing.** A sweep files the other sizes no rung settles, not kept and not
  filed already, in **sets** (`price_alert_judge_sets`): at most 60 store
  products a set, a shop item and its packs together, possible deals (value
  ≤ 1.25 × target) first. Each set holds its ≤6 requests, built by the engine
  (`judgeSets`), and the product's fingerprint (`productHash`). A queue that
  fails leaves the listings waiting, noted on the sweep, and the next sweep
  files them; the sweep itself never fails for it.
- **Asking.** `GET /price-alerts/judge/queue?sets=2` (ingest secret) leases
  sets for 15 minutes and returns `{account, model, effort, waiting, sets:
  [{id, requests: [{system, user}]}]}`. The call is the PC's heartbeat
  (`judge_pc_seen`, shown on ops). With the readers' ops switch on Off it hands
  out nothing.
- **Answering.** `POST /price-alerts/judge/answers {id, replies}`, one reply a
  request (null for one that failed). The engine:
  - drops the set if the watch is gone, paused or its product changed (ticks,
    brand);
  - decides each listing (`decideSet`) and writes only listings still
    `waiting`: an owner's answer or a rule that came first stays;
  - deletes the set and marks the watch flyer-due, so the next minute's flyer
    pass (D1 only) re-decides the watch and alerts on a deal;
  - puts the set back in the queue when no reply decided anything.
- **Racing.** A sweep that writes `waiting` over a listing the judge decided
  meanwhile keeps the judge's verdict (the upsert's guard).
- **Giving up.** A set leased 3 times without an answer, or 3 days old, is
  dropped; the next sweep files its listings again.
- **The index pass and the seed.** Waiting listings leave an index pass
  incomplete, so it is due again in 5 minutes, at most 8 times (§8.1), and the
  seed (§7.4) holds until the PC has answered. A PC that stays away longer
  lets the passes run out: the seed clears, and a later answer on a listing
  that was there at creation can alert. So the PC task is installed before
  anything starts index passes for other sizes (the 2026-12-08 data
  migration).
- **The PC.** Task `\SuperSearch\PriceAlertJudge` every minute (one at a time,
  ≤60 minutes) runs `pc-reader/judge.mjs`: 2 sets a call, 3 requests at a
  time, 2 tries a request, until the queue is empty or 50 minutes pass. It
  uses the account the readers' ops switch picks (Claude 60 or Claude 50;
  never moving to the other one by itself), stops at the plan's limit (the
  readers' shared `logs/accounts.json`) and when the switch moves. Log:
  `pc-reader/logs/judge.log`.
- **On the ops page** (2026-12-08, owner: "show the judge status on the ops
  page"). The ops console's Vision tab has a "Price alert judge" card under
  the Claude switch (`GET /__ops/api/judge`, read with the tab every 30 s):
  the queue (sets, listings, the oldest, sets being judged now), when the PC
  last asked, the switch, a "Claude limit" state when the PC readers report
  one (the judge stops asking then, so it would otherwise read "PC off"),
  what the judge decided today and on the last day before it (the Riyadh
  day: sets, same product / unsure / not it, sets sent back or dropped) and
  its last answer. The numbers live in `price_alert_meta.judge_tally`, one
  small row written per answered set (`pcJudge.js judgeStatus`); they count
  from the 2026-12-08 ops deploy.

## 9. Budgets (HANDOFF §8 redone)

**Per watch, per sweep:**

| Item | Count |
|---|---|
| Store calls | 7 stores × ≤4 phrases = ≤28 connector subrequests |
| Flyer searches | ≤4 D1 searches |
| Mini marts | 1 D1 read |
| Index / state writes | ≤12 D1 statements (100 rows each) |
| Judge | ≤3 batches × 2 votes = ≤6 Mistral requests, only for new keys |
| Judge for other sizes | no AI call in the Worker: new keys of another size are filed for the PC (1 D1 read + 1 write) |

**Round:**
- 90 watches × 2 rounds = 180 runs a day, each a SELF child with ≤45
  subrequests (the 10,000 cap is far away).
- At 3 runs a minute, a full round of 90 watches finishes in 30 minutes. Today, 5
  watches finish in 2 minutes.

**Judge:**
- Steady state is about 0–2 new keys a round per watch. That is ≤1 batch, 2
  requests.
- An index pass is ≤6 requests on `ministral14`, with `reserve: 2` so Vision
  keeps its share.
- Worst day (90 new watches): 540 requests, spread by the 2-per-tick index cap.
  That is about 45 minutes of a 30/min key.

**Judge for other sizes (the owner's PC, 2026-12-08):**
- Claude Opus 5.5 at effort high on the owner's Claude plan: no bill per
  call; it counts against the plan's limits, which the PC readers (Vision,
  Mini marts) share. A batch of 20 is ~2,900 tokens in and ~1,100 out,
  thinking included (measured).
- The first index after the 2026-12-08 migration: 765 other sizes on the 8
  live watches (319 on one) → 18 sets, 84 requests, about 6 minutes at 3 at
  a time; about $2.85 at API prices, once. Then only new listings of another
  size: a few requests a day.
- Latency: half the replies in 13 s, nine in ten within 18 s, the slowest
  25 s; a call gives up at 4 minutes and is tried once more.
- The Worker: 1 D1 read + 1 write a sweep to file; per set, one lease and one
  answer (a few D1 statements each).

**Flyer pass:**
- 1 rowid-range read + 1 read of active watches + ≤3 × 4 D1 searches a minute,
  only when Vision served something new.

**Tab:**
- `GET /price-alerts?profile=` returns watches, alerts and questions in one call:
  3 indexed reads, no listing rows.
- Listings load only when a card is opened, paged by 50.

## 10. Failure visibility
- **Each card:** a store line (Panda ✓, Tamimi ✓, Lulu blocked, Danube failed
  at 07:00) and "checked 07:02".
- **When the last round failed for a store:** the card says so plainly. "Waiting
  for prices" is shown only while indexing; the card refreshes itself every 15
  s while indexing.
- **Ops:** `GET /price-alerts/ops` (ingest secret) returns the last 20 runs
  (attempts, failed stores), the flyer watermark, judge errors, and the oldest
  due run.
- **Index result:** every sweep writes `state_json.last` `{at, mode, counts,
  stores, judge: {calls, errors}}`.

## 11. The tab (phone first, Arabic and English, right to left)

**Header:** "Price alerts", plus one line: "Checked every day at 7 am and 7 pm".

**Alerts:** the deals still on, newest first.
- Each row reads "{product} {value} a {kilo / litre / piece} at {store}" (one
  line), then "pays {price} for {pack} × {item size} · target {target}", at
  today's price (`now`). The item size comes from the listing (`item`), so an
  800 g deal on a 1 kg watch says so.
- Status: "still on (checked {time})".
- Actions: **Open the deal** (the listing's own link) and **Add to cart**.
- **Hide** removes the alert from the list only. It never deletes a watch.
- **Ended alerts** fold under "Ended alerts (N)", closed: "was {value} at
  {store} · {date}", with Hide only. Their link would open another price
  (2026-12-08: the old v4 alerts did exactly that).

**Questions:** "Is this your product?" with the picture, the store, the pack and
the value, and the buttons **Yes, it is** / **No**.

**Watches:** a compact two-line card.
- Line 1: the product name and item size.
- Line 2: the best value per kilo, litre or piece and its store, or "no price
  yet". Then the target and a state chip: deal (green), close (amber),
  watching (grey).
- **Open** shows:
  - the best 3 listings;
  - per-store status;
  - the target (editable inline, per kilo, litre or piece, with the equivalent
    for the product's own pack);
  - the ticks (§3.1), editable;
  - **Pause / Resume**, **Check now**, **What we compare** (all listings,
    grouped, paged) and **Delete** (asks first, says the alert history goes too).

**Language:** every string comes from i18n.
- Reasons are codes that the app translates.
- Numbers and dates use the app language. Dates are in Riyadh time.
- Mixed-language names are isolated with `<bdi>`.

**Device:** "Link another device" and "Tell me on this device" sit under the list.

**Start points:** the bell on search results, flyer cards in search, the flyer
viewer (with the offer as the anchor) and Browse. All open one dialog.

## 12. Data model (new tables, additive)

| Table | Holds |
|---|---|
| `price_alerts` | id (kept `w_…`), profile_id, created_at, updated_at, status, product_json, target_each, currency, search_extra, state_json, checked_at, index_state, index_due_at, lease_until, flyer_due_at, index_passes, legacy_json |
| `price_alert_listings` | (watch_id, listing_key) PK, store, source, listing_id, name, brand, size_text, link, image, barcodes, item_value, item_unit, pack, price, value, value_note, verdict, verdict_by, reason, reason_text, asked_at, first_seen_at, last_seen_at, missing_rounds, in_stock |
| `price_alert_events` | id (kept `a_…`), watch_id, profile_id, kind (target / lower / question), value, price, pack, item_label, target_each, store, source, name, link, image, listing_key, observed_at, seen, ended_at, status (NULL / `doubtful`), note |
| `price_alert_runs` | id, watch_id, slot_key UNIQUE with watch_id, status, attempts, next_attempt_at, lease_token, lease_until, result_json, timestamps |
| `price_alert_meta` | key → value: the flyer watermark; `judge_pc_seen` (the PC judge's last call); `judge_tally` (the judge's day in numbers and its last answer, for ops) |
| `price_alert_push` | profile_id, endpoint PK, keys_json, created_at, last_sent_at, failures |
| `price_alert_links` | code PK, profile_id, expires_at, used_at |
| `price_alert_judge_sets` (2026-12-08) | id PK, watch_id, product_hash, priority, keys (JSON), body (JSON: the requests and the members), created_at, lease_until, lease_token, tries: the judge for other sizes' queue (§8.4); migration `migrate-2026-12-08-price-alert-judge.sql`, additive, run **before** the Worker that uses it |

**Migration** (`migrate-2026-12-07-price-alert.sql`): it creates the tables, then
copies with `INSERT OR IGNORE`. Every old table stays as it was, so a rollback
to v4 finds its own data untouched.

- **Every `watches` row of the indexed_value track:**
  - id, profile_id, created_at and the product (from `reference_json`) are kept;
  - the target per item is `reference_json.targetValue`;
  - `legacy_json` keeps the old target_price and close_threshold;
  - the watch is due for a v5 index pass.
- **The owner's verdicts** (`watch_listings.verdict_by = 'user'`) are copied
  with the key `id:<store>:<listing_id>`. The ladder honours that key as the
  owner's answer.
- **Every alert** is copied with its id, seen flag and time.
- The alerts a v5 replay proved wrong are marked `status = 'doubtful'` with a
  note, by explicit id. They are kept and shown struck through.

## 13. API (engine, all profile-scoped)

| Method and path | Does |
|---|---|
| `GET /price-alerts?profile=` | watches + alerts + questions + unseen count; a live alert carries `now` = its listing's `{price, value, pack, item, inStock, checkedAt}` (`checkedAt`: the last time its source answered in full without missing it). A watch's `product` carries `basis`, `basisLabel` ("1 kg"), `match` (the ticks) and `variants` (the groups its name states); `best.item` and every event's `item` are the item size the listing sells |
| `POST /price-alerts/preview?profile=` | `{listing, provider, query?}` → the item, `basis`, `basisLabel`, `brand`, `match` (default ticks), `variants`, `todayEach` and `suggested` per basis |
| `POST /price-alerts?profile=` | create `{listing, provider, targetEach, searchExtra, match?}`; `targetEach` per basis |
| `PATCH /price-alerts?profile=&id=` | `{targetEach?, status?, searchExtra?, match?}`; new ticks → new phrases, fresh start, judge answers asked again (§3.1) |
| `DELETE /price-alerts?profile=&id=` | the watch, its listings, runs and events |
| `GET /price-alerts/listings?profile=&id=&group=&offset=` | paged listings |
| `POST /price-alerts/answer?profile=&id=` | `{key, answer: yes|no}` |
| `POST /price-alerts/seen?profile=` | `{ids}` or all; this profile only |
| `POST /price-alerts/hide?profile=&event=` | hides an alert row |
| `POST /price-alerts/check?profile=&id=` | due now, at most once per 10 min |
| `POST /price-alerts/push?profile=`, `DELETE /price-alerts/push?profile=` | Web Push subscription |
| `POST /price-alerts/link?profile=` → `{code}`; `POST /price-alerts/link/join` | link devices `{code, move}` |
| `POST /price-alerts/run`, `/price-alerts/index`, `GET /price-alerts/ops` | internal, ingest secret; ops carries `judge` = the ops card's status: `{model, effort, account, sets, listings, oldestAt, judging, pcSeenAt, pcOn, today, prev, last}` |
| `GET /price-alerts/judge/queue?sets=n`, `POST /price-alerts/judge/answers` | internal, ingest secret: the PC judge (§8.4) |

The old `/watches*` and `/alerts*` routes answer 410 ("Price alerts were
updated — reload the app"). The exception is `POST /watches/observe` (browser
checks), which now feeds v5.

## 14. Code (engine `src/priceAlert/`)

| File | Pure? | Does |
|---|---|---|
| `quantity.js` | pure | item size, pack, value, plausibility |
| `identity.js` | pure | reference, listing key, the ladder, the judge request and reply |
| `decide.js` | pure | best, episodes, alerts, ending, questions |
| `sources.js` | runtime | online stores, flyers, Mini marts |
| `sweep.js` | runtime | one sweep: gather → identify → value → decide → write; the judge (Mistral) and the filing of other sizes for the PC judge |
| `pcJudge.js` | both | the PC judge's model and effort (`PC_JUDGE`), its sets and votes (pure), the queue, the answers and the ops status with its daily tally (runtime) |
| `schedule.js` | runtime | rounds, index passes, flyer pass, leases |
| `store.js` | runtime | D1 + memory stores for the 7 tables |
| `push.js` | runtime | VAPID JWT, payload-free Web Push |
| `api.js` | runtime | the routes in §13 |

PC: `pc-reader/judge.mjs` (the loop), `judgeAsk.mjs` (one call through the Agent SDK), `install-judge-task.ps1` + `run-judge-hidden.vbs` (the task).

App: `src/priceAlerts.js` (the tab and the dialog). Every engine call is in
`src/brochure.js`. i18n keys use the `pa.` prefix.

## 15. Proof (must pass before any deploy)
- Unit tests for `quantity`, `identity` and `decide`, plus runtime tests with
  memory stores. All engine and app tests pass.
- Benchmark `benchmarks/price-alert-2026-12-07/`:
  - the 60 labelled online pairs plus labelled **flyer** cases;
  - **0 false, at least 58/60 found**;
  - `conflicts.mjs` 0/0.
- Replay of live data: every listing of the 5 production watches through v5
  vs the v4 verdicts and alerts. **No new false alert and no true deal lost.**
- **Per kilo, litre or piece (2026-12-08)**, report
  `benchmarks/price-alert-value-2026-12-08/REPORT.md`:
  - online benchmark r7: 60/60 found; the 43 listings it now matches that the
    old labels call "not" are all the same product in another size, matched by
    rules (none by the judge);
  - flyer cases as stored (f2) 0 false; as migrated (f3) 1 "false", the same
    Tenderina tuna in 80 g on the 185 g watch, not a deal; 15/15 values exact;
  - `conflicts.mjs`: 0 conflicts on the same product, 0 of 1,060 twin pairs;
  - replay of the 8 live watches under the new rules: 20 new other-size
    matches, all right, none a deal; no listing would alert on a judge yes.
- **Judge for other sizes (2026-12-08)**, same report: the live watches' other
  sizes that a rule cannot settle, 472 labelled by hand (51 the product, 411
  not, 10 unclear), two votes as the sweep asks:
  - `ministral-14b`: 20 found, 2 false deals (other brands "the same");
  - Qwen 3.8 27B (Workers AI): 39 found, 0 wrong (dropped: it costs money);
  - Claude Haiku 5.5: 47 found, 5 wrong, 1 a false deal;
  - Claude Opus 5.5: medium 28 found, high **30 found**, both **0 wrong**.
  It ships with Opus high and the prompt of rung 10 unchanged.
  Replay of the first index after the migration through the production path
  (`replay-other-sizes.mjs`: all 765 other sizes in `judgeSets`' sets, asked
  through the PC's own `judgeAsk.mjs`, decided by `decideSet`): 84 requests,
  0 failed; 28 matches, **0 wrong**, the 2 Tenderina 185 g deals among them;
  none of the 51 true listings rejected. 5 unsure listings at or under their
  targets would be asked once (§7.5), none the product. (Qwen's replay: 45
  matches, 4 wrong, all another form → the form rule.)
- **Migration** `migrate-2026-12-08-price-alert-value.mjs`: generated SQL,
  rehearsed twice on node:sqlite (the second run must change nothing); run
  only after the engine deploy, with no lease held, away from the rounds.
- End to end on staging at 375 px, Arabic and English: create, index, alert,
  open the deal, change the target, pause, delete. With screenshots.

## 16. Rollback
- `npx wrangler rollback <previous version>` brings v4 back. It reads its own
  untouched tables.
- Revert the app commit.
- Watches created under v5 exist only in `price_alerts`. List them in the
  hand-off if a rollback happens.
- **The PC judge (2026-12-08):** stop the task first (`Disable-ScheduledTask
  -TaskPath SuperSearch -TaskName PriceAlertJudge`), then roll the Worker
  back; `price_alert_judge_sets` can stay (an older Worker never reads it) or
  be dropped after the rollback. Listings left `waiting` by it are asked again
  by the older Worker's sweeps as before. The 2026-12-08 data migration has
  its own `--back` SQL, which runs **before** any rollback past it.
