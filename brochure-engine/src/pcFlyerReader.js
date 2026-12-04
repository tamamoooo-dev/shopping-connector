// pcFlyerReader.js — what the engine does with a website flyer the PC read
// (routes /flyers/reader/*, engine.js; the whole flow: pcFlyer.js).
//
//   pcFlyerStatus  -> is this flyer read already? which pages are stored?
//   savePcFlyerPage -> one page: its picture, its confirmed offers, their crops
//   finishPcFlyer   -> every page is stored: the flyer's package + the index
//
// Pages arrive one by one (the PC reads two at once), so nothing shared is
// rewritten per page: each page has its own JSON next to its picture, and
// "done" gathers them into package.json. Re-posting is harmless: the same
// keys are written again.

import {
  PC_FLYER_MAX_OFFERS_A_PAGE, PC_FLYER_MAX_PAGES, flyerBase, flyerCropKey, flyerDates, flyerIndexKey,
  flyerPackageKey, flyerPageKey, flyerPageOffersKey, isSafePart, storedPageOffer,
} from './pcFlyer.js';

export const PC_FLYER_PAGE_MAX_BYTES = 8 * 1024 * 1024;
export const PC_FLYER_CROP_MAX_BYTES = 2 * 1024 * 1024;
export const PC_FLYER_INDEX_KEEP = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const enc = new TextEncoder();

const decode = (obj) => {
  if (!obj?.bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(obj.bytes));
  } catch {
    return null;
  }
};
const putJson = (objectStore, key, value) =>
  objectStore.put(key, enc.encode(JSON.stringify(value)), { contentType: 'application/json' });

