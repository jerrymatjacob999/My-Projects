// The ten KPIs. Pure functions over run records (no I/O), so they run in Node and in a browser.

import { mean, sd, median, quantile, round, aucLowerIsPositive, rocPoints, probLess, cohenD, psi, spearman, slope, histogram } from './stats.mjs';
import { costUsd, PRICING } from './engines.mjs';
import { bandFor } from '../../js/util.js';

export const KPI_DEFS = [
  { id: 'accuracy', n: 1, name: 'Accuracy', main: true, question: 'Does the score separate failed experiences from good ones at the decision threshold?' },
  { id: 'drift', n: 2, name: 'Score drift', main: true, question: 'Did scores move against the baseline run, across trials, or over time?' },
  { id: 'repeatability', n: 3, name: 'Repeatability', main: true, question: 'Does the same order get the same score when it is scored again?' },
  { id: 'consistency', n: 4, name: 'Scenario consistency', question: 'Do orders of the same scenario get similar scores?' },
  { id: 'discrimination', n: 5, name: 'Discrimination', question: 'Regardless of threshold, do failures rank below controls?' },
  { id: 'severity', n: 6, name: 'Severity alignment', question: 'Does each score land in the range expected for its scenario severity?' },
  { id: 'detection', n: 7, name: 'Root-cause detection', question: 'Did the scorer surface the event that caused the failure?' },
  { id: 'grounding', n: 8, name: 'Grounding and faithfulness', question: 'Does every cited evidence path exist, and is the explanation supported?' },
  { id: 'robustness', n: 9, name: 'Robustness', question: 'Is the score unchanged by edits that do not change the experience?' },
  { id: 'operations', n: 10, name: 'Operational reliability and cost', question: 'Errors, latency, tokens and cost per order.' },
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

// ------------------------------------------------------------------ KPI 1 accuracy
const LABELLED = (r) => r.o.label === 'FAILURE' || r.o.label === 'CONTROL';

function kpiAccuracy(allRows, exp) {
  const thr = exp.decisionThreshold ?? 70;
  const rows = allRows.filter(LABELLED);
  if (!rows.some((r) => r.o.label === 'FAILURE') || !rows.some((r) => r.o.label === 'CONTROL')) {
    return { value: null, display: 'not measured', label: 'needs FAILURE and CONTROL labels (upload an index CSV)', metrics: { threshold: thr } };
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
  if (!f.length || !c.length) return { value: null, display: 'not measured', label: 'needs both labels', metrics: {} };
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
    meta: { ...run.meta, threshold: expectations.decisionThreshold ?? 70, labelled: rows.filter(LABELLED).length, orders: rows.length, failures: rows.filter((r) => r.o.label === 'FAILURE').length, controls: rows.filter((r) => r.o.label === 'CONTROL').length, scenarios: scenarios.length, baseline: baseline ? { engine: baseline.meta.engine, name: baseline.meta.name, memory: baseline.meta.memory } : null, generatedAt: new Date().toISOString() },
    kpis, scenarios,
    distribution: { failure: histogram(rows.filter((r) => r.o.label === 'FAILURE').map((r) => r.score), [0, 40, 50, 60, 65, 70, 75, 80, 85, 90, 101]), control: histogram(rows.filter((r) => r.o.label === 'CONTROL').map((r) => r.score), [0, 40, 50, 60, 65, 70, 75, 80, 85, 90, 101]) },
    bands: Object.fromEntries(BANDS.map((b) => [b, { failure: rows.filter((r) => r.o.label === 'FAILURE' && r.band === b).length, control: rows.filter((r) => r.o.label === 'CONTROL' && r.band === b).length }])),
  };
  report.findings = findings(report, expectations);
  return report;
}

/** Plain-language findings and recommendations derived from the KPIs. */
export function findings(report, exp) {
  const F = [];
  const K = Object.fromEntries(report.kpis.map((k) => [k.id, k]));
  const thr = exp.decisionThreshold ?? 70;
  const a = K.accuracy?.metrics || {};
  if (K.accuracy && K.accuracy.value != null) F.push({ kind: K.accuracy.status, title: `Balanced accuracy ${pct(a.balancedAccuracy)} at the ${thr} threshold`, text: `${a.tp} of ${a.tp + a.fn} failure orders score below ${thr} (recall ${pct(a.recall)}); ${a.tn} of ${a.tn + a.fp} controls score ${thr} or more (specificity ${pct(a.specificity)}). The best single threshold would be ${a.bestThreshold} (balanced accuracy ${pct(a.bestBalancedAccuracy)}), so ${Math.abs(a.bestThreshold - thr) <= 2 ? 'moving the threshold would not help much: the errors are in ranking, not calibration' : 'part of the error is calibration: scores sit on the wrong side of the threshold'}.` });

  const missed = report.scenarios.filter((s) => s.label === 'FAILURE' && s.correct < 0.5).sort((x, y) => y.mean - x.mean);
  if (missed.length) F.push({ kind: 'fail', title: `${missed.length} failure scenarios mostly score ${thr} or above`, text: missed.slice(0, 12).map((s) => `${s.scenarioId} ${s.name} (mean ${s.mean})`).join('; ') + (missed.length > 12 ? `; and ${missed.length - 12} more` : '') + '.' });
  const harsh = report.scenarios.filter((s) => s.label === 'CONTROL' && s.correct < 0.5);
  if (harsh.length) F.push({ kind: 'warn', title: `${harsh.length} control scenarios score below ${thr}`, text: harsh.map((s) => `${s.scenarioId} ${s.name} (mean ${s.mean})`).join('; ') + '. These are disruptions the airline handled correctly; the score penalises the disruption itself more than it credits the recovery.' });

  const det = K.detection;
  if (det?.byScenario) {
    const gaps = det.byScenario.filter((s) => !s.modelled);
    if (gaps.length) F.push({ kind: 'fail', title: `${gaps.length} of ${det.byScenario.length} failure scenarios have no event type the extractor can emit`, text: `Add extractor rules (and event types) for: ${gaps.map((s) => `${s.key} ${s.gap || s.name}`).join('; ')}. Until then the scorer can only see the disruption around these faults, not the fault itself.` });
    const weak = det.byScenario.filter((s) => s.modelled && s.rate < 0.5);
    if (weak.length) F.push({ kind: 'warn', title: `${weak.length} modelled scenarios are rarely detected`, text: weak.map((s) => `${s.key} ${s.name}: ${pct(s.rate)} (expects ${s.signals.join(' or ')})`).join('; ') + '.' });
  }
  const d = K.drift;
  if (d?.metrics?.pairedOrders) {
    const acc = d.metrics.currentBalancedAccuracy - d.metrics.baselineBalancedAccuracy;
    F.push({ kind: d.status, title: `Drift vs baseline: mean ${d.metrics.meanDelta > 0 ? '+' : ''}${d.metrics.meanDelta} pts, ${pct(d.metrics.bandChangeRate)} of orders changed band`, text: `PSI ${d.metrics.psi} (${d.metrics.psi < 0.1 ? 'stable' : d.metrics.psi < 0.25 ? 'moderate shift' : 'major shift'}). ${Number.isFinite(acc) ? `Balanced accuracy went from ${pct(d.metrics.baselineBalancedAccuracy)} to ${pct(d.metrics.currentBalancedAccuracy)}, so the change ${acc > 0.005 ? 'improved' : acc < -0.005 ? 'hurt' : 'did not change'} accuracy.` : ''} Largest category shift: ${d.byCategory?.[0]?.key} (${d.byCategory?.[0]?.meanDelta}).` });
  }
  const r = K.repeatability;
  if (r?.metrics?.ordersWithRepeats) {
    const det0 = r.metrics.identicalRate === 1;
    F.push({ kind: r.status, title: det0 ? 'Scores are identical on every repeat' : `Repeat scores vary by ${r.metrics.meanSd} pts on average`, text: det0 ? `${r.metrics.ordersWithRepeats} orders were each scored ${r.metrics.trialsPerOrder} times with the same result.${String(report.meta.engine).startsWith('offline') ? ' The offline engine is deterministic, so this is expected; run the Claude engine with --trials 3 to measure model repeatability.' : ''}` : `${pct(r.metrics.bandFlipRate)} of orders changed band and ${pct(r.metrics.verdictFlipRate)} changed verdict between repeats. Repeatability coefficient ${r.metrics.repeatabilityCoefficient} pts (95% of repeat differences fall within it).` });
  }
  const c = K.consistency;
  if (c?.byScenario) {
    const wide = c.byScenario.filter((s) => s.sd > (exp.thresholds?.consistency?.warn ?? 8));
    if (wide.length) F.push({ kind: 'warn', title: `${wide.length} scenarios score inconsistently across their orders`, text: wide.map((s) => `${s.key} (SD ${s.sd}, ${s.min}-${s.max})`).join('; ') + '. The same fault scores differently depending on surrounding events; check which events drive the spread.' });
  }
  const g = K.grounding;
  if (g?.metrics.unresolvedPaths) F.push({ kind: g.status, title: `${g.metrics.unresolvedPaths} cited evidence paths do not resolve`, text: String(report.meta.engine).startsWith('offline') ? 'The extractor cites evidence paths that are not on the order: a bug in js/extractor.js.' : 'The app drops these before showing the score, but they show the model citing evidence that is not on the order.' });
  const ro = K.robustness;
  if (ro?.metrics?.meanAbsDelta > 0) F.push({ kind: ro.status, title: `Irrelevant edits move scores by ${ro.metrics.meanAbsDelta} pts on average`, text: `Worst: ${ro.metrics.worstPerturbation}.${ro.metrics.noiseFloor != null ? ` Expected from run-to-run noise alone: about ${ro.metrics.noiseFloor} pts.` : ''}` });
  for (const ck of report.kpis.filter((k) => k.custom && k.value != null)) {
    const w = ck.worst?.[0];
    F.push({ kind: ck.status, title: `${ck.name}: mean ${ck.display} (${pct(ck.metrics.ordersPassing)} of orders at ${ck.metrics.orderPassLine}+)`, text: w ? `Lowest: ${w.orderId} scored ${w.score} — ${w.reason}` : '' });
  }
  return F;
}

function groupBy(arr, fn) {
  const m = new Map();
  for (const x of arr) { const k = fn(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return [...m.entries()];
}
function countBy(arr) { const o = {}; for (const x of arr) o[x] = (o[x] || 0) + 1; return o; }

export { PRICING };
