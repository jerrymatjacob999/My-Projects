// The KPIs. Pure functions over run records (no I/O), so they run in Node and in a browser.

import { mean, sd, median, quantile, round, aucLowerIsPositive, rocPoints, probLess, cohenD, psi, spearman, slope, histogram } from './stats.mjs';
import { costUsd, PRICING } from './engines.mjs';
import { bandFor } from '../../js/util.js';

export const KPI_DEFS = [
  { id: 'golden', n: 1, name: 'Golden-set agreement', main: true, question: 'Does each order get the score the business agreed for it in the golden data set?' },
  { id: 'accuracy', n: 2, name: 'Accuracy', main: true, question: 'Does the score separate failed experiences from good ones at the decision threshold?' },
  { id: 'drift', n: 3, name: 'Score drift', main: true, question: 'Did scores move against the baseline run, across trials, or over time?' },
  { id: 'repeatability', n: 4, name: 'Repeatability', main: true, question: 'Does the same order get the same score when it is scored again?' },
  { id: 'consistency', n: 5, name: 'Scenario consistency', question: 'Do orders of the same scenario get similar scores?' },
  { id: 'discrimination', n: 6, name: 'Discrimination', question: 'Regardless of threshold, do failures rank below controls?' },
  { id: 'severity', n: 7, name: 'Severity alignment', question: 'Does each score land in the range expected for its scenario severity?' },
  { id: 'detection', n: 8, name: 'Root-cause detection', question: 'Did the scorer surface the event that caused the failure?' },
  { id: 'grounding', n: 9, name: 'Grounding and faithfulness', question: 'Does every cited evidence path exist, and is the explanation supported?' },
  { id: 'robustness', n: 10, name: 'Robustness', question: 'Is the score unchanged by edits that do not change the experience?' },
  { id: 'operations', n: 11, name: 'Operational reliability and cost', question: 'Errors, latency, tokens and cost per order.' },
];

const BANDS = ['Excellent', 'Good', 'Fair', 'Poor'];
const okTrials = (o) => (o.trials || []).filter((t) => t && !t.error && typeof t.score === 'number');
const r2 = (x) => round(x, 2), r3 = (x) => round(x, 3), r1 = (x) => round(x, 1);
const pct = (x) => (Number.isFinite(x) ? `${round(x * 100, 1)}%` : 'n/a');

/** One row per order with its consensus score (median over trials). */
export function orderRows(run) {
  return run.orders.map((o) => {
    const ts = okTrials(o);
    const scores = ts.map((t) => t.score);
    const score = scores.length ? median(scores) : null;
    return { o, ts, scores, score, band: score == null ? null : bandFor(Math.round(score)) };
  }).filter((r) => r.score != null);
}

const RANK = { pass: 0, warn: 1, fail: 2 };
function grade(th, value) {
  if (value == null || !Number.isFinite(value)) return null;
  const good = th.higherIsBetter ? value >= th.pass : value <= th.pass;
  const ok = th.higherIsBetter ? value >= th.warn : value <= th.warn;
  return good ? 'pass' : ok ? 'warn' : 'fail';
}
/** Primary metric plus any secondary ("also") metrics; the worst grade wins. */
function status(def, k, thresholds) {
  const th = thresholds?.[def.id];
  if (!th) return 'not_measured';
  const first = grade(th, k.value);
  if (!first) return 'not_measured';
  let worst = first;
  for (const a of th.also || []) { const g = grade(a, k.metrics?.[a.metric]); if (g && RANK[g] > RANK[worst]) worst = g; }
  return worst;
}

function signalHit(trial, sc) {
  if (!sc?.signals?.length) return false;
  return trial.events.some(([, type, impact]) => sc.signals.includes(type) && impact < 0);
}

// ------------------------------------------------------------------ KPI 1 golden-set agreement
const HAS_GOLDEN = (o) => Number.isFinite(o.expectedScore);

function kpiGolden(allRows, run, exp) {
  const thr = exp.decisionThreshold ?? 70;
  const goldenOrders = run.orders.filter(HAS_GOLDEN);
  if (!goldenOrders.length) {
    return { value: null, display: 'not measured', label: 'needs a golden data set (orders with an expected score)', metrics: {} };
  }
  const scored = new Map(allRows.map((r) => [r.o, r]));
  const cases = goldenOrders.map((o) => {
    const r = scored.get(o);
    const tol = Number.isFinite(o.tolerance) ? o.tolerance : 5;
    if (!r) return { caseId: o.orderId, scenarioId: o.scenarioId, scenarioName: o.scenarioName, expected: o.expectedScore, tolerance: tol, actual: null, scored: false, notes: o.goldenNotes || '' };
    const actual = r1(r.score);
    const error = r1(r.score - o.expectedScore);
    const expectedBand = o.expectedBand || bandFor(Math.round(o.expectedScore));
    return {
      caseId: o.orderId, scenarioId: o.scenarioId, scenarioName: o.scenarioName, label: o.label, notes: o.goldenNotes || '',
      expected: o.expectedScore, tolerance: tol, actual, error, absError: Math.abs(error),
      within: Math.abs(r.score - o.expectedScore) <= tol + 1e-9,
      trialsWithin: r.scores.filter((x) => Math.abs(x - o.expectedScore) <= tol + 1e-9).length, trials: r.scores.length,
      min: Math.min(...r.scores), max: Math.max(...r.scores),
      expectedBand, actualBand: r.band, bandMatch: expectedBand === r.band,
      verdictMatch: (r.score < thr) === (o.expectedScore < thr),
      scored: true,
    };
  });
  const ok = cases.filter((c) => c.scored);
  if (!ok.length) return { value: null, display: 'not measured', label: 'no golden order was scored (see operations)', metrics: { cases: cases.length, scored: 0, notScored: cases.length }, cases };
  const within = ok.filter((c) => c.within).length;
  const rate = within / ok.length;
  const errs = ok.map((c) => c.error);
  const byScenario = groupBy(ok, (c) => c.scenarioId || '(none)').map(([key, cs]) => ({
    key, name: cs[0].scenarioName, n: cs.length,
    expectedMean: r1(mean(cs.map((c) => c.expected))), actualMean: r1(mean(cs.map((c) => c.actual))),
    bias: r1(mean(cs.map((c) => c.error))), meanAbsError: r1(mean(cs.map((c) => c.absError))),
    withinRate: r3(cs.filter((c) => c.within).length / cs.length),
  })).sort((a, b) => a.withinRate - b.withinRate || b.meanAbsError - a.meanAbsError);
  return {
    value: rate, display: pct(rate), label: `of golden orders within tolerance (${within} of ${ok.length})`,
    metrics: {
      cases: cases.length, scored: ok.length, notScored: cases.length - ok.length, within, withinToleranceRate: r3(rate),
      meanAbsError: r1(mean(ok.map((c) => c.absError))), bias: r1(mean(errs)), maxAbsError: r1(Math.max(...ok.map((c) => c.absError))),
      rmse: r1(Math.sqrt(mean(errs.map((e) => e * e)))),
      bandAgreement: r3(ok.filter((c) => c.bandMatch).length / ok.length), verdictAgreement: r3(ok.filter((c) => c.verdictMatch).length / ok.length),
      tooHigh: ok.filter((c) => !c.within && c.error > 0).length, tooLow: ok.filter((c) => !c.within && c.error < 0).length,
      allTrialsWithin: r3(ok.filter((c) => c.trialsWithin === c.trials).length / ok.length),
      defaultTolerance: median(ok.map((c) => c.tolerance)),
    },
    cases: [...cases].sort((a, b) => (b.absError ?? -1) - (a.absError ?? -1)),
    byScenario,
  };
}

// ------------------------------------------------------------------ KPI 2 accuracy
const LABELLED = (r) => r.o.label === 'FAILURE' || r.o.label === 'CONTROL';

