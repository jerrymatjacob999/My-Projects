// What Claude is shown: personal details are hidden, and every event carries the standard
// impact from the house points scale, so the same facts get the same points every time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreOrder } from '../js/scorer.js';
import { Store } from '../js/memory.js';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic } from '../js/heuristic.js';
import { makeRedactor } from '../js/privacy.js';
import { scoringUserMessage } from '../js/llm.js';
import { PERTURBATIONS } from '../eval/lib/perturb.mjs';
import { rng } from '../eval/lib/stats.mjs';
import { loadSample, sampleFiles } from './helpers.mjs';

const SETTINGS = { provider: 'anthropic', apiKey: 'test', model: 'claude-opus-5-5' };

/** The user message the app would send to Claude for this order. */
function promptFor(history, memory = []) {
  const timeline = extractTimeline(history);
  const reference = scoreHeuristic(timeline, memory).events;
  return scoringUserMessage({ timeline, memory, previous: null, baseline: 80, reference, redact: makeRedactor(history, timeline.orderId).redact });
}

function names(history) {
  const out = [];
  (function walk(n) {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== 'object') return;
    for (const [k, v] of Object.entries(n)) {
      if (['givenName', 'surname', 'fullName', 'ticketNumber', 'emailAddress'].includes(k) && typeof v === 'string' && v.length > 2) out.push(v);
      else walk(v);
    }
  })(history);
  return [...new Set(out)];
}

test('privacy: names, e-mails, the order id and ticket numbers never reach the model', () => {
  for (const f of sampleFiles()) {
    const h = loadSample(f);
    const msg = promptFor(h);
    for (const n of names(h)) assert.ok(!msg.includes(n), `${f}: "${n}" is still in the prompt`);
    assert.ok(!msg.includes(h.orderId), `${f}: order id is still in the prompt`);
    assert.match(msg, /Passenger 1/);
  }
});

test('privacy: placeholders in the model reply are turned back into real names', () => {
  const h = loadSample('goodwill-voucher-after-delay.json');
  const r = makeRedactor(h);
  const [first] = r.placeholders.entries();
  assert.ok(first, 'at least one passenger');
  const back = r.restore({ summary: 'Passenger 1 waited 4 hours.', events: [{ rationale: 'Passenger 1 got a voucher' }] });
  assert.equal(back.summary, `${first[1]} waited 4 hours.`);
  assert.equal(back.events[0].rationale, `${first[1]} got a voucher`);
});

test('robustness: changing names or renumbering the order leaves the prompt identical', () => {
  for (const f of sampleFiles()) {
    const h = loadSample(f);
    const base = promptFor(h);
    for (const name of ['rename', 'reid']) {
      const h2 = PERTURBATIONS[name].apply(h, rng(7));
      assert.equal(promptFor(h2), base, `${f}: "${name}" changed what Claude is shown`);
    }
  }
});

test('reference points: every event carries the house-scale impact, memory included', () => {
  const h = loadSample('schedule-change-beyond-threshold.json');
  const tl = extractTimeline(h);
  const memory = [{ id: 'MEM-9001', status: 'active', kind: 'rule', eventType: 'SCHEDULE_CHANGE', adjustment: -2, text: 'Big retimes hurt more', condition: { fact: 'delayMinutes', gte: 60 } }];
  const ref = scoreHeuristic(tl, memory);
  const msg = promptFor(h, memory);
  const events = JSON.parse(msg.split('EVENT TIMELINE')[1].split('\n').slice(1).join('\n').split('\n\nMEMORY')[0]);
  assert.equal(events.length, tl.events.length);
  events.forEach((e, i) => assert.equal(e.reference.impact, ref.events[i].impact, e.id));
  const sc = events.find((e) => e.type === 'SCHEDULE_CHANGE');
  assert.deepEqual(sc.reference.memory, ['MEM-9001']);
  assert.ok(sc.reference.basis.every((b) => !/MEM-9001/.test(b)), 'memory is listed separately, not in the basis');
});

test('reference points: memory counted in the reference is recorded even if Claude omits it', async () => {
  const h = loadSample('schedule-change-beyond-threshold.json');
  const tl = extractTimeline(h);
  const store = new Store();
  store.addMemory({ kind: 'rule', eventType: 'SCHEDULE_CHANGE', adjustment: -2, text: 'Big retimes hurt more' });
  const ref = scoreHeuristic(tl, store.activeMemory());
  const reply = { events: ref.events.map((e) => ({ eventId: e.id, impact: e.impact, rationale: 'Passenger 1: as the reference', evidencePaths: e.evidence.slice(0, 1).map((x) => x.path) })), overallScore: ref.overallScore, summary: 'Passenger 1 had a retime.', confidence: 'high' };
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ content: [{ type: 'tool_use', name: 'submit_order_experience_score', input: reply }] }) }; };
  const { result } = await scoreOrder(h, { store, settings: SETTINGS, fetchImpl });
  const memId = store.activeMemory()[0].id;
  const sc = result.events.find((e) => e.type === 'SCHEDULE_CHANGE');
  assert.ok(sc.memoryApplied.includes(memId));
  assert.equal(sc.referenceImpact, ref.events.find((e) => e.type === 'SCHEDULE_CHANGE').impact);
  assert.equal(result.overallScore, ref.overallScore);
  assert.ok(!result.summary.includes('Passenger 1'), 'names are restored for people reading the result');
  assert.match(sent[0].system, /Reference points/);
  assert.match(sent[0].messages[0].content, /"reference"/);
});
