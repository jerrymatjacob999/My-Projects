// Production orders that link a replacement flight to a cancelled one only through their journey,
// and record problems as attributeExtensions on journeys, segments, service items and notes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractTimeline } from '../js/extractor.js';
import { scoreHeuristic } from '../js/heuristic.js';
import { resolvePath } from '../js/util.js';
import { appendVersion } from './helpers.mjs';

const at = (t) => ({ lastModifiedInfo: { dateTime: t } });
const types = (h) => extractTimeline(h).events.map((e) => e.type);
const score = (h) => scoreHeuristic(extractTimeline(h)).overallScore;
const find = (h, type) => extractTimeline(h).events.find((e) => e.type === type);
const tz = { timeZone: 'GMT+05:30' };

const segment = (id, num, from, to, dep, arr, extra = {}) => ({
  entityId: id, entityType: 'PRODUCT', productType: 'FLIGHT', productCategory: 'RTT', productSubType: 'SEGMENT', name: 'SEGMENT',
  productAttributes: {
    categorySpecificAttributes: { dep: { scheduledDateTime: dep, locationCode: from, ...tz }, arrival: { scheduledDateTime: arr, locationCode: to, ...tz } },
    productSpecificAttributes: { marketingCarrierInfo: { carrierCode: 'AX', marketingCarrierNumberText: num }, flightSegmentID: `SEG-${num}`, cabinType: { cabinTypeCode: 'Y', cabinTypeName: 'ECONOMY' } },
  },
  productRelationships: [{ productRefIds: [1], relationshipType: 'PARENT' }],
  ...extra,
});
const si = (id, product, status = 'CONFIRMED', extra = {}) => ({ entityId: id, entityType: 'SERVICE_ITEM', relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [1] }, { entityRefType: 'PRODUCT', entityRefIds: [product] }], serviceStatus: status, ...extra });
const coupon = (num) => ({ couponNumber: 1, flightSegmentID: `SEG-${num}`, flightNumber: `AX${num}`, couponStatus: 'OPEN' });

/** A one-way booking: journey 1, segment 2 (AX641 BOM-BLR, 21:15 local), and a paid extra bag (product 3). */
function booking() {
  return {
    orderId: 'TEST-JOURNEY-1',
    changeGroup: [{ changeOperationGroup: [{ orderVersionNumber: 1, changeOperation: [{ changeTypeCode: 'CREATE', new: { order: {
      orderId: 'TEST-JOURNEY-1', orderVersionNumber: 1, ...at('2026-11-20T12:30:00.000Z'), createdInfo: { dateTime: '2026-11-20T12:30:00.000Z' },
      individuals: [{ entityId: 1, entityType: 'INDIVIDUAL', individualTypeCode: 'ADT', givenName: 'Asha', surname: 'Rao' }],
      products: [
        { entityId: 1, entityType: 'PRODUCT', productType: 'FLIGHT', productSubType: 'JOURNEY', name: 'JOURNEY', productRelationships: [{ productRefIds: [2], relationshipType: 'CHILD' }] },
        segment(2, '641', 'BOM', 'BLR', '2026-12-09T15:45:00.000+00:00', '2026-12-09T17:30:00.000+00:00'),
        { entityId: 3, entityType: 'PRODUCT', productType: 'SERVICE', productCategory: 'ANCILLARY', productSubType: 'BAGGAGE', productAttributes: { categorySpecificAttributes: { serviceTypeCode: 'XBAG' } }, productRelationships: [{ productRefIds: [2], relationshipType: 'PARENT' }] },
      ],
      orderItems: [{ entityId: 1, entityType: 'ORDER_ITEM', orderItemStatus: 'ACTIVE', serviceItems: [si(1, 2), si(2, 3, 'CONFIRMED', { price: { amount: 40, currencyCode: 'USD' } })] }],
      tickets: [{ entityId: 1, ticketNumber: '1570000000001', ticketStatus: 'ISSUED', coupons: [coupon('641')] }],
      paymentFunctions: [{ entityId: 1, paymentPurpose: 'ORDER_PAYMENT', paymentAmount: { amount: 130, currencyCode: 'USD' }, paymentStatus: 'SETTLED' }],
    } } }] }] }],
  };
}
const cancel = (h, notice = 2, extra = {}) => appendVersion(h, { ...at('2026-12-09T14:00:00.000Z'), products: [{ entityId: 2, attributeExtensions: { cancelledInd: true, cancellationReasonCode: 'OPERATIONAL', cancellationNoticeHours: notice, passengerNotifiedInd: true, ...extra } }] });
const rebook = (h, segs, journeyExt = { involuntaryRebookInd: true }) => appendVersion(h, {
  ...at('2026-12-09T14:02:00.000Z'),
  products: [{ entityId: 1, attributeExtensions: journeyExt, productRelationships: [{ productRefIds: segs.map((s) => s.entityId), relationshipType: 'CHILD' }] }, ...segs],
  orderItems: [{ entityId: 1, serviceItems: [si(1, 2, 'CANCELLED'), si(2, 3, 'CANCELLED', { attributeExtensions: { cancellationReasonCode: 'SEGMENT_CANCELLED', refundRaisedInd: false } }), ...segs.map((s, i) => si(10 + i, s.entityId))] }],
  tickets: [{ entityId: 1, ticketStatus: 'EXCHANGED', coupons: [{ ...coupon('641'), couponStatus: 'EXCHANGED' }] }, { entityId: 2, ticketNumber: '1570000000002', ticketStatus: 'ISSUED', coupons: segs.map((s) => coupon(s.productAttributes.productSpecificAttributes.marketingCarrierInfo.marketingCarrierNumberText)) }],
});

