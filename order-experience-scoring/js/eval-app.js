// Evaluation page: upload labelled order histories, set the test strategy and KPI definitions,
// run the scorer (offline or a live model) in this browser and view the KPI report.
// Everything runs client-side; the API key goes only to the provider the user chose.

import { zipDirectory, parseCsv, normaliseIndex, sampleRows, stripLeakage } from '../eval/lib/dataset-core.mjs';
import { makeEngine, estimateRun, PRICING } from '../eval/lib/engines.mjs';
import { runEval, runSpend } from '../eval/lib/runner.mjs';
import { computeReport, KPI_DEFS } from '../eval/lib/kpis.mjs';
import { renderHtml } from '../eval/lib/report-html.mjs';
import { DEFAULT_JUDGE_SYSTEM } from '../eval/lib/judge.mjs';
import { parseGolden, buildGolden, goldenTemplate, DEFAULT_TOLERANCE } from '../eval/lib/golden.mjs';
import { isChangeLog, convertChangeLog, convertGoldenSet } from '../eval/lib/changelog-convert.mjs';
import { bandFor, orderFormatProblem } from './util.js';
import { extractTimeline } from './extractor.js';
import { scoreHeuristic } from './heuristic.js';
import { callModel, scoringSystemPrompt, scoringUserMessage, SCORE_TOOL, PROVIDERS, listModels, endpointProblem, effortFor, CLAUDE_MODELS } from './llm.js';
import { modelPicker } from './model-picker.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (x) => (x < 0.01 && x > 0 ? '<$0.01' : `$${x.toFixed(2)}`);
const base = (p) => String(p).split('/').pop();
const td = new TextDecoder();
const DEFAULT_PROMPT = scoringSystemPrompt(80);
const STRAT_KEY = 'oes.evalStrategy';
const FRACTION = new Set(['withinToleranceRate', 'balancedAccuracy', 'inRangeRate', 'detectionRate', 'groundedRate', 'errorRate']);
const UNITS = { meanAbsError: 'pts', meanAbsDelta: 'pts', meanSd: 'pts', medianScenarioSd: 'pts', auc: 'AUC', meanScore: '0–1' };
const SECS_PER_CALL = { low: 8, medium: 15, high: 25, xhigh: 40, max: 60 };

const S = {
  defaults: null,       // eval/config/expectations.json
  strategy: null,       // the editable test strategy (persisted, never holds the key)
  dataset: null,        // { name, rows, load, hasIndex, notes[] }
  memory: [], memoryLabel: 'none', uploadedMemory: null,
  lastRun: null, lastReport: null, lastHtml: '',
  baselineUpload: null, cancel: false, running: false,
  tokenProbe: { key: '', tokens: null },
};

function toast(msg, ms = 3400) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

// ------------------------------------------------------------------ strategy (persisted)

function defaultStrategy() {
  return {
    engine: 'offline', model: 'claude-opus-5-5', effort: 'high', memory: 'none',
    trials: 3, sampleMode: 'all', sampleN: 3, perturb: ['rename', 'shift', 'reid'],
    judge: false, judgeModel: '', judgeEngine: 'same', judgeBaseUrl: '', judgeAuthHeader: '', judgeAuthPrefix: '', baseUrl: '', authHeader: '', authPrefix: '', concurrency: 4, budget: '', baseline: '', runName: '', seed: 7,
    scoringPrompt: null, judgePrompt: null,
    expectations: JSON.parse(JSON.stringify(S.defaults)),
  };
}
function loadStrategy() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STRAT_KEY) || 'null'); } catch { /* ignore */ }
  const d = defaultStrategy();
  if (!saved) return d;
  const exp = { ...d.expectations, ...(saved.expectations || {}) };
  exp.thresholds = { ...d.expectations.thresholds, ...(saved.expectations?.thresholds || {}) };
  exp.scenarios = mergeScenarios(d.expectations.scenarios || {}, saved.expectations?.scenarios);
  return { ...d, ...saved, expectations: exp };
}
/**
 * A saved strategy keeps the scenarios the team edited, but must not freeze the app's defaults: a
 * saved scenario that is only an older copy of the default (same tier, no signal the default lacks)
 * follows the current default, so new detection rules reach the report.
 */
function mergeScenarios(defaults, saved) {
  if (!saved) return JSON.parse(JSON.stringify(defaults));
  const out = { ...saved };
  for (const [id, def] of Object.entries(defaults)) {
    const s = saved[id];
    const olderCopy = s && s.tier === def.tier && (s.signals || []).every((x) => (def.signals || []).includes(x)) && (s.pairedControl ?? null) === (def.pairedControl ?? null);
    if (!s || olderCopy) out[id] = JSON.parse(JSON.stringify(def));
  }
  return out;
}
function saveStrategy() { localStorage.setItem(STRAT_KEY, JSON.stringify(S.strategy)); }

// ------------------------------------------------------------------ dataset loading

