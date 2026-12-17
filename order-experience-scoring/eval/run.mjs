#!/usr/bin/env node
// Evaluation runner: scores a labelled dataset N times per order and writes a run record.
//
//   node eval/run.mjs --data <dataset.zip|folder> [options]
//
// Options
//   --engine offline|anthropic   scoring engine (default offline)
//   --model <id>                 Claude model (default claude-opus-5-5)
//   --effort low|medium|high|xhigh|max   (default high)
//   --max-tokens <n>             (default 16000)
//   --memory <file|none>         memory to score with (default memory/seed-memory.json)
//   --trials <n>                 independent scores per order (default 3)
//   --sample all|<n>|per-scenario:<k>    stratified sample (default all)
//   --perturb rename,shift,reid|none     robustness re-scores (default all three)
//   --judge none|anthropic       RAGAS-style LLM judge on the first trial (default none)
//   --judge-model <id>           (default: same as --model)
//   --concurrency <n>            parallel calls (default 4; offline runs serially)
//   --budget-usd <x>             stop scheduling calls once estimated spend reaches x
//   --estimate                   print the plan and cost estimate, call nothing
//   --yes                        required for a paid run (anthropic engine or judge)
//   --name <name>                run name (default <engine>-<date>)
//   --out <file>                 run record (default eval/runs/<name>.json)
//   --resume                     continue an interrupted run from --out
//   --index <csv>                index file, if not inside the dataset
//   --seed <n>                   sampling / perturbation seed (default 7)
//   --expectations <json>        expectations, or a strategy exported from the Evaluation page: thresholds,
//                                judge/scoring prompts and custom KPIs (default eval/config/expectations.json)
//   --scoring-prompt <file>      replace the Claude scoring system prompt (A/B-test a prompt; compare with --baseline)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDataset, sampleRows, stripLeakage } from './lib/dataset.mjs';
import { makeEngine, estimateRun } from './lib/engines.mjs';
import { runEval } from './lib/runner.mjs';
import { PERTURBATIONS } from './lib/perturb.mjs';
import { expectationsFrom } from './lib/kpis.mjs';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic } from '../js/heuristic.js';
import { scoringSystemPrompt, scoringUserMessage, SCORE_TOOL } from '../js/llm.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..');

