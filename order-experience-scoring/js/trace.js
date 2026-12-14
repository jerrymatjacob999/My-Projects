// Traceability Q&A: "why is the score 54?", "what happened in v3?", "which memory was applied?".
// With a model configured the question goes to the model with the full scored context.
// Offline, a deterministic retriever answers from the same data, with the same citations.

import { callModel, TRACE_SYSTEM, memoryForPrompt } from './llm.js';
import { detectEventType } from './gate.js';

const sign = (n) => (n > 0 ? `+${n}` : `${n}`);
const evLine = (e) => `- **v${e.version ?? '–'} ${e.title}** (${sign(e.impact)}): ${e.rationale}`;
const cite = (e, n = 3) => (e.evidence || []).slice(0, n).map((x) => `  - \`${x.path}\` = ${short(x.value)}`).join('\n');
const short = (v) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > 120 ? s.slice(0, 120) + '…' : s; };

export function answerOffline(question, { result, store }) {
  const q = question.toLowerCase();
  const events = result.events;
  const out = [];

  const vm = [...q.matchAll(/\bv(?:ersion)?\s?(\d{1,3})\b/g)].map((m) => Number(m[1]));
  if (vm.length) {
    for (const v of vm) {
      const evs = events.filter((e) => e.version === v);
      if (!evs.length) { out.push(`Version ${v} does not exist on ${result.orderId}.`); continue; }
      out.push(`**Version ${v}** (${evs[0].timestamp || 'no timestamp'}) produced ${evs.length} event(s), net ${sign(evs.reduce((s, e) => s + e.impact, 0))} points:`);
      for (const e of evs) { out.push(evLine(e)); out.push(`  ${e.description}`); out.push(cite(e)); }
    }
    return out.join('\n');
  }

  if (/how .*(calculat|comput|reach|arriv)|breakdown|add up|arithmetic|why .*score|explain .*score/.test(q)) {
    out.push(`**${result.overallScore}/100 (${result.band})** = baseline ${result.baseline} ${events.filter((e) => e.impact).map((e) => `${e.impact > 0 ? '+' : '−'} ${Math.abs(e.impact)} (v${e.version ?? '–'} ${e.title})`).join(' ')}${result.baseline + events.reduce((s, e) => s + e.impact, 0) !== result.overallScore ? ' (clamped to 0–100)' : ''}.`);
    out.push('');
    out.push(result.summary);
    const zero = events.filter((e) => !e.impact);
    if (zero.length) out.push(`\nNeutral events (0 points): ${zero.map((e) => `v${e.version} ${e.title}`).join(', ')}.`);
    return out.join('\n');
  }

  if (/memory|rule|exemplar|feedback|learn/.test(q)) {
    const applied = [...new Set(events.flatMap((e) => e.memoryApplied || []))];
    const mem = store.memory;
    if (!applied.length) out.push('No memory rules or exemplars changed this score.');
    else {
      out.push('Memory applied to this score:');
      for (const id of applied) {
        const m = mem.find((x) => x.id === id);
        const hit = events.filter((e) => (e.memoryApplied || []).includes(id));
        out.push(`- **${id}** (${m?.kind || '?'}, ${m?.kind === 'rule' ? sign(m.adjustment) + ' pts' : 'target ' + (m?.expectedImpact ?? m?.expectedOverall)}): "${m?.text || ''}". Applied to ${hit.map((e) => `v${e.version} ${e.title}`).join(', ')}. Source: feedback ${m?.source?.feedbackId || 'seed'} on ${m?.source?.orderId || 'n/a'}.`);
      }
    }
    out.push(`\nThe store holds ${store.activeMemory().length} active memory item(s) in total.`);
    return out.join('\n');
  }

  if (/previous|last time|history|changed since|before/.test(q)) {
    const runs = store.runs(result.orderId);
    if (runs.length < 2) return 'This order has only been scored once, so there is nothing to compare.';
    out.push('Scoring history for this order (newest first):');
    for (const r of runs) out.push(`- ${r.scoredAt}: **${r.overallScore}** using ${r.engine.provider}/${r.engine.model}, memory [${(r.memorySnapshot || []).join(', ') || 'none'}]`);
    const [a, b] = runs;
    const diffs = a.events.map((e) => ({ e, p: b.events.find((x) => x.id === e.id) })).filter(({ e, p }) => p && p.impact !== e.impact);
    if (diffs.length) { out.push('\nEvents whose impact changed in the latest run:'); for (const { e, p } of diffs) out.push(`- v${e.version} ${e.title}: ${sign(p.impact)} → ${sign(e.impact)}${e.memoryApplied?.length ? ` (memory ${e.memoryApplied.join(', ')})` : ''}`); }
    return out.join('\n');
  }

  const type = detectEventType(question);
  const wantsNeg = /hurt|worst|biggest|most negative|lowest|drag|reduc|lower|penal|negative|bad/.test(q);
  const wantsPos = /help|best|positive|improv|boost|raise|good|recover|compensat/.test(q);
  if (type) {
    const evs = events.filter((e) => e.type === type);
    if (evs.length) {
      out.push(`${evs.length} matching event(s):`);
      for (const e of evs) { out.push(evLine(e)); out.push(cite(e, 5)); }
      return out.join('\n');
    }
  }
  if (wantsNeg || wantsPos) {
    const list = events.filter((e) => (wantsNeg ? e.impact < 0 : e.impact > 0)).sort((a, b) => (wantsNeg ? a.impact - b.impact : b.impact - a.impact));
    if (!list.length) return wantsNeg ? 'No event lowered this score.' : 'No event raised this score.';
    out.push(wantsNeg ? 'Events that lowered the score, worst first:' : 'Events that raised the score, best first:');
    for (const e of list.slice(0, 4)) { out.push(evLine(e)); out.push(cite(e, 2)); }
    return out.join('\n');
  }
  if (/evidence|field|source|where|path|grounded/.test(q)) {
    out.push('Evidence behind each scored event:');
    for (const e of events.filter((x) => x.impact)) { out.push(`- **v${e.version} ${e.title}** (${sign(e.impact)})`); out.push(cite(e, 2)); }
    return out.join('\n');
  }
  return `${result.summary}\n\nTry asking: "How was the score calculated?", "What happened in v3?", "Which event hurt the score most?", "Which memory rules were applied?" or "Show the evidence for the refund".`;
}