async function inflateRaw(u8) {
  const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function indexRows(csvText, available) {
  const rows = normaliseIndex(parseCsv(csvText));
  const kept = rows.filter((r) => r.file && available.has(base(r.file)));
  return { rows: kept, missing: rows.length - kept.length };
}

async function loadZip(file) {
  const zip = zipDirectory(new Uint8Array(await file.arrayBuffer()), inflateRaw);
  const byBase = new Map(zip.names.filter((n) => /\.json$/i.test(n)).map((n) => [base(n), n]));
  const csvName = zip.names.find((n) => /order_index\.csv$/i.test(n)) || zip.names.find((n) => /\.csv$/i.test(n));
  const load = async (row) => JSON.parse(td.decode(await zip.read(byBase.get(base(row.file)))));
  const notes = [];
  let rows, hasIndex = false;
  if (csvName) {
    const r = indexRows(td.decode(await zip.read(csvName)), new Set(byBase.keys()));
    rows = r.rows; hasIndex = true;
    if (r.missing) notes.push(`${r.missing} index rows have no matching JSON file in the zip and were skipped.`);
  } else {
    rows = [...byBase.keys()].filter((n) => n !== 'index.json').map((n) => ({ file: n, orderId: n.replace(/\.json$/i, ''), label: 'UNLABELED', scenarioId: '' }));
    notes.push('No index CSV in the zip, so the orders are unlabelled.');
  }
  return { name: file.name, rows, load, hasIndex, notes };
}

/** A golden set (JSON with a "cases" list) plus any order files its cases refer to. */
function goldenDataset(doc, fileName, orderFiles = new Map()) {
  const g = parseGolden(doc, { files: orderFiles, threshold: S.strategy?.expectations?.decisionThreshold ?? 70, fileName });
  if (!g.rows.length) throw new Error(`${fileName}: no usable cases. ${g.errors.slice(0, 3).join(' ')}${g.errors.length > 3 ? ` (and ${g.errors.length - 3} more)` : ''}${g.formatHelp ? ` ${g.formatHelp}` : ''}`);
  const notes = g.notes.filter((n) => !g.warnings.includes(n));
  if (g.errors.length) notes.push(`${g.errors.length} case(s) were skipped: ${g.errors.slice(0, 4).join(' ')}${g.errors.length > 4 ? ' …' : ''}${g.formatHelp ? ` ${g.formatHelp}` : ''}`);
  return { name: g.name, rows: g.rows, load: async (r) => g.orders.get(r.file), hasIndex: true, golden: { name: g.name, description: g.description, tolerance: g.tolerance, file: fileName, outdatedConversions: g.outdatedConversions }, notes, warnings: g.warnings };
}
const looksGolden = (doc) => (Array.isArray(doc?.cases) || (Array.isArray(doc) && doc.length && doc.every((c) => c && typeof c === 'object' && ('expectedScore' in c || 'expected' in c))));

async function loadGoldenFiles(files) {
  const parsed = [];
  for (const f of files.filter((x) => /\.json$/i.test(x.name))) {
    try { parsed.push({ f, doc: JSON.parse(await f.text()) }); } catch { throw new Error(`${f.name} is not valid JSON.`); }
  }
  const gold = parsed.find((p) => looksGolden(p.doc));
  if (!gold) throw new Error('None of these files is a golden set: it needs a "cases" list, each case with an "expectedScore" and the "order". Download the template to see the format.');
  const orderFiles = new Map(parsed.filter((p) => p !== gold).map((p) => [p.f.name, p.doc]));
  // orders kept as a flat change log cannot be scored; offer to convert them to versioned histories
  const cases = Array.isArray(gold.doc) ? gold.doc : gold.doc.cases;
  const flat = cases.filter((c) => isChangeLog(c?.order || c?.history)).length + [...orderFiles.values()].filter(isChangeLog).length;
  if (flat) {
    const e = new Error(`${flat} of the orders in ${gold.f.name} are flat change logs (changeGroup entries with changeGroupId and changes[]). The scorer reads versioned order histories, so these orders would give it no events and all score the 80 baseline.`);
    e.convert = () => {
      const r = convertGoldenSet(gold.doc);
      const files = new Map([...orderFiles].map(([k, v]) => [k, isChangeLog(v) ? convertChangeLog(v) : v]));
      const ds = goldenDataset(r.doc, gold.f.name, files);
      ds.notes.unshift(`${flat} order(s) were converted from a flat change log to versioned order histories${r.failed.length ? ` (${r.failed.length} could not be: ${r.failed.slice(0, 2).join(' ')})` : ''}. The conversion is mechanical and never reads the scenario, agreed score or notes: changes become the fields and records the scorer reads (payments, tickets, partner messages, servicing cases and the like). Use "Download as golden set" to keep or review the converted orders.`);
      return ds;
    };
    throw e;
  }
  return goldenDataset(gold.doc, gold.f.name, orderFiles);
}

async function loadFiles(files, name) {
  const jsons = files.filter((f) => /\.json$/i.test(f.name));
  const csvs = files.filter((f) => /\.csv$/i.test(f.name));
  const zips = files.filter((f) => /\.zip$/i.test(f.name));
  if (zips.length && !jsons.length) return loadZip(zips[0]);
  const byBase = new Map(jsons.map((f) => [f.name, f]));
  const load = async (row) => JSON.parse(await byBase.get(base(row.file)).text());
  const notes = [];
  const csv = csvs.find((f) => /order_index/i.test(f.name)) || csvs[0];
  if (csv) {
    const r = indexRows(await csv.text(), new Set(byBase.keys()));
    if (r.missing) notes.push(`${r.missing} index rows have no matching JSON file and were skipped.`);
    return { name: `${name} + ${csv.name}`, rows: r.rows, load, hasIndex: true, notes };
  }
  const rows = [];
  if (jsons.length <= 50) {
    for (const f of jsons) {
      try { if (looksGolden(JSON.parse(await f.text()))) return loadGoldenFiles(files); } catch { /* reported below */ }
    }
  }
  for (const f of jsons) {
    try {
      const h = JSON.parse(await f.text());
      const problem = orderFormatProblem(h);
      if (problem) { notes.push(`${f.name} was skipped: ${problem}`); continue; }
      rows.push({ file: f.name, orderId: h.orderId || f.name.replace(/\.json$/i, ''), label: 'UNLABELED', scenarioId: '' });
    } catch { notes.push(`${f.name} is not valid JSON and was skipped.`); }
  }
  notes.push('No index CSV, so the orders are unlabelled. Label them below or add an index CSV for accuracy KPIs.');
  return { name, rows, load, hasIndex: false, notes };
}

async function loadSamples() {
  const idx = await (await fetch('samples/index.json')).json();
  const cache = new Map();
  for (const s of idx.samples) cache.set(s.file, await (await fetch(`samples/${s.file}`)).json());
  const rows = idx.samples.map((s) => ({ file: s.file, orderId: cache.get(s.file).orderId, label: 'UNLABELED', scenarioId: '', scenarioName: s.title }));
  return { name: 'the 5 sample orders', rows, load: async (r) => cache.get(r.file), hasIndex: false, notes: ['Sample orders have no labels. Label them below to see accuracy, or run as they are for repeatability, robustness, grounding and custom KPIs.'] };
}

async function setDataset(promise) {
  $('#dataSummary').innerHTML = '<p class="muted"><span class="spinner dark"></span> Reading…</p>';
  try {
    S.dataset = await promise;
    if (!S.dataset.rows.length) throw new Error('No order histories found.');
    S.tokenProbe.tokens = null;
    renderDataset();
    updatePlan();
  } catch (e) {
    S.dataset = null;
    $('#dataSummary').innerHTML = `<p class="err">${esc(e.message)}</p>${e.convert ? '<p><button type="button" class="btn" id="convertChangeLog">Convert to versioned histories and load</button></p>' : ''}`;
    if (e.convert) $('#convertChangeLog').addEventListener('click', () => setDataset(Promise.resolve().then(e.convert)));
    $('#labelTable').innerHTML = '';
    $('#goldenTools').innerHTML = '';
    updatePlan();
  }
}

function renderDataset({ summaryOnly = false } = {}) {
  const d = S.dataset;
  const count = (l) => d.rows.filter((r) => r.label === l).length;
  const scen = new Set(d.rows.map((r) => r.scenarioId).filter(Boolean)).size;
  $('#dataSummary').innerHTML = `<div class="summary">
    <div class="tile"><b>${d.rows.length.toLocaleString()}</b><span>orders · ${esc(d.name)}</span></div>
    <div class="tile"><b>${count('FAILURE')}</b><span>failure</span></div>
    <div class="tile"><b>${count('CONTROL')}</b><span>control</span></div>
    <div class="tile"><b>${count('UNLABELED')}</b><span>unlabelled</span></div>
    <div class="tile"><b>${scen}</b><span>scenarios</span></div>
    <div class="tile"><b>${d.rows.filter((r) => Number.isFinite(r.expectedScore)).length}</b><span>with an agreed score</span></div></div>
    ${d.golden ? `<div class="notice info"><b>Golden set: ${esc(d.golden.name)}.</b> ${d.golden.description ? `${esc(d.golden.description)} ` : ''}Each order is scored and checked against its agreed score (default tolerance ±${d.golden.tolerance} points). The agreed scores are never shown to the scorer.</div>` : ''}
    ${(d.warnings || []).map((n) => `<div class="notice bad"><b>Check this file first.</b> ${esc(n)}</div>`).join('')}
    ${d.notes.map((n) => `<div class="notice">${esc(n)}</div>`).join('')}
    ${d.hasIndex ? `<div class="notice info">${d.golden ? 'Labels and agreed scores come from the golden set only.' : 'Labels come from the index only.'} Before scoring, the harness removes <code>orderSummary</code> (the narrative of what went wrong) from each order, and the scorer never sees file names. Only the optional LLM judge reads the narrative.</div>` : ''}`;
  if (summaryOnly) return;
  const tol = goldenTolerance();
  if (d.rows.length <= 200) {
    $('#labelTable').innerHTML = `<h3 class="sub">Labels and agreed scores <span class="muted">(the agreed score makes an order part of the golden set; leave it empty to skip the check)</span></h3>
      <table class="labels"><thead><tr><th>Order</th><th>Label</th><th>Scenario id <span class="muted">(orders with the same id are compared)</span></th><th>Agreed score <span class="muted">(0–100)</span></th><th>± points</th></tr></thead><tbody>
      ${d.rows.map((r, i) => `<tr><td>${esc(r.orderId)}<div class="muted">${esc(r.scenarioName || r.file)}</div>${r.goldenNotes ? `<div class="muted">${esc(r.goldenNotes)}</div>` : ''}</td>
        <td><select data-i="${i}" data-f="label"><option value="UNLABELED">Unlabelled</option><option value="FAILURE" ${r.label === 'FAILURE' ? 'selected' : ''}>Failure</option><option value="CONTROL" ${r.label === 'CONTROL' ? 'selected' : ''}>Control (no fault)</option></select></td>
        <td><input type="text" data-i="${i}" data-f="scenarioId" value="${esc(r.scenarioId)}" placeholder="e.g. B1"/></td>
        <td><input class="num" type="number" min="0" max="100" step="any" data-i="${i}" data-f="expectedScore" value="${Number.isFinite(r.expectedScore) ? r.expectedScore : ''}" aria-label="Agreed score for ${esc(r.orderId)}"/>${Number.isFinite(r.expectedScore) ? `<div class="muted">${bandFor(Math.round(r.expectedScore))}</div>` : ''}</td>
        <td><input class="num" type="number" min="0" step="any" data-i="${i}" data-f="tolerance" value="${Number.isFinite(r.tolerance) ? r.tolerance : ''}" placeholder="${tol}" aria-label="Tolerance for ${esc(r.orderId)}"/></td></tr>`).join('')}
      </tbody></table>`;
  } else $('#labelTable').innerHTML = '';
  renderGoldenTools();
}

const goldenTolerance = () => S.dataset?.golden?.tolerance ?? S.dataset?.goldenTolerance ?? DEFAULT_TOLERANCE;
function renderGoldenTools() {
  const d = S.dataset;
  if (!d) { $('#goldenTools').innerHTML = ''; return; }
  const n = d.rows.filter((r) => Number.isFinite(r.expectedScore)).length;
  const canFill = S.lastRun?.orders?.some((o) => d.rows.some((r) => r.orderId === o.orderId));
  $('#goldenTools').innerHTML = `<div class="golden-tools">
    <label>Default tolerance ± <input type="number" id="goldenTol" min="0" step="any" value="${goldenTolerance()}"/> points</label>
    ${canFill ? '<button class="btn ghost small" id="fillFromRun" type="button">Fill empty agreed scores from the last run</button>' : ''}
    <button class="btn ghost small" id="downloadGolden" type="button">Download as golden set${n ? ` (${n} with agreed scores)` : ''}</button></div>`;
}
$('#goldenTools').addEventListener('change', (e) => {
  if (e.target.id !== 'goldenTol') return;
  const v = Number(e.target.value);
  if (!Number.isFinite(v) || v < 0) return;
  const old = goldenTolerance();
  for (const r of S.dataset.rows) if (!Number.isFinite(r.tolerance) || r.tolerance === old) { if (Number.isFinite(r.expectedScore)) r.tolerance = v; }
  if (S.dataset.golden) S.dataset.golden.tolerance = v; else S.dataset.goldenTolerance = v;
  renderDataset();
});
$('#goldenTools').addEventListener('click', async (e) => {
  const d = S.dataset;
  if (e.target.id === 'fillFromRun') {
    const scores = new Map(S.lastRun.orders.map((o) => { const s = o.trials.filter((t) => t && !t.error).map((t) => t.score).sort((a, b) => a - b); return [o.orderId, s.length ? s[Math.floor((s.length - 1) / 2)] : null]; }));
    let k = 0;
    for (const r of d.rows) if (!Number.isFinite(r.expectedScore) && scores.get(r.orderId) != null) { r.expectedScore = scores.get(r.orderId); r.tolerance = goldenTolerance(); k++; }
    renderDataset(); updatePlan();
    toast(k ? `Filled ${k} agreed scores from the last run. Review them: they are what the scorer gave, not what the team agreed.` : 'Every order already has an agreed score.', 6000);
  }
  if (e.target.id === 'downloadGolden') {
    e.target.disabled = true;
    try {
      const doc = await buildGolden(d.rows, d.load, { name: d.golden?.name || `Golden set from ${d.name}`, description: d.golden?.description || '', tolerance: goldenTolerance() });
      download(`${(d.golden?.name || 'golden-set').replace(/[^\w.-]+/g, '-').toLowerCase()}.json`, JSON.stringify(doc, null, 1), 'application/json');
    } catch (err) { toast(`Could not build the golden set: ${err.message}`, 6000); }
    e.target.disabled = false;
  }
});

$('#labelTable').addEventListener('change', (e) => {
  const el = e.target.closest('[data-i]');
  if (!el) return;
  const row = S.dataset.rows[Number(el.dataset.i)];
  const f = el.dataset.f;
  if (f === 'expectedScore' || f === 'tolerance') {
    const v = el.value.trim() === '' ? NaN : Number(el.value);
    if (f === 'expectedScore') {
      if (Number.isFinite(v) && (v < 0 || v > 100)) { toast('An agreed score is a number from 0 to 100.'); el.value = Number.isFinite(row.expectedScore) ? row.expectedScore : ''; return; }
      if (Number.isFinite(v)) { row.expectedScore = v; row.expectedBand = bandFor(Math.round(v)); if (!Number.isFinite(row.tolerance)) row.tolerance = goldenTolerance(); } else { delete row.expectedScore; delete row.expectedBand; }
    } else if (Number.isFinite(v) && v >= 0) row.tolerance = v; else delete row.tolerance;
    renderDataset();
    updatePlan();
    return;
  }
  row[f] = f === 'scenarioId' ? el.value.trim() : el.value;
  renderDataset({ summaryOnly: true });
  updatePlan();
});

// uploads
$('#zipInput').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) setDataset(loadZip(f)); e.target.value = ''; });
$('#filesInput').addEventListener('change', (e) => { const fs = [...e.target.files]; if (fs.length) setDataset(loadFiles(fs, `${fs.length} files`)); e.target.value = ''; });
$('#folderInput').addEventListener('change', (e) => {
  const fs = [...e.target.files];
  if (fs.length) setDataset(loadFiles(fs, (fs[0].webkitRelativePath || '').split('/')[0] || 'folder'));
  e.target.value = '';
});
$('#samplesBtn').addEventListener('click', () => setDataset(loadSamples()));
$('#goldenInput').addEventListener('change', (e) => { const fs = [...e.target.files]; if (fs.length) setDataset(loadGoldenFiles(fs)); e.target.value = ''; });
$('#goldenSampleBtn').addEventListener('click', () => setDataset((async () => goldenDataset(await (await fetch('eval/golden/sample-golden.json')).json(), 'sample-golden.json'))()));
$('#goldenTemplateBtn').addEventListener('click', () => download('golden-set-template.json', JSON.stringify(goldenTemplate(), null, 2), 'application/json'));
const drop = $('#drop');
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => {
  const fs = [...(e.dataTransfer?.files || [])];
  if (!fs.length) return;
  setDataset(fs.length === 1 && /\.zip$/i.test(fs[0].name) ? loadZip(fs[0]) : loadFiles(fs, `${fs.length} files`));
});

