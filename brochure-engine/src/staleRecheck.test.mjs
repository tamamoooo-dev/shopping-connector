// staleRecheck.test.mjs — Wednesday's 2-hour stale-store check (2026-12-16).
// Run: node src/staleRecheck.test.mjs
import assert from 'node:assert/strict';
import { isStaleRecheckTick, runStaleRecheck, STALE_MINUTE } from './staleRecheck.js';
import { CRONS, CRON_TRIGGERS } from './crons.js';
import { cronNext } from './ops/status.js';

// The listed schedule is the tick that runs it: Wednesdays, every 2 hours.
{
  const fires = [];
  let at = new Date('2026-12-15T20:00:00Z'); // Tuesday evening
  for (let i = 0; i < 14; i += 1) {
    at = cronNext(CRONS.staleRecheck, at);
    fires.push(at.toISOString().slice(0, 16));
    assert.equal(isStaleRecheckTick(at.getTime()), true, at.toISOString());
  }
  assert.deepEqual(fires.slice(0, 3), ['2026-12-16T00:46', '2026-12-16T02:46', '2026-12-16T04:46']);
  assert.equal(fires[11], '2026-12-16T22:46', '12 checks on Wednesday');
  assert.equal(fires[12].slice(0, 10), '2026-12-23', 'then next Wednesday');
  assert.equal(CRON_TRIGGERS.brochureResume, '*/2 * * * *');
  assert.equal(STALE_MINUTE % 2, 0, 'minute 46 is one of the */2 fires');
  assert.equal(isStaleRecheckTick(Date.parse('2026-12-16T03:46:00Z')), false, 'odd hour');
  assert.equal(isStaleRecheckTick(Date.parse('2026-12-17T02:46:00Z')), false, 'Thursday');
  assert.equal(isStaleRecheckTick(Date.parse('2026-12-16T02:16:00Z')), false, 'the tap-box minute');
}

// Only the stores the Ops Console shows STALE are ingested again.
const flyer = (store, validTo) => ({
  id: `${store}:central:x`, store, region: 'central', source_type: 'pdf', source_url: null,
  storage_key: `${store}/central/x`, valid_to: validTo, detected_at: '2026-12-09T06:00:00Z',
});
const registry = Object.fromEntries(['danube', 'farm', 'nesto', 'prime', 'ramez'].map((id) => [id, { id, label: id, regions: { central: {} } }]));
const ctx = (audit) => ({
  registry,
  metadataStore: {
    listCurrent: async () => [
      flyer('danube', '2026-12-15'), // ended yesterday: STALE
      flyer('farm', '2026-12-22'), // current: OK
      flyer('nesto', '2026-12-14'), // ended, but its last run failed: FAIL
      flyer('ramez', '2026-12-15'), // ended, but publishing its new flyer: PUBLISHING
      // prime: no flyer at all: NO_FLYER
    ],
  },
  objectStore: { get: async () => null },
  collectionStore: {
    listPending: async () => [{ store: 'ramez', region: 'central', advertised_pages: 10, collected_pages: 4, last_error: null, updated_at: '2026-12-16T09:40:00Z' }],
  },
  opsStore: {
    latestByStore: async () => ({
      nesto: { ok: null, fail: { id: 9, ts: '2026-12-16T06:01:00Z', error: 'd4d 500' } },
    }),
    record: async (row) => audit.push(row),
  },
});
{
  const audit = [];
  const dispatched = [];
  const report = await runStaleRecheck(ctx(audit), {
    dispatchStore: async (store) => dispatched.push(store),
    now: Date.parse('2026-12-16T09:46:00Z'),
  });
  assert.deepEqual(report.stale, ['danube']);
  assert.deepEqual(dispatched, ['danube'], 'FAIL, NO_FLYER, PUBLISHING and OK stores are left alone');
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'cron:staleRecheck');
  assert.deepEqual(audit[0].detail, { stale: ['danube'], dispatched: ['danube'] });
}
{
  const audit = [];
  const report = await runStaleRecheck(ctx(audit), {
    dispatchStore: async () => { throw new Error('ingest danube -> HTTP 500'); },
    now: Date.parse('2026-12-16T09:46:00Z'),
  });
  assert.equal(report.failed, 1);
  assert.equal(audit[0].ok, false);
  assert.match(audit[0].error, /HTTP 500/);
}
console.log('staleRecheck.test: all passed');
