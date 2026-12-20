// Renders a computed report as one self-contained HTML file: inline SVG charts, hover tooltips,
// a table view under every chart, light and dark themes. No external assets, so the file can be
// opened locally, attached to a ticket or published with the app on GitHub Pages.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = (x, d = 1) => (x == null || !Number.isFinite(x) ? 'n/a' : `${(Math.round(x * 10 ** (d + 2)) / 10 ** d).toFixed(d)}%`);
const num = (x, d = 1) => (x == null || !Number.isFinite(Number(x)) ? 'n/a' : Number(x).toLocaleString('en-US', { maximumFractionDigits: d }));
const signed = (x, d = 2) => (x == null || !Number.isFinite(x) ? 'n/a' : `${x > 0 ? '+' : x < 0 ? '−' : ''}${num(Math.abs(x), d)}`);
const trunc = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

const STATUS = {
  pass: { icon: '✓', text: 'Pass' },
  warn: { icon: '!', text: 'Warn' },
  fail: { icon: '✕', text: 'Fail' },
  not_measured: { icon: '–', text: 'Not measured' },
};
const pill = (s) => `<span class="pill ${s}"><span class="pi" aria-hidden="true">${STATUS[s].icon}</span>${STATUS[s].text}</span>`;

// ------------------------------------------------------------------ SVG primitives

/** Horizontal bar with a 4px rounded data end and a square baseline end. */
function hbarPath(x0, x1, y, h, r = 4) {
  if (Math.abs(x1 - x0) < 0.5) return '';
  const dir = x1 >= x0 ? 1 : -1;
  const rr = Math.min(r, Math.abs(x1 - x0), h / 2);
  const xe = x1 - dir * rr;
  return `M${x0},${y}H${xe}Q${x1},${y} ${x1},${y + rr}V${y + h - rr}Q${x1},${y + h} ${xe},${y + h}H${x0}Z`;
}
/** Vertical column with a rounded top, square at the baseline. */
function vbarPath(x, w, yBase, yTop, r = 4) {
  if (Math.abs(yBase - yTop) < 0.5) return '';
  const rr = Math.min(r, w / 2, yBase - yTop);
  return `M${x},${yBase}V${yTop + rr}Q${x},${yTop} ${x + rr},${yTop}H${x + w - rr}Q${x + w},${yTop} ${x + w},${yTop + rr}V${yBase}Z`;
}

/**
 * Horizontal bars (one series, or diverging when the domain crosses zero).
 * rows: [{ label, value, tip, cls }]
 */
function hBars(rows, { min = 0, max, fmt = (v) => num(v), labelW = 230, width = 720, rowH = 24, ref, colorBySign = false, title } = {}) {
  const hi = max ?? (Math.max(...rows.map((r) => r.value), 0) * 1.05 || 1);
  const lo = Math.min(min, ...rows.map((r) => r.value));
  const plotX = labelW + 8 + (lo < 0 ? 46 : 0), plotW = width - plotX - 56;
  const x = (v) => plotX + ((v - lo) / (hi - lo || 1)) * plotW;
  const H = rows.length * rowH + 24;
  const bar = Math.min(14, rowH - 8);
  let s = `<svg viewBox="0 0 ${width} ${H}" width="${width}" role="img" aria-label="${esc(title || 'bar chart')}" class="chart">`;
  // gridlines
  for (const t of ticks(lo, hi, 5)) s += `<line class="grid" x1="${x(t)}" x2="${x(t)}" y1="0" y2="${H - 20}"/><text class="tick" x="${x(t)}" y="${H - 6}" text-anchor="middle">${esc(fmt(t))}</text>`;
  if (lo < 0) s += `<line class="axis" x1="${x(0)}" x2="${x(0)}" y1="0" y2="${H - 20}"/>`;
  rows.forEach((r, i) => {
    const y = i * rowH + (rowH - bar) / 2;
    const cls = r.cls || (colorBySign ? (r.value < 0 ? 'neg' : 'pos') : 's1');
    s += `<g class="row" data-tip="${esc(r.tip || `${r.label}: ${fmt(r.value)}`)}"><rect class="hit" x="0" y="${i * rowH}" width="${width}" height="${rowH}"/>`;
    s += `<text class="lab" x="${labelW}" y="${i * rowH + rowH / 2 + 4}" text-anchor="end">${esc(trunc(r.label, 40))}</text>`;
    s += `<path class="${cls}" d="${hbarPath(x(Math.max(lo, 0)), x(r.value), y, bar)}"/>`;
    const vx = r.value >= 0 ? x(r.value) + 6 : x(r.value) - 6;
    if (r.band) s += `<rect class="gapband" x="${plotX}" y="${y}" width="${plotW}" height="${bar}" rx="3"/>`;
    s += `<text class="val" x="${vx}" y="${i * rowH + rowH / 2 + 4}" text-anchor="${r.value >= 0 ? 'start' : 'end'}">${esc(r.valText ?? fmt(r.value))}</text></g>`;
  });
  if (ref) s += refLineV(x(ref.value), 0, H - 20, ref.label);
  return s + '</svg>';
}

function refLineV(xx, y0, y1, label) {
  return `<line class="ref" x1="${xx}" x2="${xx}" y1="${y0}" y2="${y1}"/><text class="reflab" x="${xx + 4}" y="${y0 + 10}">${esc(label)}</text>`;
}

function ticks(lo, hi, n) {
  const span = hi - lo || 1;
  const step0 = span / n, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((m) => m >= step0) || step0;
  const out = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(Math.round(t * 1e6) / 1e6);
  return out;
}

/** Grouped columns over shared bins (failure vs control score distribution). */
function groupedColumns(bins, series, { width = 520, height = 240, refAfter, refLabel, title } = {}) {
  const padL = 40, padB = 34, padT = 16;
  const plotW = width - padL - 10, plotH = height - padB - padT;
  const max = Math.max(1, ...bins.flatMap((b) => series.map((s) => b[s.key] / (s.total || 1))));
  const yv = (v) => padT + plotH - (v / max) * plotH;
  const band = plotW / bins.length;
  const colW = Math.min(18, (band - 10) / series.length - 2);
  let s = `<svg viewBox="0 0 ${width} ${height}" width="${width}" class="chart" role="img" aria-label="${esc(title || '')}">`;
  for (const t of ticks(0, max, 4)) s += `<line class="grid" x1="${padL}" x2="${width - 10}" y1="${yv(t)}" y2="${yv(t)}"/><text class="tick" x="${padL - 6}" y="${yv(t) + 4}" text-anchor="end">${Math.round(t * 100)}%</text>`;
  s += `<line class="axis" x1="${padL}" x2="${width - 10}" y1="${yv(0)}" y2="${yv(0)}"/>`;
  bins.forEach((b, i) => {
    const gx = padL + i * band + (band - series.length * (colW + 2)) / 2;
    series.forEach((se, j) => {
      const v = b[se.key] / (se.total || 1);
      const xx = gx + j * (colW + 2);
      s += `<g data-tip="${esc(`${se.name}, scores ${b.label}: ${b[se.key]} orders (${pct(v)})`)}"><rect class="hit" x="${xx - 1}" y="${padT}" width="${colW + 2}" height="${plotH}"/><path class="${se.cls}" d="${vbarPath(xx, colW, yv(0), yv(v))}"/></g>`;
    });
    s += `<text class="tick" x="${padL + i * band + band / 2}" y="${height - padB + 16}" text-anchor="middle">${esc(b.label)}</text>`;
  });
  if (refAfter != null) { const xx = padL + refAfter * band; s += refLineV(xx, padT - 6, yv(0), refLabel); }
  s += `<text class="tick" x="${padL + plotW / 2}" y="${height - 4}" text-anchor="middle">Overall score</text>`;
  return s + '</svg>';
}

function legend(items) {
  return `<div class="legend">${items.map((i) => `<span><i class="sw ${i.cls}"></i>${esc(i.name)}</span>`).join('')}</div>`;
}

