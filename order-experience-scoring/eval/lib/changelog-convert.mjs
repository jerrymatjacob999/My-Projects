// Converts an order kept as a flat change log into the versioned order history the scorer reads.
//
// Flat change log: the order's final state (passengers, segments, orderItems, tickets, payments,
// refunds, servicingCases, …) plus changeGroup[] = { changeGroupId, orderVersion, timestamp,
// initiatorType, reasonCode, description, changes: [{ action, entity, entityId, field, oldValue, newValue }] }.
//
// Versioned history: changeGroup[].changeOperationGroup[] with orderVersionNumber and
// changeOperation[].new.order patches (individuals, contacts, products, orderItems/serviceItems,
// orderBalances, orderNotes), as in the sample orders.
//
// The conversion is mechanical and the same for every order: it never looks at a scenario, a label,
// an agreed score or a golden-set note. Earlier values are rebuilt from each change's oldValue.
//   * Changes the scorer models become the fields it reads: flight cancelled by the carrier,
//     schedule change, delay, rebooking onto a replacement flight, booked service cancelled,
//     dropped or not delivered, ancillary bought, change fee charged, refund (and a refund still
//     unpaid after its committed date when the order was retrieved), compensation, coupons flown,
//     an outstanding balance, customer contacts.
//   * Payments, tickets, partner messages, boarding, servicing cases, notifications, exceptions,
//     transactions, document checks, connections and fare conditions become the records the
//     scorer reads (paymentFunctions, tickets, boardingStatuses, …).
//   * Anything else is kept as a readable order note, so a model sees it, but no rule reacts to it.
//   * The order as it stood when it was retrieved is added as a last note-only version.
//
// Every converted history carries conversion.converterVersion. A history converted by an earlier
// version lacks records the scorer now reads (version 1 kept payments and tickets only as notes),
// so the golden-set loaders warn about it: convert the original change log again instead.

import { orderFormatProblem } from '../../js/util.js';

/** Raise this whenever the converter starts emitting something new that the scorer reads. */
export const CONVERTER_VERSION = 2;

/** True when a history was converted from a change log by an earlier version of this converter. */
export function isOutdatedConversion(h) {
  const c = h && typeof h === 'object' ? h.conversion : null;
  return !!c && c.from === 'flat change log' && !(Number(c.converterVersion) >= CONVERTER_VERSION);
}

/** True when an order is a flat change log (and not already a versioned history). */
export function isChangeLog(o) {
  return !!o && typeof o === 'object' && Array.isArray(o.changeGroup)
    && o.changeGroup.some((cg) => Array.isArray(cg?.changes))
    && !o.changeGroup.some((cg) => Array.isArray(cg?.changeOperationGroup));
}

const SSR_CODE = /^(WCH[RSCP]|[A-Z]{2}ML|MAAS|UMNR|BLND|DEAF|DPNA|PETC|AVIH|MEDA|STCR|EXST|CBBG|SPML|OXYG|POXY)$/;
const PRODUCT_TYPE = { SEAT: 'SEAT', SEAT_PRODUCT: 'SEAT', BAG: 'BAGGAGE', CHECKED_BAG: 'BAGGAGE', MEAL: 'MEAL', PRIORITY_BOARDING: 'PRIORITY', LOUNGE: 'LOUNGE', WIFI: 'WIFI' };
const PAID = new Set(['CAPTURED', 'SETTLED', 'PAID', 'AUTHORISED', 'AUTHORIZED', 'APPROVED']);
const VOLUNTARY_REASONS = new Set(['VOLUNTARY_CHANGE', 'DATE_CHANGE']);
const HUMAN_CHANNELS = new Set(['PHONE', 'CHAT', 'EMAIL', 'WEB', 'SOCIAL', 'CONTACT_CENTRE', 'AIRPORT', 'MOBILE_APP', 'WHATSAPP', 'SMS']);
const FEE_PURPOSE = /FEE|FARE_DIFF|PENALTY|REPRICE/;

const iso = (t) => (t ? new Date(t).toISOString() : t);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const words = (s) => String(s ?? '').toLowerCase().replace(/_/g, ' ');
const amt = (m) => (m && typeof m === 'object' ? `${m.currency || m.currencyCode || ''} ${Number(m.amount ?? 0).toFixed(2)}`.trim() : String(m ?? ''));
const show = (v) => (v == null ? 'none' : typeof v === 'object' ? JSON.stringify(v) : String(v));

function getPath(obj, path) {
  let cur = obj;
  for (const part of String(path).split('.')) {
    const m = part.match(/^(\w+)\[(\d+)\]$/);
    if (m) {
      const arr = cur?.[m[1]];
      // coupons[1] is coupon number 1; other lists are taken as 1-based positions
      cur = Array.isArray(arr) ? (arr.find((x) => x?.couponNumber === Number(m[2])) ?? arr[Number(m[2]) - 1]) : undefined;
    } else cur = cur?.[part];
    if (cur === undefined) return undefined;
  }
  return cur;
}

function setPath(obj, path, value) {
  const parts = String(path).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i].match(/^(\w+)\[(\d+)\]$/);
    const last = i === parts.length - 1;
    if (m) {
      const arr = cur[m[1]];
      if (!Array.isArray(arr)) return;
      let el = arr.find((x) => x?.couponNumber === Number(m[2])) ?? arr[Number(m[2]) - 1];
      if (!el) return;
      if (last) { arr[arr.indexOf(el)] = value; return; }
      cur = el;
    } else {
      if (last) { cur[parts[i]] = value; return; }
      if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
  }
}

/**
 * Converts one flat change-log order into a versioned order history.
 * @returns the history ({ orderId, changeGroup: [{ changeOperationGroup: [...] }], conversion })
 */
