import { scoreOrder } from './scorer.js';
import { Store } from './memory.js';
import { evaluateFeedback, resolveReview, describeCondition } from './gate.js';
import { answerQuestion } from './trace.js';
import { PROVIDERS, DEFAULT_SETTINGS, EFFORTS, callModel, isLive, engineLabel, migrateSettings, listModels, endpointProblem, effortFor, CLAUDE_MODELS } from './llm.js';
import { modelPicker } from './model-picker.js';
import { waterfallSvg } from './chart.js';
import { getVersions, resolvePath, fmtDate, orderFormatProblem } from './util.js';
import { EVENT_TYPES } from './extractor.js';

// ------------------------------------------------------------------ state
const store = new Store();
const S = {
  orders: new Map(), // orderId -> { history, file, result, timeline, error }
  selected: null,
  tab: 'timeline',
  chat: {}, // orderId -> [{role, text, engine}]
  threads: {}, // orderId -> { scoredAt, messages } model conversation for traceability questions
  openFeedback: null,
  rawVersion: 1,
  busy: new Set(),
  settings: loadSettings(),
};

function loadSettings() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('oes.settings') || '{}'); } catch { /* ignore */ }
  // Older builds defaulted to offline; move a key-less offline setup onto Claude, the default.
  if (saved.provider === 'offline' && !saved.apiKey && !saved.offlineChosen) delete saved.provider;
  if (saved.maxTokens && saved.maxTokens < 16000 && !saved.maxTokensChosen) delete saved.maxTokens;
  return { ...DEFAULT_SETTINGS, ...migrateSettings(saved) };
}
function saveSettings() { localStorage.setItem('oes.settings', JSON.stringify(S.settings)); }
const usingModel = () => isLive(S.settings);
const needsKey = () => S.settings.provider !== 'offline' && !isLive(S.settings);
const providerName = (s = S.settings) => (PROVIDERS[s.provider]?.label || s.provider).split(' (')[0];

// ------------------------------------------------------------------ live result cache
// Model runs cost tokens, so the last live result per order is kept in this browser and reused
// while the order, the memory and the engine settings are unchanged.
const CACHE_KEY = 'oes.cache';
function hash(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
function fingerprint(o) {
  const s = S.settings;
  const mem = store.activeMemory().map((m) => `${m.id}:${m.updatedAt || m.createdAt || ''}`).join(',');
  return hash(`${s.provider}|${s.model}|${s.effort}|${s.baseUrl}|${s.authHeader || ''}|${mem}|${JSON.stringify(o.history)}`);
}
function readCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY) || '{}'); } catch { return {}; } }
function cacheResult(id, o) {
  const c = readCache();
  c[id] = { fp: fingerprint(o), result: o.result };
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); } catch { /* storage full: skip caching */ }
}
function cachedResult(id, o) {
  const hit = readCache()[id];
  return hit && hit.fp === fingerprint(o) ? hit.result : null;
}
function applyCache() {
  let n = 0;
  for (const [id, o] of S.orders) {
    const r = usingModel() ? cachedResult(id, o) : null;
    if (r) { o.result = r; o.error = null; n++; }
  }
  return n;
}

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sign = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0');
const cls = (n) => (n > 0 ? 'pos' : n < 0 ? 'neg' : 'zero');
const shortVal = (v) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > 160 ? s.slice(0, 160) + '…' : s; };

function toast(msg, ms = 3200) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

function md(text) {
  // tiny, safe markdown: escape first, then **bold**, `code`, bullet lists
  const lines = esc(text).split('\n');
  let html = '';
  let depth = 0;
  for (const raw of lines) {
    const m = raw.match(/^(\s*)- (.*)$/);
    const want = m ? (m[1].length >= 2 ? 2 : 1) : 0;
    while (depth < want) { html += '<ul>'; depth++; }
    while (depth > want) { html += '</ul>'; depth--; }
    const body = (m ? m[2] : raw).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
    html += m ? `<li>${body}</li>` : body ? `<p style="margin:4px 0">${body}</p>` : '';
  }
  while (depth-- > 0) html += '</ul>';
  return html;
}

// ------------------------------------------------------------------ loading
async function loadSamples() {
  try {
    const idx = await (await fetch('samples/index.json', { cache: 'no-store' })).json();
    for (const s of idx.samples) {
      const h = await (await fetch(`samples/${s.file}`)).json();
      addOrder(h, s.title);
    }
  } catch (e) {
    toast(`Could not load samples: ${e.message}. Serve the folder over HTTP (see README).`, 6000);
  }
}

async function loadSeedMemory() {
  try {
    const seed = await (await fetch('memory/seed-memory.json', { cache: 'no-store' })).json();
    store.seed(seed);
  } catch { /* optional */ }
}

function addOrder(history, file) {
  const problem = orderFormatProblem(history);
  if (problem) throw new Error(`Not a readable order history: ${problem}`);
  const id = history.orderId || `ORDER-${S.orders.size + 1}`;
  S.orders.set(id, { history, file, result: null, timeline: null, error: null });
  if (!S.selected) S.selected = id;
  return id;
}

async function handleFiles(files) {
  let added = 0;
  let last = null;
  for (const f of files) {
    try {
      const h = JSON.parse(await f.text());
      last = addOrder(h, f.name.replace(/\.json$/i, ''));
      added++;
    } catch (e) { toast(`${f.name}: ${e.message}`, 5000); }
  }
  if (last) S.selected = last;
  render();
  if (added) {
    toast(`${added} order histor${added === 1 ? 'y' : 'ies'} loaded`);
    if (!usingModel()) await scoreAll();
    else if (last) await ensureScored(last);
  }
}