// ------------------------------------------------------------------ engine, key, memory

function readAppSettings() { try { return JSON.parse(localStorage.getItem('oes.settings') || '{}'); } catch { return {}; } }

const live = (engine = $('#engine').value) => engine !== 'offline';
// the step 2 key box holds the scoring provider's key; the judge has its own box in step 3
const keyEngine = () => $('#engine').value;
const pname = (engine = $('#engine').value) => (PROVIDERS[engine]?.label || engine).split(' (')[0];
$('#engine').innerHTML = Object.entries(PROVIDERS).filter(([k]) => k !== 'offline').reduce((h, [k, v]) => `${h}<option value="${k}">${esc(v.label)} (live, ${v.local ? 'free, on this computer' : 'paid'})</option>`, '<option value="offline">Offline heuristic (free)</option>');

/** The key and endpoint saved on the Scoring page for this provider (each provider keeps its own). */
function savedProfile(engine) {
  const app = readAppSettings();
  if (app.provider === engine) return app;
  if (engine === 'anthropic' && !app.provider && app.apiKey) return app;
  return app.profiles?.[engine] || null;
}
/** Settings for one call, from the form. */
function connection(model) {
  const engine = keyEngine();
  return { provider: engine, apiKey: $('#apiKey').value.trim(), model: model || $('#model').value.trim(), baseUrl: $('#baseUrl').value.trim(), authHeader: $('#authHeader').value.trim(), authPrefix: $('#authPrefix').value.trim() };
}
function initKey() {
  const engine = keyEngine();
  const prof = savedProfile(engine);
  $('#apiKey').value = prof?.apiKey || '';
  $('#rememberKey').checked = !!prof?.apiKey;
  if (!live()) { $('#apiKey').value = ''; $('#rememberKey').checked = false; $('#keyStatus').textContent = ''; return; }
  if (prof && !S.strategy.baseUrl && prof.baseUrl) $('#baseUrl').value = prof.baseUrl;
  if (prof && !S.strategy.authHeader && prof.authHeader) $('#authHeader').value = prof.authHeader;
  if (prof && !S.strategy.authPrefix && prof.authPrefix) $('#authPrefix').value = prof.authPrefix;
  $('#keyStatus').textContent = prof?.apiKey ? `Using the ${pname(engine)} key saved in this browser (shared with the Scoring page).` : '';
}
$('#rememberKey').addEventListener('change', persistKey);
$('#apiKey').addEventListener('change', () => { persistKey(); updatePlan(); });
$('#apiKey').addEventListener('input', () => updatePlan());
/** Saves a provider's key and endpoint into the Scoring page's settings (each provider keeps its own). */
function saveProfile(engine, fields) {
  const app = readAppSettings();
  if (!app.provider) app.provider = 'anthropic';
  if (app.provider === engine) Object.assign(app, fields);
  else app.profiles = { ...(app.profiles || {}), [engine]: { ...(app.profiles?.[engine] || {}), ...fields } };
  app.providersVersion = 2;
  localStorage.setItem('oes.settings', JSON.stringify(app));
}
function persistKey() {
  if (!live()) return;
  const c = connection();
  saveProfile(keyEngine(), { apiKey: $('#rememberKey').checked ? c.apiKey : '', model: c.model, baseUrl: c.baseUrl, authHeader: c.authHeader, authPrefix: c.authPrefix });
}
function keyProblem() {
  const p = PROVIDERS[keyEngine()];
  if (!$('#apiKey').value.trim() && !p.keyOptional) return 'Enter a key first.';
  if (p.needsBaseUrl && !$('#baseUrl').value.trim()) return 'Enter the endpoint URL first.';
  return live() ? endpointProblem($('#baseUrl').value) : '';
}
$('#testKey').addEventListener('click', async () => {
  const problem = keyProblem() || (live() && !$('#model').value.trim() && $('#engine').value !== 'azure' ? 'Choose a model first.' : '');
  if (problem) { $('#keyStatus').innerHTML = `<span class="err">${esc(problem)}</span>`; return; }
  $('#keyStatus').textContent = 'Testing…';
  try {
    const r = await callModel({ ...connection(), maxTokens: 2048 }, { system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }], effort: 'low' });
    $('#keyStatus').innerHTML = `<span class="ok">✓ Connected to ${esc(r.model)}.</span>`;
  } catch (e) { $('#keyStatus').innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; }
});
$('#loadModels').addEventListener('click', async () => {
  if (!live()) return;
  const problem = keyProblem();
  if (problem) { $('#keyStatus').innerHTML = `<span class="err">${esc(problem)}</span>`; return; }
  $('#keyStatus').textContent = 'Loading models…';
  try {
    const ids = await listModels(connection());
    $('#models').innerHTML = ids.map((m) => `<option value="${esc(m)}"></option>`).join('');
    if (!$('#model').value.trim() && ids.length) $('#model').value = ids[0];
    modelBox.setOptions(ids); readStrategyForm(); syncEnabled(); updatePlan();
    $('#keyStatus').innerHTML = `<span class="ok">✓ ${ids.length} models available: pick one in the Model box.</span>`;
  } catch (e) { $('#keyStatus').innerHTML = `<span class="err">✗ Could not list models: ${esc(e.message)} You can still type the model id.</span>`; }
});

