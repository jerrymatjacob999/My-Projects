// Orchestrates: order history -> event timeline -> (frontier model | offline engine) -> contextual
// score, then checks that every cited evidence path really exists on the order.

import { extractTimeline } from './extractor.js';
import { scoreHeuristic, keyDrivers, BASELINE } from './heuristic.js';
import { callModel, SCORE_TOOL, scoringSystemPrompt, scoringUserMessage } from './llm.js';
import { resolvePath, clamp, bandFor } from './util.js';

export async function scoreOrder(history, { settings, store, fetchImpl } = {}) {
  const timeline = extractTimeline(history);
  const memory = store ? store.activeMemory() : [];
  let result;
  if (!settings || settings.provider === 'offline') {
    result = scoreHeuristic(timeline, memory);
  } else {
    result = await scoreWithModel(history, timeline, memory, { settings, store, fetchImpl });
  }
  result.scoredAt = new Date().toISOString();
  result.memorySnapshot = memory.map((m) => m.id);
  const prev = store?.previousRun(timeline.orderId);
  if (prev) result.previous = { overallScore: prev.overallScore, scoredAt: prev.scoredAt, engine: prev.engine };
  result.profile = timeline.profile;
  store?.recordRun(result);
  return { result, timeline };
}

async function scoreWithModel(history, timeline, memory, { settings, store, fetchImpl }) {
  const previous = store?.previousRun(timeline.orderId);
  const resp = await callModel(settings, {
    // settings.systemPrompt lets the evaluation harness A/B-test prompt variants
    system: settings.systemPrompt || scoringSystemPrompt(BASELINE),
    messages: [{ role: 'user', content: scoringUserMessage({ timeline, memory, previous, baseline: BASELINE }) }],
    tool: SCORE_TOOL,
  }, fetchImpl);
  const out = resp.json;
  if (!out || !Array.isArray(out.events)) throw new Error('The model did not return a structured score. Try again or switch to offline mode.');
  return mergeModelScore(history, timeline, out, settings, resp.usage, resp.model);
}

/** Combine model output with the extracted timeline and validate grounding. Exported for tests. */
export function mergeModelScore(history, timeline, out, settings, usage, servedModel) {
  const warnings = [];
  const model = settings.model || 'claude-opus-5-5';
  if (servedModel && !String(servedModel).startsWith(model)) warnings.push(`Requested ${model}, but the API answered with ${servedModel} (server-side fallback).`);
  const byId = new Map(out.events.map((e) => [e.eventId, e]));
  const events = timeline.events.map((e) => {
    const s = byId.get(e.id);
    if (!s) warnings.push(`The model did not score ${e.id} (${e.title}); it counts as 0.`);
    const paths = s?.evidencePaths?.length ? s.evidencePaths : [];
    const ungrounded = paths.filter((p) => !resolvePath(history, p).ok);
    if (ungrounded.length) warnings.push(`${e.id}: ${ungrounded.length} evidence path(s) cited by the model do not exist on the order and were dropped.`);
    return {
      ...e,
      impact: Number(s?.impact) || 0,
      rationale: s?.rationale || 'Not scored by the model.',
      factors: [{ points: Number(s?.impact) || 0, label: s?.rationale || 'n/a' }],
      citedPaths: paths.filter((p) => !ungrounded.includes(p)),
      ungroundedPaths: ungrounded,
      memoryApplied: s?.memoryApplied || [],
    };
  });
  for (const id of byId.keys()) if (!timeline.events.some((e) => e.id === id)) warnings.push(`The model scored unknown event id ${id}; ignored.`);

  (out.additionalEvents || []).forEach((a, i) => {
    const ok = (a.evidencePaths || []).filter((p) => resolvePath(history, p).ok);
    if (!ok.length) { warnings.push(`Model-proposed event "${a.title}" had no valid evidence and was rejected.`); return; }
    events.push({
      id: `m${a.version}-x${i + 1}`, version: a.version, type: 'MODEL_DETECTED', category: 'model', title: a.title, description: a.rationale,
      facts: {}, evidence: ok.map((p) => ({ path: p, value: resolvePath(history, p).value, label: 'Model-cited' })),
      impact: Number(a.impact) || 0, rationale: a.rationale, factors: [{ points: Number(a.impact) || 0, label: a.rationale }], memoryApplied: [], citedPaths: ok, ungroundedPaths: [],
    });
  });
  events.sort((a, b) => (a.version ?? 0) - (b.version ?? 0));

  const arithmetic = Math.round(clamp(BASELINE + events.reduce((s, e) => s + e.impact, 0), 0, 100));
  if (typeof out.overallScore === 'number' && Math.abs(out.overallScore - arithmetic) > 1) {
    warnings.push(`The model stated ${out.overallScore}, but its event impacts add up to ${arithmetic}. The app shows ${arithmetic} so every point traces back to an event.`);
  }
  return {
    orderId: timeline.orderId,
    engine: { provider: settings.provider, model: servedModel || model, ...(settings.provider === 'anthropic' ? { effort: settings.effort || 'high' } : {}) },
    baseline: BASELINE,
    overallScore: arithmetic,
    band: bandFor(arithmetic),
    confidence: out.confidence || 'medium',
    summary: out.summary || '',
    keyDrivers: out.keyDrivers?.length ? out.keyDrivers : keyDrivers(events),
    events,
    warnings,
    usage,
  };
}