function evidenceResolves(h) {
  for (const e of extractTimeline(h).events) for (const ev of e.evidence) assert.ok(resolvePath(h, ev.path).ok, `${e.type}: ${ev.path}`);
}

test('a new segment on the same journey replaces the cancelled one: the rebooking, the lost bag and the overnight wait are seen', () => {
  // 04:50 local the next morning, 2 hours' notice, no hotel
  const h = rebook(cancel(booking()), [segment(4, '601', 'BOM', 'BLR', '2026-12-09T23:20:00.000+00:00', '2026-12-10T01:05:00.000+00:00')]);
  const rb = find(h, 'REBOOKED');
  assert.equal(rb.facts.afterCancellation, true);
  assert.equal(rb.facts.from, 'AX641 BOM-BLR');
  assert.equal(rb.facts.overnight, true);
  const lost = find(h, 'ANCILLARY_FAILED');
  assert.equal(lost.facts.lostInRebooking, true);
  assert.ok(types(h).includes('CARE_MISSING'));
  assert.ok(score(h) < 50, `overnight rebook with a lost bag and no care: ${score(h)}`);
  evidenceResolves(h);
});

test('two new segments replacing one cancelled flight are one reroute; imposed without asking costs more', () => {
  const segs = [segment(4, '361', 'BOM', 'HYD', '2026-12-10T05:00:00.000+00:00', '2026-12-10T06:10:00.000+00:00'), segment(5, '845', 'HYD', 'BLR', '2026-12-10T08:15:00.000+00:00', '2026-12-10T09:30:00.000+00:00')];
  const asked = rebook(cancel(booking(), 40), segs, { involuntaryRerouteInd: true });
  const imposed = rebook(cancel(booking(), 40), segs, { involuntaryRerouteInd: true, passengerAcceptanceStatus: 'NOT_REQUESTED' });
  assert.equal(types(asked).filter((t) => t === 'REBOOKED').length, 1);
  assert.deepEqual(find(asked, 'REBOOKED').facts.segments, ['AX361 BOM-HYD', 'AX845 HYD-BLR']);
  assert.equal(find(imposed, 'REBOOKED').facts.rerouteWithoutChoice, true);
  assert.ok(score(imposed) < score(asked));
  evidenceResolves(imposed);
});

