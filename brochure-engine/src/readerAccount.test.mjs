// The ops Claude account switch (readerAccount.js; owner 2026-12-03: "right
// activate 60 .. left activate 50 .. the middle is the off button").
import assert from 'node:assert/strict';
import {
  CLAUDE_ACCOUNT_KEY, CLAUDE_ACCOUNTS, DEFAULT_CLAUDE_ACCOUNT,
  normalizeClaudeAccount, readClaudeAccount, writeClaudeAccount,
} from './readerAccount.js';

let passed = 0;
const ok = (cond, label) => {
  assert.ok(cond, label);
  passed += 1;
  console.log(`  ok  ${label}`);
};

ok(JSON.stringify(CLAUDE_ACCOUNTS) === '["backup","off","main"]', 'left to right: 50 · Off · 60');
ok(DEFAULT_CLAUDE_ACCOUNT === 'main', 'nothing chosen yet: Claude 60 (the owner, 2026-12-02)');
ok(normalizeClaudeAccount(' OFF ') === 'off' && normalizeClaudeAccount('both') === null && normalizeClaudeAccount(null) === null,
  'only the three places are known');

const objects = new Map();
const objectStore = {
  async get(key) { return objects.has(key) ? { bytes: objects.get(key) } : null; },
  async put(key, bytes) { objects.set(key, bytes); },
};
const empty = await readClaudeAccount(objectStore);
ok(empty.account === 'main' && empty.source === 'default', 'nothing stored: the default');
ok((await readClaudeAccount(null)).account === 'main', 'no object store: the default, no error');
ok((await readClaudeAccount({ get: async () => { throw new Error('R2 down'); } })).account === 'main', 'a read failure: the default, no error');

const saved = await writeClaudeAccount(objectStore, 'backup', { by: 'ops', now: new Date('2026-12-03T08:00:00Z') });
ok(saved.account === 'backup' && saved.selectedAt === '2026-12-03T08:00:00.000Z', 'a choice is saved');
const back = await readClaudeAccount(objectStore);
ok(back.account === 'backup' && back.selectedBy === 'ops' && back.source === 'stored', 'and read back');
await writeClaudeAccount(objectStore, 'off');
ok((await readClaudeAccount(objectStore)).account === 'off', 'the middle place: off');

await assert.rejects(() => writeClaudeAccount(objectStore, 'both'));
ok(true, 'an unknown place is refused');
await assert.rejects(() => writeClaudeAccount(null, 'main'));
ok(true, 'no object store: a write is refused');
objects.set(CLAUDE_ACCOUNT_KEY, new TextEncoder().encode('{"account":"70"}'));
ok((await readClaudeAccount(objectStore)).account === 'main', 'a damaged record falls back to the default');

console.log(`\nAll ${passed} Claude account switch checks passed.`);