/** Per-scenario score range: expected band, min–max whisker, IQR box, mean dot, threshold line. */
function scenarioMap(scen, thr) {
  const width = 760, labelW = 250, rowH = 18, plotX = labelW + 10, plotW = width - plotX - 20;
  const x = (v) => plotX + (v / 100) * plotW;
  const T = 18, H = scen.length * rowH + 28 + T;
  let s = `<svg viewBox="0 0 ${width} ${H}" width="${width}" class="chart" role="img" aria-label="Score range per scenario against its expected range">`;
  for (const t of [0, 20, 40, 60, 80, 100]) s += `<line class="grid" x1="${x(t)}" x2="${x(t)}" y1="${T}" y2="${H - 22}"/><text class="tick" x="${x(t)}" y="${H - 8}" text-anchor="middle">${t}</text>`;
  scen.forEach((sc, i) => {
    const y = T + i * rowH + rowH / 2;
    const cls = sc.label === 'FAILURE' ? 's2' : 's1';
    const tip = `${sc.scenarioId} ${sc.name} (${sc.label.toLowerCase()}, n=${sc.n}): mean ${sc.mean}, range ${sc.min}–${sc.max}${sc.expected ? `, expected ${sc.expected[0]}–${sc.expected[1]} (${sc.tier})` : ''}; verdict correct ${pct(sc.correct, 0)}`;
    s += `<g class="row" data-tip="${esc(tip)}"><rect class="hit" x="0" y="${T + i * rowH}" width="${width}" height="${rowH}"/>`;
    if (sc.expected) s += `<rect class="expect" x="${x(sc.expected[0])}" y="${y - 7}" width="${x(sc.expected[1]) - x(sc.expected[0])}" height="14" rx="3"/>`;
    s += `<text class="lab" x="${labelW}" y="${y + 4}" text-anchor="end">${esc(sc.scenarioId)} ${esc(trunc(sc.name, 34))}</text>`;
    s += `<line class="whisk ${cls}" x1="${x(sc.min)}" x2="${x(sc.max)}" y1="${y}" y2="${y}"/>`;
    s += `<rect class="${cls}" x="${x(sc.q1)}" y="${y - 3}" width="${Math.max(2, x(sc.q3) - x(sc.q1))}" height="6" rx="3"/>`;
    s += `<circle class="dot ${cls}" cx="${x(sc.mean)}" cy="${y}" r="4.5"/></g>`;
  });
  s += refLineV(x(thr), 2, H - 22, `threshold ${thr}`);
  return s + '</svg>';
}

function rocChart(points, auc) {
  const W = 310, P = 50, S = W - P - 10;
  const x = (v) => P + v * S, y = (v) => 10 + S - v * S;
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(p.fpr).toFixed(1)},${y(p.tpr).toFixed(1)}`).join('');
  let s = `<svg viewBox="0 0 ${W} ${W}" width="${W}" class="chart roc" role="img" aria-label="ROC curve, AUC ${auc}">`;
  for (const t of [0, 0.25, 0.5, 0.75, 1]) s += `<line class="grid" x1="${x(t)}" x2="${x(t)}" y1="10" y2="${10 + S}"/><line class="grid" x1="${P}" x2="${P + S}" y1="${y(t)}" y2="${y(t)}"/><text class="tick" x="${x(t)}" y="${W - 14}" text-anchor="middle">${t}</text><text class="tick" x="${P - 5}" y="${y(t) + 4}" text-anchor="end">${t}</text>`;
  s += `<line class="ref" x1="${x(0)}" y1="${y(0)}" x2="${x(1)}" y2="${y(1)}"/>`;
  s += `<path class="wash1" d="${d}L${x(1)},${y(0)}L${x(0)},${y(0)}Z"/><path class="line1" d="${d}"/>`;
  s += `<text class="tick" x="${P + S / 2}" y="${W - 1}" text-anchor="middle">Controls flagged (false positive rate)</text>`;
  s += `<text class="tick" transform="translate(10 ${10 + S / 2}) rotate(-90)" text-anchor="middle">Failures flagged (true positive rate)</text>`;
  points.filter((_, i) => i % Math.max(1, Math.floor(points.length / 40)) === 0).forEach((p) => {
    s += `<circle class="hitdot" cx="${x(p.fpr)}" cy="${y(p.tpr)}" r="7" data-tip="${esc(`Flag scores ≤ ${p.t}: ${pct(p.tpr)} of failures, ${pct(p.fpr)} of controls`)}"/>`;
  });
  return s + '</svg>';
}

/** 100% stacked horizontal bars. rows: [{label, parts:[{key,value}]}], keys: [{key,name,cls}] */
function stacked(rows, keys, { width = 720, labelW = 230, rowH = 26, title } = {}) {
  const plotX = labelW + 8, plotW = width - plotX - 16;
  const H = rows.length * rowH + 6;
  let s = `<svg viewBox="0 0 ${width} ${H}" width="${width}" class="chart" role="img" aria-label="${esc(title || '')}">`;
  rows.forEach((r, i) => {
    const total = r.parts.reduce((a, p) => a + p.value, 0) || 1;
    let cx = plotX;
    const y = i * rowH + 5;
    s += `<text class="lab" x="${labelW}" y="${y + 12}" text-anchor="end">${esc(trunc(r.label, 40))}</text>`;
    r.parts.forEach((p, j) => {
      const w = (p.value / total) * plotW;
      if (w <= 0) return;
      const k = keys.find((k) => k.key === p.key);
      const gap = j < r.parts.length - 1 ? 2 : 0;
      s += `<rect class="${k.cls}" x="${cx}" y="${y}" width="${Math.max(0.5, w - gap)}" height="16" rx="${j === r.parts.length - 1 || j === 0 ? 3 : 0}" data-tip="${esc(`${r.label}: ${k.name} ${p.value} (${pct(p.value / total, 0)})`)}"/>`;
      if (w > 34) s += `<text class="inlab ${k.cls === 's1' || k.cls === 's2' ? 'onfill' : 'onfill'}" x="${cx + w / 2}" y="${y + 12}" text-anchor="middle">${pct(p.value / total, 0)}</text>`;
      cx += w;
    });
  });
  return s + '</svg>';
}

function table(head, rows, { cls = '' } = {}) {
  return `<table class="${cls}"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
const details = (summary, body) => `<details class="tv"><summary>${esc(summary)}</summary>${body}</details>`;
const stat = (label, value, sub = '') => `<div class="stat"><div class="sl">${esc(label)}</div><div class="sv">${value}</div>${sub ? `<div class="ss">${sub}</div>` : ''}</div>`;

// ------------------------------------------------------------------ sections

function scorecard(kpis) {
  return `<div class="cards">${kpis.map((k) => `
  <a class="card ${k.main ? 'main' : ''}" href="#kpi-${esc(k.id)}">
    <div class="ch"><span class="kn">${k.n}</span><span class="kt">${esc(k.name)}</span>${k.main ? '<span class="tag">main</span>' : k.custom ? '<span class="tag">custom</span>' : ''}</div>
    <div class="kv">${esc(k.display)}</div>
    <div class="kl">${esc(k.label)}</div>
    <div class="kf">${pill(k.status)}${k.threshold && k.status !== 'not_measured' ? `<span class="th">pass ${k.threshold.higherIsBetter ? '≥' : '≤'} ${fmtTh(k.threshold)}</span>` : ''}</div>
  </a>`).join('')}</div>`;
}
const fmtTh = (t) => (t.metric === 'meanScore' ? t.pass : ['withinToleranceRate', 'balancedAccuracy', 'inRangeRate', 'detectionRate', 'groundedRate', 'errorRate'].includes(t.metric) ? pct(t.pass, 0) : t.metric === 'auc' ? t.pass : `${t.pass} pts`);

function section(k, body) {
  return `<section id="kpi-${esc(k.id)}" class="kpi"><h2><span class="kn">${k.n}</span>${esc(k.name)} ${pill(k.status)}</h2><p class="q">${esc(k.question)}</p>${body}</section>`;
}

