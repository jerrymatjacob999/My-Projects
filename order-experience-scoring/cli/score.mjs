#!/usr/bin/env node
// Score order-history JSON files from the command line.
//   ANTHROPIC_API_KEY=... node cli/score.mjs samples/*.json      (live Claude, the default when a key is set)
//   ANTHROPIC_API_KEY=... node cli/score.mjs --model claude-sonnet-5-5 --effort medium order.json
//   node cli/score.mjs --provider offline samples/*.json             (heuristic, no key)
//   OPENAI_API_KEY=... node cli/score.mjs --provider openai --model openai/gpt-oss-120b --base-url https://openrouter.ai/api/v1 order.json
//   node cli/score.mjs --memory memory/seed-memory.json --json order.json > result.json
import fs from 'node:fs';
import path from 'node:path';
import { scoreOrder } from '../js/scorer.js';
import { Store } from '../js/memory.js';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
const flag = (name) => { const i = args.indexOf(`--${name}`); if (i < 0) return false; args.splice(i, 1); return true; };

const provider = opt('provider', process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'offline');
const settings = {
  provider,
  model: opt('model', provider === 'openai' ? 'openai/gpt-oss-120b' : 'claude-opus-5-5'),
  effort: opt('effort', 'high'),
  maxTokens: Number(opt('max-tokens', 16000)),
  baseUrl: opt('base-url', ''),
  apiKey: provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY,
};
const memFile = opt('memory', path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'memory', 'seed-memory.json'));
const asJson = flag('json');
const verbose = flag('verbose');

if (!args.length) {
  console.error('usage: node cli/score.mjs [--provider anthropic|openai|offline] [--model M] [--effort low|medium|high|xhigh|max] [--max-tokens N] [--base-url URL] [--memory file] [--json] [--verbose] <order.json>...');
  process.exit(1);
}
if (provider !== 'offline' && !settings.apiKey) {
  console.error(`Set ${provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'} to use --provider ${provider}.`);
  process.exit(1);
}

if (provider === 'offline' && !asJson) console.error('Offline heuristic (no ANTHROPIC_API_KEY set). Set the key to score with live Claude.');

const store = new Store();
if (fs.existsSync(memFile)) store.importJson(fs.readFileSync(memFile, 'utf8'));

const out = [];
for (const f of args) {
  const history = JSON.parse(fs.readFileSync(f, 'utf8'));
  const { result } = await scoreOrder(history, { settings, store });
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