export function convertChangeLog(src) {
  if (!isChangeLog(src)) throw new Error('not a flat change log (it needs changeGroup entries with changes[])');
  const o = clone(src);
  const groups = o.changeGroup.map((cg, gi) => ({ ...cg, gi, v: gi + 1, ts: iso(cg.timestamp) }));
  const changes = groups.flatMap((g) => (g.changes || []).map((c) => ({ ...c, gi: g.gi })));
  const last = groups.length - 1;
  const finals = {
    PASSENGER: o.passengers || [], SEGMENT: o.segments || [], ORDER_ITEM: o.orderItems || [], TICKET: o.tickets || [],
    PAYMENT: o.payments || [], REFUND: o.refunds || [], COMPENSATION: o.compensations || [], SERVICING_CASE: o.servicingCases || [],
    NOTIFICATION: o.notifications || [], PARTNER_MESSAGE: o.partnerMessages || [], EXCEPTION: o.exceptions || [],
    BOARDING_STATUS: o.boardingStatus || [], TRANSACTION: o.transactions || [], EMD: o.emds || [], DUTY_OF_CARE: o.dutyOfCare || [],
  };
  const KEY = { PASSENGER: 'paxId', SEGMENT: 'segmentId', ORDER_ITEM: 'orderItemId', TICKET: 'documentNumber', PAYMENT: 'paymentId', REFUND: 'refundId', COMPENSATION: 'compensationId', SERVICING_CASE: 'caseId', NOTIFICATION: 'notificationId', PARTNER_MESSAGE: 'messageId', EXCEPTION: 'exceptionId', TRANSACTION: 'transactionId', EMD: 'documentNumber', DUTY_OF_CARE: 'id' };
  const recordOf = (entity, id) => {
    if (entity === 'BOARDING_STATUS') { const [p, s] = String(id).split('/'); return finals.BOARDING_STATUS.find((b) => b.paxRef === p && b.segmentRef === s); }
    return (finals[entity] || []).find((r) => String(r?.[KEY[entity]]) === String(id));
  };

  /** A field's value just after group gi, rebuilt from the changes around it. */
  const valueAt = (entity, id, field, gi, finalValue) => {
    let found = false;
    let val;
    for (const c of changes) {
      if (c.entity !== entity || String(c.entityId) !== String(id) || c.field !== field) continue;
      if (c.gi <= gi) { val = c.newValue; found = true; } else return found ? val : c.oldValue;
    }
    return found ? val : finalValue;
  };
  const recordAt = (entity, id, gi) => {
    const rec = clone(recordOf(entity, id));
    if (!rec) return rec;
    for (const f of new Set(changes.filter((c) => c.entity === entity && String(c.entityId) === String(id) && c.field).map((c) => c.field))) setPath(rec, f, valueAt(entity, id, f, gi, getPath(rec, f)));
    return rec;
  };
  const addedIn = (entity, id) => changes.find((c) => c.action === 'ADD' && c.entity === entity && String(c.entityId) === String(id))?.gi ?? 0;
  const deletedIn = (entity, id) => changes.find((c) => c.action === 'DELETE' && c.entity === entity && String(c.entityId) === String(id))?.gi ?? Infinity;

  // ---------- identities ----------
  const pax = finals.PASSENGER;
  const paxNo = new Map(pax.map((p, i) => [p.paxId, i + 1]));
  const paxName = (id) => { const p = pax.find((x) => x.paxId === id); return p ? `${p.givenName || ''} ${p.surname || ''}`.trim() : id; };
  const segIds = [...new Set([...finals.SEGMENT.map((s) => s.segmentId), ...changes.filter((c) => c.entity === 'SEGMENT').map((c) => c.entityId)])];
  const segProd = new Map(segIds.map((id, i) => [id, i + 1]));
  const segOf = (id) => finals.SEGMENT.find((s) => s.segmentId === id) || { segmentId: id };
  const segLabel = (id) => { const s = segOf(id); return `${s.marketingCarrier || ''}${s.marketingFlightNumber || ''} ${s.origin || ''}-${s.destination || ''}`.trim() || id; };

  // order items: every flat item that ever existed, including deleted ones known only from the log
  const itemIds = [...new Set([...finals.ORDER_ITEM.map((x) => x.orderItemId), ...changes.filter((c) => c.entity === 'ORDER_ITEM').map((c) => c.entityId)])];
  const itemOf = (id) => {
    const rec = finals.ORDER_ITEM.find((x) => x.orderItemId === id);
    if (rec) return rec;
    // known only from the log: name it from the descriptions of the groups that touched it
    const desc = groups.filter((g) => (g.changes || []).some((c) => c.entity === 'ORDER_ITEM' && c.entityId === id)).map((g) => g.description).join(' ');
    const code = desc.match(/\b([A-Z]{4})\b/)?.[1];
    const flightItem = finals.ORDER_ITEM.find((x) => x.type === 'FLIGHT');
    return { orderItemId: id, type: code && SSR_CODE.test(code) ? 'SSR' : 'SERVICE', serviceCode: code || 'SERVICE', description: desc || 'Service (details not kept after it was removed)', paxRefs: flightItem?.paxRefs || pax.map((p) => p.paxId), segmentRefs: (flightItem && valueAt('ORDER_ITEM', flightItem.orderItemId, 'segmentRefs', addedIn('ORDER_ITEM', id), flightItem.segmentRefs))?.slice(0, 1) || [], status: 'CONFIRMED', entitlementSource: 'UNKNOWN' };
  };
  const isFlightItem = (it) => it.type === 'FLIGHT';
  const isSsrItem = (it) => it.type === 'SSR' || SSR_CODE.test(it.serviceCode || '');

  let nextProduct = segIds.length + 1;
  const svcProd = new Map(); // flat service item id -> product entityId
  for (const id of itemIds) if (!isFlightItem(itemOf(id))) svcProd.set(id, nextProduct++);
  let nextSi = 1;
  const siOf = new Map(); // `${itemId}|${paxId}|${segId or ''}` -> service item id
  const siKey = (itemId, paxId, segId = '') => `${itemId}|${paxId}|${segId}`;
  const siFor = (itemId, paxId, segId = '') => {
    const k = siKey(itemId, paxId, segId);
    if (!siOf.has(k)) siOf.set(k, nextSi++);
    return siOf.get(k);
  };

  // ---------- builders ----------
  const segmentProduct = (id, gi, extra = {}) => {
    const s = segOf(id);
    const at = (f) => valueAt('SEGMENT', id, f, gi, getPath(s, f));
    return {
      entityId: segProd.get(id), entityType: 'PRODUCT', productType: 'FLIGHT', productCategory: 'OW', productSubType: 'SEGMENT', name: 'SEGMENT',
      productAttributes: {
        categorySpecificAttributes: {
          dep: { scheduledDateTime: at('scheduledDeparture'), locationCode: s.origin },
          arrival: { scheduledDateTime: at('scheduledArrival'), locationCode: s.destination },
        },
        productSpecificAttributes: {
          marketingCarrierInfo: { carrierCode: s.marketingCarrier, marketingCarrierNumberText: s.marketingFlightNumber },
          operatingCarrierInfo: { carrierCode: at('operatingCarrier'), operatingCarrierNumberText: at('operatingFlightNumber') },
          flightSegmentID: id,
          ...(s.equipment ? { datedOperatingLeg: [{ carrierType: { carrierTypeCode: at('equipment.aircraftCode'), carrierTypeName: s.equipment.name, ...(s.equipment.cabins ? { cabins: s.equipment.cabins.map((c) => ({ cabin: c.cabin, seatType: c.seatType ?? null })) } : {}) } }] } : {}),
        },
      },
      productRelationships: [],
      ...extra,
    };
  };
  // the kind of seat a seat product promises, when its code or description names one
  const seatTypeOf = (it) => { const t = `${it.serviceCode || ''} ${it.description || ''}`; return /LFLT|lie[- ]?flat|flat[- ]?bed/i.test(t) ? 'LIE_FLAT' : /\bsuite\b/i.test(t) ? 'SUITE' : null; };
  const serviceProduct = (itemId) => {
    const it = itemOf(itemId);
    const parentSeg = (it.segmentRefs || [])[0];
    return {
      entityId: svcProd.get(itemId), entityType: 'PRODUCT',
      productType: PRODUCT_TYPE[it.type] || it.type || 'SERVICE',
      productCategory: isSsrItem(it) ? 'SSR' : 'ANCILLARY',
      productSubType: it.serviceCode || it.type, name: it.serviceCode || it.type,
      productAttributes: { productSpecificAttributes: { descText: [it.description || it.type], ...(it.seat ? { seatNumber: it.seat } : {}) } },
      productRelationships: parentSeg && segProd.has(parentSeg) ? [{ productRefIds: [segProd.get(parentSeg)], relationshipType: 'PARENT' }] : [],
      attributeExtensions: { entitlementSource: it.entitlementSource || null, fulfilledBy: it.fulfilledBy || null, sourceOrderItemId: itemId, ...(it.orderRef && it.orderRef !== o.orderId ? { externalOrderRef: it.orderRef } : {}), ...(seatTypeOf(it) ? { requiredSeatType: seatTypeOf(it) } : {}) },
    };
  };
  const svcStatus = (itemId, gi) => {
    const it = itemOf(itemId);
    const st = valueAt('ORDER_ITEM', itemId, 'status', gi, it.status);
    const del = valueAt('ORDER_ITEM', itemId, 'deliveryStatus', gi, it.deliveryStatus);
    if (gi >= deletedIn('ORDER_ITEM', itemId) || st === 'CANCELLED') return 'CANCELLED';
    if (del === 'NOT_DELIVERED' || del === 'FAILED') return 'NOT_FULFILLED';
    if (del === 'DELIVERED' || del === 'FULFILLED') return 'FULFILLED';
    if (['REQUESTED', 'PENDING', 'UNCONFIRMED', 'WAITLISTED'].includes(st)) return 'REQUESTED';
    return 'CONFIRMED';
  };
  const serviceItem = (id, paxId, productId, status, ts, extra = {}) => ({
    entityId: id, entityType: 'SERVICE_ITEM',
    relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [paxNo.get(paxId) ?? 1] }, { entityRefType: 'PRODUCT', entityRefIds: [productId] }],
    serviceStatus: status, creationDateTime: ts, lastModifiedDateTime: ts, ...extra,
  });
  const balances = (gi) => {
    const pays = finals.PAYMENT.filter((p) => addedIn('PAYMENT', p.paymentId) <= gi);
    const statusOf = (p) => valueAt('PAYMENT', p.paymentId, 'status', gi, p.status);
    const authOf = (p) => valueAt('PAYMENT', p.paymentId, 'authorisation.status', gi, p.authorisation?.status);
    const isPaid = (p) => PAID.has(statusOf(p)) || (authOf(p) === 'APPROVED' && !/FAIL|DECLIN|EXPIR|TIMEOUT|VOID/.test(statusOf(p) || ''));
    const owed = pays.filter((p) => !p.retryOf).reduce((s, p) => s + (p.amount?.amount || 0), 0);
    const paid = pays.filter(isPaid).reduce((s, p) => s + (p.amount?.amount || 0), 0);
    return [{ entityId: 1, entityType: 'ORDER_BALANCE', totalOwed: +owed.toFixed(2), totalPaid: +paid.toFixed(2), outstandingBalanceAmount: +Math.max(0, owed - paid).toFixed(2), owedCurrency: o.currency || pays[0]?.amount?.currency || '' }];
  };

  // ---------- operational records (entity lists the extractor reads) ----------
  const money = (m) => (m ? { amount: m.amount ?? 0, currencyCode: m.currency || m.currencyCode || '' } : null);
  const safeId = (x) => String(x).replace(/[.[\]#\s]/g, '_');
  const PAYMENT_PURPOSE = { ORDER: 'ORDER_PAYMENT', BOOKING: 'ORDER_PAYMENT' };
  const COUPON_STATUS = { OPEN_FOR_USE: 'OPEN' };
  // production statuses: SETTLED, DECLINED, AUTHORIZATION_EXPIRED, SETTLEMENT_FAILED, VOIDED
  const paymentStatusOf = (r) => {
    const auth = r.authorisation?.status;
    if (auth === 'DECLINED' || r.status === 'DECLINED') return 'DECLINED';
    if (auth === 'EXPIRED') return 'AUTHORIZATION_EXPIRED';
    return { CAPTURED: 'SETTLED', AUTHORISED: 'AUTHORIZED' }[r.status] || r.status || null;
  };
  const REC = [
    // payments and tickets use the production order's own lists and field names
    ['paymentFunctions', 'PAYMENT', (r) => r.paymentId, (r) => ({ entityType: 'PAYMENT', relationships: [], attributeExtensions: { authorisationStatus: r.authorisation?.status || null, gatewayResponse: r.gatewayResponse || null, retryOfPaymentId: r.retryOf ? safeId(r.retryOf) : null, orderItemRef: r.orderItemRef || null }, paymentPurpose: PAYMENT_PURPOSE[r.purpose] || r.purpose || null, paymentMethodType: r.method || null, paymentAmount: money(r.amount), paymentStatus: paymentStatusOf(r) })],
    ['tickets', 'TICKET', (r) => r.documentNumber, (r) => ({ entityType: 'TICKET', relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [paxNo.get(r.paxRef) ?? null] }], attributeExtensions: null, ticketNumber: r.documentNumber, issueDateTime: r.issuedAt || null, ticketStatus: r.status || null, coupons: (r.coupons || []).map((c) => ({ couponNumber: c.couponNumber, flightSegmentID: c.segmentRef ?? null, flightNumber: c.flight || null, couponStatus: COUPON_STATUS[c.status] || c.status || null })) })],
    ['tickets', 'EMD', (r) => r.documentNumber, (r) => ({ entityType: 'TICKET', relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [paxNo.get(r.paxRef) ?? null] }], attributeExtensions: { documentType: 'EMD' }, ticketNumber: r.documentNumber, issueDateTime: r.issuedAt || null, ticketStatus: r.status || null, coupons: [] })],
    ['boardingStatuses', 'BOARDING_STATUS', (r) => `${r.paxRef}/${r.segmentRef}`, (r) => ({ entityType: 'BOARDING_STATUS', individualId: paxNo.get(r.paxRef) ?? null, segmentProductId: segProd.get(r.segmentRef) ?? null, checkedInInd: !!r.checkedIn, boardingOutcome: r.boardingOutcome || null, reason: r.reason || null })],
    ['partnerMessages', 'PARTNER_MESSAGE', (r) => r.messageId, (r) => ({ entityType: 'PARTNER_MESSAGE', partner: r.partner || null, direction: r.direction || null, messageType: r.type || null, messageStatus: r.status || null, processingStatus: r.processingStatus || null, attempts: r.attempts ?? null, lastError: r.lastError || r.processingError || null, response: r.response || null, escalatedInd: r.escalated ?? null, sentAt: r.firstSentAt || r.sentAt || r.receivedAt || null, lastAttemptAt: r.lastAttemptAt || null })],
    ['notifications', 'NOTIFICATION', (r) => r.notificationId, (r) => ({ entityType: 'NOTIFICATION', trigger: r.trigger || null, channel: r.channel || null, deliveryStatus: r.deliveryStatus || null, error: r.error || null, sentAt: r.sentAt || null })],
    ['servicingCases', 'SERVICING_CASE', (r) => r.caseId, (r) => ({ entityType: 'SERVICING_CASE', channel: r.channel || null, category: r.category || null, caseStatus: r.status || null, priority: r.priority || null, queue: r.queue || null, assignedTo: r.assignedTo ?? r.agentId ?? null, createdBy: r.createdBy || null, targetResponseMinutes: r.targetResponseMinutes ?? null, openedAt: r.openedAt || null, closedAt: r.closedAt || null, commitments: (r.commitments || []).map((m) => ({ commitmentType: m.type || null, madeAt: m.madeAt || null, dueAt: m.dueAt || null, commitmentStatus: m.status || null })) })],
    ['exceptions', 'EXCEPTION', (r) => r.exceptionId, (r) => ({ entityType: 'EXCEPTION', exceptionType: r.type || null, exceptionStatus: r.status || null, queue: r.queue || null, assignedTo: r.assignedTo ?? null, raisedAt: r.raisedAt || null })],
    ['transactions', 'TRANSACTION', (r) => r.transactionId, (r) => ({ entityType: 'TRANSACTION', transactionType: r.type || null, transactionStatus: r.status || null, startedAt: r.startedAt || null, steps: (r.steps || []).map((x) => ({ step: x.step, stepStatus: x.status, error: x.error || null })), rollbackStatus: r.rollback || null, retryScheduledInd: r.retryScheduled ?? null })],
  ];
  const emitted = new Map(); // `${list}/${entityId}` -> JSON last emitted
  /** Records as they stood after group gi, only those new or changed since last emitted. */
  const records = (gi, { all = false } = {}) => {
    const out = {};
    for (const [list, entity, idOf, map] of REC) {
      for (const r of finals[entity] || []) {
        const id = idOf(r);
        const hasAdd = changes.some((c) => c.action === 'ADD' && c.entity === entity && String(c.entityId) === String(id));
        if (hasAdd ? addedIn(entity, id) > gi : !all) continue;
        const rec = { entityId: safeId(id), ...map(recordAt(entity, id, gi)) };
        // a payment whose log records only its authorisation was not settled while that was pending
        if (entity === 'PAYMENT' && /PENDING|REQUESTED/.test(rec.attributeExtensions.authorisationStatus || '') && !changes.some((c) => c.entity === 'PAYMENT' && String(c.entityId) === String(id) && c.field === 'status')) rec.paymentStatus = 'PENDING';
        const key = `${list}/${rec.entityId}`;
        const json = JSON.stringify(rec);
        if (emitted.get(key) === json) continue;
        emitted.set(key, json);
        (out[list] = out[list] || []).push(rec);
      }
    }
    return out;
  };
  /** Fare conditions of each passenger's flight item after group gi. */
  const fareConditions = (gi) => {
    const out = new Map();
    for (const it of finals.ORDER_ITEM.filter(isFlightItem)) {
      const at = (f) => valueAt('ORDER_ITEM', it.orderItemId, f, gi, getPath(it, f));
      const fc = { cabin: at('cabin') ?? null, rbd: at('rbd') ?? null, fareBrand: at('fare.brand') ?? null, fareBasis: at('fare.fareBasis') ?? null, refundableInd: at('fare.refundable') ?? null, changeFeeAmount: at('fare.changeFee.amount') ?? null, baggagePieces: at('fare.baggageAllowance.pieces') ?? null, seat: at('seat') ?? null };
      for (const p of it.paxRefs || []) out.set(paxNo.get(p), fc);
    }
    return out;
  };
  let prevFare = new Map();

  // ---------- readable text for the notes ----------
  const recordText = (entity, id, gi) => {
    const r = recordAt(entity, id, gi) || {};
    switch (entity) {
      case 'TICKET': case 'EMD': return `${words(r.documentType || entity)} ${id} ${words(r.status)}${(r.coupons || []).length ? ` (coupons: ${r.coupons.map((c) => `${c.couponNumber} ${c.flight || c.segmentRef || ''} ${words(c.status)}`).join('; ')})` : ''}`;
      case 'PAYMENT': return `payment ${id} (${[r.purpose, r.method].filter(Boolean).map(words).join(', ')}) ${amt(r.amount)} status ${words(r.status)}${r.authorisation ? `, authorisation ${words(r.authorisation.status)}${r.authorisation.responseText ? ` "${r.authorisation.responseText}"` : ''}` : ''}${r.gatewayResponse ? `, gateway response ${words(r.gatewayResponse)}` : ''}${r.retryOf ? `, retry of ${r.retryOf}` : ''}${r.captureConfirmedBy ? `, capture confirmed by ${r.captureConfirmedBy}` : ''}`;
      case 'NOTIFICATION': return `notification ${id} (${words(r.trigger)}) by ${words(r.channel)}${r.destination ? ` to ${r.destination}` : ''}: ${words(r.deliveryStatus)}${r.error ? ` (${r.error})` : ''}${r.content ? `. Content: ${r.content}` : ''}`;
      case 'PARTNER_MESSAGE': return `partner message ${id} ${words(r.direction)} ${words(r.type)} with ${r.partner || 'partner'}: status ${words(r.status)}${r.processingStatus ? `, processing ${words(r.processingStatus)}` : ''}${r.attempts ? `, ${r.attempts} attempts` : ''}${r.lastError || r.processingError ? `, error ${r.lastError || r.processingError}` : ''}${r.response ? `, response ${show(r.response)}` : ''}${r.escalated != null ? `, escalated ${r.escalated}` : ''}`;
      case 'EXCEPTION': return `exception ${id} ${words(r.type)}: ${words(r.status)}${r.queue ? ` in queue ${r.queue}` : ''}${r.assignedTo === null ? ', not assigned' : r.assignedTo ? `, assigned to ${r.assignedTo}` : ''}`;
      case 'BOARDING_STATUS': return `boarding status ${id}: ${r.checkedIn ? 'checked in' : 'not checked in'}${r.boardingOutcome ? `, ${words(r.boardingOutcome)}` : ''}${r.reason ? ` (${words(r.reason)})` : ''}${r.flightOversoldBy ? `, flight oversold by ${r.flightOversoldBy}` : ''}`;
      case 'TRANSACTION': return `transaction ${id} ${words(r.type)}: ${words(r.status)}${(r.steps || []).length ? ` (steps: ${r.steps.map((s) => `${words(s.step)} ${words(s.status)}${s.error ? ` "${s.error}"` : ''}`).join('; ')})` : ''}${r.rollback ? `, rollback ${words(r.rollback)}` : ''}${r.retryScheduled != null ? `, retry scheduled ${r.retryScheduled}` : ''}`;
      case 'COMPENSATION': return `compensation ${id} ${words(r.type)}${r.regulation ? ` (${r.regulation})` : ''} ${amt(r.amount)} by ${words(r.method)}: ${words(r.status)}`;
      case 'REFUND': return `refund ${id} ${amt(r.amount)} (${words(r.reason)}): ${words(r.status)}${r.committedBy ? `, committed by ${r.committedBy}` : ''}${r.paidAt ? `, paid ${r.paidAt}` : ''}`;
      case 'ORDER_ITEM': { const it = itemOf(id); return `order item ${id} ${it.description || it.type}${it.seat ? ` seat ${it.seat}` : ''}`; }
      case 'SEGMENT': return `flight ${segLabel(id)}`;
      case 'PASSENGER': return `passenger ${paxName(id)}`;
      default: return `${words(entity)} ${id}`;
    }
  };
  const changeText = (c) => {
    const what = c.entity === 'SEGMENT' ? `flight ${segLabel(c.entityId)}` : c.entity === 'ORDER_ITEM' ? `order item ${c.entityId}` : `${words(c.entity)} ${c.entityId}`;
    if (c.action === 'ADD') return `added ${recordText(c.entity, c.entityId, c.gi)}`;
    if (c.action === 'DELETE') return `removed ${recordText(c.entity, c.entityId, c.gi - 1)}`;
    return `${what} ${c.field}: ${show(c.oldValue)} -> ${show(c.newValue)}`;
  };
  const caseText = (r) => `${r.channel ? `${words(r.channel)} ` : ''}servicing case ${r.caseId} (${words(r.category)}, ${words(r.status)}${r.priority ? `, ${words(r.priority)} priority` : ''}${r.queue ? `, queue ${r.queue}` : ''}${r.assignedTo === null ? ', not assigned' : ''}${r.targetResponseMinutes ? `, target response ${r.targetResponseMinutes} min` : ''})${(r.notes || []).length ? `: ${r.notes.map((n) => n.text).join(' ')}` : ''}${(r.commitments || []).length ? ` Commitments: ${r.commitments.map((m) => `${words(m.type)} due ${m.dueAt} (${words(m.status)})`).join('; ')}.` : ''}${(r.linkedCaseIds || []).length ? ` Linked cases: ${r.linkedCaseIds.join(', ')}.` : ''}`;

  // ---------- versions ----------
  const versions = [];
  let noteId = 1;
  const note = (type, content, ts, userId) => ({ entityId: noteId++, entityType: 'ORDER_NOTE', noteType: type, noteContent: content, timeStamp: ts, userId });
  const paxItemStatus = new Map(pax.map((p) => [p.paxId, 'ACTIVE']));
  let prevBal = null;
  const cancelledSegs = new Set();
  const refundSi = new Map(); // refund id -> { oi, si } of the refund's service item

  for (const g of groups) {
    const gc = changes.filter((c) => c.gi === g.gi);
    const voluntary = VOLUNTARY_REASONS.has(g.reasonCode);
    const notes = [];
    const narrative = [g.description, ...gc.map(changeText)].filter(Boolean);
    if (voluntary) narrative.push('Change made at the customer\'s request.');
    const user = `${words(g.initiatorType || 'system')}:${g.initiatorId || ''}`.replace(/:$/, '');

    if (g.gi === 0) {
      // ----- the order as created -----
      const segsNow = segIds.filter((id) => addedIn('SEGMENT', id) === 0 || !changes.some((c) => c.action === 'ADD' && c.entity === 'SEGMENT' && c.entityId === id));
      const products = segsNow.map((id) => segmentProduct(id, 0));
      const itemsNow = itemIds.filter((id) => addedIn('ORDER_ITEM', id) === 0 && deletedIn('ORDER_ITEM', id) > 0);
      prevFare = fareConditions(0);
      const orderItems = pax.map((p) => ({ entityId: paxNo.get(p.paxId), entityType: 'ORDER_ITEM', orderItemStatus: 'ACTIVE', ...(prevFare.get(paxNo.get(p.paxId)) ? { attributeExtensions: { fareConditions: prevFare.get(paxNo.get(p.paxId)) } } : {}), serviceItems: [] }));
      for (const id of itemsNow) {
        const it = itemOf(id);
        if (isFlightItem(it)) {
          const segs = valueAt('ORDER_ITEM', id, 'segmentRefs', 0, it.segmentRefs) || [];
          for (const p of it.paxRefs || []) for (const s of segs) orderItems[paxNo.get(p) - 1]?.serviceItems.push(serviceItem(siFor(id, p, s), p, segProd.get(s), 'CONFIRMED', g.ts));
        } else {
          products.push(serviceProduct(id));
          for (const p of it.paxRefs || []) orderItems[paxNo.get(p) - 1]?.serviceItems.push(serviceItem(siFor(id, p), p, svcProd.get(id), svcStatus(id, 0), g.ts, it.price ? { price: { amount: it.price.amount, currencyCode: it.price.currency } } : {}));
        }
      }
      prevBal = balances(0);
      const contacts = pax.filter((p) => p.contact).map((p, i) => ({
        entityId: i + 1, entityType: 'CONTACT', relationships: [{ entityRefType: 'INDIVIDUAL', entityRefIds: [paxNo.get(p.paxId)], relationshipType: 'ASSOCIATED' }],
        contactMode: p.contact.email ? 'EMAIL' : 'PHONE', fullName: paxName(p.paxId),
        ...(p.contact.email ? { emailAddress: [{ emailAddress: p.contact.email }] } : {}),
        ...(p.contact.phone ? { phone: [{ phoneNumber: p.contact.phone }] } : {}),
      }));
      notes.push(note('OPERATIONAL', `${narrative.join('. ')}.`, g.ts, user));
      if (o.splitFrom) notes.push(note('OPERATIONAL', `Order created by splitting ${o.splitFrom.orderId} (${words(o.splitFrom.reason)}), passengers moved: ${(o.splitFrom.paxMoved || []).join(', ')}.`, g.ts, user));
      const order = {
        orderId: o.orderId, ownerCode: o.ownerCode, pointOfSale: o.pointOfSale, orderVersionNumber: 1,
        createdInfo: { entityType: 'AUDIT_INFO', userId: g.initiatorId || null, channelCode: o.bookingChannel || null, dateTime: g.ts },
        lastModifiedInfo: { entityType: 'AUDIT_INFO', dateTime: g.ts },
        individuals: pax.map((p) => ({ entityId: paxNo.get(p.paxId), entityType: 'INDIVIDUAL', individualTypeCode: p.ptc || 'ADT', givenName: p.givenName, surname: p.surname, ...(p.nationality ? { citizenshipCountryCode: p.nationality } : {}) })),
        contacts, products, orderItems, orderBalances: prevBal, ...records(0),
        ...((o.connections || []).length ? { connections: o.connections.map((c, i) => ({ entityId: `CX${i + 1}`, entityType: 'CONNECTION', fromSegmentProductId: segProd.get(c.fromSegment) ?? null, toSegmentProductId: segProd.get(c.toSegment) ?? null, airport: c.airport || null, scheduledConnectionMinutes: c.scheduledConnectionMinutes ?? null, minimumConnectionMinutes: c.minimumConnectionMinutes ?? null })) } : {}),
        orderNotes: notes,
        attributeExtensions: { bookingReference: o.bookingReference || null, convertedFromChangeLog: true },
      };
      versions.push({ orderVersionNumber: 1, changeOperation: [{ changeTypeCode: 'CREATE', new: { order } }] });
      continue;
    }

    // ----- a later change group -----
    const products = new Map(); // entityId -> patch
    const prod = (id) => { if (!products.has(id)) products.set(id, { entityId: id, entityType: 'PRODUCT' }); return products.get(id); };
    const sis = new Map(); // `${oiId}|${siId}` -> service item patch
    const si = (oiId, siId) => { const k = `${oiId}|${siId}`; if (!sis.has(k)) sis.set(k, { oiId, patch: { entityId: siId, entityType: 'SERVICE_ITEM' } }); return sis.get(k).patch; };
    const oiStatus = new Map();

    // segments: cancellations, retiming, delays
    for (const c of gc.filter((x) => x.entity === 'SEGMENT' && x.action === 'UPDATE')) {
      const id = c.entityId;
      if (c.field === 'status' && c.newValue === 'CANCELLED' && !voluntary) {
        cancelledSegs.add(id);
        const s = segOf(id);
        Object.assign(prod(segProd.get(id)), { attributeExtensions: { cancelledInd: true, ...(s.cancellationReason ? { cancellationReasonCode: s.cancellationReason } : {}) } });
      } else if (c.field === 'scheduledDeparture' || c.field === 'scheduledArrival') {
        const p = prod(segProd.get(id));
        const full = segmentProduct(id, g.gi);
        p.productAttributes = { categorySpecificAttributes: full.productAttributes.categorySpecificAttributes };
        if (c.field === 'scheduledDeparture' && c.oldValue && c.newValue) {
          p.attributeExtensions = { ...(p.attributeExtensions || {}), scheduleChangeInd: true, delayMinutes: Math.round((Date.parse(c.newValue) - Date.parse(c.oldValue)) / 60000), changeReasonCode: g.reasonCode || null };
        }
      } else if (/^equipment\.aircraftCode$|^operatingCarrier$|^operatingFlightNumber$/.test(c.field)) {
        const p = prod(segProd.get(id));
        const full = segmentProduct(id, g.gi);
        p.productAttributes = { ...(p.productAttributes || {}), productSpecificAttributes: full.productAttributes.productSpecificAttributes };
        const ext = p.attributeExtensions || (p.attributeExtensions = {});
        if (c.field === 'equipment.aircraftCode') Object.assign(ext, { equipmentChangeInd: true, previousAircraftCode: c.oldValue ?? null, aircraftCode: c.newValue ?? null });
        else Object.assign(ext, { operatingCarrierChangeInd: true, ...(c.field === 'operatingCarrier' ? { previousOperatingCarrier: c.oldValue ?? null, operatingCarrier: c.newValue ?? null } : {}) });
      } else if (/^(actual|estimated)(Departure|Arrival)$/.test(c.field) && c.newValue) {
        const p = prod(segProd.get(id));
        const side = /Departure/.test(c.field) ? 'dep' : 'arrival';
        const key = /^actual/.test(c.field) ? 'actualDateTime' : 'estimatedDateTime';
        const csa = ((p.productAttributes = p.productAttributes || {}).categorySpecificAttributes = p.productAttributes.categorySpecificAttributes || {});
        csa[side] = { ...(csa[side] || {}), [key]: c.newValue };
        if (c.field === 'estimatedDeparture') {
          const sched = valueAt('SEGMENT', id, 'scheduledDeparture', g.gi, segOf(id).scheduledDeparture);
          const mins = sched ? Math.round((Date.parse(c.newValue) - Date.parse(sched)) / 60000) : null;
          if (mins != null && mins > 0) p.attributeExtensions = { ...(p.attributeExtensions || {}), delayInd: true, delayMinutes: mins, ...(segOf(id).delayReason ? { delayReasonCode: segOf(id).delayReason } : {}) };
        }
      } else if (c.field === 'operatingCarrierRecord.fqtvStatus') {
        const p = prod(segProd.get(id));
        p.attributeExtensions = { ...(p.attributeExtensions || {}), fqtvStatus: c.newValue ?? null };
      }
    }

    // order items: flight items moved to other segments, services added, cancelled, removed, delivered
    for (const c of gc.filter((x) => x.entity === 'ORDER_ITEM')) {
      const it = itemOf(c.entityId);
      if (isFlightItem(it)) {
        if (c.field === 'segmentRefs') {
          const before = c.oldValue || [];
          const after = c.newValue || [];
          const removed = before.filter((s) => !after.includes(s));
          const added = after.filter((s) => !before.includes(s));
          added.forEach((s, i) => {
            const old = removed[i] ?? removed[0];
            if (!products.has(segProd.get(s)) || !products.get(segProd.get(s)).productType) {
              products.set(segProd.get(s), segmentProduct(s, g.gi, { productRelationships: old ? [{ productRefIds: [segProd.get(old)], relationshipType: 'REPLACES' }] : [] }));
            }
            for (const p of it.paxRefs || []) Object.assign(si(paxNo.get(p), siFor(it.orderItemId, p, s)), serviceItem(siFor(it.orderItemId, p, s), p, segProd.get(s), 'CONFIRMED', g.ts));
          });
          for (const s of removed) for (const p of it.paxRefs || []) si(paxNo.get(p), siFor(it.orderItemId, p, s)).serviceStatus = cancelledSegs.has(s) ? 'CANCELLED' : 'REPLACED';
        }
        continue;
      }
      const sid = svcProd.get(c.entityId);
      if (c.action === 'ADD') {
        products.set(sid, serviceProduct(c.entityId));
        for (const p of it.paxRefs || []) Object.assign(si(paxNo.get(p), siFor(c.entityId, p)), serviceItem(siFor(c.entityId, p), p, sid, svcStatus(c.entityId, g.gi), g.ts, it.price ? { price: { amount: it.price.amount, currencyCode: it.price.currency } } : {}));
      } else if (c.action === 'DELETE' || ['status', 'deliveryStatus'].includes(c.field)) {
        const prevStatus = svcStatus(c.entityId, g.gi - 1);
        const now = svcStatus(c.entityId, g.gi);
        if (now !== prevStatus) for (const p of it.paxRefs || []) si(paxNo.get(p), siFor(c.entityId, p)).serviceStatus = now;
      }
    }
    // a new flight added without a segmentRefs change still needs its product
    for (const c of gc.filter((x) => x.entity === 'SEGMENT' && x.action === 'ADD')) {
      if (!products.has(segProd.get(c.entityId)) || !products.get(segProd.get(c.entityId)).productType) products.set(segProd.get(c.entityId), segmentProduct(c.entityId, g.gi));
    }

    // coupons flown -> the passenger's flight segment is flown
    for (const c of gc.filter((x) => x.entity === 'TICKET' && /coupons\[\d+\]\.status/.test(x.field || '') && x.newValue === 'FLOWN')) {
      const t = recordOf('TICKET', c.entityId);
      const coupon = getPath(t, c.field.replace(/\.status$/, ''));
      const segId = coupon?.segmentRef;
      const flight = finals.ORDER_ITEM.find((x) => isFlightItem(x) && (x.paxRefs || []).includes(t?.paxRef));
      if (segId && flight) si(paxNo.get(t.paxRef), siFor(flight.orderItemId, t.paxRef, segId)).serviceStatus = 'FLOWN';
    }

    // order cancelled
    if (gc.some((c) => c.entity === 'ORDER' && c.field === 'orderStatus' && c.newValue === 'CANCELLED')) {
      for (const p of pax) if (paxItemStatus.get(p.paxId) !== 'CANCELLED') { paxItemStatus.set(p.paxId, 'CANCELLED'); oiStatus.set(paxNo.get(p.paxId), 'CANCELLED'); }
    }

    // refunds, compensation and charges are new products the scorer reads
    for (const c of gc.filter((x) => x.action === 'ADD' && x.entity === 'REFUND')) {
      const r = recordAt('REFUND', c.entityId, g.gi) || {};
      const id = nextProduct++;
      const days = Number(String(r.commitmentBasis || '').match(/(\d+)/)?.[1]);
      // after a carrier cancellation the passenger is owed everything paid (fare and paid extras)
      const entitled = /CANCEL/.test(r.reason || '') ? finals.PAYMENT.filter((x) => !x.retryOf && addedIn('PAYMENT', x.paymentId) <= g.gi && PAID.has(valueAt('PAYMENT', x.paymentId, 'status', g.gi, x.status)) && !FEE_PURPOSE.test(x.purpose || '')).reduce((sum, x) => sum + (x.amount?.amount || 0), 0) : null;
      products.set(id, { entityId: id, entityType: 'PRODUCT', productType: 'SERVICE', productCategory: 'COMPENSATION', productSubType: 'CASH_REFUND', name: 'CASH_REFUND', productAttributes: { categorySpecificAttributes: { compensationReasonCode: r.reason || null }, productSpecificAttributes: { descText: [`Refund ${c.entityId}`] } } });
      const p0 = pax[0]?.paxId;
      Object.assign(si(paxNo.get(p0) ?? 1, nextSi), serviceItem(nextSi, p0, id, r.status === 'PAID' ? 'COMPLETED' : 'PENDING', g.ts, {
        attributeExtensions: { refundReference: c.entityId, refundAmount: { amount: r.amount?.amount ?? 0, currencyCode: r.amount?.currency || '' }, refundRequestDate: r.requestedAt || g.ts, ...(r.committedBy ? { committedByDate: r.committedBy } : {}), ...(Number.isFinite(days) ? { quotedTimelineMaxDays: days } : {}), ...(r.paidAt && r.status === 'PAID' ? { refundCompletionDate: r.paidAt } : {}), ...(entitled ? { refundEntitledAmount: { amount: +entitled.toFixed(2), currencyCode: r.amount?.currency || '' }, refundShortfallAmount: { amount: +Math.max(0, entitled - (r.amount?.amount || 0)).toFixed(2), currencyCode: r.amount?.currency || '' } } : {}) },
      }));
      refundSi.set(c.entityId, { oi: paxNo.get(p0) ?? 1, si: nextSi });
      nextSi++;
    }
    for (const c of gc.filter((x) => x.action === 'ADD' && x.entity === 'COMPENSATION')) {
      const r = recordAt('COMPENSATION', c.entityId, g.gi) || {};
      const id = nextProduct++;
      const sub = /VOUCHER/.test(r.method || '') ? 'TRAVEL_CREDIT' : 'CASH_COMPENSATION';
      products.set(id, { entityId: id, entityType: 'PRODUCT', productType: 'SERVICE', productCategory: 'COMPENSATION', productSubType: sub, name: sub, productAttributes: { categorySpecificAttributes: { compensationReasonCode: r.type || null }, productSpecificAttributes: { descText: [`${words(r.type)} compensation${r.regulation ? ` (${r.regulation})` : ''}`] } } });
      const p0 = pax[0]?.paxId;
      Object.assign(si(paxNo.get(p0) ?? 1, nextSi), serviceItem(nextSi, p0, id, r.status === 'PAID' ? 'FULFILLED' : 'CONFIRMED', g.ts, { attributeExtensions: { voucherAmount: { amount: r.amount?.amount ?? 0, currencyCode: r.amount?.currency || '' }, compensationReference: c.entityId } }));
      nextSi++;
    }
    for (const c of gc.filter((x) => x.action === 'ADD' && x.entity === 'PAYMENT')) {
      const r = recordAt('PAYMENT', c.entityId, g.gi) || {};
      if (!FEE_PURPOSE.test(r.purpose || '')) continue;
      const id = nextProduct++;
      products.set(id, { entityId: id, entityType: 'PRODUCT', productType: 'SERVICE', productCategory: 'FEE', productSubType: r.purpose, name: r.purpose, productAttributes: { productSpecificAttributes: { descText: [words(r.purpose)] } } });
      const p0 = pax[0]?.paxId;
      Object.assign(si(paxNo.get(p0) ?? 1, nextSi), serviceItem(nextSi, p0, id, 'CONFIRMED', g.ts, { price: { amount: r.amount?.amount ?? 0, currencyCode: r.amount?.currency || '' }, attributeExtensions: { triggeringEventCode: g.reasonCode || null, ...(voluntary ? { changeOriginCode: 'VOLUNTARY' } : {}) } }));
      nextSi++;
    }

    // customer contacts and system cases
    for (const c of gc.filter((x) => x.action === 'ADD' && x.entity === 'SERVICING_CASE')) {
      const r = recordAt('SERVICING_CASE', c.entityId, g.gi) || {};
      const human = HUMAN_CHANNELS.has(r.channel) && !/ENGINE|SYSTEM/i.test(r.createdBy || '');
      notes.push(note(human ? 'CUSTOMER_CALL' : 'OPERATIONAL', `${human ? 'Customer contact: ' : ''}${caseText(r)}`, iso(r.openedAt) || g.ts, r.agentId || r.createdBy || user));
    }

    const bal = balances(g.gi);
    const balChanged = JSON.stringify(bal) !== JSON.stringify(prevBal);
    prevBal = bal;
    const narrativeOther = narrative.filter((_, i) => i === 0 || !/^added (\w+ )?servicing case/.test(narrative[i]));
    notes.unshift(note('OPERATIONAL', `${narrativeOther.join('. ')}.`, g.ts, user));

    const orderItems = [];
    for (const { oiId, patch } of sis.values()) {
      let oi = orderItems.find((x) => x.entityId === oiId);
      if (!oi) orderItems.push(oi = { entityId: oiId, entityType: 'ORDER_ITEM', serviceItems: [] });
      oi.serviceItems.push(patch);
    }
    for (const [oiId, st] of oiStatus) {
      let oi = orderItems.find((x) => x.entityId === oiId);
      if (!oi) orderItems.push(oi = { entityId: oiId, entityType: 'ORDER_ITEM', serviceItems: [] });
      oi.orderItemStatus = st;
    }
    const fare = fareConditions(g.gi);
    for (const [oiId, fc] of fare) {
      if (JSON.stringify(fc) === JSON.stringify(prevFare.get(oiId))) continue;
      let oi = orderItems.find((x) => x.entityId === oiId);
      if (!oi) orderItems.push(oi = { entityId: oiId, entityType: 'ORDER_ITEM', serviceItems: [] });
      oi.attributeExtensions = { ...(oi.attributeExtensions || {}), fareConditions: fc, ...(voluntary ? { changeOriginCode: 'VOLUNTARY' } : {}) };
    }
    prevFare = fare;
    const order = {
      orderVersionNumber: g.v, lastModifiedInfo: { entityType: 'AUDIT_INFO', dateTime: g.ts },
      ...(products.size ? { products: [...products.values()] } : {}),
      ...records(g.gi),
      ...(orderItems.length ? { orderItems } : {}),
      ...(balChanged ? { orderBalances: bal } : {}),
      orderNotes: notes,
    };
    versions.push({ orderVersionNumber: g.v, changeOperation: [{ changeTypeCode: 'MODIFY', new: { order } }] });
  }

  // ----- the order as it stood when it was retrieved -----
  const at = iso(o.retrievedAt || o.lastModifiedAt) || groups[last]?.ts;
  if (at && groups.length) {
    const facts = [];
    const overdueSis = [];
    for (const r of finals.REFUND) {
      if (r.status !== 'PAID' && r.committedBy && Date.parse(r.committedBy) < Date.parse(at)) {
        facts.push(`refund ${r.refundId} ${amt(r.amount)} still ${words(r.status)} after its committed date ${r.committedBy}`);
        if (refundSi.has(r.refundId)) overdueSis.push({ ...refundSi.get(r.refundId), r });
      }
    }
    for (const r of finals.SERVICING_CASE) for (const m of r.commitments || []) if (m.status !== 'MET' && m.status !== 'DONE' && m.status !== 'CLOSED' && m.dueAt && Date.parse(m.dueAt) < Date.parse(at)) facts.push(`${words(m.type)} promised in case ${r.caseId}, due ${m.dueAt}, is ${words(m.status)}`);
    const state = [
      `order status ${words(o.orderStatus)}${o.processingState && o.processingState !== 'IDLE' ? `, processing state ${words(o.processingState)}` : ''}`,
      ...(o.lock ? [`order locked by ${o.lock.lockedBy} since ${o.lock.lockedAt}`] : []),
      ...(o.paymentTimeLimit ? [`payment time limit ${show(o.paymentTimeLimit)}`] : []),
      `flights: ${finals.SEGMENT.map((s) => `${segLabel(s.segmentId)} ${s.scheduledDeparture} ${words(s.status)}${s.actualArrival ? `, arrived ${s.actualArrival}` : ''}${s.operatingCarrierRecord ? `, operating carrier record ${show(s.operatingCarrierRecord)}` : ''}`).join('; ')}`,
      `order items: ${finals.ORDER_ITEM.map((x) => `${x.orderItemId} ${x.description || x.type} ${words(x.status)}${x.deliveryStatus ? `, delivery ${words(x.deliveryStatus)}` : ''}${x.segmentRefs ? ` on ${x.segmentRefs.join('+')}` : ''}${x.seat ? `, seat ${x.seat}` : ''}${x.entitlementSource ? `, ${words(x.entitlementSource)}` : ''}${x.orderRef ? `, references order ${x.orderRef}` : ''}${x.fare?.baggageAllowance ? `, bags ${x.fare.baggageAllowance.pieces}` : ''}`).join('; ')}`,
      ...['TICKET', 'EMD', 'PAYMENT', 'REFUND', 'COMPENSATION', 'NOTIFICATION', 'PARTNER_MESSAGE', 'EXCEPTION', 'TRANSACTION'].flatMap((e) => (finals[e] || []).length ? [`${(finals[e] || []).map((r) => recordText(e, r[KEY[e]], last)).join('; ')}`] : []),
      ...finals.BOARDING_STATUS.map((b) => recordText('BOARDING_STATUS', `${b.paxRef}/${b.segmentRef}`, last)),
      ...(o.connections || []).map((c) => `connection ${c.fromSegment}->${c.toSegment} at ${c.airport}: ${c.scheduledConnectionMinutes} min planned, minimum ${c.minimumConnectionMinutes} min`),
      ...(o.baggageAllowances || []).map((b) => `baggage allowance ${b.paxRef} on ${b.segmentRef}: ${b.pieces} piece(s) (${words(b.source)})`),
      ...(o.documentChecks || []).map((d) => `document check ${d.checkedAt} for ${d.itinerary} (${(d.checkedCountries || []).join(', ')}): ${words(d.result)}`),
      ...(o.channelReads || []).map((r) => `${words(r.channel)} read version ${r.orderVersion} from ${words(r.source)} at ${r.readAt}${r.seatAssignments ? `, seats ${r.seatAssignments.map((x) => x.seat ?? 'none').join(', ')}` : ''}`),
      ...(finals.DUTY_OF_CARE.length ? [`duty of care: ${finals.DUTY_OF_CARE.map(show).join('; ')}`] : ['no duty of care recorded']),
      ...finals.SERVICING_CASE.filter((r) => !changes.some((c) => c.entity === 'SERVICING_CASE' && c.entityId === r.caseId)).map(caseText),
    ];
    const orderItems = [];
    for (const { oi, si: siId, r } of overdueSis) {
      let x = orderItems.find((y) => y.entityId === oi);
      if (!x) orderItems.push(x = { entityId: oi, entityType: 'ORDER_ITEM', serviceItems: [] });
      x.serviceItems.push({ entityId: siId, entityType: 'SERVICE_ITEM', attributeExtensions: { refundWithinQuotedTimelineInd: false, committedByDate: r.committedBy } });
    }
    const v = groups.length + 1;
    const snapRecords = records(last, { all: true });
    const docChecks = (o.documentChecks || []).map((d, i) => ({ entityId: `DC${i + 1}`, entityType: 'DOCUMENT_CHECK', checkedAt: d.checkedAt || null, itinerary: d.itinerary || null, countries: d.checkedCountries || [], result: d.result || null }));
    const views = (o.channelReads || []).map((r, i) => ({ entityId: `CV${i + 1}`, entityType: 'CHANNEL_VIEW', channel: r.channel || null, readAt: r.readAt || null, viewedOrderVersion: r.orderVersion ?? null, source: r.source || null, seatAssignments: (r.seatAssignments || []).map((x) => ({ individualId: paxNo.get(x.paxRef) ?? null, segmentProductId: segProd.get(x.segmentRef) ?? null, seat: x.seat ?? null })) }));
    versions.push({ orderVersionNumber: v, changeOperation: [{ changeTypeCode: 'MODIFY', new: { order: {
      orderVersionNumber: v, lastModifiedInfo: { entityType: 'AUDIT_INFO', dateTime: at },
      ...(orderItems.length ? { orderItems } : {}),
      ...snapRecords,
      ...(docChecks.length ? { documentChecks: docChecks } : {}),
      ...(views.length ? { channelViews: views } : {}),
      ...(o.processingState && o.processingState !== 'IDLE' || o.lock ? { attributeExtensions: { processingState: o.processingState || null, ...(o.lock ? { lock: { lockedBy: o.lock.lockedBy || null, lockedAt: o.lock.lockedAt || null } } : {}) } } : {}),
      orderNotes: [note('RETRIEVAL_SNAPSHOT', `Order as retrieved at ${at}${facts.length ? `. Past due: ${facts.join('; ')}` : ''}. State: ${state.join('. ')}.`, at, 'converter')],
    } } }] });
  }

  const history = {
    orderId: o.orderId,
    changeGroup: [{ changeOperationGroup: versions }],
    conversion: { from: 'flat change log', converterVersion: CONVERTER_VERSION, changeGroups: groups.length, versions: versions.length, note: 'Converted mechanically; changes the scorer has no rule for are kept as order notes.' },
  };
  const problem = orderFormatProblem(history);
  if (problem) throw new Error(`conversion produced an unreadable history: ${problem}`);
  return JSON.parse(JSON.stringify(history)); // plain JSON, exactly as it will be saved
}

/** Converts every flat change-log order in a golden set (other cases are kept as they are). */
export function convertGoldenSet(doc) {
  const out = clone(doc);
  const cases = Array.isArray(out) ? out : out.cases || [];
  let converted = 0;
  const failed = [];
  for (const c of cases) {
    const key = c?.order ? 'order' : c?.history ? 'history' : null;
    if (!key || !isChangeLog(c[key])) continue;
    try { c[key] = convertChangeLog(c[key]); converted++; } catch (e) { failed.push(`${c.caseId || c[key]?.orderId}: ${e.message}`); }
  }
  if (!Array.isArray(out) && converted) out.description = `${out.description ? `${out.description} ` : ''}(Orders converted from a flat change log to versioned order histories.)`.trim();
  return { doc: out, converted, failed };
}
