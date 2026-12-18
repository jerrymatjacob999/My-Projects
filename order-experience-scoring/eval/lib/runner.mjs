// Runs a dataset through a scoring engine: N independent trials per order, optional perturbed
// re-scores and an optional LLM judge. Produces a self-contained run record for the KPI step.
// Browser-safe: the CLI (eval/run.mjs) and the Evaluation page (js/eval-app.js) both use it.

import { stripLeakage } from './dataset-core.mjs';
import { trialRecord, costUsd } from './engines.mjs';
import { PERTURBATIONS } from './perturb.mjs';
import { judgeOne } from './judge.mjs';
import { rng } from './stats.mjs';
import { makeRedactor } from '../../js/privacy.js';
import { orderFormatProblem } from '../../js/util.js';

async function pool(items, concurrency, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  });
  await Promise.all(workers);
}

export function orderMeta(row) {
  return {
    orderId: row.orderId, file: row.file, label: row.label || 'UNLABELED', scenarioId: row.scenarioId || '', scenarioName: row.scenarioName || '',
    category: row.category || '', createdUtc: row.createdUtc || '', versions: row.versions ?? null, route: row.route, cabin: row.cabin, passengers: row.passengers,
    // golden data set: the score the business agreed this order should get (never shown to the scorer)
    ...(Number.isFinite(row.expectedScore) ? { expectedScore: row.expectedScore, tolerance: row.tolerance ?? 5, expectedBand: row.expectedBand || null, goldenNotes: row.goldenNotes || '' } : {}),
  };
}

export function runSpend(run) {
  return run.orders.reduce((s, o) => s + [...(o.trials || []), ...Object.values(o.perturbed || {})].reduce((t, x) => t + costUsd(x?.model, x?.usage), 0) + (o.judge ? costUsd(o.judge.model, o.judge.usage) : 0), 0);
}

/**
 * @param o.dataset    { load(row) -> history | Promise<history> }
 * @param o.rows       index rows to run
 * @param o.engine     from makeEngine()
 * @param o.trials     independent scores per order (repeatability)
 * @param o.perturb    names from PERTURBATIONS, scored once per order
 * @param o.judge      { settings, systemPrompt?, customKpis? } to enable the LLM judge, or null
 * @param o.order      'trial-major' (default; a budget stop leaves every order a first trial) or 'order-major'
 * @param o.shouldStop () => boolean, polled before each call (cancel button)
 * @param o.previous   an earlier run record to resume (completed work is kept)
 */