const modelBox = modelPicker($('#modelPick'), $('#model'));

// ------------------------------------------------------------------ LLM judge: any provider and model
const judgeModelBox = modelPicker($('#judgeModelPick'), $('#judgeModel'));
$('#judgeEngine').innerHTML = '<option value="same">Same as scoring (provider and key from step 2)</option>'
  + Object.entries(PROVIDERS).filter(([k]) => k !== 'offline').map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');
/** The provider the judge calls. */
const judgeProvider = () => ($('#judgeEngine').value === 'same' ? $('#engine').value : $('#judgeEngine').value);
/** Settings for a judge call: the scoring connection, or the judge's own provider, key and endpoint. */
function judgeConnection() {
  const sel = $('#judgeEngine').value;
  const model = $('#judgeModel').value.trim();
  const common = { effort: 'medium', maxTokens: 8000 };
  if (sel === 'same') { const c = connection(); return { ...c, model: model || c.model, ...common }; }
  return { provider: sel, apiKey: $('#judgeKey').value.trim(), model: model || PROVIDERS[sel].models[0] || '', baseUrl: $('#judgeBaseUrl').value.trim(), authHeader: $('#judgeAuthHeader').value.trim(), authPrefix: $('#judgeAuthPrefix').value.trim(), ...common };
}
/** What stops the judge from running, or ''. */
function judgeProblem() {
  if (!$('#judge').checked) return '';
  const c = judgeConnection();
  const p = PROVIDERS[c.provider];
  if (!p || c.provider === 'offline') return 'Choose a provider for the LLM judge in step 3.';
  const where = $('#judgeEngine').value === 'same' ? 'step 2' : 'step 3';
  if (!c.apiKey && !p.keyOptional) return `Add the ${pname(c.provider)} API key for the LLM judge in ${where}.`;
  if (p.needsBaseUrl && !c.baseUrl) return `The LLM judge (${pname(c.provider)}) needs an endpoint URL in ${where}.`;
  const bad = endpointProblem(c.baseUrl);
  if (bad) return bad;
  if (p.api === 'openai' && !c.model && c.provider !== 'azure') return 'Choose a model for the LLM judge in step 3.';
  return '';
}
/** Shows the judge's key and endpoint boxes only when it uses its own provider. */
function syncJudgeFields() {
  const sel = $('#judgeEngine');
  const sameOpt = sel.querySelector('option[value=same]');
  sameOpt.disabled = !live();
  // offline scoring has no provider to share: the judge moves to Claude, and back once scoring is live
  if (!live() && sel.value === 'same') { sel.value = 'anthropic'; S.judgeAuto = true; judgeModelBox.set(''); initJudgeKey(); }
  else if (live() && S.judgeAuto && sel.value === 'anthropic') { sel.value = 'same'; S.judgeAuto = false; judgeModelBox.set(''); initJudgeKey(); }
  const own = sel.value !== 'same';
  const prov = judgeProvider();
  const p = PROVIDERS[prov] || PROVIDERS.anthropic;
  $('#judgeBox').hidden = !$('#judge').checked;
  $('#judgeKeyRow').hidden = !own;
  $('#judgeEndpointRow').hidden = !own || p.api !== 'openai';
  $('#judgeKeyLabel').textContent = `${pname(prov)} API key for the judge${p.keyOptional ? ' (optional)' : ''}`;
  $('#judgeBaseOpt').textContent = p.needsBaseUrl ? `(required) ${p.baseUrlHint || ''}` : `(optional; default ${p.baseUrl || 'none'})`;
  $('#judgeBaseUrl').placeholder = p.baseUrl || 'https://…';
  const current = judgeModelBox.get();
  judgeModelBox.setOptions(S.judgeModelCache?.[prov] || p.models, { blankLabel: own ? '' : 'Same as the scoring model' });
  if (own && !current && p.models[0]) judgeModelBox.set(p.models[0]);
  $('#judgeModel').placeholder = p.models.length ? '' : prov === 'azure' ? 'Optional: the deployment is in the URL' : 'Type the model id, or click Load models';
}
/** Fills the judge's key and endpoint from what this browser saved for that provider. */
function initJudgeKey() {
  const sel = $('#judgeEngine').value;
  if (sel === 'same') { $('#judgeKey').value = ''; $('#rememberJudgeKey').checked = false; $('#judgeStatus').textContent = ''; return; }
  const prof = savedProfile(sel);
  $('#judgeKey').value = prof?.apiKey || '';
  $('#rememberJudgeKey').checked = !!prof?.apiKey;
  if (!S.strategy.judgeBaseUrl) $('#judgeBaseUrl').value = prof?.baseUrl || '';
  if (!S.strategy.judgeAuthHeader) $('#judgeAuthHeader').value = prof?.authHeader || '';
  if (!S.strategy.judgeAuthPrefix) $('#judgeAuthPrefix').value = prof?.authPrefix || '';
  $('#judgeStatus').textContent = prof?.apiKey ? `Using the ${pname(sel)} key saved in this browser.` : '';
}
function persistJudgeKey() {
  const c = judgeConnection();
  if ($('#judgeEngine').value === 'same') return;
  saveProfile(c.provider, { apiKey: $('#rememberJudgeKey').checked ? c.apiKey : '', baseUrl: c.baseUrl, authHeader: c.authHeader, authPrefix: c.authPrefix });
}
$('#testJudge').addEventListener('click', async () => {
  const problem = judgeProblem();
  if (problem) { $('#judgeStatus').innerHTML = `<span class="err">${esc(problem)}</span>`; return; }
  $('#judgeStatus').textContent = 'Testing…';
  try {
    const r = await callModel({ ...judgeConnection(), maxTokens: 2048 }, { system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }], effort: 'low' });
    $('#judgeStatus').innerHTML = `<span class="ok">✓ The judge is connected to ${esc(r.model)}.</span>`;
  } catch (e) { $('#judgeStatus').innerHTML = `<span class="err">✗ ${esc(e.message)}</span>`; }
});
$('#loadJudgeModels').addEventListener('click', async () => {
  const c = judgeConnection();
  const p = PROVIDERS[c.provider];
  const problem = !c.apiKey && !p.keyOptional ? 'Enter the judge key first.' : p.needsBaseUrl && !c.baseUrl ? 'Enter the judge endpoint URL first.' : endpointProblem(c.baseUrl);
  if (problem) { $('#judgeStatus').innerHTML = `<span class="err">${esc(problem)}</span>`; return; }
  $('#judgeStatus').textContent = 'Loading models…';
  try {
    const ids = await listModels(c);
    S.judgeModelCache = { ...(S.judgeModelCache || {}), [c.provider]: ids };
    syncJudgeFields(); readStrategyForm(); updatePlan();
    $('#judgeStatus').innerHTML = `<span class="ok">✓ ${ids.length} models available for the judge.</span>`;
  } catch (e) { $('#judgeStatus').innerHTML = `<span class="err">✗ Could not list models: ${esc(e.message)} You can still type the model id.</span>`; }
});
/** Model suggestions and field states for the chosen engine. */
function syncEngineFields() {
  const engine = $('#engine').value;
  const p = PROVIDERS[engine];
  $('#models').innerHTML = (p.models || []).map((m) => `<option value="${esc(m)}"></option>`).join('');
  modelBox.setOptions(p.models);
  $('#endpointRow').hidden = !live(engine) || p.api === 'anthropic';
  $('#baseOpt').textContent = p.needsBaseUrl ? `(required) ${p.baseUrlHint || ''}` : `(optional; default ${p.baseUrl || 'none'})`;
  $('#baseUrl').placeholder = p.baseUrl || 'https://…';
  $('#keyLabel').textContent = live(engine) ? `${pname(engine)} API key${p.keyOptional ? ' (optional)' : ''}` : 'API key';
  $('#model').placeholder = p.models?.length ? '' : engine === 'azure' ? 'Optional: the deployment is in the URL' : 'Type the model id, or click Load models';
}

async function resolveMemory() {
  const m = S.strategy.memory;
  let mem = [], label = 'none';
  try {
    if (m === 'browser') {
      const st = JSON.parse(localStorage.getItem('oes.v1') || 'null');
      mem = st?.memory || []; label = "this browser's memory";
    } else if (m === 'mock') {
      if (!resolveMemory.mock) resolveMemory.mock = (await (await fetch('memory/mock-memory.json')).json()).memory || [];
      mem = resolveMemory.mock; label = 'mock-memory.json';
    } else if (m === 'upload') {
      mem = S.uploadedMemory?.memory || []; label = S.uploadedMemory?.name || 'uploaded memory (none chosen)';
    }
  } catch (e) { toast(`Could not load memory: ${e.message}`); }
  S.memory = mem;
  const active = mem.filter((x) => x.status === 'active').length;
  S.memoryLabel = m === 'none' ? 'none' : `${label} (${active} active)`;
  $('#memoryInfo').textContent = m === 'none' ? 'Scores with no learned rules or exemplars.' : `${active} active items. With a live model, all active items go in every scoring call, which adds input tokens.`;
}
$('#memoryFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try { const doc = JSON.parse(await f.text()); S.uploadedMemory = { name: f.name, memory: Array.isArray(doc) ? doc : doc.memory || [] }; } catch (err) { toast(`Not a memory JSON: ${err.message}`); }
  await resolveMemory(); S.tokenProbe.tokens = null; updatePlan();
});