test('flags on journeys, segments and service items become defects', () => {
  const flag = (patch) => appendVersion(booking(), { ...at('2026-12-01T10:00:00.000Z'), ...patch });
  const denied = flag({ orderItems: [{ entityId: 1, serviceItems: [{ entityId: 1, serviceStatus: 'CANCELLED', attributeExtensions: { checkedInInd: true, boardingStatus: 'DENIED_BOARDING_INVOLUNTARY', deniedBoardingReasonCode: 'OVERSALE' } }] }] });
  assert.deepEqual([find(denied, 'DENIED_BOARDING').facts.involuntary, find(denied, 'DENIED_BOARDING').facts.checkedIn], [true, true]);
  const downgrade = flag({ products: [{ entityId: 2, attributeExtensions: { involuntaryDowngradeInd: true, previousCabinTypeCode: 'C', passengerConsentInd: false } }] });
  assert.ok(types(downgrade).includes('CABIN_DOWNGRADE'));
  const visa = flag({ products: [{ entityId: 1, attributeExtensions: { involuntaryRerouteInd: true, newTransitCountryCodes: ['US'], documentRecheckPerformedInd: false } }] });
  assert.deepEqual(find(visa, 'DOCUMENT_CHECK_OUTDATED').facts.countries, ['US']);
  const fqtv = flag({ products: [{ entityId: 2, attributeExtensions: { fqtvTransmissionStatus: 'REJECTED', fqtvRejectionReasonCode: 'INVALID_FORMAT' } }] });
  assert.equal(find(fqtv, 'PARTNER_UNRESOLVED').facts.dataQuality, true);
  const retry = flag({ orderItems: [{ entityId: 1, serviceItems: [{ entityId: 2, serviceStatus: 'PENDING', attributeExtensions: { transferConfirmationStatus: 'PENDING', partnerRequestAttempts: 48, escalatedInd: false, lastError: 'Gateway timeout (504)' } }] }] });
  assert.equal(find(retry, 'PARTNER_UNRESOLVED').facts.retryLoop, true);
  for (const h of [denied, downgrade, visa, fqtv, retry]) evidenceResolves(h);
});

test('fare rules made worse during an airline rebooking, and a fee for a change the airline caused', () => {
  const withRules = (h) => {
    const o = h.changeGroup[0].changeOperationGroup[0].changeOperation[0].new.order;
    o.orderRules = [{ entityId: 1, typeOfRestriction: 'CHANGE', feeAmount: { amount: 0 }, refundDescription: 'true' }];
    o.fareComponents = [{ entityId: 1, attributeExtensions: { freeBaggageAllowance: { pieces: 2 } } }];
    return h;
  };
  let h = rebook(cancel(withRules(booking()), 30), [segment(4, '645', 'BOM', 'BLR', '2026-12-10T10:00:00.000+00:00', '2026-12-10T11:45:00.000+00:00')]);
  const last = h.changeGroup[0].changeOperationGroup.at(-1).changeOperation[0].new.order;
  last.orderRules = [{ entityId: 1, feeAmount: { amount: 75 }, refundDescription: 'false' }];
  last.fareComponents = [{ entityId: 1, attributeExtensions: { freeBaggageAllowance: { pieces: 1 } } }];
  assert.equal(find(h, 'FARE_CONDITIONS_WORSENED').facts.changes.length, 3);
  h = appendVersion(h, { ...at('2026-12-09T16:00:00.000Z'), paymentFunctions: [{ entityId: 2, paymentPurpose: 'CHANGE_FEE', paymentAmount: { amount: 40, currencyCode: 'USD' }, paymentStatus: 'SETTLED' }] });
  assert.equal(find(h, 'CHANGE_FEE_CHARGED').facts.airlineCaused, true);
  evidenceResolves(h);
});

