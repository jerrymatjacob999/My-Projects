import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreOrder } from '../js/scorer.js';
import { Store } from '../js/memory.js';
import { evaluateFeedback, resolveReview, detectDirection, inferCondition, detectMagnitude } from '../js/gate.js';
import { answerOffline } from '../js/trace.js';
import { loadSample } from './helpers.mjs';

async function setup() {
  const store = new Store();
  const history = loadSample('schedule-change-beyond-threshold.json');
  const { result } = await scoreOrder(history, { store });
  return { store, history, result };
}

test('direction detection handles negations and "increase the penalty"', () => {
  assert.equal(detectDirection('should be penalised more'), -1);
  assert.equal(detectDirection('increase the penalty for delays'), -1);
  assert.equal(detectDirection('should be penalised less'), 1);
  assert.equal(detectDirection('this is too harsh'), 1);
  assert.equal(detectDirection('should not be penalised'), 1);
  assert.equal(detectDirection('give more credit for vouchers'), 1);
});

test('condition inference', () => {
  assert.deepEqual(inferCondition('repeat calls should cost more', 'CUSTOMER_CONTACT'), { fact: 'callIndex', gte: 2 });
  assert.deepEqual(inferCondition('delays over 3 hours should cost more', 'FLIGHT_DELAY'), { fact: 'delayMinutes', gte: 180 });
});

test('a specific, grounded, general feedback becomes a rule and changes the next score', async () => {
  const { store, history, result } = await setup();
  const fb = await evaluateFeedback({ eventId: 'v6-e6', text: 'Repeat calls should always be penalised more heavily, by 2 points' }, { history, result, store });
  assert.equal(fb.decision, 'ACCEPTED');
  assert.equal(fb.proposal.kind, 'rule');
  assert.equal(fb.proposal.adjustment, -2);
  const { result: r2 } = await scoreOrder(history, { store });
  assert.equal(r2.overallScore, result.overallScore - 4); // two repeat calls (#2, #3)
  assert.deepEqual(r2.events.find((e) => e.id === 'v6-e6').memoryApplied, [fb.memoryId]);
  assert.deepEqual(r2.events.find((e) => e.id === 'v5-e5').memoryApplied, []); // first call untouched
});

test('vague feedback is rejected', async () => {
  const { store, history, result } = await setup();
  const fb = await evaluateFeedback({ eventId: 'v2-e2', text: 'wrong' }, { history, result, store });
  assert.equal(fb.decision, 'REJECTED');
  assert.equal(fb.checks.specific.pass, false);
  assert.equal(store.activeMemory().length, 0);
});

test('feedback citing things not on the order is rejected as ungrounded', async () => {
  const { store, history, result } = await setup();
  const fb = await evaluateFeedback({ eventId: 'v7-e7', text: 'Meal vouchers on AX999 for v12 should always get more credit' }, { history, result, store });
  assert.equal(fb.decision, 'REJECTED');
  assert.equal(fb.checks.grounded.pass, false);
  assert.match(fb.checks.grounded.reason, /AX999/);
  assert.match(fb.checks.grounded.reason, /version 12/);
});

test('one-off feedback becomes an exemplar for this order only', async () => {
  const { store, history, result } = await setup();
  const fb = await evaluateFeedback({ eventId: 'v7-e7', text: 'For Rahul this meal voucher deserves more credit', suggestedImpact: 5 }, { history, result, store });
  assert.equal(fb.decision, 'ACCEPTED');
  assert.equal(fb.proposal.kind, 'exemplar');
  const { result: r2 } = await scoreOrder(history, { store });
  assert.equal(r2.events.find((e) => e.id === 'v7-e7').impact, 5);
  // other orders unaffected
  const other = await scoreOrder(loadSample('goodwill-voucher-after-delay.json'), { store });
  assert.equal(other.result.events.some((e) => e.memoryApplied.length), false);
});

test('duplicates are rejected and contradictions go to review', async () => {
  const { store, history, result } = await setup();
  const a = await evaluateFeedback({ eventId: 'v6-e6', text: 'Repeat calls should always be penalised more, by 2 points' }, { history, result, store });
  assert.equal(a.decision, 'ACCEPTED');
  const dup = await evaluateFeedback({ eventId: 'v8-e8', text: 'Repeat calls should always be penalised more heavily, by 2 points' }, { history, result, store });
  assert.equal(dup.decision, 'REJECTED');
  assert.equal(dup.checks.duplicate.ref, a.memoryId);
  const con = await evaluateFeedback({ eventId: 'v6-e6', text: 'Repeat calls should generally be penalised less, it is too harsh' }, { history, result, store });
  assert.equal(con.decision, 'NEEDS_REVIEW');
  resolveReview(store, con.id, true);
  assert.equal(store.memory.find((m) => m.id === a.memoryId).status, 'retired');
  assert.equal(store.activeMemory().length, 1);
});