/** One row per golden case: the agreed score ± tolerance (shaded), the trial range and the median score. */
function goldenMap(cases) {
  const width = 760, labelW = 250, rowH = 18, plotX = labelW + 10, plotW = width - plotX - 20;
  const x = (v) => plotX + (Math.max(0, Math.min(100, v)) / 100) * plotW;
  const T = 8, H = cases.length * rowH + 28 + T;
  let s = `<svg viewBox="0 0 ${width} ${H}" width="${width}" class="chart" role="img" aria-label="Scored versus agreed score for each golden order">`;
  for (const t of [0, 20, 40, 60, 80, 100]) s += `<line class="grid" x1="${x(t)}" x2="${x(t)}" y1="${T}" y2="${H - 22}"/><text class="tick" x="${x(t)}" y="${H - 8}" text-anchor="middle">${t}</text>`;
  cases.forEach((c, i) => {
    const y = T + i * rowH + rowH / 2;
    const tip = `${c.caseId}${c.scenarioId ? ` (${c.scenarioId})` : ''}: agreed ${c.expected} ±${c.tolerance}, scored ${c.actual}${c.trials > 1 ? ` (runs ${c.min}–${c.max})` : ''}, ${c.within ? 'within tolerance' : c.error > 0 ? `${num(c.error)} points too high` : `${num(-c.error)} points too low`}`;
    s += `<g class="row" data-tip="${esc(tip)}"><rect class="hit" x="0" y="${T + i * rowH}" width="${width}" height="${rowH}"/>`;
    s += `<rect class="expect" x="${x(c.expected - c.tolerance)}" y="${y - 7}" width="${Math.max(2, x(c.expected + c.tolerance) - x(c.expected - c.tolerance))}" height="14" rx="3"/>`;
    s += `<line class="ref" x1="${x(c.expected)}" x2="${x(c.expected)}" y1="${y - 7}" y2="${y + 7}"/>`;
    s += `<text class="lab" x="${labelW}" y="${y + 4}" text-anchor="end">${c.within ? '' : '✕ '}${esc(trunc(`${c.caseId}${c.scenarioId ? ` · ${c.scenarioId}` : ''}`, 36))}</text>`;
    const cls = c.within ? 's1' : 's2';
    if (c.trials > 1 && c.max > c.min) s += `<line class="whisk ${c.within ? 's1' : 's2'}" x1="${x(c.min)}" x2="${x(c.max)}" y1="${y}" y2="${y}"/>`;
    s += c.within ? `<circle class="dot ${cls}" cx="${x(c.actual)}" cy="${y}" r="4.5"/>` : `<rect class="dot ${cls}" x="${x(c.actual) - 4.5}" y="${y - 4.5}" width="9" height="9" transform="rotate(45 ${x(c.actual)} ${y})"/>`;
    s += '</g>';
  });
  return s + '</svg>';
}

function sGolden(k) {
  if (k.value == null) {
    return section(k, `<p class="note">${k.metrics?.cases ? 'No golden order could be scored: see Operational reliability.' : 'This run has no golden data set. Upload one on the Evaluation page (step 1, <b>Upload golden set</b>) or run <code>node eval/run.mjs --golden golden.json</code>: a JSON file of orders, each with the score the team agreed it should get. You can also add <code>expectedScore</code> and <code>tolerance</code> columns to the index CSV.'}</p>`);
  }
  const m = k.metrics;
  const ok = k.cases.filter((c) => c.scored);
  const shown = [...ok].sort((a, b) => (a.scenarioId || '').localeCompare(b.scenarioId || '', 'en', { numeric: true }) || String(a.caseId).localeCompare(String(b.caseId), 'en', { numeric: true }));
  const chartCases = shown.length > 60 ? [...ok].slice(0, 60) : shown;
  const result = (c) => (!c.scored ? 'not scored' : c.within ? 'within' : c.error > 0 ? 'too high' : 'too low');
  return section(k, `
  <div class="stats">${stat('Within tolerance', pct(m.withinToleranceRate), `${m.within} of ${m.scored} orders`)}${stat('Average miss', `${num(m.meanAbsError)} pts`, 'mean distance from the agreed score')}${stat('Bias', `${signed(m.bias, 1)} pts`, m.bias > 0 ? 'scores run high' : m.bias < 0 ? 'scores run low' : 'no lean')}${stat('Largest miss', `${num(m.maxAbsError)} pts`)}${stat('Same rating band', pct(m.bandAgreement), 'Excellent / Good / Fair / Poor')}${stat('Same good/bad verdict', pct(m.verdictAgreement))}${m.scored && k.cases.some((c) => c.trials > 1) ? stat('Every run within tolerance', pct(m.allTrialsWithin)) : ''}${m.notScored ? stat('Not scored', m.notScored) : ''}</div>
  <h3>Scored vs agreed${shown.length > 60 ? ' (the 60 biggest misses)' : ''}</h3>
  ${legend([{ name: 'Agreed score ± tolerance', cls: 'expect' }, { name: 'Within tolerance', cls: 's1' }, { name: 'Outside tolerance (✕)', cls: 's2' }])}
  ${goldenMap(chartCases)}
  <h3>Every golden order</h3>
  ${table(['Case', 'Scenario', 'Agreed', 'Scored', 'Difference', 'Runs', 'Band (agreed → scored)'], k.cases.map((c) => [
    `<b>${esc(c.caseId)}</b>${c.notes ? `<div class="sub">${esc(trunc(c.notes, 70))}</div>` : ''}`,
    `${esc(c.scenarioId || '—')}${c.scenarioName ? `<div class="sub">${esc(trunc(c.scenarioName, 40))}</div>` : ''}`,
    `${c.expected} ±${c.tolerance}`, c.scored ? num(c.actual) : '—', `<span class="${c.within ? '' : 'badtxt'}">${c.scored ? `${signed(c.error, 1)} ` : ''}${result(c)}</span>`,
    c.scored ? (c.trials > 1 ? `${c.min === c.max ? c.min : `${c.min}–${c.max}`}<div class="sub">${c.trialsWithin} of ${c.trials} within</div>` : String(c.min)) : '—',
    c.scored ? `${esc(c.expectedBand)} → ${esc(c.actualBand)}` : '—']), { cls: 'wide' })}
  ${k.byScenario.length > 1 ? `<h3>By scenario</h3>${table(['Scenario', 'Orders', 'Agreed (mean)', 'Scored (mean)', 'Bias', 'Average miss', 'Within tolerance'], k.byScenario.map((x) => [`<b>${esc(x.key)}</b>${x.name ? ` ${esc(trunc(x.name, 40))}` : ''}`, x.n, num(x.expectedMean), num(x.actualMean), signed(x.bias, 1), `${num(x.meanAbsError)} pts`, `<span class="${x.withinRate < 1 ? 'badtxt' : ''}">${pct(x.withinRate, 0)}</span>`]))}` : ''}`);
}

