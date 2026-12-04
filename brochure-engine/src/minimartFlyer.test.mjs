// A FLYER shop (2026-12-04, VIVA / myvivasaudi): no story, its offers are
// Spotlight videos of flyer pages. Pure rules first (minimarts.js "a flyer
// shop"), then the whole cycle on the real schema: Spotlight videos queued,
// never read by Mistral, cut at 540×960 into every frame allowed, claimed by
// the PC reader however long they waited, and saved by the flyer rules.
import assert from 'node:assert/strict';
import {
  flyerNameScore,
  flyerCopy,
  agreeFlyerCopies,
  flyerFrames,
  sameFlyerDeal,
  flyerLastDay,
  offerEnds,
  offersFromCopies,
  parseProfilePage,
  shopSnaps,
  runMinimartTick,
  claimForReader,
  saveReaderReadings,
  retireFlyerDuplicates,
  PICTURE_PROMPT,
  READER_WAIT_MS,
  MAX_FRAMES_PER_VIDEO,
  FLYER_FRAME_SIZE,
} from './minimarts.js';
import { shopStyle, FLYER, PRESENTER } from './minimartCrop.js';
import { createMinimartStore } from './storage/minimartStore.js';
import { createSqliteD1 } from './storage/testSqliteD1.mjs';

const copy = (lines, offers) => ({ lines, offers });
const o = (name, price, extra = {}) => ({ name, price, count: 1, ...extra });

// --- the shop style -------------------------------------------------------------------------
assert.equal(shopStyle('flyer'), FLYER);
assert.equal(shopStyle(' Flyer '), FLYER);
assert.equal(shopStyle('presenter'), PRESENTER);
assert.equal(shopStyle('other'), null);

// --- names: the same product, or two -------------------------------------------------------
assert.equal(flyerNameScore('Milba Akawi Cheese 180g', 'Milba Akawi Cheese 180g'), 1);
assert.ok(flyerNameScore('Milba Akawi Cheese 180g/ Mozzarella 250g', 'Milba Kashkaval Cheese 250g') < 0.5);
assert.ok(flyerNameScore('Plaisir Quotidien Soft Butter Waffles 200g', 'Plaisir Quelities Soft Butter Waffles 200g') >= 0.5);
assert.equal(flyerNameScore('', 'Milba'), 0);

// --- one copy: no printed-line rule; an old price drops only its own product's twin ---------
{
  const read = copy(['Dairy & Frozens'], [
    o('Mersin Grill Cheese 250g', 4.99, { was_price: 9.99 }),
    o('Sadia Frozen Chicken Griller 900g', 9.99, { was_price: 17.99 }),
    o('Sadia Frozen Chicken Griller 900g', 17.99), // its own crossed-out tag
    o('Mersin Grill Cheese 250g', 4.99, { was_price: 9.99 }), // said twice
  ]);
  assert.deepEqual(flyerCopy(read).offers.map((x) => [x.name, x.price]), [
    ['Mersin Grill Cheese 250g', 4.99], ['Sadia Frozen Chicken Griller 900g', 9.99],
  ]);
  assert.deepEqual(flyerCopy(null), { lines: [], offers: [] });
}

// --- two copies: the same name and price; never "the only one at that price" ----------------
{
  const a = [o('Assorted Waffles 250g', 5.99), o('Milba Halloumi Cheese 250g', 7.99), o('Milba Akawi Cheese 180g', 10, { count: 2 })];
  const b = [o('McSnacker Steakhouse Fries 1kg', 5.99), o('Milba Halloumi Cheese 250g', 7.99), o('Milba Akawi Cheese 180g', 10, { count: 2 })];
  assert.deepEqual(agreeFlyerCopies(a, b).map((x) => x.name), ['Milba Halloumi Cheese 250g', 'Milba Akawi Cheese 180g']);
  // Many products at one price: each pairs with its own name.
  const c = [o('Plaisir Waffles 200g', 4.99), o('Mersin Grill Cheese 250g', 4.99), o('Milba Cream Cheese 200g', 4.99)];
  assert.deepEqual(agreeFlyerCopies(c, [...c].reverse()).map((x) => [x.name, x.names[0]]), c.map((x) => [x.name, x.name]));
  // A different count is another deal.
  assert.equal(agreeFlyerCopies([o('Milba Akawi Cheese 180g', 10, { count: 2 })], [o('Milba Akawi Cheese 180g', 10)]).length, 0);
}

