#!/usr/bin/env node
// Builds the KPI report from a run record.
//
//   node eval/report.mjs --run <run.json> [--baseline <run.json>] [--out <dir>] [--expectations <json>]
//
// Writes <dir>/report.html (open it in a browser), <dir>/kpis.json and <dir>/summary.md.
// Exit code 0 always; add --fail-on fail|warn to exit 1 when any KPI is at or below that status (for CI).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeReport, expectationsFrom } from './lib/kpis.mjs';
import { renderHtml, renderMarkdown } from './lib/report-html.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parse(argv) {
  const a = { expectations: path.join(HERE, 'config/expectations.json') };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = () => argv[++i];
    if (k === '--run') a.run = v();
    else if (k === '--baseline') a.baseline = v();
    else if (k === '--out') a.out = v();
    else if (k === '--expectations') a.expectations = v();
    else if (k === '--fail-on') a.failOn = v();
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`Unknown option ${k}`);
  }
  return a;
}

export function buildReport({ runFile, baselineFile, expectationsFile }) {
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const baseline = baselineFile ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : null;
  const expectations = expectationsFrom(JSON.parse(fs.readFileSync(expectationsFile, 'utf8')));
  return computeReport(run, { baseline, expectations });
}

async function main() {
  const a = parse(process.argv.slice(2));
  if (a.help || !a.run) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    process.exit(a.help ? 0 : 1);
  }
  const report = buildReport({ runFile: a.run, baselineFile: a.baseline, expectationsFile: a.expectations });
  const out = a.out || path.join(HERE, 'reports', path.basename(a.run, '.json'));
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'report.html'), renderHtml(report));
  fs.writeFileSync(path.join(out, 'kpis.json'), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(out, 'summary.md'), renderMarkdown(report));
  for (const k of report.kpis) console.log(`${String(k.n).padStart(2)}. ${k.name.padEnd(34)} ${k.display.padEnd(14)} ${k.status.toUpperCase()}`);
  console.log(`\nWrote ${path.relative(process.cwd(), path.join(out, 'report.html'))} (+ kpis.json, summary.md)`);
  if (a.failOn) {
    const bad = a.failOn === 'warn' ? ['warn', 'fail'] : ['fail'];
    if (report.kpis.some((k) => bad.includes(k.status))) process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(1); });
}