export async function runEval({ dataset, rows, engine, trials = 3, perturb = [], judge = null, concurrency = 1, budgetUsd = Infinity, seed = 7, meta = {}, previous, order = 'trial-major', shouldStop = () => false, yieldEvery = 0, onProgress = () => {}, onCheckpoint = () => {}, fetchImpl }) {
  const run = previous || { meta: {}, orders: [] };
  Object.assign(run.meta, meta, {
    engine: engine.id, trials, perturbations: perturb, judge: judge ? judge.settings.model || '(endpoint default)' : null, judgeProvider: judge ? judge.settings.provider : null,
    customKpis: judge?.customKpis?.length ? judge.customKpis : run.meta.customKpis || [], seed, startedAt: run.meta.startedAt || new Date().toISOString(),
  });
  const byId = new Map(run.orders.map((o) => [o.orderId, o]));
  for (const row of rows) if (!byId.has(row.orderId)) { const o = { ...orderMeta(row), trials: [], perturbed: {} }; run.orders.push(o); byId.set(row.orderId, o); }
  const wanted = new Set(rows.map((r) => r.orderId));
  run.orders = run.orders.filter((o) => wanted.has(o.orderId));

  let spent = runSpend(run);
  let stopped = null;
  const cache = new Map(); // a few parsed histories, so trials of one order reuse the parse
  const load = async (row) => {
    if (cache.has(row.orderId)) return cache.get(row.orderId);
    const prepared = stripLeakage(await dataset.load(row));
    if (cache.size > 64) cache.delete(cache.keys().next().value);
    cache.set(row.orderId, prepared);
    return prepared;
  };

  const tasks = [];
  if (order === 'order-major') {
    for (const row of rows) { for (let t = 0; t < trials; t++) tasks.push({ kind: 'trial', t, row }); for (const p of perturb) tasks.push({ kind: 'perturb', p, row }); }
  } else {
    for (let t = 0; t < trials; t++) for (const row of rows) tasks.push({ kind: 'trial', t, row });
    for (const p of perturb) for (const row of rows) tasks.push({ kind: 'perturb', p, row });
  }
  if (judge) for (const row of rows) tasks.push({ kind: 'judge', row });

  const pending = tasks.filter((k) => {
    const o = byId.get(k.row.orderId);
    if (k.kind === 'trial') return !(o.trials[k.t] && !o.trials[k.t].error);
    if (k.kind === 'perturb') return !(o.perturbed?.[k.p] && !o.perturbed[k.p].error);
    return !(o.judge && !o.judge.error);
  });

  let done = 0;
  const t0 = Date.now();
  await pool(pending, concurrency, async (k) => {
    if (stopped) return;
    if (shouldStop()) { stopped = 'cancelled'; return; }
    if (spent >= budgetUsd) { stopped = 'budget'; return; }
    const o = byId.get(k.row.orderId);
    try {
      const { history, summary } = await load(k.row);
      // an order the extractor cannot read would score the 80 baseline: record it as not scored, with no model call
      const problem = orderFormatProblem(history);
      if (problem) throw new Error(`not scored, ${problem}`);
      if (k.kind === 'trial') {
        const rec = trialRecord(history, await engine.score(history), { rationales: k.t === 0 && !!judge });
        o.trials[k.t] = rec;
        spent += costUsd(rec.model, rec.usage);
      } else if (k.kind === 'perturb') {
        const h2 = PERTURBATIONS[k.p].apply(history, rng(seed + String(k.row.orderId).length + k.p.length));
        const rec = trialRecord(h2, await engine.score(h2));
        o.perturbed[k.p] = rec;
        spent += costUsd(rec.model, rec.usage);
      } else {
        const found = o.trials.find((x) => x && !x.error);
        if (found) {
          // the judge may be another provider: it sees placeholders, not names, e-mails or order numbers
          const { redact } = makeRedactor(history);
          const trial = { ...found, summary: redact(found.summary || ''), keyDrivers: (found.keyDrivers || []).map(redact), events: (found.events || []).map(([id, type, impact, why]) => [id, type, impact, why ? redact(why) : why]) };
          o.judge = await judgeOne(judge.settings, { row: k.row, summary: summary ? redact(summary) : summary, trial, systemPrompt: judge.systemPrompt, customKpis: judge.customKpis }, fetchImpl);
          spent += costUsd(o.judge.model, o.judge.usage);
        }
      }
    } catch (e) {
      // an order that cannot be read or parsed is recorded as a failed call, not a crashed run
      const rec = { error: `Could not load or score ${k.row.file || k.row.orderId}: ${e.message}`, latencyMs: 0 };
      if (k.kind === 'trial') o.trials[k.t] = rec; else if (k.kind === 'perturb') o.perturbed[k.p] = rec; else o.judge = rec;
    }
    done++;
    onProgress({ done, total: pending.length, spent, task: k, elapsedMs: Date.now() - t0 });
    if (done % 25 === 0) onCheckpoint(run);
    if (yieldEvery && done % yieldEvery === 0) await new Promise((r) => setTimeout(r, 0));
  });

  for (const o of run.orders) o.trials = o.trials.filter(Boolean);
  run.meta.finishedAt = new Date().toISOString();
  run.meta.spentUsd = Math.round(spent * 10000) / 10000;
  run.meta.stoppedByBudget = stopped === 'budget';
  run.meta.cancelled = stopped === 'cancelled';
  return run;
}
