// The judge for other sizes (2026-12-08), step 3: score runs of
// judge-other-sizes.mjs against the labels. "found" = the product, two yeses;
// "wrong" = not the product, two yeses; a wrong one at or under the target is
// a false deal. With $DIR/other-sizes.json, also only what the sweep would
// ask (a listing naming none of the product's words never reaches the judge).
//   DIR=<export dir> node score.mjs out-qwen-v5.json out-haiku-v5.json …
import { existsSync, readFileSync } from 'node:fs';
const DIR = process.env.DIR || '.';
const asked = existsSync(`${DIR}/other-sizes.json`)
  ? new Set(JSON.parse(readFileSync(`${DIR}/other-sizes.json`, 'utf8')).filter((o) => o.toJudge).map((o) => o.id))
  : null;
function line(rows) {
  const f = (p) => rows.filter(p).length;
  const wrong = rows.filter((r) => r.truth === 'no' && r.final === 'yes');
  return `found ${f((r) => r.truth === 'yes' && r.final === 'yes')}/${f((r) => r.truth === 'yes')} · wrong ${wrong.length}`
    + ` (false deals ${wrong.filter((r) => r.value <= r.target).length}) · unclear called yes ${f((r) => r.truth === 'amb' && r.final === 'yes')}/${f((r) => r.truth === 'amb')}`
    + ` · unsure ${f((r) => r.final === 'unsure')} · no answer ${f((r) => r.final === null)}`;
}
for (const name of process.argv.slice(2)) {
  const file = existsSync(name) ? name : `${DIR}/${name}`;
  const { usage, failed, rows, raw } = JSON.parse(readFileSync(file, 'utf8'));
  const ms = raw.map((x) => x.ms).filter(Boolean).sort((a, b) => a - b);
  const at = (p) => (ms[Math.min(ms.length - 1, Math.floor(p * ms.length))] / 1000).toFixed(1);
  console.log(`${name}: ${usage.calls} calls, ${failed} failed, ${at(0.5)} s half, ${at(0.9)} s nine in ten, ${at(1)} s slowest;`
    + ` tokens ${usage.in}/${usage.out}, neurons ${Math.round(usage.neurons)}`);
  console.log(`  all ${rows.length}: ${line(rows)}`);
  if (asked) console.log(`  asked by the sweep ${rows.filter((r) => asked.has(r.id)).length}: ${line(rows.filter((r) => asked.has(r.id)))}`);
  for (const k of ['v1', 'v2']) {
    console.log(`  one vote (${k}): yes on the product ${rows.filter((r) => r.truth === 'yes' && r[k] === 'yes').length}, yes on another ${rows.filter((r) => r.truth === 'no' && r[k] === 'yes').length}`);
  }
  for (const r of rows.filter((x) => x.truth === 'no' && x.final === 'yes')) {
    console.log(`  WRONG #${r.watch} ${r.value <= r.target ? 'DEAL' : '    '} ${r.store} ${r.pack}x${r.item} ${r.value} | ${String(r.name).slice(0, 70)} | ${r.why}`);
  }
}
