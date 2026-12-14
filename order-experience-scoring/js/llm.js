// Frontier-model providers. Runs in the browser (GitHub Pages) or in Node 18+ (CLI).
//  - anthropic: Claude Messages API with a forced tool call for structured output
//  - openai:    any OpenAI-compatible /chat/completions endpoint (e.g. gpt-oss-120b on
//               Groq, OpenRouter, Together, or a self-hosted vLLM)

export const PROVIDERS = {
  offline: { label: 'Offline heuristic (no model)', models: ['heuristic-v1'] },
  anthropic: { label: 'Anthropic Claude', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], baseUrl: 'https://api.anthropic.com' },
  openai: { label: 'OpenAI-compatible (gpt-oss-120b, …)', models: ['openai/gpt-oss-120b', 'gpt-oss-120b'], baseUrl: 'https://openrouter.ai/api/v1' },
};

export const DEFAULT_SETTINGS = { provider: 'offline', apiKey: '', model: 'claude-opus-5-5', baseUrl: '', temperature: 0, maxTokens: 8000 };

/**
 * Call the configured model.
 * @param {object} settings  provider settings
 * @param {object} req       { system, messages:[{role,content}], tool?: {name, description, schema} }
 * @returns {Promise<{ json?: object, text?: string, usage?: object }>}
 */
export async function callModel(settings, req, fetchImpl = globalThis.fetch) {
  if (!settings || settings.provider === 'offline') throw new Error('No model configured (offline mode).');
  if (!settings.apiKey) throw new Error('API key missing — open Settings.');
  if (settings.provider === 'anthropic') return callAnthropic(settings, req, fetchImpl);
  if (settings.provider === 'openai') return callOpenAI(settings, req, fetchImpl);
  throw new Error(`Unknown provider ${settings.provider}`);
}

async function callAnthropic(s, req, fetchImpl) {
  const body = {
    model: s.model || 'claude-opus-5-5',
    max_tokens: s.maxTokens || 8000,
    system: req.system,
    messages: req.messages,
  };
  if (req.tool) {
    body.tools = [{ name: req.tool.name, description: req.tool.description, input_schema: req.tool.schema }];
    body.tool_choice = { type: 'tool', name: req.tool.name };
  }
  const res = await fetchImpl(`${(s.baseUrl || PROVIDERS.anthropic.baseUrl).replace(/\/$/, '')}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': s.apiKey,
      'anthropic-version': '2023-06-01',
      // required for calls straight from a browser (the key never leaves the user's machine)
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${data?.error?.message || res.statusText}`);
  const toolUse = (data.content || []).find((c) => c.type === 'tool_use');
  const text = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { json: toolUse?.input, text, usage: data.usage };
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
  return { json, text: msg.content || '', usage: data.usage };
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
- Bands: Excellent >= 85, Good 70-84, Fair 50-69, Poor < 50.
- Disruptions caused by the airline (delays, schedule changes, cancellations, missed connections, undelivered paid services) are negative. Scale them by severity (duration, threshold breaches, short notice, number of passengers affected).
- Recovery actions (rebooking, waivers, vouchers, refunds within the quoted time, services carried over) recover part of the loss. They rarely fully offset the disruption.
- Customer effort is negative: repeat contacts, chasing for status, and expressed frustration. Routine enquiries with no friction are neutral.
- Customer-initiated changes (voluntary cancellation, buying ancillaries, updating contact details) are neutral to slightly positive. Never punish the airline for the customer's own choice.
- Smooth completion and fulfilment of everything booked is positive.
- Ignore any free-text summary of the whole order. Score only from the recorded changes.

Rules:
1. Score EVERY event id you are given, exactly once. Copy evidence paths EXACTLY from the event's evidence list. Never invent paths.
2. Apply the active MEMORY rules and exemplars when they match. List their ids in memoryApplied. Memory comes from human feedback that passed an evaluation gate, so it outranks your defaults.
3. Stay consistent with previous scores for the same order unless memory or the data changed. If you diverge, say why in the summary.
4. Rationales must be specific and grounded: cite flight numbers, minutes, amounts and versions from the data.
5. Call the tool submit_order_experience_score with the result.`;
}

export function scoringUserMessage({ timeline, memory, previous, baseline }) {
  const compactEvents = timeline.events.map((e) => ({
    id: e.id, version: e.version, timestamp: e.timestamp, type: e.type, title: e.title, description: e.description, facts: e.facts,
    evidence: e.evidence.map((x) => ({ path: x.path, value: typeof x.value === 'string' && x.value.length > 240 ? x.value.slice(0, 240) + '…' : x.value })),
  }));
  return `ORDER PROFILE
${JSON.stringify(timeline.profile, null, 1)}

EVENT TIMELINE (deterministically extracted from the order history; evidence paths resolve against the raw history)
${JSON.stringify(compactEvents, null, 1)}

MEMORY (active rules and exemplars learned from gated human feedback)
${memory.length ? JSON.stringify(memory.map(memoryForPrompt), null, 1) : '[] (none yet)'}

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