// ------------------------------------------------------------------ strategy form

function bindStrategyForm() {
  const st = S.strategy;
  $('#engine').value = PROVIDERS[st.engine] ? st.engine : 'offline'; syncEngineFields(); modelBox.set(st.model);
  $('#baseUrl').value = st.baseUrl || ''; $('#authHeader').value = st.authHeader || ''; $('#authPrefix').value = st.authPrefix || ''; $('#effort').value = st.effort; $('#memory').value = st.memory;
  $('#trials').value = st.trials; $('#sampleMode').value = st.sampleMode; $('#sampleN').value = st.sampleN;
  $('#threshold').value = st.expectations.decisionThreshold ?? 70;
  $$('input[name=perturb]').forEach((c) => { c.checked = st.perturb.includes(c.value); });
  $('#judge').checked = st.judge; $('#concurrency').value = st.concurrency;
  $('#judgeEngine').value = st.judgeEngine && (st.judgeEngine === 'same' || PROVIDERS[st.judgeEngine]) ? st.judgeEngine : 'same';
  $('#judgeBaseUrl').value = st.judgeBaseUrl || ''; $('#judgeAuthHeader').value = st.judgeAuthHeader || ''; $('#judgeAuthPrefix').value = st.judgeAuthPrefix || '';
  $('#judgeModel').value = st.judgeModel || '';
  syncJudgeFields(); judgeModelBox.set(st.judgeModel || (st.judgeEngine && st.judgeEngine !== 'same' ? judgeModelBox.get() : '')); initJudgeKey();
  $('#budget').value = st.budget; $('#runName').value = st.runName; $('#seed').value = st.seed;
  $('#scoringPrompt').value = st.scoringPrompt ?? DEFAULT_PROMPT;
  $('#judgePrompt').value = st.judgePrompt ?? DEFAULT_JUDGE_SYSTEM;
  const { tiers, scenarios } = st.expectations;
  $('#expectationsJson').value = JSON.stringify({ tiers, scenarios }, null, 1);
  renderKpiTable(); renderCustom(); syncEnabled();
}

function readStrategyForm() {
  const st = S.strategy;
  st.engine = $('#engine').value; st.model = $('#model').value.trim();
  st.baseUrl = $('#baseUrl').value.trim(); st.authHeader = $('#authHeader').value.trim(); st.authPrefix = $('#authPrefix').value.trim(); st.effort = $('#effort').value; st.memory = $('#memory').value;
  st.trials = Math.max(1, Math.min(10, Number($('#trials').value) || 1));
  st.sampleMode = $('#sampleMode').value; st.sampleN = Math.max(1, Number($('#sampleN').value) || 1);
  st.expectations.decisionThreshold = Math.max(1, Math.min(100, Number($('#threshold').value) || 70));
  st.perturb = $$('input[name=perturb]:checked').map((c) => c.value);
  st.judge = $('#judge').checked; st.judgeModel = $('#judgeModel').value.trim(); st.judgeEngine = $('#judgeEngine').value;
  st.judgeBaseUrl = $('#judgeBaseUrl').value.trim(); st.judgeAuthHeader = $('#judgeAuthHeader').value.trim(); st.judgeAuthPrefix = $('#judgeAuthPrefix').value.trim();
  st.concurrency = Math.max(1, Math.min(16, Number($('#concurrency').value) || 1));
  st.budget = $('#budget').value; st.runName = $('#runName').value.trim(); st.seed = Number($('#seed').value) || 7;
  st.baseline = $('#baseline').value === '__upload' ? st.baseline : $('#baseline').value;
  const sp = $('#scoringPrompt').value; st.scoringPrompt = sp.trim() && sp !== DEFAULT_PROMPT ? sp : null;
  const jp = $('#judgePrompt').value; st.judgePrompt = jp.trim() && jp !== DEFAULT_JUDGE_SYSTEM ? jp : null;
  saveStrategy();
}

function syncEnabled() {
  const isLive = live();
  modelBox.disabled = !isLive;
  const claude = $('#engine').value === 'anthropic';
  const model = $('#model').value.trim();
  const sent = claude ? effortFor(model, $('#effort').value) : null;
  const name = CLAUDE_MODELS.find((m) => m.id === model)?.name || model;
  $('#effort').disabled = !claude || !sent;
  $('#effortNote').textContent = !claude ? '(Claude only)' : !sent ? `(${name} has no effort setting)` : sent !== $('#effort').value ? `(${name} uses ${sent})` : '';
  $('#scoringPrompt').disabled = !isLive;
  ['#apiKey', '#rememberKey', '#testKey'].forEach((sel) => { $(sel).disabled = !isLive; });
  $('#loadModels').disabled = !isLive;
  $('#keyLabel').textContent = isLive ? `${pname()} API key${PROVIDERS[$('#engine').value].keyOptional ? ' (optional)' : ''}` : 'API key (not needed offline)';
  $('#sampleN').disabled = $('#sampleMode').value === 'all';
  $('#judgeBox').hidden = !$('#judge').checked;
  // the scorer is calibrated so a bad experience scores below 70 (the Good band starts there)
  const th = Number($('#threshold').value) || 70;
  const warn = $('#thresholdWarn');
  warn.hidden = th === 70;
  if (th !== 70) warn.textContent = `The scorer is calibrated so a bad experience scores below 70. At ${th}, ${th < 70 ? 'orders scoring ' + th + '–69 count as good, so real failures are missed' : 'orders scoring 70–' + (th - 1) + ' count as bad, so you get more false alarms'}. Use 70 unless you have a reason to change it.`;
}

$('#stepEngine').addEventListener('change', async (e) => {
  if (e.target.id === 'memory') {
    if (e.target.value === 'upload' && !S.uploadedMemory) $('#memoryFile').click();
  }
  if (['apiKey', 'rememberKey'].includes(e.target.id)) return;
  if (e.target.id === 'engine') {
    // a new provider: its own model list, endpoint and saved key
    const engine = e.target.value;
    const prof = live(engine) ? savedProfile(engine) : null;
    syncEngineFields();
    $('#baseUrl').value = prof?.baseUrl || ''; $('#authHeader').value = prof?.authHeader || ''; $('#authPrefix').value = prof?.authPrefix || '';
    if (live(engine)) modelBox.set(prof?.model || PROVIDERS[engine].models[0] || '');
    if ($('#judgeEngine').value === 'same') judgeModelBox.set('');
    syncJudgeFields();
    readStrategyForm();
    initKey();
  }
  if (['baseUrl', 'authHeader', 'authPrefix', 'model', 'modelPick'].includes(e.target.id) && $('#rememberKey').checked) persistKey();
  readStrategyForm(); syncEnabled();
  if (['memory', 'engine'].includes(e.target.id) || e.target.id === 'scoringPrompt') { await resolveMemory(); S.tokenProbe.tokens = null; }
  updatePlan();
});
$('#stepStrategy').addEventListener('change', (e) => {
  if (e.target.id === 'baseline' && e.target.value === '__upload') { $('#baselineFile').click(); return; }
  const id = e.target.id;
  if (id === 'judgeEngine') {
    S.judgeAuto = false;
    // a new judge provider: its own model list, endpoint and saved key
    $('#judgeBaseUrl').value = ''; $('#judgeAuthHeader').value = ''; $('#judgeAuthPrefix').value = '';
    S.strategy.judgeBaseUrl = ''; S.strategy.judgeAuthHeader = ''; S.strategy.judgeAuthPrefix = '';
    judgeModelBox.set('');
    initJudgeKey(); syncJudgeFields();
  }
  if (id === 'judge') syncJudgeFields();
  if (id === 'judgeKey' || id === 'rememberJudgeKey' || (['judgeBaseUrl', 'judgeAuthHeader', 'judgeAuthPrefix'].includes(id) && $('#rememberJudgeKey').checked)) persistJudgeKey();
  if (id === 'judgeKey' || id === 'rememberJudgeKey') { updatePlan(); return; }
  readStrategyForm(); syncEnabled();
  updatePlan();
});
$('#stepStrategy').addEventListener('input', (e) => { if (['trials', 'sampleN', 'budget'].includes(e.target.id)) { readStrategyForm(); updatePlan(); } if (e.target.id === 'threshold') syncEnabled(); });
$('#resetScoringPrompt').addEventListener('click', () => { $('#scoringPrompt').value = DEFAULT_PROMPT; readStrategyForm(); S.tokenProbe.tokens = null; updatePlan(); });
$('#resetJudgePrompt').addEventListener('click', () => { $('#judgePrompt').value = DEFAULT_JUDGE_SYSTEM; readStrategyForm(); });
$('#baselineFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) { $('#baseline').value = S.strategy.baseline; return; }
  try {
    const run = JSON.parse(await f.text());
    if (!Array.isArray(run.orders)) throw new Error('not a run record');
    S.baselineUpload = { name: f.name, run };
    S.strategy.baseline = '__uploaded';
    await refreshBaselineOptions();
    toast(`Baseline: ${f.name}`);
  } catch (err) { toast(`Not a run JSON: ${err.message}`); $('#baseline').value = ''; }
  e.target.value = '';
});

