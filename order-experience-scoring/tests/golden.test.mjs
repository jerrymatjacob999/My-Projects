// Golden data set: orders with the score the team agreed; the evaluation checks each score against it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseGolden, buildGolden, goldenTemplate, goldenColumns } from '../eval/lib/golden.mjs';
import { openGolden } from '../eval/lib/dataset.mjs';
import { normaliseIndex } from '../eval/lib/dataset-core.mjs';
import { makeEngine } from '../eval/lib/engines.mjs';
import { runEval } from '../eval/lib/runner.mjs';
import { computeReport } from '../eval/lib/kpis.mjs';
import { renderHtml, renderMarkdown } from '../eval/lib/report-html.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXP = JSON.parse(fs.readFileSync(path.join(ROOT, 'eval/config/expectations.json'), 'utf8'));
const SAMPLE = path.join(ROOT, 'eval/golden/sample-golden.json');
const sampleDoc = () => JSON.parse(fs.readFileSync(SAMPLE, 'utf8'));

test('a golden set is validated and turned into rows', () => {
  const doc = sampleDoc();
  const order = doc.cases[0].order;
  const g = parseGolden({
    goldenSet: 'G', tolerance: 4,
    cases: [
      { caseId: 'A', scenarioId: 'B1', expectedScore: 45, order },
      { caseId: 'B', scenarioId: 'N1', expected: { score: 82, tolerance: 2 }, label: 'control', history: order },
      { caseId: 'A', expectedScore: 50, order },                       // duplicate id is renamed
      { caseId: 'C', expectedScore: 101, order },                      // out of range
      { caseId: 'D', expectedScore: 60 },                              // no order
      { caseId: 'E', expectedScore: 60, order: { orderId: 'x' } },     // not an order history
      { caseId: 'F', expectedScore: 60, order: { orderId: 'x', changeGroup: [] } }, // empty
      { caseId: 'G', expectedScore: 70, file: 'missing.json' },        // file not uploaded
    ],
  });
  assert.equal(g.name, 'G');
  assert.deepEqual(g.rows.map((r) => r.orderId), ['A', 'B', 'A#2']);
  assert.deepEqual(g.rows.map((r) => [r.expectedScore, r.tolerance, r.label]), [[45, 4, 'FAILURE'], [82, 2, 'CONTROL'], [50, 4, 'FAILURE']]);
  assert.equal(g.rows[0].expectedBand, 'Poor');
  assert.equal(g.errors.length, 5);
  assert.match(g.errors.join(' '), /C\).*0 to 100/);
  assert.match(g.errors.join(' '), /missing\.json was not uploaded/);
  assert.match(g.notes.join(' '), /second is called A#2/);
  assert.equal(g.orders.get('A.json'), order);
  assert.throws(() => parseGolden({ foo: 1 }), /needs a "cases" list/);
  // cases can reference order files uploaded with the golden set; a bare array works too
  const g2 = parseGolden([{ expectedScore: 80, file: 'orders/o1.json' }], { files: new Map([['o1.json', order]]) });
  assert.equal(g2.rows.length, 1);
  assert.equal(g2.rows[0].orderId, order.orderId);
  assert.equal(g2.rows[0].tolerance, 5);
  // the template is a valid golden-set shape but its placeholder order is rejected
  assert.match(parseGolden(goldenTemplate()).errors[0], /changeGroup list is empty/);
});

test('index CSV rows can carry agreed scores', () => {
  const [a, b] = normaliseIndex([{ file: 'a.json', label: 'failure', expectedScore: '48', tolerance: '3' }, { file: 'b.json', label: 'control' }]);
  assert.deepEqual([a.expectedScore, a.tolerance, a.expectedBand], [48, 3, 'Poor']);
  assert.equal(b.expectedScore, undefined);
  assert.deepEqual(goldenColumns({ expectedScore: '75' }), { expectedScore: 75, tolerance: 5, expectedBand: 'Good' });
});

