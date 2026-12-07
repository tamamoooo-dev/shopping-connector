// priceAlert/push.js — opt-in Web Push (PRICE-ALERT.md §7.6), payload-free.
//
// A push carries no data, so nothing is encrypted and nothing about a deal
// leaves the engine: the phone's service worker wakes, asks the engine for
// the profile's newest alert or question, and shows it. Signed with VAPID
// (ES256). Needs the secret VAPID_PRIVATE_JWK (a P-256 JWK with d, x, y);
// without it every function here is a no-op and the app hides the button.

const enc = new TextEncoder();
const b64url = (bytes) => {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64url = (text) => {
  const s = atob(String(text).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(text).length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

// The app subscribes with this; null when push is not configured.
export function vapidPublicKey(env) {
  const jwk = parseJwk(env?.VAPID_PRIVATE_JWK);
  if (!jwk) return null;
  const point = new Uint8Array(65);
  point[0] = 4;
  point.set(fromB64url(jwk.x), 1);
  point.set(fromB64url(jwk.y), 33);
  return b64url(point);
}

function parseJwk(text) {
  if (!text) return null;
  try {
    const jwk = typeof text === 'string' ? JSON.parse(text) : text;
    return jwk?.kty === 'EC' && jwk.crv === 'P-256' && jwk.d && jwk.x && jwk.y ? jwk : null;
  } catch { return null; }
}

// Contact for push services: the public app, never a person's address.
const SUBJECT = 'https://tamamoooo-dev.github.io/live-shopping-assistant/';

async function vapidHeader(endpoint, jwk, nowSec) {
  const header = b64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: nowSec + 12 * 3600, sub: SUBJECT })));
  const key = await crypto.subtle.importKey('jwk', { ...jwk, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  const pub = vapidPublicKey({ VAPID_PRIVATE_JWK: jwk });
  return `vapid t=${header}.${claims}.${b64url(sig)}, k=${pub}`;
}

// Wake every device of the profile. Gone subscriptions (404/410) are dropped.
export async function pushProfile(ctx, env, profileId, { fetchImpl = fetch, nowMs = Date.now() } = {}) {
  const jwk = parseJwk(env?.VAPID_PRIVATE_JWK);
  if (!jwk || !ctx.priceAlertStore?.pushTargets) return { sent: 0, skipped: true };
  const targets = await ctx.priceAlertStore.pushTargets(profileId);
  let sent = 0;
  const nowIso = new Date(nowMs).toISOString();
  for (const t of targets) {
    try {
      const res = await fetchImpl(t.endpoint, {
        method: 'POST',
        headers: {
          Authorization: await vapidHeader(t.endpoint, jwk, Math.floor(nowMs / 1000)),
          TTL: '86400',
          Urgency: 'normal',
          'Content-Length': '0',
        },
      });
      if (res.status === 404 || res.status === 410) await ctx.priceAlertStore.dropPush(t.endpoint);
      else await ctx.priceAlertStore.notePush(t.endpoint, res.ok, nowIso);
      if (res.ok) sent += 1;
    } catch {
      await ctx.priceAlertStore.notePush(t.endpoint, false, nowIso);
    }
  }
  return { sent };
}

// A subscription the app sends: only an https endpoint of a known push service.
const PUSH_HOSTS = [/\.googleapis\.com$/, /\.mozilla\.com$/, /\.mozaws\.net$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];
export function validSubscription(sub) {
  try {
    const url = new URL(sub?.endpoint);
    return url.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(url.hostname)) && String(sub.endpoint).length < 1000;
  } catch { return false; }
}
