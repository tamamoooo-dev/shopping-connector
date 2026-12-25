// The hourly re-filing and the Browse pages it corrects, on real SQLite and the
// real schema. The cards are live ones of 2026-12-25. Run: node src/refile.test.mjs
import assert from 'node:assert/strict';
import { isRefileTick, REFILE_MINUTE, runRefile } from './refile.js';
import { CRONS } from './crons.js';
import { cronNext } from './ops/status.js';
import { getBrowseOffersDoc, getBrowseSummaryDoc } from './browse/api.js';
import { AISLE_BY_ID } from './browse/taxonomy.js';
import { productKnowledge } from './offers/enrich.js';
import { createD1BrowseStore } from './storage/browseStore.js';
import { createD1EnrichStore } from './storage/enrichStore.js';
import { createSqliteD1, insertOffers } from './storage/testSqliteD1.mjs';

const TODAY = '2026-12-25';
const NOW = Date.parse(`${TODAY}T10:56:00Z`);

{ // the listed schedule is the tick that runs it, and it is a */2 tick of its own
  const next = cronNext(CRONS.refile, new Date(`${TODAY}T10:00:00Z`));
  assert.equal(next.getTime(), NOW);
  assert.equal(isRefileTick(NOW), true);
  assert.equal(isRefileTick(NOW + 120000), false);
  assert.equal(REFILE_MINUTE % 2, 0);
  assert.equal(Object.values(CRONS).filter((cron) => cron.split(' ')[0] === String(REFILE_MINUTE)).length, 1);
}

// What was saved with each card, and where it belongs.
const CARDS = [
  { was: 'chicken-poultry', is: 'frozen-poultry', category: 'fresh-chicken-poultry', name: 'Radwa Tender Chicken Breast', nameAr: 'صدور دجاج طرية رضوى',
    brand: 'Radwa', size: '450g', attributes: ['Tender'], text: 'صدور دجاج طريه tender chicken breast 450 saudi made frazen صدور دجاج طريه رضوي 450 غ radwa tender chicken breast 450g danube fresh chicken poultry دجاج ودواجن طازجه' },
  { was: 'chicken-poultry', is: 'frozen-poultry', category: null, name: 'Herfy Tender Chicken Breast', nameAr: 'صدور الدجاج طرية هرفي',
    brand: 'Herfy', size: '2kg', attributes: ['Tender', 'Frozen'], text: 'صدور الدجاج chicken breast frozen 1 by 1 طريه tenderized danube الدانوب' },
  { was: 'chicken-poultry', is: 'chicken-poultry', category: 'fresh-chicken-poultry', name: 'Tanmiah Fresh Chicken Breast', nameAr: 'صدور دجاج طازج التنمية',
    brand: 'Tanmiah', size: '450g', attributes: ['fresh'], text: 'tanmiah fresh chicken breast 450g fresh chicken poultry دجاج ودواجن طازجه' },
  { was: 'frozen-meat', is: 'meat', category: 'meat-fresh-chilled', name: 'BEEF BURGER BLACK ANGUS', nameAr: 'برجر بقري بلاك انجوس',
    brand: null, size: '1KG', attributes: ['black angus', 'beef'], text: '72 99 59 99 kg برجر بقري بلاك انجوس اكيلو كيلو beef burger black angus 1kg farm المزرعه meat fresh chilled' },
  { was: 'frozen-meat', is: 'meat', category: 'frozen-meat', name: 'Brazilian Beef Burger', nameAr: 'برجر بقري برازيلي',
    brand: null, size: null, attributes: ['beef', 'brazilian'], text: '44 99 37 99 برجر بقري برازيلي للكيلو brazilian beef burger per kg hyper panda هايبر بنده frozen meat لحوم مجمده' },
  { was: 'frozen-food', is: 'bread', category: 'other-frozen-food', name: 'Lusine Tortilla Wraps (240g)', nameAr: 'خبز التورتيلا لوزين',
    brand: 'Lusine', size: '240g', attributes: ['tortilla wraps'], text: 'lusine tortilla wraps 240g hyper panda هايبر بنده other frozen food اطعمه مجمده اخري' },
  { was: 'review-required', is: 'frozen-poultry', category: null, name: 'Kudu Chicken Bites', nameAr: 'بايتس الدجاج كودو',
    brand: 'Kudu', size: '750g', attributes: ['frozen'], text: 'مجمد frozen kudu chicken bites 750g hyper panda' },
  // A store category outside Fresh and Frozen decides by itself: not read at all.
  { was: 'fruits', is: 'fruits', unread: true, category: 'dental-care', name: 'Biorepair Kids Strawberry', nameAr: 'فراولة', brand: 'Biorepair Kids', size: null, attributes: [], text: '' },
  // An offer that has ended is on no page: not read either.
  { was: 'chicken-poultry', is: 'chicken-poultry', unread: true, ended: true, category: 'fresh-chicken-poultry', name: 'Seara Chicken Musahab', nameAr: 'مسحب الدجاج سيارا', brand: 'Seara', size: '750g', attributes: [], text: '' },
];
const id = (i) => `panda:central:d4d:${i + 1}`;
const { db, raw, close } = createSqliteD1(['schema.sql']);
insertOffers(raw, CARDS.map((c, i) => ({ id: id(i), name: c.name, name_ar: c.nameAr, price: 10 + i, category: c.category,
  valid_from: '2026-12-20', valid_to: c.ended ? '2026-12-24' : '2026-12-29' })));
