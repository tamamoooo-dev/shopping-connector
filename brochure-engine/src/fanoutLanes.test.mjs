// fanoutLanes.test.mjs — the 06:00 fan-out's lanes and child-failure counting (2026-12-16).
// Run: node src/fanoutLanes.test.mjs
import assert from 'node:assert/strict';
import { runFanOut, reportFailure, PIPELINE_FANOUT_LANES } from './scheduler.js';

const registryOf = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, {}]));
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

// At most `concurrency` dispatches in flight; every store still dispatched once,
// and the report keeps registry order.
{
  let inFlight = 0;
  let peak = 0;
  const seen = [];
  const report = await runFanOut(registryOf(19), async (store) => {
    seen.push(store);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await tick();
    await tick();
    inFlight -= 1;
    return { totals: { detected: 0, new: 0, deduped: 0, failed: 0 } };
  }, { concurrency: PIPELINE_FANOUT_LANES });
  assert.equal(PIPELINE_FANOUT_LANES, 4);
  assert.equal(peak, 4, 'four lanes');
  assert.equal(seen.length, 19);
  assert.equal(new Set(seen).size, 19, 'each store once');
  assert.deepEqual(report.stores.map((s) => s.store), Object.keys(registryOf(19)));
  assert.equal(report.dispatched, 19);
  assert.equal(report.ok, 19);
  assert.equal(report.failed, 0);
}

// No limit given: every store starts at once, as before.
{
  let inFlight = 0;
  let peak = 0;
  await runFanOut(registryOf(19), async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await tick();
    inFlight -= 1;
    return {};
  });
  assert.equal(peak, 19);
}

// A rejected dispatch and a store whose report says it failed both count as
// failed, with the child's own error text; one failure never stops the rest.
{
  const report = await runFanOut(registryOf(4), async (store) => {
    if (store === 's0') throw new Error('ingest s0 -> HTTP 500');
    if (store === 's1') {
      return {
        targets: [{ store: 's1', failed: 1, errors: ['D1_ERROR: D1 DB is overloaded.'] }],
        totals: { detected: 0, new: 0, deduped: 0, failed: 1 },
        resumable: { complete: false, error: 'D1_ERROR: D1 DB is overloaded.' },
      };
    }
    if (store === 's2') return { detected: 0, new: 0, deduped: 0, failed: 2 }; // totals only
    return { targets: [], totals: { detected: 1, new: 1, deduped: 0, failed: 0 } };
  }, { concurrency: 2 });
  assert.equal(report.ok, 1);
  assert.equal(report.failed, 3);
  const by = Object.fromEntries(report.stores.map((s) => [s.store, s]));
  assert.equal(by.s0.error, 'ingest s0 -> HTTP 500');
  assert.equal(by.s0.result, undefined);
  assert.equal(by.s1.error, 'D1_ERROR: D1 DB is overloaded.');
  assert.equal(by.s1.result.totals.failed, 1, 'the report is kept');
  assert.equal(by.s2.error, 'ingest reported 2 failed target(s)');
  assert.equal(by.s3.ok, true);
}

// reportFailure reads offers failures too, and is null for a clean report.
{
  assert.equal(reportFailure(null), null);
  assert.equal(reportFailure({ totals: { failed: 0 } }), null);
  assert.equal(reportFailure({ detected: 3, failed: 0 }), null);
  assert.equal(
    reportFailure({ totals: { failed: 0 }, offers: { totals: { failed: 1 }, targets: [{ errors: ['d4d offers -> HTTP 503'] }] } }),
    'd4d offers -> HTTP 503',
  );
  assert.equal(reportFailure({ totals: { failed: 1 }, targets: [{ errors: [] }], resumable: { error: 'stopped' } }), 'stopped');
}

// An empty registry dispatches nothing.
{
  const report = await runFanOut({}, async () => assert.fail('no dispatch'), { concurrency: 4 });
  assert.equal(report.dispatched, 0);
  assert.equal(report.failed, 0);
}

console.log('fanoutLanes.test.mjs: ok');
