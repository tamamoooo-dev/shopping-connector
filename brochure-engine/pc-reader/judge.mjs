// pc-reader/judge.mjs — the price alert judge for other sizes (2026-12-08,
// owner: "no i prefer sdk you can use opus 5.5 medium / high then pick one
// qwen cost real money so i do not want to use it since i have claude
// subscription").
//
// The engine files every other size a sweep finds in sets: up to 60 store
// products, two votes, six requests of 20 (src/priceAlert/pcJudge.js). This
// script asks Claude (the engine names the model and effort: Opus 5.5, high,
// measured 2026-12-08: 0 wrong yeses on 472 labelled listings) on the
// owner's Claude plan through the Agent SDK (judgeAsk.mjs), with the account
// the ops switch picked (login.mjs), and posts each set's replies:
//
//   GET  /price-alerts/judge/queue?sets=2   the next sets (also the heartbeat)
//   POST /price-alerts/judge/answers        { id, replies } once a set is asked
//
// The engine saves the verdicts and the watch decides again on its next
// minute tick, so a deal among other sizes alerts a minute or two after.
//
// Task Scheduler starts a run every minute (install-judge-task.ps1); a run
// still going is left alone. A run asks the queue every minute for RUN_MAX_MS.
// With the switch off, no run. At a limit the run stops and the account is
// noted in logs/accounts.json (shared with the readers); the sets it held
// come back to the queue when their 15-minute lease ends.
//
//   node judge.mjs          run
//   node judge.mjs --once   until the queue is empty, then stop
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadIngestSecret } from '../local-secrets.mjs';
import { limitedEntry, usableAccount } from '../src/readerLimits.js';
import { LimitError, askJudge, judgeSettings } from './judgeAsk.mjs';
import { accountChoice, readerAccounts } from './login.mjs';

const ENGINE = process.env.ENGINE_URL || 'https://brochure-engine.tamamoooo.workers.dev';
const ONCE = process.argv.includes('--once');
const PAR = 3; // calls at once
const SETS_ASKED = 2; // sets leased at once (12 calls)
const TRIES = 2; // a call that fails (not a limit) is asked once more
const RUN_MAX_MS = Number(process.env.JUDGE_RUN_MAX_MS) || 50 * 60 * 1000;
const IDLE_WAIT_MS = 60 * 1000;
const LOG_DIR = fileURLToPath(new URL('./logs/', import.meta.url));
const LOG_FILE = `${LOG_DIR}judge.log`;
const STATE_FILE = `${LOG_DIR}accounts.json`;
const LOG_MAX_BYTES = 1024 * 1024;

const secret = loadIngestSecret();
if (!secret) throw new Error('no ingest secret (.ingest.secret)');

function log(entry) {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
  process.stdout.write(line);
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    try {
      if (statSync(LOG_FILE).size > LOG_MAX_BYTES) renameSync(LOG_FILE, `${LOG_DIR}judge.old.log`);
    } catch {
      /* no log yet */
    }
    appendFileSync(LOG_FILE, line);
  } catch {
    /* logging never stops a run */
  }
}

