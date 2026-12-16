// visionReader.test.mjs — Haiku on the PC reads Stage-1 Vision, Mistral is
// the backup, ONE reading a crop (owner, 2026-11-19). Real SQL for the saving
// path: a posted reading goes through the Stage-1 drain without any crop
// fetch or Mistral call, and Stage 2 never re-reads it.
import assert from 'node:assert/strict';
import {
  DEFAULT_VISION_READER, HAIKU_VISION_MODEL, VISION_READER_BATCH_TEMPLATE, VISION_READER_HOLD_MAX_MS, VISION_READER_SECOND_TEMPLATE,
  VISION_READER_ON_MS, createVisionReaderState, normalizeVisionReader, observationsFromReadings,
  oneReadingStatements, readVisionReaderSetting, setVisionReaderLimit, visionReaderGate,
  visionReaderPrompt, whoReadsVision, writeVisionReaderSetting, visionLive, VISION_LIVE_FRESH_MS,
} from './visionReader.js';
import { ENRICHMENT_VISION_PROMPT } from './enrichmentPrompt.js';
import { writeClaudeAccount } from '../readerAccount.js';
import { drainEnrichment } from './enrich.js';
import { handleRequest } from '../engine.js';
import { buildOffer, offerToRow, pricePendingRow } from './contract.js';
import { createKeyChain } from './mistralKeys.js';
import { createD1OfferStore } from '../storage/offerStore.js';
import { createD1EnrichStore } from '../storage/enrichStore.js';
import { STAGE_TWO_MAX_ATTEMPTS } from '../storage/visionVerificationStore.js';
import { createSqliteD1 } from '../storage/testSqliteD1.mjs';

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed += 1; console.log(`  ok  ${msg}`); };

console.log('who reads Stage 1:');
{
  const now = new Date('2026-11-19T12:00:00.000Z');
  const ago = (ms) => new Date(now.getTime() - ms).toISOString();
  const ahead = (ms) => new Date(now.getTime() + ms).toISOString();
  ok(DEFAULT_VISION_READER === 'haiku', 'Haiku is the default (owner)');
  ok(whoReadsVision({ mode: 'mistral', pc: { seen_at: ago(1000) }, now }).reader === 'mistral', 'the switch on Mistral: Mistral, even with the PC on');
  ok(whoReadsVision({ mode: 'haiku', pc: null, now }).why === 'pc-off', 'Haiku chosen, PC never seen: Mistral reads (pc-off)');
  ok(whoReadsVision({ mode: 'haiku', pc: { seen_at: ago(VISION_READER_ON_MS + 1000) }, now }).reader === 'mistral', 'PC silent past the window: Mistral reads');
  ok(whoReadsVision({ mode: 'haiku', pc: { seen_at: ago(60_000) }, now }).reader === 'haiku', 'PC asking: Haiku reads');
  const limited = whoReadsVision({ mode: 'haiku', pc: { seen_at: ago(60_000), limited_until: ahead(VISION_READER_HOLD_MAX_MS + 60_000) }, now });
  ok(limited.reader === 'mistral' && limited.why === 'pc-limited', 'Claude limit over 2 h away: Mistral reads');
  const holding = whoReadsVision({ mode: 'haiku', pc: { seen_at: ago(60_000), limited_until: ahead(30 * 60_000) }, now });
  ok(holding.reader === 'haiku' && holding.why === 'pc-holding', 'Claude limit within 2 h: crops wait for Haiku');
  ok(whoReadsVision({ mode: 'haiku', pc: { seen_at: ago(60_000), limited_until: ago(60_000) }, now }).why === 'pc-on', 'a limit already past: Haiku reads');
  ok(normalizeVisionReader(' Mistral ') === 'mistral' && normalizeVisionReader('gpt') === null, 'only haiku | mistral');
  // The account switch (2026-12-03): its middle place hands Stage 1 to Mistral at once.
  const off = whoReadsVision({ mode: 'haiku', account: 'off', pc: { seen_at: ago(60_000) }, now });
  ok(off.reader === 'mistral' && off.why === 'claude-off', 'Claude switched off: Mistral reads, even with the PC asking');
  ok(whoReadsVision({ mode: 'mistral', account: 'off', pc: null, now }).why === 'chosen', 'Mistral chosen and Claude off: still "chosen"');
  ok(whoReadsVision({ mode: 'haiku', account: 'backup', pc: { seen_at: ago(60_000) }, now }).why === 'pc-on', 'Claude 50 picked: Haiku reads');
  // 2026-11-22 → 12-02: the PC asked every 5 minutes, every call failed (a dead
  // login), and Mistral stood aside: nothing read for ten days.
  const failing = whoReadsVision({ mode: 'haiku', pc: { seen_at: ago(60_000), last_run_at: ago(60_000), last_run: { stopped: 'failing', published: 0 } }, now });
  ok(failing.reader === 'mistral' && failing.why === 'pc-failing', 'the PC asks but its last run failed: Mistral reads');
  ok(whoReadsVision({ mode: 'haiku', pc: { seen_at: ago(60_000), last_run_at: ago(60_000), last_run: { live: true, published: 40 } }, now }).why === 'pc-on',
    'a run of the PC reading again: Haiku reads');
  ok(whoReadsVision({ mode: 'haiku', pc: { seen_at: ago(60_000), last_run_at: ago(VISION_READER_ON_MS + 1000), last_run: { stopped: 'failing' } }, now }).why === 'pc-on',
    'an old failed run does not hold Haiku back once the PC asks again');
}