const print = raw.prepare("UPDATE offers SET brochure_id='b', page_index=0, search_text=? WHERE id=?");
CARDS.forEach((c, i) => print.run(c.text, id(i)));
const enrich = raw.prepare('INSERT INTO offer_enrichments(id,name,name_ar,brand,size,corroboration,enriched_at,extraction_json) VALUES(?,?,?,?,?,1,?,?)');
const read = (c, i) => productKnowledge({ productName: c.name, arabicName: c.nameAr, brand: c.brand, size: c.size },
  { attributes: c.attributes }, { id: id(i), category: c.category, search_text: c.text }).arabicBuilder;
CARDS.forEach((c, i) => {
  const builder = read(c, i);
  if (!c.unread) assert.equal(builder.product_title.classification.aisle, c.is, `${c.name}: read today, it is filed right at once`);
  builder.product_title.classification = { ...builder.product_title.classification, aisle: c.was,
    department: AISLE_BY_ID.get(c.was)?.dept || 'review-required', status: AISLE_BY_ID.has(c.was) ? 'classified' : 'pending_review' };
  enrich.run(id(i), c.name, c.nameAr, c.brand, c.size, TODAY, JSON.stringify({ product_name: c.name, attributes: c.attributes, _arabic_builder: builder }));
});

const audit = [];
let changed = 0;
const ctx = {
  browseStore: createD1BrowseStore(db),
  enrichStore: createD1EnrichStore(db),
  opsStore: { record: async (row) => { audit.push(row); } },
};
const job = (over = {}) => runRefile(ctx, { now: NOW, markChanged: async () => { changed += 1; }, ...over });
const names = async (params) => (await getBrowseOffersDoc(ctx, params, TODAY)).offers.map((o) => o.name).sort();
const tiles = async () => Object.fromEntries((await getBrowseSummaryDoc(ctx, TODAY)).departments
  .filter((d) => ['fresh', 'frozen'].includes(d.id)).flatMap((d) => d.aisles).map((a) => [a.id, a.offers]));
// Everything in the row but the one field the job may touch.
const rest = () => JSON.stringify(raw.prepare(`SELECT *, json_remove(extraction_json,
  '$._arabic_builder.product_title.classification') AS extraction_json FROM offer_enrichments ORDER BY id`).all());
const restBefore = rest();

assert.deepEqual(await tiles(), { 'chicken-poultry': 3, fruits: 1, 'frozen-meat': 2, 'frozen-food': 1 }, 'before: fresh and frozen are mixed');

