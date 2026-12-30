#!/usr/bin/env node
// Training data for a local model that scores orders the way this app asks it to
// (for example with the FIneTune project: https://github.com/jerrymatjacob999/FIneTune).
//
//   node eval/export-training.mjs --data <dataset.zip|folder> --splits <split_orders.json> --out <dir>
//
// For every order it records the exact request this app sends to an OpenAI-compatible model:
// the system prompt, the scoring message (personal details already replaced by placeholders)
// and the tool definition. It pairs that with the answer the model should give.
//
// Options
//   --splits <json>      which orders are for training: {"train": [files], "val": [...], "test": [...]}
//                        (FIneTune writes it as split_orders.json). Test orders get no answers; they
//                        are listed in <out>/test_index.csv for: node eval/run.mjs --index <that file>
//   --teacher rules      where the answers come from. rules (default, free): the rule-based scale's
//                        reference impact for every event, with a rationale built from the facts
//                        the extractor found. The model learns the answer format and to follow
//                        the reference; it will not judge better than the rules.
//   --teacher claude     Claude scores each training order through this app's own engine (any live
//                        provider id works too: anthropic, openai, ...). Answers that fail the app's
//                        checks (an event left unscored, a refusal, an error) are left out. Paid:
//     --model <id>       (default claude-haiku-5-5)   --effort <level> (default high)
//     --max-tokens <n>   (default 16000)              --concurrency <n> (default 4)
//     --budget-usd <x>   stop calling once the estimated spend reaches x
//     --estimate         print the cost estimate and stop      --yes   required to start paid calls
//                        Key: the provider's variable (ANTHROPIC_API_KEY, ...) or LLM_API_KEY.
//                        Answers are kept in <out>/teacher_answers.jsonl: a rerun only pays for
//                        orders still without one (--refresh asks again for every order).
//   --memory <file|none> memory to score with (default memory/seed-memory.json, as the app uses)
//
// Writes <out>/scoring_train.jsonl, scoring_val.jsonl (one chat per order: {"messages": [system,
// user, assistant], "tools": "<JSON>"}), test_index.csv and export_stats.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDataset } from './lib/dataset.mjs';
import { stripLeakage } from './lib/dataset-core.mjs';
import { frozenStore, makeEngine, costUsd } from './lib/engines.mjs';
import { loadMemory, estimate } from './run.mjs';
import { PROVIDERS } from '../js/llm.js';
import { scoreOrder } from '../js/scorer.js';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic, BASELINE } from '../js/heuristic.js';
import { makeRedactor } from '../js/privacy.js';
import { clamp } from '../js/util.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_EVIDENCE = 3; // paths cited per event: enough to ground it, short enough to learn

export function parseArgs(argv) {
  const a = { teacher: 'rules', memory: path.join(HERE, '..', 'memory', 'seed-memory.json'), model: 'claude-haiku-5-5', effort: 'high', maxTokens: 16000, concurrency: 4, budgetUsd: Infinity, baseUrl: '' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => { if (i + 1 >= argv.length) throw new Error(`${k} needs a value`); return argv[++i]; };
    if (k === '--data') a.data = v();
    else if (k === '--splits') a.splits = v();
    else if (k === '--out') a.out = v();
    else if (k === '--teacher') a.teacher = v();
    else if (k === '--memory') a.memory = v();
    else if (k === '--index') a.index = v();
    else if (k === '--model') a.model = v();
    else if (k === '--effort') a.effort = v();
    else if (k === '--max-tokens') a.maxTokens = Number(v());
    else if (k === '--concurrency') a.concurrency = Math.max(1, Number(v()) || 1);
    else if (k === '--budget-usd') a.budgetUsd = Number(v());
    else if (k === '--base-url') a.baseUrl = v();
    else if (k === '--estimate') a.estimate = true;
    else if (k === '--yes') a.yes = true;
    else if (k === '--refresh') a.refresh = true;
    else throw new Error(`Unknown option ${k}`);
  }
  if (!a.data || !a.splits || !a.out) throw new Error('usage: node eval/export-training.mjs --data <dataset> --splits <split_orders.json> --out <dir> [--teacher rules|claude] [--memory file|none]');
  if (a.teacher === 'claude') a.teacher = 'anthropic';
  if (a.teacher !== 'rules' && (!PROVIDERS[a.teacher] || a.teacher === 'offline')) throw new Error(`--teacher must be rules, claude or a live provider: ${Object.keys(PROVIDERS).filter((k) => k !== 'offline').join(', ')}`);
  return a;
}