function kpiAccuracy(allRows, exp) {
  const thr = exp.decisionThreshold ?? 70;
  const rows = allRows.filter(LABELLED);
  const nFail = rows.filter((r) => r.o.label === 'FAILURE').length;
  if (!rows.length) return { value: null, display: 'not measured', label: 'needs orders marked as went wrong (FAILURE) and went well (CONTROL)', metrics: { threshold: thr } };
  if (nFail === 0 || nFail === rows.length) {
    // One side only: the share flagged correctly is still worth showing, but it is not accuracy.
    const only = nFail ? 'FAILURE' : 'CONTROL';
    const right = rows.filter((r) => (r.score < thr) === (only === 'FAILURE')).length, n = rows.length;
    return {
      value: null, display: `${right} of ${n} ${only === 'FAILURE' ? 'caught' : 'left alone'}`,
      label: only === 'FAILURE' ? 'every order went wrong: false alarms cannot be counted' : 'every order went well: missed problems cannot be counted',
      metrics: { threshold: thr, onlyLabel: only, n, right, ...(only === 'FAILURE' ? { tp: right, fn: n - right, recall: r3(right / n) } : { tn: right, fp: n - right, specificity: r3(right / n) }) },
    };
  }
  const cm = { tp: 0, fn: 0, fp: 0, tn: 0 };
  for (const r of rows) {
    const predFail = r.score < thr;
    if (r.o.label === 'FAILURE') predFail ? cm.tp++ : cm.fn++;
    else predFail ? cm.fp++ : cm.tn++;
  }
  const recall = cm.tp / (cm.tp + cm.fn), specificity = cm.tn / (cm.tn + cm.fp);
  const precision = cm.tp / (cm.tp + cm.fp);
  const f1 = (2 * precision * recall) / (precision + recall);
  const accuracy = (cm.tp + cm.tn) / rows.length;
  const balancedAccuracy = (recall + specificity) / 2;

  // the threshold that would maximise balanced accuracy: separates calibration from ranking problems
  let best = { t: thr, ba: balancedAccuracy };
  for (let t = 40; t <= 95; t++) {
    let tp = 0, fn = 0, fp = 0, tn = 0;
    for (const r of rows) { const p = r.score < t; if (r.o.label === 'FAILURE') p ? tp++ : fn++; else p ? fp++ : tn++; }
    const ba = (tp / (tp + fn || 1) + tn / (tn + fp || 1)) / 2;
    if (ba > best.ba + 1e-9) best = { t, ba };
  }

  const byCategory = groupBy(rows, (r) => r.o.category).map(([k, rs]) => ({
    key: k, n: rs.length, label: rs[0].o.label,
    correct: rs.filter((r) => (r.score < thr) === (r.o.label === 'FAILURE')).length,
    rate: rs.filter((r) => (r.score < thr) === (r.o.label === 'FAILURE')).length / rs.length,
  })).sort((a, b) => a.rate - b.rate);

  // label-level accuracy per trial: is the verdict itself stable?
  const perTrial = [];
  const maxT = Math.max(...rows.map((r) => r.ts.length));
  for (let t = 0; t < maxT; t++) {
    const rs = rows.filter((r) => r.ts[t]);
    const c = rs.filter((r) => (r.ts[t].score < thr) === (r.o.label === 'FAILURE')).length;
    perTrial.push({ trial: t + 1, n: rs.length, accuracy: c / rs.length });
  }
  return {
    value: balancedAccuracy, display: pct(balancedAccuracy), label: 'balanced accuracy',
    metrics: { threshold: thr, accuracy: r3(accuracy), balancedAccuracy: r3(balancedAccuracy), precision: r3(precision), recall: r3(recall), specificity: r3(specificity), f1: r3(f1), ...cm, bestThreshold: best.t, bestBalancedAccuracy: r3(best.ba) },
    byCategory, perTrial,
  };
}

// ------------------------------------------------------------------ KPI 2 drift
function kpiDrift(rows, baseRows, exp) {
  const out = { metrics: {} };
  if (baseRows) {
    const base = new Map(baseRows.map((r) => [r.o.orderId, r]));
    const pairs = rows.filter((r) => base.has(r.o.orderId)).map((r) => ({ r, b: base.get(r.o.orderId), d: r.score - base.get(r.o.orderId).score }));
    const ds = pairs.map((p) => p.d), ads = ds.map(Math.abs);
    const thr = exp.decisionThreshold ?? 70;
    const baAcc = (sel) => {
      const f = pairs.filter((p) => p.r.o.label === 'FAILURE'), c = pairs.filter((p) => p.r.o.label === 'CONTROL');
      if (!f.length || !c.length) return NaN;
      return (f.filter((p) => sel(p) < thr).length / f.length + c.filter((p) => sel(p) >= thr).length / c.length) / 2;
    };
    Object.assign(out.metrics, {
      pairedOrders: pairs.length,
      meanDelta: r2(mean(ds)), meanAbsDelta: r2(mean(ads)), p95AbsDelta: r2(quantile(ads, 0.95)), maxAbsDelta: r2(Math.max(0, ...ads)),
      changedOrders: pairs.filter((p) => p.d !== 0).length,
      bandChangeRate: r3(pairs.filter((p) => p.r.band !== p.b.band).length / (pairs.length || 1)),
      verdictFlipRate: r3(pairs.filter((p) => (p.r.score < thr) !== (p.b.score < thr)).length / (pairs.length || 1)),
      psi: r3(psi(pairs.map((p) => p.b.score), pairs.map((p) => p.r.score))),
      baselineBalancedAccuracy: r3(baAcc((p) => p.b.score)), currentBalancedAccuracy: r3(baAcc((p) => p.r.score)),
    });
    out.byCategory = groupBy(pairs, (p) => p.r.o.category).map(([k, ps]) => ({ key: k, n: ps.length, meanDelta: r2(mean(ps.map((p) => p.d))), meanAbsDelta: r2(mean(ps.map((p) => Math.abs(p.d)))) })).sort((a, b) => a.meanDelta - b.meanDelta);
    out.byScenario = groupBy(pairs, (p) => p.r.o.scenarioId).map(([k, ps]) => ({ key: k, label: ps[0].r.o.label, n: ps.length, meanDelta: r2(mean(ps.map((p) => p.d))), base: r1(mean(ps.map((p) => p.b.score))), current: r1(mean(ps.map((p) => p.r.score))) }));
    out.topMoves = [...pairs].sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 10).map((p) => ({ orderId: p.r.o.orderId, scenarioId: p.r.o.scenarioId, label: p.r.o.label, base: p.b.score, current: p.r.score, delta: r2(p.d) }));
    out.histogram = histogram(ds, [-40, -20, -10, -5, -2, -0.5, 0.5, 2, 5, 10, 20, 41]);
    out.value = out.metrics.meanAbsDelta; out.display = `${out.metrics.meanAbsDelta} pts`; out.label = 'mean |Δ| vs baseline';
  }
  // within-run drift: does the mean move from trial 1 to trial k? (model or service drift during a run)
  const maxT = Math.max(...rows.map((r) => r.ts.length));
  if (maxT > 1) {
    const common = rows.filter((r) => r.ts.length === maxT);
    out.trialMeans = Array.from({ length: maxT }, (_, t) => ({ trial: t + 1, mean: r2(mean(common.map((r) => r.ts[t].score))) }));
    out.metrics.trialDrift = r2(out.trialMeans[maxT - 1].mean - out.trialMeans[0].mean);
  }
  // temporal drift: residual vs the scenario mean, by month the order was created
  const scenMean = new Map(groupBy(rows, (r) => r.o.scenarioId || r.o.orderId).map(([k, rs]) => [k, mean(rs.map((r) => r.score))]));
  const dated = rows.filter((r) => r.o.scenarioId && /^\d{4}-\d{2}/.test(r.o.createdUtc || ''));
  if (dated.length) {
    const res = (r) => r.score - scenMean.get(r.o.scenarioId || r.o.orderId);
    out.byMonth = groupBy(dated, (r) => r.o.createdUtc.slice(0, 7)).map(([k, rs]) => ({ key: k, n: rs.length, residual: r2(mean(rs.map(res))) })).sort((a, b) => a.key.localeCompare(b.key));
    const x = dated.map((r) => Date.parse(r.o.createdUtc) / 864e5 / 30), y = dated.map(res);
    out.metrics.temporalSlopePer30d = r3(slope(x, y));
    out.metrics.maxMonthResidual = r2(Math.max(...out.byMonth.filter((m) => m.n >= 10).map((m) => Math.abs(m.residual)), 0));
  }
  if (out.value == null) {
    out.value = null; out.display = 'no baseline'; out.label = 'needs a baseline run';
  }
  return out;
}