export function parseArgs(argv) {
  const a = { expectations: path.join(HERE, 'config/expectations.json'), engine: 'offline', model: 'claude-opus-5-5', effort: 'high', maxTokens: 16000, memory: path.join(APP, 'memory/seed-memory.json'), trials: 3, sample: 'all', perturb: Object.keys(PERTURBATIONS), judge: 'none', concurrency: 4, budgetUsd: Infinity, seed: 7 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = () => { const x = argv[++i]; if (x === undefined) throw new Error(`${k} needs a value`); return x; };
    switch (k) {
      case '--data': a.data = v(); break;
      case '--index': a.index = v(); break;
      case '--engine': a.engine = v(); break;
      case '--model': a.model = v(); break;
      case '--effort': a.effort = v(); break;
      case '--max-tokens': a.maxTokens = Number(v()); break;
      case '--memory': a.memory = v(); break;
      case '--trials': a.trials = Math.max(1, Number(v())); break;
      case '--sample': a.sample = v(); break;
      case '--perturb': { const x = v(); a.perturb = x === 'none' ? [] : x.split(',').map((s) => s.trim()).filter(Boolean); break; }
      case '--judge': a.judge = v(); break;
      case '--judge-model': a.judgeModel = v(); break;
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
  if (!['offline', 'anthropic'].includes(a.engine)) throw new Error('--engine must be offline or anthropic');
  if (!['none', 'anthropic'].includes(a.judge)) throw new Error('--judge must be none or anthropic');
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
  return estimateRun({ engine: args.engine, model: args.model, effort: args.effort, judgeModel: args.judgeModel, orders: rows.length, trials: args.trials, perturbCount: args.perturb.length, judge: args.judge === 'anthropic', inputTokens, customKpis: args.customKpiCount || 0 });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.data) {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
    process.exit(args.help ? 0 : 1);
  }
  const dataset = await openDataset(args.data, { index: args.index });
  const rows = sampleRows(dataset.index, args.sample, args.seed);
  const { memory, label: memoryLabel } = loadMemory(args.memory);
  const paid = args.engine !== 'offline' || args.judge !== 'none';
  const expectations = expectationsFrom(JSON.parse(fs.readFileSync(args.expectations, 'utf8')));
  if (args.scoringPrompt) args.systemPrompt = fs.readFileSync(args.scoringPrompt, 'utf8');
  else if (expectations.scoringSystemPrompt) args.systemPrompt = expectations.scoringSystemPrompt;
  args.customKpiCount = (expectations.customKpis || []).filter((c) => c.enabled !== false).length;
  const est = await estimate({ dataset, rows, args, memory });

  const date = new Date().toISOString().slice(0, 10);
  const name = args.name || `${args.engine === 'offline' ? 'offline' : args.model}-${date}`;
  const out = args.out || path.join(HERE, 'runs', `${name}.json`);

  console.log(`Dataset   ${dataset.index.length} orders in ${path.basename(dataset.source)}; running ${rows.length} (sample: ${args.sample})`);
  console.log(`Engine    ${args.engine === 'offline' ? 'offline heuristic' : `${args.model}, effort ${args.effort}`}; memory ${memoryLabel}`);
  console.log(`Plan      ${args.trials} trial(s) per order, perturbations: ${args.perturb.join(', ') || 'none'}, judge: ${args.judge}`);
  if (paid) {
    console.log(`Calls     ${est.scoringCalls} scoring${est.judgeCalls ? ` + ${est.judgeCalls} judge` : ''}`);
    if (args.engine !== 'offline') console.log(`Tokens    ~${est.inputTokensPerCall} in / ~${est.outputTokensPerCall} out per scoring call (output is an assumption for effort ${args.effort})`);
    console.log(`Estimate  ~$${est.totalUsd.toFixed(2)} at list prices${Number.isFinite(args.budgetUsd) ? `; budget cap $${args.budgetUsd}` : ''}`);
  }
  if (args.estimate) return;
  if (paid && !args.yes) { console.log('\nThis run calls the Claude API and costs money. Re-run with --yes to start it (add --budget-usd to cap spend).'); process.exit(2); }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  const engine = makeEngine({ engine: args.engine, model: args.model, effort: args.effort, maxTokens: args.maxTokens, apiKey, memory, systemPrompt: args.systemPrompt });
  const judge = args.judge === 'anthropic' ? { settings: { provider: 'anthropic', apiKey, model: args.judgeModel || args.model, effort: 'medium', maxTokens: 8000 }, systemPrompt: expectations.judgeSystemPrompt || undefined, customKpis: (expectations.customKpis || []).filter((c) => c.enabled !== false) } : null;
  if (judge && !apiKey) throw new Error('--judge anthropic needs ANTHROPIC_API_KEY in the environment.');

  const previous = args.resume && fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const save = (run) => fs.writeFileSync(out, JSON.stringify(run));
  const t0 = Date.now();
  let last = 0;
  const run = await runEval({
    dataset, rows, engine, trials: args.trials, perturb: args.perturb, judge, seed: args.seed,
    concurrency: args.engine === 'offline' && !judge ? 1 : args.concurrency, budgetUsd: args.budgetUsd, previous,
    meta: { name, dataset: path.basename(dataset.source), datasetOrders: dataset.index.length, sample: args.sample, memory: memoryLabel, model: args.engine === 'offline' ? 'heuristic-v1' : args.model, effort: args.engine === 'offline' ? null : args.effort, estimateUsd: Math.round(est.totalUsd * 100) / 100 },
    onProgress: ({ done, total, spent }) => {
      if (Date.now() - last > 2000 || done === total) { last = Date.now(); process.stdout.write(`\r  ${done}/${total} calls${paid ? `, ~$${spent.toFixed(2)}` : ''}   `); }
    },
    onCheckpoint: save,
  });
  save(run);
  const errors = run.orders.flatMap((o) => o.trials).filter((t) => t?.error).length;
  console.log(`\nWrote ${path.relative(process.cwd(), out)} in ${((Date.now() - t0) / 1000).toFixed(1)}s${errors ? `; ${errors} trial(s) failed` : ''}${run.meta.stoppedByBudget ? '; STOPPED at the budget cap (use --resume to continue)' : ''}.`);
  console.log(`Next: node eval/report.mjs --run ${path.relative(process.cwd(), out)} [--baseline <other run>]`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`Error: ${e.message}`); process.exit(1); });
}
