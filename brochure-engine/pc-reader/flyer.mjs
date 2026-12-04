// pc-reader/flyer.mjs — a store's own website flyer, read by Haiku on the
// owner's PC (2026-12-04, VIVA; the rules and why: src/pcFlyer.js).
//
// runFlyers({ ask, engine, log }) is called by reader.mjs after its Mini
// marts rounds, at most once an hour: for each store whose flyer is on its own
// site (src/providers/pcFlyerProviders.js) it finds the current PDF, asks the
// engine whether that flyer is read already, and if not renders the pages
// (PyMuPDF), reads each one (readFlyerPage) and posts it:
//
//   GET  /flyers/reader/status?store=&region=&flyer=   { done, pages: [indexes stored] }
//   POST /flyers/reader/page   one page: its picture, its offers and their crops
//   POST /flyers/reader/done   the flyer is whole: the engine publishes it
//
// A page already stored is not read again, so a run that stops half way
// carries on where it stopped.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  CHECK_PROMPT, CROP_EDGE, PAGE_EDGE, PC_FLYER_BATCH, PC_FLYER_MAX_PAGES, REFINE_PROMPT, REGION_EDGE,
  agreedOffer, boxInRegion, checkOffers, flyerDates, flyerRefFromPdf, matchOffer, padBox, pagePrompt,
  pageReading, pixelRect, refineLabel, regionAround, replyJson,
} from '../src/pcFlyer.js';
import { PC_FLYER_PROVIDERS } from '../src/providers/pcFlyerProviders.js';

const RENDER = fileURLToPath(new URL('./render-pdf.py', import.meta.url));
const STATE = fileURLToPath(new URL('./logs/flyers.json', import.meta.url));
export const CHECK_EVERY_MS = 60 * 60 * 1000;
const PAGE_WORKERS = 2;
const PAGE_WIDTH = 1600; // the stored page (the flyer's own pictures are ~1613 wide)
const BROWSER = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9,ar;q=0.8',
};

const image = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: data.toString('base64') } });

// A piece of the page (page fractions) as a JPEG at most `edge` pixels long.
async function piece(page, rect, edge) {
  const bytes = await sharp(page.bytes).extract(pixelRect(rect, page.width, page.height))
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88 }).toBuffer();
  const meta = await sharp(bytes).metadata();
  return { bytes, width: meta.width, height: meta.height };
}

// `items` in calls of PC_FLYER_BATCH -> Map item index -> the picture's entry.
// `label(item, k)` is the text before picture k. null: a call got no answer.
async function inBatches(items, label, prompt, ask) {
  const found = new Map();
  for (let start = 0; start < items.length; start += PC_FLYER_BATCH) {
    const group = items.slice(start, start + PC_FLYER_BATCH);
    const content = group.flatMap((item, i) => [{ type: 'text', text: label(item, i + 1) }, image(item.pic.bytes)]);
    content.push({ type: 'text', text: prompt });
    const raw = await ask(content);
    if (raw == null) return null;
    const entries = Array.isArray(replyJson(raw)?.pictures) ? replyJson(raw).pictures : [];
    group.forEach((_, i) => {
      const entry = entries.find((e) => Number(e?.picture) === i + 1);
      if (entry) found.set(start + i, entry);
    });
  }
  return found;
}

// One page (its picture's bytes) -> { dates, found, offers: [{ k, box, crop, name_en, … }], unconfirmed }
// or null when Haiku gave no answer (a limit, a failure): the page is read later.
export async function readFlyerPage(bytes, { ask }) {
  const meta = await sharp(bytes).metadata();
  const page = { bytes, width: meta.width, height: meta.height };
  const small = await piece(page, [0, 0, 1, 1], PAGE_EDGE);
  const raw = await ask([image(small.bytes), { type: 'text', text: pagePrompt(small.width, small.height) }]);
  if (raw == null) return null;
  const read = pageReading(raw, small.width, small.height);

  // Box each offer again inside a zoomed piece of the page around it.
  const items = [];
  for (const offer of read.offers) {
    const region = regionAround(offer.box);
    items.push({ offer, region, pic: await piece(page, region, REGION_EDGE) });
  }
  const boxes = await inBatches(items, (it, k) => refineLabel(k, it.pic.width, it.pic.height, it.offer), REFINE_PROMPT, ask);
  if (!boxes) return null;
  for (const [i, it] of items.entries()) {
    it.box = boxInRegion(it.region, boxes.get(i)?.box, it.pic.width, it.pic.height) || it.offer.box;
    it.crop = await piece(page, padBox(it.box), CROP_EDGE);
  }

  // Each crop read on its own, with no hint: the offer stands when it shows
  // the price, count and name the page reading gave.
  const checks = await inBatches(items.map((it) => ({ ...it, pic: it.crop })), (_, k) => `Picture ${k}`, CHECK_PROMPT, ask);
  if (!checks) return null;
  const missed = [];
  for (const [i, it] of items.entries()) {
    it.match = matchOffer(it.offer, checkOffers(checks.get(i)));
    if (!it.match) missed.push(it);
  }
  // A missed one: its wider piece is read (a box can still cut a line off).
  if (missed.length) {
    const wide = await inBatches(missed, (_, k) => `Picture ${k}`, CHECK_PROMPT, ask);
    if (!wide) return null;
    for (const [i, it] of missed.entries()) {
      it.match = matchOffer(it.offer, checkOffers(wide.get(i)));
      if (it.match) {
        it.box = it.region;
        it.crop = await piece(page, it.region, CROP_EDGE);
      }
    }
  }
  const offers = [];
  const unconfirmed = [];
  for (const it of items) {
    if (!it.match) {
      unconfirmed.push({ name: it.offer.name_en || it.offer.name_ar, price: it.offer.price });
      continue;
    }
    offers.push({ k: offers.length + 1, box: it.box, crop: it.crop.bytes, alone: it.match.alone, ...agreedOffer(it.offer, it.match.offer) });
  }
  return { dates: read.dates, found: read.offers.length, offers, unconfirmed };
}