// ------------------------------------------------------------------ KPI 3 repeatability
function kpiRepeatability(rows, exp) {
  const multi = rows.filter((r) => r.ts.length >= 2);
  if (!multi.length) return { value: null, display: 'not measured', label: 'needs --trials 2 or more', metrics: { ordersWithRepeats: 0 } };
  const thr = exp.decisionThreshold ?? 70;
  const sds = multi.map((r) => sd(r.scores));
  const ranges = multi.map((r) => Math.max(...r.scores) - Math.min(...r.scores));
  const withinVar = mean(multi.map((r) => sd(r.scores) ** 2));
  const totalVar = sd(multi.flatMap((r) => r.scores)) ** 2;
  // event-level: same event id scored differently across trials
  const evSds = [];
  for (const r of multi) {
    const byEv = new Map();
    for (const t of r.ts) for (const [id, , impact] of t.events) { if (!byEv.has(id)) byEv.set(id, []); byEv.get(id).push(impact); }
    for (const v of byEv.values()) if (v.length >= 2) evSds.push(sd(v));
  }
  const byScenario = groupBy(multi, (r) => r.o.scenarioId).map(([k, rs]) => ({ key: k, label: rs[0].o.label, n: rs.length, meanSd: r2(mean(rs.map((r) => sd(r.scores)))), bandFlips: rs.filter((r) => new Set(r.ts.map((t) => t.band)).size > 1).length }))
    .sort((a, b) => b.meanSd - a.meanSd);
  const meanSd = mean(sds);
  return {
    value: meanSd, display: `${r2(meanSd)} pts`, label: 'mean SD across trials',
    metrics: {
      ordersWithRepeats: multi.length, trialsPerOrder: r1(mean(multi.map((r) => r.ts.length))),
      meanSd: r2(meanSd), p95Sd: r2(quantile(sds, 0.95)), maxRange: r2(Math.max(...ranges)),
      identicalRate: r3(multi.filter((r) => new Set(r.scores).size === 1).length / multi.length),
      bandFlipRate: r3(multi.filter((r) => new Set(r.ts.map((t) => t.band)).size > 1).length / multi.length),
      verdictFlipRate: r3(multi.filter((r) => new Set(r.scores.map((s) => s < thr)).size > 1).length / multi.length),
      repeatabilityCoefficient: r2(2.77 * Math.sqrt(withinVar)),
      icc: r3(totalVar ? 1 - withinVar / totalVar : 1),
      eventImpactMeanSd: r2(evSds.length ? mean(evSds) : 0),
    },
    byScenario,
    histogram: histogram(sds, [0, 0.01, 0.5, 1, 1.5, 2, 3, 5, 8, 100]),
    unstable: [...multi].sort((a, b) => sd(b.scores) - sd(a.scores)).slice(0, 10).filter((r) => sd(r.scores) > 0).map((r) => ({ orderId: r.o.orderId, scenarioId: r.o.scenarioId, scores: r.scores, sd: r2(sd(r.scores)) })),
  };
}

// ------------------------------------------------------------------ KPI 4 scenario consistency
function kpiConsistency(rows) {
  const groups = groupBy(rows.filter((r) => r.o.scenarioId), (r) => r.o.scenarioId).filter(([, rs]) => rs.length >= 2);
  if (!groups.length) return { value: null, display: 'not measured', label: 'needs 2+ orders per scenario', metrics: {} };
  const byScenario = groups.map(([k, rs]) => {
    const s = rs.map((r) => r.score);
    const bands = countBy(rs.map((r) => r.band));
    const modal = Math.max(...Object.values(bands));
    return { key: k, label: rs[0].o.label, name: rs[0].o.scenarioName, n: rs.length, mean: r1(mean(s)), sd: r2(sd(s)), min: Math.min(...s), max: Math.max(...s), iqr: r2(quantile(s, 0.75) - quantile(s, 0.25)), modalBandShare: r3(modal / rs.length) };
  }).sort((a, b) => b.sd - a.sd);
  const all = rows.map((r) => r.score);
  const within = mean(groups.map(([, rs]) => sd(rs.map((r) => r.score)) ** 2));
  const total = sd(all) ** 2;
  const med = median(byScenario.map((s) => s.sd));
  return {
    value: med, display: `${r2(med)} pts`, label: 'median within-scenario SD',
    metrics: { scenarios: byScenario.length, medianScenarioSd: r2(med), worstScenarioSd: byScenario[0].sd, meanModalBandShare: r3(mean(byScenario.map((s) => s.modalBandShare))), varianceExplainedByScenario: r3(total ? 1 - within / total : 1) },
    byScenario,
  };
}

// ------------------------------------------------------------------ KPI 5 discrimination
function kpiDiscrimination(rows, exp) {
  const f = rows.filter((r) => r.o.label === 'FAILURE').map((r) => r.score);
  const c = rows.filter((r) => r.o.label === 'CONTROL').map((r) => r.score);
  if (!f.length || !c.length) return { value: null, display: 'not measured', label: f.length || c.length ? `needs orders that went ${f.length ? 'well (CONTROL)' : 'wrong (FAILURE)'} to compare with` : 'needs both labels', metrics: {} };
  const auc = aucLowerIsPositive(f, c);
  const byScen = new Map(groupBy(rows, (r) => r.o.scenarioId).map(([k, rs]) => [k, rs.map((r) => r.score)]));
  const pairs = [];
  for (const [sid, sc] of Object.entries(exp.scenarios || {})) {
    if (!sc.pairedControl || !byScen.has(sid) || !byScen.has(sc.pairedControl)) continue;
    pairs.push({ failure: sid, control: sc.pairedControl, failureMean: r1(mean(byScen.get(sid))), controlMean: r1(mean(byScen.get(sc.pairedControl))), pOrdered: r3(probLess(byScen.get(sid), byScen.get(sc.pairedControl))) });
  }
  const pairAcc = pairs.length ? mean(pairs.map((p) => p.pOrdered)) : NaN;
  return {
    value: auc, display: r3(auc).toFixed(3), label: 'ROC AUC',
    metrics: { auc: r3(auc), failureMean: r1(mean(f)), controlMean: r1(mean(c)), gap: r1(mean(c) - mean(f)), cohenD: r2(cohenD(c, f)), matchedPairOrdering: r3(pairAcc), matchedPairs: pairs.length },
    roc: rocPoints(f, c).map((p) => ({ fpr: r3(p.fpr), tpr: r3(p.tpr), t: p.t })),
    pairs: pairs.sort((a, b) => a.pOrdered - b.pOrdered),
  };
}

// ------------------------------------------------------------------ KPI 6 severity alignment
function kpiSeverity(rows, exp) {
  const tiers = exp.tiers || {};
  const scored = rows.map((r) => ({ r, sc: exp.scenarios?.[r.o.scenarioId] })).filter((x) => x.sc && tiers[x.sc.tier]);
  if (!scored.length) return { value: null, display: 'not measured', label: 'no expectations for these scenarios', metrics: {} };
  const inRange = (x) => { const t = tiers[x.sc.tier]; return x.r.score >= t.min && x.r.score <= t.max; };
  const dist = (x) => { const t = tiers[x.sc.tier]; return x.r.score < t.min ? t.min - x.r.score : x.r.score > t.max ? x.r.score - t.max : 0; };
  const rate = scored.filter(inRange).length / scored.length;
  const rho = spearman(scored.map((x) => tiers[x.sc.tier].rank), scored.map((x) => -x.r.score));
  const byTier = Object.entries(tiers).map(([k, t]) => {
    const xs = scored.filter((x) => x.sc.tier === k);
    return { key: k, label: t.label, range: [t.min, t.max], n: xs.length, inRange: xs.filter(inRange).length, rate: xs.length ? r3(xs.filter(inRange).length / xs.length) : null, meanScore: xs.length ? r1(mean(xs.map((x) => x.r.score))) : null, tooHigh: xs.filter((x) => x.r.score > t.max).length, tooLow: xs.filter((x) => x.r.score < t.min).length };
  }).filter((t) => t.n);
  const judged = rows.filter((r) => r.o.judge && !r.o.judge.error && r.o.judge.severity && r.o.judge.severity !== 'not_applicable');
  const judge = judged.length ? {
    n: judged.length, aboutRight: r3(judged.filter((r) => r.o.judge.severity === 'about_right').length / judged.length),
    tooLenient: r3(judged.filter((r) => r.o.judge.severity === 'too_lenient').length / judged.length), tooHarsh: r3(judged.filter((r) => r.o.judge.severity === 'too_harsh').length / judged.length),
    withinJudgeRange: r3(judged.filter((r) => r.score >= r.o.judge.expectedMin && r.score <= r.o.judge.expectedMax).length / judged.length),
  } : null;
  return {
    value: rate, display: pct(rate), label: 'scores inside the expected range',
    metrics: { inRangeRate: r3(rate), meanDistanceOutside: r2(mean(scored.map(dist))), severityRankCorrelation: r3(rho), tooLenient: scored.filter((x) => x.r.score > tiers[x.sc.tier].max).length, tooHarsh: scored.filter((x) => x.r.score < tiers[x.sc.tier].min).length },
    byTier, judge,
  };
}

