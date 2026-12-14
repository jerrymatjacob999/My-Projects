import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic } from '../js/heuristic.js';
import { scoreOrder } from '../js/scorer.js';
import { Store } from '../js/memory.js';
import { resolvePath } from '../js/util.js';
import { loadSample, sampleFiles, appendVersion, createdOnly } from './helpers.mjs';

const types = (tl) => tl.events.map((e) => e.type);

test('every sample: all evidence paths resolve against the raw order history', () => {
  for (const f of sampleFiles()) {
    const h = loadSample(f);
    const tl = extractTimeline(h);
    assert.ok(tl.events.length > 1, f);
    for (const e of tl.events) {
      for (const ev of e.evidence) assert.ok(resolvePath(h, ev.path).ok, `${f} ${e.id} ${ev.path}`);
    }
  }
});

test('schedule change beyond threshold -> missed connection -> rebook -> repeat calls -> meal vouchers', () => {
  const tl = extractTimeline(loadSample('schedule-change-beyond-threshold.json'));
  assert.deepEqual(types(tl), ['BOOKING_CREATED', 'SCHEDULE_CHANGE', 'MISSED_CONNECTION', 'REBOOKED', 'CUSTOMER_CONTACT', 'CUSTOMER_CONTACT', 'MEAL_VOUCHER', 'CUSTOMER_CONTACT', 'CASE_CLOSED']);
  const sc = tl.events[1];
  assert.equal(sc.facts.delayMinutes, 255);
  assert.equal(sc.facts.exceedsPolicyThreshold, true);
  const calls = tl.events.filter((e) => e.type === 'CUSTOMER_CONTACT');
  assert.deepEqual(calls.map((c) => c.facts.callIndex), [1, 2, 3]);
  assert.equal(calls[0].facts.negativeSentiment, true);
  const r = scoreHeuristic(tl);
  assert.equal(r.band, 'Fair');
});

test('goodwill voucher after delay', () => {
  const tl = extractTimeline(loadSample('goodwill-voucher-after-delay.json'));
  assert.deepEqual(types(tl), ['BOOKING_CREATED', 'FLIGHT_DELAY', 'GOODWILL_VOUCHER', 'JOURNEY_COMPLETED', 'CASE_CLOSED']);
  const v = tl.events.find((e) => e.type === 'GOODWILL_VOUCHER');
  assert.deepEqual(v.facts.codes, ['AXGW9247001', 'AXGW9247002']);
  assert.equal(v.facts.amountEach, 150);
  assert.ok(tl.events.find((e) => e.type === 'FLIGHT_DELAY').facts.noticeMinutes < 24 * 60);
});

test('ancillaries at booking, smooth completion scores Excellent', () => {
  const tl = extractTimeline(loadSample('ancillaries-at-booking-completed.json'));
  assert.deepEqual(types(tl), ['BOOKING_CREATED', 'ANCILLARIES_AT_BOOKING', 'JOURNEY_COMPLETED', 'ANCILLARIES_FULFILLED']);
  assert.equal(tl.events[1].facts.count, 4);
  assert.equal(scoreHeuristic(tl).band, 'Excellent');
});

test('refund within quoted timeline, voluntary cancellation is neutral', () => {
  const tl = extractTimeline(loadSample('refund-within-quoted-timeline.json'));
  const cancel = tl.events.find((e) => e.type === 'ORDER_CANCELLED');
  assert.equal(cancel.facts.voluntary, true);
  const refund = tl.events.find((e) => e.type === 'REFUND');
  assert.equal(refund.facts.withinQuotedTimeline, true);
  assert.equal(refund.facts.total, 245);
  const r = scoreHeuristic(tl);
  assert.equal(r.events.find((e) => e.type === 'ORDER_CANCELLED').impact, 0);
  assert.ok(r.events.find((e) => e.type === 'REFUND').impact > 0);
});

test('change fee waived under disruption waiver', () => {
  const tl = extractTimeline(loadSample('change-fee-waived-disruption-waiver.json'));
  assert.ok(types(tl).includes('DISRUPTION_WAIVER'));
  const rebook = tl.events.find((e) => e.type === 'REBOOKED');
  assert.equal(rebook.facts.voluntary, true);
  assert.equal(rebook.facts.underWaiver, true);
  assert.equal(tl.events.find((e) => e.type === 'FEE_WAIVED').facts.waivedTotal, 150);
});

test('relative ordering of samples makes sense', () => {
  const s = Object.fromEntries(sampleFiles().map((f) => [f, scoreHeuristic(extractTimeline(loadSample(f))).overallScore]));
  assert.ok(s['ancillaries-at-booking-completed.json'] > s['goodwill-voucher-after-delay.json']);
  assert.ok(s['goodwill-voucher-after-delay.json'] > s['schedule-change-beyond-threshold.json']);
  assert.ok(s['refund-within-quoted-timeline.json'] > s['schedule-change-beyond-threshold.json']);
});