// --- frames: a product stands in two frames; a page change never merges products -----------
{
  const page1 = [o('Avocado Fuerte 1kg', 9.99), o('Kiwi Green 1kg', 5.99)];
  const page2 = [o('Sadia Frozen Chicken Griller 900g', 9.99), o('Milba Halloumi Cheese 250g', 7.99)];
  const out = flyerFrames([page1, page1, page2, page2, [o('Ora Garbage Bags 10 Gal', 1.99)]]);
  assert.deepEqual(out.map((x) => [x.name, x.price, x.frame, x.votes]), [
    ['Avocado Fuerte 1kg', 9.99, 0, 2], ['Kiwi Green 1kg', 5.99, 0, 2],
    ['Sadia Frozen Chicken Griller 900g', 9.99, 2, 2], ['Milba Halloumi Cheese 250g', 7.99, 2, 2],
  ]); // the bags: one frame only
  // Two products at one price on one page stay two.
  const twins = [o('Milba Akawi Cheese 180g/ Mozzarella 250g', 10, { count: 2 }), o('Milba Kashkaval Cheese 250g', 10, { count: 2 })];
  assert.equal(flyerFrames([twins, twins]).length, 2);
  assert.deepEqual(flyerFrames([null, []]), []);
}

// --- the same deal across postings ------------------------------------------------------------
assert.equal(sameFlyerDeal(o('Milba Kashkaval Cheese 250g', 10, { count: 2 }), o('Milba Akawi Cheese 180g/ Mozzarella 250g', 10, { count: 2 })), false);
assert.equal(sameFlyerDeal(o('Milba Halloumi Cheese 250g', 7.99), o('Milba Halloumi Cheese 250g', 7.99)), true);
assert.equal(sameFlyerDeal(o('Milba Halloumi Cheese 250g', 7.99), o('Milba Halloumi Cheese 250g', 8.99)), false);

// --- the flyer's printed last day ends its offers -------------------------------------------
assert.equal(flyerLastDay(['4 - 5 Dec 2026', 'WEEKEND PRICE DROP', '4 - 5 December 2026']), '2026-12-05T21:00:00.000Z');
assert.equal(flyerLastDay(['25 Nov - 1 Dec 2026', '٢٥ نوفمبر - ١ ديسمبر ٢٠٢٦']), '2026-12-01T21:00:00.000Z');
assert.equal(flyerLastDay(['28 Dec - 3 Jan 2027', '28 Dec - 3 Jan 2027']), '2027-01-03T21:00:00.000Z');
assert.equal(flyerLastDay(['4 - 5 Dec 2026']), null); // printed once: one copy alone
assert.equal(flyerLastDay(['5 - 4 Dec 2026', '5 - 4 Dec 2026']), null); // backwards
assert.equal(flyerLastDay(['1 Jan - 30 Mar 2026', '1 Jan - 30 Mar 2026']), null); // not one flyer's week
assert.equal(flyerLastDay(['30 - 31 Feb 2026', '30 - 31 Feb 2026']), null); // no such day
assert.equal(flyerLastDay(['Bunny Kitchen Roll 2 - 4 Rolls 2026']), null);
const posted = '2026-12-03T10:55:29.000Z';
assert.equal(offerEnds(posted), '2026-12-10T10:55:29.000Z');
assert.equal(offerEnds(posted, '2026-12-05T21:00:00.000Z'), '2026-12-05T21:00:00.000Z');
assert.equal(offerEnds(posted, '2026-12-20T21:00:00.000Z'), '2026-12-10T10:55:29.000Z'); // never longer
assert.equal(offerEnds(posted, '2026-10-01T21:00:00.000Z'), '2026-12-10T10:55:29.000Z'); // another flyer's date
assert.equal(offerEnds(posted, '2026-12-02T21:00:00.000Z'), '2026-12-02T21:00:00.000Z'); // posted after it ended: over