/**
 * Answer with the model. `thread` is the API-level conversation for this order and this scoring run
 * (assistant turns kept exactly as the API returned them, thinking blocks included). Pass the
 * returned thread back on the next question.
 */
export async function answerQuestion(question, { result, store, settings, thread = [], fetchImpl }) {
  if (!settings || settings.provider === 'offline' || !settings.apiKey) return { text: answerOffline(question, { result, store }), engine: 'offline', thread };
  let messages;
  if (thread.length) {
    messages = [...thread, { role: 'user', content: question }];
  } else {
    const ctx = {
      orderId: result.orderId, profile: result.profile, baseline: result.baseline, overallScore: result.overallScore, band: result.band, summary: result.summary,
      engine: result.engine, warnings: result.warnings,
      events: result.events.map((e) => ({ id: e.id, version: e.version, timestamp: e.timestamp, type: e.type, title: e.title, description: e.description, impact: e.impact, rationale: e.rationale, memoryApplied: e.memoryApplied, evidence: (e.evidence || []).map((x) => ({ path: x.path, value: short(x.value) })) })),
      memory: store.memory.map((m) => ({ ...memoryForPrompt(m), status: m.status, source: m.source })),
      previousRuns: store.runs(result.orderId).slice(0, 3).map((r) => ({ scoredAt: r.scoredAt, overallScore: r.overallScore, engine: r.engine, events: r.events.map((e) => ({ id: e.id, impact: e.impact })) })),
    };
    messages = [{ role: 'user', content: `SCORING CONTEXT\n${JSON.stringify(ctx)}\n\nQUESTION\n${question}` }];
  }
  const resp = await callModel(settings, { system: TRACE_SYSTEM, messages, effort: 'medium' }, fetchImpl);
  return { text: resp.text || '(no answer)', engine: resp.model || settings.model, thread: [...messages, { role: 'assistant', content: resp.assistantContent ?? resp.text ?? '' }] };
}
