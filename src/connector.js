// connector.js — the Connector framework (provider-agnostic).
//
// This is the server-side mirror of the frontend Core. It knows NOTHING about
// any specific store. It:
//   1. handles CORS (so a static GitHub Pages site can call it),
//   2. routes requests,
//   3. dispatches to a registered provider,
//   4. runs that provider's strategies until one returns results,
//   5. wraps the result in a small envelope around the SAME normalized objects
//      the frozen frontend already uses.
//
// It is intentionally STATELESS: no database, no auth, no sessions, no cache.
// Every request does a live fetch. It is a thin proxy + normalizer.
//
// One fallback (2026-11-12, relay.js): when a store refuses this Worker and
// the request carries the owner's X-Relay-Key, the search is run in the
// owner's own browser and its answer is normalized by the same provider.
//
// Provider contract (identical to the frontend's):
//   { id, label, strategies: [ { name, run(query) -> Promise<NormalizedResult[]> } ] }
//
// NormalizedResult (identical to the frozen Panda contract):
//   { id, name, image, price, oldPrice, currency, link, size, brand, discountLabel }

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Relay-Key',
};

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extraHeaders },
  });
}

// Stateless adaptive strategy runner.
//
// The frontend remembers the last-good strategy in localStorage. The connector
// must stay stateless, so instead it simply tries strategies in their declared
// order on every request. Providers declare their best/most-reliable strategy
// first, so ranking is preserved without any stored state.
//
// "The store has no match" and "the store did not answer" are different
// answers. A strategy that completes and returns an empty list is the store
// saying "no match" (providers THROW on blocks, bad shapes and unparsed
// pages), so it yields 200 with `empty: true`. Only when every strategy threw
// is the store unreachable (502). Treating "no match" as 502 made the watch
// monitor read a missing product as a store outage and retry it all day.
async function runProvider(provider, query, options = {}) {
  const failures = [];
  let answered = null;
  let blocked = 0;
  for (const strategy of provider.strategies) {
    try {
      const results = await strategy.run(query, options);
      if (results && results.length) {
        return { strategy: strategy.name, results };
      }
      answered = answered || strategy.name;
      failures.push(`${strategy.name}: no results`);
    } catch (err) {
      if (err.blocked) blocked += 1;
      failures.push(`${strategy.name}: ${err.message}`);
    }
  }
  if (answered) return { strategy: answered, results: [], empty: true, failures };
  const error = new Error(blocked === provider.strategies.length
    ? `${provider.label || provider.id} refuses automated requests.`
    : 'No strategy returned results.');
  error.failures = failures;
  // Every way in was refused by the store itself (not a timeout, not a bug):
  // asking again soon will not help, so callers stop retrying.
  error.blocked = blocked === provider.strategies.length;
  throw error;
}

// The owner's own browser answers for a store that refused this Worker.
// Returns the response to send, or the relay's state when it had no answer.
async function viaBrowser(provider, query, limit, options) {
  const answer = await options.relay(options.relayKey, { store: provider.id, query });
  if (answer.state !== 'ok') return { state: answer.state || 'error' };
  let results;
  try {
    results = provider.fromBrowser(answer, query);
  } catch (err) {
    return { state: err.relayState || 'error' };
  }
  const window = results.slice(0, limit);
  const body = { provider: provider.id, query, strategy: 'browser-relay', via: 'browser', count: window.length, results: window };
  return { response: json(window.length ? body : { ...body, empty: true, failures: [] }) };
}