// --- the reader's copies of one video -> offers, names shown from both copies' names ---------
{
  const frame = (lines, offers) => ({ copies: [copy(lines, offers), copy(['WEEKEND PRICE DROP'], [...offers].reverse())] });
  const page = [o('Apple Red Delicious 1kg', 5.99, { was_price: 8.99 }), o('Mandarin Kinnow 1kg', 4.99, { was_price: 7.99 })];
  const pictures = [
    { ref: 'f5', ...frame(['WEEKEND PRICE DROP', 'Fruits & Vegetables'], page) },
    { ref: 'f15', ...frame(['Fruits & Vegetables'], page) },
    { ref: 'f25', ...frame([], [o('Avocado Fuerte 1kg', 9.99)]) },
  ];
  const offers = offersFromCopies(pictures, { framed: true, flyer: true });
  assert.deepEqual(offers.map((x) => [x.shownName, x.price, x.wasPrice, x.frame]), [
    ['Apple Red Delicious 1kg', 5.99, 8.99, 0], ['Mandarin Kinnow 1kg', 4.99, 7.99, 0],
  ]);
  // The same copies under the story rules: no line prints a price, nothing stands.
  assert.equal(offersFromCopies(pictures, { framed: true }).length, 0);
  // A flyer shop's photo (no frames) never stands on one picture.
  assert.equal(offersFromCopies([pictures[0]], { flyer: true }).length, 0);
}

// --- the page: Spotlight videos, kept for a flyer shop only, within a week --------------------
const pageHtml = (pageProps) => `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps } })}</script>`;
const snapEntry = (id, kind, iso, url) => ({
  snapId: { value: id }, snapMediaType: kind, timestampInSec: { value: String(Date.parse(iso) / 1000) },
  snapUrls: { mediaUrl: url, mediaPreviewUrl: { value: `${url}-cover` } }, isSponsored: null,
});
const spot = (id, iso, url, kind = 1) => ({ storyId: { value: id }, snapList: [snapEntry(id, kind, iso, url)] });
const profile = { $case: 'publicProfileInfo', publicProfileInfo: { title: 'VIVAstores Saudi', profilePictureUrl: 'https://p/viva.jpg' } };
{
  const page = parseProfilePage(200, pageHtml({
    userProfile: profile,
    story: null,
    spotlightHighlights: [
      spot('sp-new', '2026-12-03T10:55:29Z', 'https://cdn/sp-new'),
      spot('sp-photo', '2026-12-03T09:00:00Z', 'https://cdn/sp-photo', 0),
      spot('sp-old', '2026-11-20T09:00:00Z', 'https://cdn/sp-old'),
      { storyId: { value: 'sp-empty' }, snapList: [] },
    ],
  }));
  assert.equal(page.status, 'ok');
  assert.deepEqual(page.snaps, []);
  assert.deepEqual(page.spotlight.map((s) => [s.id, s.mediaType, s.postedAt]), [
    ['sp-new', 'video', '2026-12-03T10:55:29.000Z'], ['sp-old', 'video', '2026-11-20T09:00:00.000Z'],
  ]);
  const at = new Date('2026-12-04T08:00:00Z');
  assert.deepEqual(shopSnaps(page, FLYER, at).map((s) => s.id), ['sp-new']);
  assert.deepEqual(shopSnaps(page, null, at), []);
  assert.deepEqual(shopSnaps(page, PRESENTER, at), []);
}

