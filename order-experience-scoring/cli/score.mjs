#!/usr/bin/env node
// Score order-history JSON files from the command line.
//   ANTHROPIC_API_KEY=... node cli/score.mjs samples/*.json      (live Claude, the default when a key is set)
//   ANTHROPIC_API_KEY=... node cli/score.mjs --model claude-sonnet-5-5 --effort medium order.json
//   node cli/score.mjs --provider offline samples/*.json             (heuristic, no key)
//   OPENAI_API_KEY=... node cli/score.mjs --provider openai --model <model-id> order.json
//   GEMINI_API_KEY=... node cli/score.mjs --provider gemini --model <model-id> order.json
//   LLM_API_KEY=... node cli/score.mjs --provider custom --base-url https://gateway.example.com/v1 --model <id> order.json
//   node cli/score.mjs --list-models --provider openai                 (models your key can use)
//   node cli/score.mjs --memory memory/seed-memory.json --json order.json > result.json
// Providers: anthropic, openai, gemini, azure, mistral, groq, openrouter, ollama, finetuned, custom, offline.
// Each reads its own key variable (see js/llm.js PROVIDERS); LLM_API_KEY works for any of them.
import fs from 'node:fs';
import path from 'node:path';
import { scoreOrder } from '../js/scorer.js';
import { Store } from '../js/memory.js';
import { PROVIDERS, listModels, endpointProblem, engineLabel } from '../js/llm.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const flag = (name) => { const i = args.indexOf(`--${name}`); if (i < 0) return false; args.splice(i, 1); return true; };

const provider = opt('provider', process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'offline');
const preset = PROVIDERS[provider];
if (!preset) {
  console.error(`Unknown provider "${provider}". Use one of: ${Object.keys(PROVIDERS).join(', ')}.`);
  process.exit(1);
}
const settings = {
  provider,
  model: opt('model', preset.models[0] || ''),
  effort: opt('effort', 'high'),
  maxTokens: Number(opt('max-tokens', 16000)),
  baseUrl: opt('base-url', ''),
  authHeader: opt('auth-header', ''),
  authPrefix: opt('auth-prefix', ''),
  apiKey: (preset.env && process.env[preset.env]) || process.env.LLM_API_KEY || '',
};
const memFile = opt('memory', path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'memory', 'seed-memory.json'));
const asJson = flag('json');
const verbose = flag('verbose');
const wantModels = flag('list-models');

const usage = 'usage: node cli/score.mjs [--provider ' + Object.keys(PROVIDERS).join('|') + '] [--model M] [--base-url URL] [--auth-header H] [--auth-prefix P|none] [--effort low|medium|high|xhigh|max] [--max-tokens N] [--memory file] [--json] [--verbose] [--list-models] <order.json>...';
if (provider !== 'offline' && !settings.apiKey && !preset.keyOptional) {
  console.error(`Set ${preset.env && preset.env !== 'LLM_API_KEY' ? `${preset.env} (or LLM_API_KEY)` : 'LLM_API_KEY'} to use --provider ${provider}.`);
  process.exit(1);
}
if (preset.needsBaseUrl && !settings.baseUrl) {
  console.error(`--provider ${provider} needs --base-url. ${preset.baseUrlHint || ''}`);
  process.exit(1);
}
if (provider !== 'offline' && endpointProblem(settings.baseUrl)) {
  console.error(endpointProblem(settings.baseUrl));
  process.exit(1);
}
if (wantModels) {
  try { for (const id of await listModels(settings)) console.log(id); process.exit(0); } catch (e) { console.error(e.message); process.exit(1); }
}
if (!args.length) {
  console.error(usage);
  process.exit(1);
}
if (preset.api === 'openai' && !settings.model && provider !== 'azure') {
  console.error(`Choose a model with --model (run with --list-models to see the ones your key can use).`);
  process.exit(1);
}

if (provider === 'offline' && !asJson) console.error('Offline heuristic (no ANTHROPIC_API_KEY set). Set a key and --provider to score with a live model.');
else if (!asJson) console.error(`Engine: ${engineLabel(settings)}`);

const store = new Store();
if (fs.existsSync(memFile)) store.importJson(fs.readFileSync(memFile, 'utf8'));

const out = [];
for (const f of args) {
  const history = JSON.parse(fs.readFileSync(f, 'utf8'));
  let result;
  try { ({ result } = await scoreOrder(history, { settings, store })); } catch (e) { console.error(`${path.basename(f)}: ${e.message}`); process.exitCode = 1; continue; }
  out.push(result);
  if (asJson) continue;
  console.log(`\n${result.orderId}  ${result.overallScore}/100  ${result.band}   (${path.basename(f)}, ${result.engine.provider}/${result.engine.model})`);
  console.log(`  ${result.summary}`);
  for (const e of result.events) {
    console.log(`  v${String(e.version ?? '-').padEnd(2)} ${(e.impact > 0 ? '+' : '') + e.impact}`.padEnd(12) + `${e.title}${e.memoryApplied?.length ? `  [${e.memoryApplied.join(', ')}]` : ''}`);
    if (verbose) console.log(`         ${e.rationale}`);
  }
  for (const w of result.warnings || []) console.log(`  ! ${w}`);
}
if (asJson) console.log(JSON.stringify(out.length === 1 ? out[0] : out, null, 2));