function sAccuracy(k, report, thr) {
  const m = k.metrics;
  if (k.value == null && m?.onlyLabel) return section(k, `<div class="stats">${stat(m.onlyLabel === 'FAILURE' ? 'Bad orders caught' : 'Good orders left alone', `${m.right} of ${m.n}`, m.onlyLabel === 'FAILURE' ? `scored below ${thr}` : `scored ${thr} or more`)}</div><p class="note">${m.onlyLabel === 'FAILURE' ? `Every order in this run went wrong for the customer, so accuracy is not measured: it also needs orders that went well, to count false alarms. Add some to the golden set with label <code>CONTROL</code> and an agreed score of ${thr} or more. Labels such as <code>AT_RISK</code> are read from the agreed score (below ${thr} counts as went wrong).` : 'Every order in this run went well, so accuracy is not measured: it also needs orders that went wrong (label <code>FAILURE</code>).'}</p>`);
  if (k.value == null) return section(k, `<p class="note">Accuracy needs orders labelled FAILURE and CONTROL. Upload an index CSV with a <code>label</code> column (and <code>scenarioId</code> for the scenario KPIs), or label the orders on the Evaluation page.</p>`);
  const binLabels = ['<40', '40–49', '50–59', '60–64', '65–69', '70–74', '75–79', '80–84', '85–89', '90+'];
  const bins = report.distribution.failure.map((b, i) => ({ label: binLabels[i], failure: b.n, control: report.distribution.control[i].n }));
  const nf = m.tp + m.fn, nc = m.tn + m.fp;
  return section(k, `
  <div class="stats">${stat('Balanced accuracy', pct(m.balancedAccuracy))}${stat('Accuracy', pct(m.accuracy))}${stat('Failure recall', pct(m.recall), `${m.tp} of ${nf} failures below ${thr}`)}${stat('Control specificity', pct(m.specificity), `${m.tn} of ${nc} controls at ${thr}+`)}${stat('Precision', pct(m.precision))}${stat('F1', num(m.f1, 3))}${stat('Best threshold', m.bestThreshold, `balanced accuracy ${pct(m.bestBalancedAccuracy)}`)}</div>
  <div class="two">
    <div><h3>Confusion matrix</h3>
      <table class="cm"><thead><tr><th></th><th>Scored &lt; ${thr} (flagged)</th><th>Scored ≥ ${thr}</th></tr></thead><tbody>
      <tr><th>Failure (${nf})</th><td class="good">${m.tp}<small>caught</small></td><td class="bad">${m.fn}<small>missed</small></td></tr>
      <tr><th>Control (${nc})</th><td class="bad">${m.fp}<small>false alarm</small></td><td class="good">${m.tn}<small>correct</small></td></tr></tbody></table>
      ${k.perTrial?.length > 1 ? `<p class="note">Accuracy per trial: ${k.perTrial.map((t) => `trial ${t.trial} ${pct(t.accuracy)}`).join(', ')}.</p>` : ''}
    </div>
    <div><h3>Score distribution by label</h3>${legend([{ name: `Control (${nc})`, cls: 's1' }, { name: `Failure (${nf})`, cls: 's2' }])}
      ${groupedColumns(bins, [{ key: 'control', name: 'Control', cls: 's1', total: nc }, { key: 'failure', name: 'Failure', cls: 's2', total: nf }], { refAfter: 5, refLabel: `threshold ${thr}`, title: 'Score distribution, share of each label per score bin' })}
      ${details('Table', table(['Score', 'Control orders', 'Failure orders'], bins.map((b) => [b.label, b.control, b.failure])))}
    </div>
  </div>
  <h3>Verdict accuracy by category</h3>
  ${hBars(k.byCategory.map((c) => ({ label: c.key, value: c.rate * 100, tip: `${c.key}: ${c.correct} of ${c.n} orders on the right side of ${thr} (${pct(c.rate)})`, cls: c.label === 'CONTROL' ? 's1' : 's2' })), { max: 100, fmt: (v) => `${Math.round(v)}%`, title: 'Verdict accuracy by category' })}
  ${details('Table', table(['Category', 'Orders', 'Correct', 'Accuracy'], k.byCategory.map((c) => [esc(c.key), c.n, c.correct, pct(c.rate)])))}`);
}

function sDrift(k, report) {
  const m = k.metrics;
  let body = '';
  if (m.pairedOrders) {
    const b = report.meta.baseline;
    const hl = ['−40…−20', '−20…−10', '−10…−5', '−5…−2', '−2…−0.5', '≈0', '0.5…2', '2…5', '5…10', '10…20', '20…40'];
    body += `<p class="note">Baseline: <b>${esc(b?.name || '')}</b> (${esc(b?.engine || '')}, memory ${esc(b?.memory || 'n/a')}). Current: <b>${esc(report.meta.name)}</b> (${esc(report.meta.engine)}, memory ${esc(report.meta.memory)}). Δ = current − baseline, per order (median over trials).</p>
    <div class="stats">${stat('Mean |Δ|', `${m.meanAbsDelta} pts`)}${stat('Mean Δ', `${signed(m.meanDelta)} pts`, m.meanDelta < 0 ? 'scores fell on average' : m.meanDelta > 0 ? 'scores rose on average' : '')}${stat('p95 |Δ|', `${m.p95AbsDelta} pts`, `max ${m.maxAbsDelta}`)}${stat('Band changed', pct(m.bandChangeRate), `${m.changedOrders} orders moved at all`)}${stat('Verdict flipped', pct(m.verdictFlipRate))}${stat('PSI', m.psi, m.psi < 0.1 ? 'stable' : m.psi < 0.25 ? 'moderate shift' : 'major shift')}${Number.isFinite(m.currentBalancedAccuracy) ? stat('Balanced accuracy', `${pct(m.baselineBalancedAccuracy)} → ${pct(m.currentBalancedAccuracy)}`) : ''}</div>
    <div class="two"><div><h3>Mean Δ by category</h3>${hBars(k.byCategory.map((c) => ({ label: c.key, value: c.meanDelta, tip: `${c.key}: mean Δ ${signed(c.meanDelta)} pts, mean |Δ| ${c.meanAbsDelta} (n=${c.n})` })), { colorBySign: true, fmt: (v) => signed(v, 1), labelW: 200, width: 560, title: 'Mean score change by category' })}
      ${details('Table', table(['Category', 'Orders', 'Mean Δ', 'Mean |Δ|'], k.byCategory.map((c) => [esc(c.key), c.n, signed(c.meanDelta), c.meanAbsDelta])))}</div>
    <div><h3>Distribution of Δ</h3>${hBars(k.histogram.map((h, i) => ({ label: `${hl[i]} pts`, value: h.n, cls: i < 5 ? 'neg' : i === 5 ? 'mid' : 'pos', tip: `${h.n} orders moved ${hl[i]} pts` })), { labelW: 110, width: 420, fmt: (v) => num(v, 0), title: 'Histogram of per-order score change' })}</div></div>
    <h3>Largest moves</h3>${table(['Order', 'Scenario', 'Label', 'Baseline', 'Current', 'Δ'], k.topMoves.map((t) => [esc(t.orderId), esc(t.scenarioId), esc(t.label.toLowerCase()), t.base, t.current, signed(t.delta, 1)]))}`;
  } else {
    body += `<p class="note">No baseline run was given, so drift against a reference cannot be measured. Choose a baseline run (in the Evaluation page's test strategy, or <code>--baseline &lt;run.json&gt;</code> for <code>report.mjs</code>), for example the previous model, prompt or memory version.</p>`;
  }
  if (k.trialMeans) body += `<h3>Within-run drift</h3><p class="note">Mean score per trial over the same orders: ${k.trialMeans.map((t) => `trial ${t.trial} ${t.mean}`).join(', ')} (trial ${k.trialMeans.length} − trial 1 = ${signed(m.trialDrift)} pts).</p>`;
  if (k.byMonth?.length) {
    body += `<h3>Temporal drift</h3><p class="note">Score minus its scenario's mean, by the month the order was created. A trend here means the scorer treats otherwise similar orders differently depending on date. Slope ${signed(m.temporalSlopePer30d, 3)} pts per 30 days.</p>
    ${hBars(k.byMonth.map((x) => ({ label: `${x.key} (n=${x.n})`, value: x.residual, tip: `${x.key}: ${x.n} orders, mean residual ${signed(x.residual)} pts` })), { colorBySign: true, fmt: (v) => signed(v, 2), labelW: 120, width: 560, title: 'Mean residual by month created' })}`;
  }
  return section(k, body);
}

function sRepeat(k, report) {
  const m = k.metrics;
  if (!m.ordersWithRepeats) return section(k, '<p class="note">Each order was scored once. Run with <code>--trials 3</code> (or more) to measure repeatability.</p>');
  const hl = ['0 (identical)', '0–0.5', '0.5–1', '1–1.5', '1.5–2', '2–3', '3–5', '5–8', '8+'];
  const deterministic = String(report.meta.engine).startsWith('offline');
  return section(k, `
  ${deterministic ? '<p class="note callout">The offline engine is deterministic, so identical repeats are expected by construction. To measure the frontier model, run <code>--engine anthropic --trials 3</code>; previous-run anchoring is disabled in the harness, so trials are independent.</p>' : ''}
  <div class="stats">${stat('Mean SD', `${m.meanSd} pts`, `${m.ordersWithRepeats} orders × ${m.trialsPerOrder} trials`)}${stat('Identical on every repeat', pct(m.identicalRate))}${stat('Band flipped', pct(m.bandFlipRate))}${stat('Verdict flipped', pct(m.verdictFlipRate))}${stat('Repeatability coefficient', `${m.repeatabilityCoefficient} pts`, '95% of repeat differences')}${stat('ICC', m.icc, 'share of variance between orders')}${stat('Event impact SD', `${m.eventImpactMeanSd} pts`, 'same event, different trials')}</div>
  <div class="two"><div><h3>Per-order SD across trials</h3>${hBars(k.histogram.map((h, i) => ({ label: hl[i], value: h.n, tip: `${h.n} orders with SD ${hl[i]}` })), { labelW: 110, width: 420, fmt: (v) => num(v, 0), title: 'Histogram of per-order standard deviation' })}</div>
  <div><h3>Least repeatable scenarios</h3>${k.byScenario[0]?.meanSd > 0 ? hBars(k.byScenario.slice(0, 12).map((s) => ({ label: s.key, value: s.meanSd, cls: s.label === 'CONTROL' ? 's1' : 's2', tip: `${s.key}: mean SD ${s.meanSd} pts, ${s.bandFlips} of ${s.n} orders flipped band` })), { labelW: 60, width: 420, fmt: (v) => num(v, 2), title: 'Mean SD by scenario' }) : '<p class="note">Every scenario repeated exactly.</p>'}</div></div>
  ${k.unstable?.length ? `<h3>Least repeatable orders</h3>${table(['Order', 'Scenario', 'Scores', 'SD'], k.unstable.map((u) => [esc(u.orderId), esc(u.scenarioId), u.scores.join(', '), u.sd]))}` : ''}`);
}

