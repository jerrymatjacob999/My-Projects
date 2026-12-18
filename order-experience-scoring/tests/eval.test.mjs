// Tests for the evaluation harness (eval/): dataset loading, sampling, perturbations, the runner,
// the KPIs and the report. Uses the bundled samples as a small labelled dataset.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadSample, sampleFiles, SAMPLES } from './helpers.mjs';
import { parseCsv, openDataset, sampleRows, stripLeakage, readZip } from '../eval/lib/dataset.mjs';
import { aucLowerIsPositive, psi, sd, probLess, spearman } from '../eval/lib/stats.mjs';
import { PERTURBATIONS, shiftDates, renamePassengers } from '../eval/lib/perturb.mjs';
import { makeEngine, costUsd } from '../eval/lib/engines.mjs';
import { runEval } from '../eval/lib/runner.mjs';
import { computeReport, KPI_DEFS } from '../eval/lib/kpis.mjs';
import { renderHtml, renderMarkdown } from '../eval/lib/report-html.mjs';
import { parseArgs } from '../eval/run.mjs';
import { scoreOrder } from '../js/scorer.js';
import { rng } from '../eval/lib/stats.mjs';

const EXP = JSON.parse(fs.readFileSync(new URL('../eval/config/expectations.json', import.meta.url), 'utf8'));

// The five samples as a tiny labelled dataset: the schedule change is a failure, the rest controls.
const LABELS = {
  'schedule-change-beyond-threshold.json': ['FAILURE', 'B1', 'Involuntary disruption', 'Schedule change beyond threshold'],
  'goodwill-voucher-after-delay.json': ['CONTROL', 'N05', 'No fault (near-miss control)', 'Goodwill voucher issued once'],
  'change-fee-waived-disruption-waiver.json': ['CONTROL', 'N04', 'No fault (near-miss control)', 'Change fee correctly waived'],
  'refund-within-quoted-timeline.json': ['CONTROL', 'N03', 'No fault (near-miss control)', 'Refund completed within quoted timeline'],
  'ancillaries-at-booking-completed.json': ['CONTROL', 'N06', 'No fault (near-miss control)', 'Ancillaries booked, all fulfilled'],
};
function indexCsv() {
  const head = 'file,orderId,label,scenarioId,category,scenarioName,createdUtc,versions,orderSummary';
  const rows = sampleFiles().map((f) => {
    const h = loadSample(f);
    const [label, sid, cat, name] = LABELS[f];
    return [f, h.orderId, label, sid, cat, name, '2026-07-01', 3, `"Narrative, with a comma and ""quotes"""`].join(',');
  });
  return [head, ...rows].join('\n') + '\n';
}

/** Minimal stored (uncompressed) zip writer, plus one deflated entry, for the reader test. */
function makeZip(files) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content, deflate] of files) {
    const data = Buffer.from(content);
    const body = deflate ? zlib.deflateRawSync(data) : data;
    const n = Buffer.from(name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, body); centrals.push(ch, n);
    offset += 30 + n.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function tmpDataset() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oes-eval-'));
  const files = [['data/order_index.csv', indexCsv(), true], ...sampleFiles().map((f) => [`data/orders/${f}`, fs.readFileSync(path.join(SAMPLES, f), 'utf8'), f.startsWith('s')])];
  const zip = path.join(dir, 'ds.zip');
  fs.writeFileSync(zip, makeZip(files));
  return zip;
}