async function engine(path, init = {}) {
  const res = await fetch(`${ENGINE}${path}`, {
    ...init,
    headers: { 'X-Ingest-Secret': secret, 'Content-Type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`engine ${path.split('?')[0]}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

// --- accounts (shared with the readers through logs/accounts.json) -------------
function readState() {
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch {
    return {};
  }
}
function markLimited(account, limit, said) {
  const fresh = readState();
  fresh[account.name] = { ...limitedEntry(fresh[account.name], limit), said: said.slice(0, 160) };
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(fresh, null, 2));
  } catch {
    /* the next call finds the limit again */
  }
  log({ account: account.name, limit: limit.kind, until: limit.until, said: said.slice(0, 160) });
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function main() {
  const choice = await accountChoice(engine, LOG_DIR);
  if (choice.account === 'off') return; // the ops switch: no Claude at all
  const accounts = readerAccounts(choice.account);
  const names = accounts.map((a) => a.name);
  const usable = () => accounts.find((a) => a.name === usableAccount(names, readState(), Date.now())) || null;
  if (!accounts.length) {
    log({ error: `the account switched on (${choice.account === 'backup' ? 'Claude 50' : 'Claude 60'}) is not signed in on the PC` });
    return;
  }
  if (!usable()) return; // at its limit: logs/accounts.json says until when

  const started = Date.now();
  const run = { sets: 0, calls: 0, failed: 0, applied: 0, verdicts: {}, out: 0, usd: 0, idleAsks: 0 };
  let stopped = null;
  while (!stopped && Date.now() - started < RUN_MAX_MS) {
    let q;
    try {
      q = await engine(`/price-alerts/judge/queue?sets=${SETS_ASKED}`);
    } catch (err) {
      log({ error: `queue: ${String(err?.message || err).slice(0, 200)}` });
      break;
    }
    // The switch moved during the run: the next run follows it.
    if (q.account && q.account !== choice.account) {
      stopped = `switch: ${q.account}`;
      break;
    }
    if (!q.sets?.length) {
      run.idleAsks += 1;
      if (ONCE) break;
      await sleep(Math.min(IDLE_WAIT_MS, Math.max(0, RUN_MAX_MS - (Date.now() - started))));
      continue;
    }
    const { model, effort } = judgeSettings(q);
    const t0 = Date.now();
    const replies = new Map(q.sets.map((s) => [s.id, new Array(s.requests.length).fill(null)]));
    const jobs = q.sets.flatMap((set) => set.requests.map((request, i) => ({ set, i, request })));
    let next = 0;
    const worker = async () => {
      while (!stopped && next < jobs.length) {
        const job = jobs[next];
        next += 1;
        for (let attempt = 1; attempt <= TRIES && !stopped; attempt += 1) {
          const account = usable();
          if (!account) {
            stopped = 'limit';
            break;
          }
          try {
            const r = await askJudge({ system: job.request.system, user: job.request.user, model, effort, account });
            run.calls += 1;
            run.out += r.usage.out;
            run.usd += r.usage.usd;
            replies.get(job.set.id)[job.i] = r.text;
            break;
          } catch (err) {
            if (err instanceof LimitError) {
              markLimited(account, err.limit, err.message);
              stopped = 'limit';
              break;
            }
            if (attempt === TRIES) {
              run.failed += 1;
              log({ set: job.set.id, request: job.i, error: String(err?.message || err).slice(0, 200) });
            }
          }
        }
      }
    };
    await Promise.all(Array.from({ length: PAR }, worker));
    // A set with at least one reply is posted (the engine decides what got
    // both votes); one never asked goes back to the queue when its lease ends.
    for (const set of q.sets) {
      const got = replies.get(set.id);
      if (!got.some(Boolean)) continue;
      try {
        const out = await engine('/price-alerts/judge/answers', { method: 'POST', body: JSON.stringify({ id: set.id, replies: got }) });
        run.sets += 1;
        run.applied += out.applied || 0;
        for (const [k, n] of Object.entries(out.verdicts || {})) run.verdicts[k] = (run.verdicts[k] || 0) + n;
        log({ set: set.id, model, effort, requests: got.length, replies: got.filter(Boolean).length, status: out.status, watch: out.watch, decided: out.decided, applied: out.applied, verdicts: out.verdicts, ms: Date.now() - t0 });
      } catch (err) {
        log({ set: set.id, error: `answers: ${String(err?.message || err).slice(0, 200)}` });
      }
    }
  }
  if (run.calls || run.failed || stopped) {
    log({ run: 'done', ...run, usd: Math.round(run.usd * 100) / 100, stopped, minutes: Math.round((Date.now() - started) / 60000) });
  }
}

main().catch((err) => {
  log({ error: String(err?.stack || err).slice(0, 400) });
  process.exitCode = 1;
});
