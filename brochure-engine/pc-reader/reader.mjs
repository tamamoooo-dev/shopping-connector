// pc-reader/reader.mjs — the Mini marts PC reader (2026-11-05, owner: "Build
// PC reader"). Claude Haiku 5.5 reads the offer pictures shops post on their
// Snapchat story, on the owner's PC, through the Claude Agent SDK on the
// owner's Claude login (no API key: no money per call, the calls count
// against the plan's limits). The Worker can't run the SDK, so the engine
// prepares each snap (pictures in R2, a video cut into frames) and this
// claims them, reads them and posts the readings back; the engine turns them
// into offers (minimarts.js offersFromCopies). Mistral reads whenever this is
// off, and takes any snap this leaves for an hour.
//
//   node reader.mjs            claim, read and post until the queue is empty (≤10 rounds)
//   node reader.mjs --once     one round
//
// Task Scheduler runs it every 15 min, with no window (install-task.ps1 →
// run-hidden.vbs). Asking for work is the heartbeat: while it asks, the
// engine leaves new snaps to it.
//
// How it reads (measured on the 55-snap bench, HISTORY §69 addendum 5):
// pictures shrunk to 1092 px on the long edge, 28 in one call, each labelled
// "Picture n"; everything read TWICE, the second copy in reverse order so
// each picture sits in another group. 47/0/1/0 right/count/false/missed vs
// Mistral's 43/2/0/2, ~$0.0007 a picture at list price. Claude Code's own
// prompt, tools, MCP servers, settings and prompt cache are turned off, so a
// call carries only the pictures, the prompt and the answer.
//
// CLAUDE ACCOUNTS (the rules are src/readerLimits.js). "Claude 60" (main) is
// the PC's own Claude login. "Claude 50" (backup) is a second Claude Code
// sign-in kept in its own folder (%USERPROFILE%\.claude-backup, or
// READER_BACKUP_DIR): run login-backup.cmd once to sign it in. Either one
// signs in through its one-year token when one is saved (login.mjs,
// save-login-token.ps1; 2026-12-02). Since 2026-12-03 the reader uses ONLY
// the one picked on the ops switch (50 · Off · 60); it used to move to the
// backup by itself (2026-11-12). An account that answers "You've hit your …
// limit · resets …" is not asked again before that time. With the account at
// its limit the reader asks no model: it
// tells the engine when it resets (POST /minimarts/reader/limit)
// on each 15-minute run, and the engine keeps the snaps for it when that is
// at most 2 h away, or gives them to Mistral when it is further. What each
// account is waiting for is kept in logs/accounts.json.
//
// PRODUCT CROPS (2026-11-14, owner: "since there is a person grabbing the
// products .. eliminate him from the photo or find another way"): after the
// reading rounds, the offers of a presenter shop (Q) whose picture has no crop
// yet are cropped to the product (crop.mjs, rules in src/minimartCrop.js) and
// posted back (POST /minimarts/reader/crops); their cards show the crop.
//
// OFFER GROUPS (2026-11-15, owner: "under each mini market add for main
// categories frozen food .. food ( all food except frozen and snacks ) drinks
// , and snacks"): then every live offer not sorted yet gets its group from
// one Haiku look at its picture (shrunk to 512 px) and name, 15 offers a
// call (rules in src/minimartCategory.js, POST /minimarts/reader/categories).
//
// WEBSITE FLYERS (2026-12-04, owner: "Add the viva flyer to the app as a new
// shop .. cut the flyer into crops and let haiku read it"): last, at most once
// an hour, flyer.mjs looks at each store whose flyer is a PDF on its own site
// (VIVA) and reads a flyer it has not read before, page by page (rules in
// src/pcFlyer.js). `node reader.mjs --flyers` looks now.
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { query } from '@anthropic-ai/claude-agent-sdk';
import sharp from 'sharp';
import { loadIngestSecret } from '../local-secrets.mjs';
import { limitOf, limitedEntry, reportUntil, usableAccount } from '../src/readerLimits.js';
import { cropOffers } from './crop.mjs';
import { runFlyers } from './flyer.mjs';
import { accountChoice, accountEnv, readerAccounts } from './login.mjs';
import { CATEGORY_PROMPT, categoryLabel, parseCategories } from '../src/minimartCategory.js';

