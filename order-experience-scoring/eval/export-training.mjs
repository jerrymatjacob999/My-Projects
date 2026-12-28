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
//   --memory <file|none> memory to score with (default memory/seed-memory.json, as the app uses)
//
// Writes <out>/scoring_train.jsonl, scoring_val.jsonl (one chat per order: {"messages": [system,
// user, assistant], "tools": "<JSON>"}), test_index.csv and export_stats.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDataset } from './lib/dataset.mjs';
import { stripLeakage } from './lib/dataset-core.mjs';
import { frozenStore } from './lib/engines.mjs';
import { loadMemory } from './run.mjs';
import { scoreOrder } from '../js/scorer.js';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic, BASELINE } from '../js/heuristic.js';
import { makeRedactor } from '../js/privacy.js';
import { clamp } from '../js/util.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_EVIDENCE = 3; // paths cited per event: enough to ground it, short enough to learn

export function parseArgs(argv) {
  const a = { teacher: 'rules', memory: path.join(HERE, '..', 'memory', 'seed-memory.json') };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = () => { if (i + 1 >= argv.length) throw new Error(`${k} needs a value`); return argv[++i]; };
    if (k === '--data') a.data = v();
    else if (k === '--splits') a.splits = v();
    else if (k === '--out') a.out = v();
    else if (k === '--teacher') a.teacher = v();
    else if (k === '--memory') a.memory = v();
    else if (k === '--index') a.index = v();
    else throw new Error(`Unknown option ${k}`);
  }
  if (!a.data || !a.splits || !a.out) throw new Error('usage: node eval/export-training.mjs --data <dataset> --splits <split_orders.json> --out <dir> [--teacher rules] [--memory file|none]');
  if (a.teacher !== 'rules') throw new Error('--teacher: only "rules" is available so far.');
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

const csvCell = (v) => (/[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? ''));

export async function main(argv = process.argv.slice(2)) {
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
  for (const row of dataset.index) {
    const split = splitOf.get(path.basename(row.file));
    if (!split) { stats.notInSplits++; continue; }
    if (split === 'test') { testRows.push(row); stats.test++; continue; }
    const { history } = stripLeakage(await dataset.load(row));
    const ex = await trainingExample(history, memory.filter((m) => m.status === 'active'), rulesAnswer);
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

  console.log(`Teacher ${args.teacher}; memory ${memoryLabel}`);
  console.log(`Wrote ${stats.train} training and ${stats.val} validation examples to ${args.out}; ${stats.test} test orders listed in test_index.csv`);
  console.log(`Characters per example: mean ${stats.chars.mean}, max ${stats.chars.max}`);
  for (const [label, l] of Object.entries(stats.label)) console.log(`  ${label}: ${l.below70} of ${l.n} answers score below 70`);
  if (stats.notInSplits) console.log(`${stats.notInSplits} orders are not in the splits file and were skipped.`);
  if (stats.rejected.length) console.log(`${stats.rejected.length} orders were skipped because their answer failed the app's checks (see export_stats.json).`);
  return stats;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