// ------------------------------------------------------------------ KPI 7 root-cause detection
function kpiDetection(rows, exp) {
  const fails = rows.filter((r) => r.o.label === 'FAILURE');
  if (!fails.length) return { value: null, display: 'not measured', label: 'no failure orders', metrics: {} };
  const hit = (r) => r.ts.length && signalHit(r.ts[0], exp.scenarios?.[r.o.scenarioId]);
  const rate = fails.filter(hit).length / fails.length;
  const scen = groupBy(fails, (r) => r.o.scenarioId).map(([k, rs]) => {
    const sc = exp.scenarios?.[k] || {};
    return { key: k, name: rs[0].o.scenarioName, n: rs.length, modelled: !!sc.signals?.length, signals: sc.signals || [], gap: sc.gap || null, detected: rs.filter(hit).length, rate: r3(rs.filter(hit).length / rs.length), anyNegative: r3(rs.filter((r) => r.ts[0]?.events.some(([, , i]) => i < 0)).length / rs.length) };
  }).sort((a, b) => a.rate - b.rate);
  const unexplained = rows.filter((r) => r.ts[0]?.events.some(([, type]) => type === 'OTHER_CHANGE')).length / rows.length;
  const controlFalseAlarm = rows.filter((r) => r.o.label === 'CONTROL' && r.ts[0]?.events.some(([, type, i]) => ['ANCILLARY_FAILED', 'PAYMENT_DUE'].includes(type) && i < 0)).length / (rows.filter((r) => r.o.label === 'CONTROL').length || 1);
  const judged = rows.filter((r) => r.o.judge && !r.o.judge.error && r.o.judge.rootCause && r.o.judge.rootCause !== 'not_applicable');
  const judge = judged.length ? {
    n: judged.length,
    recall: r3(mean(judged.map((r) => (r.o.judge.rootCause === 'identified' ? 1 : r.o.judge.rootCause === 'partial' ? 0.5 : 0)))),
    identified: judged.filter((r) => r.o.judge.rootCause === 'identified').length, partial: judged.filter((r) => r.o.judge.rootCause === 'partial').length, missed: judged.filter((r) => r.o.judge.rootCause === 'missed').length,
  } : null;
  return {
    value: rate, display: pct(rate), label: 'failure orders with the root cause surfaced',
    metrics: { detectionRate: r3(rate), scenariosModelled: scen.filter((s) => s.modelled).length, scenarios: scen.length, failuresWithAnyNegativeEvent: r3(fails.filter((r) => r.ts[0]?.events.some(([, , i]) => i < 0)).length / fails.length), unexplainedChangeRate: r3(unexplained), controlFalseAlarmRate: r3(controlFalseAlarm) },
    byScenario: scen, judge,
  };
}

// ------------------------------------------------------------------ KPI 8 grounding
function kpiGrounding(rows) {
  const ts = rows.flatMap((r) => r.ts);
  const paths = ts.reduce((s, t) => s + (t.evidence?.paths || 0), 0), resolved = ts.reduce((s, t) => s + (t.evidence?.resolved || 0), 0);
  const events = ts.reduce((s, t) => s + t.events.length, 0), withEv = ts.reduce((s, t) => s + (t.eventsWithEvidence || 0), 0);
  const w = (re) => ts.filter((t) => t.warnings?.some((x) => re.test(x))).length;
  const groundedRate = paths ? resolved / paths : 1;
  const judged = rows.filter((r) => r.o.judge && !r.o.judge.error && Array.isArray(r.o.judge.unsupportedClaims));
  const judge = judged.length ? { n: judged.length, faithfulness: r3(judged.filter((r) => !r.o.judge.unsupportedClaims.length).length / judged.length), claims: judged.reduce((s, r) => s + r.o.judge.unsupportedClaims.length, 0), examples: judged.filter((r) => r.o.judge.unsupportedClaims.length).slice(0, 5).map((r) => ({ orderId: r.o.orderId, claim: r.o.judge.unsupportedClaims[0] })) } : null;
  return {
    value: groundedRate, display: pct(groundedRate), label: 'cited evidence paths that resolve',
    metrics: {
      groundedRate: r3(groundedRate), evidencePaths: paths, unresolvedPaths: paths - resolved, eventsWithEvidence: r3(events ? withEv / events : 1),
      trialsWithDroppedPaths: w(/evidence path/), rejectedModelEvents: w(/no valid evidence/), unscoredEvents: w(/did not score/), arithmeticOverrides: w(/add up to/),
    },
    judge,
  };
}

// ------------------------------------------------------------------ KPI 9 robustness
function kpiRobustness(rows, repeat) {
  const names = [...new Set(rows.flatMap((r) => Object.keys(r.o.perturbed || {})))];
  if (!names.length) return { value: null, display: 'not measured', label: 'run with --perturb', metrics: {} };
  const per = names.map((n) => {
    const ps = rows.filter((r) => r.o.perturbed?.[n] && !r.o.perturbed[n].error && r.ts[0]).map((r) => ({ r, d: r.o.perturbed[n].score - r.ts[0].score, flip: r.o.perturbed[n].band !== r.ts[0].band }));
    return { key: n, n: ps.length, meanAbsDelta: r2(mean(ps.map((p) => Math.abs(p.d)))), maxAbsDelta: r2(Math.max(0, ...ps.map((p) => Math.abs(p.d)))), bandFlipRate: r3(ps.filter((p) => p.flip).length / (ps.length || 1)), changed: ps.filter((p) => p.d !== 0).length };
  });
  const all = per.flatMap((p) => Array(p.n).fill(p.meanAbsDelta));
  const value = mean(all);
  // two independent scores of the same order differ by ~1.128 * SD on average (normal noise)
  const noiseFloor = repeat?.metrics?.meanSd != null ? r2(1.128 * repeat.metrics.meanSd) : null;
  return {
    value, display: `${r2(value)} pts`, label: 'mean |Δ| after irrelevant edits',
    metrics: { meanAbsDelta: r2(value), worstPerturbation: [...per].sort((a, b) => b.meanAbsDelta - a.meanAbsDelta)[0].key, bandFlipRate: r3(mean(per.map((p) => p.bandFlipRate))), noiseFloor, excessOverNoise: noiseFloor != null ? r2(value - noiseFloor) : null },
    byPerturbation: per,
  };
}

// ------------------------------------------------------------------ KPI 10 operations
function kpiOperations(run) {
  const all = run.orders.flatMap((o) => [...(o.trials || []), ...Object.values(o.perturbed || {})]).filter(Boolean);
  const errs = all.filter((t) => t.error);
  const lat = all.filter((t) => !t.error).map((t) => t.latencyMs || 0);
  const usage = all.filter((t) => t.usage);
  const cost = all.reduce((s, t) => s + costUsd(t.model, t.usage), 0);
  const judges = run.orders.map((o) => o.judge).filter(Boolean);
  const judgeCost = judges.reduce((s, j) => s + costUsd(j.model, j.usage), 0);
  const calls = all.length;
  const errorRate = calls ? errs.length / calls : 0;
  const perCall = usage.length ? cost / usage.length : 0;
  return {
    value: errorRate, display: pct(errorRate), label: 'calls that failed after retries',
    metrics: {
      calls, errors: errs.length, errorRate: r3(errorRate), retriedCalls: all.filter((t) => (t.attempts || 1) > 1).length,
      latencyP50Ms: Math.round(quantile(lat, 0.5) || 0), latencyP95Ms: Math.round(quantile(lat, 0.95) || 0),
      meanInputTokens: usage.length ? Math.round(mean(usage.map((t) => t.usage.input_tokens + (t.usage.cache_read_input_tokens || 0) + (t.usage.cache_creation_input_tokens || 0)))) : 0,
      meanOutputTokens: usage.length ? Math.round(mean(usage.map((t) => t.usage.output_tokens))) : 0,
      costUsd: round(cost, 4), judgeCostUsd: round(judgeCost, 4), costPerCallUsd: round(perCall, 5), costPer1000OrdersUsd: round(perCall * 1000, 2),
      fallbackRate: r3(all.filter((t) => t.warnings?.some((x) => /fallback/i.test(x))).length / (calls || 1)),
      warningRate: r3(all.filter((t) => t.warnings?.length).length / (calls || 1)),
      models: [...new Set(all.map((t) => t.model).filter(Boolean))],
    },
    errorsSample: errs.slice(0, 5).map((t) => t.error),
  };
}