// ------------------------------------------------------------------ scoring
async function rescore(orderId) {
  const o = S.orders.get(orderId);
  if (!o) return;
  S.busy.add(orderId);
  render();
  try {
    const { result, timeline } = await scoreOrder(o.history, { settings: usingModel() ? S.settings : { provider: 'offline' }, store });
    Object.assign(o, { result, timeline, error: null });
    if (usingModel()) cacheResult(orderId, o);
  } catch (e) {
    o.error = e.message;
    toast(e.message, 6000);
  } finally {
    S.busy.delete(orderId);
    render();
  }
}

async function scoreAll(ids = [...S.orders.keys()]) {
  // live calls run a few at a time, the open order first
  const queue = [...ids].sort((a, b) => (a === S.selected ? -1 : b === S.selected ? 1 : 0));
  const workers = Array.from({ length: usingModel() ? 3 : 1 }, async () => { while (queue.length) await rescore(queue.shift()); });
  await Promise.all(workers);
}

/** With a key set: reuse cached live results and score every other order live. */
async function scoreLiveWhereNeeded() {
  applyCache();
  render();
  const todo = [...S.orders.entries()].filter(([, o]) => !o.result || o.result.engine?.provider === 'offline').map(([id]) => id);
  if (todo.length) await scoreAll(todo);
}

/** Show a cached live result if there is one; otherwise score the order (live when a key is set). */
async function ensureScored(id) {
  const o = S.orders.get(id);
  if (!o || S.busy.has(id)) return;
  if (usingModel()) {
    const r = cachedResult(id, o);
    if (r) { o.result = r; render(); return; }
    if (o.result?.engine?.provider !== 'offline' && o.result) return;
    await rescore(id);
  } else if (!o.result) {
    await rescore(id);
  }
}

// ------------------------------------------------------------------ render
function render() {
  renderBadge();
  renderSidebar();
  renderMain();
}

function renderBadge() {
  const s = S.settings;
  $('#engineBadge').textContent = usingModel() ? `Engine: ${engineLabel(s)}` : needsKey() ? `Engine: ${providerName(s)} (not connected) · offline preview` : 'Engine: offline heuristic';
}

function renderSidebar() {
  const ul = $('#orderList');
  if (!S.orders.size) { ul.innerHTML = '<li class="empty">No orders yet</li>'; return; }
  ul.innerHTML = [...S.orders.entries()].map(([id, o]) => {
    const r = o.result;
    const chip = S.busy.has(id) ? '<span class="spinner dark"></span>' : r ? `<span class="chip ${r.band}">${r.overallScore}</span>` : o.error ? '<span class="chip">error</span>' : '<span class="chip">–</span>';
    return `<li><button class="order-item ${id === S.selected ? 'active' : ''}" data-order="${esc(id)}"><span class="oid">${esc(id)}</span>${chip}<span class="ometa">${esc(o.file || '')}</span></button></li>`;
  }).join('');
}