test('CSV parser handles quoted commas, escaped quotes and newlines', () => {
  const rows = parseCsv('a,b,c\n1,"x, y","say ""hi"""\n2,"multi\nline",z\r\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].b, 'x, y');
  assert.equal(rows[0].c, 'say "hi"');
  assert.equal(rows[1].b, 'multi\nline');
  assert.equal(rows[1].c, 'z');
});

test('dataset opens straight from a zip (stored and deflated entries)', async () => {
  const zip = tmpDataset();
  assert.ok(readZip(fs.readFileSync(zip)).names.includes('data/order_index.csv'));
  const ds = await openDataset(zip);
  assert.equal(ds.index.length, 5);
  const row = ds.index.find((r) => r.label === 'FAILURE');
  assert.equal(row.scenarioId, 'B1');
  assert.equal(row.orderSummary, 'Narrative, with a comma and "quotes"');
  assert.equal((await ds.load(row)).orderId, row.orderId);
});

test('the scorer never sees the ground-truth narrative', () => {
  const h = { ...loadSample('goodwill-voucher-after-delay.json'), orderSummary: 'SECRET NARRATIVE' };
  const { history, summary } = stripLeakage(h);
  assert.equal(summary, 'SECRET NARRATIVE');
  assert.ok(!JSON.stringify(history).includes('SECRET NARRATIVE'));
  assert.ok(h.orderSummary, 'the original is not mutated');
});

test('stratified sampling keeps every scenario and is reproducible', () => {
  const rows = [];
  for (const s of ['A', 'B', 'C']) for (let i = 0; i < 10; i++) rows.push({ orderId: `${s}${i}`, scenarioId: s });
  const a = sampleRows(rows, 'per-scenario:3', 1);
  assert.equal(a.length, 9);
  assert.deepEqual([...new Set(a.map((r) => r.scenarioId))].sort(), ['A', 'B', 'C']);
  assert.deepEqual(sampleRows(rows, 'per-scenario:3', 1), a);
  assert.equal(sampleRows(rows, '7', 1).length, 7);
  assert.equal(sampleRows(rows, 'all').length, 30);
  assert.throws(() => sampleRows(rows, 'bogus'));
});

test('statistics: AUC, PSI, SD, pair ordering, rank correlation', () => {
  assert.equal(aucLowerIsPositive([10, 20], [80, 90]), 1);
  assert.equal(aucLowerIsPositive([80, 90], [10, 20]), 0);
  assert.equal(aucLowerIsPositive([50], [50]), 0.5);
  assert.ok(Math.abs(psi([60, 70, 80], [60, 70, 80])) < 1e-9);
  assert.ok(psi([60, 61, 62], [90, 91, 92]) > 1);
  assert.equal(sd([5, 5, 5]), 0);
  assert.equal(probLess([1, 2], [3, 4]), 1);
  assert.ok(spearman([1, 2, 3], [10, 20, 30]) > 0.99);
});

test('perturbations change names, dates and ids but not the offline score', async () => {
  for (const f of sampleFiles()) {
    const h = loadSample(f);
    const base = (await scoreOrder(h, {})).result.overallScore;
    for (const [name, p] of Object.entries(PERTURBATIONS)) {
      const h2 = p.apply(h, rng(5));
      assert.notEqual(JSON.stringify(h2), JSON.stringify(h), `${name} changed nothing on ${f}`);
      assert.equal((await scoreOrder(h2, {})).result.overallScore, base, `${name} moved the score of ${f}`);
    }
  }
  const shifted = JSON.stringify(shiftDates({ a: '2026-07-10T02:30:00.000+00:00', b: '2026-07-10', c: '2026-12-31T23:00:00Z' }, 17));
  assert.match(shifted, /2026-07-27T02:30:00\.000\+00:00/);
  assert.match(shifted, /"b":"2026-07-27"/);
  assert.match(shifted, /2027-01-17T23:00:00Z/);
  const renamed = JSON.stringify(renamePassengers({ individuals: [{ givenName: 'Ishaan', surname: 'Verma' }], note: 'Called Ishaan Verma back' }, rng(1)));
  assert.ok(!renamed.includes('Ishaan') && !renamed.includes('Verma'));
});

test('offline run produces every KPI and a report', async () => {
  const ds = await openDataset(tmpDataset());
  const engine = makeEngine({ engine: 'offline' });
  const run = await runEval({ dataset: ds, rows: ds.index, engine, trials: 2, perturb: ['rename', 'shift'], meta: { name: 'test', memory: 'none' } });
  assert.equal(run.orders.length, 5);
  assert.ok(run.orders.every((o) => o.trials.length === 2 && o.perturbed.rename && o.perturbed.shift));

  const report = computeReport(run, { expectations: EXP });
  assert.deepEqual(report.kpis.map((k) => k.id), KPI_DEFS.map((d) => d.id));
  const K = Object.fromEntries(report.kpis.map((k) => [k.id, k]));
  assert.equal(K.repeatability.metrics.identicalRate, 1, 'the offline engine is deterministic');
  assert.equal(K.robustness.metrics.meanAbsDelta, 0);
  assert.equal(K.grounding.metrics.groundedRate, 1, 'every extractor evidence path resolves');
  assert.equal(K.drift.status, 'not_measured', 'no baseline given');
  assert.equal(K.accuracy.metrics.tp + K.accuracy.metrics.fn, 1);
  assert.equal(K.operations.metrics.errors, 0);

  // drift against a baseline that scored one order 10 points higher
  const baseline = JSON.parse(JSON.stringify(run));
  baseline.meta.name = 'base';
  baseline.orders[0].trials.forEach((t) => { t.score += 10; });
  const r2 = computeReport(run, { baseline, expectations: EXP });
  const d = r2.kpis.find((k) => k.id === 'drift');
  assert.equal(d.metrics.pairedOrders, 5);
  assert.equal(d.metrics.maxAbsDelta, 10);
  assert.equal(d.metrics.meanDelta, -2);

  const html = renderHtml(r2);
  assert.equal((html.match(/<section id="kpi-/g) || []).length, KPI_DEFS.length);
  assert.ok(!/\bNaN\b|undefined/.test(html), 'no NaN or undefined leaks into the report');
  assert.match(renderMarkdown(r2), /\| 4 \| Repeatability \(main\)/);
});

test('Claude engine: independent trials, no narrative in the request, repeatability and cost measured', async () => {
  const ds = await openDataset(tmpDataset());
  const bodies = [];
  let call = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(init.body);
    if (body.tools[0].name === 'submit_judgement') {
      return { ok: true, status: 200, json: async () => ({ model: 'claude-opus-5-5', usage: { input_tokens: 1000, output_tokens: 200 }, content: [{ type: 'tool_use', name: 'submit_judgement', input: { rootCause: 'identified', rootCauseNote: 'v2 schedule change', unsupportedClaims: [], severity: 'about_right', expectedMin: 50, expectedMax: 70 } }] }) };
    }
    const ids = [...body.messages[0].content.matchAll(/"id": "(v\d+-e\d+)"/g)].map((m) => m[1]);
    const jitter = call++ % 2 ? -3 : 0; // every other call scores the first event 3 points lower
    const events = ids.map((id, i) => ({ eventId: id, impact: i === 0 ? jitter : -1, rationale: 'r', evidencePaths: i === 0 ? ['v1.new.order.nope'] : [] }));
    return { ok: true, status: 200, json: async () => ({ model: 'claude-opus-5-5', usage: { input_tokens: 3000, output_tokens: 1000 }, content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: { events, overallScore: 0, summary: 's', confidence: 'high' } }] }) };
  };
  const engine = makeEngine({ engine: 'anthropic', apiKey: 'test', memory: [], fetchImpl, backoffMs: 1 });
  const judge = { settings: { provider: 'anthropic', apiKey: 'test', model: 'claude-opus-5-5', effort: 'medium' } };
  const run = await runEval({ dataset: ds, rows: ds.index, engine, trials: 2, perturb: [], judge, concurrency: 3, fetchImpl, meta: { name: 'mock' } });

  assert.ok(bodies.every((b) => !b.includes('Narrative, with a comma')), 'scoring requests never carry the narrative');
  assert.ok(bodies.filter((b) => b.includes('PREVIOUS SCORING')).every((b) => b.includes('PREVIOUS SCORING OF THIS ORDER\\nnone')), 'no anchoring to earlier trials');
  const report = computeReport(run, { expectations: EXP });
  const K = Object.fromEntries(report.kpis.map((k) => [k.id, k]));
  assert.ok(K.repeatability.metrics.meanSd > 0, 'varying model output shows up as repeat variance');
  assert.ok(K.repeatability.metrics.identicalRate < 1);
  assert.ok(K.grounding.metrics.unresolvedPaths > 0, 'made-up evidence paths are counted');
  assert.ok(K.grounding.metrics.groundedRate < 1);
  assert.equal(K.detection.judge.recall, 1);
  assert.equal(K.grounding.judge.faithfulness, 1);
  const expected = 10 * costUsd('claude-opus-5-5', { input_tokens: 3000, output_tokens: 1000 });
  assert.ok(Math.abs(K.operations.metrics.costUsd - expected) < 1e-6);
  assert.ok(K.operations.metrics.judgeCostUsd > 0);
});

test('transient API errors are retried; permanent ones are recorded, not thrown', async () => {
  let n = 0;
  const flaky = async () => (n++ < 1
    ? { ok: false, status: 529, statusText: 'Overloaded', json: async () => ({ error: { message: 'Overloaded' } }) }
    : { ok: true, status: 200, json: async () => ({ model: 'claude-opus-5-5', content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: { events: [], overallScore: 80, summary: '', confidence: 'low' } }] }) });
  const e1 = makeEngine({ engine: 'anthropic', apiKey: 'k', fetchImpl: flaky, backoffMs: 1 });
  const ok = await e1.score(loadSample('goodwill-voucher-after-delay.json'));
  assert.ok(ok.result && ok.attempts === 2);
  const bad = async () => ({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({ error: { message: 'invalid x-api-key' } }) });
  const e2 = makeEngine({ engine: 'anthropic', apiKey: 'k', fetchImpl: bad, backoffMs: 1 });
  const r = await e2.score(loadSample('goodwill-voucher-after-delay.json'));
  assert.match(r.error, /401/);
});