// ------------------------------------------------------------------ custom (prompt-defined) KPIs
/** A KPI defined as a judge prompt: each judged order gets a 0-1 score for it. */
function kpiCustom(rows, def) {
  const scored = rows.filter((r) => r.o.judge?.custom?.[def.id]);
  if (!scored.length) return { value: null, display: 'not measured', label: 'run with the LLM judge on', metrics: { judged: 0 } };
  const v = scored.map((r) => r.o.judge.custom[def.id].score);
  const passLine = def.orderPass ?? 0.5;
  const byLabel = ['FAILURE', 'CONTROL', 'UNLABELED'].map((l) => { const x = scored.filter((r) => r.o.label === l); return x.length ? { key: l, n: x.length, mean: r3(mean(x.map((r) => r.o.judge.custom[def.id].score))) } : null; }).filter(Boolean);
  return {
    value: mean(v), display: r2(mean(v)).toFixed(2), label: `mean judge score (0-1) over ${scored.length} orders`,
    metrics: { judged: scored.length, meanScore: r3(mean(v)), ordersPassing: r3(v.filter((x) => x >= passLine).length / v.length), orderPassLine: passLine },
    byLabel,
    worst: [...scored].sort((a, b) => a.o.judge.custom[def.id].score - b.o.judge.custom[def.id].score).slice(0, 8).map((r) => ({ orderId: r.o.orderId, scenarioId: r.o.scenarioId, score: r.o.judge.custom[def.id].score, reason: r.o.judge.custom[def.id].reason })),
  };
}

// ------------------------------------------------------------------ assembly
/**
 * Accepts either an expectations file or a test strategy exported from the Evaluation page
 * ({ ..., judgePrompt, scoringPrompt, expectations: {...} }) and returns expectations, with the
 * judge prompt as judgeSystemPrompt and the scoring prompt as scoringSystemPrompt.
 */
export function expectationsFrom(doc) {
  if (!doc || !doc.expectations) return doc || {};
  return { ...doc.expectations, judgeSystemPrompt: doc.judgePrompt || doc.expectations.judgeSystemPrompt, scoringSystemPrompt: doc.scoringPrompt || doc.expectations.scoringSystemPrompt };
}

export function computeReport(run, { baseline = null, expectations = {} } = {}) {
  const rows = orderRows(run);
  const baseRows = baseline ? orderRows(baseline) : null;
  const k = {};
  k.golden = kpiGolden(rows, run, expectations);
  k.accuracy = kpiAccuracy(rows, expectations);
  k.drift = kpiDrift(rows, baseRows, expectations);
  k.repeatability = kpiRepeatability(rows, expectations);
  k.consistency = kpiConsistency(rows);
  k.discrimination = kpiDiscrimination(rows, expectations);
  k.severity = kpiSeverity(rows, expectations);
  k.detection = kpiDetection(rows, expectations);
  k.grounding = kpiGrounding(rows);
  k.robustness = kpiRobustness(rows, k.repeatability);
  k.operations = kpiOperations(run);
  const over = expectations.kpis || {};
  const kpis = KPI_DEFS.filter((d) => over[d.id]?.enabled !== false).map((d) => ({
    ...d, ...(over[d.id]?.name ? { name: over[d.id].name } : {}), ...(over[d.id]?.question ? { question: over[d.id].question } : {}),
    ...k[d.id], status: status(d, k[d.id], expectations.thresholds), threshold: expectations.thresholds?.[d.id] || null,
  }));
  const customDefs = (expectations.customKpis?.length ? expectations.customKpis : run.meta.customKpis || []).filter((c) => c && c.id && c.enabled !== false);
  customDefs.forEach((c, i) => {
    const res = kpiCustom(rows, c);
    const th = { metric: 'meanScore', pass: c.pass ?? 0.8, warn: c.warn ?? 0.6, higherIsBetter: true };
    kpis.push({ id: c.id, n: KPI_DEFS.length + i + 1, name: c.name, custom: true, prompt: c.prompt, question: c.prompt, ...res, status: status({ id: c.id }, res, { [c.id]: th }), threshold: th });
  });

  const scenarios = groupBy(rows.filter((r) => r.o.scenarioId), (r) => r.o.scenarioId).map(([sid, rs]) => {
    const sc = expectations.scenarios?.[sid] || {};
    const tier = expectations.tiers?.[sc.tier];
    const s = rs.map((r) => r.score);
    const thr = expectations.decisionThreshold ?? 70;
    return {
      scenarioId: sid, name: rs[0].o.scenarioName, category: rs[0].o.category, label: rs[0].o.label, n: rs.length,
      mean: r1(mean(s)), sd: r2(sd(s)), min: Math.min(...s), max: Math.max(...s), q1: quantile(s, 0.25), q3: quantile(s, 0.75),
      tier: sc.tier || null, expected: tier ? [tier.min, tier.max] : null,
      correct: r3(rs.filter((r) => (r.score < thr) === (r.o.label === 'FAILURE')).length / rs.length),
      inRange: tier ? r3(rs.filter((r) => r.score >= tier.min && r.score <= tier.max).length / rs.length) : null,
      detected: rs[0].o.label === 'FAILURE' ? r3(rs.filter((r) => r.ts[0] && signalHit(r.ts[0], sc)).length / rs.length) : null,
      repeatSd: r2(mean(rs.map((r) => (r.scores.length > 1 ? sd(r.scores) : 0)))),
      gap: sc.gap || null,
      drift: k.drift.byScenario?.find((x) => x.key === sid)?.meanDelta ?? null,
    };
  }).sort((a, b) => (a.label === b.label ? a.scenarioId.localeCompare(b.scenarioId, 'en', { numeric: true }) : a.label === 'FAILURE' ? -1 : 1));

  const report = {
    meta: { ...run.meta, threshold: expectations.decisionThreshold ?? 70, labelled: rows.filter(LABELLED).length, orders: rows.length, failures: rows.filter((r) => r.o.label === 'FAILURE').length, controls: rows.filter((r) => r.o.label === 'CONTROL').length, scenarios: scenarios.length, golden: k.golden.metrics?.cases ? { name: run.meta.golden?.name || 'golden set', cases: k.golden.metrics.cases, ...(run.meta.golden?.outdatedConversions ? { outdatedConversions: run.meta.golden.outdatedConversions } : {}) } : null, baseline: baseline ? { engine: baseline.meta.engine, name: baseline.meta.name, memory: baseline.meta.memory } : null, generatedAt: new Date().toISOString() },
    kpis, scenarios,
    distribution: { failure: histogram(rows.filter((r) => r.o.label === 'FAILURE').map((r) => r.score), [0, 40, 50, 60, 65, 70, 75, 80, 85, 90, 101]), control: histogram(rows.filter((r) => r.o.label === 'CONTROL').map((r) => r.score), [0, 40, 50, 60, 65, 70, 75, 80, 85, 90, 101]) },
    bands: Object.fromEntries(BANDS.map((b) => [b, { failure: rows.filter((r) => r.o.label === 'FAILURE' && r.band === b).length, control: rows.filter((r) => r.o.label === 'CONTROL' && r.band === b).length }])),
  };
  report.findings = findings(report, expectations);
  report.summary = businessSummary(report);
  return report;
}

// ------------------------------------------------------------------ findings, in plain language
// Each finding: { kind, title, text, action, detail }. title/text/action are written for a
// business reader (no statistics jargon); detail keeps the technical numbers for analysts.

/** A rate as a plain fraction: 0.505 -> "about 5 in 10", 0.124 -> "about 1 in 8". */
const inTen = (x) => {
  if (!Number.isFinite(x)) return 'an unknown share';
  if (x <= 0) return 'none';
  if (x >= 0.995) return 'all';
  if (x < 0.02) return 'fewer than 1 in 50';
  if (x < 0.45) return `about 1 in ${Math.round(1 / x)}`;
  return `about ${Math.round(x * 10)} in 10`;
};
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;
const examples = (xs, fmt, max = 4) => xs.slice(0, max).map(fmt).join('; ') + (xs.length > max ? `; and ${xs.length - max} more` : '');
const KIND_ORDER = { fail: 0, warn: 1, not_measured: 2, pass: 3 };

