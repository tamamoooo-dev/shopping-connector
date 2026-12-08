# Price Alert per kilo, litre or piece, with ticks (2026-12-08)

The owner: "1000 g for 30 is better than 800 at 28 … the value of the product,
not the size, is what matters", and ticks for what must match: the brand and
each variant the name states on by default, the size off. Design:
PRICE-ALERT.md §1, §3.1, §5.2 (rung 8b), §6, §6.1.

## What changed

- Every value and target is per basis: 1 kg (grams), 1 L (millilitres) or
  1 piece. Any size of the same measure is compared; grams never with litres.
- Ticks per watch (`product.match`): brand ✓, each stated variant ✓ (fat,
  freshness, medium, oil), size ☐.
- Another size matches by a rule (the same title apart from the size,
  agreement of brand and words, a barcode), by the owner, or by the judge for
  other sizes: Claude Opus 5.5 at effort high on the owner's PC, added the
  same day (below; Qwen on Workers AI was built first and dropped). Without
  that judge, the brand ticked keeps another title out, as first built.
- A reference with no brand the engine can read: a listing naming a known
  brand the reference does not name is another brand.
- Plausibility compares each value with matched values of its own item size.

## Online benchmark (`price-alert-2026-12-07/run.mjs`, r7, live judge)

| | r6 (per item) | r7 (per kg/L/piece) |
|---|---|---|
| right products found | 60/60 | 60/60 |
| labelled "not", matched | 0 | 43 |
| judge calls | 18 | 20 |

The labels date from 2026-11-03, when size was part of identity. All 43 are the
very product in another size, matched by rules (23 same title, 20 agreement),
none by the judge, none another product: long-life full-fat milk in 125 ml and
200 ml, fresh full-fat milk 360 ml to 2.85 L, the same water and cola in other
bottles and cans, the same tuna in 80 g. Store brand fields confirm the
agreement ones.

## Flyer cases (`flyers.mjs`, 37 cases)

| | f2: references as stored | f3: as migrated (`VALUE=1`) |
|---|---|---|
| right products found | 19/23 | 19/23 |
| still asked (unsure) | 3 | 4 |
| rejected by mistake | 1 (judge, two noes; unsure in f1) | 0 |
| labelled "not", matched | 0 | 1 |
| prices exact | 15/15 per item | 15/15 per kg/L/piece |
| hidden packs alertable | 0 | 0 |

The one f3 match is the same tuna line in 80 g on the 185 g watch: 56.19 a
kilo against a target of 32.43, not a deal.

## Rule-only conflicts (`conflicts.mjs`)

0 conflicts and 0 assortment holds on the right products; 1,060 barcode twin
pairs, 0 false conflicts, 0 false "other product".

## Live watches, read-only replay (export 2026-12-08, 8 watches, 4,362 listings)

- 20 listings of other sizes now match by rule, all right, none under its
  target.
- With the default ticks no listing of another size goes to `ministral-14b`.
  An earlier draft that let it decide other sizes was measured live and
  dropped: 9 false deals in the first run, 5 of 5 judge "yes" answers wrong in
  the second (other brands and other products called "the same"). Other sizes
  now go to a stronger judge, measured below.
- Listings that would alert on a judge "yes": 0. The replay alone shows 1 (a
  hot-sauce tuna): the live store's English title names the flavour and the
  rules reject it, and the judge answered "no" twice.

## The judge for other sizes: which AI (2026-12-08)

The owner: "add ai either Claude through sdk or qwen in cloudflare". Three AIs
were asked about the live watches' other sizes, the request of rung 10 word for
word, in batches of 20 with two votes, as the sweep asks. Qwen was chosen and
built first; then the owner: "no i prefer sdk you can use opus 5.5 medium /
high then pick one qwen cost real money so i do not want to use it since i
have claude subscription". Claude Opus 5.5 was measured at both efforts and
**high ships**, on the owner's PC (PRICE-ALERT.md §5.2 rung 10b, §8.4).

**The set** (`other-sizes.mjs`, the export above): 827 listings of another size
that no rule settles; 765 the sweep would ask (62 name none of the product's
words and are refused before). 472 labelled by hand rules reviewed line by line:
every one at or under 1.25 × its target (where a wrong yes is a false deal)
and every one naming the watched line or brand. 51 are the product, 411 are
not, 10 are unclear (fresh Nadec sizes whose titles leave out "fresh", Al
Hilal, Marvello, Almarai mozzarella not said to be shredded).

