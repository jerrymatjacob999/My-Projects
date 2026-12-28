// Bring-your-own-key providers: every non-Anthropic provider speaks the OpenAI-compatible
// /chat/completions protocol. All network calls are mocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callModel, listModels, migrateSettings, isLive, chatUrl, authHeaders, PROVIDERS, SCORE_TOOL } from '../js/llm.js';
import { scoreOrder } from '../js/scorer.js';
import { Store } from '../js/memory.js';
import { makeEngine } from '../eval/lib/engines.mjs';
import { extractTimeline } from '../js/extractor.js';
import { loadSample } from './helpers.mjs';

const ping = { system: 'Reply OK', messages: [{ role: 'user', content: 'ping' }] };
const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const fail = (status, message) => ({ ok: false, status, statusText: 'err', json: async () => ({ error: { message } }) });
const textReply = (t = 'OK') => ({ model: 'm', choices: [{ message: { content: t } }], usage: { prompt_tokens: 12, completion_tokens: 3 } });

function recorder(responses) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return typeof r === 'function' ? r(calls.at(-1)) : r;
  };
  return { calls, fetchImpl };
}

test('presets: each provider has a label, a protocol and (unless custom/azure) a default endpoint', () => {
  for (const [id, p] of Object.entries(PROVIDERS)) {
    assert.ok(p.label, id);
    assert.ok(['anthropic', 'openai', 'offline'].includes(p.api), id);
    if (p.api === 'openai' && !p.needsBaseUrl) assert.match(p.baseUrl, /^https?:\/\//, id);
  }
});

test('OpenAI: default endpoint, Bearer key, usage normalised to input/output tokens', async () => {
  const { calls, fetchImpl } = recorder([ok(textReply())]);
  const r = await callModel({ provider: 'openai', apiKey: 'sk-1', model: 'some-model' }, ping, fetchImpl);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(calls[0].headers.authorization, 'Bearer sk-1');
  assert.equal(calls[0].body.model, 'some-model');
  assert.deepEqual(r.usage, { input_tokens: 12, output_tokens: 3 });
  assert.equal(r.text, 'OK');
});

test('Gemini uses its OpenAI-compatible endpoint', async () => {
  const { calls, fetchImpl } = recorder([ok(textReply())]);
  await callModel({ provider: 'gemini', apiKey: 'g', model: 'gm' }, ping, fetchImpl);
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
});

test('Azure: full deployment URL kept as is, key in the api-key header, model optional', async () => {
  const url = 'https://acme.openai.azure.com/openai/deployments/scoring/chat/completions?api-version=2024-10-21';
  const { calls, fetchImpl } = recorder([ok(textReply())]);
  await callModel({ provider: 'azure', apiKey: 'az', baseUrl: url, model: '' }, ping, fetchImpl);
  assert.equal(calls[0].url, url);
  assert.equal(calls[0].headers['api-key'], 'az');
  assert.equal(calls[0].headers.authorization, undefined);
  await assert.rejects(callModel({ provider: 'azure', apiKey: 'az' }, ping, fetchImpl), /needs an endpoint URL/);
});

test('custom gateway: any header name and prefix, or the bare key', () => {
  assert.deepEqual(authHeaders({ provider: 'custom', apiKey: 't', authHeader: 'X-Api-Key', authPrefix: 'none' })['X-Api-Key'], 't');
  assert.equal(authHeaders({ provider: 'custom', apiKey: 't', authPrefix: 'Token' }).authorization, 'Token t');
  assert.equal(authHeaders({ provider: 'custom', apiKey: 't' }).authorization, 'Bearer t');
  assert.equal(chatUrl({ provider: 'custom', baseUrl: 'https://gw.example.com/llm/v1/' }), 'https://gw.example.com/llm/v1/chat/completions');
});

test('Ollama needs no key; other providers do', async () => {
  const { calls, fetchImpl } = recorder([ok(textReply())]);
  assert.equal(isLive({ provider: 'ollama', apiKey: '' }), true);
  assert.equal(isLive({ provider: 'openai', apiKey: '' }), false);
  assert.equal(isLive({ provider: 'offline', apiKey: 'x' }), false);
  await callModel({ provider: 'ollama', apiKey: '', model: 'llama' }, ping, fetchImpl);
  assert.equal(calls[0].url, 'http://localhost:11434/v1/chat/completions');
  assert.equal(calls[0].headers.authorization, undefined);
  await assert.rejects(callModel({ provider: 'openai', apiKey: '', model: 'x' }, ping, fetchImpl), /API key missing/);
  await assert.rejects(callModel({ provider: 'openai', apiKey: 'k', model: '' }, ping, fetchImpl), /Choose a model/);
});

test('a model that rejects tools still returns a structured score (JSON-only fallback)', async () => {
  const reply = { events: [], overallScore: 80, summary: 's', confidence: 'low' };
  const { calls, fetchImpl } = recorder([fail(400, 'tools are not supported for this model'), ok({ choices: [{ message: { content: '```json\n' + JSON.stringify(reply) + '\n```' } }] })]);
  const r = await callModel({ provider: 'custom', apiKey: 'k', baseUrl: 'https://gw.test/v1', model: 'm' }, { ...ping, tool: SCORE_TOOL }, fetchImpl);
  assert.ok(calls[0].body.tools);
  assert.equal(calls[1].body.tools, undefined);
  assert.match(calls[1].body.messages[0].content, /ONLY a JSON object/);
  assert.deepEqual(r.json, reply);
});

test('a model that answers in prose despite tool_choice is asked once more for JSON', async () => {
  const reply = { events: [], overallScore: 80, summary: 's', confidence: 'low' };
  const { calls, fetchImpl } = recorder([ok({ choices: [{ message: { content: 'Here is my analysis…' } }] }), ok({ choices: [{ message: { content: JSON.stringify(reply) } }] })]);
  const r = await callModel({ provider: 'openai', apiKey: 'k', model: 'm' }, { ...ping, tool: SCORE_TOOL }, fetchImpl);
  assert.equal(calls.length, 2);
  assert.deepEqual(r.json, reply);
});

test('newer models: max_tokens becomes max_completion_tokens, unsupported temperature is dropped', async () => {
  const { calls, fetchImpl } = recorder([
    fail(400, "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."),
    fail(400, "Unsupported value: 'temperature' does not support 0 with this model."),
    ok(textReply()),
  ]);
  await callModel({ provider: 'openai', apiKey: 'k', model: 'm', maxTokens: 4000 }, ping, fetchImpl);
  assert.equal(calls[1].body.max_completion_tokens, 4000);
  assert.equal(calls[1].body.max_tokens, undefined);
  assert.equal(calls[2].body.temperature, undefined);
});

test('clear errors for a rejected key, a wrong URL or model, and an unreachable endpoint', async () => {
  const s = { provider: 'custom', apiKey: 'k', baseUrl: 'https://gw.test/v1', model: 'm' };
  await assert.rejects(callModel(s, ping, recorder([fail(401, 'invalid token')]).fetchImpl), /401: invalid token\. Check the API key and the authentication header/);
  await assert.rejects(callModel(s, ping, recorder([fail(404, 'no such model')]).fetchImpl), /Check the model name, and that the endpoint URL is an OpenAI-compatible model API/);
  await assert.rejects(callModel(s, ping, async () => { throw new TypeError('fetch failed'); }), /Could not reach gw\.test/);
});

test('model list: OpenAI-style, Azure-style full URL, and Anthropic', async () => {
  const a = recorder([ok({ data: [{ id: 'b-model' }, { id: 'a-model' }] })]);
  assert.deepEqual(await listModels({ provider: 'openai', apiKey: 'k' }, a.fetchImpl), ['a-model', 'b-model']);
  assert.equal(a.calls[0].url, 'https://api.openai.com/v1/models');
  const g = recorder([ok({ data: [{ id: 'models/gem-x' }] })]);
  assert.deepEqual(await listModels({ provider: 'gemini', apiKey: 'k' }, g.fetchImpl), ['gem-x']);
  const c = recorder([ok({ data: [{ id: 'claude-x' }] })]);
  assert.deepEqual(await listModels({ provider: 'anthropic', apiKey: 'k' }, c.fetchImpl), ['claude-x']);
  assert.equal(c.calls[0].headers['x-api-key'], 'k');
});

test('saved settings from older builds move onto the named presets', () => {
  assert.equal(migrateSettings({ provider: 'openai', baseUrl: '' }).provider, 'openrouter');
  assert.equal(migrateSettings({ provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1' }).provider, 'groq');
  assert.equal(migrateSettings({ provider: 'openai', baseUrl: 'https://llm.corp.example/v1' }).provider, 'custom');
  assert.equal(migrateSettings({ provider: 'openai', baseUrl: '', providersVersion: 2 }).provider, 'openai');
  assert.equal(migrateSettings({ provider: 'anthropic' }).provider, 'anthropic');
  assert.equal(migrateSettings({ provider: 'gone' }).provider, 'anthropic');
});

test('end to end: a custom gateway scores an order, without names, with the same reference points', async () => {
  const history = loadSample('schedule-change-beyond-threshold.json');
  const tl = extractTimeline(history);
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const user = body.messages.find((m) => m.role === 'user').content;
    assert.ok(!user.includes(history.orderId), 'order id must not be sent');
    const events = JSON.parse(user.split('EVENT TIMELINE')[1].split('\n').slice(1).join('\n').split('\n\nMEMORY')[0]);
    const out = { events: events.map((e) => ({ eventId: e.id, impact: e.reference.impact, rationale: 'Passenger 1: reference', evidencePaths: [e.evidence[0].path] })), overallScore: 0, summary: 'Passenger 1 was affected.', confidence: 'medium' };
    return ok({ model: body.model, choices: [{ message: { tool_calls: [{ function: { name: SCORE_TOOL.name, arguments: JSON.stringify(out) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
  };
  const offline = (await scoreOrder(history, {})).result.overallScore;
  const { result } = await scoreOrder(history, { store: new Store(), settings: { provider: 'custom', apiKey: 'k', baseUrl: 'https://gw.test/v1', model: 'acme', authHeader: 'X-Api-Key', authPrefix: 'none' }, fetchImpl });
  assert.equal(result.overallScore, offline);
  assert.equal(result.engine.provider, 'custom');
  assert.equal(result.events.length, tl.events.length);
  assert.ok(!/Passenger 1/.test(result.summary));
  assert.deepEqual(result.usage, { input_tokens: 100, output_tokens: 10 });
});

test('evaluation engine: any provider, with clear errors for a missing key or endpoint', () => {
  assert.equal(makeEngine({ engine: 'gemini', model: 'gm', apiKey: 'k' }).id, 'gemini/gm');
  assert.equal(makeEngine({ engine: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', apiKey: 'k' }).id, 'anthropic/claude-opus-5-5/medium');
  assert.throws(() => makeEngine({ engine: 'openai', model: 'm' }), /needs an API key \(OPENAI_API_KEY/);
  assert.throws(() => makeEngine({ engine: 'custom', model: 'm', apiKey: 'k' }), /needs an endpoint URL/);
  assert.throws(() => makeEngine({ engine: 'rovo', apiKey: 'k' }), /Unknown engine/);
  assert.equal(makeEngine({ engine: 'ollama', model: 'llama' }).settings.provider, 'ollama');
});

test('an MCP server address is refused with an explanation instead of a 404', async () => {
  const { endpointProblem, callModel, listModels } = await import('../js/llm.js');
  for (const url of ['https://mcp.atlassian.com/v1/mcp', 'https://mcp.atlassian.com/v2/mcp', 'https://mcp.atlassian.com/v1/sse', 'https://tools.example.com/mcp/', 'https://mcp.example.com/v1']) {
    assert.match(endpointProblem(url), /MCP server address, not a model API/, url);
  }
  assert.match(endpointProblem('https://mcp.atlassian.com/v1/mcp'), /no public API for calling Rovo/);
  assert.doesNotMatch(endpointProblem('https://tools.example.com/mcp'), /Rovo/);
  for (const url of ['', 'https://api.openai.com/v1', 'https://gateway.example.com/v1/chat/completions', 'http://localhost:11434/v1',
    'https://res.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-10-21']) {
    assert.equal(endpointProblem(url), '', url);
  }
  assert.match(endpointProblem('gateway.example.com/v1'), /not a valid web address/);
  let called = 0;
  const fetchImpl = async () => { called++; return new Response('{}', { status: 404 }); };
  const s = { provider: 'custom', apiKey: 'k', model: 'm', baseUrl: 'https://mcp.atlassian.com/v1/mcp' };
  await assert.rejects(callModel(s, { system: 's', messages: [{ role: 'user', content: 'x' }] }, fetchImpl), /MCP server address/);
  await assert.rejects(listModels(s, fetchImpl), /MCP server address/);
  assert.equal(called, 0, 'nothing is sent to an MCP server');
});

test('a 404 from a real endpoint explains what the URL must be', async () => {
  const { callModel } = await import('../js/llm.js');
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'Not Found' } }), { status: 404 });
  await assert.rejects(callModel({ provider: 'custom', apiKey: 'k', model: 'm', baseUrl: 'https://gw.example.com/v1' }, { system: 's', messages: [{ role: 'user', content: 'x' }] }, fetchImpl),
    /OpenAI-compatible model API \(it answers POST https:\/\/gw\.example\.com\/v1\/chat\/completions\)/);
});

test('Sonnet and Haiku models are offered and each gets settings it accepts', async () => {
  const { CLAUDE_MODELS, effortFor, modelLabel } = await import('../js/llm.js');
  const { PRICING, estimateRun } = await import('../eval/lib/engines.mjs');
  for (const id of ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5']) {
    assert.ok(PROVIDERS.anthropic.models.includes(id), id);
    assert.ok(PRICING[id], `price for ${id}`);
  }
  assert.equal(CLAUDE_MODELS.length, PROVIDERS.anthropic.models.length);
  assert.match(modelLabel('claude-haiku-5-5'), /Claude Haiku 5\.5 — fastest, lowest cost \(\$0\.10 in \/ \$0\.50 out/);
  assert.equal(modelLabel('gpt-x'), 'gpt-x');
  assert.equal(effortFor('claude-haiku-5-5', 'xhigh'), 'xhigh');
  assert.equal(effortFor('claude-sonnet-4-6', 'xhigh'), 'high');
  assert.equal(effortFor('claude-sonnet-4-6', 'max'), 'max');
  assert.equal(effortFor('claude-haiku-4-5', 'high'), null);

  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push({ headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, model: 'm' }), { status: 200 });
  };
  const call = (model, effort) => callModel({ provider: 'anthropic', apiKey: 'k', model, effort }, ping, fetchImpl);
  await call('claude-sonnet-5-5', 'high');
  await call('claude-haiku-5-5', 'low');
  await call('claude-sonnet-4-6', 'xhigh');
  await call('claude-haiku-4-5', 'high');
  const [sonnet55, haiku55, sonnet46, haiku45] = bodies;
  assert.deepEqual(sonnet55.body.thinking, { type: 'adaptive' });
  assert.equal(sonnet55.body.output_config.effort, 'high');
  assert.equal(sonnet55.body.fallbacks, 'default');
  assert.equal(haiku55.body.output_config.effort, 'low');
  assert.equal(haiku55.body.fallbacks, undefined, 'Haiku has no server-side fallback');
  assert.equal(sonnet46.body.output_config.effort, 'high');
  assert.equal(haiku45.body.thinking, undefined);
  assert.equal(haiku45.body.output_config, undefined);

  const est = (model) => estimateRun({ engine: 'anthropic', model, effort: 'high', orders: 10, trials: 1 }).totalUsd;
  assert.ok(est('claude-haiku-5-5') < est('claude-sonnet-5-5') && est('claude-sonnet-5-5') < est('claude-opus-5-5'));
});

test('fine-tuned airline model: local server on port 8090, no key, mlx-lm default model id', async () => {
  const p = PROVIDERS.finetuned;
  assert.equal(p.baseUrl, 'http://localhost:8090/v1');
  assert.ok(p.keyOptional && p.local);
  assert.deepEqual(p.models, ['default_model']);
  assert.ok(isLive({ provider: 'finetuned', apiKey: '' }));
  const { calls, fetchImpl } = recorder([ok(textReply())]);
  await callModel({ provider: 'finetuned', apiKey: '', model: 'default_model' }, ping, fetchImpl);
  assert.equal(calls[0].url, 'http://localhost:8090/v1/chat/completions');
  assert.equal(calls[0].body.model, 'default_model');
  assert.equal(calls[0].headers.authorization, undefined);
});

test('fine-tuned airline model: a reply that is not a score is retried once as plain JSON', async () => {
  const { calls, fetchImpl } = recorder([ok(textReply('I am not sure.')), ok(textReply('{"events": [], "overallScore": 80, "summary": "s", "confidence": "low"}'))]);
  const r = await callModel({ provider: 'finetuned', model: 'default_model' }, { ...ping, tool: SCORE_TOOL }, fetchImpl);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].body.tools && !calls[1].body.tools);
  assert.equal(r.json.overallScore, 80);
});