test('budget cap stops a run early and the run can be resumed', async () => {
  const ds = await openDataset(tmpDataset());
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ model: 'claude-opus-5-5', usage: { input_tokens: 100000, output_tokens: 0 }, content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: { events: [], overallScore: 80, summary: '', confidence: 'low' } }] }) });
  const engine = makeEngine({ engine: 'anthropic', apiKey: 'k', fetchImpl });
  const run = await runEval({ dataset: ds, rows: ds.index, engine, trials: 1, budgetUsd: 0.75, concurrency: 1 });
  assert.ok(run.meta.stoppedByBudget);
  assert.equal(run.orders.filter((o) => o.trials.length).length, 2, '$0.40 per call: two calls fit under $0.75');
  const resumed = await runEval({ dataset: ds, rows: ds.index, engine, trials: 1, previous: run, budgetUsd: Infinity });
  assert.ok(!resumed.meta.stoppedByBudget);
  assert.ok(resumed.orders.every((o) => o.trials.length === 1));
});

test('CLI options parse and reject typos', () => {
  const a = parseArgs(['--data', 'x.zip', '--engine', 'anthropic', '--trials', '3', '--sample', 'per-scenario:2', '--perturb', 'none', '--budget-usd', '20']);
  assert.equal(a.engine, 'anthropic');
  assert.deepEqual(a.perturb, []);
  assert.equal(a.budgetUsd, 20);
  assert.throws(() => parseArgs(['--perturb', 'shuffle']));
  assert.throws(() => parseArgs(['--trails', '3']));
});