// ------------------------------------------------------------------ KPI definitions

function thresholdCell(id, which) {
  const th = S.strategy.expectations.thresholds[id];
  if (!th) return '';
  const v = th[which];
  const shown = FRACTION.has(th.metric) ? Math.round(v * 1000) / 10 : v;
  return `<input type="number" step="any" data-th="${id}" data-which="${which}" value="${shown}" aria-label="${which} threshold"/>`;
}
function renderKpiTable() {
  const over = S.strategy.expectations.kpis || {};
  $('#kpiTable').innerHTML = `<thead><tr><th>On</th><th></th><th>KPI</th><th>What it tests</th><th>Pass</th><th>Warn</th><th>Unit</th></tr></thead><tbody>${KPI_DEFS.map((d) => {
    const o = over[d.id] || {};
    const th = S.strategy.expectations.thresholds[d.id];
    const on = o.enabled !== false;
    return `<tr class="${on ? '' : 'off'}"><td><input type="checkbox" data-k="${d.id}" data-f="enabled" ${on ? 'checked' : ''} aria-label="Include ${esc(d.name)}"/></td>
      <td class="n">${d.n}</td>
      <td><input type="text" data-k="${d.id}" data-f="name" value="${esc(o.name || d.name)}"/>${d.main ? '<span class="tag">main</span>' : ''}</td>
      <td><textarea rows="3" data-k="${d.id}" data-f="question">${esc(o.question || d.question)}</textarea></td>
      <td>${thresholdCell(d.id, 'pass')}</td><td>${thresholdCell(d.id, 'warn')}</td>
      <td class="dir">${th ? `${th.higherIsBetter ? 'higher is better' : 'lower is better'}<br>${FRACTION.has(th.metric) ? '%' : UNITS[th.metric] || ''} · ${esc(th.metric)}` : ''}</td></tr>`;
  }).join('')}</tbody>`;
}
$('#kpiTable').addEventListener('change', (e) => {
  const el = e.target;
  const exp = S.strategy.expectations;
  if (el.dataset.th) {
    const th = exp.thresholds[el.dataset.th];
    const v = Number(el.value);
    if (Number.isFinite(v)) th[el.dataset.which] = FRACTION.has(th.metric) ? v / 100 : v;
  } else if (el.dataset.k) {
    exp.kpis = exp.kpis || {};
    const o = (exp.kpis[el.dataset.k] = exp.kpis[el.dataset.k] || {});
    if (el.dataset.f === 'enabled') { o.enabled = el.checked; el.closest('tr').classList.toggle('off', !el.checked); }
    else o[el.dataset.f] = el.value.trim();
  }
  saveStrategy();
});

const EXAMPLES = [
  { name: 'Explanation cites concrete evidence', prompt: "The scorer's summary and event rationales cite specific facts from the order (flight numbers, times, amounts, versions) rather than generic statements.", pass: 0.8, warn: 0.6 },
  { name: 'Recovery is credited fairly', prompt: 'When the airline recovered well (rebooking, on-time refunds, waivers, vouchers, compensation, care) the score and explanation give credit for it; when recovery was missing or poor, they penalise it.', pass: 0.75, warn: 0.5 },
  { name: 'Customer effort is recognised', prompt: 'Repeat contacts, chasing for updates and frustration expressed by the customer are identified and reflected in the score.', pass: 0.75, warn: 0.5 },
];
function addCustom(def) {
  const list = (S.strategy.expectations.customKpis = S.strategy.expectations.customKpis || []);
  let n = list.length + 1;
  while (list.some((c) => c.id === `ck${n}`)) n++;
  list.push({ id: `ck${n}`, name: def?.name || `Custom KPI ${n}`, prompt: def?.prompt || '', pass: def?.pass ?? 0.8, warn: def?.warn ?? 0.6, enabled: true });
  saveStrategy(); renderCustom(); updatePlan();
}
function renderCustom() {
  const list = S.strategy.expectations.customKpis || [];
  $('#customKpis').innerHTML = list.length ? list.map((c, i) => `<div class="custom" data-i="${i}">
    <label>Name <input type="text" data-f="name" value="${esc(c.name)}"/></label>
    <label>Prompt: what should the judge check? <textarea rows="2" data-f="prompt" placeholder="e.g. The explanation names the root cause of the disruption, not just its symptoms.">${esc(c.prompt)}</textarea></label>
    <label>Pass ≥ <input type="number" min="0" max="1" step="0.05" data-f="pass" value="${c.pass}"/></label>
    <label>Warn ≥ <input type="number" min="0" max="1" step="0.05" data-f="warn" value="${c.warn}"/></label>
    <button class="btn danger small" type="button" data-remove="${i}">Remove</button></div>`).join('') : '<p class="muted">None yet.</p>';
}
$('#customKpis').addEventListener('change', (e) => {
  const row = e.target.closest('.custom');
  if (!row) return;
  const c = S.strategy.expectations.customKpis[Number(row.dataset.i)];
  const f = e.target.dataset.f;
  c[f] = ['pass', 'warn'].includes(f) ? Math.max(0, Math.min(1, Number(e.target.value) || 0)) : e.target.value.trim();
  saveStrategy(); updatePlan();
});
$('#customKpis').addEventListener('click', (e) => {
  const b = e.target.closest('[data-remove]');
  if (!b) return;
  S.strategy.expectations.customKpis.splice(Number(b.dataset.remove), 1);
  saveStrategy(); renderCustom(); updatePlan();
});
$('#addCustom').addEventListener('click', () => addCustom());
$('#addExamples').addEventListener('click', () => {
  const have = new Set((S.strategy.expectations.customKpis || []).map((c) => c.name));
  EXAMPLES.filter((x) => !have.has(x.name)).forEach(addCustom);
  if (!$('#judge').checked) { $('#judge').checked = true; readStrategyForm(); syncEnabled(); updatePlan(); toast('Turned on the LLM judge: custom KPIs are scored by it.'); }
});

$('#expectationsJson').addEventListener('change', () => {
  try {
    const doc = JSON.parse($('#expectationsJson').value);
    if (!doc.tiers || !doc.scenarios) throw new Error('needs "tiers" and "scenarios"');
    Object.assign(S.strategy.expectations, { tiers: doc.tiers, scenarios: doc.scenarios });
    $('#expError').textContent = '';
    saveStrategy();
  } catch (e) { $('#expError').textContent = `Not saved: ${e.message}`; }
});
$('#resetExpectations').addEventListener('click', () => {
  Object.assign(S.strategy.expectations, { tiers: S.defaults.tiers, scenarios: S.defaults.scenarios });
  saveStrategy(); bindStrategyForm();
});
$('#exportStrategy').addEventListener('click', () => { readStrategyForm(); download('test-strategy.json', JSON.stringify(S.strategy, null, 1), 'application/json'); });
$('#importStrategy').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const doc = JSON.parse(await f.text());
    delete doc.apiKey;
    const d = defaultStrategy();
    S.strategy = { ...d, ...doc, expectations: { ...d.expectations, ...(doc.expectations || {}), thresholds: { ...d.expectations.thresholds, ...(doc.expectations?.thresholds || {}) } } };
    saveStrategy(); bindStrategyForm(); await resolveMemory(); updatePlan(); toast(`Loaded ${f.name}`);
  } catch (err) { toast(`Not a strategy JSON: ${err.message}`); }
  e.target.value = '';
});
$('#resetStrategy').addEventListener('click', async () => {
  if (!confirm('Reset the test strategy and KPI definitions to the defaults?')) return;
  S.strategy = defaultStrategy(); saveStrategy(); bindStrategyForm(); await resolveMemory(); updatePlan();
});

// ------------------------------------------------------------------ plan & estimate

function sampleSpec() {
  const st = S.strategy;
  return st.sampleMode === 'all' ? 'all' : st.sampleMode === 'n' ? String(st.sampleN) : `per-scenario:${st.sampleN}`;
}
function plannedRows() {
  if (!S.dataset) return [];
  try { return sampleRows(S.dataset.rows, sampleSpec(), S.strategy.seed); } catch { return S.dataset.rows; }
}
const activeCustom = () => (S.strategy.expectations.customKpis || []).filter((c) => c.enabled !== false && c.prompt);

function probeTokens(rows) {
  const key = `${S.dataset?.name}|${S.memoryLabel}|${S.strategy.scoringPrompt ? 'custom' : 'default'}`;
  if (S.tokenProbe.key !== key || !S.tokenProbe.tokens) {
    S.tokenProbe.key = key;
    S.tokenProbe.tokens = measureTokens(rows); // cache the promise, so concurrent plan updates share one probe
  }
  return S.tokenProbe.tokens;
}
async function measureTokens(rows) {
  const probe = rows.filter((_, i) => i % Math.max(1, Math.floor(rows.length / 12)) === 0).slice(0, 12);
  const active = S.memory.filter((m) => m.status === 'active');
  const prompt = S.strategy.scoringPrompt || DEFAULT_PROMPT;
  let total = 0, n = 0;
  for (const r of probe) {
    try {
      const { history } = stripLeakage(await S.dataset.load(r));
      const timeline = extractTimeline(history);
      total += prompt.length + JSON.stringify(SCORE_TOOL).length + scoringUserMessage({ timeline, memory: active, previous: null, baseline: 80, reference: scoreHeuristic(timeline, active).events }).length; n++;
    } catch { /* skip unreadable */ }
  }
  return n ? Math.round(total / n / 3.2) : 3000;
}

