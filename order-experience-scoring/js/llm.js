// Model providers. Runs in the browser (GitHub Pages) or in Node 18+ (CLI).
//  - anthropic: Claude Messages API (default). Structured output via a strict tool, adaptive thinking,
//               effort, and server-side refusal fallbacks.
//  - every other provider speaks the OpenAI-compatible /chat/completions protocol: OpenAI, Google
//    Gemini, Azure OpenAI, Mistral, Groq, OpenRouter, a local Ollama, or any company AI gateway that
//    exposes that protocol ("custom"). The user brings their own key; it goes straight from the
//    browser (or the CLI) to the endpoint they chose.

/**
 * Provider presets. api: which wire protocol. env: the CLI environment variable for the key.
 * auth: how the key is sent (header name and prefix). needsBaseUrl: no default endpoint.
 * Model lists are only suggestions for Claude; for the others use "Load models" or type the id.
 */
export const PROVIDERS = {
  anthropic: { label: 'Anthropic Claude', api: 'anthropic', models: ['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-4-5'], baseUrl: 'https://api.anthropic.com', env: 'ANTHROPIC_API_KEY', keyHint: 'console.anthropic.com → API keys', effort: true },
  openai: { label: 'OpenAI', api: 'openai', models: [], baseUrl: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY', keyHint: 'platform.openai.com → API keys' },
  gemini: { label: 'Google Gemini', api: 'openai', models: [], baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', env: 'GEMINI_API_KEY', keyHint: 'aistudio.google.com → Get API key' },
  azure: { label: 'Azure OpenAI', api: 'openai', models: [], baseUrl: '', env: 'AZURE_OPENAI_API_KEY', auth: { header: 'api-key', prefix: '' }, needsBaseUrl: true, keyHint: 'Azure portal → your Azure OpenAI resource → Keys and Endpoint', baseUrlHint: 'Full URL: https://<resource>.openai.azure.com/openai/deployments/<deployment>/chat/completions?api-version=<version>' },
  mistral: { label: 'Mistral', api: 'openai', models: [], baseUrl: 'https://api.mistral.ai/v1', env: 'MISTRAL_API_KEY', keyHint: 'console.mistral.ai → API keys' },
  groq: { label: 'Groq', api: 'openai', models: ['openai/gpt-oss-120b'], baseUrl: 'https://api.groq.com/openai/v1', env: 'GROQ_API_KEY', keyHint: 'console.groq.com → API keys' },
  openrouter: { label: 'OpenRouter (many models, one key)', api: 'openai', models: ['openai/gpt-oss-120b'], baseUrl: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_API_KEY', keyHint: 'openrouter.ai → Keys' },
  ollama: { label: 'Ollama (local, no key)', api: 'openai', models: [], baseUrl: 'http://localhost:11434/v1', env: 'OLLAMA_API_KEY', keyOptional: true, local: true, keyHint: 'No key needed. To call it from the hosted page, start Ollama with OLLAMA_ORIGINS set to this site.' },
  finetuned: { label: 'Fine-tuned airline model (local, from FIneTune)', api: 'openai', models: ['default_model'], baseUrl: 'http://localhost:8090/v1', env: 'FINETUNED_API_KEY', keyOptional: true, local: true, keyHint: 'No key needed. Start the model server first: in the FIneTune folder on your Mac, run scripts/mac_poc.sh serve (it listens on http://localhost:8090).' },
  learned: { label: 'Fine-tuned airline model, learned from outcomes (local, no rule-based reference)', api: 'openai', models: ['default_model'], baseUrl: 'http://localhost:8090/v1', env: 'FINETUNED_API_KEY', keyOptional: true, local: true, reference: false, keyHint: 'No key needed. Start the model server first: in the FIneTune folder on your Mac, run TEACHER=outcome scripts/mac_poc.sh scoring-serve (it listens on http://localhost:8090). This model judges each event itself: it is sent no rule-based reference scores.' },
  custom: { label: 'Other OpenAI-compatible endpoint (company AI gateway, LiteLLM, vLLM…)', api: 'openai', models: [], baseUrl: '', env: 'LLM_API_KEY', needsBaseUrl: true, customAuth: true, keyHint: 'The token your gateway or provider issued.', baseUrlHint: 'The model API base URL (…/v1) or the full …/chat/completions URL. Not an MCP server address (…/mcp): that gives tools, not a model.' },
  offline: { label: 'Offline heuristic (no model, fallback only)', api: 'offline', models: ['heuristic-v1'] },
};

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Claude models offered in the pickers, cheapest last. price: USD per million tokens [input, output].
 * efforts: the effort levels the model accepts (null: it takes no effort setting).
 * thinking: 'adaptive' sends thinking {type:"adaptive"}; 'none' sends no thinking setting.
 */
export const CLAUDE_MODELS = [
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', note: 'best quality', price: [4, 20], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', note: 'previous Opus', price: [4, 20], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', note: 'balanced, about half the cost', price: [2, 10], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', note: 'previous Sonnet', price: [2, 10], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'fastest, lowest cost', price: [0.1, 0.5], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', note: 'previous Sonnet', price: [2, 10], efforts: EFFORTS, thinking: 'adaptive' },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', note: 'older Sonnet', price: [3, 15], efforts: ['low', 'medium', 'high', 'max'], thinking: 'adaptive' },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', note: 'older Haiku, no effort setting', price: [1, 5], efforts: null, thinking: 'none' },
];
const claudeInfo = (id) => CLAUDE_MODELS.find((m) => m.id === String(id || '').replace(/-\d{8}$/, ''));

/** Model ids with a fixed meaning. mlx-lm's server answers "default_model" with the model it was started with. */
const NAMED_MODELS = { default_model: 'Fine-tuned airline model (served locally)' };

/** Picker text for a model id: "Claude Haiku 5.5 — fastest, lowest cost ($0.10 / $0.50 per M tokens)". */
export function modelLabel(id) {
  if (NAMED_MODELS[id]) return NAMED_MODELS[id];
  const m = claudeInfo(id);
  if (!m) return id;
  const usd = (n) => `$${n < 1 ? n.toFixed(2) : n}`;
  return `${m.name} — ${m.note} (${usd(m.price[0])} in / ${usd(m.price[1])} out per M tokens)`;
}

/**
 * The effort a Claude model is actually sent: the requested level, the nearest level the model
 * accepts (xhigh becomes high on Sonnet 4.6), or null for a model with no effort setting.
 */
export function effortFor(model, effort = 'high') {
  const m = claudeInfo(model);
  const levels = m ? m.efforts : isClaude5(model) ? EFFORTS : null;
  if (!levels) return null;
  if (levels.includes(effort)) return effort;
  const want = EFFORTS.indexOf(effort);
  return [...levels].sort((a, b) => Math.abs(EFFORTS.indexOf(a) - want) - Math.abs(EFFORTS.indexOf(b) - want) || EFFORTS.indexOf(a) - EFFORTS.indexOf(b))[0];
}

// Claude is the default engine. Without a key the app shows an offline preview and asks for one.
export const DEFAULT_SETTINGS = { provider: 'anthropic', apiKey: '', model: 'claude-opus-5-5', baseUrl: '', authHeader: '', authPrefix: '', effort: 'high', temperature: 0, maxTokens: 16000, providersVersion: 2 };

/** True when these settings can call a live model (a key is set, or the provider needs none). */
export function isLive(settings) {
  const p = PROVIDERS[settings?.provider];
  return !!p && p.api !== 'offline' && (!!settings.apiKey || !!p.keyOptional);
}

/** Display name of the configured engine, e.g. "OpenAI · gpt-x" or "Anthropic Claude · claude-opus-5-5 · effort high". */
export function engineLabel(s) {
  const p = PROVIDERS[s?.provider];
  if (!p) return String(s?.provider || 'unknown');
  if (p.api === 'offline') return 'Offline heuristic';
  const effort = p.effort ? effortFor(s.model, s.effort || 'high') : null;
  return [p.label.split(' (')[0], s.model || '(no model)', effort ? `effort ${effort}` : null].filter(Boolean).join(' · ');
}

/**
 * Older builds had a single "openai" provider meaning "any OpenAI-compatible endpoint", with
 * OpenRouter as the default. Map saved settings onto the named presets.
 */
export function migrateSettings(saved = {}) {
  const s = { ...saved };
  if (s.provider === 'openai' && !s.providersVersion) {
    const u = String(s.baseUrl || '');
    s.provider = !u || /openrouter\.ai/.test(u) ? 'openrouter' : /api\.openai\.com/.test(u) ? 'openai' : /api\.groq\.com/.test(u) ? 'groq' : 'custom';
  }
  if (s.provider && !PROVIDERS[s.provider]) s.provider = DEFAULT_SETTINGS.provider;
  s.providersVersion = 2;
  return s;
}

/**
 * Call the configured model.
 * @param {object} settings  provider settings
 * @param {object} req       { system, messages:[{role,content}], tool?: {name, description, schema}, effort? }
 * @returns {Promise<{ json?: object, text?: string, usage?: object, model?: string, assistantContent?: any }>}
 */
export async function callModel(settings, req, fetchImpl = globalThis.fetch) {
  const p = PROVIDERS[settings?.provider];
  if (!settings || settings.provider === 'offline') throw new Error('No model configured (offline mode).');
  if (!p) throw new Error(`Unknown provider ${settings.provider}`);
  if (!settings.apiKey && !p.keyOptional) throw new Error('API key missing — open Settings.');
  if (p.needsBaseUrl && !settings.baseUrl) throw new Error(`${p.label.split(' (')[0]} needs an endpoint URL — open Settings.`);
  const bad = endpointProblem(settings.baseUrl);
  if (bad) throw new Error(bad);
  if (p.api === 'openai' && !settings.model && settings.provider !== 'azure') throw new Error('Choose a model in Settings (use "Load models" to see the ones your key can use).');
  if (p.api === 'anthropic') return callAnthropic(settings, req, fetchImpl);
  return callOpenAI(settings, req, fetchImpl);
}

/**
 * Why an endpoint URL cannot be a model API, or '' when it looks usable.
 * Catches the common mix-up of pasting an MCP server address (a tool server
 * for AI assistants, e.g. Atlassian Rovo's https://mcp.atlassian.com/v1/mcp)
 * where a chat-completions endpoint is expected: such a URL always answers 404.
 */
export function endpointProblem(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  let u;
  try { u = new URL(raw); } catch { return 'The endpoint URL is not a valid web address. It should look like https://host/v1.'; }
  if (!/^https?:$/.test(u.protocol)) return 'The endpoint URL must start with https:// (or http:// for a local server).';
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '').toLowerCase();
  const isMcp = !/\/chat\/completions$/.test(path) && (/(^|\/)(mcp|sse)$/.test(path) || /\/mcp\//.test(path) || /^mcp\./.test(host));
  if (isMcp) {
    const atlassian = /(^|\.)atlassian\.(com|net)$/.test(host);
    return `${raw} is an MCP server address, not a model API. An MCP server gives an AI assistant tools (such as Jira or Confluence search); it cannot write the scores, and it has no /chat/completions endpoint, so every call returns 404.`
      + (atlassian ? ' Atlassian has no public API for calling Rovo as a model, so Rovo cannot be used as the scoring engine.' : '')
      + ' Use a model provider instead (OpenAI, Google Gemini, Azure OpenAI, Mistral, Groq, OpenRouter, Ollama or Anthropic), or your company\'s OpenAI-compatible AI gateway URL (it usually ends in /v1).';
  }
  return '';
}

/** fetch() that explains network failures (often a provider that blocks browser requests). */
async function send(fetchImpl, url, init) {
  try {
    return await fetchImpl(url, init);
  } catch (e) {
    let host = url;
    try { host = new URL(url).host; } catch { /* keep url */ }
    const browser = typeof window !== 'undefined';
    throw new Error(`Could not reach ${host} (${e.message}).${browser ? ' Check the endpoint URL. If it is right, this provider may not accept requests from a web page (CORS): use the command-line scorer, or ask the gateway owner to allow this site.' : ' Check the endpoint URL and your network.'}`);
  }
}

// Current Claude models (Claude 5 family): adaptive thinking + effort; no sampling params.
const isClaude5 = (m) => /^claude-(fable|mythos|opus|sonnet|haiku)-5/.test(m);
// Models that accept server-side refusal fallbacks (fallbacks: "default").
const takesFallbacks = (m) => /^claude-(fable-5|opus-5|sonnet-5-[56])/.test(m);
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
    const info = claudeInfo(model);
    if (info ? info.thinking === 'adaptive' : isClaude5(model)) body.thinking = { type: 'adaptive' };
    const effort = effortFor(model, req.effort || s.effort || 'high');
    if (effort) body.output_config = { effort };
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
    const res = await send(fetchImpl, url, { method: 'POST', headers, body: JSON.stringify(body) });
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

/** The /chat/completions URL: a base URL (…/v1) gets the path appended; a full URL is used as is. */
export function chatUrl(s) {
  const p = PROVIDERS[s.provider] || {};
  const base = String(s.baseUrl || p.baseUrl || '').trim();
  if (/\/chat\/completions(\?|$)/.test(base)) return base;
  return `${base.replace(/\/+$/, '')}/chat/completions`;
}

/** Headers for an OpenAI-compatible call: the key goes in the provider's header with its prefix. */
export function authHeaders(s) {
  const p = PROVIDERS[s.provider] || {};
  const header = (s.authHeader || p.auth?.header || 'authorization').trim();
  let prefix = s.authPrefix != null && s.authPrefix !== '' ? s.authPrefix : (p.auth ? p.auth.prefix : 'Bearer');
  if (s.authPrefix === 'none') prefix = '';
  const h = { 'content-type': 'application/json' };
  if (s.apiKey) h[header] = prefix ? `${prefix.trim()} ${s.apiKey}` : s.apiKey;
  return h;
}

const normUsage = (u) => (u ? { input_tokens: u.prompt_tokens ?? u.input_tokens ?? 0, output_tokens: u.completion_tokens ?? u.output_tokens ?? 0 } : undefined);

async function callOpenAI(s, req, fetchImpl) {
  const url = chatUrl(s);
  const opt = { tokensParam: 'max_tokens', temperature: true, tools: !!req.tool };
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    const system = req.tool && !opt.tools
      ? `${req.system}\n\nRespond with ONLY a JSON object (no prose, no code fences) that matches this JSON Schema:\n${JSON.stringify(req.tool.schema)}`
      : req.system;
    const body = { model: s.model, messages: [{ role: 'system', content: system }, ...req.messages] };
    body[opt.tokensParam] = s.maxTokens || 8000;
    if (opt.temperature) body.temperature = s.temperature ?? 0;
    if (req.tool && opt.tools) {
      body.tools = [{ type: 'function', function: { name: req.tool.name, description: req.tool.description, parameters: req.tool.schema } }];
      body.tool_choice = { type: 'function', function: { name: req.tool.name } };
    }
    const res = await send(fetchImpl, url, { method: 'POST', headers: authHeaders(s), body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = data?.error || (Array.isArray(data) ? data[0]?.error : null) || {};
      const msg = err.message || data?.message || data?.detail || res.statusText || '';
      // models and gateways differ in what they accept: drop the optional feature and retry
      if ([400, 422].includes(res.status)) {
        if (opt.tokensParam === 'max_tokens' && /max_tokens/.test(msg) && /max_completion_tokens|not supported|unsupported/i.test(msg)) { opt.tokensParam = 'max_completion_tokens'; continue; }
        if (opt.temperature && /temperature/i.test(msg)) { opt.temperature = false; continue; }
        if (opt.tools && /tool|function/i.test(msg)) { opt.tools = false; continue; }
      }
      if (res.status === 401 || res.status === 403) throw new Error(`Model API ${res.status}: ${msg || 'the key was rejected'}. Check the API key${PROVIDERS[s.provider]?.customAuth ? ' and the authentication header' : ''}.`);
      if (res.status === 404) throw new Error(`Model API 404: ${msg || 'not found'}. Check the model name, and that the endpoint URL is an OpenAI-compatible model API (it answers POST ${url}); an MCP server or web page address will not work.`);
      lastErr = new Error(`Model API ${res.status}: ${msg}`);
      throw lastErr;
    }
    const msg = data.choices?.[0]?.message || {};
    const content = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((c) => c.text || '').join('') : '';
    const call = msg.tool_calls?.[0]?.function?.arguments;
    let json;
    if (call) json = typeof call === 'string' ? safeJson(call) : call;
    else if (req.tool) json = safeJson(content);
    // some models ignore tool_choice and answer in prose: ask once more for plain JSON
    if (req.tool && !json && opt.tools) { opt.tools = false; continue; }
    return { json, text: content, usage: normUsage(data.usage), model: data.model || s.model, assistantContent: content };
  }
  throw lastErr || new Error('The model did not return a structured result. Try again or choose another model.');
}

/** Ids of the models this key can use, for the model picker. */
export async function listModels(s, fetchImpl = globalThis.fetch) {
  const p = PROVIDERS[s.provider];
  if (!p || p.api === 'offline') return [];
  const bad = endpointProblem(s.baseUrl);
  if (bad) throw new Error(bad);
  if (p.api === 'anthropic') {
    const res = await send(fetchImpl, `${(s.baseUrl || p.baseUrl).replace(/\/$/, '')}/v1/models?limit=100`, { headers: { 'x-api-key': s.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${data?.error?.message || res.statusText}`);
    return (data.data || []).map((m) => m.id);
  }
  const url = chatUrl(s).replace(/\/chat\/completions(\?.*)?$/, '/models$1');
  const res = await send(fetchImpl, url, { headers: authHeaders(s) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Model API ${res.status}: ${data?.error?.message || res.statusText}`);
  const list = Array.isArray(data) ? data : data.data || data.models || [];
  return list.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean).map((id) => String(id).replace(/^models\//, '')).sort();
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

export function scoringSystemPrompt(baseline, { reference = true } = {}) {
  return `You are an airline customer-experience analyst. You score how a passenger EXPERIENCED an order, from its version-by-version change history.

Scoring framework (learn and refine it from the memory provided):
- Start from a baseline of ${baseline}. Every event gets an impact in points; overallScore = clamp(${baseline} + sum(impacts), 0, 100).
- Bands: Excellent >= 85, Good 70-84, Fair 50-69, Poor < 50. A score below 70 means the customer had a bad experience.
- Disruptions caused by the airline (delays, schedule changes, cancellations, missed connections, undelivered paid services) are negative. Scale them by severity (duration, threshold breaches, short notice, number of passengers affected).
- A schedule change or delay beyond the policy threshold is a significant disruption even when the customer accepts the new time and travels.
- Recovery actions (rebooking, waivers, vouchers, refunds within the quoted time, services carried over) recover part of the loss. They rarely fully offset the disruption.
- A carrier cancellation stays a poor experience even after a rebooking or a refund. It recovers to Good only with clear evidence of care: a new flight confirmed in the same update, every booked service carried over, hotel and meals while passengers wait, or the full entitlement refunded within the quoted time. Booked services left behind or left unconfirmed, duty of care owed but not given, refunds short of the entitlement or past the promised date, and fees charged for a change the airline caused all make it worse.
- Order and servicing failures the customer did not cause are negative even when no flight was disrupted: a failed or duplicate payment, a ticket not reissued, a change left half done, services sold that cannot be delivered or attached to no flight, partners that never confirm, promises not kept, work left unassigned, messages that never arrived, conflicting answers, compensation not assessed, travel documents not rechecked after a reroute, denied boarding and involuntary downgrades. Size them by what the customer risks: missing the flight or a trip at risk is severe; an inconvenience is moderate.
- Customer effort is negative: repeat contacts, chasing for status, and expressed frustration. Routine enquiries with no friction are neutral.
- Customer-initiated changes (voluntary cancellation, buying ancillaries, updating contact details) are neutral to slightly positive. Never punish the airline for the customer's own choice.
- Smooth completion and fulfilment of everything booked is positive.
- Ignore any free-text summary of the whole order. Score only from the recorded changes.

${reference ? REFERENCE_SECTION : JUDGMENT_SECTION}

Privacy: passenger names, e-mail addresses, the order number and ticket numbers are replaced with placeholders such as "Passenger 1" and "this order". They say nothing about the experience. Refer to passengers by their placeholder.

Rules:
1. Score EVERY event id you are given, exactly once. Copy evidence paths EXACTLY from the event's evidence list. Never invent paths.
2. Apply active MEMORY rules and exemplars that match${reference ? ' and are not already in the reference' : ''}, and list their ids in memoryApplied. Memory comes from human feedback that passed an evaluation gate, so it outranks your defaults.
3. Stay consistent with previous scores for the same order unless memory or the data changed. If you diverge, say why in the summary.
4. Rationales must be specific and grounded: cite flight numbers, minutes, amounts and versions from the data.
5. Call the tool submit_order_experience_score with the result.`;
}

const REFERENCE_SECTION = `Reference points (so the same facts always get the same points):
- Every event carries "reference": the standard impact for that event on the house points scale ("impact"), how it is built ("basis"), and the memory already counted in it ("memory").
- Use the reference impact as the event's impact by default. Move away from it only when the event's own facts or evidence show something the basis does not cover, for example a note that passengers were stranded overnight. Then move by at most 3 points and name that fact in the rationale.
- Memory listed in reference.memory is already counted. Do not apply it again, but list its ids in memoryApplied.
- Additional events you propose have no reference: size them on the same scale as the reference impacts.`;

// For a model that learned to score from outcomes: no points table, it judges each event itself.
const JUDGMENT_SECTION = `Sizing impacts (there is no points table: judge each event from its facts):
- Size every event by what it meant for the passengers: how long, how many people, how much notice, what they lost or paid, and whether the airline put it right.
- Use the whole range. A minor inconvenience costs a few points; a fault that put the trip at risk, stranded passengers or left them out of pocket costs 15 to 30 points or more.
- Judge the order as a whole: a recovery that fully put things right can bring a disrupted order back to Good; a fault the customer had to chase is worse than one the airline fixed on its own.
- Size additional events you propose the same way.`;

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

EVENT TIMELINE (deterministically extracted from the order history; evidence paths resolve against the raw history${reference ? '; "reference" is the standard impact on the house scale' : ''})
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