const ENGINE = process.env.ENGINE_URL || 'https://brochure-engine.tamamoooo.workers.dev';
const MODEL = 'claude-haiku-5-5';
const BATCH = 28;
// A flyer shop's frame (2026-12-04, VIVA) is a whole flyer page: ~1.9k answer
// tokens a frame at 540×960 (11 frames = 20.6k, measured), so 28 would pass
// the answer's limit and come back cut off. Its frames go 8 to a call.
const FLYER_BATCH = 8;
const LONG_EDGE = 1092;
const WORKERS = 2;
const MAX_ROUNDS = process.argv.includes('--once') ? 1 : 10;
// --flyers: check the website flyers now, not only once an hour.
const FORCE_FLYERS = process.argv.includes('--flyers');
const CROP_BATCH = 20;
const CROP_ROUNDS = process.argv.includes('--once') ? 1 : 3;
const CATEGORY_BATCH = 15;
const CATEGORY_EDGE = 512;
const CATEGORY_ROUNDS = process.argv.includes('--once') ? 1 : 30;
const CALL_TIMEOUT_MS = 5 * 60 * 1000;
const LOG_DIR = fileURLToPath(new URL('./logs/', import.meta.url));
const LOG_MAX_BYTES = 1024 * 1024;
const STATE_FILE = `${LOG_DIR}accounts.json`;
// The ONE account the ops switch picked (login.mjs, 2026-12-03): set at the
// start of the run; empty when the switch is off or that account is not
// signed in here.
let ACCOUNTS = [];
let NAMES = [];

const secret = loadIngestSecret();
if (!secret) throw new Error('no ingest secret (.ingest.secret)');

