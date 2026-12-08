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
- Another size with the brand ticked matches only by a rule (the same title
  apart from the size, agreement of brand and words, a barcode) or by the
  owner. It never reaches the judge.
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
- With the default ticks no listing of another size goes to the judge. An
  earlier draft that let the judge decide other sizes was measured live and
  dropped: 9 false deals in the first run, 5 of 5 judge "yes" answers wrong in
  the second (other brands and other products called "the same").
- Listings that would alert on a judge "yes": 0. The replay alone shows 1 (a
  hot-sauce tuna): the live store's English title names the flavour and the
  rules reject it, and the judge answered "no" twice.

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

`npm test`: 127 files pass; `priceAlert.test.mjs`: 239 checks pass.
