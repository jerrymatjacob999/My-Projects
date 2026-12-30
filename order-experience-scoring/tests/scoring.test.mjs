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
  assert.equal(r.band, 'Poor', 'the agreed golden score for this order is 45');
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

// ---- carrier cancellation and recovery ----
// Cancel outbound AX501 (product 3) and rebook onto product 9 in the same update. `carry` lists the
// booked services (service item ids on product 3) recreated on the new flight; the rest are left behind.
function cancelAndRebook(carry, { note = 'AX501 cancelled due to adverse weather. Passengers rebooked onto AX503; tickets reissued. All ancillaries and special service requests carried over and reconfirmed.', segExt = null, cancelExt = {} } = {}) {
  const services = { 5: { oi: 1, prod: 5, sub: 'CHECKED', type: 'BAGGAGE' }, 7: { oi: 1, prod: 7, sub: 'SPECIAL_MEAL', type: 'MEAL' }, 6: { oi: 2, prod: 6, sub: 'EXTRA_LEGROOM', type: 'SEAT' }, 8: { oi: 2, prod: 8, sub: 'LOUNGE', type: 'SERVICE' } };
  const products = [
    { entityId: 3, entityType: 'PRODUCT', attributeExtensions: { cancelledInd: true, cancellationReasonCode: 'ADVERSE_WEATHER', ...cancelExt } },
    { entityId: 9, entityType: 'PRODUCT', productType: 'FLIGHT', productCategory: 'RTT', productSubType: 'SEGMENT', attributeExtensions: segExt, productAttributes: { categorySpecificAttributes: { dep: { scheduledDateTime: '2026-09-11T20:30:00.000+00:00', locationCode: 'DEL' }, arrival: { scheduledDateTime: '2026-09-12T02:30:00.000+00:00', locationCode: 'SIN' } }, productSpecificAttributes: { marketingCarrierInfo: { carrierCode: 'AX', marketingCarrierNumberText: '503' }, flightSegmentID: 'Isgm1187a503' } }, productRelationships: [{ productRefIds: [1], relationshipType: 'PARENT' }, { productRefIds: [3], relationshipType: 'REPLACES' }] },
  ];
  const items = { 1: [{ entityId: 1, entityType: 'SERVICE_ITEM', serviceStatus: 'CANCELLED' }, { entityId: 20, entityType: 'SERVICE_ITEM', serviceStatus: 'CONFIRMED', relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [1] }, { entityRefType: 'PRODUCT', entityRefIds: [9] }] }],
    2: [{ entityId: 3, entityType: 'SERVICE_ITEM', serviceStatus: 'CANCELLED' }, { entityId: 21, entityType: 'SERVICE_ITEM', serviceStatus: 'CONFIRMED', relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [2] }, { entityRefType: 'PRODUCT', entityRefIds: [9] }] }] };
  let next = 30;
  for (const id of carry) {
    const s = services[id];
    const pid = next++;
    products.push({ entityId: pid, entityType: 'PRODUCT', productType: s.type, productCategory: 'ANCILLARY', productSubType: s.sub, productRelationships: [{ productRefIds: [9], relationshipType: 'PARENT' }] });
    items[s.oi].push({ entityId: next++, entityType: 'SERVICE_ITEM', serviceStatus: 'CONFIRMED', attributeExtensions: { carriedOverFromServiceItemId: id }, price: { amount: 0, currencyCode: 'USD' }, relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [s.oi] }, { entityRefType: 'PRODUCT', entityRefIds: [pid] }] },
      { entityId: id, entityType: 'SERVICE_ITEM', serviceStatus: 'REPLACED' });
  }
  return appendVersion(createdOnly(loadSample('ancillaries-at-booking-completed.json')), {
    lastModifiedInfo: { dateTime: '2026-09-05T10:00:00.000Z' },
    products,
    orderItems: Object.entries(items).map(([oi, serviceItems]) => ({ entityId: Number(oi), entityType: 'ORDER_ITEM', serviceItems })),
    orderNotes: [{ entityId: 1, entityType: 'ORDER_NOTE', noteType: 'OPERATIONAL', noteContent: note, timeStamp: '2026-09-05T10:00:00.000Z', userId: 'sys-reaccom' }],
  });
}