function jpegBytes(b64, max) {
  if (typeof b64 !== 'string' || !b64) return null;
  let bytes;
  try {
    bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  return bytes.length >= 100 && bytes.length <= max && bytes[0] === 0xff && bytes[1] === 0xd8 ? bytes : null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

// The store, region and flyer a request names -> { store, region, flyerRef }
// or { error }. Only a registered store whose region reads a website flyer.
export function pcFlyerTarget(registry, { store, region, flyer }) {
  const regionConfig = registry?.[store]?.regions?.[region];
  if (!regionConfig?.pcFlyer) return { error: `No website flyer for '${store}/${region}'.` };
  if (!isSafePart(flyer)) return { error: "Bad 'flyer'." };
  return { store, region, flyerRef: flyer };
}

async function storedPages(objectStore, base, pageCount) {
  const pages = [];
  for (let index = 0; index < pageCount; index += 1) {
    const page = decode(await objectStore.get(flyerPageOffersKey(base, index)));
    if (page) pages.push(page);
  }
  return pages;
}

export async function pcFlyerStatus(objectStore, target) {
  const base = flyerBase(target.store, target.region, target.flyerRef);
  const pkg = decode(await objectStore.get(flyerPackageKey(base)));
  if (pkg?.complete === true) {
    return { done: true, pages: pkg.pages.map((p) => p.index), pageCount: pkg.pages.length, validTo: pkg.validTo };
  }
  const first = decode(await objectStore.get(flyerPageOffersKey(base, 0)));
  const pageCount = Math.min(PC_FLYER_MAX_PAGES, Number(first?.pageCount) || 0);
  // Page 0 may be missing while others are stored: look up to the most pages.
  const pages = await storedPages(objectStore, base, pageCount || PC_FLYER_MAX_PAGES);
  return {
    done: false,
    pages: pages.map((p) => p.index),
    pageCount: pageCount || pages[0]?.pageCount || null,
    dates: pages.map((p) => p.dates).filter(Boolean),
  };
}

// One posted page -> { ok, offers, skipped } or { error }.
export async function savePcFlyerPage(objectStore, target, body, { now = new Date() } = {}) {
  const index = Number(body?.index);
  const pageCount = Number(body?.pageCount);
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > PC_FLYER_MAX_PAGES) return { error: "Bad 'pageCount'." };
  if (!Number.isInteger(index) || index < 0 || index >= pageCount) return { error: "Bad 'index'." };
  const image = jpegBytes(body?.image, PC_FLYER_PAGE_MAX_BYTES);
  if (!image) return { error: "'image' is not a JPEG page." };
  const base = flyerBase(target.store, target.region, target.flyerRef);
  const offers = [];
  let skipped = 0;
  const seen = new Set();
  for (const raw of (Array.isArray(body?.offers) ? body.offers : []).slice(0, PC_FLYER_MAX_OFFERS_A_PAGE)) {
    const offer = storedPageOffer(raw, index);
    const crop = jpegBytes(raw?.crop, PC_FLYER_CROP_MAX_BYTES);
    if (!offer || !crop || seen.has(offer.k)) {
      skipped += 1;
      continue;
    }
    seen.add(offer.k);
    await objectStore.put(flyerCropKey(base, index, offer.k), crop, { contentType: 'image/jpeg' });
    offers.push(offer);
  }
  await objectStore.put(flyerPageKey(base, index), image, { contentType: 'image/jpeg' });
  // The page's JSON last: it says the page is stored.
  await putJson(objectStore, flyerPageOffersKey(base, index), {
    index,
    pageCount,
    dates: typeof body?.dates === 'string' ? body.dates.slice(0, 80) : null,
    offers,
    savedAt: now.toISOString(),
  });
  return { ok: true, offers: offers.length, skipped };
}

function validRange(from, to) {
  if (!ISO_DAY.test(from || '') || !ISO_DAY.test(to || '')) return false;
  const span = Date.parse(to) - Date.parse(from);
  return span >= 0 && span <= 31 * DAY_MS;
}

// Every page stored -> the flyer's package and its line in the index.
// -> { ok, package: { pages, offers, validFrom, validTo } } or { error }.
export async function finishPcFlyer(objectStore, target, body, { now = new Date() } = {}) {
  const pageCount = Number(body?.pageCount);
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > PC_FLYER_MAX_PAGES) return { error: "Bad 'pageCount'." };
  let pdfUrl;
  try {
    pdfUrl = new URL(String(body?.pdfUrl || ''));
  } catch {
    return { error: "Bad 'pdfUrl'." };
  }
  if (pdfUrl.protocol !== 'https:') return { error: "Bad 'pdfUrl'." };
  const base = flyerBase(target.store, target.region, target.flyerRef);
  const pages = await storedPages(objectStore, base, pageCount);
  if (pages.length !== pageCount) {
    return { error: `Only ${pages.length} of ${pageCount} pages are stored.`, missing: pageCount - pages.length };
  }
  for (const page of pages) {
    if (!(await objectStore.get(flyerPageKey(base, page.index)))) return { error: `Page ${page.index} has no picture.` };
  }
  // The printed dates the PC found; else the pages' own; else a week from now.
  let { validFrom, validTo } = body || {};
  if (!validRange(validFrom, validTo)) ({ validFrom, validTo } = flyerDates(pages.map((p) => p.dates)));
  if (!validRange(validFrom, validTo)) {
    validFrom = now.toISOString().slice(0, 10);
    validTo = new Date(now.getTime() + 6 * DAY_MS).toISOString().slice(0, 10);
  }
  const pkg = {
    store: target.store,
    region: target.region,
    flyerRef: target.flyerRef,
    pdfUrl: pdfUrl.href,
    title: typeof body?.title === 'string' ? body.title.slice(0, 120) : null,
    validFrom,
    validTo,
    readAt: now.toISOString(),
    complete: true,
    pages: pages.sort((a, b) => a.index - b.index).map((p) => ({ index: p.index, offers: p.offers || [] })),
  };
  await putJson(objectStore, flyerPackageKey(base), pkg);

  const indexKey = flyerIndexKey(target.store, target.region);
  const index = decode(await objectStore.get(indexKey));
  const flyers = (Array.isArray(index?.flyers) ? index.flyers : []).filter((f) => f?.flyerRef !== target.flyerRef);
  flyers.unshift({ flyerRef: target.flyerRef, validFrom, validTo, readAt: pkg.readAt, pdfUrl: pkg.pdfUrl });
  await putJson(objectStore, indexKey, { flyers: flyers.slice(0, PC_FLYER_INDEX_KEEP) });

  return {
    ok: true,
    package: { pages: pkg.pages.length, offers: pkg.pages.reduce((n, p) => n + p.offers.length, 0), validFrom, validTo },
  };
}
