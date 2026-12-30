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
  assert.throws(() => parseArgs(['--data', 'x', '--splits', 'y', '--out', 'z', '--teacher', 'nonsense']), /--teacher must be/);
});

// ---------------------------------------------------------------- Claude as the teacher (mocked)

function datasetDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teacher-'));
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(data, 'orders'), { recursive: true });
  const files = sampleFiles();
  for (const f of files) fs.copyFileSync(path.join(SAMPLES, f), path.join(data, 'orders', f));
  fs.writeFileSync(path.join(data, 'order_index.csv'), `file,label\n${files.map((f) => `${f},FAILURE`).join('\n')}\n`);
  const splits = path.join(dir, 'splits.json');
  fs.writeFileSync(splits, JSON.stringify({ train: files.slice(0, 3), val: files.slice(3, 4), test: files.slice(4) }));
  return { dir, data, splits, out: path.join(dir, 'out'), files };
}

/** Plays Claude: scores every event 1 point below its reference, cites one real and one made-up path. */
function fakeClaude({ skipEventIn = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    const msg = body.messages[0].content;
    const events = JSON.parse(msg.slice(msg.indexOf('\n', msg.indexOf('EVENT TIMELINE')) + 1, msg.indexOf('\n\nMEMORY')));
    const scored = events.filter((e, i) => !(skipEventIn !== null && calls.length - 1 === skipEventIn && i === 0));
    const input = {
      events: scored.map((e) => ({ eventId: e.id, impact: (e.reference?.impact ?? 0) - 1, rationale: `Claude: ${e.title} for Passenger 1.`, evidencePaths: [e.evidence[0]?.path, 'v9.made.up.path'].filter(Boolean) })),
      overallScore: 1,
      summary: 'Claude summary for Passenger 1.',
      confidence: 'high',
    };
    return new Response(JSON.stringify({ model: body.model, stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: SCORE_TOOL.name, input }], usage: { input_tokens: 4000, output_tokens: 3000 } }), { status: 200 });
  };
  return { calls, fetchImpl };
}

async function quiet(fn) {
  const log = console.log; const write = process.stdout.write;
  console.log = () => {}; process.stdout.write = () => true;
  try { return await fn(); } finally { console.log = log; process.stdout.write = write; }
}

test('Claude teacher: estimate only, then a paid run needs --yes', async () => {
  const d = datasetDir();
  const { calls, fetchImpl } = fakeClaude();
  const base = ['--data', d.data, '--splits', d.splits, '--out', d.out, '--memory', 'none', '--teacher', 'claude'];
  assert.equal(await quiet(() => main([...base, '--estimate'], { fetchImpl })), null);
  await assert.rejects(quiet(() => main(base, { fetchImpl })), /--yes/);
  assert.equal(calls.length, 0);
});

test('Claude teacher: its validated answers become the examples, cached so a rerun costs nothing', async () => {
  const d = datasetDir();
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const { calls, fetchImpl } = fakeClaude();
  const args = ['--data', d.data, '--splits', d.splits, '--out', d.out, '--memory', 'none', '--teacher', 'claude', '--yes', '--concurrency', '2'];
  const stats = await quiet(() => main(args, { fetchImpl }));
  assert.equal(calls.length, 4, 'train + val orders only; test orders never go to the teacher');
  assert.equal(calls[0].body.model, 'claude-haiku-5-5');
  assert.equal(stats.train, 3);
  assert.equal(stats.val, 1);
  const rec = JSON.parse(fs.readFileSync(path.join(d.out, 'scoring_train.jsonl'), 'utf8').split('\n')[0]);
  const answer = JSON.parse(rec.messages.at(-1).content);
  assert.equal(answer.summary, 'Claude summary for Passenger 1.');
  assert.ok(answer.events.every((e) => e.rationale.startsWith('Claude:')));
  assert.ok(answer.events.every((e) => !e.evidencePaths.includes('v9.made.up.path')), 'made-up paths are dropped');
  const sum = answer.events.reduce((s, e) => s + e.impact, 0);
  assert.equal(answer.overallScore, Math.round(Math.max(0, Math.min(100, 80 + sum))), 'the score is the sum of the impacts, not what the teacher stated');
  // second run: everything comes from teacher_answers.jsonl
  const again = fakeClaude();
  const stats2 = await quiet(() => main(args, { fetchImpl: again.fetchImpl }));
  assert.equal(again.calls.length, 0);
  assert.equal(stats2.train, 3);
});

test('Claude teacher: an answer that leaves an event unscored is left out; the budget cap stops calls', async () => {
  const d = datasetDir();
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const { fetchImpl } = fakeClaude({ skipEventIn: 0 });
  const base = ['--data', d.data, '--splits', d.splits, '--out', d.out, '--memory', 'none', '--teacher', 'claude', '--yes', '--concurrency', '1'];
  const stats = await quiet(() => main(base, { fetchImpl }));
  assert.equal(stats.train + stats.val, 3);
  assert.equal(stats.teacherErrors, 1);
  const d2 = datasetDir();
  const capped = fakeClaude();
  const s2 = await quiet(() => main(['--data', d2.data, '--splits', d2.splits, '--out', d2.out, '--memory', 'none', '--teacher', 'claude', '--yes', '--concurrency', '1', '--budget-usd', '0.001'], { fetchImpl: capped.fetchImpl }));
  assert.equal(capped.calls.length, 1, 'one call spends past the cap, then calling stops');
  assert.equal(s2.noAnswer, 3);
});
