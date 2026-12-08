// The judge for other sizes (2026-12-08), step 2: the labelled other sizes
// ($DIR/bench.json, made outside the repo from other-sizes.json) asked of one
// AI in batches of 20, two votes, as the sweep asks.
//   MODEL=mistral|qwen|gemma|haiku|sonnet|opus  PROMPT=v5|value  [EFFORT=medium|high] [PAR=3] [LIMIT=n] [DRY=1]
//   DIR=<export dir> node judge-other-sizes.mjs → $DIR/out-<model>[-<effort>]-<prompt>.json
// mistral: the local keys (../value-watch-judge-2026-11-03/mistral.mjs).
// qwen, gemma: Workers AI over REST; CF_ACCOUNT_ID and CF_API_TOKEN in the
//   environment (`wrangler auth token`), never written anywhere.
// haiku, sonnet, opus: the Agent SDK of pc-reader on the owner's plan (ACCOUNT=main|backup).
// opus (Claude Opus 5.5) cannot think less than adaptive: EFFORT sets how much.
// PROMPT=value: the dropped wording (told any size is the same product);
// v5 is the request both judges get today.
import { readFileSync, writeFileSync } from 'node:fs';
const ENGINE = new URL('../../', import.meta.url);
const E = new URL('src/priceAlert/', ENGINE).href;
const { buildJudgeRequest, combineVotes, normalizeMatch, parseJudgeReply, JUDGE_BATCH, JUDGE_MODEL } = await import(E + 'identity.js');
const { basisOf, formatItem } = await import(E + 'quantity.js');
const DIR = process.env.DIR;
if (!DIR) throw new Error('DIR=<export dir> please');
const MODEL = process.env.MODEL || 'qwen';
const PROMPT = process.env.PROMPT || 'v5';
const LIMIT = Number(process.env.LIMIT || 1e9);
const PAR = Number(process.env.PAR || 3);
const EFFORT = process.env.EFFORT || '';
const bench = JSON.parse(readFileSync(`${DIR}/bench.json`, 'utf8')).slice(0, LIMIT);
const watches = JSON.parse(readFileSync(`${DIR}/watches.json`, 'utf8'))[0].results;

function productOf(n) {
  const legacy = JSON.parse(watches[n - 1].product_json);
  return { ...legacy, basis: basisOf(legacy.item), match: normalizeMatch(null, legacy) };
}

// The wording measured and dropped on 2026-12-08: the two lines on the price
// and the size, and the reference's size line, told any size is the same product.
function valueWording(product, body) {
  const basis = formatItem(product.basis) || 'item';
  const system = body.messages[0].content.split('\n').map((line) => {
    if (line.startsWith('The shopper watches ONE product')) {
      return `The shopper watches ONE product and compares the price per ${basis} across stores, so the same product in ANY size (a smaller or bigger can, bottle or bag) and any pack count is "yes".`;
    }
    if (line.startsWith('Size and pack count are checked by code')) {
      return 'Size and pack count are checked by code, not by you. The same product in 80 g, 185 g or 1 kg, a single item, a 4-pack or a carton of 40 are all "yes". Never answer "no" or "unsure" because of a size, a size range or a pack count.';
    }
    return line;
  }).join('\n');
  const user = body.messages[1].content.replace(/^Size per item: .*$/m, `Size per item: any (compared per ${basis})`);
  return { ...body, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
}
function requestFor(product, cands) {
  const body = buildJudgeRequest(product, cands, { model: JUDGE_MODEL });
  return PROMPT === 'value' ? valueWording(product, body) : body;
}

// --- the AIs ---------------------------------------------------------------------
let chatMistral;
async function askMistral(body) {
  chatMistral ||= (await import(new URL('benchmarks/value-watch-judge-2026-11-03/mistral.mjs', ENGINE).href)).chat;
  const r = await chatMistral(body);
  return { text: r.content, usage: r.usage };
}
const CF = { qwen: '@cf/qwen/qwen3.8-27b', gemma: '@cf/google/gemma-4-26b-a4b-it' };
// A judge request as Workers AI's chat models take it: JSON mode, thinking off.
// (The engine no longer calls Workers AI: Qwen costs money, so the owner chose
// Claude on his plan; this stays here so the measurement can be repeated.)
function workersAiInputs(body) {
  return {
    messages: body.messages,
    response_format: { type: 'json_object' },
    chat_template_kwargs: { enable_thinking: false },
    max_completion_tokens: body.max_tokens + 400,
    temperature: 0,
  };
}
async function askWorkersAi(body, model) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/ai/run/${model}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(workersAiInputs(body)),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok && json.success) {
      const r = json.result || {};
      const msg = r.choices?.[0]?.message?.content ?? r.response;
      return { text: typeof msg === 'string' ? msg : JSON.stringify(msg), usage: r.usage, finish: r.choices?.[0]?.finish_reason };
    }
    const err = (json.errors || []).map((e) => e.message).join('; ') || `HTTP ${res.status}`;
    if (attempt === 3 || !/(rate|capacity|429|3040|5\d\d|timeout)/i.test(err + res.status)) throw new Error(err.slice(0, 300));
    await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
  }
  throw new Error('no reply');
}
// The SDK child must not inherit a running Claude Code session's settings.
function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|CLAUDE_AGENT_SDK|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_PREVIEW|AI_AGENT$)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}
let sdk;
let account;
async function askClaude(body, model) {
  sdk ||= await import(new URL('pc-reader/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs', ENGINE).href);
  account ||= (await import(new URL('pc-reader/login.mjs', ENGINE).href)).allAccounts().find((a) => a.name === (process.env.ACCOUNT || 'main'));
  async function* message() { yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: body.messages[1].content } }; }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 180000);
  try {
    for await (const m of sdk.query({ prompt: message(), options: {
      model, systemPrompt: body.messages[0].content, tools: [], settingSources: [], strictMcpConfig: true, mcpServers: {},
      maxTurns: 1, persistSession: false, abortController: ac,
      ...(EFFORT ? { effort: EFFORT, thinking: { type: 'adaptive' } } : { effort: 'low', thinking: { type: 'disabled' } }),
      env: cleanEnv({
        DISABLE_PROMPT_CACHING: '1', ...(EFFORT ? {} : { CLAUDE_CODE_DISABLE_THINKING: '1' }),
        ...(account?.configDir ? { CLAUDE_CONFIG_DIR: account.configDir } : {}),
        ...(account?.token ? { CLAUDE_CODE_OAUTH_TOKEN: account.token } : {}),
      }),
    } })) {
      if (m.type !== 'result') continue;
      const u = m.modelUsage?.[model] || Object.values(m.modelUsage || {})[0] || {};
      if (m.subtype !== 'success' || m.is_error) throw new Error(`${model} ${m.subtype}: ${String(m.result || '').slice(0, 200)}`);
      return { text: m.result, usage: { in: u.inputTokens, out: u.outputTokens, usd: m.total_cost_usd } };
    }
  } finally { clearTimeout(timer); }
  throw new Error('no result');
}
const CLAUDE = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' };
if (MODEL === 'opus' && !EFFORT) throw new Error('opus: EFFORT=medium|high please');
function ask(body) {
  if (MODEL === 'mistral') return askMistral(body);
  if (CF[MODEL]) return askWorkersAi(body, CF[MODEL]);
  if (CLAUDE[MODEL]) return askClaude(body, CLAUDE[MODEL]);
  throw new Error(`unknown MODEL ${MODEL}`);
}