const signed = (n) => `${n > 0 ? '+' : ''}${n}`;

/**
 * The answer the rule-based scale gives, in the shape of SCORE_TOOL's arguments: every event at
 * its reference impact, grounded in the evidence paths the extractor found.
 */
export function rulesAnswer(timeline, memory) {
  const ref = scoreHeuristic(timeline, memory);
  const events = ref.events.filter((e) => e.type !== 'REVIEWER_CALIBRATION').map((e) => {
    const basis = (e.factors || []).filter((f) => !f.memoryId && f.points).map((f) => `${signed(f.points)} ${f.label}`);
    return {
      eventId: e.id,
      impact: e.impact,
      rationale: `${e.description} ${basis.length ? `Reference impact ${signed(e.impact)}: ${basis.join('; ')}.` : 'Neutral on the reference scale.'}`.trim(),
      evidencePaths: (e.evidence || []).map((x) => x.path).slice(0, MAX_EVIDENCE),
      memoryApplied: e.memoryApplied || [],
    };
  });
  const overallScore = Math.round(clamp(BASELINE + events.reduce((s, e) => s + e.impact, 0), 0, 100));
  return { events, overallScore, summary: ref.summary, keyDrivers: ref.keyDrivers, confidence: 'medium' };
}

/**
 * One training example: runs the app's own scorer with a stand-in model that records the request
 * and answers with `answer`, so the request is byte for byte what the app sends, and the answer
 * is checked by the same validation as a real model's (every event scored, paths exist, sum adds up).
 */
export async function trainingExample(history, memory, makeAnswer) {
  const timeline = extractTimeline(history);
  const privacy = makeRedactor(history, timeline.orderId);
  const answer = privacy.redact(makeAnswer(timeline, memory));
  let request;
  const fetchImpl = async (url, init) => {
    request = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ model: 'teacher', choices: [{ message: { content: JSON.stringify(answer) } }] }) };
  };
  const { result } = await scoreOrder(history, { settings: { provider: 'finetuned', model: 'default_model' }, store: frozenStore(memory), fetchImpl });
  const problems = [...result.warnings.filter((w) => !/server-side fallback/.test(w))];
  if (result.overallScore !== answer.overallScore) problems.push(`score ${result.overallScore} != ${answer.overallScore}`);
  return {
    record: { messages: [...request.messages, { role: 'assistant', content: JSON.stringify(answer) }], tools: JSON.stringify(request.tools) },
    score: result.overallScore,
    problems,
  };
}

/**
 * A live model's validated score (names restored, ungrounded paths already dropped by the app)
 * in the shape of SCORE_TOOL's arguments. null when it left an event unscored: an answer to learn
 * from must score every event.
 */
export function answerFromResult(result) {
  if ((result.warnings || []).some((w) => /did not score/.test(w))) return null;
  const events = result.events.filter((e) => e.type !== 'MODEL_DETECTED' && e.type !== 'REVIEWER_CALIBRATION');
  const extra = result.events.filter((e) => e.type === 'MODEL_DETECTED');
  return {
    events: events.map((e) => ({ eventId: e.id, impact: e.impact, rationale: e.rationale, evidencePaths: e.citedPaths || [], memoryApplied: e.memoryApplied || [] })),
    ...(extra.length ? { additionalEvents: extra.map((e) => ({ version: e.version, title: e.title, impact: e.impact, rationale: e.rationale, evidencePaths: e.citedPaths || [] })) } : {}),
    overallScore: result.overallScore,
    summary: result.summary,
    keyDrivers: result.keyDrivers || [],
    confidence: result.confidence || 'medium',
  };
}