| `judge-other-sizes.mjs` | found (of 51) | wrong yes | false deals | unclear called yes | unsure | half the replies in | slowest |
|---|---|---|---|---|---|---|---|
| `ministral-14b` (today's judge) | 20 | 2 | 2 | 3/10 | 60 | 8.5 s | 27 s |
| Qwen 3.8 27B, Workers AI | 39 | 0 | 0 | 4/10 | 14 | 12.6 s | 40 s |
| Qwen, "any size" wording | 40 | 0 | 0 | 4/10 | 29 | 12.6 s | 56 s |
| Claude Haiku 5.5, Agent SDK | 47 | 5 | 1 | 5/10 | 34 | 13.4 s | 22 s |
| Haiku, "any size" wording | 42 | 1 | 1 | 5/10 | 49 | 14.0 s | 23 s |
| Claude Opus 5.5, effort medium | 28 | 0 | 0 | 0/10 | 52 | 11.8 s | 21 s |
| **Claude Opus 5.5, effort high** | **30** | **0** | **0** | 2/10 | 43 | 12.0 s | 20 s |

On the 434 of the 472 that the sweep would ask: the same found and wrong (at
most one unsure fewer). No run failed a call (56 each). Opus cannot answer
without thinking: `effort` sets how much (adaptive thinking). Both Opus runs
used 157,120 tokens in; out 54,022 (medium) and 59,517 (high).

- `ministral-14b` called Peanut Butter & Co and Rana "the same" as Nature Land
  peanut butter and pizza sauce, both under their targets.
- Haiku found the most, but called the brine Tenderina "the same" as the soft
  Tenderina (whose title names no medium) and the sandwich Tenderina 185 g "the
  same" as the one in sunflower oil, under its target. It also needs the PC on
  and shares the plan with the readers.
- Qwen made no wrong yes in either wording. The "any size" wording (the two
  lines on price and size told that any size is the same product) found one
  more but made the single votes looser: one vote called six cheap jars of
  Peanut Butter & Co the watched Nature Land peanut butter ("same brand and
  type"), and only the other vote stopped it (wrong yes on one vote: 2 and 4
  with rung 10's wording, 8 and 6 with this one). Dropped.
- Qwen with rung 10's request unchanged was chosen first: it runs in the
  Worker (no PC, no key), ~200 neurons a request (1,600 tokens in, 480 out),
  but Workers AI is billed beyond 10,000 neurons a day.
- **Chosen in the end: Claude Opus 5.5 at effort high** on the owner's Claude
  plan through the Agent SDK (no bill per call). Both efforts made **no wrong
  yes and no false deal**, and both found the two Tenderina 185 g deals. High
  found 2 more of the 51 (30 against 28) and left 9 fewer unsure, at the same
  speed (12.0 s against 11.8 s half the replies) for about 10% more output.
  Its 2 unclear yeses are fresh Nadec 800 ml and 2.85 L on the long-life
  watch, at 7.50 and 5.79 a litre against a target of 4.17: no deal.
- What high leaves out (21 of 51, none at or under its target) is caution,
  not mistakes: the Tenderina in sunflower oil on the soft-tuna watch (5,
  "reference medium unstated") and Puck mozzarella shredded, creamy or
  analogue on the plain Puck watch (16, "reference form unstated"; 2 noes on
  the creamy spread). Every one is "unsure" or "no", never a yes on another
  product, and the owner can still say yes.

What Qwen left out (12 of 51, none near its target): the Tenderina in
sunflower oil on the soft-tuna watch ("sunflower oil variant", two noes), Puck
creamy mozzarella ("creamy variant", two noes) and analogue mozzarella
(unsure), and four UHT Nadec packs whose titles do not say long-life (unsure).
The owner can still say yes to any of them.

What it lets in: 4 of the 10 unclear, all fresh Nadec full-fat milk (800 ml,
1.75 L, 2.85 L) on the long-life watch, at 5.79 to 7.50 a litre against a
target of 4.17. A rule that another size must state the freshness the
reference states would keep these 4 out but also 19 of the 51 right ones,
both Tenderina deals below among them (titles that leave the variant out, or
say "UHT" in words the engine does not read): not adopted.

The deals it finds that no rule found: Goody Tenderina 185 g on the 80 g
sunflower-oil watch, 35.11 a kilo for two and 54.00 for one, against a
target of 75.00. After the migration the first index pass seeds them (shown,
not pushed).

**Replay of the first index after the migration, Opus high**
(`replay-other-sizes.mjs`, the production path): all 765 other sizes the
sweep would file, in its order, in the sets `judgeSets` makes (18 sets of at
most 60 store products, two votes), each request asked through
`pc-reader/judgeAsk.mjs` exactly as the PC asks it (Opus 5.5, effort high,
the Claude 60 account) and decided by `decideSet`. 84 requests, 0 failed;
half the replies in 13.1 s, nine in ten within 18.3 s, the slowest 24.9 s;
243,082 tokens in and 92,403 out (about $2.85 at API prices; on the plan, no
bill), about 6 minutes at 3 requests at a time.

- 28 matches, every one labelled the product: **0 wrong**, 0 unlabelled.
  Among them the 2 Tenderina 185 g deals at Danube (54.00 and 35.11 a kilo
  against 75.00), which the first pass after the migration seeds (shown, not
  pushed).
- 65 unsure (23 of the 51 true listings, the 10 unclear, 18 not the product,
  14 unlabelled), 672 rejected (none of the 51 true listings), 0 left
  waiting.
- Unsure, at or under the target and naming the watched brand, so asked once
  each (§7.5): 5, none the product. Four on the 80 g sunflower watch, all
  185 g: the Goody Tenderina sandwich tuna at Noon (62.16 a kilo) and Tamimi
  (45.95), Goody shredded tuna at Panda (28.81), Goody light tuna 48 × 185 g
  at Panda (42.79); and Tamimi's "ALMARAI CHEESE" 480 g (31.23 against
  31.76). Qwen left 1 of them (the cheese): it said no where Opus says
  unsure. The owner answers each once; none is asked again.

**The first replay, Qwen** (the replay script as it was in `5f513d7`):
all 765 other sizes the sweep would ask, in its order and batches (possible
deals first, 60 a pass, two votes), through `createSizesJudge` itself with
Workers AI over REST in place of the binding. 84 requests, 0 failed, 18,317
neurons (≈ $0.09 beyond the 10,000 a day Workers Paid includes), 13.9 s a
request; the largest watch (319) took 6 of its 8 passes.

- 45 matches, 24 unsure, 696 rejected, 0 left waiting.
- 4 of the 45 were wrong, all **another form**: two Puck mozzarella slices
  (113 and 133 a kilo on the 900 g Puck watch; the two other stores' slices
  came out unsure) and two Amazon titles of the Tenderina sandwich tuna (no
  price today; the same tuna at Tamimi and Noon got two noes). The batches
  of the full set differ from the benchmark's, and so did some answers.
- The form rule (`otherForm`: a title saying slices or sandwich that the
  watched name does not say stops at unsure) turns exactly those 4 to unsure
  and no right one: 41 matches remain, 39 right and 2 unclear (fresh Nadec
  2.85 L, Marvello mozzarella), **0 wrong**, both Tenderina 185 g deals among
  them. On the benchmark it stops no right yes. These numbers are the
  replay's votes with the rule applied; the code applies it itself.
- Unsure and under the target, so possibly asked: one listing, Tamimi's
  "ALMARAI CHEESE" 480 g at 31.23 a kilo on the Almarai shredded mozzarella
  watch (31.76).

Re-run: `DIR=<export> node other-sizes.mjs`; label it outside the repo
(`$DIR/bench.json`); `MODEL=opus EFFORT=high ACCOUNT=main DIR=<export> node
judge-other-sizes.mjs` (or `MODEL=qwen PROMPT=v5 CF_ACCOUNT_ID=… CF_API_TOKEN=…`);
`DIR=<export> node score.mjs out-opus-high-v5.json`. `DRY=1` prints the
first request instead of asking. The replay: `ACCOUNT=main DIR=<export> node
replay-other-sizes.mjs` (`DRY=1` counts the sets and requests). Every Claude
run uses the owner's plan: run it on Claude 60 (`ACCOUNT=main`), never on
his own Claude 50 unasked.

## Migration (`migrate-2026-12-08-price-alert-value.mjs`)

- 8 of 8 watches move: the target and every open value × basis / item size
  (185 g → × 1000/185), a fresh start (the first pass seeds, so nothing already
  there alerts).
- Rehearsed on node:sqlite with the exported rows: 4,362 listing rows checked,
  0 problems; a second run changes nothing.
- The way back (`--back`, for a rollback to the engine before 2026-12-08):
  rehearsed on the moved copy, every watch, listing and open event back as it
  was to the fourth decimal, 0 problems; a second run changes nothing.

## Tests

`npm test`: 127 files pass; `priceAlert.test.mjs`: 296 checks pass (239
before the judge for other sizes, 266 with Qwen). The PC judge is tested end
to end on the memory store: an other size filed and waiting, not filed twice,
nothing handed out with the switch Off, leased once, the heartbeat, a set
with no usable reply back in the queue, the answer applied (a match, a no, a
sandwich unsure), the watch made flyer-due, a second answer finding the set
gone, a racing sweep keeping the verdict, the flyer pass alerting, the next
round keeping it, a changed product dropping the set, and the routes' secret.
The judge table's SQL (`migrate-2026-12-08-price-alert-judge.sql`) and the D1
store's statements were rehearsed on node:sqlite (16 checks).