test('a golden run reports agreement per order and per scenario, without showing the scorer the agreed score', async () => {
  const ds = openGolden(SAMPLE);
  assert.equal(ds.index.length, 5);
  const seen = [];
  const offline = makeEngine({ engine: 'offline' });
  const engine = { ...offline, score: async (h) => { seen.push(JSON.stringify(h)); return offline.score(h); } };
  const run = await runEval({ dataset: ds, rows: ds.index, engine, trials: 2, meta: { name: 'golden', memory: 'none', golden: ds.golden } });
  assert.ok(seen.every((s) => !/expectedScore|SCHED-01|EXAMPLE ONLY/.test(s)), 'the agreed scores and case ids never reach the scorer');
  assert.ok(run.orders.every((o) => Number.isFinite(o.expectedScore) && o.tolerance === 5));

  const report = computeReport(run, { expectations: EXP });
  const g = report.kpis.find((k) => k.id === 'golden');
  assert.equal(g.n, 1);
  assert.equal(g.main, true);
  // offline scores 48, 70, 83, 86, 88 against agreed 45, 62, 78, 82, 88
  const byId = Object.fromEntries(g.cases.map((c) => [c.caseId, c]));
  assert.deepEqual([byId['SCHED-01'].actual, byId['SCHED-01'].error, byId['SCHED-01'].within], [48, 3, true]);
  assert.deepEqual([byId['CLEAN-01'].error, byId['CLEAN-01'].within, byId['CLEAN-01'].trialsWithin], [0, true, 2]);
  assert.equal(g.metrics.within, 4);
  assert.equal(g.metrics.withinToleranceRate, 0.8);
  assert.equal(g.metrics.tooHigh, 1);
  assert.equal(g.metrics.tooLow, 0);
  assert.equal(g.metrics.meanAbsError, 4);
  assert.equal(g.status, 'warn');
  assert.equal(g.cases[0].caseId, 'DELAY-01', 'biggest miss first');
  assert.equal(g.byScenario.length, 5);
  assert.equal(report.meta.golden.name, 'Sample golden set (5 bundled orders)');
  const goldenFinding = report.findings.find((f) => f.id === 'golden');
  assert.match(goldenFinding.text, /^1 order scored too high: the score is too generous/);
  assert.match(report.summary.headline, /^4 of 5 orders in the golden set scored within ±5 points/);

  const html = renderHtml(report);
  assert.match(html, /id="kpi-golden"/);
  assert.match(html, /DELAY-01/);
  assert.match(html, /golden set Sample golden set/);
  assert.ok(!/\bNaN\b|undefined/.test(html));
  assert.match(renderMarkdown(report), /## Golden set: Sample golden set[\s\S]*\| DELAY-01 \| DELAY \| 62 ±5 \| 70 \| \+8 \| too high \|/);

  // a failed call is "not scored", not a miss
  run.orders[0].trials = [{ error: 'boom', latencyMs: 0 }];
  const g2 = computeReport(run, { expectations: EXP }).kpis.find((k) => k.id === 'golden');
  assert.equal(g2.metrics.notScored, 1);
  assert.equal(g2.metrics.scored, 4);
});

test('without agreed scores the golden KPI is not measured and the report explains how to add one', async () => {
  const run = { meta: { name: 'x', engine: 'offline/heuristic-v1', trials: 1 }, orders: [{ orderId: 'a', label: 'UNLABELED', trials: [{ score: 80, events: [] }], perturbed: {} }] };
  const report = computeReport(run, { expectations: EXP });
  const g = report.kpis.find((k) => k.id === 'golden');
  assert.equal(g.status, 'not_measured');
  assert.match(renderHtml(report), /Upload golden set/);
  assert.match(report.summary.headline, /upload a golden data set/);
});

test('a golden set where every case went wrong shows how many were caught, not an accuracy', async () => {
  const order = sampleDoc().cases[0].order;
  const g = parseGolden({ cases: [
    { caseId: 'X1', expectedScore: 40, label: 'FAILURE', order },
    { caseId: 'X2', expectedScore: 60, label: 'AT_RISK', order },
  ] });
  assert.deepEqual(g.rows.map((r) => r.label), ['FAILURE', 'FAILURE']);
  assert.match(g.notes.join(' '), /Cases labelled AT_RISK are labelled from their agreed score/);
  assert.match(g.notes.join(' '), /Every case in this set went wrong[\s\S]*cases that went well \(label CONTROL/);
  assert.ok(!('sourceLabel' in g.rows[0]));

  const row = (id, score) => ({ orderId: id, label: 'FAILURE', expectedScore: 45, tolerance: 5, trials: [{ score, events: [] }], perturbed: {} });
  const run = { meta: { name: 'x', engine: 'offline/heuristic-v1', trials: 1 }, orders: [row('a', 40), row('b', 55), row('c', 75)] };
  const report = computeReport(run, { expectations: EXP });
  const a = report.kpis.find((k) => k.id === 'accuracy');
  assert.equal(a.value, null);
  assert.equal(a.status, 'not_measured');
  assert.equal(a.display, '2 of 3 caught');
  assert.deepEqual([a.metrics.tp, a.metrics.fn, a.metrics.recall], [2, 1, 0.667]);
  assert.match(report.kpis.find((k) => k.id === 'discrimination').label, /went well \(CONTROL\)/);
  const f = report.findings.find((x) => x.id === 'accuracy');
  assert.match(f.title, /every order in this set went wrong/);
  assert.match(f.action, /label CONTROL/);
  assert.match(report.summary.headline, /accuracy cannot be measured; the score flagged 2 of 3/);
  const html = renderHtml(report);
  assert.match(html, /Bad orders caught/);
  assert.ok(!/\bNaN\b/.test(html));
});

test('a golden set can be rebuilt from loaded orders for the team to edit', async () => {
  const doc = sampleDoc();
  const g = parseGolden(doc);
  g.rows[0].expectedScore = 40;
  delete g.rows[1].expectedScore;
  const out = await buildGolden(g.rows, async (r) => g.orders.get(r.file), { name: 'Edited', tolerance: 5 });
  assert.equal(out.goldenSet, 'Edited');
  assert.equal(out.cases[0].expectedScore, 40);
  assert.equal(out.cases[1].expectedScore, null);
  assert.equal(out.cases[0].order.orderId, doc.cases[0].order.orderId);
  const back = parseGolden(out);
  assert.equal(back.rows.length, 4, 'a case left without an agreed score is reported, not silently kept');
  assert.equal(back.errors.length, 1);
  assert.match(back.errors[0], /no agreed score yet/);
});

test('the CLI runs a golden set and prints the misses', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'golden-'));
  // a golden set whose cases name order files kept next to it
  const doc = sampleDoc();
  const cases = doc.cases.slice(0, 2).map(({ order, ...c }) => { fs.writeFileSync(path.join(dir, `${c.caseId}.json`), JSON.stringify(order)); return { ...c, file: `${c.caseId}.json` }; });
  fs.writeFileSync(path.join(dir, 'g.json'), JSON.stringify({ goldenSet: 'CLI set', cases }));
  const out = path.join(dir, 'run.json');
  const text = execFileSync(process.execPath, [path.join(ROOT, 'eval/run.mjs'), '--golden', path.join(dir, 'g.json'), '--memory', 'none', '--trials', '1', '--perturb', 'none', '--tolerance', '7', '--out', out], { encoding: 'utf8' });
  assert.match(text, /Golden {4}CLI set: 2 orders with agreed scores \(default tolerance ±7\)/);
  assert.match(text, /1 of 2 orders within tolerance/);
  assert.match(text, /DELAY-01 \(DELAY\): agreed 62 ±7, scored 70 \(\+8\)/);
  const run = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(run.meta.golden.name, 'CLI set');
  assert.throws(() => openGolden(path.join(dir, 'nope.json')), /not found/);
});