// ---------------------------------------------------------------- Evaluation page features

import { zipDirectory, normaliseIndex } from '../eval/lib/dataset-core.mjs';
import { estimateRun } from '../eval/lib/engines.mjs';
import { judgeOne, judgeTool } from '../eval/lib/judge.mjs';

const CUSTOM = [
  { id: 'ck1', name: 'Cites evidence', prompt: 'The explanation cites concrete facts.', pass: 0.8, warn: 0.6 },
  { id: 'ck2', name: 'Credits recovery', prompt: 'Good recovery is credited.', pass: 0.8, warn: 0.6 },
];
const judgeFetch = (custom) => async (url, init) => {
  const body = JSON.parse(init.body);
  if (body.tools[0].name === 'submit_judgement') {
    return { ok: true, status: 200, json: async () => ({ model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'tool_use', name: 'submit_judgement', input: { rootCause: 'identified', rootCauseNote: 'n', unsupportedClaims: [], severity: 'about_right', expectedMin: 40, expectedMax: 70, custom } }] }) };
  }
  return { ok: true, status: 200, json: async () => ({ model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: { events: [], overallScore: 80, summary: 's', confidence: 'low' } }] }) };
};

test('browser zip reader works with an async inflate (DecompressionStream stand-in)', async () => {
  const bytes = new Uint8Array(makeZip([['__MACOSX/._x.json', 'junk', false], ['d/order_index.csv', indexCsv(), true], ['d/a.json', '{"a":1}', true]]));
  const zip = zipDirectory(bytes, async (u8) => new Uint8Array(zlib.inflateRawSync(u8)));
  assert.deepEqual(zip.names, ['d/order_index.csv', 'd/a.json'], '__MACOSX entries are dropped');
  assert.deepEqual(JSON.parse(new TextDecoder().decode(await zip.read('d/a.json'))), { a: 1 });
  const rows = normaliseIndex(parseCsv(new TextDecoder().decode(await zip.read('d/order_index.csv'))));
  assert.equal(rows.length, 5);
  const bare = normaliseIndex([{ file: 'x.json' }])[0];
  assert.deepEqual([bare.orderId, bare.label, bare.scenarioId], ['x.json', 'UNLABELED', ''], 'an index without labels still loads');
});

