// The v5 deterministic rejections against the labels and the 1,060 barcode
// twins (no network): a conflict, another-product or assortment rule may never
// fire on a labelled SAME, nor between two listings sharing a barcode.
//   node conflicts.mjs   → "conflicts on SAME 0 … false conflicts 0, false other-product 0"
import { readFileSync } from 'node:fs';
const I = await import(new URL('../../src/priceAlert/identity.js', import.meta.url).href);
const read = (f) => JSON.parse(readFileSync(new URL(`../value-watch-judge-2026-11-03/${f}`, import.meta.url), 'utf8'));
const data = read('candidates.json');
const labels = read('labels.json');
let bad = 0; let asstSame = 0;
for (const d of data) {
  const product = I.buildProduct({ listing: d.refListing, provider: d.refListing.provider });
  for (const c of d.candidates) {
    if (labels[`${d.key}|${c.store}|${c.listing.id}`] !== 'same') continue;
    if (I.assortmentOf(c.listing, product)) { asstSame += 1; console.log('HELD SAME', d.key, c.listing.id); }
    if (I.conflictWith(c.listing, product) || I.otherProduct(c.listing, product)) { bad += 1; console.log('BAD', d.key, c.listing.id); }
  }
}
const byId = new Map();
for (const d of data) for (const c of d.candidates) byId.set(`${c.store}|${c.listing.id}`, c);
const byCode = new Map();
for (const [k, c] of byId) for (const b of I.barcodesOf(c.listing)) { if (!byCode.has(b)) byCode.set(b, []); byCode.get(b).push(k); }
let pairs = 0; let twinBad = 0; let twinOther = 0;
for (const keys of byCode.values()) for (const a of keys) for (const b of keys) {
  if (a === b || a.split('|')[0] === b.split('|')[0]) continue;
  pairs += 1;
  const store = a.split('|')[0];
  const product = I.buildProduct({ listing: { ...byId.get(a).listing, provider: store }, provider: store });
  const other = byId.get(b).listing;
  const why = I.conflictWith(other, product);
  if (why) { twinBad += 1; console.log('TWIN', a, b, why.detail); }
  if (I.otherProduct(other, product)) { twinOther += 1; console.log('TWIN-OTHER', a, b); }
}
console.log(`conflicts on SAME ${bad}; assortment holds on SAME ${asstSame}; twin pairs ${pairs}, false conflicts ${twinBad}, false other-product ${twinOther}`);
