#!/usr/bin/env node
// Evaluation runner: scores a labelled dataset N times per order and writes a run record.
//
//   node eval/run.mjs --data <dataset.zip|folder> [options]
//   node eval/run.mjs --golden <golden.json> [options]   check every order against its agreed score
//
// Options
//   --engine <provider>          offline (default) or a live provider: anthropic, openai, gemini, azure,
//                                mistral, groq, openrouter, ollama, finetuned, custom. Key: the provider's variable
//                                (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, …) or LLM_API_KEY
//   --model <id>                 model (default claude-opus-5-5 for anthropic; required for most others)
//   --base-url <url>             endpoint (required for azure and custom)
//   --auth-header <name>         header that carries the key (default Authorization)
//   --auth-prefix <text|none>    text before the key (default Bearer)
//   --effort low|medium|high|xhigh|max   (Claude only; default high)
//   --max-tokens <n>             (default 16000)
//   --memory <file|none>         memory to score with (default memory/seed-memory.json)
//   --trials <n>                 independent scores per order (default 3)
//   --sample all|<n>|per-scenario:<k>    stratified sample (default all)
//   --perturb rename,shift,reid|none     robustness re-scores (default all three)
//   --judge none|<provider>      RAGAS-style LLM judge on the first trial (default none)
//   --judge-model <id>           (default: --model when the judge is the --engine provider, else its first preset)
//   --judge-base-url <url>       judge endpoint, when the judge uses another provider than --engine (azure, custom)
//   --judge-auth-header <name>   header that carries the judge key (default Authorization)
//   --judge-auth-prefix <text|none>   text before the judge key (default Bearer)
//                                The judge key comes from its provider's variable (e.g. OPENAI_API_KEY) or
//                                JUDGE_API_KEY, then LLM_API_KEY
//   --concurrency <n>            parallel calls (default 4; offline runs serially)
//   --budget-usd <x>             stop scheduling calls once estimated spend reaches x
//   --estimate                   print the plan and cost estimate, call nothing
//   --yes                        required for a paid run (a live engine or judge that is not on this computer)
//   --name <name>                run name (default <engine>-<date>)
//   --out <file>                 run record (default eval/runs/<name>.json)
//   --resume                     continue an interrupted run from --out
//   --index <csv>                index file, if not inside the dataset
//   --golden <json>              golden data set: orders with the score the team agreed (instead of --data)
//   --orders <folder>            where golden cases that name a "file" are read from (default: next to the JSON)
//   --tolerance <points>         allowed difference from the agreed score, for cases without their own (default 5)
//   --seed <n>                   sampling / perturbation seed (default 7)
//   --expectations <json>        expectations, or a strategy exported from the Evaluation page: thresholds,
//                                judge/scoring prompts and custom KPIs (default eval/config/expectations.json)
//   --scoring-prompt <file>      replace the Claude scoring system prompt (A/B-test a prompt; compare with --baseline)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDataset, openGolden, sampleRows, stripLeakage } from './lib/dataset.mjs';
import { makeEngine, estimateRun } from './lib/engines.mjs';
import { runEval } from './lib/runner.mjs';
import { PERTURBATIONS } from './lib/perturb.mjs';
import { expectationsFrom, computeReport } from './lib/kpis.mjs';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic } from '../js/heuristic.js';
import { scoringSystemPrompt, scoringUserMessage, SCORE_TOOL, PROVIDERS } from '../js/llm.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..');