// ---- synthetic versions of the other scenarios in the brief ----
test('synthetic: customer contact email amended is an admin change with no score impact', () => {
  const base = createdOnly(loadSample('ancillaries-at-booking-completed.json'));
  const h = appendVersion(base, {
    lastModifiedInfo: { dateTime: '2026-08-20T10:00:00.000Z' },
    contacts: [{ entityId: 1, entityType: 'CONTACT', emailAddress: [{ emailAddress: 'ishaan.v@example.org', emailEnabledInd: true }] }],
    orderNotes: [{ entityId: 1, entityType: 'ORDER_NOTE', noteType: 'GENERIC', noteContent: 'Customer contact email amended at customer request.', timeStamp: '2026-08-20T10:00:00.000Z' }],
  });
  const r = scoreHeuristic(extractTimeline(h));
  const ev = r.events.find((e) => e.type === 'CONTACT_UPDATED');
  assert.ok(ev);
  assert.equal(ev.impact, 0);
  assert.ok(resolvePath(h, ev.evidence[0].path).ok);
});

test('synthetic: scheduled flight cancelled entirely by the carrier is a heavy negative', () => {
  const base = createdOnly(loadSample('goodwill-voucher-after-delay.json'));
  const h = appendVersion(base, {
    lastModifiedInfo: { dateTime: '2026-11-03T08:00:00.000Z' },
    products: [{ entityId: 3, entityType: 'PRODUCT', attributeExtensions: { flightStatus: 'CANCELLED', cancellationReasonCode: 'OPERATIONAL' } }],
    orderNotes: [{ entityId: 1, entityType: 'ORDER_NOTE', noteType: 'OPERATIONAL', noteContent: 'Flight AX206 cancelled by the operating carrier.', timeStamp: '2026-11-03T08:00:00.000Z' }],
  });
  const r = scoreHeuristic(extractTimeline(h));
  const ev = r.events.find((e) => e.type === 'FLIGHT_CANCELLED');
  assert.ok(ev);
  assert.ok(ev.impact <= -15);
});

test('synthetic: routine customer-service calls without disruption are neutral', () => {
  const base = createdOnly(loadSample('ancillaries-at-booking-completed.json'));
  const h = appendVersion(base, {
    lastModifiedInfo: { dateTime: '2026-08-25T10:00:00.000Z' },
    orderNotes: [{ entityId: 1, entityType: 'ORDER_NOTE', noteType: 'CUSTOMER_CALL', noteContent: 'Customer called with a general query about baggage allowance. Agent answered.', timeStamp: '2026-08-25T10:00:00.000Z' }],
  });
  const r = scoreHeuristic(extractTimeline(h));
  assert.equal(r.events.find((e) => e.type === 'CUSTOMER_CONTACT').impact, 0);
});

test('synthetic: carrier schedule change with a replacement segment is detected as a rebooking', () => {
  let h = createdOnly(loadSample('ancillaries-at-booking-completed.json'));
  h = appendVersion(h, {
    lastModifiedInfo: { dateTime: '2026-09-01T10:00:00.000Z' },
    products: [{ entityId: 9, entityType: 'PRODUCT', productType: 'FLIGHT', productCategory: 'RTT', productSubType: 'SEGMENT', productAttributes: { categorySpecificAttributes: { dep: { scheduledDateTime: '2026-09-10T23:30:00.000+00:00', locationCode: 'DEL' }, arrival: { locationCode: 'SIN' } }, productSpecificAttributes: { marketingCarrierInfo: { carrierCode: 'AX', marketingCarrierNumberText: '503' }, flightSegmentID: 'Isgm1187a503' } }, productRelationships: [{ productRefIds: [1], relationshipType: 'PARENT' }, { productRefIds: [3], relationshipType: 'REPLACES' }] },
      { entityId: 6, entityType: 'PRODUCT', productRelationships: [{ productRefIds: [9], relationshipType: 'PARENT' }] }],
    orderItems: [{ entityId: 2, entityType: 'ORDER_ITEM', serviceItems: [{ entityId: 6, entityType: 'SERVICE_ITEM', relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [2] }, { entityRefType: 'PRODUCT', entityRefIds: [6] }, { entityRefType: 'SERVICE_ITEM', entityRefIds: [3] }] }] }],
    orderNotes: [{ entityId: 1, entityType: 'ORDER_NOTE', noteType: 'OPERATIONAL', noteContent: 'Carrier schedule change: passengers moved to AX503; seat transferred.', timeStamp: '2026-09-01T10:00:00.000Z' }],
  });
  const tl = extractTimeline(h);
  assert.ok(types(tl).includes('REBOOKED'));
});

test('scoreOrder records runs and exposes the previous score', async () => {
  const store = new Store();
  const h = loadSample('goodwill-voucher-after-delay.json');
  const a = await scoreOrder(h, { store });
  const b = await scoreOrder(h, { store });
  assert.equal(b.result.previous.overallScore, a.result.overallScore);
  assert.equal(store.runs(h.orderId).length, 2);
});