function renderMain() {
  const main = $('#main');
  const o = S.orders.get(S.selected);
  if (!o) {
    main.innerHTML = `<div class="card empty"><h3>Upload an order history to score it</h3><p>Or <button class="link" data-action="samples">load the sample orders</button>.</p></div>`;
    return;
  }
  const r = o.result;
  const busy = S.busy.has(S.selected);
  const p = r?.profile;
  const connect = needsKey() ? `<div class="card connect"><div><b>Connect ${esc(providerName())} to score with the live model.</b> Until then you are seeing the offline heuristic preview. Add your API key in Settings, or switch to another provider there. The key stays in this browser and goes only to the provider you chose.</div><button class="btn primary" data-action="open-settings">Open Settings</button></div>` : '';
  const head = `
    <div class="order-head">
      <div>
        <h2>${esc(S.selected)}</h2>
        <div class="meta">${p ? `${esc(p.passengers.join(', '))} · ${esc(p.journeys.join(' / '))} · ${p.versionCount} versions · created ${esc(fmtDate(p.createdAt))}` : esc(o.file || '')}</div>
      </div>
      <div class="actions">
        <button class="btn primary" data-action="rescore" ${busy ? 'disabled' : ''}>${busy ? '<span class="spinner"></span> Scoring…' : r ? 'Re-score' : 'Score order'}</button>
      </div>
    </div>`;
  if (!r) {
    main.innerHTML = connect + head + `<div class="card empty">${busy ? (usingModel() ? `Scoring with ${esc(S.settings.model)}… this can take a minute.` : 'Scoring…') : o.error ? `Scoring failed: ${esc(o.error)}` : 'Not scored yet. Click <b>Score order</b>.'}</div>`;
    return;
  }
  const prev = r.previous;
  const hero = `
    <div class="card hero">
      <span class="label">Order experience score</span>
      <div class="score">${r.overallScore}<small> / 100</small></div>
      <span class="band ${r.band}"><span class="dot"></span>${r.band}</span>
      ${prev ? `<span class="delta">Previous run: ${prev.overallScore} (${esc(prev.engine.provider)}) → ${r.overallScore - prev.overallScore === 0 ? 'unchanged' : sign(r.overallScore - prev.overallScore)}</span>` : ''}
      <p class="summary">${esc(r.summary)}</p>
      <span class="delta">Engine: ${esc(r.engine.provider)} / ${esc(r.engine.model)}${r.engine.effort ? ` (effort ${esc(r.engine.effort)})` : ""} · confidence ${esc(r.confidence)} · memory used: ${r.memorySnapshot?.length || 0}</span>
    </div>`;
  const chart = `
    <div class="card chart-card">
      <h3>How the score was built</h3>
      <p class="cap">Baseline ${r.baseline}, then every event that moved the score, in version order. Hover a bar for details; click it to jump to the event.</p>
      <div class="legend"><span><i style="background:var(--neutral-bar)"></i>Baseline / final</span><span><i style="background:var(--pos)"></i>Raised score (+)</span><span><i style="background:var(--neg)"></i>Lowered score (−)</span></div>
      ${waterfallSvg(r)}
    </div>`;
  const warn = r.warnings?.length ? `<div class="warnings"><b>Checks on the model output</b><ul>${r.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : '';
  const pending = store.feedback.filter((f) => f.decision === 'NEEDS_REVIEW').length;
  const tabs = [
    ['timeline', 'Event timeline', r.events.length],
    ['ask', 'Ask (traceability)', null],
    ['feedback', 'Feedback & eval gate', pending || null],
    ['memory', 'Memory', store.activeMemory().length],
    ['raw', 'Order data', null],
  ];
  main.innerHTML = connect + head + `<div class="score-row">${hero}${chart}</div>` + warn +
    `<div class="tabs" role="tablist">${tabs.map(([k, l, c]) => `<button class="tab ${S.tab === k ? 'active' : ''}" data-tab="${k}" role="tab">${l}${c != null ? `<span class="count">${c}</span>` : ''}</button>`).join('')}</div>` +
    `<div id="tabBody">${renderTab(o)}</div>`;
  if (S.tab === 'ask') { const log = $('.chat-log'); if (log) log.scrollTop = log.scrollHeight; }
}

function renderTab(o) {
  switch (S.tab) {
    case 'ask': return renderAsk(o);
    case 'feedback': return renderFeedbackTab(o);
    case 'memory': return renderMemory();
    case 'raw': return renderRaw(o);
    default: return renderTimeline(o);
  }
}

function renderTimeline(o) {
  const r = o.result;
  const byVersion = new Map();
  for (const e of r.events) {
    const k = e.version ?? 'memory';
    if (!byVersion.has(k)) byVersion.set(k, []);
    byVersion.get(k).push(e);
  }
  return [...byVersion.entries()].map(([v, evs]) => {
    const net = Math.round(evs.reduce((s, e) => s + e.impact, 0) * 10) / 10;
    return `<section class="version">
      <div class="version-tag"><div class="vn">${v === 'memory' ? 'Memory' : `v${v}`}</div><div class="vt">${esc(fmtDate(evs[0].timestamp))}</div><div class="vt">${esc(evs[0].changeType || '')}</div><div class="vnet impact ${cls(net)}" style="font-size:12px;padding:2px 0">${sign(net)}</div></div>
      <div class="events">${evs.map((e) => renderEvent(o, e)).join('')}</div>
    </section>`;
  }).join('');
}

function renderEvent(o, e) {
  const r = o.result;
  const evRows = (e.evidence || []).map((x) => {
    const ok = resolvePath(o.history, x.path).ok;
    const cited = !e.citedPaths || e.citedPaths.includes(x.path);
    return `<tr><td class="mono">${ok ? '<span class="ok" title="Resolves on the order">✓</span>' : '<span class="bad" title="Not found">✗</span>'} ${esc(x.path)}${e.citedPaths && cited ? ' <span class="mem-tag" style="background:#e8f1fc;color:#1d5fa8;border-color:#c9dcf6">cited</span>' : ''}</td><td>${x.label ? `<b>${esc(x.label)}:</b> ` : ''}${esc(shortVal(x.value))}</td></tr>`;
  }).join('');
  const fbOpen = S.openFeedback === e.id;
  return `<article class="card event" id="ev-${esc(e.id)}">
    <div class="impact ${cls(e.impact)}" aria-label="impact ${e.impact}">${sign(e.impact)}</div>
    <div>
      <h4>${esc(e.title)} <span class="cat">${esc(e.category)}</span>${(e.memoryApplied || []).map((m) => `<span class="mem-tag" title="Memory applied">${esc(m)}</span>`).join('')}</h4>
      <p class="desc">${esc(e.description)}</p>
      <ul class="factors">${(e.factors || []).map((f) => `<li><span class="pts">${sign(f.points)}</span><span>${esc(f.label)}</span></li>`).join('')}</ul>
      ${evRows ? `<details class="evidence"><summary>Evidence (${e.evidence.length} field${e.evidence.length === 1 ? '' : 's'} on the order)</summary><table class="ev-table">${evRows}</table></details>` : ''}
      <div class="event-actions">
        <button class="link" data-action="fb-toggle" data-event="${esc(e.id)}">${fbOpen ? 'Close feedback' : 'Give feedback on this event'}</button>
        <button class="link" data-action="ask-event" data-event="${esc(e.id)}">Ask why</button>
      </div>
      ${fbOpen ? feedbackForm(r, e) : ''}
      ${lastGateFor(r.orderId, e.id)}
    </div>
  </article>`;
}

function feedbackForm(r, e) {
  return `<form class="fb-form" data-fb-form data-event="${e ? esc(e.id) : ''}">
    <textarea name="text" required placeholder="${esc(e ? 'e.g. "Repeat calls about the same disruption should always be penalised more, by 2 points" or "For this order this event should be −8"' : 'e.g. "Overall this order should be around 60"')}"></textarea>
    <div class="row">
      ${e ? `<label>Target impact <input type="number" name="suggestedImpact" step="0.5" placeholder="${e.impact}"/></label>` : `<label>Target score <input type="number" name="suggestedOverall" min="0" max="100" placeholder="${r.overallScore}"/></label>`}
      <label>Reviewer <input type="text" name="reviewer" placeholder="your name" value="${esc(localStorage.getItem('oes.reviewer') || '')}"/></label>
      <span class="spacer"></span>
      <button class="btn primary small" type="submit">Submit to eval gate</button>
    </div>
  </form>`;
}

function lastGateFor(orderId, eventId) {
  const f = store.feedback.find((x) => x.orderId === orderId && x.eventId === eventId);
  return f && S.recentFeedback === f.id ? gateCard(f, true) : '';
}

const CHECK_LABELS = [
  ['specific', 'Specific?'],
  ['grounded', 'Grounded in fields?'],
  ['generalizable', 'Generalizable?'],
  ['actionable', 'Actionable?'],
  ['duplicate', 'Not a duplicate?'],
  ['contradiction', 'Not contradictory?'],
];

function gateCard(f, compact = false) {
  const checks = CHECK_LABELS.map(([k, l]) => {
    const c = f.checks[k];
    const info = k === 'generalizable' && !c.pass; // not failing: routes to exemplar
    return `<li><span class="ic ${c.pass ? 'ok' : info ? 'info' : 'no'}">${c.pass ? '✓' : info ? '↳' : '✗'}</span><span class="nm">${l}</span><span class="rs">${esc(c.reason)}</span></li>`;
  }).join('');
  const p = f.proposal;
  const prop = p ? `<div class="proposal"><b>${f.decision === 'ACCEPTED' ? `Stored as ${esc(f.memoryId)}` : 'Proposed memory'}:</b> ${p.kind === 'rule' ? `rule · ${esc(p.eventType)} · ${sign(p.adjustment)} pts${p.condition ? ` · when ${esc(describeCondition(p.condition))}` : ''}` : p.expectedOverall !== undefined ? `exemplar · ${esc(p.orderId)} overall = ${p.expectedOverall}` : `exemplar · ${esc(p.orderId)} v${p.version} ${esc(p.eventType)} = ${sign(p.expectedImpact)}`}${f.decision === 'ACCEPTED' ? ' — <button class="link" data-action="rescore">re-score to apply it</button>' : ''}</div>` : '';
  const review = f.decision === 'NEEDS_REVIEW' ? `<div class="toolbar" style="margin:10px 0 0"><button class="btn primary small" data-action="review-approve" data-fb="${esc(f.id)}">Approve & retire ${esc(f.checks.contradiction.ref || '')}</button><button class="btn danger small" data-action="review-reject" data-fb="${esc(f.id)}">Reject</button></div>` : '';
  return `<div class="card gate" ${compact ? 'style="margin-top:10px;box-shadow:none"' : ''}>
    <div class="gate-head"><div><div class="q">“${esc(f.text)}”</div><div class="meta">${esc(f.orderId)} · ${esc(f.eventId || 'overall')} ${f.eventTitle ? `(${esc(f.eventTitle)})` : ''} · ${esc(f.reviewer)} · ${esc(fmtDate(f.createdAt))} · judge: ${esc(f.judge)}${f.judgeError ? ` (model judge failed: ${esc(f.judgeError)})` : ''}</div></div>
    <span class="decision ${f.decision}">${f.decision === 'ACCEPTED' ? '✓ Accepted' : f.decision === 'REJECTED' ? `✗ Rejected${f.note === 'duplicate' ? ' (duplicate)' : ''}` : '⚠ Needs review'}</span></div>
    <ul class="checks">${checks}</ul>${prop}${review}
  </div>`;
}

function renderAsk(o) {
  const log = S.chat[S.selected] || [];
  const sugg = ['How was the score calculated?', 'Which event hurt the score most?', `What happened in v${Math.min(3, o.result.profile.versionCount)}?`, 'Which memory rules were applied?', 'What changed since the previous run?', 'Show the evidence behind each event'];
  return `<div class="chat">
    <div class="suggestions">${sugg.map((s) => `<button data-action="ask-suggest">${esc(s)}</button>`).join('')}</div>
    <div class="chat-log">${log.length ? log.map((m) => `<div class="msg ${m.role}">${m.role === 'assistant' ? md(m.text) : esc(m.text)}${m.role === 'assistant' ? `<div class="by">${esc(m.engine)}</div>` : ''}</div>`).join('') : `<div class="empty">Ask anything about how ${esc(S.selected)} was scored. Answers cite order versions and evidence paths.${usingModel() ? '' : ' (Offline mode: answers come from a deterministic retriever. Configure a model in Settings for free-form answers.)'}</div>`}</div>
    <form class="chat-input" data-ask-form><input name="q" placeholder="e.g. Why did version 6 lower the score?" autocomplete="off" required /><button class="btn primary" type="submit">Ask</button></form>
  </div>`;
}

function renderFeedbackTab(o) {
  const r = o.result;
  const items = store.feedback;
  const options = ['<option value="">Overall score</option>', ...r.events.map((e) => `<option value="${esc(e.id)}">${esc(`v${e.version} · ${e.title} (${sign(e.impact)})`)}</option>`)].join('');
  return `<div class="card gate-explainer">
      <b>Human feedback → feedback and eval gate → memory.</b> Feedback changes future scores only if it passes the gate:
      <ol><li><b>Specific</b>: says what should change, and in which direction or by how much.</li><li><b>Grounded</b>: every version, flight, code, field and amount it mentions exists on the order.</li><li><b>Generalizable</b>: a pattern becomes a <i>rule</i> for all similar events. A one-off becomes an <i>exemplar</i> for this order only.</li><li><b>Actionable</b>: maps to an event type plus a points adjustment, or to a target impact or score.</li><li><b>Not duplicate or contradictory</b>: duplicates are rejected. Conflicts with existing memory go to a human reviewer.</li></ol>
      ${usingModel() ? 'A model judge reviews each item alongside the deterministic checks. The stricter verdict wins.' : 'Offline: deterministic checks only. Configure a model to add a model judge.'}
    </div>
    <div class="card" style="padding:14px 16px;margin-bottom:16px">
      <h3 style="font-size:14px">New feedback on ${esc(r.orderId)}</h3>
      <form class="fb-form" data-fb-form data-event="" style="background:none;padding:8px 0 0">
        <div class="row"><label>Target <select name="eventId" data-target-select>${options}</select></label></div>
        <textarea name="text" required placeholder="e.g. Whenever a schedule change is announced with less than 24 hours notice it should be penalised more, by 3 points"></textarea>
        <div class="row"><label>Target impact / score <input type="number" name="suggested" step="0.5"/></label>
        <label>Reviewer <input type="text" name="reviewer" value="${esc(localStorage.getItem('oes.reviewer') || '')}"/></label><span class="spacer"></span>
        <button class="btn primary small" type="submit">Submit to eval gate</button></div>
      </form>
    </div>
    <h3 style="font-size:14px;margin:0 0 10px">Gate log (${items.length})</h3>
    ${items.length ? items.map((f) => gateCard(f)).join('') : '<div class="card empty">No feedback yet.</div>'}`;
}

function renderMemory() {
  const mem = store.memory;
  const rows = mem.map((m) => `<tr class="${m.status}">
      <td class="mono">${esc(m.id)}</td>
      <td>${esc(m.kind)}</td>
      <td>${esc(m.eventType || 'overall')}${m.condition ? `<div class="muted" style="font-size:12px">when ${esc(describeCondition(m.condition))}</div>` : ''}</td>
      <td style="font-variant-numeric:tabular-nums">${m.kind === 'rule' ? `${sign(m.adjustment)} pts` : m.expectedOverall !== undefined && m.expectedOverall !== null ? `score = ${m.expectedOverall}` : `v${m.version} = ${sign(m.expectedImpact)}`}${m.kind === 'exemplar' ? `<div class="muted" style="font-size:12px">${esc(m.orderId)}</div>` : ''}</td>
      <td>${esc(m.text)}<div class="muted" style="font-size:12px">from ${esc(m.source?.feedbackId || 'seed')} · ${esc(m.source?.reviewer || '')} · ${esc(fmtDate(m.createdAt))}</div></td>
      <td>${esc(m.status)}</td>
      <td style="white-space:nowrap"><button class="link" data-action="mem-toggle" data-mem="${esc(m.id)}">${m.status === 'active' ? 'Retire' : 'Activate'}</button> · <button class="link" data-action="mem-delete" data-mem="${esc(m.id)}" style="color:#a52c2c">Delete</button></td>
    </tr>`).join('');
  return `<div class="loop"><span>Order history</span><b>→</b><span>Frontier model</span><b>→</b><span>Contextual score</span><b>→</b><span>Human feedback</span><b>→</b><span>Feedback &amp; eval gate</span><b>→</b><span>Memory</span><b>↺ back to the model</b></div>
    <p class="muted" style="margin-top:0">Active memory goes into every scoring prompt, and the offline engine applies it as well. Rules apply to matching events on every order. Exemplars apply to one order and act as worked examples for the model. Export the memory and commit it as <code>memory/seed-memory.json</code>, so learned behaviour is versioned and reviewed in GitHub.</p>
    <div class="toolbar">
      <button class="btn primary small" data-action="rescore-all">Re-score all orders with current memory${usingModel() ? ' (live model calls)' : ''}</button>
      <button class="btn ghost small" data-action="mem-export">Export memory JSON</button>
      <label class="btn ghost small" for="memImport">Import memory JSON</label><input id="memImport" type="file" accept=".json" hidden />
      <span class="spacer"></span>
      <button class="btn danger small" data-action="mem-reset">Reset memory &amp; history</button>
    </div>
    ${mem.length ? `<div class="card" style="overflow:auto"><table class="mem"><thead><tr><th>Id</th><th>Kind</th><th>Event type</th><th>Effect</th><th>Guidance &amp; provenance</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="card empty">Memory is empty. Feedback that passes the eval gate shows up here.</div>'}`;
}

function renderRaw(o) {
  const versions = getVersions(o.history);
  const g = versions.find((x) => x.orderVersionNumber === S.rawVersion) || versions[0];
  return `<div class="raw">
    <div class="ver-list">${versions.map((x) => `<button data-action="raw-version" data-v="${x.orderVersionNumber}" class="${x === g ? 'active' : ''}">v${x.orderVersionNumber} · ${esc(x.changeOperation?.[0]?.changeTypeCode || '')}<div class="muted" style="font-size:11.5px">${esc(fmtDate(x.changeOperation?.[0]?.new?.order?.lastModifiedInfo?.dateTime))}</div></button>`).join('')}</div>
    <div><pre>${esc(JSON.stringify(g.changeOperation, null, 2))}</pre>
    ${o.history.orderSummary ? `<div class="card ref-summary"><b>Reference narrative in the file</b> (orderSummary, which the scorer never reads): ${esc(o.history.orderSummary)}</div>` : ''}</div>
  </div>`;
}

// ------------------------------------------------------------------ actions
async function submitFeedback(form) {
  const o = S.orders.get(S.selected);
  const fd = new FormData(form);
  const eventId = fd.get('eventId') ?? form.dataset.event ?? '';
  const num = (v) => (v === null || v === '' ? null : Number(v));
  const fb = { text: String(fd.get('text') || '').trim(), eventId: eventId || null, reviewer: String(fd.get('reviewer') || '').trim() || 'anonymous' };
  if (fd.has('suggested')) { if (eventId) fb.suggestedImpact = num(fd.get('suggested')); else fb.suggestedOverall = num(fd.get('suggested')); }
  if (fd.has('suggestedImpact')) fb.suggestedImpact = num(fd.get('suggestedImpact'));
  if (fd.has('suggestedOverall')) fb.suggestedOverall = num(fd.get('suggestedOverall'));
  if (fb.reviewer !== 'anonymous') localStorage.setItem('oes.reviewer', fb.reviewer);
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span> Evaluating…';
  try {
    const entry = await evaluateFeedback(fb, { history: o.history, result: o.result, store, settings: usingModel() ? S.settings : null });
    S.recentFeedback = entry.id;
    toast(entry.decision === 'ACCEPTED' ? `Accepted into memory as ${entry.memoryId}. Re-score to apply it.` : entry.decision === 'REJECTED' ? 'Rejected by the eval gate. See the reasons.' : 'Conflicts with existing memory: a reviewer needs to decide.', 4500);
  } catch (e) {
    toast(e.message, 6000);
  }
  render();
}

async function ask(question) {
  const o = S.orders.get(S.selected);
  const log = (S.chat[S.selected] ||= []);
  log.push({ role: 'user', text: question });
  log.push({ role: 'assistant', text: '…', engine: 'thinking' });
  S.tab = 'ask';
  render();
  try {
    const th = S.threads[S.selected];
    const thread = th && th.scoredAt === o.result.scoredAt ? th.messages : [];
    const ans = await answerQuestion(question, { result: o.result, store, settings: usingModel() ? S.settings : null, thread });
    if (ans.engine !== 'offline') S.threads[S.selected] = { scoredAt: o.result.scoredAt, messages: ans.thread };
    log[log.length - 1] = { role: 'assistant', text: ans.text, engine: ans.engine === 'offline' ? 'offline retriever' : ans.engine };
  } catch (e) {
    log[log.length - 1] = { role: 'assistant', text: `Error: ${e.message}`, engine: 'error' };
  }
  render();
}

document.addEventListener('click', async (ev) => {
  const t = ev.target.closest('[data-order],[data-tab],[data-action],[data-event].hit');
  if (!t) return;
  if (t.dataset.order) { S.selected = t.dataset.order; S.openFeedback = null; S.rawVersion = 1; render(); ensureScored(S.selected); return; }
  if (t.dataset.tab) { S.tab = t.dataset.tab; render(); return; }
  if (t.classList?.contains('hit') && t.dataset.event) {
    S.tab = 'timeline';
    render();
    const el = document.getElementById(`ev-${t.dataset.event}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el?.animate([{ boxShadow: '0 0 0 3px #1f859766' }, { boxShadow: '0 0 0 0 transparent' }], { duration: 1400 });
    return;
  }
  const a = t.dataset.action;
  switch (a) {
    case 'samples': await loadSamples(); render(); await (usingModel() ? scoreLiveWhereNeeded() : scoreAll()); break;
    case 'open-settings': openSettings(); break;
    case 'rescore': await rescore(S.selected); break;
    case 'rescore-all': await scoreAll(); toast('Re-scored with current memory'); break;
    case 'fb-toggle': S.openFeedback = S.openFeedback === t.dataset.event ? null : t.dataset.event; S.recentFeedback = null; render(); break;
    case 'ask-event': { const e = S.orders.get(S.selected).result.events.find((x) => x.id === t.dataset.event); await ask(`Why did v${e.version} "${e.title}" get ${sign(e.impact)} points? Show the evidence.`); break; }
    case 'ask-suggest': await ask(t.textContent); break;
    case 'review-approve': resolveReview(store, t.dataset.fb, true); toast('Approved and stored in memory. Re-score to apply it.'); render(); break;
    case 'review-reject': resolveReview(store, t.dataset.fb, false); render(); break;
    case 'mem-toggle': { const m = store.memory.find((x) => x.id === t.dataset.mem); store.updateMemory(m.id, { status: m.status === 'active' ? 'retired' : 'active' }); render(); break; }
    case 'mem-delete': if (confirm(`Delete ${t.dataset.mem}?`)) { store.removeMemory(t.dataset.mem); render(); } break;
    case 'mem-export': {
      const blob = new Blob([store.exportJson()], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      Object.assign(document.createElement('a'), { href: url, download: 'seed-memory.json' }).click();
      URL.revokeObjectURL(url);
      break;
    }
    case 'mem-reset': if (confirm('Clear all memory, the feedback log and score history in this browser?')) { store.reset(); await loadSeedMemory(); await scoreAll(); } break;
    case 'raw-version': S.rawVersion = Number(t.dataset.v); render(); break;
    default:
  }
});

document.addEventListener('submit', async (ev) => {
  const f = ev.target;
  if (f.matches('[data-fb-form]')) { ev.preventDefault(); await submitFeedback(f); }
  if (f.matches('[data-ask-form]')) { ev.preventDefault(); const q = new FormData(f).get('q'); if (q) await ask(String(q)); }
});

document.addEventListener('change', async (ev) => {
  if (ev.target.id === 'fileInput') { await handleFiles([...ev.target.files]); ev.target.value = ''; }
  if (ev.target.id === 'memImport') {
    try { const n = store.importJson(await ev.target.files[0].text()); toast(`Imported ${n} memory item(s)`); render(); } catch (e) { toast(e.message, 5000); }
    ev.target.value = '';
  }
});

// tooltip for chart bars
const tip = $('#tooltip');
document.addEventListener('mousemove', (ev) => {
  const h = ev.target.closest?.('[data-tip]');
  if (!h) { tip.hidden = true; return; }
  tip.textContent = h.dataset.tip;
  tip.style.whiteSpace = 'pre-line';
  tip.hidden = false;
  const x = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
  tip.style.left = `${x}px`;
  tip.style.top = `${ev.clientY + 14}px`;
});

// drag & drop
const dz = $('#dropzone');
['dragenter', 'dragover'].forEach((n) => document.addEventListener(n, (e) => { e.preventDefault(); dz.classList.add('over'); }));
['dragleave', 'drop'].forEach((n) => document.addEventListener(n, (e) => { e.preventDefault(); if (n === 'drop' || e.target === dz) dz.classList.remove('over'); }));
document.addEventListener('drop', (e) => { const files = [...(e.dataTransfer?.files || [])].filter((f) => /json/i.test(f.type) || /\.json$/i.test(f.name)); if (files.length) handleFiles(files); });

$('#loadSamplesBtn').addEventListener('click', async () => { await loadSamples(); render(); await (usingModel() ? scoreLiveWhereNeeded() : scoreAll()); });
$('#scoreAllBtn').addEventListener('click', async () => { await scoreAll(); toast('Re-scored'); });

// ------------------------------------------------------------------ settings dialog
const dlg = $('#settingsDlg');
const sModel = modelPicker($('#sModelPick'), $('#sModel'), () => syncEffort());
/** The effort note says what the chosen Claude model is actually sent. */
function syncEffort() {
  const p = PROVIDERS[$('#sProvider').value];
  const model = sModel.get();
  const name = CLAUDE_MODELS.find((m) => m.id === model)?.name || model;
  const sent = p.effort ? effortFor(model, $('#sEffort').value) : null;
  $('#sEffort').disabled = !p.effort || !sent;
  $('#effortNote').textContent = !p.effort ? '(Claude only)'
    : !sent ? `(${name} has no effort setting)`
    : sent !== $('#sEffort').value ? `(${name} uses ${sent})` : '(how hard Claude thinks)';
}
$('#sEffort').addEventListener('change', syncEffort);
function fillModels(provider, keep) {
  const p = PROVIDERS[provider];
  const listed = keep && S.modelCache?.[provider] ? S.modelCache[provider] : p.models;
  if (!keep) $('#sModel').value = p.models[0] || '';
  sModel.setOptions(listed);
  $('#sModel').placeholder = provider === 'azure' ? 'Optional: the deployment is in the URL' : p.models.length ? '' : 'Type the model id, or click Load models';
  $('#sBase').placeholder = p.baseUrl || (p.needsBaseUrl ? 'Required' : '');
  if (!keep) { $('#sBase').value = ''; $('#sAuthHeader').value = ''; $('#sAuthPrefix').value = ''; }
  $('#baseOpt').textContent = p.needsBaseUrl ? '(required)' : '(optional; leave empty for the default)';
  $('#baseHint').textContent = p.baseUrlHint || '';
  $('#keyHint').textContent = p.keyHint ? `Where to get it: ${p.keyHint}` : '';
  $('#sKey').placeholder = p.keyOptional ? 'Not needed for this provider' : 'Stored only in this browser (localStorage)';
  const off = provider === 'offline';
  ['#sKey', '#sBase', '#testBtn', '#sMax', '#loadModelsBtn'].forEach((sel) => { $(sel).disabled = off; });
  sModel.disabled = off;
  $('#baseWrap').hidden = off;
  $('#authBox').hidden = p.api !== 'openai';
  if (p.customAuth && !keep) $('#authBox').open = false;
  syncEffort();
}
$('#sProvider').innerHTML = Object.entries(PROVIDERS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
$('#sEffort').innerHTML = EFFORTS.map((e) => `<option value="${e}">${e}</option>`).join('');
function openSettings() {
  $('#sProvider').value = S.settings.provider;
  $('#sModel').value = S.settings.model || '';
  $('#sKey').value = S.settings.apiKey || '';
  $('#sBase').value = S.settings.baseUrl || '';
  $('#sAuthHeader').value = S.settings.authHeader || '';
  $('#sAuthPrefix').value = S.settings.authPrefix || '';
  $('#sEffort').value = S.settings.effort || 'high';
  $('#sMax').value = S.settings.maxTokens || 16000;
  $('#testResult').textContent = '';
  fillModels(S.settings.provider, true);
  $('#authBox').open = !!(S.settings.authHeader || S.settings.authPrefix);
  dlg.showModal();
  if (needsKey()) $('#sKey').focus();
}
$('#settingsBtn').addEventListener('click', openSettings);
// Each provider keeps its own key, model and endpoint, so switching back and forth needs no re-typing.
const PROFILE_FIELDS = ['apiKey', 'model', 'baseUrl', 'authHeader', 'authPrefix'];
function profileFor(provider) {
  if (provider === S.settings.provider) return Object.fromEntries(PROFILE_FIELDS.map((f) => [f, S.settings[f] || '']));
  return S.settings.profiles?.[provider] || null;
}
$('#sProvider').addEventListener('change', (e) => {
  const provider = e.target.value;
  fillModels(provider, false);
  const saved = profileFor(provider);
  $('#sKey').value = saved?.apiKey || '';
  if (saved) {
    if (saved.model) sModel.set(saved.model);
    $('#sBase').value = saved.baseUrl || ''; $('#sAuthHeader').value = saved.authHeader || ''; $('#sAuthPrefix').value = saved.authPrefix || '';
    $('#authBox').open = !!(saved.authHeader || saved.authPrefix);
  }
  syncEffort();
  $('#testResult').textContent = saved?.apiKey ? `Using the key saved for ${PROVIDERS[provider].label.split(' (')[0]}.` : '';
});
const formSettings = () => {
  const provider = $('#sProvider').value;
  const maxTokens = Math.max(1024, Number($('#sMax').value) || 16000);
  return {
    ...S.settings, provider, model: $('#sModel').value.trim(), apiKey: $('#sKey').value.trim(), baseUrl: $('#sBase').value.trim(),
    authHeader: $('#sAuthHeader').value.trim(), authPrefix: $('#sAuthPrefix').value.trim(),
    effort: $('#sEffort').value, maxTokens, maxTokensChosen: maxTokens !== 16000, offlineChosen: provider === 'offline', providersVersion: 2,
  };
};
/** Remember the outgoing provider's details under profiles, so it can be switched back to later. */
function withProfiles(prev, next) {
  const profiles = { ...(prev.profiles || {}) };
  const keep = (s) => { if (s.provider && s.provider !== 'offline') profiles[s.provider] = Object.fromEntries(PROFILE_FIELDS.map((f) => [f, s[f] || ''])); };
  keep(prev); keep(next);
  return { ...next, profiles };
}
/** Settings that cannot work: returns a message, or '' when they look complete. */
function settingsProblem(s) {
  const p = PROVIDERS[s.provider];
  if (p.api === 'offline') return '';
  if (p.needsBaseUrl && !s.baseUrl) return `${p.label.split(' (')[0]} needs an endpoint URL.`;
  if (s.baseUrl) { const bad = endpointProblem(s.baseUrl); if (bad) return bad; }
  if (p.api === 'openai' && !s.model && s.provider !== 'azure' && (s.apiKey || p.keyOptional)) return 'Choose a model: type its id or click Load models.';
  return '';
}
$('#loadModelsBtn').addEventListener('click', async () => {
  const s = formSettings();
  const problem = !s.apiKey && !PROVIDERS[s.provider].keyOptional ? 'Enter the API key first.' : PROVIDERS[s.provider].needsBaseUrl && !s.baseUrl ? 'Enter the endpoint URL first.' : endpointProblem(s.baseUrl);
  if (problem) { $('#testResult').textContent = `✗ ${problem}`; return; }
  $('#testResult').textContent = 'Loading models…';
  try {
    const ids = await listModels(s);
    S.modelCache = { ...(S.modelCache || {}), [s.provider]: ids };
    if (!sModel.get() && ids.length) $('#sModel').value = ids[0];
    sModel.setOptions(ids);
    syncEffort();
    $('#testResult').textContent = ids.length ? `✓ ${ids.length} models available. Pick one in the Model list.` : 'The provider returned no models. Type the model id instead.';
  } catch (e) { $('#testResult').textContent = `✗ Could not list models: ${e.message} You can still type the model id.`; }
});
$('#testBtn').addEventListener('click', async () => {
  const s = formSettings();
  const problem = settingsProblem(s) || (!s.apiKey && !PROVIDERS[s.provider].keyOptional ? 'Enter the API key first.' : '');
  if (problem) { $('#testResult').textContent = `✗ ${problem}`; return; }
  $('#testResult').textContent = 'Testing…';
  try {
    const r = await callModel({ ...s, maxTokens: 2048 }, { system: 'Reply with the single word OK.', messages: [{ role: 'user', content: 'ping' }], effort: 'low' });
    $('#testResult').textContent = `✓ Connected to ${r.model || s.model}. Reply: ${(r.text || '').slice(0, 40)}`;
  } catch (e) { $('#testResult').textContent = `✗ ${e.message}`; }
});
$('#saveSettings').addEventListener('click', (e) => {
  const problem = settingsProblem(formSettings());
  if (problem) { e.preventDefault(); $('#testResult').textContent = `✗ ${problem}`; }
});
const engineKey = (s) => JSON.stringify([s.provider, s.model, s.effort, s.apiKey, s.baseUrl, s.authHeader, s.authPrefix]);
dlg.addEventListener('close', async () => {
  if (dlg.returnValue !== 'save') return;
  const before = engineKey(S.settings);
  S.settings = withProfiles(S.settings, formSettings());
  saveSettings();
  render();
  if (needsKey()) { toast('Add an API key to score with the live model. Showing the offline preview for now.', 5000); return; }
  if (before === engineKey(S.settings)) return;
  if (usingModel()) { toast(`Scoring with ${engineLabel(S.settings)}…`); await scoreLiveWhereNeeded(); }
  else { toast('Switched to offline scoring.'); await scoreAll(); }
});

// ------------------------------------------------------------------ boot
(async function boot() {
  render();
  await loadSeedMemory();
  await loadSamples();
  render();
  if (!usingModel()) {
    await scoreAll(); // offline engine, or the offline preview until a model is connected
    if (needsKey() && !sessionStorage.getItem('oes.askedKey')) { sessionStorage.setItem('oes.askedKey', '1'); openSettings(); }
    return;
  }
  // Live model: reuse cached results, give the rest an instant offline preview, then score them live.
  applyCache();
  const { scoreHeuristic } = await import('./heuristic.js');
  const { extractTimeline } = await import('./extractor.js');
  for (const o of S.orders.values()) {
    if (o.result) continue;
    o.timeline = extractTimeline(o.history);
    o.result = { ...scoreHeuristic(o.timeline, store.activeMemory()), profile: o.timeline.profile };
    o.result.summary = `Offline preview while ${S.settings.model} scores this order…`;
  }
  render();
  await scoreLiveWhereNeeded();
})();

// expose for debugging in the console
window.OES = { S, store, EVENT_TYPES };
