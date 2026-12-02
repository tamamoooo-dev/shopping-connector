// pc-reader/login.mjs — the Claude accounts both PC readers use, in order
// (main first, then backup), and how each one signs in.
//
// 2026-12-02. The main login's refresh token ran out on 2026-11-22 and the
// readers read nothing for ten days. Owner: "try to make the sign in last
// for a year or more". Claude Code's `claude setup-token` gives a sign-in
// token that lasts one year (code.claude.com/docs/en/authentication), passed
// as CLAUDE_CODE_OAUTH_TOKEN. save-login-token.ps1 asks the owner for one per
// account and keeps it in %USERPROFILE%\.claude-reader\<account>.token (only
// the owner's Windows user can read it; never in the repo). An account with a
// token uses it; one without uses its sign-in folder as before:
//   main    the PC's own Claude login (%USERPROFILE%\.claude)
//   backup  %USERPROFILE%\.claude-backup (login-backup.cmd), or READER_BACKUP_DIR
// A token is never printed or logged; only whether there is one and when it
// was saved (it lasts a year from then).
//
// An account can be kept OUT of both readers with an empty file
// %USERPROFILE%\.claude-reader\<account>.off (2026-12-02, owner: "Let haiku
// use Majed.60 otherwise we wouldn't be able to finish the task because it is
// using our limit": the backup, majed_50, is the owner's own working account).
// Delete the file to let the readers use it again.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const BACKUP_DIR = process.env.READER_BACKUP_DIR || join(homedir(), '.claude-backup');
export const TOKEN_DIR = process.env.READER_TOKEN_DIR || join(homedir(), '.claude-reader');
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

// [{ name, configDir, token?, tokenSavedAt? }]. The backup counts once it is
// signed in or has a token.
export const isOff = (name) => existsSync(join(TOKEN_DIR, `${name}.off`));
export function readerAccounts() {
  const main = savedToken('main');
  const backup = savedToken('backup');
  const backupSignedIn = existsSync(join(BACKUP_DIR, '.credentials.json'));
  return [
    { name: 'main', configDir: null, ...(main || {}) },
    ...(backup || backupSignedIn ? [{ name: 'backup', configDir: BACKUP_DIR, ...(backup || {}) }] : []),
  ].filter((a) => !isOff(a.name));
}
// The accounts kept out (<name>.off), for the ops card.
export const offAccounts = () => ['main', 'backup'].filter(isOff);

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