// --- batches, as the sweep makes them: cheapest first, then the second vote
// over lanes in reverse, so each listing meets other neighbours. -----------------
const byWatch = new Map();
for (const c of bench) { if (!byWatch.has(c.watch)) byWatch.set(c.watch, []); byWatch.get(c.watch).push(c); }
const jobs = [];
for (const [w, list] of byWatch) {
  list.sort((a, b) => a.value - b.value);
  const lanes = Math.ceil(list.length / JUDGE_BATCH);
  const second = [];
  for (let lane = 0; lane < lanes; lane += 1) for (let i = lane; i < list.length; i += lanes) second.push(i);
  second.reverse();
  for (const [pass, order] of [list.map((_, i) => i), second].entries()) {
    for (let i = 0; i < order.length; i += JUDGE_BATCH) jobs.push({ w, pass, items: order.slice(i, i + JUDGE_BATCH).map((k) => list[k]) });
  }
}
if (process.env.DRY === '1') {
  const first = jobs[0];
  const body = requestFor(productOf(first.w), first.items.map((c) => ({ store: c.store, listing: c.listing })));
  console.log(`${jobs.length} requests; the first:\n--- system\n${body.messages[0].content}\n--- user\n${body.messages[1].content}`);
  process.exit(0);
}
const votes = new Map(bench.map((c) => [c.id, [null, null]]));
const raw = [];
let failed = 0;
const usage = { calls: 0, in: 0, out: 0, neurons: 0, usd: 0, ms: 0 };
async function run(job) {
  const cands = job.items.map((c) => ({ store: c.store, listing: c.listing }));
  const body = requestFor(productOf(job.w), cands);
  const t0 = Date.now();
  try {
    const r = await ask(body);
    usage.calls += 1; usage.ms += Date.now() - t0;
    usage.in += r.usage?.prompt_tokens || r.usage?.in || 0; usage.out += r.usage?.completion_tokens || r.usage?.out || 0;
    usage.neurons += r.usage?.neurons || 0; usage.usd += r.usage?.usd || 0;
    const parsed = parseJudgeReply(r.text, cands.length);
    job.items.forEach((c, j) => { votes.get(c.id)[job.pass] = parsed.results[j]; });
    raw.push({ w: job.w, pass: job.pass, ids: job.items.map((c) => c.id), text: r.text, finish: r.finish || null, ms: Date.now() - t0 });
  } catch (err) {
    failed += 1;
    raw.push({ w: job.w, pass: job.pass, ids: job.items.map((c) => c.id), error: String(err.message || err).slice(0, 300) });
  }
  process.stdout.write(failed ? 'x' : '.');
}
const queue = [...jobs];
await Promise.all(Array.from({ length: PAR }, async () => { while (queue.length) await run(queue.shift()); }));

const rows = bench.map((c) => {
  const [a, b] = votes.get(c.id);
  const both = combineVotes(a, b);
  return {
    id: c.id, watch: c.watch, set: c.set, truth: c.truth, value: c.value, target: c.target, store: c.store, item: c.item, pack: c.pack,
    name: c.name, v1: a?.same ?? null, v2: b?.same ?? null, final: both ? both.same : null, why: [a?.why, b?.why].filter(Boolean).join(' / '),
  };
});
const tag = `${MODEL}${EFFORT ? `-${EFFORT}` : ''}-${PROMPT}`;
const file = `${DIR}/out-${tag}.json`;
writeFileSync(file, JSON.stringify({ model: MODEL, effort: EFFORT || null, prompt: PROMPT, usage, failed, rows, raw }, null, 1));
console.log(`\n${tag}: ${usage.calls} calls (${failed} failed) → ${file}; score with score.mjs`);
