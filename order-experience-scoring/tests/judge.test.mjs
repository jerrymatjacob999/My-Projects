// The LLM judge can use any provider and model, not only the scoring one.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openGolden } from '../eval/lib/dataset.mjs';
import { makeEngine } from '../eval/lib/engines.mjs';
import { runEval } from '../eval/lib/runner.mjs';
import { parseArgs } from '../eval/run.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('offline scoring with a judge on another provider, its own endpoint, header and model', async () => {
  const ds = openGolden(path.join(ROOT, 'eval/golden/sample-golden.json'));
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const j = { rootCause: 'identified', rootCauseNote: 'ok', unsupportedClaims: [], severity: 'about_right', expectedMin: 40, expectedMax: 90 };
    return new Response(JSON.stringify({ model: 'acme-judge', choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'submit_judgement', arguments: JSON.stringify(j) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  const judge = { settings: { provider: 'custom', apiKey: 'jk', model: 'acme-judge', baseUrl: 'https://judge.example.com/v1', authHeader: 'X-Api-Key', authPrefix: 'none', effort: 'medium', maxTokens: 8000 } };
  const run = await runEval({ dataset: ds, rows: ds.index, engine: makeEngine({ engine: 'offline' }), trials: 1, judge, fetchImpl, meta: { name: 'j' } });
  assert.equal(calls.length, 5);
  assert.ok(calls.every((c) => c.url === 'https://judge.example.com/v1/chat/completions'));
  assert.ok(calls.every((c) => c.headers['X-Api-Key'] === 'jk' && c.body.model === 'acme-judge'));
  assert.ok(run.orders.every((o) => o.judge?.rootCause === 'identified'));
  assert.equal(run.meta.judge, 'acme-judge');
  assert.equal(run.meta.judgeProvider, 'custom');
  // the judge sees placeholders, not the passengers' names
  const text = calls.map((c) => c.body.messages.map((m) => m.content).join('\n')).join('\n');
  assert.match(text, /Passenger 1/);
  assert.doesNotMatch(text, /Menon|Desai|Bose|Bhatt|Verma/);
});

test('the CLI takes a judge endpoint, header and prefix', () => {
  const a = parseArgs(['--golden', 'g.json', '--engine', 'anthropic', '--judge', 'custom', '--judge-model', 'acme', '--judge-base-url', 'https://j.example.com/v1', '--judge-auth-header', 'X-Api-Key', '--judge-auth-prefix', 'none']);
  assert.deepEqual([a.judge, a.judgeModel, a.judgeBaseUrl, a.judgeAuthHeader, a.judgeAuthPrefix], ['custom', 'acme', 'https://j.example.com/v1', 'X-Api-Key', 'none']);
  assert.throws(() => parseArgs(['--judge', 'offline']), /--judge must be none or a live provider/);
});