export function findings(report, exp) {
  const F = [];
  const K = Object.fromEntries(report.kpis.map((k) => [k.id, k]));
  const thr = exp.decisionThreshold ?? 70;
  const offline = String(report.meta.engine).startsWith('offline');

  // 1 golden-set agreement
  const gs = K.golden;
  if (gs && gs.value != null) {
    const m = gs.metrics;
    const tol = m.defaultTolerance;
    const misses = gs.cases.filter((c) => c.scored && !c.within);
    const dir = m.tooHigh && !m.tooLow ? 'high' : m.tooLow && !m.tooHigh ? 'low' : 'both';
    const split = dir === 'high' ? `${plural(m.tooHigh, 'order')} scored too high: the score is too generous on ${m.tooHigh === 1 ? 'it' : 'them'}.`
      : dir === 'low' ? `${plural(m.tooLow, 'order')} scored too low: the score is too harsh on ${m.tooLow === 1 ? 'it' : 'them'}.`
        : `${m.tooHigh} scored too high and ${m.tooLow} too low, so the misses go both ways.`;
    const worstScen = gs.byScenario.filter((x) => x.withinRate < 1).slice(0, 3).map((x) => x.key);
    const stale = report.meta.golden?.outdatedConversions || 0;
    const staleText = stale ? `${stale === m.scored ? `All ${stale} golden orders were` : `${plural(stale, 'golden order')} ${stale === 1 ? 'was' : 'were'}`} converted from a flat change log by an older version of the app, which kept payments, tickets and notifications only as text notes that the rules do not read. These results understate what the current scorer finds. ` : '';
    F.push({
      id: 'golden', kind: stale && gs.status === 'pass' ? 'warn' : gs.status,
      title: `${m.within.toLocaleString('en')} of ${plural(m.scored, 'golden order')} got the agreed score (within ±${tol} points)`,
      text: `${staleText}${misses.length ? `${split} The biggest misses: ${examples(misses, (c) => `${c.caseId}${c.scenarioId ? ` (${c.scenarioId})` : ''} agreed ${c.expected}, scored ${c.actual}`)}. ` : 'Every golden order scored within its tolerance. '}The average distance from the agreed score is ${m.meanAbsError} points, and ${Math.round(m.verdictAgreement * 100)}% of golden orders get the same good/bad verdict (below or above ${thr}) as agreed.${m.notScored ? ` ${plural(m.notScored, 'golden order')} could not be scored.` : ''}`,
      action: stale ? 'Load the original change-log golden set file and run again: the app converts it with the current rules. Judge the scorer on that run, not this one.'
        : gs.status === 'pass' ? 'The score matches the golden set. Re-run it after every change to the model, prompt or memory.'
        : `Look at the order reports for ${worstScen.length ? `scenario${worstScen.length > 1 ? 's' : ''} ${worstScen.join(', ')}` : 'the cases listed'} to see which events moved the score. ${dir === 'high' ? 'Take more points off for the problems they share, or add a memory rule for them.' : dir === 'low' ? 'Take fewer points off, or give more back for good recovery, in the events they share, or add a memory rule.' : 'Fix each scenario on its own: they miss in different directions.'} If the team now agrees on a different score, update the golden set instead.`,
      detail: `Within tolerance ${pct(m.withinToleranceRate)} (${m.within}/${m.scored}); mean absolute error ${m.meanAbsError} pts; bias ${m.bias > 0 ? '+' : ''}${m.bias} pts; RMSE ${m.rmse}; max error ${m.maxAbsError} pts; band agreement ${pct(m.bandAgreement)}; verdict agreement ${pct(m.verdictAgreement)}; every trial within tolerance for ${pct(m.allTrialsWithin)} of orders.`,
    });
  }

  // 2 accuracy
  const a = K.accuracy?.metrics || {};
  if (K.accuracy && K.accuracy.value != null) {
    const bad = a.tp + a.fn, good = a.tn + a.fp;
    const calib = Math.abs(a.bestThreshold - thr) > 2;
    F.push({
      id: 'accuracy', kind: K.accuracy.status,
      title: `The score catches ${inTen(a.recall)} bad experiences and wrongly flags ${inTen(1 - a.specificity)} good ones`,
      text: `Of ${plural(bad, 'order')} where something went wrong for the customer, ${a.tp.toLocaleString('en')} scored below ${thr} and were correctly flagged; the other ${a.fn.toLocaleString('en')} looked fine to the score. Of ${plural(good, 'order')} that went well, ${a.fp.toLocaleString('en')} were wrongly flagged as bad experiences. Overall the score gets ${Math.round(a.balancedAccuracy * 100)}% right, counting bad and good orders equally (the target is ${Math.round((exp.thresholds?.accuracy?.pass ?? 0.85) * 100)}%).`,
      action: K.accuracy.status === 'pass' ? 'The score can be used to flag bad experiences. Keep re-running this evaluation after every change.'
        : calib ? `Do not use the score on its own to decide which customers need follow-up yet. Moving the line from ${thr} to ${a.bestThreshold} would help a little (${Math.round(a.bestBalancedAccuracy * 100)}% right), but the bigger gains come from the fixes below.`
          : 'Do not use the score on its own to decide which customers need follow-up yet. Moving the line would not help; the fixes below are needed.',
      detail: `Balanced accuracy ${pct(a.balancedAccuracy)} at threshold ${thr}: recall ${pct(a.recall)} (${a.tp}/${bad}), specificity ${pct(a.specificity)} (${a.tn}/${good}), precision ${pct(a.precision)}, F1 ${r3(a.f1)}. Best single threshold ${a.bestThreshold} (balanced accuracy ${pct(a.bestBalancedAccuracy)}).`,
    });
  }

  else if (K.accuracy?.metrics?.onlyLabel) {
    const bad = a.onlyLabel === 'FAILURE';
    F.push({
      id: 'accuracy', kind: 'not_measured',
      title: bad ? `Accuracy not measured: every order in this set went wrong for the customer` : `Accuracy not measured: every order in this set went well`,
      text: bad
        ? `The score flagged ${a.right.toLocaleString('en')} of ${plural(a.n, 'order')} as bad experiences (below ${thr}). Accuracy also counts how often orders that went well are wrongly flagged, and this set has none, so a scorer that rated every order badly would look perfect here. Golden-set agreement above is the measure to use for this set. Labels other than FAILURE and CONTROL, such as AT_RISK, are read from the agreed score: below ${thr} counts as went wrong.`
        : `The score left ${a.right.toLocaleString('en')} of ${plural(a.n, 'order')} unflagged (${thr} or more). Accuracy also counts how many bad experiences are caught, and this set has none.`,
      action: bad
        ? `Add some orders where nothing went wrong (or a problem was fully put right) to the golden set, with label CONTROL and the score the team agrees, ${thr} or more. About one for every three bad orders is enough to measure false alarms.`
        : 'Add orders where something went wrong to the golden set, with label FAILURE and the score the team agrees.',
      detail: `${a.onlyLabel} only: ${a.right}/${a.n} on the correct side of ${thr}. Balanced accuracy, specificity, precision and discrimination need both labels.`,
    });
  }

  // 5 discrimination
  const di = K.discrimination;
  if (di && di.value != null) {
    const m = di.metrics;
    F.push({
      id: 'discrimination', kind: di.status,
      title: di.status === 'pass' ? 'The score clearly ranks bad experiences below good ones' : 'The score only partly tells bad experiences apart from good ones',
      text: `Take one order that went wrong and one that went well: the score rates the bad one lower ${Math.round(m.auc * 100)} times out of 100 (guessing would give 50, a perfect score 100). On average, bad experiences score ${m.failureMean} and good ones ${m.controlMean}, a gap of only ${m.gap} points.`,
      action: di.status === 'pass' ? 'No action needed.' : 'This is a problem with what the score can see, not with where the line is drawn. First add detection for the kinds of problem the scorer cannot see yet (listed below).',
      detail: `ROC AUC ${m.auc}; mean gap ${m.gap} pts; Cohen's d ${m.cohenD}; matched failure/control pairs ordered correctly ${pct(m.matchedPairOrdering)} (${m.matchedPairs} pairs).`,
    });
  }

  // blind spots: no event type for the fault
  const det = K.detection;
  if (det?.byScenario) {
    const gaps = det.byScenario.filter((s) => !s.modelled);
    if (gaps.length) F.push({ id: 'gaps',
      kind: 'fail',
      title: `${gaps.length} of ${det.byScenario.length} kinds of problem are invisible to the scorer`,
      text: `The part of the system that reads the order history cannot recognise these problems yet, so the score only sees the routine changes around them. For example: ${examples(gaps, (s) => s.gap || s.name)}.`,
      action: `Add detection for the ${gaps.length} kinds of problem the scorer cannot see yet (listed under Findings). This is the single biggest improvement available.`,
      detail: `Failure scenarios with no extractor event type: ${gaps.map((s) => `${s.key} ${s.gap || s.name}`).join('; ')}.`,
    });
    const weak = det.byScenario.filter((s) => s.modelled && s.rate < 0.5);
    if (weak.length) F.push({ id: 'weak',
      kind: 'warn',
      title: `${plural(weak.length, 'kind')} of problem the scorer can see are rarely flagged as the cause`,
      text: `The scorer recognises these events but usually does not count them against the experience. For example: ${examples(weak, (s) => `${s.name} (flagged in ${Math.round(s.rate * 100)}% of cases)`)}.`,
      action: 'Review how much weight the scoring rules or prompt give to events the scorer recognises but rarely counts as the cause.',
      detail: weak.map((s) => `${s.key} ${s.name}: detection ${pct(s.rate)} (expects ${s.signals.join(' or ')})`).join('; ') + '.',
    });
  }

  // problems that mostly score as fine
  const missed = report.scenarios.filter((s) => s.label === 'FAILURE' && s.correct < 0.5).sort((x, y) => y.mean - x.mean);
  if (missed.length) F.push({ id: 'missed',
    kind: 'fail',
    title: `${plural(missed.length, 'kind')} of problem usually go unnoticed`,
    text: `Customers who had these problems mostly got a score of ${thr} or more, so they would not be flagged for follow-up. The worst: ${examples(missed, (s) => `${s.name} (typical score ${Math.round(s.mean)})`)}.`,
    action: 'Most of these are problems the scorer cannot see yet. Add detection for them first, then re-run this evaluation.',
    detail: `Failure scenarios with under 50% of orders below ${thr}: ${missed.map((s) => `${s.scenarioId} ${s.name} (mean ${s.mean})`).join('; ')}.`,
  });

  // well-handled disruptions scored as bad
  const harsh = report.scenarios.filter((s) => s.label === 'CONTROL' && s.correct < 0.5);
  if (harsh.length) F.push({ id: 'harsh',
    kind: 'warn',
    title: `${plural(harsh.length, 'kind')} of well-handled disruption are scored as bad experiences`,
    text: `In these orders the airline did the right thing, for example rebooking or refunding on time, yet the score still rates the experience as poor. It punishes the disruption itself more than it rewards a good recovery. Examples: ${examples(harsh, (s) => `${s.name} (typical score ${Math.round(s.mean)})`)}.`,
    action: 'Give more credit for good recovery in the scoring rules, prompt or memory, so staff are not sent to customers who were already looked after.',
    detail: `Control scenarios with under 50% of orders at ${thr}+: ${harsh.map((s) => `${s.scenarioId} ${s.name} (mean ${s.mean})`).join('; ')}.`,
  });

  // 6 severity
  const sv = K.severity;
  if (sv && sv.value != null) {
    const m = sv.metrics;
    const total = (sv.byTier || []).reduce((s, t) => s + t.n, 0);
    const lenient = m.tooLenient >= m.tooHarsh;
    if (sv.status !== 'pass') F.push({ id: 'severity',
      kind: sv.status,
      title: lenient ? 'Serious problems are often scored too kindly' : 'Problems are often scored too harshly',
      text: `Each kind of problem has an expected score range (for example a severe failure should score under 60). ${Math.round(sv.value * 100)}% of orders landed in their range. ${plural(m.tooLenient, 'order')} scored higher than their problem deserves and ${m.tooHarsh.toLocaleString('en')} scored lower.`,
      action: lenient ? 'Make the penalties for serious problems larger, so their scores better reflect how bad the experience was.' : 'Reduce the penalties, especially where the airline recovered well.',
      detail: `In-range rate ${pct(m.inRangeRate)}; mean distance outside range ${m.meanDistanceOutside} pts; severity rank correlation ${m.severityRankCorrelation}; too lenient ${m.tooLenient}, too harsh ${m.tooHarsh} of ${total}.`,
    });
  }

  // 2 drift
  const d = K.drift;
  if (d?.metrics?.pairedOrders) {
    const m = d.metrics;
    const acc = m.currentBalancedAccuracy - m.baselineBalancedAccuracy;
    const base = report.meta.baseline?.name || 'the baseline run';
    F.push({
      id: 'drift', kind: d.status,
      title: m.bandChangeRate < 0.01 ? `Scores are stable compared with ${base}` : `Scores shifted compared with ${base}: ${inTen(m.bandChangeRate)} orders changed rating`,
      text: `${Math.round(m.bandChangeRate * 1000) / 10}% of orders moved to a different rating (for example from Good to Fair), and ${Math.round(m.verdictFlipRate * 1000) / 10}% switched between "bad experience" and "fine". On average a score moved ${m.meanAbsDelta} points${m.meanDelta ? `, and scores ${m.meanDelta > 0 ? 'rose' : 'fell'} by ${Math.abs(m.meanDelta)} overall` : ''}.${Number.isFinite(acc) ? ` The share the score gets right went from ${Math.round(m.baselineBalancedAccuracy * 1000) / 10}% to ${Math.round(m.currentBalancedAccuracy * 1000) / 10}%.` : ''}`,
      action: !Number.isFinite(acc) || Math.abs(acc) < 0.005 ? (d.status === 'pass' ? 'No action needed.' : 'The change moves scores without making them more accurate; check that this is intended before adopting it.')
        : acc > 0 ? `Adopt the change being tested: it made the score more accurate than ${base}.` : `Do not adopt the change being tested as it is: it made the score less accurate than ${base}.`,
      detail: `Mean Δ ${m.meanDelta} pts, mean |Δ| ${m.meanAbsDelta}, p95 |Δ| ${m.p95AbsDelta}, max ${m.maxAbsDelta}; band changes ${pct(m.bandChangeRate)}; verdict flips ${pct(m.verdictFlipRate)}; PSI ${m.psi}. Largest category shift: ${d.byCategory?.[0]?.key} (${d.byCategory?.[0]?.meanDelta}).`,
    });
  }

  // 3 repeatability
  const r = K.repeatability;
  if (r?.metrics?.ordersWithRepeats) {
    const m = r.metrics;
    const same = m.identicalRate === 1;
    F.push({
      id: 'repeatability', kind: r.status,
      title: same ? 'Scoring the same order again gives the same result' : `Scoring the same order again can give a different result`,
      text: same ? `Each of ${plural(m.ordersWithRepeats, 'order')} was scored ${m.trialsPerOrder} times and got the same score every time.${offline ? ' This is expected for the free offline scorer, which follows fixed rules; run the evaluation with Claude to check the AI\'s consistency.' : ''}`
        : `Scores for the same order differed by about ${m.meanSd} points on average. ${Math.round(m.bandFlipRate * 1000) / 10}% of orders changed rating and ${Math.round(m.verdictFlipRate * 1000) / 10}% switched between "bad experience" and "fine" between attempts.`,
      action: r.status === 'pass' ? 'No action needed.' : 'Customers could get different outcomes by chance. Make the scoring instructions more specific, or score each order more than once and take the middle result.',
      detail: `Mean SD ${m.meanSd} pts, p95 ${m.p95Sd}; identical ${pct(m.identicalRate)}; band flips ${pct(m.bandFlipRate)}; verdict flips ${pct(m.verdictFlipRate)}; repeatability coefficient ${m.repeatabilityCoefficient} pts; ICC ${m.icc}.`,
    });
  }

  // 4 consistency
  const c = K.consistency;
  if (c?.byScenario) {
    const wide = c.byScenario.filter((s) => s.sd > (exp.thresholds?.consistency?.warn ?? 8));
    if (wide.length) F.push({ id: 'consistency',
      kind: 'warn',
      title: `${plural(wide.length, 'kind')} of problem get very different scores from one customer to the next`,
      text: `Customers with the same kind of problem can be rated quite differently, depending on what else happened on their booking. For example: ${examples(wide, (s) => `${report.scenarios.find((x) => x.scenarioId === s.key)?.name || s.key} (scores from ${s.min} to ${s.max})`)}.`,
      action: 'For the kinds of problem with the widest spread of scores, check which other events push the score up or down, and whether that is fair.',
      detail: wide.map((s) => `${s.key} (SD ${s.sd}, ${s.min}-${s.max})`).join('; ') + '.',
    });
  }

  // 8 grounding
  const g = K.grounding;
  if (g?.metrics) {
    if (g.metrics.unresolvedPaths) F.push({ id: 'grounding',
      kind: g.status,
      title: 'The score sometimes points to evidence that is not in the order',
      text: `${plural(g.metrics.unresolvedPaths, 'reference')} to the order record could not be found. ${offline ? 'This is a bug in the part of the system that reads the order history.' : 'The app hides these before showing the score, but it means the AI sometimes cites things that are not there.'}`,
      action: offline ? 'Ask the development team to fix the order reader.' : 'Tighten the scoring instructions to cite only what is in the order.',
      detail: `${g.metrics.unresolvedPaths} unresolved evidence paths; grounded rate ${pct(g.metrics.groundedRate)}.`,
    });
    else if (g.status === 'pass') F.push({
      kind: 'pass', title: 'Every reason given for a score can be traced back to the order record',
      text: `All ${g.metrics.evidencePaths?.toLocaleString('en') ?? ''} pieces of evidence the score cites exist in the orders.`, action: 'No action needed.',
      detail: `Grounded rate ${pct(g.metrics.groundedRate)}; ${g.metrics.evidencePaths} evidence paths.`,
    });
  }

  // 9 robustness
  const ro = K.robustness;
  if (ro?.metrics && ro.value != null) {
    if (ro.metrics.meanAbsDelta > 0) F.push({ id: 'robustness',
      kind: ro.status,
      title: 'Details that should not matter can change the score',
      text: `Changing passenger names, shifting all dates, or renumbering the booking moved scores by ${ro.metrics.meanAbsDelta} points on average. The biggest effect came from: ${({ rename: 'changing names', shift: 'shifting dates', reid: 'renumbering' })[ro.metrics.worstPerturbation] || ro.metrics.worstPerturbation}.`,
      action: ro.status === 'pass' ? 'No action needed; the effect is small.' : 'Find out why these details matter to the scorer; customers should not be rated differently because of their name or booking number.',
      detail: `Mean |Δ| ${ro.metrics.meanAbsDelta} pts; worst ${ro.metrics.worstPerturbation}; band flips ${pct(ro.metrics.bandFlipRate)}${ro.metrics.noiseFloor != null ? `; noise floor ${ro.metrics.noiseFloor}` : ''}.`,
    });
    else F.push({
      kind: 'pass', title: 'Names, dates and booking numbers do not affect the score',
      text: 'Changing passenger names, shifting all dates or renumbering the booking left every score unchanged, as it should.', action: 'No action needed.',
      detail: `Mean |Δ| 0 across ${(report.meta.perturbations || []).join(', ')}.`,
    });
  }

  // 10 operations
  const op = K.operations;
  if (op?.metrics?.calls) {
    const m = op.metrics;
    F.push({
      id: 'operations', kind: op.status,
      title: m.errors ? `${plural(m.errors, 'scoring attempt')} failed for technical reasons` : 'No technical failures',
      text: `${m.calls.toLocaleString('en')} scoring attempts ran${m.errors ? `, and ${Math.round(m.errorRate * 1000) / 10}% failed even after retrying` : ' without errors'}.${m.costUsd ? ` This run cost about $${m.costUsd.toFixed(2)}, which is about $${Math.round(m.costPer1000OrdersUsd)} per 1,000 orders scored once.` : ' This run had no API cost.'}`,
      action: op.status === 'pass' ? 'No action needed.' : 'Check the error messages in the Operations section; they are usually rate limits or an invalid key.',
      detail: `Error rate ${pct(m.errorRate)}; retried ${m.retriedCalls}; latency p50 ${m.latencyP50Ms} ms, p95 ${m.latencyP95Ms} ms; cost $${m.costUsd}${m.judgeCostUsd ? ` + judge $${m.judgeCostUsd}` : ''}.`,
    });
  }

  // custom KPIs
  for (const ck of report.kpis.filter((k) => k.custom && k.value != null)) {
    const w = ck.worst?.[0];
    F.push({
      id: 'custom',
      kind: ck.status,
      title: `${ck.name}: rated ${Math.round(ck.value * 100)} out of 100`,
      text: `An AI reviewer checked every order against "${ck.prompt || ck.question || ck.name}". The average rating was ${Math.round(ck.value * 100)} out of 100 (target ${Math.round((ck.threshold?.pass ?? 0.8) * 100)}).${w ? ` Lowest: order ${w.orderId}, because ${String(w.reason || '').replace(/\.$/, '')}.` : ''}`,
      action: ck.status === 'pass' ? 'No action needed.' : 'Read the lowest-rated orders in this KPI\'s section to see what is missing.',
      detail: `Mean ${ck.display}; ${pct(ck.metrics.ordersPassing)} of orders at ${ck.metrics.orderPassLine}+.`,
    });
  }

  return F.map((f, i) => ({ ...f, i })).sort((x, y) => (KIND_ORDER[x.kind] ?? 2) - (KIND_ORDER[y.kind] ?? 2) || x.i - y.i).map(({ i, ...f }) => f);
}

