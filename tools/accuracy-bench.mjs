#!/usr/bin/env node
// Headless runner for accuracy-bench.html: runs the seeded scene benchmark in
// parallel Chrome instances (shards), merges the results, prints a compact table, writes
// JSON and optionally compares against a baseline.
//
// Usage:
//   node tools/accuracy-bench.mjs [--base http://localhost:8017] [--n 200] [--seed 1]
//        [--family flow,c4] [--ocr 1] [--jobs 4] [--out result.json]
//        [--baseline earlier-result.json] [--tolerance 1] [--timeout 900]
//
// Exit codes: 0 ok, 1 regression against baseline (edge F1, node recall or
// label accuracy down by more than --tolerance percentage points), 2 error.

import { writeFileSync, readFileSync } from 'node:fs';
import { launchChrome, connect, openPage, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; };
const base = opt('--base', 'http://localhost:8017').replace(/\/+$/, '');
const n = Number(opt('--n', '200')), seed = Number(opt('--seed', '1'));
const family = opt('--family', ''), ocr = opt('--ocr', '1');
const only = opt('--only', ''), capture = opt('--capture', '');
const jobs = Math.max(1, Number(opt('--jobs', '1')));
const outFile = opt('--out', ''), baselineFile = opt('--baseline', '');
const tolerance = Number(opt('--tolerance', '1'));
const timeoutSec = Number(opt('--timeout', '900'));

const KEYS = [
  ['nodeRecall', 'Nodes', 'pct', 1], ['shapeAcc', 'Shape', 'pct', 1], ['labelAcc', 'Label', 'pct', 1],
  ['labelExact', 'Exact', 'pct', 1], ['color', 'Color', 'pct', 1], ['edgeP', 'E-Prec', 'pct', 1],
  ['edgeR', 'E-Rec', 'pct', 1], ['edgeF1', 'E-F1', 'pct', 1], ['dir', 'Dir.', 'pct', 1], ['taken', 'Taken', 'pct', 1],
  ['edgeLabels', 'E-Text', 'pct', 1], ['containers', 'Cont.', 'pct', 1], ['extra', 'Extra', 'num', -1],
  ['unbound', 'Unbound', 'num', -1], ['effort', 'Effort', 'num', -1], ['ms', 'ms/sc', 'ms', -1],
];
const GATES = ['edgeF1', 'nodeRecall', 'labelAcc'];
const fmt = (v, kind) => (v == null ? '–' : kind === 'pct' ? (v * 100).toFixed(1) : kind === 'ms' ? String(Math.round(v)) : v.toFixed(2));

function printTable(result) {
  const rows = [...Object.entries(result.families), ['TOTAL', result.total]];
  const head = ['Family', 'Sc', ...KEYS.map(k => k[1])];
  const body = rows.map(([name, r]) => [name, String(r.scenes), ...KEYS.map(([k, , kind]) => fmt(r.m[k], kind))]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map(b => b[i].length)));
  const line = cells => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  console.log(line(head));
  for (const b of body) console.log(line(b));
}

function compare(result, baseline) {
  const lines = [];
  let failed = false;
  const groups = [['TOTAL', result.total, baseline.total],
    ...Object.entries(result.families).map(([f, r]) => [f, r, baseline.families?.[f]])];
  for (const [name, cur, old] of groups) {
    if (!old) continue;
    for (const [k, label, kind, sign] of KEYS) {
      if (k === 'ms' || cur.m[k] == null || old.m[k] == null) continue;
      const delta = cur.m[k] - old.m[k];
      const pp = kind === 'pct' ? delta * 100 : delta;
      if (Math.abs(pp) < (kind === 'pct' ? 0.5 : 0.05)) continue;
      const better = delta * sign > 0;
      lines.push(`${better ? '+' : '-'} ${name.padEnd(7)} ${label.padEnd(8)} ${fmt(old.m[k], kind)} -> ${fmt(cur.m[k], kind)} (${pp > 0 ? '+' : ''}${pp.toFixed(kind === 'pct' ? 1 : 2)}${kind === 'pct' ? ' pp' : ''})`);
      if (name === 'TOTAL' && GATES.includes(k) && -pp > tolerance) failed = true;
    }
  }
  const p = baseline.params || {};
  if (p.n !== n || p.seed !== seed || (p.family || '') !== family) {
    lines.unshift(`Note: the baseline was created with n=${p.n}, seed=${p.seed}, family=${p.family || 'all'}.`);
  }
  return { lines, failed };
}

