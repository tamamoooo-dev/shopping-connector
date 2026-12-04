// providers/viva.js — VIVA (ڤيفا), a flyer read from its own Saudi site
// (2026-12-04, owner: "Add the viva flyer to the app as a new shop since it is
// not going to use the d4d pipeline we should extract its flyer from its Saudi
// site .. cut the flyer into crops and let haiku read it").
//
// PURE CONFIG plus VIVA's own page knowledge (project rule 2). VIVA is on no
// aggregator. Its weekly flyer is a PDF shown by a dFlip flipbook on
//   https://myviva.com/ksa/promotions/
// where the page script carries it as
//   window.option_df_<id> = {…"source":"https:\/\/myviva.com\/ksa\/wp-content\/uploads\/2026\/12\/WK492026_KSA_LEAFLET_BSD_A4_8PP_Final.pdf"…}
// (week 49, 8 pages, each page one picture, no text layer). The file name
// changes every week, so it is found on the page every time, never kept.
//
// The site is behind Cloudflare's bot check, so the Worker never fetches it:
// the PC reader (pc-reader/flyer.mjs) runs `pcFlyer.resolve` on the page it
// fetched, reads the flyer and posts it (src/pcFlyer.js). The engine builds
// the brochure and offers from what was posted (collectors/pcFlyer.js); with
// nothing valid read, the store shows its promotions page as a link.

import { createPcFlyerCollector } from '../collectors/pcFlyer.js';
import { createOfficialLinkCollector } from '../collectors/officialLink.js';

export const VIVA_PROMOTIONS_URL = 'https://myviva.com/ksa/promotions/';

// The promotions page's HTML -> [{ pdfUrl, title }]: every flipbook's PDF on
// VIVA's Saudi site, in page order, each once.
export function resolveVivaFlyers(html) {
  const out = [];
  const seen = new Set();
  for (const m of String(html || '').matchAll(/"source"\s*:\s*"((?:[^"\\]|\\.)*?\.pdf)"/gi)) {
    let url;
    try {
      url = JSON.parse(`"${m[1]}"`);
    } catch {
      continue;
    }
    let parsed;
    try {
      parsed = new URL(url, VIVA_PROMOTIONS_URL);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'myviva.com' || !parsed.pathname.startsWith('/ksa/')) continue;
    if (seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    out.push({ pdfUrl: parsed.href, title: 'VIVA weekly offers' });
  }
  return out;
}

const pcFlyer = createPcFlyerCollector();
const official = createOfficialLinkCollector();

export const vivaProvider = {
  id: 'viva',
  label: 'VIVA',
  regions: {
    central: {
      city: 'riyadh',
      officialUrl: VIVA_PROMOTIONS_URL,
      officialTitle: 'VIVA promotions',
      // Words that are the shop, not the product (offers/contract.js deriveNames).
      storeWords: ['VIVA', 'ڤيفا', 'فيفا'],
      pcFlyer: {
        indexUrl: VIVA_PROMOTIONS_URL,
        resolve: resolveVivaFlyers,
        // VIVA's Snapchat (Mini marts, a "flyer" shop) shows the same flyer's
        // pages: an offer already here is not saved there again.
        minimartShops: ['myvivasaudi'],
      },
    },
  },
  // Best-first: the flyer the PC read -> else VIVA's promotions page.
  strategies: [pcFlyer, official],
  // The offers come with the flyer the PC read, not from D4D.
  offersSource: pcFlyer,
};
