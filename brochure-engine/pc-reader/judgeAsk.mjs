// pc-reader/judgeAsk.mjs — one request of the price alert judge for other
// sizes, asked of Claude through the Agent SDK on the owner's Claude plan (no
// API key, no money per call). judge.mjs runs the queue with it; the
// benchmark replay (benchmarks/price-alert-value-2026-12-08) asks through it
// too, so what was measured is what runs.
//
// No tools, one turn, adaptive thinking at the effort the engine names
// (src/priceAlert/pcJudge.js PC_JUDGE: Claude Opus 5.5 cannot think less than
// adaptive; effort sets how much). Options as measured on 2026-12-08.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { limitOf } from '../src/readerLimits.js';
import { accountEnv } from './login.mjs';

const MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export const CALL_TIMEOUT_MS = 4 * 60 * 1000;
// A run started from a Claude Code session must not hand the call that
// session's settings (or its sign-in): each account brings its own.
const INHERITED = /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|CLAUDE_AGENT_SDK|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_PREVIEW|AI_AGENT$)/;

// What the engine named, held to what this script knows how to ask.
export function judgeSettings(q = {}) {
  return {
    model: MODELS.has(q.model) ? q.model : 'claude-opus-5-5',
    effort: EFFORTS.has(q.effort) ? q.effort : 'high',
  };
}

export function judgeEnv(account) {
  const env = accountEnv(account, { DISABLE_PROMPT_CACHING: '1' });
  for (const k of Object.keys(env)) if (INHERITED.test(k)) delete env[k];
  if (account.token) env.CLAUDE_CODE_OAUTH_TOKEN = account.token;
  return env;
}

// The account is at its limit (or signed out): `limit` = readerLimits.limitOf.
export class LimitError extends Error {
  constructor(limit, said) {
    super(said);
    this.limit = limit;
  }
}

// -> { text, usage: { in, out, usd }, ms }. Throws LimitError at a limit.
export async function askJudge({ system, user, model, effort, account, timeoutMs = CALL_TIMEOUT_MS }) {
  async function* message() {
    yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: user } };
  }
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    for await (const m of query({
      prompt: message(),
      options: {
        model,
        systemPrompt: system,
        tools: [],
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        maxTurns: 1,
        persistSession: false,
        effort,
        thinking: { type: 'adaptive' },
        abortController,
        env: judgeEnv(account),
      },
    })) {
      if (m.type !== 'result') continue;
      const text = String(m.result || '');
      const u = m.modelUsage?.[model] || Object.values(m.modelUsage || {})[0] || {};
      const limit = (m.subtype !== 'success' || m.is_error || !text.includes('{')) ? limitOf(text) : null;
      if (limit) throw new LimitError(limit, text.slice(0, 200));
      if (m.subtype !== 'success' || m.is_error) throw new Error(`${model} ${m.subtype}: ${text.slice(0, 160)}`);
      return { text, usage: { in: u.inputTokens || 0, out: u.outputTokens || 0, usd: m.total_cost_usd || 0 }, ms: Date.now() - t0 };
    }
  } catch (err) {
    if (err instanceof LimitError) throw err;
    const said = String(err?.message || err);
    const limit = limitOf(said);
    if (limit) throw new LimitError(limit, said.slice(0, 200));
    throw err;
  } finally {
    clearTimeout(timer);
  }
  throw new Error(`${model}: no result`);
}