// --- the whole cycle ------------------------------------------------------------------------
const enc = (text) => new TextEncoder().encode(text);
const dec = (bytes) => new TextDecoder().decode(bytes);
function fakeMp4(durationSec, timescale = 1000) {
  const bytes = new Uint8Array(64);
  bytes.set([0x6d, 0x76, 0x68, 0x64], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(12 + 12, timescale);
  view.setUint32(12 + 16, Math.round(durationSec * timescale));
  return bytes;
}
const sizes = [];
const media = {
  input() {
    let time = null;
    const chain = {
      transform: (opts) => {
        sizes.push(`${opts.width}x${opts.height}`);
        return chain;
      },
      output: (opts) => {
        time = Number(String(opts.time).replace('s', ''));
        return chain;
      },
      response: async () => new Response(enc(`FRAME:${time}`), { status: 200 }),
    };
    return chain;
  },
};
const bucket = {
  objects: new Map(),
  async put(key, bytes) { this.objects.set(key, bytes); },
  async get(key) {
    const bytes = this.objects.get(key);
    return bytes ? { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) } : null;
  },
  async delete(keys) { for (const key of [].concat(keys)) this.objects.delete(key); },
};
// Mistral judges the shop's picture, and never reads a flyer snap.
const ask = async (text, image) => {
  assert.equal(text, PICTURE_PROMPT, `Mistral read ${dec(image.bytes)}`);
  return '{"kind":"logo"}';
};