console.log('the live bar and finish time (owner, 2026-12-02):');
{
  const now = new Date('2026-12-02T07:00:00.000Z');
  const ago = (ms) => new Date(now.getTime() - ms).toISOString();
  const coverage = { withCrop: 11590, attempted: 1590, enriched: 1500, remaining: 10000 };
  const pcReading = { seen_at: ago(20_000), last_run_at: ago(20_000), last_run: { live: true, perHour: 10000, published: 1500 } };
  const reading = visionLive({ coverage, gate: { reader: 'haiku', pc: pcReading }, now });
  ok(reading.state === 'reading' && reading.perHour === 10000 && reading.by === 'haiku', "Haiku reading: the PC's own speed");
  ok(reading.finishAt === '2026-12-02T08:00:00.000Z', '10,000 waiting at 10,000 an hour: finishes in an hour');
  ok(reading.pct === 13.7 && reading.read === 1590 && reading.waiting === 10000 && reading.named === 1500,
    'the bar: read of the current crops, rounded down');
  const quiet = visionLive({ coverage, gate: { reader: 'haiku', pc: { ...pcReading, last_run_at: ago(VISION_LIVE_FRESH_MS + 1000) } }, now });
  ok(quiet.state === 'stalled' && quiet.finishAt === null, 'no PC post for 3 minutes: not reading, no finish time');
  const ended = visionLive({ coverage, gate: { reader: 'haiku', pc: { ...pcReading, last_run: { stopped: 'time', published: 9 } } }, now });
  ok(ended.state === 'stalled', "a finished run's totals are not a speed");
  const mistral = visionLive({ coverage, gate: { reader: 'mistral' }, mistralPerHour: 500, now });
  ok(mistral.by === 'mistral' && Date.parse(mistral.finishAt) - now.getTime() === 20 * 3600_000,
    "Mistral reading: Mistral's rate (10,000 at 500 an hour = 20 h)");
  const done = visionLive({ coverage: { withCrop: 11590, attempted: 11590, enriched: 11000, remaining: 0 }, gate: { reader: 'haiku', pc: pcReading }, now });
  ok(done.state === 'done' && done.pct === 100 && done.finishAt === null, 'nothing waiting: done, 100%');
  ok(visionLive({ coverage: null, gate: null, now }).pct === null, 'no counts: no bar, no crash');
}

console.log('the ops switch:');
{
  const objects = new Map();
  const objectStore = {
    async get(key) { return objects.has(key) ? { bytes: objects.get(key) } : null; },
    async put(key, bytes) { objects.set(key, bytes); },
  };
  ok((await readVisionReaderSetting(objectStore)).source === 'default', 'nothing stored: default');
  await writeVisionReaderSetting(objectStore, 'mistral', { by: 'ops', now: new Date('2026-11-19T10:00:00Z') });
  const s = await readVisionReaderSetting(objectStore);
  ok(s.mode === 'mistral' && s.selectedBy === 'ops' && s.source === 'stored', 'a stored choice is read back');
  await assert.rejects(() => writeVisionReaderSetting(objectStore, 'gpt'));
  ok(true, 'an unknown reader is refused');
  objects.set('ops/settings/vision-reader.json', new TextEncoder().encode('{"mode":"other"}'));
  ok((await readVisionReaderSetting(objectStore)).mode === DEFAULT_VISION_READER, 'a damaged record falls back to the default');
}