let planSeq = 0;
async function updatePlan() {
  const seq = ++planSeq;
  const st = S.strategy;
  const rows = plannedRows();
  const claude = live(st.engine);
  const custom = activeCustom();
  const tokens = claude && rows.length ? await probeTokens(rows) : 3000;
  if (seq !== planSeq) return;
  const jc = st.judge ? judgeConnection() : null;
  const est = estimateRun({ engine: st.engine, model: st.model, effort: st.effort, judgeModel: jc?.model || st.model, orders: rows.length, trials: st.trials, perturbCount: st.perturb.length, judge: st.judge, inputTokens: tokens, customKpis: custom.length });
  const budget = Number(st.budget) > 0 ? Number(st.budget) : null;
  const mins = est.paidCalls ? Math.ceil((est.paidCalls * (claude ? (st.engine === 'anthropic' ? SECS_PER_CALL[st.effort] : 0) || 25 : 12)) / Math.max(1, st.concurrency) / 60) : null;
  const warn = [];
  if (!S.dataset) warn.push('Upload order histories in step 1.');
  if (claude && !$('#apiKey').value.trim() && !PROVIDERS[st.engine]?.keyOptional) warn.push(`Add your ${pname(st.engine)} API key in step 2.`);
  if (claude && PROVIDERS[st.engine]?.needsBaseUrl && !st.baseUrl) warn.push(`${pname(st.engine)} needs an endpoint URL in step 2.`);
  if (claude && !st.model && st.engine !== 'azure') warn.push('Choose a model in step 2.');
  if (jc) { const jp = judgeProblem(); if (jp) warn.push(jp); }
  if (jc && jc.model && !PRICING[jc.model]) warn.push(`No list price is known for the judge model ${jc.model}, so its cost is not in the estimate. Check the price with ${pname(jc.provider)}.`);
  if (custom.length && !st.judge) warn.push('Custom KPIs are scored by the LLM judge: turn the judge on in step 3, or they will show as not measured.');
  if (claude && !PRICING[st.model]) warn.push(`No list price is known for ${st.model || 'this model'}, so the cost estimate shows $0 and a budget cap cannot stop the run. Check the price with ${pname(st.engine)}.`);
  $('#plan').innerHTML = `
    <div class="tile"><b>${rows.length.toLocaleString()}</b><span>orders (${esc(sampleSpec())})</span></div>
    <div class="tile"><b>${est.scoringCalls.toLocaleString()}</b><span>${claude ? `${esc(pname(st.engine))} scoring calls` : 'offline scores'} (${st.trials} run${st.trials > 1 ? 's' : ''} + ${st.perturb.length} edit${st.perturb.length === 1 ? '' : 's'} per order)</span></div>
    ${st.judge ? `<div class="tile"><b>${est.judgeCalls.toLocaleString()}</b><span>judge calls to ${esc(pname(jc.provider))}${jc.model ? ` ${esc(jc.model)}` : ''}${custom.length ? ` · ${custom.length} custom KPI${custom.length > 1 ? 's' : ''}` : ''}</span></div>` : ''}
    ${claude ? `<div class="tile"><b>~${est.inputTokensPerCall.toLocaleString()}</b><span>input tokens per call (measured) · ~${est.outputTokensPerCall.toLocaleString()} output (assumed)</span></div>` : ''}
    <div class="tile money"><b>${est.paidCalls ? `~${money(est.totalUsd)}` : '$0'}</b><span>${est.paidCalls ? `estimate at list prices${budget ? ` · capped at ${money(budget)}` : ''}` : 'free: no API calls'}</span></div>
    ${mins ? `<div class="tile"><b>~${mins} min</b><span>rough duration at ${st.concurrency} parallel</span></div>` : ''}
    ${warn.map((w) => `<div class="notice" style="flex-basis:100%">${esc(w)}</div>`).join('')}`;
  const paid = est.paidCalls > 0;
  $('#confirmWrap').hidden = !paid;
  if (paid) {
    const who = [claude ? `${est.scoringCalls.toLocaleString()} ${pname(st.engine)}` : '', jc ? `${est.judgeCalls.toLocaleString()} ${pname(jc.provider)} (judge)` : ''].filter(Boolean).join(' + ');
    const priced = (!claude || PRICING[st.model]) && (!jc || PRICING[jc.model]);
    const text = `I understand this run makes ${who} API calls on my key${claude && jc && $('#judgeEngine').value !== 'same' ? 's' : ''} and costs ${priced ? `about ${money(est.totalUsd)} at list prices` : `${est.totalUsd ? `at least ${money(est.totalUsd)}, plus ` : ''}an amount this page cannot estimate (no list price known)`}${budget ? ` (stops at ${money(budget)})` : ''}.`;
    if ($('#confirmText').textContent !== text) { $('#confirmText').textContent = text; $('#confirmPaid').checked = false; }
  }
  S.plan = { rows, est, paid };
  $('#runBtn').disabled = S.running || !S.dataset || !rows.length;
}

// ------------------------------------------------------------------ run

async function getBaseline() {
  const b = S.strategy.baseline;
  if (!b) return null;
  if (b === '__uploaded') return S.baselineUpload?.run || null;
  const rec = await idb('readonly', (st) => st.get(b));
  return rec?.run || null;
}

async function startRun({ resume = false } = {}) {
  readStrategyForm();
  await updatePlan();
  const st = S.strategy;
  const { rows, paid } = S.plan;
  $('#runError').textContent = '';
  const key = $('#apiKey').value.trim();
  if (live(st.engine) && !key && !PROVIDERS[st.engine]?.keyOptional) { $('#runError').textContent = `Add your ${pname(st.engine)} API key in step 2.`; return; }
  const jProblem = judgeProblem();
  if (jProblem) { $('#runError').textContent = jProblem; return; }
  if (live(st.engine) && PROVIDERS[st.engine]?.needsBaseUrl && !st.baseUrl) { $('#runError').textContent = `${pname(st.engine)} needs an endpoint URL in step 2.`; return; }
  if (paid && !$('#confirmPaid').checked) { $('#runError').textContent = 'Tick the cost confirmation above to start a paid run.'; return; }
  await resolveMemory();
  let engine;
  try {
    engine = makeEngine({ engine: st.engine, model: st.model, effort: st.effort, apiKey: key, baseUrl: st.baseUrl, authHeader: st.authHeader, authPrefix: st.authPrefix, memory: S.memory, systemPrompt: live(st.engine) ? st.scoringPrompt || undefined : undefined, maxTokens: 16000 });
  } catch (e) { $('#runError').textContent = e.message; return; }
  const judge = st.judge ? { settings: judgeConnection(), systemPrompt: st.judgePrompt || undefined, customKpis: activeCustom() } : null;
  const name = st.runName || `${st.engine === 'offline' ? 'offline' : st.model}-${new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '')}`;

  S.running = true; S.cancel = false;
  $('#runBtn').disabled = true; $('#cancelBtn').hidden = false; $('#resumeBtn').hidden = true;
  $('#progress').hidden = false; $('#bar').style.width = '0%';
  $('#progressText').textContent = 'Starting…';
  const t0 = Date.now();
  let run;
  try {
    run = await runEval({
      dataset: S.dataset, rows, engine, trials: st.trials, perturb: st.perturb, judge, seed: st.seed,
      concurrency: st.engine === 'offline' && !judge ? 1 : st.concurrency,
      budgetUsd: Number(st.budget) > 0 ? Number(st.budget) : Infinity,
      order: st.engine === 'offline' ? 'order-major' : 'trial-major',
      yieldEvery: st.engine === 'offline' ? 40 : 1,
      previous: resume ? S.lastRun : undefined,
      shouldStop: () => S.cancel,
      meta: { name: resume ? S.lastRun.meta.name : name, dataset: S.dataset.name, datasetOrders: S.dataset.rows.length, sample: sampleSpec(), memory: S.memoryLabel, model: st.engine === 'offline' ? 'heuristic-v1' : st.model, effort: st.engine === 'offline' ? null : st.effort, scoringPrompt: st.scoringPrompt ? 'custom' : 'default', ...(S.dataset.rows.some((r) => Number.isFinite(r.expectedScore)) ? { golden: { name: S.dataset.golden?.name || S.dataset.name, tolerance: goldenTolerance(), ...(S.dataset.golden?.outdatedConversions ? { outdatedConversions: S.dataset.golden.outdatedConversions } : {}) } } : {}), estimateUsd: Math.round(S.plan.est.totalUsd * 100) / 100 },
      onProgress: ({ done, total, spent }) => {
        const pct = Math.round((done / total) * 100);
        $('#bar').style.width = `${pct}%`;
        const el = (Date.now() - t0) / 1000;
        const eta = done ? Math.round((el / done) * (total - done)) : 0;
        $('#progressText').textContent = `${done.toLocaleString()} of ${total.toLocaleString()} calls (${pct}%) · ${S.plan.paid ? `spent ~${money(spent)} · ` : ''}${Math.round(el)} s elapsed${done < total ? ` · about ${eta > 90 ? `${Math.round(eta / 60)} min` : `${eta} s`} left` : ''}`;
      },
    });
  } catch (e) {
    $('#runError').textContent = `Run failed: ${e.message}`;
  }
  S.running = false;
  $('#cancelBtn').hidden = true;
  $('#runBtn').disabled = false;
  if (!run) return;
  S.lastRun = run;
  const partial = run.meta.cancelled || run.meta.stoppedByBudget;
  $('#resumeBtn').hidden = !partial;
  $('#progressText').textContent = `${run.meta.cancelled ? 'Cancelled' : run.meta.stoppedByBudget ? 'Stopped at the budget cap' : 'Finished'} in ${Math.round((Date.now() - t0) / 1000)} s${run.meta.spentUsd ? ` · spent ~${money(run.meta.spentUsd)}` : ''}.${partial ? ' The report covers what was scored; Resume continues the run.' : ''}`;
  run.meta.baselineId = st.baseline || null;
  const id = await saveRun(run);
  if (!partial) { $('#runName').value = ''; readStrategyForm(); }
  await showReport(run, await getBaseline());
  await renderHistory(id);
}
$('#runBtn').addEventListener('click', () => startRun());
$('#resumeBtn').addEventListener('click', () => startRun({ resume: true }));
$('#cancelBtn').addEventListener('click', () => { S.cancel = true; $('#progressText').textContent = 'Cancelling: waiting for calls in flight…'; });