test('an unnotified schedule change weeks ahead is recoverable; days ahead it is a disruption', () => {
  const change = (when) => appendVersion(booking(), { ...at(when), products: [{ entityId: 2, attributeExtensions: { scheduleChangeInd: true, timeChangeMinutes: 270, exceedsPolicyThresholdInd: true, passengerNotifiedInd: false } }] });
  const early = change('2026-11-10T03:00:00.000Z'), late = change('2026-12-08T15:00:00.000Z');
  assert.equal(find(early, 'NOTIFICATION_FAILED').facts.urgent, false);
  assert.equal(find(late, 'NOTIFICATION_FAILED').facts.urgent, true);
  assert.ok(score(early) > score(late));
});

test('overdue refunds and missed promises are judged at retrievedAt, never before their due date', () => {
  const refund = appendVersion(cancel(booking(), 46), {
    ...at('2026-12-09T15:00:00.000Z'),
    products: [{ entityId: 9, entityType: 'PRODUCT', productType: 'SERVICE', productCategory: 'COMPENSATION', productSubType: 'CASH_REFUND' }],
    orderItems: [{ entityId: 1, serviceItems: [si(1, 2, 'CANCELLED'), si(9, 9, 'PENDING', { attributeExtensions: { refundReference: 'RFD-1', refundAmount: { amount: 130, currencyCode: 'USD' }, refundRequestDate: '2026-12-09', quotedTimelineMaxDays: 7, quotedTimelineBasis: 'BUSINESS_DAYS' } })] }],
    orderNotes: [{ entityId: 1, noteType: 'CUSTOMER_CALL', noteContent: 'Refund promised within 7 business days.', timeStamp: '2026-12-09T15:00:00.000Z', attributeExtensions: { caseId: 'CS-1', commitmentType: 'CALLBACK', commitmentDueDateTime: '2026-12-11T15:00:00.000Z' } }],
  });
  assert.ok(!types(refund).includes('REFUND_OVERDUE'));
  assert.ok(!types(refund).includes('COMMITMENT_MISSED'));
  const later = { ...refund, retrievedAt: '2026-12-22T09:00:00.000Z' }; // 7 business days from 9 Dec ends 18 Dec
  assert.equal(find(later, 'REFUND_OVERDUE').facts.committedBy, '2026-12-18');
  assert.ok(types(later).includes('COMMITMENT_MISSED'));
  assert.ok(score(later) < score(refund));
  evidenceResolves(later);
});

test('a long delay on a flown journey needs compensation looked at; a goodwill voucher counts', () => {
  let h = appendVersion(booking(), { ...at('2026-12-09T12:00:00.000Z'), products: [{ entityId: 2, attributeExtensions: { delayInd: true, delayMinutes: 192, exceedsPolicyThresholdInd: true } }] });
  h = appendVersion(h, { ...at('2026-12-09T23:00:00.000Z'), orderItems: [{ entityId: 1, serviceItems: [{ entityId: 1, serviceStatus: 'FLOWN' }] }] });
  assert.ok(types(h).includes('COMPENSATION_UNASSESSED'));
  const voucher = appendVersion(h, {
    ...at('2026-12-10T09:00:00.000Z'),
    products: [{ entityId: 9, entityType: 'PRODUCT', productType: 'SERVICE', productCategory: 'COMPENSATION', productSubType: 'TRAVEL_CREDIT', productAttributes: { categorySpecificAttributes: { compensationReasonCode: 'FLIGHT_DELAY_GOODWILL' } } }],
    orderItems: [{ entityId: 1, serviceItems: [si(9, 9, 'FULFILLED', { attributeExtensions: { voucherAmount: { amount: 75, currencyCode: 'USD' } } })] }],
  });
  assert.ok(!types(voucher).includes('COMPENSATION_UNASSESSED'));
  evidenceResolves(h);
});
