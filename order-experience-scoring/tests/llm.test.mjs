// Model path, with the provider APIs mocked (no network or key needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreOrder } from '../js/scorer.js';
import { Store } from '../js/memory.js';
import { extractTimeline } from '../js/extractor.js';
import { evaluateFeedback } from '../js/gate.js';
import { answerQuestion } from '../js/trace.js';
import { safeJson, strictSchema, GATE_TOOL } from '../js/llm.js';
import { loadSample } from './helpers.mjs';

const history = loadSample('goodwill-voucher-after-delay.json');
const tl = extractTimeline(history);

function modelScore() {
  return {
    events: tl.events.map((e) => ({ eventId: e.id, impact: e.type === 'FLIGHT_DELAY' ? -15 : e.type === 'GOODWILL_VOUCHER' ? 5 : 0, rationale: `scored ${e.type}`, evidencePaths: e.evidence.slice(0, 1).map((x) => x.path) })),
    additionalEvents: [
      { version: 3, title: 'Voucher valid for a full year', impact: 1, rationale: '12-month validity', evidencePaths: ['v3.new.order.orderItems[#1].serviceItems[#5].attributeExtensions.expiryDate'] },
      { version: 9, title: 'Hallucinated', impact: -5, rationale: 'made up', evidencePaths: ['v9.new.order.nothing'] },
    ],
    overallScore: 99,
    summary: 'Delay offset partly by the voucher.',
    confidence: 'high',
  };
}

function mockFetch(capture, responder) {
  return async (url, init) => {
    capture.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => responder(url, JSON.parse(init.body)) };
  };
}

test('anthropic: current-model request shape, grounding check, arithmetic score', async () => {
  const calls = [];
  const fetchImpl = mockFetch(calls, () => ({ content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: modelScore() }], usage: { input_tokens: 1, output_tokens: 1 } }));
  const store = new Store();
  const { result } = await scoreOrder(history, { store, settings: { provider: 'anthropic', apiKey: 'test', model: 'claude-opus-5-5' }, fetchImpl });
  const req = calls[0];
  assert.match(req.url, /api\.anthropic\.com\/v1\/messages$/);
  assert.equal(req.init.headers['anthropic-dangerous-direct-browser-access'], 'true');
  // Opus 5.5 rejects forced tool_choice, temperature and budget_tokens
  assert.equal(req.body.tool_choice.type, 'auto');
  assert.equal(req.body.tools[0].name, 'submit_order_experience_score');
  assert.equal(req.body.tools[0].strict, true);
  assert.equal(req.body.tools[0].input_schema.additionalProperties, false);
  assert.equal(req.body.tools[0].input_schema.properties.events.items.additionalProperties, false);
  assert.deepEqual(req.body.thinking, { type: 'adaptive' });
  assert.equal(req.body.output_config.effort, 'high');
  assert.equal(req.body.temperature, undefined);
  assert.equal(req.body.max_tokens, 16000);
  assert.equal(req.body.fallbacks, 'default');
  assert.equal(req.init.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.equal(req.body.model, 'claude-opus-5-5');
  assert.equal(result.overallScore, 80 - 15 + 5 + 1); // model said 99; arithmetic wins
  assert.ok(result.warnings.some((w) => /stated 99/.test(w)));
  assert.ok(result.warnings.some((w) => /Hallucinated/.test(w)));
  assert.ok(result.events.some((e) => e.title === 'Voucher valid for a full year'));
});

test('anthropic: memory and the previous run are passed to the model', async () => {
  const calls = [];
  const fetchImpl = mockFetch(calls, () => ({ content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: modelScore() }] }));
  const store = new Store();
  store.addMemory({ kind: 'rule', eventType: 'FLIGHT_DELAY', adjustment: -2, text: 'Short-notice delays hurt more' });
  const settings = { provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-5-5' };
  await scoreOrder(history, { store, settings, fetchImpl });
  await scoreOrder(history, { store, settings, fetchImpl });
  const msg = calls[1].body.messages[0].content;
  assert.match(msg, /Short-notice delays hurt more/);
  assert.match(msg, /PREVIOUS SCORING OF THIS ORDER\n\{/);
});

test('openai-compatible (gpt-oss-120b): tool call arguments are parsed', async () => {
  const calls = [];
  const fetchImpl = mockFetch(calls, () => ({ choices: [{ message: { tool_calls: [{ function: { name: 'x', arguments: JSON.stringify(modelScore()) } }] } }] }));
  const { result } = await scoreOrder(history, { store: new Store(), settings: { provider: 'openai', apiKey: 'k', model: 'openai/gpt-oss-120b', baseUrl: 'https://example.test/v1' }, fetchImpl });
  assert.equal(calls[0].url, 'https://example.test/v1/chat/completions');
  assert.equal(calls[0].init.headers.authorization, 'Bearer k');
  assert.equal(result.engine.model, 'openai/gpt-oss-120b');
  assert.equal(result.overallScore, 71);
});

test('model gate judge is combined with deterministic checks', async () => {
  const store = new Store();
  const { result } = await scoreOrder(history, { store });
  const calls = [];
  const fetchImpl = mockFetch(calls, () => ({ content: [{ type: 'tool_use', name: 'submit_gate_review', input: {
    specific: { pass: true, reason: 'ok' }, grounded: { pass: true, reason: 'ok' }, generalizable: { pass: true, reason: 'pattern' }, actionable: { pass: true, reason: 'ok' },
    duplicateOf: null, contradicts: null, proposal: { kind: 'rule', eventType: 'FLIGHT_DELAY', adjustment: -3, text: 'Delays announced under 24h before departure deserve a further -3.' },
  } }] }));
  const fb = await evaluateFeedback({ eventId: 'v2-e2', text: 'Whenever a delay is announced at short notice it should be penalised more' }, { history, result, store, settings: { provider: 'anthropic', apiKey: 'k', model: 'claude-opus-5-5' }, fetchImpl });
  assert.equal(fb.judge, 'deterministic + model');
  assert.equal(fb.decision, 'ACCEPTED');
  assert.equal(fb.proposal.adjustment, -3);
  assert.deepEqual(fb.proposal.condition, { fact: 'noticeMinutes', lte: 1440 });
});

