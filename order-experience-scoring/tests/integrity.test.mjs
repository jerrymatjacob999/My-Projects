// Order-integrity and servicing defects: payments, tickets, partners, promises, notifications,
// denied boarding, downgrades and the like. Production orders carry them as attributeExtensions
// flags and operational notes; orders converted from a change log carry them as record lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic } from '../js/heuristic.js';
import { resolvePath } from '../js/util.js';
import { loadSample, appendVersion, createdOnly } from './helpers.mjs';

const base = () => createdOnly(loadSample('ancillaries-at-booking-completed.json'));
const at = (t) => ({ lastModifiedInfo: { dateTime: t } });
const types = (tl) => tl.events.map((e) => e.type);
const score = (h) => scoreHeuristic(extractTimeline(h)).overallScore;

function evidenceResolves(h) {
  for (const e of extractTimeline(h).events) {
    for (const ev of e.evidence) assert.ok(resolvePath(h, ev.path).ok, `${e.type}: ${ev.path}`);
  }
}

test('a payment declined after the ticket was issued puts the trip at risk', () => {
  const h = appendVersion(base(), { ...at('2026-08-01T10:00:00.000Z'), paymentFunctions: [{ entityId: 1, entityType: 'PAYMENT', paymentPurpose: 'ORDER_PAYMENT', paymentAmount: { amount: 1300, currencyCode: 'USD' }, paymentStatus: 'DECLINED', attributeExtensions: { declineReasonCode: 'SUSPECTED_FRAUD', ticketedBeforeSettlementInd: true } }] });
  const tl = extractTimeline(h);
  const e = tl.events.find((x) => x.type === 'PAYMENT_FAILED');
  assert.equal(e.facts.afterConfirmation, true);
  assert.ok(score(h) < 50, `payment failed after ticketing: ${score(h)}`);
  evidenceResolves(h);
});

test('voluntary denied boarding is a choice; involuntary is a failure, worse after check-in', () => {
  const db = (type, extra = {}) => appendVersion(base(), { ...at('2026-09-10T19:00:00.000Z'), orderItems: [{ entityId: 1, entityType: 'ORDER_ITEM', serviceItems: [{ entityId: 1, entityType: 'SERVICE_ITEM', serviceStatus: 'DENIED_BOARDING', attributeExtensions: { deniedBoardingTypeCode: type, ...extra } }] }] });
  const vol = extractTimeline(db('VOLUNTARY')).events.find((e) => e.type === 'DENIED_BOARDING');
  assert.equal(vol.facts.involuntary, false);
  assert.ok(score(db('VOLUNTARY')) >= 70);
  assert.ok(score(db('INVOLUNTARY', { checkedInInd: true })) < score(db('INVOLUNTARY')));
  assert.ok(score(db('INVOLUNTARY')) < 70);
  evidenceResolves(db('INVOLUNTARY', { checkedInInd: true }));
});

test('production flags on segments and services become defects with evidence', () => {
  const h = appendVersion(base(), {
    ...at('2026-09-01T10:00:00.000Z'),
    products: [{ entityId: 3, entityType: 'PRODUCT', attributeExtensions: { connectionBrokenInd: true, minimumConnectionMinutes: 75, availableConnectionMinutes: 5 } }],
    orderItems: [{ entityId: 1, entityType: 'ORDER_ITEM', serviceItems: [
      { entityId: 5, entityType: 'SERVICE_ITEM', serviceStatus: 'UNABLE_TO_FULFIL', attributeExtensions: { fulfilmentFailureReasonCode: 'PRODUCT_NOT_ON_EQUIPMENT' } },
      { entityId: 7, entityType: 'SERVICE_ITEM', attributeExtensions: { partnerMessageType: 'WCHR_CONFIRMATION', retryCount: 48, lastResponse: 'TIMEOUT', escalatedInd: false } },
    ] }],
  });
  const tl = extractTimeline(h);
  for (const t of ['MISSED_CONNECTION', 'SERVICE_UNFULFILLABLE', 'PARTNER_UNRESOLVED']) assert.ok(types(tl).includes(t), t);
  assert.equal(tl.events.find((e) => e.type === 'PARTNER_UNRESOLVED').facts.retryLoop, true);
  assert.equal(tl.events.find((e) => e.type === 'MISSED_CONNECTION').facts.unprotected, true);
  evidenceResolves(h);
});

test('operational notes report unworked queues, broken promises and undelivered messages', () => {
  const note = (id, text, type = 'OPERATIONAL') => ({ entityId: id, entityType: 'ORDER_NOTE', noteType: type, noteContent: text, timeStamp: '2026-09-05T10:00:00.000Z', userId: 'ops' });
  let h = appendVersion(base(), { ...at('2026-09-05T10:00:00.000Z'), orderNotes: [note(1, 'Queue monitor: case in SPECIAL-ASSIST unassigned for 20 hours; no agent picked it up.')] });
  h = appendVersion(h, { ...at('2026-09-06T10:00:00.000Z'), orderNotes: [note(2, 'SMS notification for same-day cancellation sent. Delivery status: FAILED (number not reachable).', 'NOTIFICATION')] });
  h = appendVersion(h, { ...at('2026-09-07T10:00:00.000Z'), orderNotes: [note(3, 'Customer follow-up: no refund received. Original commitment not actioned.', 'CUSTOMER_CALL')] });
  const tl = extractTimeline(h);
  for (const t of ['CASE_UNWORKED', 'NOTIFICATION_FAILED', 'COMMITMENT_MISSED']) assert.ok(types(tl).includes(t), t);
  assert.equal(tl.events.find((e) => e.type === 'NOTIFICATION_FAILED').facts.disruption, true);
  assert.ok(tl.events.filter((e) => e.facts?.fromNote).every((e) => e.evidence[0].path.includes('orderNotes')));
  evidenceResolves(h);
});