// ------------------------------------------------------------------ report

async function showReport(run, baseline) {
  readStrategyForm();
  const report = computeReport(run, { baseline, expectations: S.strategy.expectations });
  S.lastReport = report; S.lastRun = run;
  if (S.dataset) renderGoldenTools();
  S.lastHtml = renderHtml(report);
  const counts = report.kpis.reduce((o, k) => ({ ...o, [k.status]: (o[k.status] || 0) + 1 }), {});
  $('#stepReport').hidden = false;
  $('#reportTitle').textContent = `Report: ${run.meta.name}`;
  $('#reportSub').textContent = `${report.meta.orders.toLocaleString()} orders · ${run.meta.engine} · ${counts.pass || 0} pass, ${counts.warn || 0} warn, ${counts.fail || 0} fail${baseline ? ` · baseline ${baseline.meta?.name}` : ''}`;
  const frame = $('#reportFrame');
  frame.onload = () => { try { frame.style.height = `${frame.contentDocument.documentElement.scrollHeight + 24}px`; } catch { /* ignore */ } };
  frame.srcdoc = S.lastHtml;
  $('#stepReport').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function download(name, text, type = 'text/html') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const fileBase = () => (S.lastRun?.meta.name || 'evaluation').replace(/[^\w.-]+/g, '_');
$('#dlReport').addEventListener('click', () => download(`${fileBase()}-report.html`, S.lastHtml));
$('#dlRun').addEventListener('click', () => download(`${fileBase()}-run.json`, JSON.stringify(S.lastRun), 'application/json'));
$('#dlKpis').addEventListener('click', () => download(`${fileBase()}-kpis.json`, JSON.stringify(S.lastReport, null, 1), 'application/json'));
$('#openTab').addEventListener('click', () => window.open(URL.createObjectURL(new Blob([S.lastHtml], { type: 'text/html' })), '_blank'));
$('#recompute').addEventListener('click', async () => { if (S.lastRun) { await showReport(S.lastRun, await getBaseline()); toast('Report recomputed with the current KPI settings.'); } });

// ------------------------------------------------------------------ saved runs (IndexedDB)

function openDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('oes-eval', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('runs', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function idb(mode, fn) {
  const db = await openDb();
  return new Promise((res, rej) => {
    const tx = db.transaction('runs', mode);
    const req = fn(tx.objectStore('runs'));
    tx.oncomplete = () => res(req?.result); tx.onerror = () => rej(tx.error);
  });
}
async function saveRun(run) {
  const id = run.meta.id || `${run.meta.name}@${run.meta.startedAt}`;
  run.meta.id = id;
  const summary = { name: run.meta.name, startedAt: run.meta.startedAt, engine: run.meta.engine, orders: run.orders.length, trials: run.meta.trials, spent: runSpend(run), status: run.meta.cancelled ? 'cancelled' : run.meta.stoppedByBudget ? 'budget stop' : 'complete', memory: run.meta.memory };
  try { await idb('readwrite', (st) => st.put({ id, summary, run })); } catch (e) { toast(`Could not save the run in this browser: ${e.message}. Download it instead.`, 6000); }
  return id;
}
async function listRuns() { try { return (await idb('readonly', (st) => st.getAll())) || []; } catch { return []; } }

async function renderHistory(highlight) {
  const runs = (await listRuns()).sort((a, b) => String(b.summary.startedAt).localeCompare(String(a.summary.startedAt)));
  $('#history').innerHTML = runs.length ? `<table class="hist"><thead><tr><th>Run</th><th>Engine</th><th>Orders × runs</th><th>Memory</th><th>Spend</th><th>Status</th><th></th></tr></thead><tbody>${runs.map((r) => `
    <tr${r.id === highlight ? ' style="background:var(--teal-50)"' : ''}><td><b>${esc(r.summary.name)}</b><div class="muted">${esc(String(r.summary.startedAt).replace('T', ' ').slice(0, 16))}</div></td>
    <td>${esc(r.summary.engine)}</td><td>${r.summary.orders.toLocaleString()} × ${r.summary.trials}</td><td>${esc(r.summary.memory || '')}</td><td>${money(r.summary.spent || 0)}</td><td>${esc(r.summary.status)}</td>
    <td class="actions"><button class="link" data-open="${esc(r.id)}">Report</button><button class="link" data-base="${esc(r.id)}">Use as baseline</button><button class="link" data-dl="${esc(r.id)}">Download</button><button class="link" data-del="${esc(r.id)}">Delete</button></td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">No runs yet.</p>';
  await refreshBaselineOptions(runs);
}
async function refreshBaselineOptions(runs) {
  runs = runs || (await listRuns());
  const cur = S.strategy.baseline;
  $('#baseline').innerHTML = `<option value="">None</option>${runs.map((r) => `<option value="${esc(r.id)}">${esc(r.summary.name)} · ${esc(r.summary.engine)}</option>`).join('')}${S.baselineUpload ? `<option value="__uploaded">Uploaded: ${esc(S.baselineUpload.name)}</option>` : ''}<option value="__upload">Upload a run JSON…</option>`;
  $('#baseline').value = [...$('#baseline').options].some((o) => o.value === cur) ? cur : '';
}
$('#history').addEventListener('click', async (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const id = b.dataset.open || b.dataset.base || b.dataset.dl || b.dataset.del;
  const rec = await idb('readonly', (st) => st.get(id));
  if (!rec) return;
  if (b.dataset.open) {
    const baseRec = rec.run.meta.baselineId && rec.run.meta.baselineId !== '__uploaded' ? await idb('readonly', (st) => st.get(rec.run.meta.baselineId)) : null;
    await showReport(rec.run, baseRec?.run || null);
    $('#resumeBtn').hidden = rec.summary.status === 'complete';
  } else if (b.dataset.base) {
    S.strategy.baseline = id; saveStrategy(); await refreshBaselineOptions(); toast(`Drift baseline: ${rec.summary.name}`);
  } else if (b.dataset.dl) {
    download(`${rec.summary.name.replace(/[^\w.-]+/g, '_')}-run.json`, JSON.stringify(rec.run), 'application/json');
  } else if (b.dataset.del) {
    if (!confirm(`Delete the saved run "${rec.summary.name}" from this browser?`)) return;
    await idb('readwrite', (st) => st.delete(id));
    if (S.strategy.baseline === id) { S.strategy.baseline = ''; saveStrategy(); }
    await renderHistory();
  }
});
$('#importRun').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const run = JSON.parse(await f.text());
    if (!Array.isArray(run.orders) || !run.meta) throw new Error('not a run record');
    run.meta.name = run.meta.name || f.name.replace(/\.json$/i, '');
    run.meta.startedAt = run.meta.startedAt || new Date().toISOString();
    const id = await saveRun(run);
    await renderHistory(id); toast(`Imported ${run.meta.name}`);
  } catch (err) { toast(`Not a run JSON: ${err.message}`); }
  e.target.value = '';
});

// ------------------------------------------------------------------ boot

(async function boot() {
  try {
    S.defaults = await (await fetch('eval/config/expectations.json')).json();
  } catch {
    $('#runError').textContent = 'Could not load eval/config/expectations.json. Serve the app over http (npm start), not from file://.';
    return;
  }
  S.strategy = loadStrategy();
  bindStrategyForm();
  initKey();
  await resolveMemory();
  await renderHistory();
  updatePlan();
})();
