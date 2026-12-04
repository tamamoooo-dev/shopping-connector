// ownAssets.js — pictures the engine serves itself (GET /asset/…) and also
// hands out as offer crops: a website flyer read on the PC (pcFlyer.js) has
// its crops in the bucket, under the engine's own public URL. Inside the
// Worker those are read from the bucket, never fetched: a Worker cannot
// fetch its own workers.dev URL, and the bucket is one read away anyway.
//
// No imports on purpose: offers/enrich.js uses it, and so does pcFlyer.js.

export const ENGINE_PUBLIC_URL = 'https://brochure-engine.tamamoooo.workers.dev';
const ASSET_PREFIX = `${ENGINE_PUBLIC_URL}/asset/`;

let bucket = null;
// index.js hands the object store over when it builds a context.
export function useOwnAssetStore(objectStore) {
  bucket = objectStore && typeof objectStore.get === 'function' ? objectStore : null;
}

// The bucket key behind one of the engine's own asset URLs, else null.
export function ownAssetKey(url) {
  if (typeof url !== 'string' || !url.startsWith(ASSET_PREFIX)) return null;
  try {
    return decodeURIComponent(url.slice(ASSET_PREFIX.length).split(/[?#]/)[0]) || null;
  } catch {
    return null;
  }
}

// -> null (not ours, or no bucket here: fetch it), { missing: true }, or
// { bytes, contentType }.
export async function readOwnAsset(url) {
  const key = ownAssetKey(url);
  if (!key || !bucket) return null;
  const obj = await bucket.get(key);
  if (!obj) return { missing: true };
  return { bytes: obj.bytes, contentType: obj.contentType || 'image/jpeg' };
}