// Main entry. `registry` is a plain object: { [providerId]: provider }.
// `options.relay` (index.js) asks the owner's browser; `options.relayKey` is
// the cleaned code from the request, or null.
export async function handleRequest(request, registry, options = {}) {
  // CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  const url = new URL(request.url);

  // Health / discovery
  if (url.pathname === '/' || url.pathname === '/health') {
    return json({
      service: 'shopping-connector',
      status: 'ok',
      stateless: true,
      providers: Object.keys(registry),
      usage: '/search?provider=<id>&q=<query> or /product?provider=amazon&id=<ASIN>',
    });
  }

  if (url.pathname === '/product') {
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    const providerId = (url.searchParams.get('provider') || '').trim();
    const productId = (url.searchParams.get('id') || '').trim();
    if (!providerId) return json({ error: "Missing required parameter 'provider'." }, 400);
    if (!productId) return json({ error: "Missing required parameter 'id'." }, 400);
    const provider = registry[providerId];
    if (!provider || typeof provider.lookup !== 'function') {
      return json({ error: `Exact product lookup is unavailable for '${providerId}'.` }, 404);
    }
    try {
      const product = await provider.lookup(productId);
      if (!product || String(product.id) !== productId) {
        return json({ provider: providerId, productId, error: 'Exact product was not returned.' }, 502);
      }
      return json({ provider: providerId, productId, product });
    } catch (err) {
      return json({ provider: providerId, productId, error: err.message, failures: err.failures || [] }, 502);
    }
  }

  if (url.pathname !== '/search') {
    return json({ error: 'Not found' }, 404);
  }
  if (request.method !== 'GET') {
    return json({ error: 'Method not allowed' }, 405);
  }

  const providerId = (url.searchParams.get('provider') || '').trim();
  const query = (url.searchParams.get('q') || url.searchParams.get('query') || '').trim();
  const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 50, 50));
  // `wide=1` (Price Monitoring's index): a provider that can widen a search
  // runs every way it knows at once instead of stopping at the first answer.
  const wide = url.searchParams.get('wide') === '1';

  if (!providerId) return json({ error: "Missing required parameter 'provider'." }, 400);
  if (!query) return json({ error: "Missing required parameter 'q'." }, 400);

  const provider = registry[providerId];
  if (!provider) {
    return json(
      { error: `Unknown provider '${providerId}'.`, providers: Object.keys(registry) },
      404,
    );
  }

  // `via=browser` (a price alert's Check now): a store this server CAN search
  // may still sell more on a site that refuses servers (Noon: Minutes here,
  // www.noon.com only in a browser). The owner's own browser is asked
  // directly; nothing is asked of the store from this server. A browser that
  // does not answer is reported like a blocked store, with the reason.
  if (url.searchParams.get('via') === 'browser') {
    if (!provider.browserOnRequest || typeof provider.fromBrowser !== 'function') {
      return json({ provider: providerId, query, error: `${provider.label || providerId} is not read through a browser.` }, 400);
    }
    const label = provider.label || providerId;
    if (!options.relay || !options.relayKey) {
      return json({ provider: providerId, query, error: `${label} through your browser needs your browser code.`, blocked: true }, 403);
    }
    const viaOwner = await viaBrowser(provider, query, limit, options);
    if (viaOwner.response) return viaOwner.response;
    return json({ provider: providerId, query, error: `Your browser did not read ${label}.`, blocked: true, relay: viaOwner.state }, 403);
  }

  try {
    const { strategy, results, empty, failures } = await runProvider(provider, query, { wide });
    // Envelope wraps the SAME normalized result objects the frontend expects.
    const window = results.slice(0, limit);
    if (empty) {
      return json({ provider: provider.id, query, strategy, count: 0, results: [], empty: true, failures });
    }
    return json({ provider: provider.id, query, strategy, count: window.length, results: window });
  } catch (err) {
    // 403 + blocked: the store refuses this server (Lulu's firewall turns away
    // every request from a Cloudflare Worker, 2026-11-03); 502: it failed.
    let relay = null;
    if (err.blocked && options.relay && options.relayKey && typeof provider.fromBrowser === 'function') {
      const viaOwner = await viaBrowser(provider, query, limit, options);
      if (viaOwner.response) return viaOwner.response;
      relay = viaOwner.state;
    }
    return json(
      { provider: providerId, query, error: err.message, failures: err.failures || [], ...(err.blocked ? { blocked: true } : {}), ...(relay ? { relay } : {}) },
      err.blocked ? 403 : 502,
    );
  }
}