async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}

/**
 * Teacher answers for the orders that need one, from the cache file or by scoring them with a live
 * model. Returns Map file -> { answer } | { error }.
 */
async function teacherAnswers(args, dataset, rows, memory, fetchImpl) {
  const cacheFile = path.join(args.out, 'teacher_answers.jsonl');
  const engineId = `${args.teacher}/${args.model}/${args.effort}`;
  const cache = new Map();
  if (!args.refresh && fs.existsSync(cacheFile)) {
    for (const line of fs.readFileSync(cacheFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const r = JSON.parse(line);
      if (r.engine === engineId && r.answer) cache.set(r.file, r);
    }
  }
  const todo = rows.filter((r) => !cache.has(r.file));
  const est = await estimate({ dataset, rows: todo.length ? todo : rows.slice(0, 1), args: { engine: args.teacher, model: args.model, effort: args.effort, trials: 1, perturb: [], judge: 'none' }, memory });
  const total = todo.length ? est.totalUsd : 0;
  console.log(`Teacher   ${engineId}: ${rows.length - todo.length} answers already saved, ${todo.length} orders to score`);
  if (todo.length) console.log(`Estimate  ~$${total.toFixed(2)} at list prices (~${est.inputTokensPerCall} in / ~${est.outputTokensPerCall} out tokens per order)${Number.isFinite(args.budgetUsd) ? `; budget cap $${args.budgetUsd}` : ''}${PROVIDERS[args.teacher].local ? ' (runs on this computer: no cost)' : ''}`);
  if (args.estimate) return null;
  if (todo.length && !PROVIDERS[args.teacher].local && !args.yes) throw new Error('This calls a paid model API. Re-run with --yes to start (add --budget-usd to cap spend).');
  const p = PROVIDERS[args.teacher];
  const apiKey = (p.env && process.env[p.env]) || process.env.LLM_API_KEY || '';
  const engine = todo.length ? makeEngine({ engine: args.teacher, model: args.model, effort: args.effort, maxTokens: args.maxTokens, apiKey, baseUrl: args.baseUrl, memory, fetchImpl, backoffMs: fetchImpl ? 0 : 2000 }) : null;
  const fd = fs.openSync(cacheFile, args.refresh ? 'w' : 'a');
  const out = new Map([...cache].map(([f, r]) => [f, { answer: r.answer }]));
  let spent = 0, done = 0, stopped = false;
  await pool(todo, args.concurrency, async (row) => {
    if (spent >= args.budgetUsd) { stopped = true; return; }
    const { history } = stripLeakage(await dataset.load(row));
    const scored = await engine.score(history);
    done++;
    if (scored.error) { out.set(row.file, { error: scored.error }); }
    else {
      spent += costUsd(scored.result.engine?.model || args.model, scored.result.usage);
      const raw = answerFromResult(scored.result);
      if (!raw) out.set(row.file, { error: 'an event was left unscored' });
      else {
        const answer = makeRedactor(history, scored.result.orderId).redact(raw);
        out.set(row.file, { answer });
        fs.writeSync(fd, `${JSON.stringify({ file: row.file, engine: engineId, answer, score: answer.overallScore })}\n`);
      }
    }
    process.stdout.write(`\r  ${done}/${todo.length} orders scored, ~$${spent.toFixed(2)}   `);
  });
  fs.closeSync(fd);
  if (todo.length) process.stdout.write('\n');
  if (stopped) console.log(`Stopped at the budget cap ($${args.budgetUsd}). Re-run to continue: saved answers are not paid for again.`);
  return out;
}

const csvCell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));