const fixture = createSqliteD1(['schema.sql']);
try {
  const store = createMinimartStore(fixture.db);
  let nowMs = Date.parse('2026-12-04T08:00:00Z');
  const now = () => new Date(nowMs);
  const state = {
    spotlight: [spot('sp-flyer', '2026-12-03T10:55:29Z', 'https://cdn/flyer')],
    media: { 'https://cdn/flyer': new Uint8Array([...fakeMp4(6.2), ...enc('video')]), 'https://p/viva.jpg': enc('PIC:viva') },
  };
  const fetchImpl = async (url) => {
    if (url.startsWith('https://www.snapchat.com/add/')) {
      return new Response(pageHtml({ userProfile: profile, story: null, spotlightHighlights: state.spotlight }), { status: 200 });
    }
    return state.media[url] ? new Response(state.media[url], { status: 200 }) : new Response('', { status: 404 });
  };
  await store.addShop('myvivasaudi', now().toISOString());
  await store.setShopStyle('myvivasaudi', FLYER);

  // The reader is off: the video is queued, and Mistral leaves it alone.
  let report = await runMinimartTick({ store, bucket, media, ask, fetchImpl, now });
  assert.equal(report.reader, 'off');
  assert.deepEqual(report.checked.map((c) => [c.shop, c.snaps, c.added]), [['myvivasaudi', 1, 1]]);
  assert.equal(report.read, 0);
  assert.equal(report.prepared, 0);

  // The reader asks: the tick cuts every frame allowed, at 540×960.
  assert.deepEqual(await claimForReader({ store, now }), []);
  nowMs += 60 * 1000;
  report = await runMinimartTick({ store, bucket, media, ask, fetchImpl, now });
  assert.equal(report.reader, 'on');
  assert.equal(report.prepared, 1);
  assert.equal(report.frames, 6); // one a second, 0.5 … 5.5 s, of the 15 a flyer video may have
  assert.ok(MAX_FRAMES_PER_VIDEO >= 6);
  assert.ok(sizes.length && sizes.every((s) => s === `${FLYER_FRAME_SIZE.width}x${FLYER_FRAME_SIZE.height}`));

  // Left unclaimed past READER_WAIT_MS: still the reader's, never Mistral's.
  nowMs += READER_WAIT_MS + 60 * 60 * 1000;
  await store.noteReader(now().toISOString());
  report = await runMinimartTick({ store, bucket, media, ask, fetchImpl, now });
  assert.equal(report.read, 0);
  const [video] = await claimForReader({ store, now });
  assert.equal(video.snapId, 'sp-flyer');
  assert.equal(video.shopStyle, FLYER);
  assert.equal(video.framed, true);

  // Two copies of each frame: page 1 in frames 1–3, page 2 in frames 4–6.
  const page1 = [
    o('Milba Akawi Cheese 180g/ Mozzarella 250g', 10, { count: 2, was_price: 19.98 }),
    o('Milba Kashkaval Cheese 250g', 10, { count: 2, was_price: 23.98 }),
    o('Mersin Grill Cheese 250g', 4.99, { was_price: 9.99 }),
  ];
  const page2 = [o('Sadia Frozen Chicken Griller 900g', 9.99, { was_price: 17.99 })];
  const byRef = { f5: page1, f15: page1, f25: page1, f35: page2, f45: page2, f55: page2 };
  const reading = {
    snapId: video.snapId,
    pictures: video.pictures.map((p) => ({
      ref: p.ref,
      copies: [copy(['4 - 5 Dec 2026', 'Dairy & Frozens'], byRef[p.ref] || []), copy([], [...(byRef[p.ref] || [])].reverse())],
    })),
  };
  // The griller is already in VIVA's website flyer (pcFlyer.js): not saved
  // again. Another price or another product is.
  const asked = [];
  const knownOffers = async (username) => {
    asked.push(username);
    return [
      { name: 'Sadia Frozen Chicken Griller 900g', names: ['ساديا دجاج كامل مجمد ٩٠٠ غ'], price: 9.99, count: 1 },
      { name: 'Mersin Grill Cheese 250g', names: [], price: 6.99, count: 1 },
      { name: 'Lemon 1kg', names: [], price: 4.99, count: 1 },
    ];
  };
  const results = await saveReaderReadings({ store, bucket, now, readings: [reading], knownOffers });
  assert.deepEqual(asked, ['myvivasaudi']);
  assert.deepEqual(results.map((r) => [r.status, r.offers, r.inWebsiteFlyer]), [['read', 3, 1]]);
  let live = await store.liveOffers(now().toISOString());
  assert.deepEqual(live.map((x) => [x.shownName, x.price, x.count, x.wasPrice]).sort((a, b) => a[0].localeCompare(b[0])), [
    ['Mersin Grill Cheese 250g', 4.99, 1, 9.99],
    ['Milba Akawi Cheese 180g/ Mozzarella 250g', 10, 2, 19.98],
    ['Milba Kashkaval Cheese 250g', 10, 2, 23.98],
  ]);
  // A website flyer published later retires the same deal saved before it.
  assert.equal(await retireFlyerDuplicates({ store, username: 'myvivasaudi', now: now(), known: [
    { name: 'Mersin Grill Cheese 250g', names: [], price: 4.99, count: 1 },
    { name: 'Milba Kashkaval Cheese 250g', names: [], price: 10, count: 1 }, // another count
  ] }), 1);
  live = await store.liveOffers(now().toISOString());
  assert.deepEqual(live.map((x) => x.shownName).sort(), ['Milba Akawi Cheese 180g/ Mozzarella 250g', 'Milba Kashkaval Cheese 250g']);
  assert.equal(await retireFlyerDuplicates({ store, username: 'myvivasaudi', now: now(), known: [] }), 0);
  // Each offer keeps the page it was read from (a frame of that page).
  assert.ok(live.every((x) => /^minimarts\/myvivasaudi\/sp-flyer-f\d+\.jpg$/.test(x.imageKey)));
  // They end with the flyer's last day (5 Dec, midnight in Riyadh), not a week after the posting.
  assert.ok(live.every((x) => x.expiresAt === '2026-12-05T21:00:00.000Z'));
} finally {
  fixture.close?.();
}

console.log('minimartFlyer.test.mjs OK');
