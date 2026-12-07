import assert from 'node:assert/strict';
import {
  parseShopLink,
  parseProfilePage,
  flightRows,
  snapIdPostedAt,
  mp4DurationSec,
  frameTimes,
  pacedFrames,
  parseSnapReading,
  priceListed,
  dropSizeTwins,
  agreePhoto,
  groupFrames,
  dropOldPriceTwins,
  similarNames,
  sameDeal,
  sameProduct,
  shopWords,
  runMinimartTick,
  readSnap,
  parsePictureKind,
  largePicture,
  PICTURE_PROMPT,
  PRICES_PROMPT,
  SNAP_READ_PROMPT,
  TEXT_PROMPT,
  parseText,
  printedName,
  sizePrintedIn,
  BLOCKED_RETRY_MS,
  OFFER_TTL_MS,
} from './minimarts.js';
import { createMinimartStore } from './storage/minimartStore.js';
import { createSqliteD1 } from './storage/testSqliteD1.mjs';

// --- shop links ---------------------------------------------------------------------
assert.deepEqual(parseShopLink('sweet-st'), { username: 'sweet-st' });
assert.deepEqual(parseShopLink('@T.SShoco'), { username: 't.sshoco' });
assert.deepEqual(parseShopLink('https://www.snapchat.com/add/mazaya.t?share_id=abc&locale=ar-SA'), { username: 'mazaya.t' });
assert.deepEqual(parseShopLink('شوف العروض https://snapchat.com/@albarakaoffers'), { username: 'albarakaoffers' });
assert.deepEqual(parseShopLink('story.snapchat.com/@t.sshoco'), { username: 't.sshoco' });
assert.deepEqual(parseShopLink('https://snapchat.com/t/AbC123'), { shortLink: 'https://www.snapchat.com/t/AbC123' });
assert.equal(parseShopLink('https://instagram.com/sweet_stt'), null);
assert.equal(parseShopLink('1abc'), null);
assert.equal(parseShopLink(''), null);

