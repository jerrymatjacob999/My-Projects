// Small, dependency-free statistics helpers used by the KPI calculators.

export const sum = (a) => a.reduce((s, x) => s + x, 0);
export const mean = (a) => (a.length ? sum(a) / a.length : NaN);
export const round = (x, d = 2) => (Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : x);

/** Sample standard deviation (n-1). 0 for fewer than two values. */
export function sd(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(sum(a.map((x) => (x - m) ** 2)) / (a.length - 1));
}

export function quantile(a, q) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
export const median = (a) => quantile(a, 0.5);

/**
 * Area under the ROC curve for "lower score means positive" (a failure should score lower).
 * Mann-Whitney formulation, ties count half.
 */
export function aucLowerIsPositive(positives, negatives) {
  if (!positives.length || !negatives.length) return NaN;
  const all = [...positives.map((v) => [v, 1]), ...negatives.map((v) => [v, 0])].sort((a, b) => a[0] - b[0]);
  // average ranks with ties
  const ranks = new Array(all.length);
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j + 1 < all.length && all[j + 1][0] === all[i][0]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = r;
    i = j + 1;
  }
  let rankSumNeg = 0;
  all.forEach((x, i) => { if (!x[1]) rankSumNeg += ranks[i]; });
  const nN = negatives.length, nP = positives.length;
  // U for negatives: how often a negative outranks (scores higher than) a positive
  const uNeg = rankSumNeg - (nN * (nN + 1)) / 2;
  return uNeg / (nN * nP);
}

/** ROC points (false positive rate, true positive rate) sweeping the "score < t" threshold. */
export function rocPoints(positives, negatives) {
  const ts = [...new Set([...positives, ...negatives])].sort((a, b) => a - b);
  const pts = [{ fpr: 0, tpr: 0, t: -Infinity }];
  for (const t of ts) {
    pts.push({ t, tpr: positives.filter((v) => v <= t).length / positives.length, fpr: negatives.filter((v) => v <= t).length / negatives.length });
  }
  return pts;
}

/** P(a < b) over all pairs, ties count half. */
export function probLess(a, b) {
  if (!a.length || !b.length) return NaN;
  let w = 0;
  for (const x of a) for (const y of b) w += x < y ? 1 : x === y ? 0.5 : 0;
  return w / (a.length * b.length);
}

export function cohenD(a, b) {
  const pooled = Math.sqrt(((a.length - 1) * sd(a) ** 2 + (b.length - 1) * sd(b) ** 2) / Math.max(a.length + b.length - 2, 1));
  return pooled ? (mean(a) - mean(b)) / pooled : NaN;
}

/** Population stability index between two score samples on fixed 0-100 bins. */
export function psi(expected, actual, edges = [0, 40, 50, 60, 65, 70, 75, 80, 85, 90, 101]) {
  if (!expected.length || !actual.length) return NaN;
  let total = 0;
  for (let i = 0; i < edges.length - 1; i++) {
    const inBin = (v) => v >= edges[i] && v < edges[i + 1];
    const e = Math.max(expected.filter(inBin).length / expected.length, 1e-4);
    const a = Math.max(actual.filter(inBin).length / actual.length, 1e-4);
    total += (a - e) * Math.log(a / e);
  }
  return total;
}

function ranks(a) {
  const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]);
  const r = new Array(a.length);
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}

export function pearson(x, y) {
  const mx = mean(x), my = mean(y);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < x.length; i++) { num += (x[i] - mx) * (y[i] - my); dx += (x[i] - mx) ** 2; dy += (y[i] - my) ** 2; }
  return dx && dy ? num / Math.sqrt(dx * dy) : NaN;
}
export const spearman = (x, y) => pearson(ranks(x), ranks(y));

/** Least-squares slope of y on x. */
export function slope(x, y) {
  const mx = mean(x), my = mean(y);
  let num = 0, den = 0;
  for (let i = 0; i < x.length; i++) { num += (x[i] - mx) * (y[i] - my); den += (x[i] - mx) ** 2; }
  return den ? num / den : 0;
}

export function histogram(values, edges) {
  return edges.slice(0, -1).map((lo, i) => ({ lo, hi: edges[i + 1], n: values.filter((v) => v >= lo && v < edges[i + 1]).length }));
}

/** Deterministic PRNG for sampling and perturbations. */
export function rng(seed = 7) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