console.log('the prompt:');
{
  ok(visionReaderPrompt(1) === ENRICHMENT_VISION_PROMPT, 'one crop: the production prompt unchanged');
  const ten = visionReaderPrompt(10);
  ok(ten.includes(ENRICHMENT_VISION_PROMPT) && ten.startsWith('Above are 10 separate flyer crops'), 'ten crops: the same prompt, framed');
  ok(VISION_READER_BATCH_TEMPLATE.replaceAll('{n}', '10') === ten, 'the template the PC fills is the same text');
  ok(ten.includes('number printed in a black band') && ten.includes('"crop": the number printed in its band'),
    'the crop number is read from the band printed in each picture (the PC draws it)');
  ok(VISION_READER_SECOND_TEMPLATE.endsWith(ENRICHMENT_VISION_PROMPT) && VISION_READER_SECOND_TEMPLATE.includes('Read ONLY the offer sold at {price} SAR'),
    'the second read: the production prompt unchanged, told which price to read');
}

console.log('readings in:');
{
  const obs = observationsFromReadings([
    { id: 'a', reading: { crop: 3, name_en: 'Fairy Lemon', current_price: 5.95 } },
    { id: 'b', reading: 'not an object' },
    { id: '', reading: { name_en: 'x' } },
    { id: 'c', reading: [] },
  ]);
  ok(Object.keys(obs).join() === 'a', 'only readings with an id and one reading object');
  ok(obs.a.model === HAIKU_VISION_MODEL && obs.a.parsed?.name === 'Fairy Lemon', 'a reading becomes a Haiku observation');
  ok(!('crop' in obs.a.parsedObject), 'the batch label is not a reading field');
}