function log(entry) {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
  process.stdout.write(line);
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const file = `${LOG_DIR}reader.log`;
    try {
      if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${LOG_DIR}reader.old.log`);
    } catch {
      /* no log yet */
    }
    appendFileSync(file, line);
  } catch {
    /* logging never stops a run */
  }
}

async function engine(path, init = {}) {
  const res = await fetch(`${ENGINE}${path}`, {
    ...init,
    headers: { 'X-Ingest-Secret': secret, 'Content-Type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`engine ${path.split('?')[0]}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// One prepared picture, shrunk for reading (the engine keeps the original).
async function picture(url, edge = LONG_EDGE) {
  const res = await fetch(`${ENGINE}${url}`, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`picture HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const small = await sharp(bytes).rotate().resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 }).toBuffer();
  return small.toString('base64');
}

const usage = { calls: 0, failed: 0, input: 0, output: 0, thinking: 0, costUSD: 0, by: {} };

// What each account is waiting for: { [name]: { until, kind, since, said }, reported }.
function loadState() {
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return state && typeof state === 'object' ? state : {};
  } catch {
    return {};
  }
}
const state = loadState();
function saveState() {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch {
    /* the next run finds the limit again */
  }
}
// The account to ask now (the main one first), or null: every one is at its limit.
const usable = () => ACCOUNTS.find((a) => a.name === usableAccount(NAMES, state, Date.now())) || null;

function markLimited(account, limit, said) {
  state[account.name] = { ...limitedEntry(state[account.name], limit), said: said.slice(0, 160) };
  saveState();
  log({ account: account.name, limit: limit.kind, until: limit.until, said: said.slice(0, 160) });
}

// Every account is at its limit: the engine is told when the first one
// resets (this is also the heartbeat: the reader is still on).
async function reportLimit() {
  const until = reportUntil(NAMES.map((name) => state[name]), Date.now());
  const accounts = Object.fromEntries(NAMES.map((name) => [name, { until: state[name].until, kind: state[name].kind }]));
  const out = await engine('/minimarts/reader/limit', { method: 'POST', body: JSON.stringify({ until, accounts }) });
  if (state.reported !== until) log({ limited: true, until, reads: out.reads, accounts });
  state.reported = until;
  saveState();
}

async function askOnce(content, account) {
  async function* message() {
    yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content } };
  }
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), CALL_TIMEOUT_MS);
  let reply = null;
  try {
    for await (const m of query({
      prompt: message(),
      options: {
        model: MODEL,
        systemPrompt: 'You read shop offer pictures and answer with JSON only.',
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        maxTurns: 1,
        persistSession: false,
        effort: 'low',
        // Asked for; through the SDK ~300 thinking tokens a picture still come back.
        thinking: { type: 'disabled' },
        abortController,
        env: accountEnv(account, { DISABLE_PROMPT_CACHING: '1', CLAUDE_CODE_DISABLE_THINKING: '1' }),
      },
    })) {
      if (m.type !== 'result') continue;
      const u = m.modelUsage?.[MODEL] || Object.values(m.modelUsage || {})[0] || {};
      usage.calls += 1;
      usage.input += u.inputTokens || 0;
      usage.output += u.outputTokens || 0;
      usage.thinking += u.thinkingTokens || 0;
      usage.costUSD += m.total_cost_usd || 0;
      if (m.subtype !== 'success' || m.is_error) throw new Error(`haiku ${m.subtype}: ${String(m.result || '').slice(0, 160)}`);
      // A limit can come back as the answer itself: it is not a reading.
      if (!String(m.result || '').includes('{') && limitOf(m.result)) throw new Error(String(m.result).slice(0, 200));
      usage.by[account.name] = (usage.by[account.name] || 0) + 1;
      reply = m.result;
    }
  } finally {
    clearTimeout(timer);
  }
  return reply;
}

// One call, on the first account that is not at its limit. An account found
// at its limit is set aside until its reset and the next one is asked at
// once; with none left the answer is null (the round ends, nothing is asked).
async function ask(content, errors) {
  for (let failures = 0; failures < 3;) {
    const account = usable();
    if (!account) return null;
    try {
      return await askOnce(content, account);
    } catch (err) {
      const said = String(err?.message || err);
      const limit = limitOf(said);
      if (limit) {
        markLimited(account, limit, said);
        continue;
      }
      failures += 1;
      usage.failed += 1;
      errors.push(said.slice(0, 200));
      await new Promise((r) => setTimeout(r, 5000 * failures));
    }
  }
  return null;
}

function entriesOf(raw) {
  try {
    const parsed = JSON.parse(/\{[\s\S]*\}/.exec(String(raw))[0]);
    return Array.isArray(parsed?.pictures) ? parsed.pictures : [];
  } catch {
    return [];
  }
}

// Reads `items` ([{ id, data, flyer }]) in batches, `copy` -> Map id -> entry.
// A flyer shop's frames are batched apart, FLYER_BATCH to a call.
async function readCopy(items, prompt, errors) {
  const groups = [];
  for (const [list, size] of [[items.filter((i) => !i.flyer), BATCH], [items.filter((i) => i.flyer), FLYER_BATCH]]) {
    for (let i = 0; i < list.length; i += size) groups.push(list.slice(i, i + size));
  }
  const found = new Map();
  let next = 0;
  const worker = async () => {
    while (next < groups.length) {
      const group = groups[next++];
      const content = group.flatMap((item, i) => [
        { type: 'text', text: `Picture ${i + 1}` },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: item.data } },
      ]);
      content.push({ type: 'text', text: prompt });
      const entries = entriesOf(await ask(content, errors));
      group.forEach((item, i) => {
        const entry = entries.find((e) => Number(e?.picture) === i + 1);
        if (entry) found.set(item.id, { lines: entry.lines ?? [], offers: entry.offers ?? [] });
      });
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  return found;
}

// One round: claim, read every picture twice, post. -> snaps claimed.
async function round() {
  const started = Date.now();
  const queue = await engine(`/minimarts/reader/queue?pictures=112`);
  // The ops switch moved during the run: this run ends; its claim expires
  // and the next run reads them on the account picked now.
  if (queue.account && !NAMES.includes(queue.account)) {
    log({ claudeAccount: queue.account, midRun: true });
    return 0;
  }
  if (!queue.snaps.length) return 0;
  const errors = [];
  const items = [];
  const broken = new Set();
  let next = 0;
  const flat = queue.snaps.flatMap((s) => s.pictures.map((p) => ({ snap: s.snapId, ref: p.ref, url: p.url, flyer: s.shopStyle === 'flyer' })));
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < flat.length) {
      const p = flat[next++];
      try {
        items.push({ id: `${p.snap}\n${p.ref}`, snap: p.snap, flyer: p.flyer, data: await picture(p.url) });
      } catch (err) {
        broken.add(p.snap);
        errors.push(`${p.snap} ${p.ref}: ${String(err?.message || err).slice(0, 120)}`);
      }
    }
  }));
  const order = flat.map((p) => `${p.snap}\n${p.ref}`);
  const readable = order.map((id) => items.find((i) => i.id === id)).filter((i) => i && !broken.has(i.snap));

  // Two copies, the second in reverse order; a picture a reply left out is
  // asked once more on its own group.
  const copies = [];
  for (const list of [readable, [...readable].reverse()]) {
    const found = await readCopy(list, queue.prompt, errors);
    const missing = list.filter((i) => !found.has(i.id));
    if (missing.length) for (const [id, entry] of await readCopy(missing, queue.prompt, errors)) found.set(id, entry);
    copies.push(found);
  }

  // A snap is posted only with both copies of every picture; else its claim
  // simply expires (read again next round, or Mistral's after an hour).
  const snaps = [];
  for (const s of queue.snaps) {
    if (broken.has(s.snapId)) continue;
    const pictures = s.pictures.map((p) => {
      const id = `${s.snapId}\n${p.ref}`;
      return { ref: p.ref, copies: copies.map((c) => c.get(id)).filter(Boolean) };
    });
    if (pictures.every((p) => p.copies.length === 2)) snaps.push({ snapId: s.snapId, pictures });
  }
  const run = {
    model: MODEL, claimed: queue.snaps.length, posted: snaps.length, pictures: readable.length,
    ...usage, costUSD: Math.round(usage.costUSD * 1e6) / 1e6, ms: Date.now() - started, errors: errors.slice(0, 5),
  };
  const out = await engine('/minimarts/reader/readings', { method: 'POST', body: JSON.stringify({ snaps, run }) });
  log({ ...out.run, results: out.results.filter((r) => r.status !== 'read' || r.reread).slice(0, 20) });
  Object.assign(usage, { calls: 0, failed: 0, input: 0, output: 0, thinking: 0, costUSD: 0, by: {} });
  return queue.snaps.length;
}

// One round of product crops. -> offers answered (cropped or none).
async function cropRound() {
  const started = Date.now();
  let queue;
  try {
    queue = await engine(`/minimarts/reader/crops?limit=${CROP_BATCH}`);
  } catch (err) {
    if (/HTTP 404/.test(String(err?.message))) return 0; // an engine without crops
    throw err;
  }
  if (!queue.offers?.length) return 0;
  const errors = [];
  const crops = [];
  const jobs = [];
  for (const o of queue.offers) {
    try {
      const res = await fetch(`${ENGINE}${o.url}`, { signal: AbortSignal.timeout(60_000) });
      // The picture left R2: nothing to crop, the card shows none.
      if (res.status === 404) {
        crops.push({ offerId: o.offerId, imageKey: o.imageKey, image: null });
        continue;
      }
      if (!res.ok) throw new Error(`picture HTTP ${res.status}`);
      jobs.push({ id: o.offerId, imageKey: o.imageKey, name: o.name, bytes: Buffer.from(await res.arrayBuffer()) });
    } catch (err) {
      errors.push(`${o.offerId}: ${String(err?.message || err).slice(0, 120)}`);
    }
  }
  const found = await cropOffers(jobs, { ask: (content) => ask(content, errors) });
  for (const job of jobs) {
    const r = found.get(job.id);
    if (!r) continue; // not answered (a failed or refused call): the next run asks again
    crops.push({ offerId: job.id, imageKey: job.imageKey, image: r.image ? r.image.toString('base64') : null, kind: r.kind || null, rect: r.rect || null });
  }
  let results = [];
  if (crops.length) results = (await engine('/minimarts/reader/crops', { method: 'POST', body: JSON.stringify({ crops }) })).results || [];
  log({
    crops: queue.offers.length,
    cropped: results.filter((r) => r.status === 'cropped').length,
    none: results.filter((r) => r.status === 'none').length,
    unanswered: queue.offers.length - crops.length,
    calls: usage.calls, failed: usage.failed, input: usage.input, output: usage.output,
    ms: Date.now() - started, errors: errors.slice(0, 5),
  });
  Object.assign(usage, { calls: 0, failed: 0, input: 0, output: 0, thinking: 0, costUSD: 0, by: {} });
  return crops.length;
}

// One round of offer groups. -> offers answered.
async function categoryRound() {
  const started = Date.now();
  let queue;
  try {
    queue = await engine(`/minimarts/reader/categories?limit=${CATEGORY_BATCH}`);
  } catch (err) {
    if (/HTTP 404/.test(String(err?.message))) return 0; // an engine without groups
    throw err;
  }
  if (!queue.offers?.length) return 0;
  const errors = [];
  const content = [];
  for (const [i, o] of queue.offers.entries()) {
    content.push({ type: 'text', text: categoryLabel(i + 1, o) });
    let data = null;
    if (o.url) {
      try {
        data = await picture(o.url, CATEGORY_EDGE);
      } catch (err) {
        errors.push(`${o.offerId}: ${String(err?.message || err).slice(0, 120)}`);
      }
    }
    content.push(data ? { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } } : { type: 'text', text: '(no picture)' });
  }
  content.push({ type: 'text', text: queue.prompt || CATEGORY_PROMPT });
  const found = parseCategories(await ask(content, errors));
  const categories = queue.offers
    .map((o, i) => ({ offerId: o.offerId, name: o.name ?? null, category: found.get(i + 1) }))
    .filter((c) => c.category);
  let results = [];
  if (categories.length) results = (await engine('/minimarts/reader/categories', { method: 'POST', body: JSON.stringify({ categories }) })).results || [];
  log({
    categories: queue.offers.length,
    saved: results.filter((r) => r.status === 'saved').length,
    unanswered: queue.offers.length - categories.length,
    calls: usage.calls, failed: usage.failed, input: usage.input, output: usage.output,
    ms: Date.now() - started, errors: errors.slice(0, 5),
  });
  Object.assign(usage, { calls: 0, failed: 0, input: 0, output: 0, thinking: 0, costUSD: 0, by: {} });
  return categories.length;
}

// The switch, asked again before each later step: switched off (or moved)
// meanwhile, the run ends.
async function sameAccount(account) {
  return (await accountChoice(engine, LOG_DIR)).account === account;
}

try {
  const choice = await accountChoice(engine, LOG_DIR);
  if (choice.changed) log({ claudeAccount: choice.account });
  ACCOUNTS = readerAccounts(choice.account);
  NAMES = ACCOUNTS.map((a) => a.name);
  if (choice.account === 'off') {
    // The ops switch is off: no Claude; the engine has Mistral read the snaps.
  } else if (!ACCOUNTS.length) {
    log({ claudeAccount: choice.account, error: 'the account switched on is not signed in on the PC' });
  } else if (!usable()) {
    await reportLimit(); // no model is asked before a reset
  } else {
    if (state.reported) {
      // An account is past its reset: the engine is told the reader reads again.
      await engine('/minimarts/reader/limit', { method: 'POST', body: JSON.stringify({ until: new Date().toISOString() }) });
      log({ limited: false, account: usable().name });
      state.reported = null;
      saveState();
    }
    for (let i = 0; i < MAX_ROUNDS; i += 1) {
      if (!(await round()) || !usable()) break;
    }
    const still = await sameAccount(choice.account);
    for (let i = 0; i < CROP_ROUNDS && still && usable(); i += 1) {
      if (!(await cropRound())) break;
    }
    const stillThen = still && await sameAccount(choice.account);
    for (let i = 0; i < CATEGORY_ROUNDS && stillThen && usable(); i += 1) {
      if (!(await categoryRound())) break;
    }
    // A store's own website flyer (VIVA, flyer.mjs): at most once an hour,
    // and only a flyer not read before.
    if (stillThen && usable() && await sameAccount(choice.account)) {
      const flyerErrors = [];
      await runFlyers({ ask: (content) => ask(content, flyerErrors), engine, log, force: FORCE_FLYERS }).catch((err) => {
        log({ flyer: { error: String(err?.message || err).slice(0, 200) } });
      });
      if (flyerErrors.length) log({ flyer: { errors: flyerErrors.slice(0, 5) } });
    }
    if (!usable()) await reportLimit();
  }
} catch (err) {
  log({ error: String(err?.message || err).slice(0, 300) });
  process.exitCode = 1;
}