function sConsistency(k, report, thr) {
  const m = k.metrics;
  if (!k.byScenario) return section(k, '<p class="note">Needs at least two orders per scenario.</p>');
  return section(k, `
  <div class="stats">${stat('Median within-scenario SD', `${m.medianScenarioSd} pts`)}${stat('Worst scenario SD', `${m.worstScenarioSd} pts`, esc(k.byScenario[0].key))}${stat('Orders in the modal band', pct(m.meanModalBandShare), 'mean over scenarios')}${stat('Variance explained by scenario', pct(m.varianceExplainedByScenario))}</div>
  <h3>Scenario map</h3>
  <p class="note">Each row is one scenario: the line spans its lowest to highest score, the thicker bar its middle 50%, the dot its mean. The grey band is the range expected for its severity tier (KPI 6). Hover a row for details.</p>
  ${legend([{ name: 'Control scenario', cls: 's1' }, { name: 'Failure scenario', cls: 's2' }, { name: 'Expected range', cls: 'expect' }])}
  ${scenarioMap(report.scenarios, thr)}
  ${details('Table', table(['Scenario', 'Label', 'Orders', 'Mean', 'SD', 'Min', 'Max', 'IQR', 'Modal band share'], k.byScenario.map((s) => [`${esc(s.key)} ${esc(s.name)}`, esc(s.label.toLowerCase()), s.n, s.mean, s.sd, s.min, s.max, s.iqr, pct(s.modalBandShare, 0)])))}`);
}

function sDiscrimination(k) {
  const m = k.metrics;
  if (!k.roc) return section(k, '<p class="note">Needs both failure and control orders.</p>');
  return section(k, `
  <div class="two"><div>${rocChart(k.roc, m.auc)}</div>
  <div><div class="stats col">${stat('ROC AUC', num(m.auc, 3), 'chance that a random failure scores below a random control')}${stat('Mean score gap', `${m.gap} pts`, `controls ${m.controlMean}, failures ${m.failureMean}`)}${stat("Cohen's d", m.cohenD)}${stat('Matched-pair ordering', pct(m.matchedPairOrdering), `${m.matchedPairs} failure scenarios vs their paired control`)}</div></div></div>
  <h3>Matched pairs</h3><p class="note">Each failure scenario is paired with the control that shares its context (for example a cancellation handled badly vs handled well). P(ordered) is the chance one of its orders scores below one of the control's.</p>
  ${table(['Failure', 'Mean', 'Paired control', 'Mean', 'P(ordered)'], k.pairs.map((p) => [esc(p.failure), p.failureMean, esc(p.control), p.controlMean, `<span class="${p.pOrdered < 0.5 ? 'badtxt' : ''}">${pct(p.pOrdered, 0)}</span>`]))}`);
}

function sSeverity(k) {
  const m = k.metrics;
  if (!k.byTier) return section(k, '<p class="note">No expectations for these scenarios.</p>');
  const keys = [{ key: 'low', name: 'Below range (too harsh)', cls: 's3' }, { key: 'in', name: 'In range', cls: 's1' }, { key: 'high', name: 'Above range (too lenient)', cls: 's2' }];
  return section(k, `
  <div class="stats">${stat('In expected range', pct(m.inRangeRate))}${stat('Too lenient', m.tooLenient, 'orders above their range')}${stat('Too harsh', m.tooHarsh, 'orders below their range')}${stat('Mean distance outside', `${m.meanDistanceOutside} pts`)}${stat('Severity rank correlation', m.severityRankCorrelation, 'Spearman, higher = more severe scores lower')}</div>
  ${legend(keys)}
  ${stacked(k.byTier.map((t) => ({ label: `${t.label} ${t.range[0]}–${t.range[1]}`, parts: [{ key: 'low', value: t.tooLow }, { key: 'in', value: t.inRange }, { key: 'high', value: t.tooHigh }] })), keys, { title: 'Orders below, in and above the expected range per tier' })}
  ${details('Table', table(['Tier', 'Expected', 'Orders', 'In range', 'Too harsh', 'Too lenient', 'Mean score'], k.byTier.map((t) => [esc(t.label), `${t.range[0]}–${t.range[1]}`, t.n, pct(t.rate), t.tooLow, t.tooHigh, t.meanScore])))}
  ${k.judge ? `<h3>LLM judge</h3><div class="stats">${stat('Judged about right', pct(k.judge.aboutRight), `${k.judge.n} orders`)}${stat('Too lenient', pct(k.judge.tooLenient))}${stat('Too harsh', pct(k.judge.tooHarsh))}${stat("Inside the judge's range", pct(k.judge.withinJudgeRange))}</div>` : ''}`);
}

function sDetection(k) {
  const m = k.metrics;
  if (!k.byScenario) return section(k, '<p class="note">No failure orders in this run.</p>');
  return section(k, `
  <div class="stats">${stat('Root cause surfaced', pct(m.detectionRate), 'signal event with a negative impact, first trial')}${stat('Scenarios the extractor can represent', `${m.scenariosModelled} of ${m.scenarios}`)}${stat('Failures with any negative event', pct(m.failuresWithAnyNegativeEvent))}${stat('Orders with unexplained changes', pct(m.unexplainedChangeRate), 'OTHER_CHANGE events')}${stat('Control false alarms', pct(m.controlFalseAlarmRate))}</div>
  ${k.judge ? `<h3>LLM judge (RAGAS-style root-cause recall)</h3><div class="stats">${stat('Root-cause recall', pct(k.judge.recall), `${k.judge.n} orders`)}${stat('Identified', k.judge.identified)}${stat('Partial', k.judge.partial)}${stat('Missed', k.judge.missed)}</div>` : ''}
  <h3>Detection rate by failure scenario</h3><p class="note">Rows on a hatched track have no event type the extractor can emit for the fault (a coverage gap): they can only be detected after the extractor learns that fault.</p>
  ${hBars(k.byScenario.map((s) => ({ label: `${s.key} ${s.name}`, value: s.rate * 100, cls: 's2', band: !s.modelled, valText: s.modelled ? undefined : `${Math.round(s.rate * 100)}% · no event type`, tip: `${s.key} ${s.name}: ${s.detected} of ${s.n} detected${s.modelled ? ` (expects ${s.signals.join(' or ')})` : ` (no event type: ${s.gap || 'not modelled'})`}; any negative event in ${pct(s.anyNegative, 0)}` })), { max: 100, fmt: (v) => `${Math.round(v)}%`, labelW: 280, title: 'Detection rate by failure scenario' })}
  ${details('Table', table(['Scenario', 'Orders', 'Detected', 'Expected signal', 'Gap'], k.byScenario.map((s) => [`${esc(s.key)} ${esc(s.name)}`, s.n, pct(s.rate, 0), esc(s.signals.join(', ') || '—'), esc(s.gap || '')])))}`);
}