test('a paid extra still open after the journey was flown is reported once', () => {
  const flown = { entityId: 1, entityType: 'ORDER_ITEM', serviceItems: [{ entityId: 1, serviceStatus: 'FLOWN' }, { entityId: 2, serviceStatus: 'FLOWN' }] };
  const flown2 = { entityId: 2, entityType: 'ORDER_ITEM', serviceItems: [{ entityId: 3, serviceStatus: 'FLOWN' }, { entityId: 4, serviceStatus: 'FLOWN' }] };
  const h = appendVersion(base(), { ...at('2026-09-18T10:00:00.000Z'), orderItems: [flown, flown2] });
  const paid = extractTimeline(h).events.filter((e) => e.type === 'SERVICE_UNFULFILLABLE');
  // the sample's extras carry a price; none was marked delivered
  assert.equal(paid.length, 1);
  assert.equal(paid[0].facts.undeliveredAfterTravel, true);
  evidenceResolves(h);
});

test('times written in UTC are read in the airport time zone', () => {
  // AX501 leaves DEL 20:30 UTC = 02:00 local (+05:30): an unsociable hour, though 20:30 is not
  const h = appendVersion(base(), {
    ...at('2026-09-10T08:00:00.000Z'),
    products: [
      { entityId: 3, entityType: 'PRODUCT', attributeExtensions: { cancelledInd: true, cancellationReasonCode: 'WEATHER' } },
      { entityId: 40, entityType: 'PRODUCT', productType: 'FLIGHT', productCategory: 'RTT', productSubType: 'SEGMENT', productRelationships: [{ productRefIds: [3], relationshipType: 'REPLACES' }],
        productAttributes: { categorySpecificAttributes: { dep: { scheduledDateTime: '2026-09-11T20:30:00.000+00:00', timeZone: 'GMT+05:30', locationCode: 'DEL' }, arrival: { scheduledDateTime: '2026-09-12T04:30:00.000+00:00', timeZone: 'GMT+08:00', locationCode: 'SIN' } },
          productSpecificAttributes: { flightSegmentID: 'Isgm1187a503', marketingCarrierInfo: { carrierCode: 'AX', marketingCarrierNumberText: '503' } } } },
    ],
  });
  const rb = extractTimeline(h).events.find((e) => e.type === 'REBOOKED');
  assert.ok(rb, 'rebooking found');
  assert.equal(rb.facts.unsociable, true);
  assert.equal(rb.facts.overnight, true);
});

test('calibration anchor: cancelled and rebooked next day at short notice is Poor; with hotel and meals it stays Good', () => {
  // the golden-set anchor puts "cancelled and rebooked next day" at 45; 02:00 local becomes 09:00 local the next day
  const cancelNextDay = (care) => appendVersion(base(), {
    ...at('2026-09-10T15:00:00.000Z'),
    products: [
      { entityId: 3, entityType: 'PRODUCT', attributeExtensions: { cancelledInd: true, cancellationReasonCode: 'CREW', ...(care ? { dutyOfCareRequiredInd: true, dutyOfCareProvidedInd: true } : {}) } },
      { entityId: 40, entityType: 'PRODUCT', productType: 'FLIGHT', productCategory: 'RTT', productSubType: 'SEGMENT', productRelationships: [{ productRefIds: [3], relationshipType: 'REPLACES' }],
        productAttributes: { categorySpecificAttributes: { dep: { scheduledDateTime: '2026-09-12T03:30:00.000+00:00', timeZone: 'GMT+05:30', locationCode: 'DEL' }, arrival: { scheduledDateTime: '2026-09-12T11:30:00.000+00:00', timeZone: 'GMT+08:00', locationCode: 'SIN' } },
          productSpecificAttributes: { flightSegmentID: 'Isgm1187a503', marketingCarrierInfo: { carrierCode: 'AX', marketingCarrierNumberText: '503' } } } },
    ],
  });
  // the fixture does not carry the booked extras over; leave that separate loss out of the comparison
  const scoreBut = (h, type) => { const r = scoreHeuristic(extractTimeline(h)); return r.overallScore - r.events.filter((e) => e.type === type).reduce((s, e) => s + e.impact, 0); };
  const without = scoreBut(cancelNextDay(false), 'ANCILLARY_FAILED');
  const withCare = scoreBut(cancelNextDay(true), 'ANCILLARY_FAILED');
  assert.ok(types(extractTimeline(cancelNextDay(false))).includes('CARE_MISSING'), 'care owed overnight at short notice');
  assert.ok(without < 50, `no care: ${without}`);
  assert.ok(withCare >= 70, `care given: ${withCare}`);
});
