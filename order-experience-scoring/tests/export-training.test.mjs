// Training data for a local model (eval/export-training.mjs): the request must be exactly what
// the app sends, and every answer must pass the app's own checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rulesAnswer, trainingExample, main, parseArgs } from '../eval/export-training.mjs';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic } from '../js/heuristic.js';
import { callModel, SCORE_TOOL } from '../js/llm.js';
import { loadSample, sampleFiles, SAMPLES } from './helpers.mjs';

test('rules answer: every event at its reference impact, grounded, adding up to the rule-based score', async () => {
  for (const f of sampleFiles()) {
    const h = loadSample(f);
    const t = extractTimeline(h);
    const a = rulesAnswer(t, []);
    const ref = scoreHeuristic(t, []);
    assert.deepEqual(a.events.map((e) => e.eventId), t.events.map((e) => e.id), f);
    assert.deepEqual(a.events.map((e) => e.impact), ref.events.map((e) => e.impact), f);
    assert.equal(a.overallScore, ref.overallScore, f);
    assert.ok(a.events.every((e) => e.rationale && e.evidencePaths.length <= 3), f);
    const ex = await trainingExample(h, [], rulesAnswer);
    assert.deepEqual(ex.problems, [], f);
  }
});

test('training example: the recorded request is the one the app sends, names replaced', async () => {
  const h = loadSample(sampleFiles()[0]);
  const ex = await trainingExample(h, [], rulesAnswer);
  const [system, user, assistant] = ex.record.messages;
  assert.equal(system.role, 'system');
  assert.equal(user.role, 'user');
  assert.equal(assistant.role, 'assistant');
  const tools = JSON.parse(ex.record.tools);
  assert.equal(tools[0].function.name, SCORE_TOOL.name);
  // same request as a real call to the fine-tuned provider
  let sent;
  await callModel({ provider: 'finetuned', model: 'default_model' }, { system: system.content, messages: [user], tool: SCORE_TOOL }, async (url, init) => {
    sent = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: assistant.content } }] }) };
  });
  assert.deepEqual(sent.messages, [system, user]);
  assert.deepEqual(sent.tools, tools);
  const answer = JSON.parse(assistant.content);
  const names = JSON.stringify(h).match(/"fullName"\s*:\s*"([^"]+)"/g) || [];
  for (const n of names) assert.ok(!assistant.content.includes(JSON.parse(`{${n}}`).fullName), 'no passenger names in the answer');
  assert.equal(typeof answer.summary, 'string');
});

test('export: train/val examples, test orders only listed, unknown orders skipped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(data, 'orders'), { recursive: true });
  const files = sampleFiles();
  for (const f of files) fs.copyFileSync(path.join(SAMPLES, f), path.join(data, 'orders', f));
  fs.writeFileSync(path.join(data, 'order_index.csv'), `file,label\n${files.map((f, i) => `${f},${i % 2 ? 'CONTROL' : 'FAILURE'}`).join('\n')}\n`);
  const splits = path.join(dir, 'splits.json');
  fs.writeFileSync(splits, JSON.stringify({ train: files.slice(0, 2), val: files.slice(2, 3), test: files.slice(3, 4) }));
  const out = path.join(dir, 'out');
  const log = console.log; console.log = () => {};
  let stats;
  try { stats = await main(['--data', data, '--splits', splits, '--out', out, '--memory', 'none']); } finally { console.log = log; }
  assert.equal(stats.train, 2);
  assert.equal(stats.val, 1);
  assert.equal(stats.test, 1);
  assert.equal(stats.notInSplits, files.length - 4);
  assert.deepEqual(stats.rejected, []);
  const lines = (f) => fs.readFileSync(path.join(out, f), 'utf8').trim().split('\n');
  assert.equal(lines('scoring_train.jsonl').length, 2);
  const [head, ...rows] = lines('test_index.csv');
  assert.equal(rows.length, 1);
  const row = Object.fromEntries(head.split(',').map((k, i) => [k, rows[0].split(',')[i]]));
  assert.equal(row.file, files[3]);
  assert.equal(row.label, 'CONTROL');
  assert.throws(() => parseArgs(['--data', 'x']), /usage/);
  assert.throws(() => parseArgs(['--data', 'x', '--splits', 'y', '--out', 'z', '--teacher', 'claude']), /only "rules"/);
});