function sGrounding(k) {
  const m = k.metrics;
  return section(k, `
  <div class="stats">${stat('Evidence paths that resolve', pct(m.groundedRate, 2), `${num(m.evidencePaths, 0)} paths cited`)}${stat('Unresolved paths', m.unresolvedPaths)}${stat('Events with evidence', pct(m.eventsWithEvidence))}${stat('Trials with dropped paths', m.trialsWithDroppedPaths)}${stat('Model events rejected', m.rejectedModelEvents, 'additional events without valid evidence')}${stat('Events the model skipped', m.unscoredEvents)}${stat('Stated total overridden', m.arithmeticOverrides, 'model total ≠ sum of its impacts')}</div>
  ${k.judge ? `<h3>LLM judge (RAGAS-style faithfulness)</h3><div class="stats">${stat('Explanations with no unsupported claim', pct(k.judge.faithfulness), `${k.judge.n} orders`)}${stat('Unsupported claims', k.judge.claims)}</div>${k.judge.examples.length ? table(['Order', 'Example unsupported claim'], k.judge.examples.map((e) => [esc(e.orderId), esc(e.claim)])) : ''}` : '<p class="note">Turn on the LLM judge (any provider: <code>--judge &lt;provider&gt;</code> on the CLI) to grade explanation faithfulness against the ground-truth narrative.</p>'}`);
}

function sRobust(k) {
  const m = k.metrics;
  if (!k.byPerturbation) return section(k, '<p class="note">Run with <code>--perturb rename,shift,reid</code> to measure robustness.</p>');
  const names = { rename: 'Passenger names changed', shift: 'All dates shifted 17 days', reid: 'Order id and tickets renumbered' };
  return section(k, `
  <div class="stats">${stat('Mean |Δ|', `${m.meanAbsDelta} pts`)}${stat('Band flipped', pct(m.bandFlipRate))}${stat('Worst edit', esc(names[m.worstPerturbation] || m.worstPerturbation))}${m.noiseFloor != null ? stat('Noise floor', `${m.noiseFloor} pts`, 'expected from repeatability alone') : ''}</div>
  ${table(['Edit (should not change the score)', 'Orders', 'Changed', 'Mean |Δ|', 'Max |Δ|', 'Band flips'], k.byPerturbation.map((p) => [esc(names[p.key] || p.key), p.n, p.changed, p.meanAbsDelta, p.maxAbsDelta, pct(p.bandFlipRate)]))}`);
}

function sOps(k) {
  const m = k.metrics;
  const paid = m.costUsd > 0;
  return section(k, `
  <div class="stats">${stat('Calls', num(m.calls, 0))}${stat('Failed after retries', `${m.errors} (${pct(m.errorRate)})`)}${stat('Retried', m.retriedCalls)}${stat('Latency p50 / p95', `${num(m.latencyP50Ms / 1000, 2)} s / ${num(m.latencyP95Ms / 1000, 2)} s`)}${paid ? stat('Tokens per call', `${num(m.meanInputTokens, 0)} in / ${num(m.meanOutputTokens, 0)} out`) : ''}${stat('Spend', `$${num(m.costUsd + m.judgeCostUsd, 2)}`, paid ? `scoring $${num(m.costUsd, 2)}, judge $${num(m.judgeCostUsd, 2)}` : 'offline engine')}${paid ? stat('Cost per 1,000 orders', `$${num(m.costPer1000OrdersUsd, 2)}`, 'one scoring call each, list prices') : ''}${stat('Server-side fallbacks', pct(m.fallbackRate))}${stat('Calls with warnings', pct(m.warningRate))}</div>
  ${k.errorsSample?.length ? `<h3>Sample errors</h3><ul>${k.errorsSample.map((e) => `<li><code>${esc(e)}</code></li>`).join('')}</ul>` : ''}
  <p class="note">Models seen: ${esc((m.models || []).join(', ') || 'n/a')}.</p>`);
}

function sCustom(k) {
  const m = k.metrics;
  if (k.value == null) return section(k, '<p class="note">Custom KPIs are scored by the LLM judge. Turn the judge on for the run to measure this one.</p>');
  return section(k, `
  <p class="note">Defined by prompt. The judge scored every judged order from 0 (fails) to 1 (fully meets it).</p>
  <div class="stats">${stat('Mean score', num(m.meanScore, 2), `${m.judged} orders judged`)}${stat(`Orders scoring ${m.orderPassLine}+`, pct(m.ordersPassing))}${k.byLabel.map((b) => stat(`Mean, ${b.key.toLowerCase()}`, num(b.mean, 2), `${b.n} orders`)).join('')}</div>
  <h3>Lowest-scored orders</h3>${table(['Order', 'Scenario', 'Score', "Judge's reason"], k.worst.map((w) => [esc(w.orderId), esc(w.scenarioId || '—'), num(w.score, 2), esc(w.reason)]))}`);
}

function scenarioTable(report) {
  if (!report.scenarios.length) return '';
  return `<section id="scenarios"><h2>All scenarios</h2>
  ${table(['Scenario', 'Label', 'n', 'Mean', 'SD', 'Range', 'Expected', 'In range', 'Verdict right', 'Detected', 'Repeat SD', 'Drift Δ', 'Extractor gap'],
    report.scenarios.map((s) => [`<b>${esc(s.scenarioId)}</b> ${esc(s.name)}<div class="sub">${esc(s.category)}</div>`, esc(s.label.toLowerCase()), s.n, s.mean, s.sd, `${s.min}–${s.max}`, s.expected ? `${s.expected[0]}–${s.expected[1]}` : '—', s.inRange == null ? '—' : pct(s.inRange, 0), `<span class="${s.correct < 0.5 ? 'badtxt' : ''}">${pct(s.correct, 0)}</span>`, s.detected == null ? '—' : pct(s.detected, 0), s.repeatSd, s.drift == null ? '—' : signed(s.drift, 1), esc(s.gap || '')]), { cls: 'wide' })}</section>`;
}

function methodology(report) {
  const mt = report.meta;
  return `<section id="method"><h2>Method and assumptions</h2><ul class="method">
  <li><b>Ground truth.</b> Labels (FAILURE/CONTROL), scenario and category come from the dataset index only. The scorer never sees them: the harness deletes <code>orderSummary</code> (the narrative of what went wrong) from every order before scoring and never passes the file name. Only the optional LLM judge reads the narrative.</li>
  <li><b>Same code as the app.</b> Every score goes through <code>scoreOrder()</code> from <code>js/scorer.js</code>, with memory loaded read-only. The memory's "previous score" anchoring is off, so repeated trials are independent.</li>
  <li><b>Per-order score.</b> KPIs use the median over trials; repeatability uses every trial.</li>
  <li><b>Decision threshold.</b> A score below ${report.meta.threshold ?? 70} (Fair or Poor) is read as "the customer had a failed experience". Change it with <code>decisionThreshold</code> in <code>eval/config/expectations.json</code>.</li>
  <li><b>Expected ranges, signals and pairs are reviewer assumptions</b> in <code>eval/config/expectations.json</code>: a severity tier per scenario, the event types that show its root cause, and a no-fault control that shares its context. Edit them and re-run <code>report.mjs</code>; no re-scoring is needed.</li>
  <li><b>Drift</b> compares two runs order by order (PSI on fixed score bins); within-run drift compares trial means; temporal drift checks residuals against the month an order was created.</li>
  <li><b>Robustness</b> edits change nothing about the experience: names, dates (all shifted by the same amount) and identifiers. Free-text dates inside notes are not shifted.</li>
  <li><b>Costs</b> use list prices per million tokens and the usage each API call reports.</li>
  ${report.kpis.some((k) => k.custom) ? `<li><b>Custom KPIs</b> are defined by prompt and scored 0–1 by the LLM judge, one call per order for all of them: ${report.kpis.filter((k) => k.custom).map((k) => `<i>${esc(k.name)}</i> — “${esc(k.prompt)}”`).join('; ')}.</li>` : ''}
  </ul>
  <p class="note">Run ${esc(mt.name)} · engine ${esc(mt.engine)} · memory ${esc(mt.memory)} · ${mt.trials} trial(s) · sample ${esc(mt.sample)} of ${num(mt.datasetOrders, 0)} orders · seed ${mt.seed} · started ${esc(mt.startedAt)} · report generated ${esc(mt.generatedAt)}.</p></section>`;
}