test('cancellation: same-update rebooking is the airline’s, not a customer request, and is not penalised twice', () => {
  const tl = extractTimeline(cancelAndRebook([5, 7, 6, 8]));
  const rebook = tl.events.find((e) => e.type === 'REBOOKED');
  assert.equal(rebook.facts.voluntary, false, '"special service requests" in an airline note is not a customer request');
  assert.equal(rebook.facts.afterCancellation, true);
  assert.equal(rebook.facts.sameUpdate, true);
  assert.ok(!types(tl).includes('SEGMENT_CANCELLED'), 'the cancelled segment is scored once, on FLIGHT_CANCELLED');
  assert.ok(!types(tl).includes('ANCILLARY_ADDED'), 'carried-over services are not new purchases');
  assert.equal(tl.events.find((e) => e.type === 'ANCILLARY_TRANSFERRED').facts.count, 4);
});

test('cancellation: everything carried over recovers to Good; services left behind do not', () => {
  const good = scoreHeuristic(extractTimeline(cancelAndRebook([5, 7, 6, 8])));
  const bad = extractTimeline(cancelAndRebook([5]));
  const lost = bad.events.find((e) => e.type === 'ANCILLARY_FAILED');
  assert.ok(lost?.facts.lostInRebooking);
  assert.equal(lost.facts.count, 3);
  assert.ok(good.overallScore >= 70, `all carried over: ${good.overallScore}`);
  assert.ok(scoreHeuristic(bad).overallScore < 70, `services lost: ${scoreHeuristic(bad).overallScore}`);
});

test('cancellation: duty of care given or withheld, and short notice, move the score', () => {
  const cared = scoreHeuristic(extractTimeline(cancelAndRebook([5, 7, 6, 8], { cancelExt: { dutyOfCareRequiredInd: true, dutyOfCareProvidedInd: true } })));
  const stranded = extractTimeline(cancelAndRebook([5, 7, 6, 8], { cancelExt: { dutyOfCareRequiredInd: true, dutyOfCareProvidedInd: false, cancellationNoticeHours: 6 } }));
  assert.ok(types(stranded).includes('CARE_MISSING'));
  assert.ok(cared.events.some((e) => e.type === 'CARE_PROVIDED'));
  assert.ok(scoreHeuristic(stranded).overallScore < 70);
  assert.ok(cared.overallScore > scoreHeuristic(stranded).overallScore + 15);
});

test('cancellation: every new event cites evidence that resolves against the raw history', () => {
  for (const h of [cancelAndRebook([5]), cancelAndRebook([5, 7, 6, 8], { cancelExt: { dutyOfCareRequiredInd: true, dutyOfCareProvidedInd: false } })]) {
    for (const e of extractTimeline(h).events) {
      assert.ok(e.evidence.length, `${e.type} has evidence`);
      for (const x of e.evidence) assert.ok(resolvePath(h, x.path).ok, `${e.type}: ${x.path}`);
    }
  }
});

// ---------------------------------------------------------------- aircraft change and seats