test('judge returns custom KPI scores as a clamped map, and none of root cause/severity without a narrative', async () => {
  const tool = judgeTool(CUSTOM);
  assert.deepEqual(tool.schema.properties.custom.items.properties.id.enum, ['ck1', 'ck2']);
  assert.ok(tool.schema.required.includes('custom'));
  const settings = { provider: 'anthropic', apiKey: 'k', model: 'claude-opus-5-5', effort: 'low' };
  const trial = { score: 60, band: 'Fair', summary: 's', keyDrivers: [], events: [['v2-e1', 'SCHEDULE_CHANGE', -12, 'why']] };
  let sentSystem = '';
  const fetchImpl = async (url, init) => { sentSystem = JSON.parse(init.body).system; return judgeFetch([{ id: 'ck1', score: 1.4, reason: 'a' }, { id: 'ck2', score: 0.3, reason: 'b' }])(url, init); };
  const j = await judgeOne(settings, { row: { label: 'FAILURE' }, summary: null, trial, systemPrompt: 'MY JUDGE PROMPT', customKpis: CUSTOM }, fetchImpl);
  assert.equal(sentSystem, 'MY JUDGE PROMPT', 'an edited judge prompt is sent as the system prompt');
  assert.deepEqual(j.custom, { ck1: { score: 1, reason: 'a' }, ck2: { score: 0.3, reason: 'b' } });
  assert.equal(j.rootCause, 'not_applicable');
  assert.equal(j.severity, 'not_applicable');
});

test('custom KPIs, KPI overrides and unlabelled data in the report', async () => {
  const ds = await openDataset(tmpDataset());
  const rows = ds.index.map((r) => ({ ...r, label: 'UNLABELED', scenarioId: '' }));
  const fetchImpl = judgeFetch([{ id: 'ck1', score: 0.9, reason: 'ok' }, { id: 'ck2', score: 0.5, reason: 'weak' }]);
  const engine = makeEngine({ engine: 'anthropic', apiKey: 'k', fetchImpl });
  const judge = { settings: { provider: 'anthropic', apiKey: 'k', model: 'claude-opus-5-5', effort: 'low' }, customKpis: CUSTOM };
  const run = await runEval({ dataset: ds, rows, engine, trials: 1, judge, fetchImpl });
  assert.deepEqual(run.meta.customKpis.map((c) => c.id), ['ck1', 'ck2'], 'custom KPI definitions travel with the run');

  const exp = { ...EXP, kpis: { robustness: { enabled: false }, accuracy: { name: 'Fault accuracy', question: 'Q?' } } };
  const report = computeReport(run, { expectations: exp });
  const K = Object.fromEntries(report.kpis.map((k) => [k.id, k]));
  assert.ok(!K.robustness, 'a disabled KPI is left out');
  assert.equal(K.accuracy.name, 'Fault accuracy');
  assert.equal(K.accuracy.question, 'Q?');
  assert.equal(K.accuracy.status, 'not_measured', 'no labels: accuracy is not measured, not failed');
  assert.equal(K.ck1.n, KPI_DEFS.length + 1); assert.equal(K.ck1.custom, true);
  assert.equal(K.ck1.metrics.meanScore, 0.9); assert.equal(K.ck1.status, 'pass');
  assert.equal(K.ck2.metrics.meanScore, 0.5); assert.equal(K.ck2.status, 'fail');
  const html = renderHtml(report);
  assert.ok(html.includes('Cites evidence') && html.includes('Credits recovery'));
  assert.ok(!html.includes('id="kpi-robustness"'));
  assert.ok(!/\bNaN\b|undefined/.test(html), 'no NaN or undefined leaks into the report');
});

test('cancelling a run keeps what was scored and resume completes it', async () => {
  const ds = await openDataset(tmpDataset());
  const engine = makeEngine({ engine: 'offline' });
  let n = 0;
  const run = await runEval({ dataset: ds, rows: ds.index, engine, trials: 2, shouldStop: () => n >= 3, onProgress: () => { n++; } });
  assert.ok(run.meta.cancelled);
  const scored = run.orders.reduce((s, o) => s + o.trials.filter(Boolean).length, 0);
  assert.ok(scored >= 3 && scored < 10);
  const done = await runEval({ dataset: ds, rows: ds.index, engine, trials: 2, previous: run });
  assert.ok(!done.meta.cancelled);
  assert.ok(done.orders.every((o) => o.trials.length === 2 && o.trials.every((t) => typeof t.score === 'number')));
});