test('model judge cannot override a failed deterministic grounding check', async () => {
  const store = new Store();
  const { result } = await scoreOrder(history, { store });
  const fetchImpl = mockFetch([], () => ({ content: [{ type: 'tool_use', name: 'submit_gate_review', input: { specific: { pass: true, reason: '' }, grounded: { pass: true, reason: '' }, generalizable: { pass: true, reason: '' }, actionable: { pass: true, reason: '' }, proposal: { kind: 'rule', eventType: 'FLIGHT_DELAY', adjustment: -3, text: 'x' } } }] }));
  const fb = await evaluateFeedback({ eventId: 'v2-e2', text: 'Delays should always cost more when delayMinutesTotal exceeds 300' }, { history, result, store, settings: { provider: 'anthropic', apiKey: 'k' }, fetchImpl });
  assert.equal(fb.decision, 'REJECTED');
  assert.match(fb.checks.grounded.reason, /delayMinutesTotal/);
});

test('traceability question goes to the model with the scored context', async () => {
  const store = new Store();
  const { result } = await scoreOrder(history, { store });
  const calls = [];
  const fetchImpl = mockFetch(calls, () => ({ content: [{ type: 'text', text: 'v2 lowered it: `v2.new.order.products[#3].attributeExtensions.delayMinutes`' }] }));
  const ans = await answerQuestion('Why is it 70?', { result, store, settings: { provider: 'anthropic', apiKey: 'k', model: 'claude-opus-5-5' }, fetchImpl });
  assert.match(ans.text, /v2 lowered it/);
  assert.match(calls[0].body.messages[0].content, /SCORING CONTEXT/);
  // follow-up replays the assistant turn exactly as returned (thinking blocks included)
  await answerQuestion('And v3?', { result, store, settings: { provider: 'anthropic', apiKey: 'k', model: 'claude-opus-5-5' }, thread: ans.thread, fetchImpl });
  assert.equal(calls[1].body.messages.length, 3);
  assert.deepEqual(calls[1].body.messages[1].content, [{ type: 'text', text: 'v2 lowered it: `v2.new.order.products[#3].attributeExtensions.delayMinutes`' }]);
  assert.equal(calls[1].body.messages[2].content, 'And v3?');
});

test('anthropic: no tool call -> one nudge that replays the reply unchanged', async () => {
  const calls = [];
  let n = 0;
  const fetchImpl = mockFetch(calls, () => (n++ === 0
    ? { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text: 'Let me think about it.' }] }
    : { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: modelScore() }] }));
  const { result } = await scoreOrder(history, { store: new Store(), settings: { provider: 'anthropic', apiKey: 'k', model: 'claude-opus-5-5' }, fetchImpl });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.messages[1].role, 'assistant');
  assert.equal(calls[1].body.messages[1].content[0].signature, 'sig');
  assert.match(calls[1].body.messages[2].content, /submit_order_experience_score/);
  assert.equal(result.overallScore, 71);
});

test('anthropic: refusal and truncation surface as clear errors', async () => {
  const refuse = mockFetch([], () => ({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' }, content: [] }));
  await assert.rejects(scoreOrder(history, { store: new Store(), settings: { provider: 'anthropic', apiKey: 'k' }, fetchImpl: refuse }), /declined.*cyber/);
  const cut = mockFetch([], () => ({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'partial' }] }));
  await assert.rejects(scoreOrder(history, { store: new Store(), settings: { provider: 'anthropic', apiKey: 'k' }, fetchImpl: cut }), /max_tokens/);
});

test('anthropic: optional features are dropped if the API rejects them', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.fallbacks) return { ok: false, status: 400, statusText: 'Bad Request', json: async () => ({ error: { message: 'fallbacks: not available for this account' } }) };
    return { ok: true, status: 200, json: async () => ({ content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: modelScore() }] }) };
  };
  await scoreOrder(history, { store: new Store(), settings: { provider: 'anthropic', apiKey: 'k', model: 'claude-opus-5-5' }, fetchImpl });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].fallbacks, undefined);
});

test('haiku: no server-side fallbacks; gate schema unions become anyOf under strict', async () => {
  const calls = [];
  const fetchImpl = mockFetch(calls, () => ({ content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: modelScore() }] }));
  await scoreOrder(history, { store: new Store(), settings: { provider: 'anthropic', apiKey: 'k', model: 'claude-haiku-5-5', effort: 'low' }, fetchImpl });
  assert.equal(calls[0].body.fallbacks, undefined);
  assert.equal(calls[0].init.headers['anthropic-beta'], undefined);
  assert.equal(calls[0].body.output_config.effort, 'low');
  const g = strictSchema(GATE_TOOL.schema);
  assert.deepEqual(g.properties.duplicateOf.anyOf.map((x) => x.type), ['string', 'null']);
  assert.equal(g.properties.proposal.additionalProperties, false);
});

test('API errors surface clearly', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({ error: { message: 'invalid x-api-key' } }) });
  await assert.rejects(scoreOrder(history, { store: new Store(), settings: { provider: 'anthropic', apiKey: 'bad' }, fetchImpl }), /401: invalid x-api-key/);
});

test('safeJson tolerates fences and prose', () => {
  assert.deepEqual(safeJson('Here you go:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.equal(safeJson('nope'), undefined);
});
