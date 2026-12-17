// Frontier-model providers. Runs in the browser (GitHub Pages) or in Node 18+ (CLI).
//  - anthropic: Claude Messages API (default). Structured output via a strict tool, adaptive thinking,
//               effort, and server-side refusal fallbacks
//  - openai:    any OpenAI-compatible /chat/completions endpoint (e.g. gpt-oss-120b on
//               Groq, OpenRouter, Together, or a self-hosted vLLM)

export const PROVIDERS = {
  anthropic: { label: 'Anthropic Claude (live)', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], baseUrl: 'https://api.anthropic.com' },
  openai: { label: 'OpenAI-compatible (gpt-oss-120b, …)', models: ['openai/gpt-oss-120b', 'gpt-oss-120b'], baseUrl: 'https://openrouter.ai/api/v1' },
  offline: { label: 'Offline heuristic (no model, fallback only)', models: ['heuristic-v1'] },
};

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Claude is the default engine. Without a key the app shows an offline preview and asks for one.
export const DEFAULT_SETTINGS = { provider: 'anthropic', apiKey: '', model: 'claude-opus-5-5', baseUrl: '', effort: 'high', temperature: 0, maxTokens: 16000 };

/**
 * Call the configured model.
 * @param {object} settings  provider settings
 * @param {object} req       { system, messages:[{role,content}], tool?: {name, description, schema}, effort? }
 * @returns {Promise<{ json?: object, text?: string, usage?: object, model?: string, assistantContent?: any }>}
 */
export async function callModel(settings, req, fetchImpl = globalThis.fetch) {
  if (!settings || settings.provider === 'offline') throw new Error('No model configured (offline mode).');
  if (!settings.apiKey) throw new Error('API key missing — open Settings.');
  if (settings.provider === 'anthropic') return callAnthropic(settings, req, fetchImpl);
  if (settings.provider === 'openai') return callOpenAI(settings, req, fetchImpl);
  throw new Error(`Unknown provider ${settings.provider}`);
}

// Current Claude models (Claude 5 family): adaptive thinking + effort; no sampling params.
const isClaude5 = (m) => /^claude-(fable|mythos|opus|sonnet|haiku)-5/.test(m);
// Models that accept server-side refusal fallbacks (fallbacks: "default").
const takesFallbacks = (m) => /^claude-(fable-5|opus-5|sonnet-5-5)/.test(m);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Strict tool schemas need additionalProperties:false on every object; type unions become anyOf. */
export function strictSchema(node) {
  if (Array.isArray(node)) return node.map(strictSchema);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, strictSchema(pv)])) : strictSchema(v);
  if (Array.isArray(out.type)) {
    const { type, description, ...rest } = out;
    return { ...(description ? { description } : {}), anyOf: type.map((t) => (t === 'null' ? { type: 'null' } : { type: t, ...rest })) };
  }
  if (out.type === 'object') out.additionalProperties = false;
  return out;
}