test('an edited scoring prompt replaces the system prompt and marks the engine', async () => {
  let system = '';
  const fetchImpl = async (url, init) => { system = JSON.parse(init.body).system; return judgeFetch([])(url, init); };
  const engine = makeEngine({ engine: 'anthropic', apiKey: 'k', systemPrompt: 'CUSTOM SCORING PROMPT', fetchImpl });
  assert.match(engine.id, /\/custom-prompt$/);
  await engine.score(loadSample('goodwill-voucher-after-delay.json'));
  assert.equal(system, 'CUSTOM SCORING PROMPT');
});

test('cost estimate counts scoring and judge calls at list prices', () => {
  const e = estimateRun({ engine: 'anthropic', model: 'claude-opus-5-5', effort: 'high', orders: 10, trials: 3, perturbCount: 2, judge: true, inputTokens: 3000, customKpis: 2 });
  assert.equal(e.scoringCalls, 50); assert.equal(e.judgeCalls, 10); assert.equal(e.paidCalls, 60);
  assert.ok(Math.abs(e.perCallUsd - (3000 * 4 + 4000 * 20) / 1e6) < 1e-12);
  assert.ok(e.totalUsd > 50 * e.perCallUsd);
  const off = estimateRun({ engine: 'offline', model: 'claude-opus-5-5', orders: 10, trials: 3 });
  assert.equal(off.totalUsd, 0); assert.equal(off.paidCalls, 0);
});

test('a strategy exported from the Evaluation page works as CLI expectations', async () => {
  const { expectationsFrom } = await import('../eval/lib/kpis.mjs');
  const strategy = { trials: 3, judgePrompt: 'J', scoringPrompt: 'S', expectations: { ...EXP, customKpis: CUSTOM } };
  const e = expectationsFrom(strategy);
  assert.equal(e.judgeSystemPrompt, 'J'); assert.equal(e.scoringSystemPrompt, 'S');
  assert.equal(e.customKpis.length, 2); assert.equal(e.decisionThreshold, EXP.decisionThreshold);
  assert.equal(expectationsFrom(EXP), EXP, 'a plain expectations file passes through');
});

test('findings and the summary are in plain language, with the statistics kept as detail', async () => {
  const ds = await openDataset(tmpDataset());
  const engine = makeEngine({ engine: 'offline' });
  const run = await runEval({ dataset: ds, rows: ds.index, engine, trials: 2, perturb: ['rename'] });
  const report = computeReport(run, { expectations: EXP });
  const acc = report.findings.find((f) => f.id === 'accuracy');
  assert.match(acc.title, /catches .* bad experiences/);
  assert.ok(!/recall|specificity|AUC|balanced accuracy/i.test(acc.title + acc.text), 'no statistics jargon in the plain text');
  assert.match(acc.detail, /recall .*specificity/, 'the statistics are kept as technical detail');
  assert.ok(report.findings.every((f) => f.title && f.text && f.action && f.detail));
  const order = { fail: 0, warn: 1, not_measured: 2, pass: 3 };
  assert.ok(report.findings.every((f, i, a) => !i || order[a[i - 1].kind] <= order[f.kind]), 'problems come before what works');
  assert.ok(['Not ready to rely on yet', 'Usable with care', 'Ready to use'].includes(report.summary.verdict));
  assert.ok(report.summary.next.every((x) => !/\b(above|below)\b/.test(x)), 'next steps make sense on their own');
  const html = renderHtml(report);
  assert.ok(html.includes('id="summary"') && html.includes('What to do:') && html.includes('Technical detail'));
  assert.ok(!/\bNaN\b|undefined/.test(html));

  const unlabelled = computeReport({ ...run, orders: run.orders.map((o) => ({ ...o, label: 'UNLABELED', scenarioId: '' })) }, { expectations: EXP });
  assert.equal(unlabelled.summary.verdict, 'Readiness not measured');
  assert.match(unlabelled.summary.headline, /no "went wrong" \/ "went well" labels/);
  assert.ok(!/\bNaN\b|undefined/.test(renderHtml(unlabelled) + renderMarkdown(unlabelled)));
});