// --- the public profile page ------------------------------------------------------------
function pageHtml(pageProps) {
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps } })}</script></html>`;
}
function snapEntry(id, kind, seconds, url, extra = {}) {
  return {
    snapId: { value: id },
    snapMediaType: kind,
    timestampInSec: { value: String(seconds) },
    snapUrls: { mediaUrl: url, mediaPreviewUrl: { value: `${url}-cover` } },
    ...extra,
  };
}
const publicProfile = (snaps, picture = 'https://p/pic.jpg') => ({
  userProfile: { $case: 'publicProfileInfo', publicProfileInfo: { title: 'وقت التحليهـ', address: 'الروابي', profilePictureUrl: picture } },
  story: { snapList: snaps },
});

{
  const page = parseProfilePage(200, pageHtml(publicProfile([
    snapEntry('a1', 0, 1793738741, 'https://cdn/a1'),
    snapEntry('v1', 1, 1793738800, 'https://cdn/v1'),
    snapEntry('ad', 0, 1793738900, 'https://cdn/ad', { isSponsored: true }),
    snapEntry('x', 5, 1793738900, 'https://cdn/x'),
  ])));
  assert.equal(page.status, 'ok');
  assert.equal(page.profile.title, 'وقت التحليهـ');
  assert.deepEqual(page.snaps.map((s) => [s.id, s.mediaType]), [['a1', 'image'], ['v1', 'video']]);
  assert.equal(page.snaps[0].postedAt, new Date(1793738741 * 1000).toISOString());
  assert.equal(page.snaps[1].previewUrl, 'https://cdn/v1-cover');
}
assert.equal(parseProfilePage(200, pageHtml({ userProfile: { $case: 'userInfo', userInfo: { displayName: 'x' } } })).status, 'not_public');
assert.equal(parseProfilePage(403, '').status, 'blocked');
assert.equal(parseProfilePage(429, '').status, 'blocked');
assert.equal(parseProfilePage(200, '<html>cf-chl challenge</html>').status, 'blocked');
assert.equal(parseProfilePage(404, '').status, 'not_found');
assert.equal(parseProfilePage(200, pageHtml(publicProfile([]))).snaps.length, 0);

// --- the page since 2026-12-04 (React flight data, no __NEXT_DATA__) --------------------
// Real ids from t.sshoco: the second stamp in the id is when it was posted.
const FLIGHT_IDS = {
  egg: 'R38XrLDwQ5SH2jq-2SFujQAAgZmNqaGR0bnpnAaJCLD8bAaJCLDz8AAAAAA', // posted 2026-12-04T17:48:45Z
  wafer: 'R38XrLDwQ5SH2jq-2SFujQAAgYmZqcHVtZHB4AaHfQYDeAaHewUTCAAAAAA', // posted 2026-11-15T10:29:30Z
  newest: 'R38XrLDwQ5SH2jq-2SFujQAAgaWxjd3NndmFtAaJNa1_xAaJNa19HAAAAAA', // activeStory.postedAtMs 1796595212104
};
assert.equal(snapIdPostedAt(FLIGHT_IDS.egg), '2026-12-04T17:48:45.000Z');
assert.equal(snapIdPostedAt(FLIGHT_IDS.wafer), '2026-11-15T10:29:30.000Z');
assert.equal(snapIdPostedAt(FLIGHT_IDS.newest), new Date(Math.floor(1796595212104 / 1000) * 1000).toISOString());
assert.equal(snapIdPostedAt('fdee4752-7a03-4006-9193-ee3ca18af721'), null); // a Highlight's id
assert.equal(snapIdPostedAt(FLIGHT_IDS.egg, Date.UTC(2026, 10, 1)), null); // later than "now": not trusted
assert.equal(snapIdPostedAt(''), null);

// The page's rows, pushed as JS strings; a text row ("T<hex bytes>,…") has no
// line end, so the row after it starts on the same line (mazaya.t's page).
function flightHtml(rows) {
  const flight = rows.map(([id, value]) => (typeof value === 'string'
    ? `${id}:T${new TextEncoder().encode(value).length.toString(16)},${value}`
    : `${id}:${JSON.stringify(value)}\n`)).join('');
  const half = Math.floor(flight.length / 2);
  return `<html><script>(self.__next_f=self.__next_f||[]).push([0])</script>${[flight.slice(0, half), flight.slice(half)]
    .map((part) => `<script>self.__next_f.push([1,${JSON.stringify(part)}])</script>`).join('')}</html>`;
}
const storyEntry = (items) => ['$', '$L30', null, {
  entry: { id: 'story', href: '/@t.sshoco', playback: { kind: 'story', sequence: { items, endedPolicy: 'advance', startIndex: 0 }, title: 'وقت التحليهـ', snapPathBase: '/@t.sshoco' } },
  openAtSnapId: 'story',
}];
const highlight = ['$', '$L31', null, { items: [{ tile: { title: 'العيد' }, postedAtMs: 1790000000000, playback: { kind: 'story', sequence: { items: [{ kind: 'image', id: 'fdee4752-7a03-4006-9193-ee3ca18af721', src: 'https://cdn/old', dwellMs: 7000 }] } } }] }];
const profileView = (publicProfile, variant = 'public') => ['$', '$L21', null, { username: 't.sshoco', variant, publicProfile, simplified: '$undefined' }];
const flightProfile = (activeStory) => ({
  username: 't.sshoco', title: 'وقت التحليهـ', address: 'الروابي', profilePictureUrl: 'https://p/pic.jpg', subscriberCount: 25300, activeStory,
});

{
  const items = [
    { kind: 'image', id: FLIGHT_IDS.egg, src: 'https://cdn/egg?mo=x&uc=75', dwellMs: 7000 },
    { kind: 'video', id: FLIGHT_IDS.wafer, src: 'https://cdn/wafer.mp4', posterSrc: 'https://cdn/wafer-cover' },
    { kind: 'lens', id: 'x', src: 'https://cdn/x' },
    { kind: 'image', id: FLIGHT_IDS.newest, src: 'https://cdn/newest' },
  ];
  const active = { lastSnapId: FLIGHT_IDS.newest, snapCount: 3, postedAtMs: 1796595212104 };
  const page = parseProfilePage(200, flightHtml([
    ['1e', 'data:image/svg+xml;base64,PHN2Zz4= ✓ نص'], // a text row right before the profile, no line end
    ['20', profileView(flightProfile(active))],
    ['22', storyEntry(items)],
    ['3a', highlight],
  ]));
  assert.equal(page.status, 'ok');
  assert.deepEqual(page.profile, { title: 'وقت التحليهـ', address: 'الروابي', picture: 'https://p/pic.jpg' });
  assert.deepEqual(page.snaps.map((s) => [s.id, s.mediaType]), [[FLIGHT_IDS.egg, 'image'], [FLIGHT_IDS.wafer, 'video'], [FLIGHT_IDS.newest, 'image']]);
  assert.equal(page.snaps[0].mediaUrl, 'https://cdn/egg?mo=x&uc=75');
  assert.equal(page.snaps[0].postedAt, '2026-12-04T17:48:45.000Z');
  assert.equal(page.snaps[1].previewUrl, 'https://cdn/wafer-cover');
  assert.equal(page.snaps[0].previewUrl, null);
  assert.deepEqual(page.spotlight, []);
  // The story found by its last snap, wherever the page puts it.
  const moved = parseProfilePage(200, flightHtml([
    ['3a', highlight],
    ['20', profileView(flightProfile(active))],
    ['22', ['$', '$L30', null, { panel: { playback: storyEntry(items)[3].entry.playback } }]],
  ]));
  assert.equal(moved.snaps.length, 3);
}
// The page said there is a story but did not carry it (a page cut short): checked again soon.
{
  const page = parseProfilePage(200, flightHtml([
    ['20', profileView(flightProfile({ lastSnapId: FLIGHT_IDS.newest, snapCount: 163, postedAtMs: 1796595212104 }))],
    ['3a', highlight],
  ]));
  assert.equal(page.status, 'error');
  assert.equal(page.error, 'story not in the page');
  assert.equal(page.profile.title, 'وقت التحليهـ');
}
// No story now: ok, nothing queued; Highlights are never read.
{
  const page = parseProfilePage(200, flightHtml([['20', profileView(flightProfile(null))], ['3a', highlight]]));
  assert.equal(page.status, 'ok');
  assert.equal(page.snaps.length, 0);
}
// A business in the simplified view (mazaya.t): public, no story.
assert.deepEqual(parseProfilePage(200, flightHtml([['22', profileView('$undefined')]])), { status: 'ok', profile: null, snaps: [], spotlight: [] });
// A personal account; no such account.
assert.equal(parseProfilePage(200, flightHtml([['22', profileView('$undefined', 'personal')]])).status, 'not_public');
assert.equal(parseProfilePage(200, flightHtml([['22', profileView('$undefined', '$undefined')]])).status, 'not_found');
assert.equal(parseProfilePage(200, flightHtml([['22', ['$', 'div', null, {}]]])).error, 'no page data (HTTP 200)');
{
  // Rows: JSON rows kept in order, text rows skipped by their byte length.
  const rows = flightRows(flightHtml([['1', 'نص ✓'], ['2', { a: 1 }], ['3', 'x\ny'], ['4', [2]]]));
  assert.deepEqual(rows, [{ a: 1 }, [2]]);
}

// --- video frames --------------------------------------------------------------------------
function fakeMp4(durationSec, timescale = 1000) {
  const bytes = new Uint8Array(64);
  bytes.set([0x6d, 0x76, 0x68, 0x64], 8); // 'mvhd' at 8, version 0 at 12
  const view = new DataView(bytes.buffer);
  view.setUint32(12 + 12, timescale);
  view.setUint32(12 + 16, Math.round(durationSec * timescale));
  return bytes;
}
assert.equal(mp4DurationSec(fakeMp4(10.032)), 10.032);
assert.equal(mp4DurationSec(new Uint8Array(100)), null);
assert.deepEqual(frameTimes(3.2), [0.5, 1.5, 2.5]);
assert.deepEqual(frameTimes(0.7), [0.5]);
assert.equal(frameTimes(60).length, 15);
assert.ok(frameTimes(60).every((t) => t < 60));
assert.equal(frameTimes(null).length, 10);
assert.deepEqual(frameTimes(10, 0), []);

// --- readings --------------------------------------------------------------------------------
{
  const offers = parseSnapReading(JSON.stringify({ offers: [
    { name: 'لبنة تركية', price: 11.5, was_price: 27.75, count: 1 },
    { name: 'جبنة', price: '6.90', was_price: 5, count: 4, unit: 'حبة' },
    { name: 'bad', price: 0 },
    { name: 'huge', price: 99999 },
    { name: 'x', price: 3, count: 500, brand: 'null' },
  ] }));
  assert.deepEqual(offers.map((o) => [o.price, o.wasPrice, o.count]), [[11.5, 27.75, 1], [6.9, null, 4], [3, null, 1]]);
  assert.equal(offers[2].brand, null);
  // 24 cans in one carton (7up, measured): pieces, not 24 cartons; 2 cartons stay cartons.
  const packs = parseSnapReading({ offers: [
    { name: '7up', price: 20.7, count: 24, unit: 'كرتون' },
    { name: 'جبنة شيدر', price: 15, count: 2, unit: 'كراتين' },
  ] });
  assert.deepEqual(packs.map((o) => [o.count, o.unit]), [[24, null], [2, 'كراتين']]);
  // A weight or money word as the unit: the "count" was a size (measured).
  const sizes = parseSnapReading({ offers: [
    { name: 'Loacker', price: 2.5, count: 45, unit: 'جرام' },
    { name: 'tenders', price: '37,5', count: 2.5, unit: 'ريال', size: '2.5 كجم' },
    { name: 'x', price: '١١٫٥', count: 2.5, unit: null },
  ] });
  assert.deepEqual(sizes.map((o) => [o.price, o.count, o.unit, o.size]), [[2.5, 1, null, '45 جرام'], [37.5, 1, null, '2.5 كجم'], [11.5, 1, null, null]]);
  assert.equal(parseSnapReading('not json'), null);
  assert.deepEqual(parseSnapReading('```json\n{"offers":[]}\n```'), []);
}

// No list of example prices: the reader copied "20.70" from one (measured).
assert.ok(!SNAP_READ_PROMPT.includes('20.70'));
assert.ok(!/\d/.test(PRICES_PROMPT), 'a number in the blind check');

// The blind check is not told the price: it lists what it sees, and a price
// counts only when the check lists it with words that show it.
assert.equal(priceListed('{"prices":[{"price":11.5,"words":"لبنة ١١٫٥ ريال"}]}', 11.5), true);
assert.equal(priceListed({ prices: [{ price: 20.7, words: '٢٠٫٧٠ ريال' }] }, 20.7), true);
assert.equal(priceListed({ prices: [{ price: 1, words: '1 ريال' }] }, 1), true);
assert.equal(priceListed({ prices: [{ price: 23, words: 'منذ ٢٣' }] }, 23), false); // the story's "23 h ago" (measured)
assert.equal(priceListed({ prices: [{ price: '15 ريال', words: 'ب 15 ريال فقط' }] }, 15), true); // a price as text (measured)
assert.equal(priceListed({ prices: [{ price: '6,90', words: 'ب 6,90 ريال فقط' }] }, 6.9), true);
assert.equal(priceListed({ prices: [{ price: '11.50', words: 'ريال فقط' }] }, 11.5), true); // listed, words miss it (measured)
assert.equal(priceListed({ prices: [{ price: '2.5 كجم', words: '' }] }, 2.5), false);
assert.equal(priceListed({ prices: [{ price: 9.99, words: '9.99 ريال' }] }, 6.9), false); // another price
assert.equal(priceListed({ prices: [{ price: 2.5, words: '2,5 كجم ب 37,5' }] }, 2.5), false); // a weight (measured)
assert.equal(priceListed({ prices: [{ price: 37.5, words: '2,5 كجم ب 37,5' }] }, 37.5), true);
assert.equal(priceListed({ prices: [] }, 6.9), false);
assert.equal(priceListed('{"printed":true,"words":"6.9"}', 6.9), false);
assert.equal(priceListed('garbage', 6.9), false);
// A price that is another offer's printed size is that size (measured: 2.5 from "2,5 كجم").
assert.deepEqual(dropSizeTwins([{ price: 37.5, size: '2,5 كجم' }, { price: 2.5, size: null }]).map((o) => o.price), [37.5]);
assert.deepEqual(dropSizeTwins([{ price: 10, size: '10 كيلو' }]).map((o) => o.price), [10]); // its own size
assert.deepEqual(dropSizeTwins([{ price: 5, size: '5 حبات' }, { price: 5, size: null }]).length, 2); // pieces, not a weight

// Two readings of a photo agree on a price; an old price needs both.
{
  const agreed = agreePhoto(
    [{ name: 'لبنة تركية', price: 11.5, wasPrice: 14, count: 1 }, { name: 'شاي', price: 8, count: 1 }],
    [{ name: 'لبنة', price: 11.5, wasPrice: null, count: 1 }, { name: 'قهوة', price: 9, count: 1 }],
  );
  assert.deepEqual(agreed.map((o) => [o.name, o.price, o.wasPrice]), [['لبنة تركية', 11.5, null]]);
  assert.deepEqual(agreePhoto(null, []), []);
}
// A price that is another offer's crossed-out price is that tag, not a product.
assert.deepEqual(dropOldPriceTwins([{ price: 10, wasPrice: 15 }, { price: 15, wasPrice: null }]).map((o) => o.price), [10]);

// Video frames: two frames agree; a single-frame price goes back for one more look.
{
  const { accepted, single } = groupFrames([
    [{ name: 'شوكولاتة', price: 12.5, count: 1, wasPrice: 20 }],
    [{ name: 'شوكولاته جالكسي', price: 12.5, count: 1, wasPrice: 20 }],
    [{ name: 'قهوة', price: 30, count: 2 }],
    null,
  ]);
  assert.deepEqual(accepted.map((o) => [o.price, o.frame, o.votes, o.wasPrice]), [[12.5, 0, 2, 20]]);
  assert.deepEqual(single.map((o) => [o.price, o.frame, o.count]), [[30, 2, 2]]);
}
// The month's frames, paced to last it.
{
  const at = new Date('2026-11-06T00:00:00Z'); // 25 days left
  assert.equal(pacedFrames({ used: 789, videosPerDay: 48, at }), 3); // 4,211 left / 1,200 videos
  assert.equal(pacedFrames({ used: 789, videosPerDay: 4, at }), 15); // few videos: the full 15
  assert.equal(pacedFrames({ used: 789, videosPerDay: 20, at }), 8);
  assert.equal(pacedFrames({ used: 789, videosPerDay: 500, at }), 3); // never fewer than 3 …
  assert.equal(pacedFrames({ used: 4998, videosPerDay: 1, at }), 2); // … unless that is all that is left
  assert.equal(pacedFrames({ used: 5000, videosPerDay: 0, at }), 0);
  assert.equal(pacedFrames({ used: 0, videosPerDay: 0, at }), 15); // no videos yet
  assert.equal(pacedFrames({ used: 4900, videosPerDay: 48, at: new Date('2026-11-30T23:00:00Z') }), 15); // the last hour
}
// Two products at one price, each seen in two frames, stay two offers.
{
  const { accepted } = groupFrames([
    [{ name: 'لبنة', price: 11.5, count: 1 }, { name: 'زيتون', price: 11.5, count: 1 }],
    [{ name: 'لبنة', price: 11.5, count: 1 }, { name: 'زيتون اسود', price: 11.5, count: 1 }],
  ]);
  assert.deepEqual(accepted.map((o) => o.name), ['لبنة', 'زيتون']);
}
// One product the two copies named differently (the caption, the jar) stays one offer.
{
  const { accepted } = groupFrames([
    [{ name: 'شو شو عصار', names: ['شو شو عصار'], price: 5.9, count: 1 }],
    [{ name: 'Chocolate Paste', names: ['Chocolate Paste'], price: 5.9, count: 1 }],
    [{ name: 'Chocolate Paste', names: ['شو شو عصار'], price: 5.9, count: 1 }],
    [{ name: 'شو شو عصار', names: ['شو شو عصار'], price: 5.9, count: 1 }],
  ]);
  assert.deepEqual(accepted.map((o) => [o.name, o.price, o.votes]), [['شو شو عصار', 5.9, 4]]);
  assert.ok(accepted[0].names.includes('Chocolate Paste'));
}

// --- names: one deal or two ------------------------------------------------------------------
assert.equal(similarNames('لبنة تركية', 'لبنة'), true);
assert.equal(similarNames('اللبنة التركية', 'لبنه تركيه'), true);
assert.equal(similarNames('عرض لبنة', 'عرض زيتون'), false); // "عرض" says nothing
assert.equal(similarNames('', null), true);
assert.equal(similarNames('', 'لبنة'), false);
assert.equal(sameDeal({ name: 'لبنة', price: 11.5, count: 1 }, { name: 'لبنة تركية', price: 11.5, count: 1 }), true);
assert.equal(sameDeal({ name: 'لبنة', price: 11.5, count: 1 }, { name: 'لبنة', price: 11.5, count: 2 }), false);
assert.equal(sameDeal({ name: 'لبنة', price: 11.5, count: 1 }, { name: 'لبنة', price: 9.99, count: 1 }), false);
assert.equal(sameProduct({ name: 'لبنة تركية', count: 1, size: '400 جرام' }, { name: 'اللبنة التركيه', count: 1, size: '400 جرام' }), true);
assert.equal(sameProduct({ name: 'لبنة تركية', count: 1, size: '400 جرام' }, { name: 'لبنة', count: 1, size: '400 جرام' }), false);
assert.equal(sameProduct({ name: 'لبنة تركية', count: 1, size: '400 جرام' }, { name: 'لبنة تركية', count: 1, size: '800 جرام' }), false);
// A shop's slogan and its own name say nothing about the product (TUC merged into Pillsbury, measured).
assert.equal(similarNames('عروض للحلويات والمواد الغذائية بيلسبري', 'بسكويت تك عروض للحلويات والمواد الغذائية'), false);
assert.equal(sameDeal({ name: 'عروض للحلويات والمواد الغذائية', price: 11.5, count: 3 }, { name: 'عروض للحلويات', price: 11.5, count: 3 }), false);
{
  const shop = shopWords('بشائر العروض للمواد الغذائية');
  assert.deepEqual([...shop], ['بشائر']);
  assert.equal(similarNames('بشائر لبنة', 'بشائر زيتون'), true);
  assert.equal(similarNames('بشائر لبنة', 'بشائر زيتون', shop), false);
  assert.equal(sameDeal({ name: 'لبنة بشائر', price: 9, count: 1 }, { name: 'لبنة', price: 9, count: 1 }, shop), true);
}

// --- names and sizes: printed, or not shown ------------------------------------------------
{
  // Measured 2026-11-05: Almarai chicken strips read as strawberry jam.
  const strips = 'استربس المراعي وزن 2,5 كجم ب 37,5 ريال فقط\nPremier Chef Coated Chicken Tenders';
  assert.equal(printedName('مربى الفراولة', strips), null);
  assert.equal(printedName('استربس المراعي', strips), 'استربس المراعي');
  assert.equal(printedName('Coated Chicken Tenders', strips), 'Coated Chicken Tenders');
  assert.equal(printedName('شوكلاتة كادبوري بابل', 'فقط ب 1 ريال شوكولاته كادبوري بابلي'), 'شوكلاتة كادبوري بابل'); // copying slips
  // Only the printed words are shown (measured: "حلوى" = candy, on onion rings).
  assert.equal(printedName('حلوى حلقات البصل (Onion Rings)', 'حلقات بصل مقرمشة Onion Rings'), 'حلقات البصل (Onion Rings)');
  assert.equal(printedName('عصير الليمون', 'خليط الكيك بنكهة الليمون'), 'الليمون');
  assert.equal(printedName('مكعبات الغسيل', 'علكة تريدا الأصلية 3 كراتين ب 11.50'), null); // gum, read as washing cubes
  // The same word in the other script (measured: Cheetos, Cadbury, Davidoff).
  assert.equal(printedName('شيتوس جبن شيدر جالابينو', 'Cheetos REAL CHEESE! cheddar jalapeño'), 'شيتوس شيدر جالابينو');
  assert.equal(printedName('كادبوري سيليكشنز', 'Cadbury Selections 40 PREMIUM MINIATURES'), 'كادبوري سيليكشنز');
  assert.equal(printedName('قهوة دافيدوف - Davidoff - The Espresso 57', 'قهوة دافيدوف DAVIDOFF THE ESPRESSO 57'), 'قهوة دافيدوف Davidoff Espresso');
  // The shop's own name, even misspelt, and bare numbers are never the product.
  const shop = shopWords('بشائر العروض للمواد الغذائية');
  assert.equal(printedName('بشار العروض دبس فليفلة حار', 'بشار العروض دبس فليفلة حار 9.8 ريال', shop), 'دبس فليفلة حار');
  assert.equal(printedName('5 منتجات من هانتيرز', 'HUNTER’S Gourmet الحبه ب 5 ريال فقط'), 'هانتيرز');
  assert.equal(printedName('الحلوى 45 جرام', 'للحبة 2.5 ريال 45 جرام Loacker'), null); // a weight is not a name (measured)
  assert.equal(printedName('', 'anything'), null);
  assert.equal(printedName('لبنة', ''), null);
  assert.equal(sizePrintedIn('2.5 كجم', strips), true);
  assert.equal(sizePrintedIn('45 جرام', 'Loacker 45g'), true);
  assert.equal(sizePrintedIn('100 جرام', strips), false);
  // Two copies: a word one copy added on its own is not printed (measured:
  // "مربى الطماطم" in one copy of five, under "معجون الطماطم").
  const paste = ['مربى الطماطم\nمعجون الطماطم 3 ريال', 'معجون الطماطم 3 ريال'];
  assert.equal(printedName('مربى الطماطم', paste), 'الطماطم');
  assert.equal(printedName('معجون الطماطم', paste), 'معجون الطماطم');
  assert.equal(printedName('مربى', paste), null);
  assert.equal(sizePrintedIn('3 كجم', ['3 كجم', 'ريال']), false);
  assert.equal(sizePrintedIn('3 كجم', ['3 كجم', '3 ريال']), true);
  assert.equal(parseText('{"text":"a\\nb"}'), 'a\nb');
  assert.equal(parseText({ text: ['a', 'b'] }), 'a\nb');
  assert.equal(parseText({ text: [{ line: 'a' }, { text: 'b', lang: 'ar' }] }), 'a\nb\nar');
  assert.equal(parseText({ lines: ['a'] }), 'a');
  assert.equal(parseText('nope'), 'nope');
}

// --- the shop's picture: its logo, or not ----------------------------------------------------
assert.equal(parsePictureKind('{"kind": "logo"}'), 'logo');
assert.equal(parsePictureKind('{"kind":"Snapchat"}'), 'snapchat');
assert.equal(parsePictureKind('{"kind":"banner"}'), null);
assert.equal(parsePictureKind('no json'), null);
assert.equal(largePicture('https://cf-st.sc-cdn.net/aps/bolt/aHR0c._RS0,90_FMjpeg'), 'https://cf-st.sc-cdn.net/aps/bolt/aHR0c._RS0,400_FMjpeg');
assert.equal(largePicture('https://p/pic.jpg'), 'https://p/pic.jpg');

// --- the tick, end to end on the real schema ---------------------------------------------------
const enc = (text) => new TextEncoder().encode(text);
const dec = (bytes) => new TextDecoder().decode(bytes);

// What each picture shows, keyed by its bytes. `reads` = the reading prompt's
// replies (in turn), `printed` = the prices the blind check lists, with their words.
const PICTURES = {
  'IMG:labneh': { reads: [[{ name: 'لبنة تركية', price: 11.5, count: 1 }]], printed: { 11.5: 'لبنة تركية ١١٫٥' } },
  // The name is the reader's guess: nothing in the picture prints it.
  'IMG:labneh-again': { reads: [[{ name: 'لبنه تركيه', price: 11.5, count: 1 }]], printed: { 11.5: '11.5 ريال' } },
  'IMG:labneh-cheaper': { reads: [[{ name: 'لبنة تركية', price: 9.99, count: 1 }]], printed: { 9.99: '9.99' } },
  'IMG:labneh-cheaper-2': { reads: [[{ name: 'لبنة تركية', price: 9.99, count: 1 }]], printed: { 9.99: '9.99 ريال' } },
  'IMG:ad': { reads: [[]], printed: {} },
  // The mozzarella case (measured): both readings say 6.9, nothing is printed.
  'IMG:mozzarella': { reads: [[{ name: 'جبنة موزاريلا', price: 6.9, count: 1 }]], printed: {} },
  'FRAME:0.5': { reads: [[{ name: 'شوكولاتة', price: 12.5, count: 1 }]], printed: { 12.5: '12.5' } },
  'FRAME:1.5': { reads: [[{ name: 'شوكولاته جالكسي', price: 12.5, count: 1 }]], printed: { 12.5: '12.5' } },
  'FRAME:2.5': { reads: [[{ name: 'قهوة', price: 30, count: 2, unit: 'علبة' }]], printed: { 30: '2 علبة بـ 30' } },
  // Shop pictures: the logo-or-name call.
  'PIC:logo': { kind: 'logo' },
  'PIC:snapcode': { kind: 'snapchat' },
};

function createAsk({ rateLimitOn = null } = {}) {
  const calls = [];
  const ask = async (text, image) => {
    const key = dec(image.bytes);
    calls.push({ key, kind: text === PICTURE_PROMPT ? 'picture' : text === PRICES_PROMPT ? 'confirm' : text === TEXT_PROMPT ? 'text' : 'read' });
    if (rateLimitOn && key === rateLimitOn) {
      const err = new Error('mistral 429: rate limit exceeded');
      err.status = 429;
      throw err;
    }
    const picture = PICTURES[key];
    assert.ok(picture, `unexpected picture ${key}`);
    if (text === PICTURE_PROMPT) return JSON.stringify({ kind: picture.kind });
    if (text === TEXT_PROMPT) return JSON.stringify({ text: picture.text ?? Object.values(picture.printed || {}).join('\n') });
    if (text === PRICES_PROMPT) {
      return JSON.stringify({ prices: Object.entries(picture.printed).map(([price, words]) => ({ price: Number(price), words })) });
    }
    return JSON.stringify({ offers: picture.reads[0] });
  };
  return { ask, calls };
}

function createFetch(state) {
  return async (url) => {
    if (url.startsWith('https://www.snapchat.com/@')) {
      const username = decodeURIComponent(url.split('/@')[1]);
      if (state.blocked?.has(username)) return new Response('', { status: 403 });
      return new Response(pageHtml(publicProfile(state.stories[username] || [], state.picture)), { status: 200 });
    }
    const body = state.media[url];
    if (!body) return new Response('', { status: 404 });
    return new Response(body, { status: 200, headers: { 'content-type': url.includes('video') ? 'video/mp4' : 'image/jpeg' } });
  };
}

const fakeMedia = {
  input() {
    let time = null;
    const chain = {
      transform: () => chain,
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
  async put(key, bytes) {
    this.objects.set(key, bytes);
  },
};

const fixture = createSqliteD1(['schema.sql']);
try {
  const store = createMinimartStore(fixture.db);
  let nowMs = Date.parse('2026-11-04T09:00:00Z');
  const now = () => new Date(nowMs);
  const sec = (iso) => Math.floor(Date.parse(iso) / 1000);
  const video = new Uint8Array([...fakeMp4(3.2), ...enc('video')]);
  const state = {
    stories: {
      't.sshoco': [
        snapEntry('s-labneh', 0, sec('2026-11-04T07:00:00Z'), 'https://cdn/labneh'),
        snapEntry('s-ad', 0, sec('2026-11-04T07:10:00Z'), 'https://cdn/ad'),
        snapEntry('s-mozz', 0, sec('2026-11-04T07:20:00Z'), 'https://cdn/mozz'),
        snapEntry('s-video', 1, sec('2026-11-04T07:30:00Z'), 'https://cdn/video'),
      ],
    },
    media: {
      'https://cdn/labneh': enc('IMG:labneh'),
      'https://cdn/ad': enc('IMG:ad'),
      'https://cdn/mozz': enc('IMG:mozzarella'),
      'https://cdn/video': video,
      'https://p/pic.jpg': enc('PIC:logo'),
      'https://p/snapcode.jpg': enc('PIC:snapcode'),
    },
  };
  await store.addShop('t.sshoco', now().toISOString());

  // Day 1: the story is read; the ad and the made-up price leave nothing.
  const day1 = createAsk();
  let report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: day1.ask, fetchImpl: createFetch(state), now });
  assert.deepEqual(report.checked, [{ shop: 't.sshoco', status: 'ok', snaps: 4, added: 4, picture: 'logo' }]);
  let [shop] = await store.listShops();
  assert.equal(shop.logo, 'https://p/pic.jpg'); // the tile shows the logo
  assert.equal(report.read, 4);
  assert.equal(report.frames, 3);
  let live = await store.liveOffers(now().toISOString());
  assert.deepEqual(live.map((o) => [o.name, o.price, o.count]).sort(), [
    ['شوكولاتة', 12.5, 1],
    ['قهوة', 30, 2],
    ['لبنة تركية', 11.5, 1],
  ]);
  // Ad: one reading and no second call. Mozzarella: read twice, refused by the confirmation.
  assert.equal(day1.calls.filter((c) => c.key === 'IMG:ad').length, 1);
  assert.deepEqual(day1.calls.filter((c) => c.key === 'IMG:mozzarella').map((c) => c.kind), ['read', 'read', 'confirm']);
  const labneh = live.find((o) => o.price === 11.5);
  assert.equal(labneh.imageKey, 'minimarts/t.sshoco/s-labneh-photo.jpg');
  assert.ok(bucket.objects.has(labneh.imageKey));
  assert.equal(labneh.expiresAt, new Date(Date.parse('2026-11-04T07:00:00Z') + OFFER_TTL_MS).toISOString());
  const firstSeen = labneh.createdAt;

  // Nothing new: the next fire before the 2 h check reads nothing.
  nowMs += 60 * 1000;
  report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: createAsk().ask, fetchImpl: createFetch(state), now });
  assert.equal(report.checked.length, 0);
  assert.equal(report.read, 0);

  // Day 3, the 24 h story long gone: the SAME file posted again is not read.
  nowMs = Date.parse('2026-11-06T09:00:00Z');
  state.stories['t.sshoco'] = [snapEntry('s-labneh-2', 0, sec('2026-11-06T08:00:00Z'), 'https://cdn/labneh-2')];
  state.media['https://cdn/labneh-2'] = enc('IMG:labneh');
  const day3 = createAsk();
  report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: day3.ask, fetchImpl: createFetch(state), now });
  assert.equal(report.repeats, 1);
  assert.equal(day3.calls.length, 0); // nor the same picture again
  [shop] = await store.listShops();
  assert.equal(shop.logo, 'https://p/pic.jpg');
  live = await store.liveOffers(now().toISOString());
  let again = live.find((o) => o.price === 11.5);
  assert.equal(live.filter((o) => o.price === 11.5).length, 1);
  assert.equal(again.reposts, 1);
  assert.equal(again.lastPostedAt, '2026-11-06T08:00:00.000Z');
  assert.equal(again.expiresAt, new Date(Date.parse('2026-11-06T08:00:00Z') + OFFER_TTL_MS).toISOString());
  assert.equal(again.createdAt, firstSeen); // not "new" again

  // Day 12: a new photo of the same deal (the first one has expired) is the same offer, shown again.
  nowMs = Date.parse('2026-11-16T09:00:00Z');
  assert.equal((await store.liveOffers(now().toISOString())).some((o) => o.price === 11.5), false);
  state.stories['t.sshoco'] = [snapEntry('s-labneh-3', 0, sec('2026-11-16T08:00:00Z'), 'https://cdn/labneh-3')];
  state.media['https://cdn/labneh-3'] = enc('IMG:labneh-again');
  report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: createAsk().ask, fetchImpl: createFetch(state), now });
  assert.equal(report.offers, 0);
  assert.equal(report.reposted, 1);
  live = await store.liveOffers(now().toISOString());
  assert.deepEqual(live.map((o) => [o.id, o.reposts, o.createdAt]), [[labneh.id, 2, firstSeen]]);

  // Day 13: the same product at a new price replaces the older offer.
  nowMs = Date.parse('2026-11-17T09:00:00Z');
  state.stories['t.sshoco'] = [snapEntry('s-labneh-4', 0, sec('2026-11-17T08:00:00Z'), 'https://cdn/labneh-4')];
  state.media['https://cdn/labneh-4'] = enc('IMG:labneh-cheaper');
  state.picture = 'https://p/snapcode.jpg'; // the shop swapped its logo for its Snapcode
  report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: createAsk().ask, fetchImpl: createFetch(state), now });
  assert.equal(report.offers, 1);
  [shop] = await store.listShops();
  assert.equal(report.checked[0].picture, 'snapchat');
  assert.equal(shop.logo, null); // the tile shows the shop's name
  assert.equal(shop.pictureKind, 'snapchat');
  live = await store.liveOffers(now().toISOString());
  assert.deepEqual(live.map((o) => [o.name, o.price, o.reposts]), [['لبنة تركية', 9.99, 0]]);

  // A spent key window: the snap stays queued and the fire stops.
  nowMs = Date.parse('2026-11-17T12:00:00Z');
  state.stories['t.sshoco'] = [snapEntry('s-rate', 0, sec('2026-11-17T11:00:00Z'), 'https://cdn/rate')];
  state.media['https://cdn/rate'] = enc('IMG:labneh-cheaper-2');
  report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: createAsk({ rateLimitOn: 'IMG:labneh-cheaper-2' }).ask, fetchImpl: createFetch(state), now });
  assert.equal(report.yielded, 'rate_limited');
  assert.equal((await store.pendingSnaps(5)).map((s) => s.snapId).join(), 's-rate');
  report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: createAsk().ask, fetchImpl: createFetch(state), now });
  assert.equal(report.read, 1);
  assert.equal(report.reposted, 1); // the same 9.99 deal, posted again
  assert.equal((await store.pendingSnaps(5)).length, 0);

  // Blocked (403): recorded, and the shop waits 6 h — never worked around.
  nowMs = Date.parse('2026-11-18T09:00:00Z');
  state.blocked = new Set(['t.sshoco']);
  report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: createAsk().ask, fetchImpl: createFetch(state), now });
  assert.deepEqual(report.checked.map((c) => c.status), ['blocked']);
  [shop] = await store.listShops();
  assert.equal(shop.status, 'blocked');
  assert.equal(shop.nextCheckAt, new Date(nowMs + BLOCKED_RETRY_MS).toISOString());

  // A gone media file fails the snap at once; a removed shop leaves the page.
  state.blocked = new Set();
  nowMs += BLOCKED_RETRY_MS;
  state.stories['t.sshoco'] = [snapEntry('s-gone', 0, sec('2026-11-18T14:00:00Z'), 'https://cdn/gone')];
  report = await runMinimartTick({ store, bucket, media: fakeMedia, ask: createAsk().ask, fetchImpl: createFetch(state), now });
  assert.equal(report.failed, 1);
  [shop] = await store.listShops();
  assert.equal(shop.status, 'ok');
  assert.equal(await store.removeShop('t.sshoco'), true);
  assert.equal((await store.liveOffers(new Date(Date.parse('2026-11-18T16:00:00Z')).toISOString())).length, 0);
  assert.equal((await store.listShops()).length, 0);
  // The month's frames: the one video's three cuts.
  assert.equal(await store.framesSince('2026-11-01T00:00:00.000Z'), 3);
  const pace = await store.videoPace('2026-11-01T00:00:00.000Z');
  assert.equal(pace.videos, 1);
  assert.ok(pace.firstSeen.startsWith('2026-11-'));
} finally {
  fixture.close();
}

// No video binding (or the month's frames spent): a video is read from its cover.
{
  const calls = [];
  const result = await readSnap(
    { snapId: 'v', mediaType: 'video', mediaUrl: 'https://cdn/video', previewUrl: 'https://cdn/cover' },
    {
      ask: async (text, image) => {
        calls.push(dec(image.bytes));
        if (text === TEXT_PROMPT) return '{"text":"12.5 ريال"}';
        return text === PRICES_PROMPT
          ? '{"prices":[{"price":12.5,"words":"12.5"}]}'
          : '{"offers":[{"name":"شوكولاتة","price":12.5,"count":1}]}';
      },
      media: null,
      fetchImpl: async (url) => new Response(enc(url === 'https://cdn/cover' ? 'COVER' : 'VIDEO'), { status: 200 }),
    },
  );
  assert.deepEqual(result.offers.map((o) => [o.price, o.image.ref]), [[12.5, 'cover']]);
  // Two readings, the price check, two copies of the text: the name is not printed.
  assert.deepEqual(calls, ['COVER', 'COVER', 'COVER', 'COVER', 'COVER']);
  assert.deepEqual([result.offers[0].name, result.offers[0].shownName], ['شوكولاتة', '']);
}

// The first reading's name is a guess, the second's is printed: the printed one.
{
  const reads = [
    '{"offers":[{"name":"مربى الفراولة","price":37.5,"count":1,"size":"2.5 كجم"}]}',
    '{"offers":[{"name":"استربس المراعي","price":37.5,"count":1,"size":"100 جرام"}]}',
  ];
  const result = await readSnap(
    { snapId: 'p', mediaType: 'image', mediaUrl: 'https://cdn/strips' },
    {
      ask: async (text) => {
        if (text === TEXT_PROMPT) return JSON.stringify({ text: 'استربس المراعي وزن 2,5 كجم ب 37,5 ريال فقط' });
        if (text === PRICES_PROMPT) return '{"prices":[{"price":"37,5","words":"ب 37,5 ريال فقط"}]}';
        return reads.shift();
      },
      fetchImpl: async () => new Response(enc('STRIPS'), { status: 200 }),
    },
  );
  assert.deepEqual(result.offers.map((o) => [o.name, o.shownName, o.size, o.sizePrinted, o.names]), [['استربس المراعي', 'استربس المراعي', '2.5 كجم', 1, undefined]]);
}

console.log('minimarts.test.mjs OK');