async function callAnthropic(s, req, fetchImpl) {
  const model = s.model || 'claude-opus-5-5';
  const url = `${(s.baseUrl || PROVIDERS.anthropic.baseUrl).replace(/\/$/, '')}/v1/messages`;
  const opt = { strict: !!req.tool, fallbacks: takesFallbacks(model) && !s.baseUrl };
  let messages = req.messages;
  let nudged = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const body = { model, max_tokens: s.maxTokens || 16000, system: req.system, messages };
    if (isClaude5(model)) {
      body.thinking = { type: 'adaptive' };
      body.output_config = { effort: req.effort || s.effort || 'high' };
    }
    if (req.tool) {
      // Forced tool_choice is rejected by Claude Opus 5.5 / Sonnet 5.5: use auto, name the tool in
      // the prompt, and let strict mode guarantee schema-valid arguments.
      body.tools = [{ name: req.tool.name, description: req.tool.description, input_schema: opt.strict ? strictSchema(req.tool.schema) : req.tool.schema, ...(opt.strict ? { strict: true } : {}) }];
      body.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
    }
    const headers = {
      'content-type': 'application/json',
      'x-api-key': s.apiKey,
      'anthropic-version': '2023-06-01',
      // required for calls straight from a browser (the key never leaves the user's machine)
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    if (opt.fallbacks) {
      // If Claude's safety classifiers decline the request, the API re-runs it on Anthropic's
      // recommended fallback model instead of returning a refusal.
      headers['anthropic-beta'] = FALLBACK_BETA;
      body.fallbacks = 'default';
    }
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || res.statusText;
      // degrade gracefully if an account or model does not take an optional feature
      if (res.status === 400 && opt.fallbacks && /fallback|beta/i.test(msg)) { opt.fallbacks = false; continue; }
      if (res.status === 400 && opt.strict && /strict|schema/i.test(msg)) { opt.strict = false; continue; }
      throw new Error(`Anthropic API ${res.status}: ${msg}`);
    }
    const content = data.content || [];
    if (data.stop_reason === 'refusal') {
      const cat = data.stop_details?.category;
      throw new Error(`Claude declined this request${cat ? ` (${cat})` : ''}. Try again, or use the offline engine for this order.`);
    }
    const toolUse = content.find((c) => c.type === 'tool_use' && (!req.tool || c.name === req.tool.name));
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (req.tool && !toolUse) {
      if (data.stop_reason === 'max_tokens') throw new Error(`Claude ran out of output tokens (max_tokens ${body.max_tokens}) before finishing. Raise "Max output tokens" in Settings or lower the effort.`);
      const parsed = safeJson(text);
      if (parsed) return { json: parsed, text, usage: data.usage, model: data.model, assistantContent: content };
      if (!nudged) {
        // tool_choice auto does not guarantee a call: ask once more, replaying the reply unchanged
        nudged = true;
        messages = [...messages, { role: 'assistant', content }, { role: 'user', content: `Submit your result now by calling the ${req.tool.name} tool.` }];
        continue;
      }
    }
    if (!req.tool && data.stop_reason === 'max_tokens' && !text) throw new Error(`Claude ran out of output tokens (max_tokens ${body.max_tokens}). Raise "Max output tokens" in Settings.`);
    return { json: toolUse?.input, text, usage: data.usage, model: data.model, assistantContent: content };
  }
  throw new Error('Claude did not return a structured result. Try again.');
}

async function callOpenAI(s, req, fetchImpl) {
  const body = {
    model: s.model || 'openai/gpt-oss-120b',
    max_tokens: s.maxTokens || 8000,
    temperature: s.temperature ?? 0,
    messages: [{ role: 'system', content: req.system }, ...req.messages],
  };
  if (req.tool) {
    body.tools = [{ type: 'function', function: { name: req.tool.name, description: req.tool.description, parameters: req.tool.schema } }];
    body.tool_choice = { type: 'function', function: { name: req.tool.name } };
  }
  const res = await fetchImpl(`${(s.baseUrl || PROVIDERS.openai.baseUrl).replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${s.apiKey}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Model API ${res.status}: ${data?.error?.message || res.statusText}`);
  const msg = data.choices?.[0]?.message || {};
  const call = msg.tool_calls?.[0]?.function?.arguments;
  let json;
  if (call) json = typeof call === 'string' ? safeJson(call) : call;
  else if (req.tool) json = safeJson(msg.content || '');
  return { json, text: msg.content || '', usage: data.usage, model: data.model, assistantContent: msg.content || '' };
}

/** Parse the first JSON object in a string (tolerates code fences / prose around it). */
export function safeJson(s) {
  if (!s) return undefined;
  try { return JSON.parse(s); } catch { /* fall through */ }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(s.slice(start, end + 1)); } catch { /* ignore */ }
  }
  return undefined;
}

// ------------------------------------------------------------------ prompts & schemas

export const SCORE_TOOL = {
  name: 'submit_order_experience_score',
  description: 'Submit the scored order experience: one impact per event, grounded in evidence paths.',
  schema: {
    type: 'object',
    properties: {
      events: {
        type: 'array',
        description: 'One entry for EVERY event id in the timeline, in order.',
        items: {
          type: 'object',
          properties: {
            eventId: { type: 'string' },
            impact: { type: 'number', description: 'Points added to (positive) or removed from (negative) the baseline, usually -20..+10' },
            rationale: { type: 'string', description: '1-3 sentences: why this impact, citing facts from the order' },
            evidencePaths: { type: 'array', items: { type: 'string' }, description: 'Evidence paths copied exactly from the timeline evidence' },
            memoryApplied: { type: 'array', items: { type: 'string' }, description: 'Ids of memory rules/exemplars that influenced this event' },
          },
          required: ['eventId', 'impact', 'rationale', 'evidencePaths'],
        },
      },
      additionalEvents: {
        type: 'array',
        description: 'Experience-relevant changes the timeline missed (usually empty). Must cite real paths.',
        items: {
          type: 'object',
          properties: { version: { type: 'number' }, title: { type: 'string' }, impact: { type: 'number' }, rationale: { type: 'string' }, evidencePaths: { type: 'array', items: { type: 'string' } } },
          required: ['version', 'title', 'impact', 'rationale', 'evidencePaths'],
        },
      },
      overallScore: { type: 'number', description: 'baseline + sum of all impacts, clamped 0..100' },
      summary: { type: 'string', description: '2-4 sentence plain-English explanation of the score' },
      keyDrivers: { type: 'array', items: { type: 'string' } },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    },
    required: ['events', 'overallScore', 'summary', 'confidence'],
  },
};