export function parseArgs(argv) {
  const a = { expectations: path.join(HERE, 'config/expectations.json'), engine: 'offline', model: 'claude-opus-5-5', effort: 'high', maxTokens: 16000, memory: path.join(APP, 'memory/seed-memory.json'), trials: 3, sample: 'all', perturb: Object.keys(PERTURBATIONS), judge: 'none', concurrency: 4, budgetUsd: Infinity, seed: 7 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = () => { const x = argv[++i]; if (x === undefined) throw new Error(`${k} needs a value`); return x; };
    switch (k) {
      case '--data': a.data = v(); break;
      case '--index': a.index = v(); break;
      case '--golden': a.golden = v(); break;
      case '--orders': a.orders = v(); break;
      case '--tolerance': a.tolerance = Number(v()); break;
      case '--engine': a.engine = v(); break;
      case '--model': a.model = v(); a.modelSet = true; break;
      case '--base-url': a.baseUrl = v(); break;
      case '--auth-header': a.authHeader = v(); break;
      case '--auth-prefix': a.authPrefix = v(); break;
      case '--effort': a.effort = v(); break;
      case '--max-tokens': a.maxTokens = Number(v()); break;
      case '--memory': a.memory = v(); break;
      case '--trials': a.trials = Math.max(1, Number(v())); break;
      case '--sample': a.sample = v(); break;
      case '--perturb': { const x = v(); a.perturb = x === 'none' ? [] : x.split(',').map((s) => s.trim()).filter(Boolean); break; }
      case '--judge': a.judge = v(); break;
      case '--judge-model': a.judgeModel = v(); break;
      case '--judge-base-url': a.judgeBaseUrl = v(); break;
      case '--judge-auth-header': a.judgeAuthHeader = v(); break;
      case '--judge-auth-prefix': a.judgeAuthPrefix = v(); break;
      case '--concurrency': a.concurrency = Math.max(1, Number(v())); break;
      case '--budget-usd': a.budgetUsd = Number(v()); break;
      case '--estimate': a.estimate = true; break;
      case '--yes': a.yes = true; break;
      case '--name': a.name = v(); break;
      case '--out': a.out = v(); break;
      case '--resume': a.resume = true; break;
      case '--seed': a.seed = Number(v()); break;
      case '--expectations': a.expectations = v(); break;
      case '--scoring-prompt': a.scoringPrompt = v(); break;
      case '-h': case '--help': a.help = true; break;
      default: throw new Error(`Unknown option ${k}`);
    }
  }
  for (const p of a.perturb) if (!PERTURBATIONS[p]) throw new Error(`Unknown perturbation ${p}. Use ${Object.keys(PERTURBATIONS).join(', ')} or none.`);
  if (!PROVIDERS[a.engine]) throw new Error(`--engine must be one of: ${Object.keys(PROVIDERS).join(', ')}`);
  if (a.judge !== 'none' && (!PROVIDERS[a.judge] || a.judge === 'offline')) throw new Error(`--judge must be none or a live provider: ${Object.keys(PROVIDERS).filter((k) => k !== 'offline').join(', ')}`);
  if (a.engine !== 'offline' && a.engine !== 'anthropic' && !a.modelSet) a.model = PROVIDERS[a.engine].models[0] || '';
  return a;
}

export function loadMemory(file) {
  if (!file || file === 'none') return { memory: [], label: 'none' };
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const memory = Array.isArray(doc) ? doc : doc.memory || [];
  return { memory, label: `${path.basename(file)} (${memory.filter((m) => m.status === 'active').length} active)` };
}