export async function main(argv = process.argv.slice(2), { fetchImpl } = {}) {
  const args = parseArgs(argv);
  const splits = JSON.parse(fs.readFileSync(args.splits, 'utf8'));
  const splitOf = new Map();
  for (const [name, files] of Object.entries(splits)) for (const f of files) splitOf.set(path.basename(f), name);
  const dataset = await openDataset(args.data, { index: args.index });
  const { memory, label: memoryLabel } = loadMemory(args.memory);
  fs.mkdirSync(args.out, { recursive: true });

  const files = { train: fs.openSync(path.join(args.out, 'scoring_train.jsonl'), 'w'), val: fs.openSync(path.join(args.out, 'scoring_val.jsonl'), 'w') };
  const stats = { teacher: args.teacher, memory: memoryLabel, orders: dataset.index.length, train: 0, val: 0, test: 0, notInSplits: 0, rejected: [], chars: { max: 0, total: 0 }, label: {} };
  const testRows = [];
  const active = memory.filter((m) => m.status === 'active');
  let answers = null;
  if (args.teacher !== 'rules') {
    const need = dataset.index.filter((r) => ['train', 'val'].includes(splitOf.get(path.basename(r.file))));
    answers = await teacherAnswers(args, dataset, need, memory, fetchImpl);
    if (!answers) { Object.values(files).forEach((fd) => fs.closeSync(fd)); return null; }
    stats.teacherModel = args.model;
    stats.teacherErrors = 0;
  }
  for (const row of dataset.index) {
    const split = splitOf.get(path.basename(row.file));
    if (!split) { stats.notInSplits++; continue; }
    if (split === 'test') { testRows.push(row); stats.test++; continue; }
    let makeAnswer = rulesAnswer;
    if (answers) {
      const a = answers.get(row.file);
      if (!a?.answer) { if (a?.error) stats.teacherErrors++; else stats.noAnswer = (stats.noAnswer || 0) + 1; if (a?.error) stats.rejected.push({ file: row.file, problems: [a.error.slice(0, 200)] }); continue; }
      makeAnswer = () => a.answer;
    }
    const { history } = stripLeakage(await dataset.load(row));
    const ex = await trainingExample(history, active, makeAnswer);
    if (ex.problems.length) { stats.rejected.push({ file: row.file, problems: ex.problems.slice(0, 3) }); continue; }
    fs.writeSync(files[split], `${JSON.stringify(ex.record)}\n`);
    stats[split]++;
    const chars = ex.record.messages.reduce((s, m) => s + m.content.length, 0) + ex.record.tools.length;
    stats.chars.max = Math.max(stats.chars.max, chars);
    stats.chars.total += chars;
    if (row.label) {
      const l = (stats.label[row.label] ||= { n: 0, below70: 0 });
      l.n++; if (ex.score < 70) l.below70++;
    }
  }
  Object.values(files).forEach((fd) => fs.closeSync(fd));
  const cols = Object.keys(testRows[0] || { file: '' });
  fs.writeFileSync(path.join(args.out, 'test_index.csv'), [cols.join(','), ...testRows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n');
  stats.chars.mean = Math.round(stats.chars.total / Math.max(1, stats.train + stats.val));
  delete stats.chars.total;
  fs.writeFileSync(path.join(args.out, 'export_stats.json'), JSON.stringify(stats, null, 1));

  console.log(`Teacher ${args.teacher === 'rules' ? 'rules' : `${args.teacher} ${args.model}`}; memory ${memoryLabel}`);
  console.log(`Wrote ${stats.train} training and ${stats.val} validation examples to ${args.out}; ${stats.test} test orders listed in test_index.csv`);
  console.log(`Characters per example: mean ${stats.chars.mean}, max ${stats.chars.max}`);
  for (const [label, l] of Object.entries(stats.label)) console.log(`  ${label}: ${l.below70} of ${l.n} answers score below 70`);
  if (stats.notInSplits) console.log(`${stats.notInSplits} orders are not in the splits file and were skipped.`);
  if (stats.rejected.length) console.log(`${stats.rejected.length} orders were skipped because their answer failed the app's checks or the teacher returned none (see export_stats.json).`);
  if (stats.noAnswer) console.log(`${stats.noAnswer} orders have no teacher answer yet (budget cap): re-run to continue.`);
  return stats;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