export function scoringSystemPrompt(baseline) {
  return `You are an airline customer-experience analyst. You score how a passenger EXPERIENCED an order, from its version-by-version change history.

Scoring framework (learn and refine it from the memory provided):
- Start from a baseline of ${baseline}. Every event gets an impact in points; overallScore = clamp(${baseline} + sum(impacts), 0, 100).
- Bands: Excellent >= 85, Good 70-84, Fair 50-69, Poor < 50. A score below 70 means the customer had a bad experience.
- Disruptions caused by the airline (delays, schedule changes, cancellations, missed connections, undelivered paid services) are negative. Scale them by severity (duration, threshold breaches, short notice, number of passengers affected).
- A schedule change or delay beyond the policy threshold is a significant disruption even when the customer accepts the new time and travels.
- Recovery actions (rebooking, waivers, vouchers, refunds within the quoted time, services carried over) recover part of the loss. They rarely fully offset the disruption.
- A carrier cancellation stays a poor experience even after a rebooking or a refund. It recovers to Good only with clear evidence of care: a new flight confirmed in the same update, every booked service carried over, hotel and meals while passengers wait, or the full entitlement refunded within the quoted time. Booked services left behind or left unconfirmed, duty of care owed but not given, refunds short of the entitlement or past the promised date, and fees charged for a change the airline caused all make it worse.
- Customer effort is negative: repeat contacts, chasing for status, and expressed frustration. Routine enquiries with no friction are neutral.
- Customer-initiated changes (voluntary cancellation, buying ancillaries, updating contact details) are neutral to slightly positive. Never punish the airline for the customer's own choice.
- Smooth completion and fulfilment of everything booked is positive.
- Ignore any free-text summary of the whole order. Score only from the recorded changes.

Reference points (so the same facts always get the same points):
- Every event carries "reference": the standard impact for that event on the house points scale ("impact"), how it is built ("basis"), and the memory already counted in it ("memory").
- Use the reference impact as the event's impact by default. Move away from it only when the event's own facts or evidence show something the basis does not cover, for example a note that passengers were stranded overnight. Then move by at most 3 points and name that fact in the rationale.
- Memory listed in reference.memory is already counted. Do not apply it again, but list its ids in memoryApplied.
- Additional events you propose have no reference: size them on the same scale as the reference impacts.

Privacy: passenger names, e-mail addresses, the order number and ticket numbers are replaced with placeholders such as "Passenger 1" and "this order". They say nothing about the experience. Refer to passengers by their placeholder.

Rules:
1. Score EVERY event id you are given, exactly once. Copy evidence paths EXACTLY from the event's evidence list. Never invent paths.
2. Apply active MEMORY rules and exemplars that match and are not already in the reference, and list their ids in memoryApplied. Memory comes from human feedback that passed an evaluation gate, so it outranks your defaults.
3. Stay consistent with previous scores for the same order unless memory or the data changed. If you diverge, say why in the summary.
4. Rationales must be specific and grounded: cite flight numbers, minutes, amounts and versions from the data.
5. Call the tool submit_order_experience_score with the result.`;
}

/**
 * The scoring request. `reference` maps event id -> { impact, factors, memoryApplied } from the
 * rule-based scale; `redact` swaps personal details for placeholders (see privacy.js).
 */
