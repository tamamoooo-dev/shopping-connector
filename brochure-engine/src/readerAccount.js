// readerAccount.js — WHICH Claude account the PC readers use (owner,
// 2026-12-03: "use a toggle in engine ops right activate 60 .. left activate
// 50 .. the middle is the off button").
//
// Both PC readers read on the owner's Claude plan: pc-reader/vision.mjs
// (flyer crops) and pc-reader/reader.mjs (Mini marts). Two accounts are
// signed in on the PC (pc-reader/login.mjs): 'main' ("60") and 'backup'
// ("50", the owner's own working account). The switch picks ONE, and the
// readers never move to the other by themselves (2026-12-02: they ran the
// owner's working account into its limit). 'off': neither reads; Mistral
// reads the flyer crops (whoReadsVision 'claude-off') and the Mini marts
// snaps (the tick counts the PC reader off) at once.
//
// The readers ask GET /reader/account at the start of each run, and every
// queue answer carries the switch, so a change reaches a run within about a
// minute. One small JSON object in the object store, beside vision-reader.json.

const enc = new TextEncoder();

export const CLAUDE_ACCOUNT_KEY = 'ops/settings/claude-account.json';
// Left to right on the ops card: 50 · Off · 60.
export const CLAUDE_ACCOUNTS = Object.freeze(['backup', 'off', 'main']);
// The owner's choice on 2026-12-02: "Let haiku use Majed.60".
export const DEFAULT_CLAUDE_ACCOUNT = 'main';

export function normalizeClaudeAccount(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return CLAUDE_ACCOUNTS.includes(v) ? v : null;
}

// -> { account, selectedAt, selectedBy, source: 'stored' | 'default' }. A read
// failure gives the default, never an error: the readers keep reading.
export async function readClaudeAccount(objectStore) {
  const fallback = { account: DEFAULT_CLAUDE_ACCOUNT, selectedAt: null, selectedBy: null, source: 'default' };
  if (!objectStore || typeof objectStore.get !== 'function') return fallback;
  const rec = await objectStore.get(CLAUDE_ACCOUNT_KEY).catch(() => null);
  if (!rec) return fallback;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rec.bytes));
    const account = normalizeClaudeAccount(parsed?.account);
    if (!account) return fallback;
    return { account, selectedAt: parsed.selectedAt || null, selectedBy: parsed.selectedBy || null, source: 'stored' };
  } catch {
    return fallback;
  }
}

export async function writeClaudeAccount(objectStore, account, { by = 'ops', now = new Date() } = {}) {
  const resolved = normalizeClaudeAccount(account);
  if (!resolved) throw new Error(`Unknown Claude account '${account}'.`);
  if (!objectStore || typeof objectStore.put !== 'function') {
    throw new Error('Claude account setting is unavailable (no object store bound).');
  }
  const record = { account: resolved, selectedAt: now.toISOString(), selectedBy: by };
  await objectStore.put(CLAUDE_ACCOUNT_KEY, enc.encode(JSON.stringify(record)), { contentType: 'application/json' });
  return { ...record, source: 'stored' };
}
