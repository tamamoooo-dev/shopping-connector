// relay.test.mjs — the extension's store readers, run as the extension runs
// them (relay.js loaded in a sandbox with chrome.* stubbed, fetch faked).
//
// The noon.com fixture (noon-fixture.mjs) is three real search hits.
// Run:  node browser-relay/relay.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { hits, page } from './noon-fixture.mjs';

const source = readFileSync(new URL('./relay.js', import.meta.url), 'utf8');

function loadExtension(fetchImpl) {
  const noop = () => {};
  const listener = { addListener: noop };
  const context = vm.createContext({
    chrome: {
      storage: { local: { get: async () => ({ paused: true }), set: async () => {} } },
      alarms: { create: noop, onAlarm: listener },
      runtime: { onMessage: listener, onStartup: listener, onInstalled: listener },
    },
    WebSocket: class { constructor() { throw new Error('no network in tests'); } },
    fetch: fetchImpl,
    crypto: globalThis.crypto,
    setInterval, clearInterval, setTimeout, clearTimeout, URL, encodeURIComponent, console,
  });
  vm.runInContext(source, context);
  return context;
}

// The start of noon.com's Akamai puzzle page (HTTP 200, 2.6 KB; 2026-12-11).
const AKAMAI_PAGE = `<!DOCTYPE html>
<html>
<body><script type="text/javascript" src="/aB1cD2/eF3g?v=0&amp;t=1"></script>
<div id="sec-if-cpt-container" role="main" style="display: none">
    <div class="behavioral-content">
        <div class="scf-akamai-logo-sec-abc">
            <p class ="scf-akamai-protected-by">Powered and protected by</p>
        </div>
    </div>
</div>
</body></html>`;

function fakeFetch(answer) {
  const asked = [];
  const fn = async (url, init) => {
    asked.push({ url: String(url), credentials: init && init.credentials });
    const { status = 200, body = '' } = typeof answer === 'function' ? answer(String(url)) : answer;
    return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  };
  fn.asked = asked;
  return fn;
}

{
  const fetchImpl = fakeFetch({ body: page(hits) });
  const ext = loadExtension(fetchImpl);
  const out = await ext.readNoon('نادك حليب');
  assert.equal(fetchImpl.asked.length, 1);
  assert.equal(fetchImpl.asked[0].url, 'https://www.noon.com/saudi-ar/search/?q=%D9%86%D8%A7%D8%AF%D9%83%20%D8%AD%D9%84%D9%8A%D8%A8');
  assert.equal(fetchImpl.asked[0].credentials, 'include');
  assert.equal(out.locale, 'saudi-ar');
  assert.equal(out.products.length, 3);
  const [banana, small, big] = out.products;
  // The hit's own fields, never the nested rocket / wishlist_data copies.
  assert.deepEqual({ ...banana }, {
    sku: 'Z1C82E04F8A5B7D350A9FZ', brand: 'نادك', name: 'حليب بالموز', price: 16.75, oldPrice: 24.84,
    url: 'banana-flavored-milk', image: 'https://f.nooncdn.com/p/pzsku/Z1C82E04F8A5B7D350A9FZ/45/1758032292/2f32ceef.jpg',
    inStock: true, size: '2.25 لتر',
  });
  assert.equal(small.sku, 'N42315144A');
  assert.equal(small.price, 16.5);
  // A count is not a size; not buyable is out of stock.
  assert.equal(big.size, '');
  assert.equal(big.price, 53);
  assert.equal(big.inStock, false);
}
{
  const ext = loadExtension(fakeFetch({ body: page(hits) }));
  assert.equal((await ext.readNoon('nadec milk')).locale, 'saudi-en');
}
{
  // Refusals stop; they are never retried around.
  for (const answer of [
    { status: 403, body: '<html><title>Access Denied</title></html>' },
    { status: 429, body: 'slow down' },
    { status: 200, body: '<html><head><title>Just a moment...</title></head></html>' },
    { status: 200, body: AKAMAI_PAGE },
  ]) {
    const fetchImpl = fakeFetch(answer);
    const out = await loadExtension(fetchImpl).readNoon('milk');
    assert.equal(out.refused, true, JSON.stringify(answer).slice(0, 80));
    assert.equal(fetchImpl.asked.length, 1);
  }
  // Carrefour reads the same challenge list.
  const fetchImpl = fakeFetch({ status: 200, body: AKAMAI_PAGE });
  assert.equal((await loadExtension(fetchImpl).readCarrefour('حليب')).refused, true);
  assert.equal(fetchImpl.asked.length, 1);
}
{
  // A page without its data, or with hits it cannot read, is an error, not "no products".
  assert.match((await loadExtension(fakeFetch({ body: '<html><body>' + 'x'.repeat(5000) + '</body></html>' })).readNoon('milk')).error, /without its product data/);
  assert.match((await loadExtension(fakeFetch({ body: page('hits:$R[9]=[$R[10]={catalog_sku:"N1",sku:"N1"}]') })).readNoon('milk')).error, /none read/);
  // A search with no hits is an empty answer.
  assert.equal((await loadExtension(fakeFetch({ body: page('hits:$R[9]=[]') })).readNoon('zzqx')).products.length, 0);
  assert.equal((await loadExtension(fakeFetch({ status: 500, body: 'oops' })).readNoon('milk')).error, 'Noon answered HTTP 500');
}
{
  // The store list the options page shows.
  const ext = loadExtension(fakeFetch({ body: '' }));
  assert.deepEqual(Object.keys(ext.STORES ?? vm.runInContext('STORES', ext)), ['lulu', 'carrefour', 'noon']);
}

console.log('relay.test: ok');
