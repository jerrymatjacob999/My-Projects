// Scoring engines for the evaluation harness. Both go through the app's own scoreOrder(), so the
// eval measures exactly what the UI and CLI ship.

import { scoreOrder } from '../../js/scorer.js';
import { resolvePath } from '../../js/util.js';
import { PROVIDERS, endpointProblem, CLAUDE_MODELS, effortFor } from '../../js/llm.js';

/** USD per million tokens (input, output). Used for cost estimates and actual spend. */
export const PRICING = {
  'claude-fable-5-2': [8, 40], 'claude-fable-5-1': [10, 50], 'claude-fable-5': [10, 50],
  'claude-opus-5-5': [4, 20], 'claude-opus-5': [5, 25], 'claude-opus-4-8': [5, 25],
  'claude-sonnet-5-5': [2, 10], 'claude-sonnet-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5],
  ...Object.fromEntries(CLAUDE_MODELS.map((m) => [m.id, m.price])),
};

export function costUsd(model, usage) {
  const p = PRICING[model] || PRICING[String(model).replace(/-\d{8}$/, '')];
  if (!p || !usage) return 0;
  const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  return (input * p[0] + (usage.output_tokens || 0) * p[1]) / 1e6;
}

/** A read-only memory store: no previous runs, so every trial is independent (no anchoring). */
export function frozenStore(memory) {
  const active = (memory || []).filter((m) => m.status === 'active');
  return { activeMemory: () => active, previousRun: () => null, recordRun: () => {} };
}

const TRANSIENT = /API (408|409|429|500|502|503|504|529)\b|overloaded|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * engine: 'offline' or a provider id from js/llm.js PROVIDERS ('anthropic', 'openai', 'gemini',
 * 'azure', 'custom', …). Returns { id, settings, score(history) }.
 * score() never throws: errors are recorded on the trial so the ops KPI can count them.
 */
export function makeEngine({ engine = 'offline', model = 'claude-opus-5-5', effort = 'high', maxTokens = 16000, apiKey, baseUrl = '', authHeader = '', authPrefix = '', memory = [], systemPrompt, reference, fetchImpl, retries = 4, backoffMs = 2000 } = {}) {
  const store = frozenStore(memory);
  const p = PROVIDERS[engine];
  if (!p) throw new Error(`Unknown engine "${engine}". Use offline or one of: ${Object.keys(PROVIDERS).filter((k) => k !== 'offline').join(', ')}.`);
  const settings = engine === 'offline' ? { provider: 'offline' } : { provider: engine, apiKey, model, effort, maxTokens, baseUrl, authHeader, authPrefix, ...(systemPrompt ? { systemPrompt } : {}), ...(reference === false ? { reference: false } : {}) };
  if (engine !== 'offline' && !apiKey && !p.keyOptional) throw new Error(`The ${engine} engine needs an API key${p.env ? ` (${p.env} in the environment for the CLI)` : ''}.`);
  if (engine !== 'offline' && p.needsBaseUrl && !baseUrl) throw new Error(`The ${engine} engine needs an endpoint URL.`);
  if (engine !== 'offline' && endpointProblem(baseUrl)) throw new Error(endpointProblem(baseUrl));
  return {
    id: engine === 'offline' ? 'offline/heuristic-v1' : `${engine}/${model || 'default'}${p.effort && effortFor(model, effort) ? `/${effortFor(model, effort)}` : ''}${systemPrompt ? '/custom-prompt' : ''}`,
    settings,
    async score(history) {
      const t0 = Date.now();
      let lastErr;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const { result } = await scoreOrder(history, { settings, store, fetchImpl });
          return { result, latencyMs: Date.now() - t0, attempts: attempt + 1 };
        } catch (e) {
          lastErr = e;
          if (!TRANSIENT.test(e.message) || attempt === retries) break;
          await sleep(backoffMs * 2 ** attempt * (0.75 + Math.random() * 0.5));
        }
      }
      return { error: lastErr?.message || String(lastErr), latencyMs: Date.now() - t0 };
    },
  };
}

/** Compact, serialisable record of one scoring trial. */
export function trialRecord(history, out, { rationales = false } = {}) {
  if (out.error) return { error: out.error, latencyMs: out.latencyMs };
  const r = out.result;
  let paths = 0, resolved = 0;
  for (const e of r.events) {
    // offline: the extractor's evidence; model: the paths the model cited (ungrounded ones were dropped)
    const cited = e.citedPaths ? [...e.citedPaths, ...(e.ungroundedPaths || [])] : (e.evidence || []).map((x) => x.path);
    for (const p of cited) { paths++; if (resolvePath(history, p).ok) resolved++; }
  }
  return {
    score: r.overallScore,
    band: r.band,
    events: r.events.map((e) => (rationales ? [e.id, e.type, e.impact, String(e.rationale || '').slice(0, 400)] : [e.id, e.type, e.impact])),
    eventsWithEvidence: r.events.filter((e) => (e.citedPaths ? e.citedPaths.length : (e.evidence || []).length) > 0 || e.type === 'REVIEWER_CALIBRATION').length,
    evidence: { paths, resolved },
    memoryApplied: [...new Set(r.events.flatMap((e) => e.memoryApplied || []))].length,
    warnings: r.warnings || [],
    summary: r.summary,
    keyDrivers: r.keyDrivers,
    model: r.engine?.model,
    usage: r.usage ? { input_tokens: r.usage.input_tokens || 0, output_tokens: r.usage.output_tokens || 0, cache_read_input_tokens: r.usage.cache_read_input_tokens || 0, cache_creation_input_tokens: r.usage.cache_creation_input_tokens || 0 } : null,
    latencyMs: out.latencyMs,
    attempts: out.attempts,
  };
}

/** Assumed output tokens per scoring call (adaptive thinking + the tool call), by effort. */
export const OUT_TOKENS = { low: 1500, medium: 2500, high: 4000, xhigh: 6000, max: 9000 };
export const JUDGE_TOKENS = { input: 2500, output: 2500 };

/**
 * Cost estimate at list prices. inputTokens: measured mean per scoring call.
 * Returns { scoringCalls, judgeCalls, perCallUsd, totalUsd, outputTokensPerCall }.
 */
export function estimateRun({ engine, model, effort = 'high', judgeModel, orders, trials, perturbCount = 0, judge = false, inputTokens = 3000, customKpis = 0 }) {
  const scoringCalls = orders * (trials + perturbCount);
  const judgeCalls = judge ? orders : 0;
  const out = OUT_TOKENS[engine === 'anthropic' ? effortFor(model, effort) || 'low' : effort] || 4000;
  const [pi, po] = PRICING[model] || [0, 0];
  const [ji, jo] = PRICING[judgeModel || model] || [0, 0];
  const perCallUsd = engine === 'offline' ? 0 : (inputTokens * pi + out * po) / 1e6;
  const judgePer = ((JUDGE_TOKENS.input + 120 * customKpis) * ji + (JUDGE_TOKENS.output + 150 * customKpis) * jo) / 1e6;
  return { scoringCalls, judgeCalls, perCallUsd, judgePerCallUsd: judgePer, outputTokensPerCall: out, inputTokensPerCall: inputTokens, totalUsd: scoringCalls * perCallUsd + judgeCalls * judgePer, paidCalls: (engine === 'offline' ? 0 : scoringCalls) + judgeCalls };
}
