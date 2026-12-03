// pc-reader/login.mjs — the Claude account both PC readers use, and how it
// signs in.
//
// 2026-12-02. The main login's refresh token ran out on 2026-11-22 and the
// readers read nothing for ten days. Owner: "try to make the sign in last
// for a year or more". Claude Code's `claude setup-token` gives a sign-in
// token that lasts one year (code.claude.com/docs/en/authentication), passed
// as CLAUDE_CODE_OAUTH_TOKEN. save-login-token.ps1 asks the owner for one per
// account and keeps it in %USERPROFILE%\.claude-reader\<account>.token (only
// the owner's Windows user can read it; never in the repo). An account with a
// token uses it; one without uses its sign-in folder as before:
//   main    "Claude 60": the PC's own Claude login (%USERPROFILE%\.claude)
//   backup  "Claude 50": %USERPROFILE%\.claude-backup (login-backup.cmd), or
//           READER_BACKUP_DIR
// A token is never printed or logged; only whether there is one and when it
// was saved (it lasts a year from then).
//
// ONE ACCOUNT, picked on the ops card (2026-12-03, owner: "use a toggle in
// engine ops right activate 60 .. left activate 50 .. the middle is the off
// button"; src/readerAccount.js). The readers ask GET /reader/account at the
// start of a run, and every queue answer carries the switch. They never move
// to the other account by themselves: Claude 50 is the owner's own working
// account (2026-12-02: the readers ran it into its limit). 'off': no Claude
// at all; the engine has Mistral read. The last answer is kept in
// logs/claude-account.txt for a moment the engine does not answer; never
// answered: Claude 60.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const BACKUP_DIR = process.env.READER_BACKUP_DIR || join(homedir(), '.claude-backup');
export const TOKEN_DIR = process.env.READER_TOKEN_DIR || join(homedir(), '.claude-reader');
export const CHOICES = Object.freeze(['main', 'backup', 'off']);
export const DEFAULT_CHOICE = 'main';
const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function savedToken(name) {
  const file = join(TOKEN_DIR, `${name}.token`);
  try {
    const token = readFileSync(file, 'utf8').trim();
    return token ? { token, tokenSavedAt: statSync(file).mtime.toISOString() } : null;
  } catch {
    return null;
  }
}

// Every account the PC can sign in with: [{ name, configDir, token?, tokenSavedAt? }].
// The backup counts once it is signed in or has a token.
export function allAccounts() {
  const main = savedToken('main');
  const backup = savedToken('backup');
  const backupSignedIn = existsSync(join(BACKUP_DIR, '.credentials.json'));
  return [
    { name: 'main', configDir: null, ...(main || {}) },
    ...(backup || backupSignedIn ? [{ name: 'backup', configDir: BACKUP_DIR, ...(backup || {}) }] : []),
  ];
}

// The account the switch picked, as a list of at most one: [] when it is
// 'off', or when the picked account is not signed in on this PC.
export function readerAccounts(choice = DEFAULT_CHOICE) {
  const name = CHOICES.includes(choice) ? choice : DEFAULT_CHOICE;
  return allAccounts().filter((a) => a.name === name);
}

// -> { account: 'main' | 'backup' | 'off', changed, from: 'engine' | 'saved' | 'default' }.
// `engine` is the reader's own fetch helper (it throws on an HTTP error).
export async function accountChoice(engine, logDir) {
  const file = join(logDir, 'claude-account.txt');
  let saved = null;
  try {
    saved = readFileSync(file, 'utf8').trim();
  } catch {
    /* never answered */
  }
  if (!CHOICES.includes(saved)) saved = null;
  let told = null;
  try {
    told = (await engine('/reader/account'))?.account;
  } catch {
    /* the engine did not answer (or does not know the switch yet) */
  }
  if (CHOICES.includes(told)) {
    if (told !== saved) saveChoice(logDir, told);
    return { account: told, changed: told !== saved, from: 'engine' };
  }
  return { account: saved || DEFAULT_CHOICE, changed: false, from: saved ? 'saved' : 'default' };
}

export function saveChoice(logDir, account) {
  try {
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'claude-account.txt'), account);
  } catch {
    /* asked again next run */
  }
}

// The environment a call on this account runs with.
export function accountEnv(account, extra = {}) {
  const env = { ...process.env, ...extra };
  // Never a token inherited from the shell: each account brings its own.
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  if (account.configDir) env.CLAUDE_CONFIG_DIR = account.configDir;
  if (account.token) env.CLAUDE_CODE_OAUTH_TOKEN = account.token;
  return env;
}

// For logs and the ops card: how the account signs in, never the token.
export function loginOf(account) {
  if (!account.token) return { login: 'sign-in' };
  const renewBy = new Date(Date.parse(account.tokenSavedAt) + YEAR_MS).toISOString().slice(0, 10);
  return { login: 'year-token', renewBy };
}