// Looking first: everything that would move is named, nothing is written.
const dry = await job({ apply: false });
const MOVES = CARDS.filter((c) => c.was !== c.is);
assert.deepEqual(dry.moves.map((m) => [m.name, m.from, m.to]).sort(), MOVES.map((c) => [c.name, c.was, c.is]).sort());
assert.equal(dry.read, CARDS.filter((c) => !c.unread).length, 'only the offers whose aisle a rule decides are read');
assert.ok(dry.moves.every((m) => m.savedBefore.aisle === m.from), 'with the field as it was');
assert.deepEqual([changed, audit.length], [0, 0]);
assert.deepEqual(await tiles(), { 'chicken-poultry': 3, fruits: 1, 'frozen-meat': 2, 'frozen-food': 1 });

const first = await job();
assert.deepEqual([first.read, first.moves.length, first.error, changed], [7, 6, null, 1], 'Browse is told, once');
assert.deepEqual(await tiles(), { 'chicken-poultry': 1, meat: 2, fruits: 1, 'frozen-poultry': 3 });
assert.deepEqual(await names({ aisle: 'chicken-poultry' }), ['Tanmiah Fresh Chicken Breast']);
assert.deepEqual(await names({ aisle: 'meat' }), ['BEEF BURGER BLACK ANGUS', 'Brazilian Beef Burger'], 'the butcher\'s burgers, whatever their name says');
assert.deepEqual(await names({ dept: 'frozen' }), ['Herfy Tender Chicken Breast', 'Kudu Chicken Bites', 'Radwa Tender Chicken Breast']);
assert.deepEqual(await names({ aisle: 'bread' }), ['Lusine Tortilla Wraps (240g)']);
assert.equal(rest(), restBefore, 'only the filing changed');
assert.equal(raw.prepare(`SELECT json_extract(extraction_json, '$._arabic_builder.product_title.classification.movedBecause') AS why FROM offer_enrichments WHERE id = ?`).get(id(0)).why, 'says_frozen');

// Nothing left to move: nothing written, Browse left alone, one audit row each.
const second = await job({ now: NOW + 3600000 });
assert.deepEqual([second.read, second.moves.length, changed], [7, 0, 1]);
assert.deepEqual(audit.map((a) => [a.action, a.origin, a.ok, a.detail.read, a.detail.moved]), [['cron:refile', 'cron', true, 7, 6], ['cron:refile', 'cron', true, 7, 0]]);
assert.equal(audit[0].detail.paths['chicken-poultry -> frozen-poultry'], 2);
assert.ok(audit[0].detail.offers.includes('Radwa Tender Chicken Breast: chicken-poultry -> frozen-poultry (says_frozen)'));

// The brand linked at minute 36, or a category the store corrected, counts from the next run.
raw.prepare('UPDATE offers SET category = ? WHERE id = ?').run('frozen-fruits-veg', id(7));
const third = await job();
assert.deepEqual(third.moves.map((m) => [m.name, m.from, m.to]), [['Biorepair Kids Strawberry', 'fruits', 'frozen-fruits-veg']]);

// One category at a time, each through the index: a run reads no other offer.
const statements = [];
const recording = createD1EnrichStore({ ...db, prepare: (sql) => { statements.push(sql); return db.prepare(sql); } });
await runRefile({ enrichStore: recording }, { now: NOW });
assert.equal(statements.length, 12, 'eleven store categories, and the offers without one');
for (const sql of new Set(statements)) {
  const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('fresh-fish', TODAY).map((step) => step.detail);
  assert.match(plan[0], /SEARCH o USING INDEX ix_offers_category \(category=\? AND valid_to>\?\)/);
}

// A database error is reported, never thrown into the shared tick; what was
// written before it is still told to Browse.
let calls = 0;
const failing = { ...ctx.enrichStore, listFiled: async (q) => { calls += 1; if (calls > 2) throw new Error('D1 DB is overloaded'); return ctx.enrichStore.listFiled(q); } };
raw.exec(`UPDATE offer_enrichments SET extraction_json = json_set(extraction_json, '$._arabic_builder.product_title.classification.aisle', 'chicken-poultry') WHERE name LIKE 'Herfy%'`);
const failed = await runRefile({ enrichStore: failing, opsStore: ctx.opsStore }, { now: NOW, markChanged: async () => { changed += 1; } });
assert.deepEqual([failed.error, failed.moves.length, changed], ['D1 DB is overloaded', 1, 3]);
assert.equal(audit.at(-1).ok, false);
close();
console.log('refile.test: all passed');