const CSS = `
.viz-root{color-scheme:light;--surface:#fff;--plane:#f9f9f9;--ink:#191919;--ink2:#666;--grid:#e7e7e7;--axis:#c2c2c2;--border:rgba(11,11,11,.10);
--s1:#257de0;--s2:#f47230;--s3:#00b894;--neg:#ec4647;--pos:#257de0;--mid:#c2c2c2;--expect:rgba(102,102,102,.16);
--good:#0aac23;--warning:#fbb315;--serious:#f18a59;--critical:#dc3c3d;--goodtxt:#006c10;--badtxt:#b42324}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;--surface:#191919;--plane:#0b0b0b;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--border:rgba(255,255,255,.10);
--s1:#338ced;--s2:#e76624;--s3:#00a888;--neg:#eb6263;--pos:#338ced;--mid:#474747;--expect:rgba(239,239,239,.14);--goodtxt:#53c556;--badtxt:#eb6263}}
:root[data-theme="dark"] .viz-root{color-scheme:dark;--surface:#191919;--plane:#0b0b0b;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--border:rgba(255,255,255,.10);
--s1:#338ced;--s2:#e76624;--s3:#00a888;--neg:#eb6263;--pos:#338ced;--mid:#474747;--expect:rgba(239,239,239,.14);--goodtxt:#53c556;--badtxt:#eb6263}
*{box-sizing:border-box}body{margin:0;background:var(--plane)}
.viz-root{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--plane);line-height:1.45;font-size:14px}
.wrap{max-width:1120px;margin:0 auto;padding:28px 20px 60px}
header h1{font-size:24px;margin:0 0 4px}header .meta{color:var(--ink2);font-size:13px}
.themebtn{float:right;background:var(--surface);color:var(--ink);border:1px solid var(--border);border-radius:8px;padding:6px 10px;font:inherit;cursor:pointer}
h2{font-size:18px;margin:0 0 4px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}h3{font-size:14px;margin:18px 0 6px}
section{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:20px 22px;margin-top:18px}
.q{color:var(--ink2);margin:0 0 12px}.note{color:var(--ink2);font-size:13px}.callout{border-left:3px solid var(--axis);padding-left:10px}
.kn{display:inline-grid;place-items:center;min-width:22px;height:22px;border-radius:11px;background:var(--plane);border:1px solid var(--border);font-size:12px;font-weight:600;color:var(--ink2)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px;margin-top:18px}
.card{display:block;text-decoration:none;color:inherit;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:12px 14px}
.card:hover{border-color:var(--axis)}.card.main{border-width:2px}
.ch{display:flex;gap:8px;align-items:center;font-weight:600;font-size:13px}.tag{margin-left:auto;font-size:11px;font-weight:600;color:var(--ink2);border:1px solid var(--border);border-radius:6px;padding:0 5px}
.kv{font-size:26px;font-weight:600;margin-top:8px}.kl{color:var(--ink2);font-size:12px;min-height:32px}
.kf{display:flex;justify-content:space-between;align-items:center;margin-top:6px;gap:6px}.th{color:var(--ink2);font-size:11px}
.pill{display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;padding:1px 8px 1px 2px;border-radius:10px;border:1px solid var(--border);color:var(--ink);background:var(--surface)}
.pi{display:inline-grid;place-items:center;width:16px;height:16px;border-radius:8px;font-size:11px;color:#fff}
.pass .pi{background:var(--good)}.warn .pi{background:var(--warning);color:#0b0b0b}.fail .pi{background:var(--critical)}.not_measured .pi{background:var(--axis)}
.findings{list-style:none;padding:0;margin:0}.findings li{display:grid;grid-template-columns:auto 1fr;align-items:start;gap:4px 10px;padding:10px 0;border-top:1px solid var(--grid)}.findings li:first-child{border-top:0}
.findings b{display:block}.findings p{margin:2px 0 0;color:var(--ink2)}
.findings .do{color:var(--ink)}.findings .do b{display:inline}.findings details{margin-top:4px;font-size:12.5px;color:var(--ink2)}.findings details summary{cursor:pointer;color:var(--ink2)}
section.summary{border-width:2px}
.summary .verdict{display:flex;align-items:center;gap:10px;font-size:18px;font-weight:650;margin:0 0 6px}
.summary .lead{margin:0 0 12px;font-size:15px}
.summary .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px 20px}
.summary h3{font-size:13px;margin:0 0 4px;color:var(--ink2);text-transform:uppercase;letter-spacing:.04em}
.summary ul,.summary ol{margin:0;padding-left:18px}.summary li{margin:3px 0}
details.terms{margin-top:12px;font-size:13px;color:var(--ink2)}details.terms summary{cursor:pointer}details.terms dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;margin:8px 0 0}details.terms dt{font-weight:600;color:var(--ink)}details.terms dd{margin:0}
.stats{display:flex;flex-wrap:wrap;gap:10px;margin:8px 0 6px}.stats.col{flex-direction:column}
.stat{background:var(--plane);border-radius:10px;padding:8px 12px;min-width:130px}.sl{font-size:12px;color:var(--ink2)}.sv{font-size:18px;font-weight:600}.ss{font-size:11px;color:var(--ink2)}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:18px;align-items:start}
svg.chart{max-width:100%;height:auto;display:block;overflow:visible}svg.roc{max-width:340px}
svg text{fill:var(--ink2);font-size:11px;font-family:inherit}svg .lab{fill:var(--ink);font-size:11.5px}svg .val{fill:var(--ink);font-size:11px;font-variant-numeric:tabular-nums}
svg .grid{stroke:var(--grid);stroke-width:1}svg .axis{stroke:var(--axis);stroke-width:1}
svg .ref{stroke:var(--ink2);stroke-width:1.5;stroke-dasharray:6 4;fill:none}svg .reflab{fill:var(--ink2);font-size:11px}
svg .s1,.sw.s1{fill:var(--s1);background:var(--s1)}svg .s2,.sw.s2{fill:var(--s2);background:var(--s2)}svg .s3,.sw.s3{fill:var(--s3);background:var(--s3)}
svg .neg{fill:var(--neg)}svg .pos{fill:var(--pos)}svg .mid{fill:var(--mid)}svg .expect,.sw.expect{fill:var(--expect);background:var(--expect)}
svg .gapband{fill:url(#hatch);opacity:.55}
svg .whisk{stroke-width:2;stroke-linecap:round}svg .whisk.s1{stroke:var(--s1)}svg .whisk.s2{stroke:var(--s2)}
svg .dot{stroke:var(--surface);stroke-width:2}
svg .line1{fill:none;stroke:var(--s1);stroke-width:2;stroke-linejoin:round;stroke-linecap:round}svg .wash1{fill:var(--s1);opacity:.1}
svg .hit,svg .hitdot{fill:transparent}svg .row:hover .hit{fill:var(--grid);opacity:.5}
svg .inlab{fill:#fff;font-size:11px;font-weight:600}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--ink2);margin:4px 0 6px}.sw{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px;vertical-align:-1px}
table{border-collapse:collapse;width:100%;font-size:12.5px;margin:6px 0}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--grid);vertical-align:top}
th{color:var(--ink2);font-weight:600}td{font-variant-numeric:tabular-nums;white-space:nowrap}table.wide td:first-child,table.wide td:last-child{white-space:normal}table.wide td:first-child{min-width:230px}.sub{color:var(--ink2);font-size:11px}
table.cm td{font-size:20px;font-weight:600;text-align:center}table.cm small{display:block;font-size:11px;font-weight:400;color:var(--ink2)}
td.good{color:var(--goodtxt)}td.bad{color:var(--badtxt)}.badtxt{color:var(--badtxt);font-weight:600}
details.tv{margin:4px 0 10px}details.tv summary{cursor:pointer;color:var(--ink2);font-size:12px}
.tip{position:fixed;z-index:9;max-width:360px;background:var(--surface);color:var(--ink);border:1px solid var(--border);box-shadow:0 4px 18px rgba(0,0,0,.16);border-radius:8px;padding:7px 10px;font-size:12px;pointer-events:none;display:none}
code{font-size:12px;background:var(--plane);padding:1px 4px;border-radius:4px}ul.method li{margin:4px 0}
nav.toc{margin-top:14px;font-size:12.5px;display:flex;flex-wrap:wrap;gap:6px 14px}nav.toc a{color:var(--ink2)}
@media print{.themebtn,details.tv summary{display:none}details.tv{display:block}section{break-inside:avoid}}
@media (forced-colors:active){svg .s1,svg .s2,svg .s3{fill:CanvasText}}
`;

