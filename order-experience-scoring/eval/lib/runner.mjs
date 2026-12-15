// Runs a dataset through a scoring engine: N independent trials per order, optional perturbed
// re-scores and an optional LLM judge. Produces a self-contained run record for the KPI step.

import { stripLeakage } from './dataset.mjs';
import { trialRecord, costUsd } from './engines.mjs';
import { PERTURBATIONS } from './perturb.mjs';
import { judgeOne } from './judge.mjs';
import { rng } from './stats.mjs';

async function pool(items, concurrency, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  });
  await Promise.all(workers);
}

export function orderMeta(row) {
  return {
    orderId: row.orderId, file: row.file, label: row.label, scenarioId: row.scenarioId, scenarioName: row.scenarioName,
    category: row.category, createdUtc: row.createdUtc, versions: row.versions, route: row.route, cabin: row.cabin, passengers: row.passengers,
  };
}

/**
 * @param o.dataset    from openDataset()
 * @param o.rows       index rows to run
 * @param o.engine     from makeEngine()
 * @param o.trials     independent scores per order (repeatability)
 * @param o.perturb    names from PERTURBATIONS, scored once per order
 * @param o.judge      { settings } to enable the LLM judge, or null
 * @param o.previous   an earlier run record to resume (completed trials are kept)
 */
export async function runEval({ dataset, rows, engine, trials = 3, perturb = [], judge = null, concurrency = 1, budgetUsd = Infinity, seed = 7, meta = {}, previous, onProgress = () => {}, onCheckpoint = () => {}, fetchImpl }) {
  const run = previous || { meta: {}, orders: [] };
  Object.assign(run.meta, meta, { engine: engine.id, trials, perturbations: perturb, judge: judge ? judge.settings.model : null, seed, startedAt: run.meta.startedAt || new Date().toISOString() });
  const byId = new Map(run.orders.map((o) => [o.orderId, o]));
  for (const row of rows) if (!byId.has(row.orderId)) { const o = { ...orderMeta(row), trials: [], perturbed: {} }; run.orders.push(o); byId.set(row.orderId, o); }
  const wanted = new Set(rows.map((r) => r.orderId));
  run.orders = run.orders.filter((o) => wanted.has(o.orderId));

  let spent = run.orders.reduce((s, o) => s + o.trials.concat(Object.values(o.perturbed || {})).reduce((t, x) => t + costUsd(x?.model, x?.usage), 0) + (o.judge ? costUsd(o.judge.model, o.judge.usage) : 0), 0);
  let stopped = false;
  const cache = new Map(); // keep at most a few parsed histories around
  const load = (row) => {
    if (cache.has(row.orderId)) return cache.get(row.orderId);
    const prepared = stripLeakage(dataset.load(row));
    if (cache.size > 64) cache.delete(cache.keys().next().value);
    cache.set(row.orderId, prepared);
    return prepared;
  };

  const tasks = [];
  // trial-major order: if a budget stops the run, every order still has its first trial
  for (let t = 0; t < trials; t++) for (const row of rows) tasks.push({ kind: 'trial', t, row });
  for (const p of perturb) for (const row of rows) tasks.push({ kind: 'perturb', p, row });
  if (judge) for (const row of rows) tasks.push({ kind: 'judge', row });

  const pending = tasks.filter((k) => {
    const o = byId.get(k.row.orderId);
    if (k.kind === 'trial') return !(o.trials[k.t] && !o.trials[k.t].error);
    if (k.kind === 'perturb') return !(o.perturbed?.[k.p] && !o.perturbed[k.p].error);
    return !(o.judge && !o.judge.error);
  });

  let done = 0;
  await pool(pending, concurrency, async (k) => {
    if (stopped || spent >= budgetUsd) { stopped = true; return; }
    const o = byId.get(k.row.orderId);
    const { history, summary } = load(k.row);
    if (k.kind === 'trial') {
      const rec = trialRecord(history, await engine.score(history));
      o.trials[k.t] = rec;
      spent += costUsd(rec.model, rec.usage);
    } else if (k.kind === 'perturb') {
      const h2 = PERTURBATIONS[k.p].apply(history, rng(seed + k.row.orderId.length + k.p.length));
      const rec = trialRecord(h2, await engine.score(h2));
      o.perturbed[k.p] = rec;
      spent += costUsd(rec.model, rec.usage);
    } else {
      const trial = o.trials.find((x) => x && !x.error);
      if (trial && summary) {
        o.judge = await judgeOne(judge.settings, { row: k.row, summary, trial }, fetchImpl);
        spent += costUsd(o.judge.model, o.judge.usage);
      }
    }
    done++;
    onProgress({ done, total: pending.length, spent, task: k });
    if (done % 25 === 0) onCheckpoint(run);
  });

  for (const o of run.orders) o.trials = Array.from({ length: Math.max(o.trials.length, 0) }, (_, i) => o.trials[i] || null).filter(Boolean);
  run.meta.finishedAt = new Date().toISOString();
  run.meta.spentUsd = Math.round(spent * 10000) / 10000;
  run.meta.stoppedByBudget = stopped;
  return run;
}
