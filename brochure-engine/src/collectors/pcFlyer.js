// collectors/pcFlyer.js — the brochure and the offers of a store whose flyer
// is on its own website and is read on the owner's PC (2026-12-04, VIVA; the
// whole flow: src/pcFlyer.js).
//
// A FACTORY like the other collectors: { name, collect(ctx), listOffers(ctx) }.
// It never goes to the store's site (the PC does, behind the site's bot
// check): it reads only what the PC posted, from the bucket —
//   flyers/pc/<store>/<region>/index.json            the flyers read, newest first
//   flyers/pc/<store>/<region>/<flyer>/package.json  one flyer: pages, offers, dates
//   …/<flyer>/pageNN.jpg, …/<flyer>/crops/pNN-KK.jpg  its pictures
//
// collect() -> one images candidate per flyer still valid today (pages +
// tap boxes, meta marked complete so offers link to their page), or
// { existing } when that flyer is held already. Nothing valid -> [] and the
// provider's next strategy (its site link) runs.
//
// listOffers() -> the raw offer records of the same flyers (offers/ingest.js
// takes them from the provider instead of D4D's offers source).

import { buildBrochureDoc } from '../contract.js';
import { marketDate } from '../marketDate.js';
import { ENGINE_PUBLIC_URL } from '../ownAssets.js';
import {
  PC_FLYER_SOURCE, flyerBase, flyerIndexKey, flyerPackageKey, flyerPageId, flyerPageKey,
  packageHotspots, packageOffers,
} from '../pcFlyer.js';

const decode = (obj) => {
  if (!obj?.bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(obj.bytes));
  } catch {
    return null;
  }
};

// The flyers of a store still valid on `today`, each as its package.
export async function currentFlyerPackages(objectStore, store, region, today = marketDate()) {
  if (!objectStore) return [];
  const index = decode(await objectStore.get(flyerIndexKey(store, region)));
  const out = [];
  for (const entry of Array.isArray(index?.flyers) ? index.flyers : []) {
    if (!entry?.flyerRef || !(entry.validTo >= today)) continue;
    const pkg = decode(await objectStore.get(flyerPackageKey(flyerBase(store, region, entry.flyerRef))));
    if (pkg?.complete === true && Array.isArray(pkg.pages) && pkg.pages.length) out.push(pkg);
  }
  return out;
}

export function createPcFlyerCollector({ name = PC_FLYER_SOURCE } = {}) {
  return {
    name,
    async collect({ store, region, findHeld, objectStore }) {
      const out = [];
      for (const pkg of await currentFlyerPackages(objectStore, store, region)) {
        const hotspots = packageHotspots(pkg);
        const held = findHeld ? await findHeld(pkg.pdfUrl) : null;
        if (held) {
          out.push({ existing: held, hotspots });
          continue;
        }
        const base = flyerBase(store, region, pkg.flyerRef);
        const pages = [];
        for (const page of pkg.pages) {
          const obj = await objectStore.get(flyerPageKey(base, page.index));
          if (!obj) break;
          pages.push({
            index: page.index,
            bytes: obj.bytes,
            contentType: obj.contentType || 'image/jpeg',
            url: flyerPageKey(base, page.index),
            pageId: flyerPageId(pkg.flyerRef, page.index),
          });
        }
        if (pages.length !== pkg.pages.length) continue; // a page is missing: not publishable
        const doc = buildBrochureDoc({
          store,
          region,
          title: pkg.title || null,
          validFrom: pkg.validFrom || null,
          validTo: pkg.validTo || null,
          sourceType: 'images',
          sourceUrl: pkg.pdfUrl,
          pdfUrl: pkg.pdfUrl,
          collector: name,
          variant: pkg.flyerRef.slice(0, 48),
        });
        // Whole by construction: every page the PDF has is stored, so the
        // offers ingest may link each offer to its page (offers/ingest.js).
        doc.complete = true;
        doc.advertisedPageCount = pages.length;
        out.push({ doc, pages, hotspots });
      }
      return out;
    },
    async listOffers({ store, region, regionConfig, objectStore }) {
      const storeWords = regionConfig?.storeWords || [];
      return (await currentFlyerPackages(objectStore, store, region))
        .flatMap((pkg) => packageOffers(pkg, { engineUrl: ENGINE_PUBLIC_URL, storeWords }));
    },
  };
}

// The Mini marts shops a website flyer is also shown by (VIVA's Snapchat:
// regionConfig.pcFlyer.minimartShops) -> [{ store, region }] per shop.
export function websiteFlyerTargetsOfShop(registry, username) {
  const name = String(username || '').toLowerCase();
  const out = [];
  for (const provider of Object.values(registry || {})) {
    for (const [region, cfg] of Object.entries(provider?.regions || {})) {
      if ((cfg?.pcFlyer?.minimartShops || []).map((u) => String(u).toLowerCase()).includes(name)) {
        out.push({ store: provider.id, region });
      }
    }
  }
  return out;
}

// The offers already in a Mini marts shop's website flyer (valid today), as
// Mini marts compares deals: { name, names, price, count } (minimarts.js
// alreadyInFlyer). [] for a shop with no website flyer.
export async function websiteFlyerOffersOfShop(registry, objectStore, username) {
  const out = [];
  for (const { store, region } of websiteFlyerTargetsOfShop(registry, username)) {
    for (const pkg of await currentFlyerPackages(objectStore, store, region)) {
      for (const page of pkg.pages) {
        for (const o of page.offers || []) {
          out.push({
            name: o.name_en || o.name_ar,
            names: [o.name_ar, [o.name_en, o.name_ar].filter(Boolean).join(' ')].filter(Boolean),
            price: o.price,
            count: o.count || 1,
          });
        }
      }
    }
  }
  return out;
}