/** A short verdict for business readers: overall readiness, what works, what needs attention, next steps. */
export function businessSummary(report) {
  const K = Object.fromEntries(report.kpis.map((k) => [k.id, k]));
  const main = ['golden', 'accuracy', 'discrimination'].map((id) => K[id]).filter((k) => k && k.value != null);
  const worst = main.some((k) => k.status === 'fail') ? 'fail' : main.some((k) => k.status === 'warn') ? 'warn' : main.length ? 'pass' : 'not_measured';
  const verdict = {
    fail: 'Not ready to rely on yet',
    warn: 'Usable with care',
    pass: 'Ready to use',
    not_measured: 'Readiness not measured',
  }[worst];
  const a = K.accuracy?.metrics;
  const gm = K.golden?.value != null ? K.golden.metrics : null;
  const golden = gm ? `${gm.within.toLocaleString('en')} of ${gm.scored.toLocaleString('en')} orders in the golden set scored within ±${gm.defaultTolerance} points of the agreed score (on average ${gm.meanAbsError} points away). ` : '';
  const headline = golden + (a && K.accuracy.value != null
    ? `Of ${(a.tp + a.fn).toLocaleString('en')} orders where something went wrong for the customer, the score flagged ${a.tp.toLocaleString('en')} (${inTen(a.recall)}). It also wrongly flagged ${a.fp.toLocaleString('en')} of ${(a.tn + a.fp).toLocaleString('en')} orders that went well (${inTen(1 - a.specificity)}).`
    : a?.onlyLabel === 'FAILURE' ? `Every order here went wrong for the customer, so accuracy cannot be measured; the score flagged ${a.right.toLocaleString('en')} of ${a.n.toLocaleString('en')} of them.`
    : gm ? '' : 'These orders have no expected scores and no "went wrong" / "went well" labels, so the report cannot say how often the score is right. It still checks consistency, robustness and evidence. To measure it, upload a golden data set (orders with the score the team agreed), an index CSV with labels, or label the orders on the Evaluation page.');
  const F = report.findings || [];
  const working = F.filter((f) => f.kind === 'pass').map((f) => f.title);
  const attention = F.filter((f) => f.kind === 'fail' || f.kind === 'warn').map((f) => f.title);
  // Concrete fixes, most decision-relevant first. The accuracy/discrimination advice ("don't rely on
  // it yet") is already the verdict, and "missed" repeats "gaps".
  const PRIORITY = ['golden', 'drift', 'gaps', 'harsh', 'severity', 'weak', 'repeatability', 'consistency', 'robustness', 'grounding', 'operations', 'custom'];
  const next = [...new Set(F.filter((f) => (f.kind === 'fail' || f.kind === 'warn') && PRIORITY.includes(f.id) && f.action && !/^No action/.test(f.action))
    .sort((x, y) => PRIORITY.indexOf(x.id) - PRIORITY.indexOf(y.id)).map((f) => f.action))];
  return { status: worst, verdict, headline, working, attention: attention.slice(0, 4), next: next.slice(0, 3) };
}

function groupBy(arr, fn) {
  const m = new Map();
  for (const x of arr) { const k = fn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return [...m.entries()];
}
function countBy(arr) { const o = {}; for (const x of arr) o[x] = (o[x] || 0) + 1; return o; }

export { PRICING };