async function main() {
  const started = Date.now();
  // A stopped server would otherwise leave every tab waiting until the timeout.
  const alive = () => fetch(`${base}/VERSION`, { signal: AbortSignal.timeout(8000) }).then(r => r.ok, () => false);
  if (!await alive()) throw new Error(`Server ${base} does not answer.`);
  // One Chrome per shard: tabs that share a browser run in the background and
  // compute much slower; separate instances scale and give identical counts.
  const browsers = await Promise.all(Array.from({ length: jobs }, async () => {
    const { endpoint, close } = await launchChrome({ watchdogMs: (timeoutSec + 60) * 1000 });
    const cdp = connect(endpoint);
    await cdp.ready;
    return { cdp, close };
  }));
  const shutdown = () => { for (const b of browsers) { b.cdp.close(); b.close(); } };
  const query = `n=${n}&seed=${seed}&ocr=${ocr}${family ? `&family=${encodeURIComponent(family)}` : ''}`;
  const pages = [];
  for (let k = 0; k < jobs; k++) {
    pages.push(await openPage(browsers[k].cdp, `${base}/accuracy-bench.html?${query}&shard=${k}/${jobs}${only ? `&only=${only}` : ''}${capture ? `&capture=${capture}` : ''}`));
  }
  let lastReport = 0;
  const shards = [];
  while (Date.now() - started < timeoutSec * 1000) {
    await sleep(2000);
    const states = await Promise.all(pages.map(p => p.evaluate(
      'window.__bench ? { done: window.__bench.done, progress: window.__bench.progress, count: window.__bench.count } : null',
      { timeoutMs: 20000 }).catch(() => null)));
    const done = states.filter(s => s?.done).length;
    const progress = states.reduce((s, x) => s + (x?.progress || 0), 0), total = states.reduce((s, x) => s + (x?.count || 0), 0);
    if (Date.now() - lastReport > 30000) { lastReport = Date.now(); process.stderr.write(`  ${progress}/${total || '?'} scenes, ${Math.round((Date.now() - started) / 1000)} s\n`); }
    if (done === pages.length) break;
    if (Date.now() - started > 25000 && states.some(s => !s) && !await alive()) {
      shutdown(); throw new Error(`Server ${base} no longer answers.`);
    }
  }
  for (const [k, p] of pages.entries()) {
    const data = await p.evaluate('window.__bench && window.__bench.done ? { scenes: window.__bench.scenes, version: window.__bench.version, params: window.__bench.params } : null', { timeoutMs: 60000 }).catch(() => null);
    if (!data) {
      console.error(`Shard ${k}/${jobs} not finished.${p.errors.length ? ' JS: ' + p.errors[0].split('\n')[0] : ''}`);
      shutdown(); process.exit(2);
    }
    shards.push(data);
  }
  const scenes = shards.flatMap(s => s.scenes).sort((a, b) => a.index - b.index);
  const agg = await pages[0].evaluate(`window.__benchAggregate(${JSON.stringify(scenes)})`, { timeoutMs: 60000 });
  for (const p of pages) await p.close();
  shutdown();

  const seconds = Math.round((Date.now() - started) / 1000);
  const result = {
    tool: 'accuracy-bench', version: shards[0].version, createdAt: new Date().toISOString(),
    params: { n, seed, family, capture, ocr: ocr !== '0', ocrActive: shards[0].params.ocrActive, jobs }, seconds,
    total: agg.total, families: agg.families,
    scenes: scenes.map(({ src, svg, ...rest }) => rest),
  };
  printTable(result);
  const errors = scenes.filter(s => s.error);
  console.log(`\n${scenes.length} scenes, seed ${seed}, OCR ${result.params.ocrActive ? 'on' : 'off'}, ${jobs} tabs, ${seconds} s`
    + (errors.length ? `, ${errors.length} errors (for example #${errors[0].index}: ${errors[0].error})` : ''));
  if (outFile) { writeFileSync(outFile, JSON.stringify(result, null, 1) + '\n'); console.log(`JSON: ${outFile}`); }
  let exitCode = 0;
  if (baselineFile) {
    const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
    const { lines, failed } = compare(result, baseline);
    console.log(`\nComparison with ${baselineFile} (version ${baseline.version || '?'}):`);
    console.log(lines.length ? lines.join('\n') : '  no change');
    if (failed) { console.log(`REGRESSION: total edge F1, node recall or label accuracy dropped by more than ${tolerance} pp.`); exitCode = 1; }
  }
  process.exit(exitCode);
}

main().catch(error => { console.error(error.message); process.exit(2); });