const SCRIPT = `
const tip=document.querySelector('.tip');
document.addEventListener('mousemove',e=>{const t=e.target.closest&&e.target.closest('[data-tip]');if(!t){tip.style.display='none';return}
tip.textContent=t.getAttribute('data-tip');tip.style.display='block';const w=tip.offsetWidth,h=tip.offsetHeight;
tip.style.left=Math.max(8,Math.min(e.clientX+14,innerWidth-w-8))+'px';tip.style.top=(e.clientY+h+24>innerHeight?e.clientY-h-12:e.clientY+16)+'px'});
document.addEventListener('mouseleave',()=>tip.style.display='none');
const btn=document.querySelector('.themebtn');btn&&btn.addEventListener('click',()=>{const r=document.documentElement;const dark=r.dataset.theme?r.dataset.theme==='dark':matchMedia('(prefers-color-scheme: dark)').matches;r.dataset.theme=dark?'light':'dark'});
`;

/** Plain-language summary for business readers, plus a short glossary. */
function summaryBox(report, thr) {
  const sm = report.summary;
  if (!sm) return '';
  const list = (xs, tag = 'ul') => (xs.length ? `<${tag}>${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</${tag}>` : '<p class="note">None.</p>');
  return `<section id="summary" class="summary" aria-label="Summary">
<p class="verdict">${pill(sm.status)}<span>${esc(sm.verdict)}</span></p>
<p class="lead">${esc(sm.headline)}</p>
<div class="cols">
<div><h3>Needs attention</h3>${list(sm.attention)}</div>
<div><h3>Recommended next steps</h3>${list(sm.next, 'ol')}</div>
<div><h3>Working well</h3>${list(sm.working)}</div>
</div>
<details class="terms"><summary>Terms used in this report</summary><dl>
<dt>Score</dt><dd>0 to 100 for each order. Every order starts at 80; problems take points off and good recovery adds them back. Ratings: Excellent 85+, Good 70–84, Fair 50–69, Poor under 50.</dd>
<dt>Bad experience</dt><dd>An order scoring under ${thr}. These are the customers the score would flag for follow-up.</dd>
<dt>Orders that went wrong</dt><dd>Test orders known to contain a problem for the customer (labelled FAILURE in the test data).</dd>
<dt>Orders that went well</dt><dd>Test orders with no fault, including disruptions the airline handled correctly (labelled CONTROL).</dd>
<dt>Kind of problem</dt><dd>A scenario: a type of fault, such as a double charge or a missed connection. The test data has several orders of each kind.</dd>
<dt>Baseline</dt><dd>An earlier run the scores are compared with, to see whether a change (model, prompt or memory) moved them.</dd>
<dt>Pass / Warn / Fail</dt><dd>Whether a measure meets its target (Pass), is close (Warn) or misses it (Fail). Targets can be changed in the test strategy.</dd>
</dl></details>
</section>`;
}

export function renderHtml(report) {
  const mt = report.meta;
  const thr = mt.threshold ?? 70;
  const K = Object.fromEntries(report.kpis.map((k) => [k.id, k]));
  const counts = report.kpis.reduce((o, k) => ({ ...o, [k.status]: (o[k.status] || 0) + 1 }), {});
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Order experience score — evaluation report (${esc(mt.name)})</title><style>${CSS}</style></head>
<body class="viz-root"><svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--expect)"/><line x1="0" y1="0" x2="0" y2="6" stroke="var(--ink2)" stroke-width="1.5"/></pattern></defs></svg>
<div class="wrap">
<header><button class="themebtn" type="button">Light / dark</button>
<h1>Order experience score — evaluation report</h1>
<div class="meta">${esc(mt.name)} · ${esc(mt.engine)} · memory ${esc(mt.memory)} · ${num(mt.orders, 0)} orders (${num(mt.failures, 0)} failure, ${num(mt.controls, 0)} control${mt.orders - mt.failures - mt.controls ? `, ${num(mt.orders - mt.failures - mt.controls, 0)} unlabelled` : ''}, ${mt.scenarios} scenarios) · ${mt.trials} trial(s) per order${mt.judge ? ` · judge ${esc(mt.judgeProvider ? `${mt.judgeProvider}/` : '')}${esc(mt.judge)}` : ''}${mt.golden ? ` · golden set ${esc(mt.golden.name)} (${mt.golden.cases} orders)` : ''}${mt.baseline ? ` · compared with run ${esc(mt.baseline.name)}` : ''}</div>
<div class="meta">${counts.pass || 0} pass · ${counts.warn || 0} warn · ${counts.fail || 0} fail · ${counts.not_measured || 0} not measured</div>
<nav class="toc"><a href="#summary">Summary</a><a href="#findings">Findings</a>${report.kpis.map((k) => `<a href="#kpi-${esc(k.id)}">${k.n}. ${esc(k.name)}</a>`).join('')}<a href="#scenarios">All scenarios</a><a href="#method">Method</a></nav>
</header>
${summaryBox(report, thr)}
${scorecard(report.kpis)}
<section id="findings"><h2>Findings</h2><ul class="findings">${report.findings.length ? '' : '<li><span></span><div><p>No findings.</p></div></li>'}${report.findings.map((f) => `<li>${pill(f.kind || 'not_measured')}<div><b>${esc(f.title)}</b><p>${esc(f.text)}</p>${f.action ? `<p class="do"><b>What to do:</b> ${esc(f.action)}</p>` : ''}${f.detail ? `<details><summary>Technical detail</summary>${esc(f.detail)}</details>` : ''}</div></li>`).join('')}</ul></section>
${K.golden ? sGolden(K.golden) : ''}
${K.accuracy ? sAccuracy(K.accuracy, report, thr) : ''}
${K.drift ? sDrift(K.drift, report) : ''}
${K.repeatability ? sRepeat(K.repeatability, report) : ''}
${K.consistency ? sConsistency(K.consistency, report, thr) : ''}
${K.discrimination ? sDiscrimination(K.discrimination) : ''}
${K.severity ? sSeverity(K.severity) : ''}
${K.detection ? sDetection(K.detection) : ''}
${K.grounding ? sGrounding(K.grounding) : ''}
${K.robustness ? sRobust(K.robustness) : ''}
${K.operations ? sOps(K.operations) : ''}
${report.kpis.filter((k) => k.custom).map(sCustom).join('')}
${scenarioTable(report)}
${methodology(report)}
</div><div class="tip" role="status"></div><script>${SCRIPT}</script></body></html>`;
}

/** Markdown summary for pull requests and chat. */
export function renderMarkdown(report) {
  const mt = report.meta;
  const lines = [`# Order experience score — evaluation (${mt.name || "unnamed run"})`, '', `${mt.engine} · memory ${mt.memory ?? "not recorded"} · ${mt.orders} orders · ${mt.trials} trial(s)${mt.baseline ? ` · baseline ${mt.baseline.name}` : ''}`, '', '| # | KPI | Result | Status |', '|---|---|---|---|'];
  const cell = (x) => String(x).replace(/\|/g, '\\|');
  for (const k of report.kpis) lines.push(`| ${k.n} | ${k.name}${k.main ? ' (main)' : ''} | ${cell(`${k.display} — ${k.label}`)} | ${STATUS[k.status].text} |`);
  const sm = report.summary;
  if (sm) {
    lines.splice(4, 0, `**${sm.verdict}.** ${sm.headline}`, '');
    if (sm.next.length) lines.splice(6, 0, '**Recommended next steps**', '', ...sm.next.map((x, i) => `${i + 1}. ${x}`), '');
  }
  const G = report.kpis.find((k) => k.id === 'golden' && k.value != null);
  if (G) {
    lines.push('', `## Golden set${mt.golden ? `: ${mt.golden.name}` : ''}`, '', '| Case | Scenario | Agreed | Scored | Difference | Result |', '|---|---|---|---|---|---|');
    for (const c of G.cases) lines.push(`| ${cell(c.caseId)} | ${cell(c.scenarioId || '—')} | ${c.expected} ±${c.tolerance} | ${c.scored ? c.actual : '—'} | ${c.scored ? `${c.error > 0 ? '+' : ''}${c.error}` : '—'} | ${!c.scored ? 'not scored' : c.within ? 'within' : c.error > 0 ? 'too high' : 'too low'} |`);
  }
  lines.push('', '## Findings', '');
  for (const f of report.findings) lines.push(`- **${STATUS[f.kind || 'not_measured'].text}: ${f.title}.** ${f.text}${f.action ? ` *What to do:* ${f.action}` : ''}`);
  return lines.join('\n') + '\n';
}