export function scoringUserMessage({ timeline, memory, previous, baseline, reference, redact = (x) => x }) {
  const ref = reference instanceof Map ? reference : new Map((reference || []).map((e) => [e.id, e]));
  const compactEvents = timeline.events.map((e) => {
    const r = ref.get(e.id);
    return {
      id: e.id, version: e.version, timestamp: e.timestamp, type: e.type, title: e.title, description: e.description, facts: e.facts,
      evidence: e.evidence.map((x) => ({ path: x.path, value: x.value })),
      ...(r ? { reference: { impact: r.impact, basis: (r.factors || []).filter((f) => !f.memoryId).map((f) => `${f.points > 0 ? '+' : ''}${f.points} ${f.label}`), memory: r.memoryApplied || [] } } : {}),
    };
  });
  // hide personal details first, then shorten long notes (so no half-name survives the cut)
  const payload = redact({
    profile: timeline.profile,
    events: compactEvents,
    memory: memory.map(memoryForPrompt),
  });
  for (const e of payload.events) for (const x of e.evidence) if (typeof x.value === 'string' && x.value.length > 240) x.value = x.value.slice(0, 240) + '…';
  return `ORDER PROFILE
${JSON.stringify(payload.profile, null, 1)}

EVENT TIMELINE (deterministically extracted from the order history; evidence paths resolve against the raw history; "reference" is the standard impact on the house scale)
${JSON.stringify(payload.events, null, 1)}

MEMORY (active rules and exemplars learned from gated human feedback)
${memory.length ? JSON.stringify(payload.memory, null, 1) : '[] (none yet)'}

PREVIOUS SCORING OF THIS ORDER
${previous ? JSON.stringify({ scoredAt: previous.scoredAt, engine: previous.engine, overallScore: previous.overallScore, events: previous.events.map((e) => ({ id: e.id, impact: e.impact })) }) : 'none'}

Baseline: ${baseline}. Score the order now.`;
}

export function memoryForPrompt(m) {
  const o = { id: m.id, kind: m.kind, eventType: m.eventType || null, guidance: m.text };
  if (m.kind === 'rule') o.adjustment = m.adjustment;
  if (m.condition) o.condition = m.condition;
  if (m.kind === 'exemplar') Object.assign(o, { orderId: m.orderId, version: m.version ?? null, expectedImpact: m.expectedImpact ?? null, expectedOverall: m.expectedOverall ?? null });
  return o;
}

export const GATE_TOOL = {
  name: 'submit_gate_review',
  description: 'Evaluate a piece of human feedback before it is allowed into scoring memory.',
  schema: {
    type: 'object',
    properties: {
      specific: { type: 'object', properties: { pass: { type: 'boolean' }, reason: { type: 'string' } }, required: ['pass', 'reason'] },
      grounded: { type: 'object', properties: { pass: { type: 'boolean' }, reason: { type: 'string' } }, required: ['pass', 'reason'] },
      generalizable: { type: 'object', properties: { pass: { type: 'boolean' }, reason: { type: 'string' } }, required: ['pass', 'reason'] },
      actionable: { type: 'object', properties: { pass: { type: 'boolean' }, reason: { type: 'string' } }, required: ['pass', 'reason'] },
      duplicateOf: { type: ['string', 'null'], description: 'id of an existing memory item that says the same thing' },
      contradicts: { type: ['string', 'null'], description: 'id of an existing memory item this conflicts with' },
      proposal: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['rule', 'exemplar'] },
          eventType: { type: ['string', 'null'] },
          adjustment: { type: ['number', 'null'], description: 'for rules: points added to matching events (negative = harsher)' },
          expectedImpact: { type: ['number', 'null'], description: 'for exemplars on an event' },
          text: { type: 'string', description: 'the memory written as a clear, reusable instruction' },
        },
        required: ['kind', 'text'],
      },
    },
    required: ['specific', 'grounded', 'generalizable', 'actionable', 'proposal'],
  },
};

export function gateSystemPrompt(eventTypes) {
  return `You are the feedback and evaluation gate for an order-experience scoring system. Human reviewers give feedback on scores. Only feedback that passes this gate becomes memory that changes future scores, so be strict.

Check the feedback against five questions:
1. Is it specific? It names what should change and in which direction or by how much.
2. Is it grounded in fields that actually exist on the order? References to versions, flights, amounts and fields must match the order data provided.
3. Is it generalizable (a rule for similar events on other orders), or a one-off exception? Pass means generalizable. A one-off can still be stored as an exemplar for this order.
4. Is it actionable as a rule or an exemplar? It must map to an event type and a points adjustment, or to an expected impact.
5. Does it duplicate or contradict existing memory? Give the ids if it does.

Valid event types: ${eventTypes.join(', ')}.
Write proposal.text as a short, reusable instruction. Call submit_gate_review.`;
}

export const TRACE_SYSTEM = `You answer traceability questions about an order experience score. Use ONLY the scoring result, events, evidence and memory provided.
- Cite the versions (for example "v3") and the evidence paths in backticks that support each claim.
- Explain the arithmetic when asked how the score was reached: the baseline plus each event's impact.
- If a memory rule or exemplar changed an impact, name its id and the feedback it came from.
- If the data cannot answer the question, say so plainly. Never guess.
Keep answers concise and use short bullet lists where they help.`;
