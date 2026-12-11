// browserCheck.test.mjs — browser-check/check.js (Claude in Chrome's script),
// run in a sandbox that stands in for a www.noon.com tab: the store's page is
// the shared real fixture, the engine is faked, nothing leaves this machine.
// Run:  node src/browserCheck.test.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { hits, page } from '../../browser-relay/noon-fixture.mjs';

const source = readFileSync(new URL('../browser-check/check.js', import.meta.url), 'utf8');
const ENGINE = 'https://engine.test';

function noonTab({ storeAnswer = () => ({ body: page(hits) }), reply }) {
  const posts = [];
  const storeAsks = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(ENGINE)) {
      if ((init.method || 'GET') === 'GET') {
        return Response.json({
          stores: ['lulu', 'carrefour', 'noon'], max: 300,
          watches: [{ id: 'w1', label: 'نادك حليب طويل الأجل', targetValue: 4.1667, basis: { value: 1000, unit: 'ml' }, queries: ['نادك حليب', 'nadec milk'] }],
        });
      }
      const body = JSON.parse(init.body);
      posts.push({ url: u, body });
      return Response.json(reply(body));
    }
    storeAsks.push(u);
    const { status = 200, body = '' } = storeAnswer(u);
    return new Response(body, { status, headers: { 'Content-Type': 'text/html' } });
  };
  const context = vm.createContext({
    location: { hostname: 'www.noon.com' },
    document: { title: 'نون', getElementById: () => null },
    fetch: fetchImpl, Response, URL, setTimeout, clearTimeout, encodeURIComponent, console,
    addEventListener() {}, removeEventListener() {},
  });
  context.window = context;
  vm.runInContext(source, context);
  return { context, posts, storeAsks };
}

async function finish(context) {
  for (let i = 0; i < 20; i += 1) {
    const r = await context.lsaCheckResult(2000);
    if (r.done) return r;
  }
  throw new Error('the check never finished');
}

{
  const tab = noonTab({
    reply: (b) => ({
      watch: 'w1', store: b.store, received: b.listings.length, kept: b.listings.length,
      counts: { seen: 3, match: 1, reject: 2, unsure: 0, waiting: 0, judged: 0 }, alerted: [], asked: [],
      best: { value: 4.4167, price: 53, pack: 12, store: 'noon', source: 'browser', name: 'نادك حليب كامل الدسم طويل الأجل سادة 1لترات عبوة من 12 قطعة' },
    }),
  });
  const start = tab.context.lsaCheck({ store: 'noon', profile: 'p1', engine: ENGINE });
  assert.equal(start.started, true, 'noon posts directly: no click needed');
  const out = await finish(tab.context);
  assert.equal(out.stopped, undefined, out.stopped);
  // One page per phrase, Arabic store for Arabic words, the English one otherwise.
  assert.deepEqual(tab.storeAsks, [
    '/saudi-ar/search/?q=%D9%86%D8%A7%D8%AF%D9%83%20%D8%AD%D9%84%D9%8A%D8%A8',
    '/saudi-en/search/?q=nadec%20milk',
  ]);
  assert.equal(tab.posts.length, 1);
  assert.equal(tab.posts[0].url, `${ENGINE}/watches/observe?profile=p1&id=w1`);
  const { body } = tab.posts[0];
  assert.equal(body.store, 'noon');
  assert.equal(body.complete, true);
  assert.equal(body.listings.length, 3, 'the same three products from both phrases, once each');
  const [banana, , big] = body.listings;
  assert.equal(banana.id, 'Z1C82E04F8A5B7D350A9FZ');
  assert.equal(banana.name, 'نادك حليب بالموز');
  assert.equal(banana.price, 16.75);
  assert.equal(banana.oldPrice, 24.84);
  assert.equal(banana.size, '2.25 لتر');
  assert.equal(banana.link, 'https://www.noon.com/saudi-ar/banana-flavored-milk/Z1C82E04F8A5B7D350A9FZ/p/');
  assert.equal(big.price, 53);
  assert.equal(big.size, null);
  assert.equal(big.inStock, false);
  // The report reads Price Alert v5's reply.
  const [row] = out.report;
  assert.equal(row.matched, 1);
  assert.equal(row.rejected, 2);
  assert.equal(row.target, '4.1667 per L');
  assert.match(row.best, /^4\.4167 per L at noon \(browser\): 53 SAR for 12, /);
  assert.equal(row.alerted, false);
}
{
  // A refusal stops the check before anything is posted.
  const tab = noonTab({ storeAnswer: () => ({ status: 403, body: '<title>Access Denied</title>' }), reply: () => ({}) });
  tab.context.lsaCheck({ store: 'noon', profile: 'p1', engine: ENGINE });
  const out = await finish(tab.context);
  assert.match(out.stopped, /Noon answered HTTP 403/);
  assert.equal(tab.posts.length, 0);
  assert.equal(tab.storeAsks.length, 1, 'never retried around');
}
{
  // Akamai's puzzle page comes as HTTP 200 (noon.com, 2026-12-11): it stops too.
  const akamai = '<html><body><div id="sec-if-cpt-container"><p class="scf-akamai-protected-by">Powered and protected by</p></div></body></html>';
  const tab = noonTab({ storeAnswer: () => ({ status: 200, body: akamai }), reply: () => ({}) });
  tab.context.lsaCheck({ store: 'noon', profile: 'p1', engine: ENGINE });
  const out = await finish(tab.context);
  assert.ok(out.stopped, JSON.stringify(out).slice(0, 200));
  assert.equal(tab.posts.length, 0);
  assert.equal(tab.storeAsks.length, 1, 'never retried around');
}
{
  // The wrong tab is refused at once.
  const tab = noonTab({ reply: () => ({}) });
  assert.match(tab.context.lsaCheck({ store: 'carrefour', profile: 'p1' }).stopped, /open a www\.carrefourksa\.com tab/);
}

console.log('browserCheck.test: ok');