// A flat change log also has a "changeGroup" list but no order versions: before this check every such
// order went through the scorer with an empty timeline and came back at the 80 baseline.
const flatLog = () => ({
  orderId: 'XA-ORD-1', orderVersion: 3, orderStatus: 'CANCELLED',
  changeGroup: [
    { changeGroupId: 'CG-001', orderVersion: 1, reasonCode: 'BOOKING', changes: [{ action: 'ADD', entity: 'SEGMENT', entityId: 'SEG1' }] },
    { changeGroupId: 'CG-002', orderVersion: 2, reasonCode: 'CANCELLATION', changes: [{ action: 'UPDATE', entity: 'SEGMENT', entityId: 'SEG1', field: 'status', oldValue: 'CONFIRMED', newValue: 'CANCELLED' }] },
  ],
});

test('orders in a flat change-log shape are refused with an explanation, not scored at the baseline', async () => {
  const { orderFormatProblem } = await import('../js/util.js');
  const good = sampleDoc().cases[0].order;
  assert.equal(orderFormatProblem(good), null);
  assert.match(orderFormatProblem(flatLog()), /flat change log/);
  assert.match(orderFormatProblem({ changeGroup: [{ changeOperationGroup: [{ orderVersionNumber: 1 }] }] }), /no order versions/);

  const g = parseGolden({ cases: [{ caseId: 'OK', expectedScore: 50, order: good }, { caseId: 'FLAT', expectedScore: 40, order: flatLog() }] });
  assert.deepEqual(g.rows.map((r) => r.orderId), ['OK']);
  assert.equal(g.errors.length, 1);
  assert.match(g.errors[0], /FLAT.*flat change log/);
  assert.match(g.formatHelp, /changeOperationGroup/);
  assert.equal(parseGolden({ cases: [{ caseId: 'OK', expectedScore: 50, order: good }] }).formatHelp, '');

  // the runner never sends an unreadable order to the model or the judge: it is recorded as not scored
  let calls = 0;
  const engine = { score: async () => { calls++; return { score: 80, events: [], model: 'x', usage: {} }; } };
  const judgeCalls = [];
  const rows = [{ file: 'f.json', orderId: 'FLAT', label: 'FAILURE', expectedScore: 40, tolerance: 5 }];
  const run = await runEval({
    dataset: { load: async () => flatLog() }, rows, engine, trials: 2, perturb: ['rename'],
    judge: { settings: {} }, fetchImpl: async (...a) => { judgeCalls.push(a); throw new Error('judge must not be called'); },
  });
  assert.equal(calls, 0);
  assert.equal(judgeCalls.length, 0);
  assert.ok(run.orders[0].trials.every((t) => /not scored, it is a flat change log/.test(t.error)));
  const gk = computeReport(run, { expectations: EXP }).kpis.find((k) => k.id === 'golden');
  assert.equal(gk.metrics.notScored, 1);
  assert.equal(gk.metrics.scored, 0);
});