test('overall-score feedback becomes an order calibration exemplar', async () => {
  const { store, history, result } = await setup();
  const fb = await evaluateFeedback({ eventId: null, text: 'Overall this order was handled better than the score shows', suggestedOverall: 60 }, { history, result, store });
  assert.equal(fb.decision, 'ACCEPTED');
  const { result: r2 } = await scoreOrder(history, { store });
  assert.equal(r2.overallScore, 60);
  assert.ok(r2.events.some((e) => e.type === 'REVIEWER_CALIBRATION'));
});

test('offline traceability answers cite versions and evidence paths', async () => {
  const { store, result } = await setup();
  const a = answerOffline('What happened in v3?', { result, store });
  assert.match(a, /Missed connection/);
  assert.match(a, /`v3\.new\.order\.orderItems\[#1\]\.serviceItems\[#2\]\.serviceStatus`/);
  const b = answerOffline('How was the score calculated?', { result, store });
  assert.match(b, new RegExp(`\\*\\*${result.overallScore}/100`));
  assert.match(answerOffline('What happened in v42?', { result, store }), /does not exist/);
});

test('memory export / import round-trip', async () => {
  const { store, history, result } = await setup();
  await evaluateFeedback({ eventId: 'v6-e6', text: 'Repeat calls should always be penalised more, by 2 points' }, { history, result, store });
  const json = store.exportJson();
  const s2 = new Store();
  assert.equal(s2.importJson(json), 1);
  assert.equal(s2.activeMemory()[0].eventType, 'CUSTOMER_CONTACT');
  assert.equal(s2.nextId(), 'MEM-0002');
});

test('direction: "cost an extra" is harsher; "earn/worth another" is more credit', () => {
  assert.equal(detectDirection('Delays longer than 5 hours should cost an extra 3 points'), -1);
  assert.equal(detectDirection('Repeat calls should cost a further 2 points'), -1);
  assert.equal(detectDirection('Refunds on time should earn 2 more points of credit'), 1);
  assert.equal(detectDirection('Vouchers should be worth another 2 points'), 1);
  assert.equal(detectDirection('Completion should earn an extra 2 points'), 1);
  assert.equal(detectDirection('Calls should earn 2 points back when the agent called first'), 1);
  assert.equal(detectDirection('A late journey should lose 2 points, not gain'), -1);
});

test('conditions are kept for disruption journeys and refund timeliness', () => {
  assert.deepEqual(inferCondition('A journey completed after a disruption should lose 2 points', 'JOURNEY_COMPLETED'), { fact: 'afterDisruption', equals: true });
  assert.equal(inferCondition('Completed journeys should earn 2 more points', 'JOURNEY_COMPLETED'), null);
  assert.deepEqual(inferCondition('Refunds processed within the quoted timeline should add 2 points', 'REFUND'), { fact: 'withinQuotedTimeline', equals: true });
  assert.deepEqual(inferCondition('Late refunds should cost an extra 4 points', 'REFUND'), { fact: 'withinQuotedTimeline', equals: false });
});

test('points are not confused with money or durations; unknown amounts are ungrounded', async () => {
  assert.equal(detectMagnitude('The lounge refund of 300 USD at v6 should earn 3 more points'), 3);
  assert.equal(detectMagnitude('Buying a bag after booking should earn 1 more point'), 1);
  assert.equal(detectMagnitude('Delays longer than 5 hours should cost an extra 3 points'), 3);
  assert.equal(detectMagnitude('Refunds within the quote should add another 2 points: 6 days against a quoted 10'), 2);
  const history = loadSample('refund-within-quoted-timeline.json');
  const store = new Store();
  const { result } = await scoreOrder(history, { store });
  const fb = await evaluateFeedback({ eventId: 'v6-e6', text: 'The lounge refund of 300 USD at v6 should earn 3 more points.' }, { history, result, store });
  assert.equal(fb.decision, 'REJECTED');
  assert.match(fb.checks.grounded.reason, /300 USD/);
});