console.log('saving, one reading (real SQL):');
{
  const today = new Date().toISOString().slice(0, 10);
  const nextWeek = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  const { db, raw, close } = createSqliteD1(['schema.sql']);
  const offerStore = createD1OfferStore(db);
  const enrichStore = createD1EnrichStore(db);
  const ids = {};
  for (const [n, desc, price] of [['101', 'fairy lemon 400ml 5.95', 5.95], ['102', 'mixed promo text 9.99', 9.99], ['103', 'cutey cat food 1.5kg 28.99', 28.99]]) {
    const offer = buildOffer({
      offerId: n, flyerRef: 'f1', pageRef: 'p1', price, wasPrice: null, description: desc,
      imageUrl: `https://cdn.test/${n}.jpg`, validFrom: today, validTo: nextWeek, storeWords: ['Makkah'],
    }, { store: 'makkah', region: 'central', source: 'd4d', detectedAt: `${today}T06:00:00.000Z` });
    await offerStore.upsertMany([offerToRow(offer)]);
    ids[n] = offer.id;
  }
  ok((await enrichStore.listDebris({ currentOn: today, limit: 50 })).length === 3, 'three offers wait for Stage 1');

  let fetches = 0;
  const fetchImpl = async () => { fetches += 1; throw new Error('no fetch expected'); };
  const observations = observationsFromReadings([
    { id: ids['101'], reading: { crop: 1, name_en: 'Fairy Lemon Dishwashing Liquid', name_ar: 'فيري ليمون', brand: 'Fairy', current_price: 5.95, package_size: '400ml', attributes: [], confidence: 0.95 } },
    { id: ids['102'], reading: {} }, // no answer twice: an empty reading
  ]);
  const report = await drainEnrichment({ enrichStore, keyChain: createKeyChain([]) }, {
    limit: 2, currentOn: today, queueOfferIds: Object.keys(observations), observations,
    strategy: 'vision-first', model: HAIKU_VISION_MODEL, fetchImpl,
  });
  ok(fetches === 0, 'no crop fetch and no Mistral call for a posted reading');
  ok(report.stored === 2 && report.enriched === 1, 'both saved; the named one published');
  const row = raw.prepare('SELECT name, brand, model, extraction_json FROM offer_enrichments WHERE id = ?').get(ids['101']);
  ok(row?.name === 'Fairy Lemon Dishwashing Liquid' && row.brand === 'Fairy', 'name and brand on the card');
  ok(row.model === HAIKU_VISION_MODEL, 'the card records that Haiku read it');
  ok(!/"crop"/.test(String(row.extraction_json || '')), 'no batch label in the stored reading');

  await db.batch(oneReadingStatements(db, Object.keys(observations), new Date().toISOString()));
  const q = raw.prepare('SELECT offer_id, attempts FROM offer_vision_verification_queue ORDER BY offer_id').all();
  ok(q.length === 2 && q.every((r) => r.attempts === STAGE_TWO_MAX_ATTEMPTS), 'ONE READING: Stage 2 will not re-read either');
  const left = await enrichStore.listDebris({ currentOn: today, limit: 50 });
  ok(left.length === 1 && left[0].id === ids['103'], 'only the unread offer is left for the next call');

  // A second post of the same reading changes nothing (already read).
  const again = await drainEnrichment({ enrichStore, keyChain: createKeyChain([]) }, {
    limit: 1, currentOn: today, queueOfferIds: [ids['101']], observations: { [ids['101']]: observations[ids['101']] },
    strategy: 'vision-first', model: HAIKU_VISION_MODEL, fetchImpl,
  });
  ok(again.scanned === 0, 'a reading posted twice is saved once');

  console.log('the PC reader\'s state:');
  const state = createVisionReaderState(db);
  ok((await state.get()) === null, 'no row before the PC first asks');
  const t0 = new Date();
  await state.note(t0.toISOString());
  await state.noteRun(t0.toISOString(), { published: 9, readings: 10 });
  const pc = await state.get();
  ok(pc.seen_at === t0.toISOString() && pc.last_run?.published === 9, 'heartbeat and last run kept');
  const soon = await setVisionReaderLimit(state, { until: new Date(t0.getTime() + 3600_000).toISOString(), now: t0 });
  ok(soon.reads === 'haiku', 'a limit within 2 h: crops wait for Haiku');
  const late = await setVisionReaderLimit(state, { until: new Date(t0.getTime() + 5 * 3600_000).toISOString(), now: t0 });
  ok(late.reads === 'mistral', 'a limit over 2 h away: Mistral reads');
  ok((await setVisionReaderLimit(state, { until: 'soon', now: t0 })) === null, 'an unreadable time is refused');
  const minimarts = raw.prepare("SELECT COUNT(*) n FROM minimart_reader WHERE name = 'pc'").get().n;
  ok(minimarts === 0, 'the Mini marts reader row is untouched');

  const gate = await visionReaderGate({ objectStore: null, db, now: t0 });
  ok(gate.reader === 'mistral' && gate.why === 'pc-limited', 'the gate reads the switch, the PC and its limit together');

  console.log('the routes:');
  const audits = [];
  const ctx = {
    ingestSecret: 's3cret', db, enrichStore, offerStore, objectStore: null, extractionStrategy: 'vision-first',
    opsStore: { async record(row) { audits.push(row); } },
  };
  const call = (path, init = {}) => handleRequest(new Request(`https://engine.test${path}`, {
    ...init, headers: { 'X-Ingest-Secret': 's3cret', 'content-type': 'application/json', ...(init.headers || {}) },
  }), ctx);
  ok((await call('/vision/reader/status', { headers: { 'X-Ingest-Secret': 'wrong' } })).status === 403, 'no ingest secret, no access');
  const queue = await (await call('/vision/reader/queue?crops=5')).json();
  ok(queue.mode === 'haiku' && queue.offers.length === 1 && queue.offers[0].id === ids['103'], 'the queue hands out only unread crops');
  ok(queue.prompt === ENRICHMENT_VISION_PROMPT && queue.batchPrompt === VISION_READER_BATCH_TEMPLATE, 'with the prompts the PC fills');
  ok(queue.secondPrompt === VISION_READER_SECOND_TEMPLATE && typeof queue.offers[0].price === 'number',
    "and each offer's D4D price, for a difficult crop's second read");
  const posted = await (await call('/vision/reader/readings', {
    method: 'POST',
    body: JSON.stringify({ readings: [{ id: ids['103'], reading: { name_en: 'Cutey Cat Food', brand: 'Cutey', package_size: '1.5kg', current_price: 28.99 } }] }),
  })).json();
  ok(posted.run.saved === 1 && posted.run.published === 1, 'a call\'s readings: saved and published counts back to the PC');
  await call('/vision/reader/readings', {
    method: 'POST',
    body: JSON.stringify({ readings: [], final: true, run: { reader: 'haiku', crops: 3, readings: 3, saved: 3, published: 3, ms: 4000, errors: [] } }),
  });
  const last = (await state.get()).last_run;
  ok(last.published === 3 && last.readings === 3 && last.failed === 0, 'the final post keeps the PC\'s run totals (not this post\'s zeros)');
  // CONTINUOUS (2026-12-02): every post carries the run so far and its speed.
  const liveReading = { id: ids['103'], reading: { name_en: 'Cutey Cat Food', brand: 'Cutey', package_size: '1.5kg', current_price: 28.99 } };
  const livePost = await (await call('/vision/reader/readings', {
    method: 'POST',
    body: JSON.stringify({
      readings: [liveReading],
      live: { startedAt: t0.toISOString(), crops: 40, readings: 21, published: 20, perHour: 9600, accounts: { main: { state: 'signin', login: 'sign-in' }, backup: { state: 'ok', login: 'sign-in' } } },
    }),
  })).json();
  const liveRun = (await state.get()).last_run;
  ok(liveRun.live === true && liveRun.perHour === 9600 && liveRun.readings === 21 && liveRun.published === 20 + livePost.post.published && livePost.run.perHour === 9600,
    'a live post: the run so far plus this post, and the speed, for the ops card');
  ok(liveRun.accounts?.main?.state === 'signin', "and each Claude account's state");
  const audit = audits.find((a) => a.action === 'reader:vision');
  ok(audit?.offers === 3 && audit.ok === true && audit.elapsed_ms === 4000, 'one audit row for the run, with its totals');

  console.log('unpriced products, read by Claude too (owner, 2026-12-16):');
  // Othaim 817205: D4D sent every product at 0.000. Live descriptions.
  const unpricedRaw = (offerId, description) => ({
    offerId, flyerRef: '817205', pageRef: 'p9', price: '0.000', wasPrice: '0.000', description,
    imageUrl: `https://cdn.test/${offerId}.jpg`, validFrom: today, validTo: nextWeek, storeWords: ['Othaim'],
  });
  const at = { store: 'othaim', region: 'central', source: 'd4d', detectedAt: `${today}T04:46:30.000Z` };
  const gento = pricePendingRow(unpricedRaw('103313816', 'gento detergent blue original scent 7kg per bag 57.99 40\nothaim markets'), at);
  const glade = pricePendingRow(unpricedRaw('103313900', 'glade air freshener rose 37.99 24-99'), at);
  const bonux = pricePendingRow(unpricedRaw('103313813', 'bonux 3 in 1 auto clean & fresh 4kg per bag 38.99 27-99'), at);
  await offerStore.upsertPricePending([gento, glade, bonux]);
  const q2 = await (await call('/vision/reader/queue?crops=10')).json();
  ok(q2.offers.slice(0, 3).every((o) => o.unpriced === true && o.price === null) && q2.offers.length === 3,
    'the queue hands the unpriced products out first, with no D4D price');
  const pricedPost = await (await call('/vision/reader/readings', {
    method: 'POST',
    body: JSON.stringify({ readings: [
      { id: gento.id, reading: { crop: 1, name_en: 'Gento Detergent Blue Original Scent', brand: 'Gento', package_size: '7kg', current_price: 40, old_price: 57.99 } },
      { id: glade.id, reading: { crop: 2, name_en: 'Glade Air Freshener Rose', brand: 'Glade', current_price: 24.99, old_price: 37.99 } },
      { id: bonux.id, reading: { crop: 3, name_en: 'Bonux 3 in 1', brand: 'Bonux', current_price: 38.99, old_price: null } },
    ] }),
  })).json();
  ok(pricedPost.post.priced === 2 && pricedPost.post.refused === 1, 'two priced from one reading each, one refused');
  const gentoOffer = raw.prepare('SELECT price, old_price, price_source FROM offers WHERE id = ?').get(gento.id);
  ok(gentoOffer?.price === 40 && gentoOffer.old_price === 57.99 && gentoOffer.price_source === 'vision',
    'Gento is on a card at 40 (not the crossed-out 57.99)');
  ok(raw.prepare('SELECT price FROM offers WHERE id = ?').get(glade.id)?.price === 24.99, 'D4D\'s "24-99" backs 24.99');
  const gentoQueue = raw.prepare('SELECT status, price, audit_json FROM price_pending WHERE id = ?').get(gento.id);
  ok(gentoQueue.status === 'accepted' && JSON.parse(gentoQueue.audit_json).model === HAIKU_VISION_MODEL,
    'the queue row records the price and that Claude read it');
  const bonuxQueue = raw.prepare('SELECT status, reason FROM price_pending WHERE id = ?').get(bonux.id);
  ok(bonuxQueue.status === 'rejected' && bonuxQueue.reason === 'lower_price_in_description' && !raw.prepare('SELECT 1 FROM offers WHERE id = ?').get(bonux.id),
    'a crossed-out price read as current is refused: no card');
  ok(raw.prepare('SELECT name FROM offer_enrichments WHERE id = ?').get(gento.id)?.name === 'Gento Detergent Blue Original Scent',
    'the same reading names the new card (no second call)');
  ok(!raw.prepare('SELECT 1 FROM offer_enrichments WHERE id = ?').get(bonux.id), 'a refused product gets no reading saved');
  ok((await (await call('/vision/reader/queue?crops=10')).json()).offers.length === 0, 'decided once: nothing handed out again');

  console.log('re-reading a wrong reading (owner, 2026-11-19):');
  const fixed = { id: ids['101'], reading: { name_en: 'Fairy Original Dishwashing Liquid', brand: 'Fairy', package_size: '400ml', current_price: 5.95 } };
  raw.prepare("UPDATE offer_enrichments SET mint_verdict = 'minted' WHERE id = ?").run(ids['101']);
  await call('/vision/reader/readings', { method: 'POST', body: JSON.stringify({ readings: [fixed] }) });
  ok(raw.prepare('SELECT name FROM offer_enrichments WHERE id = ?').get(ids['101']).name === 'Fairy Lemon Dishwashing Liquid',
    'a normal post never overwrites a saved reading');
  const cardBefore = JSON.stringify((await state.get()).last_run);
  const redo = await (await call('/vision/reader/readings', { method: 'POST', body: JSON.stringify({ reread: true, readings: [fixed] }) })).json();
  const after = raw.prepare('SELECT name, mint_verdict FROM offer_enrichments WHERE id = ?').get(ids['101']);
  ok(redo.run.saved === 1 && after.name === 'Fairy Original Dishwashing Liquid', 'reread: the saved reading is replaced');
  ok(after.mint_verdict === null, 'reread: the replaced reading goes back for product matching');
  await call('/vision/reader/readings', {
    method: 'POST',
    body: JSON.stringify({ reread: true, readings: [], final: true, run: { reader: 'haiku-reread', readings: 1, saved: 1, published: 1, ms: 900, errors: [] } }),
  });
  ok(JSON.stringify((await state.get()).last_run) === cardBefore, 'a re-read pass leaves the last Stage-1 run on the ops card');
  ok(audits.some((a) => a.action === 'reader:vision-reread' && a.offers === 1), 'and gets its own audit row');

  console.log('the Claude account switch (50 · Off · 60):');
  const objects = new Map();
  const switchStore = {
    async get(key) { return objects.has(key) ? { bytes: objects.get(key) } : null; },
    async put(key, bytes) { objects.set(key, bytes); },
  };
  const ctx2 = { ...ctx, objectStore: switchStore };
  const call2 = (path, init = {}) => handleRequest(new Request(`https://engine.test${path}`, {
    ...init, headers: { 'X-Ingest-Secret': 's3cret', 'content-type': 'application/json', ...(init.headers || {}) },
  }), ctx2);
  ok((await call2('/reader/account', { headers: { 'X-Ingest-Secret': 'wrong' } })).status === 403, '/reader/account: no ingest secret, no access');
  const first = await (await call2('/reader/account')).json();
  ok(first.account === 'main' && first.source === 'default', '/reader/account: nothing chosen yet, Claude 60');
  ok((await (await call2('/vision/reader/queue?crops=5')).json()).account === 'main', 'the queue carries the switch');
  await writeClaudeAccount(switchStore, 'off');
  const offQueue = await (await call2('/vision/reader/queue?crops=5')).json();
  ok(offQueue.account === 'off' && offQueue.offers.length === 0 && offQueue.reader === 'mistral' && offQueue.why === 'claude-off',
    'switched off: the PC gets no work and Mistral reads');
  ok((await visionReaderGate({ objectStore: switchStore, db })).claude.account === 'off', 'the gate shows the switch (the ops card)');
  await writeClaudeAccount(switchStore, 'backup');
  const fifty = await (await call2('/vision/reader/queue?crops=5')).json();
  ok(fifty.account === 'backup' && fifty.mode === 'haiku', 'Claude 50 picked: the queue says so');
  close();
}

console.log(`\nAll ${passed} Vision reader checks passed.`);