// --- the run --------------------------------------------------------------------------

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE, 'utf8')) || {};
  } catch {
    return {};
  }
}
function saveState(state) {
  try {
    mkdirSync(fileURLToPath(new URL('./logs/', import.meta.url)), { recursive: true });
    writeFileSync(STATE, JSON.stringify(state, null, 2));
  } catch {
    /* checked again next run */
  }
}

async function fetchBytes(url) {
  const res = await fetch(url, { headers: BROWSER, signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${new URL(url).host} HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// The PDF -> page PNG files (PyMuPDF), each ~PAGE_WIDTH wide, in a new folder.
function renderPdf(pdfBytes) {
  const dir = mkdtempSync(join(tmpdir(), 'pc-flyer-'));
  const pdf = join(dir, 'flyer.pdf');
  writeFileSync(pdf, pdfBytes);
  const out = join(dir, 'pages');
  mkdirSync(out);
  execFileSync('python', ['-I', RENDER, pdf, out, String(PAGE_WIDTH), String(PC_FLYER_MAX_PAGES)], { timeout: 180_000 });
  return readdirSync(out).filter((f) => /^page\d+\.png$/.test(f)).sort().map((f) => join(out, f));
}

async function readFlyer(provider, region, current, { ask, engine, log }) {
  const { store } = { store: provider.id };
  const q = `store=${encodeURIComponent(store)}&region=${encodeURIComponent(region)}&flyer=${encodeURIComponent(current.flyerRef)}`;
  const status = await engine(`/flyers/reader/status?${q}`);
  if (status.done) return { store, flyer: current.flyerRef, done: true };
  const files = renderPdf(await fetchBytes(current.pdfUrl));
  const stored = new Set(status.pages || []);
  const dates = [...(status.dates || [])];
  const report = { store, flyer: current.flyerRef, pages: files.length, read: 0, found: 0, offers: 0, unconfirmed: [] };
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < files.length) {
      const index = next++;
      if (stored.has(index)) continue;
      const png = readFileSync(files[index]);
      const result = await readFlyerPage(png, { ask });
      if (!result) {
        stopped = true; // no answer (a limit): the rest is read next run
        return;
      }
      const pageJpeg = await sharp(png).jpeg({ quality: 84 }).toBuffer();
      await engine('/flyers/reader/page', {
        method: 'POST',
        body: JSON.stringify({
          store, region, flyer: current.flyerRef, index, pageCount: files.length, dates: result.dates,
          image: pageJpeg.toString('base64'),
          offers: result.offers.map((o) => ({ ...o, crop: o.crop.toString('base64') })),
        }),
      });
      if (result.dates) dates.push(result.dates);
      report.read += 1;
      report.found += result.found;
      report.offers += result.offers.length;
      report.unconfirmed.push(...result.unconfirmed.map((u) => ({ page: index + 1, ...u })));
      stored.add(index);
    }
  };
  await Promise.all(Array.from({ length: PAGE_WORKERS }, worker));
  if (stored.size === files.length) {
    const printed = flyerDates(dates);
    const out = await engine('/flyers/reader/done', {
      method: 'POST',
      body: JSON.stringify({
        store, region, flyer: current.flyerRef, pdfUrl: current.pdfUrl, title: current.title || null,
        pageCount: files.length, validFrom: printed.validFrom, validTo: printed.validTo,
      }),
    });
    report.published = out;
  }
  log({ flyer: report });
  return report;
}

// Every website-flyer store, at most once an hour (or when `force`).
export async function runFlyers({ ask, engine, log, force = false }) {
  const state = loadState();
  if (!force && Date.now() - (Date.parse(state.checkedAt || '') || 0) < CHECK_EVERY_MS) return [];
  // Marked first: a second run started meanwhile (by hand) leaves it alone.
  state.checkedAt = new Date().toISOString();
  saveState(state);
  const reports = [];
  for (const provider of PC_FLYER_PROVIDERS) {
    for (const [region, regionConfig] of Object.entries(provider.regions)) {
      const site = regionConfig.pcFlyer;
      if (!site) continue;
      try {
        const html = (await fetchBytes(site.indexUrl)).toString('utf8');
        const found = (site.resolve(html) || [])
          .map((f) => ({ ...f, flyerRef: flyerRefFromPdf(f?.pdfUrl) }))
          .filter((f) => f.flyerRef);
        if (!found.length) throw new Error('no flyer PDF on the page');
        for (const current of found) reports.push(await readFlyer(provider, region, current, { ask, engine, log }));
      } catch (err) {
        const error = String(err?.message || err).slice(0, 200);
        log({ flyer: { store: provider.id, region, error } });
        reports.push({ store: provider.id, region, error });
      }
    }
  }
  return reports;
}