export async function estimate({ dataset, rows, args, memory }) {
  const probe = rows.filter((_, i) => i % Math.max(1, Math.floor(rows.length / 40)) === 0).slice(0, 40);
  const chars = await Promise.all(probe.map(async (row) => {
    const { history } = stripLeakage(await dataset.load(row));
    const timeline = extractTimeline(history);
    return (args.systemPrompt || scoringSystemPrompt(80)).length + JSON.stringify(SCORE_TOOL).length + scoringUserMessage({ timeline, memory: memory.filter((m) => m.status === 'active'), previous: null, baseline: 80, reference: scoreHeuristic(timeline, memory.filter((m) => m.status === 'active')).events }).length;
  }));
  const inputTokens = Math.round(chars.reduce((s, c) => s + c, 0) / chars.length / 3.2);
  return estimateRun({ engine: args.engine, model: args.model, effort: args.effort, judgeModel: args.judgeModel, orders: rows.length, trials: args.trials, perturbCount: args.perturb.length, judge: args.judge !== 'none', inputTokens, customKpis: args.customKpiCount || 0 });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.data && !args.golden)) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    process.exit(args.help ? 0 : 1);
  }
  if (args.data && args.golden) throw new Error('Use --data or --golden, not both.');
  const expectations = expectationsFrom(JSON.parse(fs.readFileSync(args.expectations, 'utf8')));
  const dataset = args.golden
    ? openGolden(args.golden, { orders: args.orders, threshold: expectations.decisionThreshold ?? 70, tolerance: args.tolerance })
    : await openDataset(args.data, { index: args.index });
  const rows = sampleRows(dataset.index, args.sample, args.seed);
  const { memory, label: memoryLabel } = loadMemory(args.memory);
  // a model on this computer (Ollama, the fine-tuned model) costs nothing per call
  const local = (p) => p === 'offline' || !!PROVIDERS[p]?.local;
  const paid = !local(args.engine) || (args.judge !== 'none' && !local(args.judge));
  const live = args.engine !== 'offline' || args.judge !== 'none';
  if (args.scoringPrompt) args.systemPrompt = fs.readFileSync(args.scoringPrompt, 'utf8');
  else if (expectations.scoringSystemPrompt) args.systemPrompt = expectations.scoringSystemPrompt;
  args.customKpiCount = (expectations.customKpis || []).filter((c) => c.enabled !== false).length;
  if (args.judge !== 'none' && !args.judgeModel) args.judgeModel = args.judge === args.engine && !args.judgeBaseUrl ? args.model : PROVIDERS[args.judge]?.models[0] || '';
  const est = await estimate({ dataset, rows, args, memory });

  const date = new Date().toISOString().slice(0, 10);
  const name = args.name || `${args.engine === 'offline' ? 'offline' : args.model}-${date}`;
  const out = args.out || path.join(HERE, 'runs', `${name}.json`);

  console.log(dataset.golden
    ? `Golden    ${dataset.golden.name}: ${dataset.index.length} orders with agreed scores (default tolerance ±${dataset.golden.tolerance}); running ${rows.length}`
    : `Dataset   ${dataset.index.length} orders in ${path.basename(dataset.source)}; running ${rows.length} (sample: ${args.sample})`);
  for (const n of dataset.notes || []) console.log(`          ${n}`);
  console.log(`Engine    ${args.engine === 'offline' ? 'offline heuristic' : `${args.engine}: ${args.model || '(endpoint default)'}${PROVIDERS[args.engine].effort ? `, effort ${args.effort}` : ''}`}; memory ${memoryLabel}`);
  console.log(`Plan      ${args.trials} trial(s) per order, perturbations: ${args.perturb.join(', ') || 'none'}, judge: ${args.judge === 'none' ? 'none' : `${args.judge}${args.judgeModel ? ` ${args.judgeModel}` : ''}`}`);
  if (live) {
    console.log(`Calls     ${est.scoringCalls} scoring${est.judgeCalls ? ` + ${est.judgeCalls} judge` : ''}`);
    if (args.engine !== 'offline') console.log(`Tokens    ~${est.inputTokensPerCall} in / ~${est.outputTokensPerCall} out per scoring call (output is an assumption${PROVIDERS[args.engine].effort ? ` for effort ${args.effort}` : ''})`);
    console.log(paid ? `Estimate  ~$${est.totalUsd.toFixed(2)} at list prices${Number.isFinite(args.budgetUsd) ? `; budget cap $${args.budgetUsd}` : ''}${est.totalUsd === 0 ? ' (no list price known for this model: check it with the provider)' : ''}` : 'Cost      none: the model runs on this computer');
  }
  if (args.estimate) return;
  if (paid && !args.yes) { console.log('\nThis run calls a paid model API. Re-run with --yes to start it (add --budget-usd to cap spend).'); process.exit(2); }

  const keyFor = (prov) => (PROVIDERS[prov]?.env && process.env[PROVIDERS[prov].env]) || process.env.LLM_API_KEY || '';
  const conn = { baseUrl: args.baseUrl || '', authHeader: args.authHeader || '', authPrefix: args.authPrefix || '' };
  const engine = makeEngine({ engine: args.engine, model: args.model, effort: args.effort, maxTokens: args.maxTokens, apiKey: keyFor(args.engine), ...conn, memory, systemPrompt: args.systemPrompt });
  const sameProvider = args.judge === args.engine && !args.judgeBaseUrl;
  const judgeModel = args.judgeModel || (sameProvider ? args.model : PROVIDERS[args.judge]?.models[0] || '');
  const judgeConn = sameProvider ? conn : { baseUrl: args.judgeBaseUrl || '', authHeader: args.judgeAuthHeader || '', authPrefix: args.judgeAuthPrefix || '' };
  const judgeKey = (sameProvider ? keyFor(args.judge) : process.env.JUDGE_API_KEY || keyFor(args.judge));
  const judge = args.judge !== 'none' ? { settings: { provider: args.judge, apiKey: judgeKey, model: judgeModel, ...judgeConn, effort: 'medium', maxTokens: 8000 }, systemPrompt: expectations.judgeSystemPrompt || undefined, customKpis: (expectations.customKpis || []).filter((c) => c.enabled !== false) } : null;
  if (judge && !judge.settings.apiKey && !PROVIDERS[args.judge].keyOptional) throw new Error(`--judge ${args.judge} needs ${PROVIDERS[args.judge].env || 'JUDGE_API_KEY'} (or JUDGE_API_KEY) in the environment.`);
  if (judge && PROVIDERS[args.judge].needsBaseUrl && !judge.settings.baseUrl) throw new Error(`--judge ${args.judge} needs --judge-base-url (or --base-url when it is also the --engine).`);
  if (judge && PROVIDERS[args.judge].api === 'openai' && !judge.settings.model && args.judge !== 'azure') throw new Error(`--judge ${args.judge} needs --judge-model.`);

  const previous = args.resume && fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const save = (run) => fs.writeFileSync(out, JSON.stringify(run));
  const t0 = Date.now();
  let last = 0;
  const run = await runEval({
    dataset, rows, engine, trials: args.trials, perturb: args.perturb, judge, seed: args.seed,
    concurrency: args.engine === 'offline' && !judge ? 1 : args.concurrency, budgetUsd: args.budgetUsd, previous,
    meta: { name, dataset: path.basename(dataset.source), datasetOrders: dataset.index.length, sample: args.sample, memory: memoryLabel, ...(dataset.golden ? { golden: dataset.golden } : {}), model: args.engine === 'offline' ? 'heuristic-v1' : args.model, effort: args.engine === 'offline' ? null : args.effort, estimateUsd: Math.round(est.totalUsd * 100) / 100 },
    onProgress: ({ done, total, spent }) => {
      if (Date.now() - last > 2000 || done === total) { last = Date.now(); process.stdout.write(`\r  ${done}/${total} calls${paid ? `, ~$${spent.toFixed(2)}` : ''}   `); }
    },
    onCheckpoint: save,
  });
  save(run);
  const errors = run.orders.flatMap((o) => o.trials).filter((t) => t?.error).length;
  console.log(`\nWrote ${path.relative(process.cwd(), out)} in ${((Date.now() - t0) / 1000).toFixed(1)}s${errors ? `; ${errors} trial(s) failed` : ''}${run.meta.stoppedByBudget ? '; STOPPED at the budget cap (use --resume to continue)' : ''}.`);
  if (dataset.golden) {
    const g = computeReport(run, { expectations }).kpis.find((k) => k.id === 'golden');
    if (g?.value != null) {
      const m = g.metrics;
      console.log(`Golden    ${m.within} of ${m.scored} orders within tolerance (${Math.round(m.withinToleranceRate * 100)}%); average miss ${m.meanAbsError} pts; bias ${m.bias > 0 ? '+' : ''}${m.bias} pts`);
      for (const c of g.cases.filter((x) => x.scored && !x.within).slice(0, 10)) console.log(`          ${c.caseId}${c.scenarioId ? ` (${c.scenarioId})` : ''}: agreed ${c.expected} ±${c.tolerance}, scored ${c.actual} (${c.error > 0 ? '+' : ''}${c.error})`);
    }
  }
  console.log(`Next: node eval/report.mjs --run ${path.relative(process.cwd(), out)} [--baseline <other run>]`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(1); });
}