/** An aircraft change on the outbound segment of the sample; seat service item 6 (paid USD 50) is affected. */
function aircraftChange({ automatic }) {
  const base = createdOnly(loadSample('ancillaries-at-booking-completed.json'));
  const segment = { entityId: 3, entityType: 'PRODUCT', attributeExtensions: { equipmentChangeInd: true, seatMapChangedInd: true } };
  const newSeat = { entityId: 9, entityType: 'PRODUCT', productType: 'SEAT', productCategory: 'ANCILLARY', productSubType: 'AISLE', productAttributes: { productSpecificAttributes: { seatNumber: '14C' } }, productRelationships: [{ productRefIds: [3], relationshipType: 'PARENT' }] };
  const replacement = (ext) => ({ entityId: 9, entityType: 'SERVICE_ITEM', serviceStatus: 'CONFIRMED', relationships: [{ entityRefType: 'SERVICE_ITEM', entityRefIds: [3], relationshipType: 'ASSOCIATED' }, { entityRefType: 'INDIVIDUAL', entityRefIds: [2] }, { entityRefType: 'PRODUCT', entityRefIds: [9] }], attributeExtensions: { replacesServiceItemId: 6, ...ext }, price: { amount: 0, currencyCode: 'USD' } });
  if (automatic) {
    return appendVersion(base, { products: [segment, newSeat], orderItems: [{ entityId: 2, serviceItems: [{ entityId: 6, serviceStatus: 'REPLACED' }, replacement({ autoReassignedInd: true, originalPricePaid: { amount: 50, currencyCode: 'USD' } })] }] });
  }
  const lost = appendVersion(base, { products: [segment], orderItems: [{ entityId: 2, serviceItems: [{ entityId: 6, serviceStatus: 'INVALIDATED', attributeExtensions: { invalidationReasonCode: 'SEAT_MAP_CHANGE', previousSeatNumber: '12A' } }] }] });
  return appendVersion(lost, { products: [newSeat], orderItems: [{ entityId: 2, serviceItems: [replacement({ reassignedAfterEquipmentChangeInd: true })] }] });
}

test('aircraft change: a held seat invalidated and reassigned by hand later is a lost paid seat', () => {
  const h = aircraftChange({ automatic: false });
  const tl = extractTimeline(h);
  const lost = tl.events.find((e) => e.type === 'ANCILLARY_FAILED');
  assert.ok(lost, 'seat loss detected');
  assert.equal(lost.facts.seatsLost, true);
  assert.equal(lost.facts.worst, 'paid');
  assert.match(lost.description, /12A/);
  for (const ev of lost.evidence) assert.deepEqual(resolvePath(h, ev.path), { ok: true, value: ev.value });
  const added = tl.events.find((e) => e.type === 'ANCILLARY_ADDED');
  assert.equal(added.facts.replacement, true, 'the replacement seat is not a purchase');
  const r = scoreHeuristic(tl, []);
  assert.equal(r.events.find((e) => e.type === 'ANCILLARY_ADDED').impact, 0);
  assert.ok(r.overallScore < 70, `flagged: ${r.overallScore}`);
});

test('aircraft change: seats moved automatically to equivalent ones, price kept, is handled well', () => {
  const tl = extractTimeline(aircraftChange({ automatic: true }));
  assert.ok(!tl.events.some((e) => e.type === 'ANCILLARY_FAILED'));
  const added = tl.events.find((e) => e.type === 'ANCILLARY_ADDED');
  assert.equal(added.facts.automatic, true);
  assert.match(added.description, /automatically.*USD 50/);
  assert.ok(scoreHeuristic(tl, []).overallScore >= 70);
});

test('compensation paid twice counts against the order; the second payout earns no recovery credit', async () => {
  const { basePoints } = await import('../js/heuristic.js');
  const pts = (e) => basePoints(e).reduce((s, f) => s + f.points, 0);
  assert.ok(pts({ type: 'COMPENSATION_DUPLICATE', facts: {} }) < 0);
  assert.equal(pts({ type: 'GOODWILL_VOUCHER', facts: { duplicate: true } }), 0);
  assert.equal(pts({ type: 'COMPENSATION', facts: { duplicate: true } }), 0);
  assert.ok(pts({ type: 'GOODWILL_VOUCHER', facts: {} }) > 0);
  // special assistance carried over earns more than other services carried over
  assert.ok(pts({ type: 'ANCILLARY_TRANSFERRED', facts: { kinds: ['assistance', 'meal'] } }) > pts({ type: 'ANCILLARY_TRANSFERRED', facts: { kinds: ['paid'] } }));
});
