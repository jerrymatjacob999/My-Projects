// Turns a raw order history (versioned change operations) into a normalised, evidence-backed
// event timeline. Deterministic: the same input always gives the same events. Both the frontier
// model and the offline engine score these events, so every score is anchored to real fields.

import { getVersions, mergeInto, clone, evPath, minutesBetween, fmtDuration, money, resolvePath } from './util.js';

export const EVENT_TYPES = {
  BOOKING_CREATED: { label: 'Booking created', category: 'lifecycle' },
  ANCILLARIES_AT_BOOKING: { label: 'Ancillaries booked with the order', category: 'commercial' },
  ANCILLARY_ADDED: { label: 'Ancillary purchased after booking', category: 'commercial' },
  ANCILLARY_TRANSFERRED: { label: 'Ancillary transferred to new flight', category: 'recovery' },
  ANCILLARY_FAILED: { label: 'Ancillary not delivered', category: 'disruption' },
  FLIGHT_DELAY: { label: 'Flight delay', category: 'disruption' },
  SCHEDULE_CHANGE: { label: 'Schedule change', category: 'disruption' },
  FLIGHT_CANCELLED: { label: 'Flight cancelled by carrier', category: 'disruption' },
  MISSED_CONNECTION: { label: 'Missed connection', category: 'disruption' },
  SEGMENT_CANCELLED: { label: 'Flight segment cancelled', category: 'disruption' },
  DISRUPTION_WAIVER: { label: 'Disruption waiver issued', category: 'recovery' },
  REBOOKED: { label: 'Rebooked onto another flight', category: 'recovery' },
  FEE_WAIVED: { label: 'Fee waived', category: 'recovery' },
  GOODWILL_VOUCHER: { label: 'Goodwill voucher issued', category: 'recovery' },
  MEAL_VOUCHER: { label: 'Meal voucher issued', category: 'recovery' },
  COMPENSATION: { label: 'Compensation issued', category: 'recovery' },
  ORDER_CANCELLED: { label: 'Order cancelled', category: 'lifecycle' },
  REFUND: { label: 'Refund processed', category: 'recovery' },
  REFUND_OVERDUE: { label: 'Refund overdue', category: 'disruption' },
  CHANGE_FEE_CHARGED: { label: 'Change fee or fare difference charged', category: 'commercial' },
  CARE_PROVIDED: { label: 'Hotel and meals provided', category: 'recovery' },
  CARE_MISSING: { label: 'No hotel or meals while stranded', category: 'disruption' },
  PAYMENT_DUE: { label: 'Additional payment due', category: 'commercial' },
  CONTACT_UPDATED: { label: 'Contact details updated', category: 'admin' },
  PASSENGER_UPDATED: { label: 'Passenger details updated', category: 'admin' },
  CUSTOMER_CONTACT: { label: 'Customer contacted the airline', category: 'customer_effort' },
  JOURNEY_COMPLETED: { label: 'Journey completed', category: 'lifecycle' },
  SEGMENT_FLOWN: { label: 'Flight segment flown', category: 'lifecycle' },
  ANCILLARIES_FULFILLED: { label: 'Ancillaries fulfilled', category: 'service' },
  CASE_CLOSED: { label: 'Case closed', category: 'admin' },
  NOTE: { label: 'Order note added', category: 'admin' },
  // order operations and integrity: read from the order's operational records (payments, tickets,
  // boarding, partner messages, notifications, servicing cases, exceptions, transactions, …)
  PAYMENT_FAILED: { label: 'Payment failed', category: 'commercial' },
  DUPLICATE_CHARGE: { label: 'Charged twice', category: 'commercial' },
  DENIED_BOARDING: { label: 'Denied boarding', category: 'disruption' },
  CABIN_DOWNGRADE: { label: 'Downgraded to a lower cabin', category: 'disruption' },
  EQUIPMENT_CHANGE: { label: 'Aircraft or operating carrier changed', category: 'disruption' },
  FARE_CONDITIONS_WORSENED: { label: 'Fare conditions worsened', category: 'commercial' },
  NO_ALTERNATIVE_OFFERED: { label: 'No alternative offered after cancellation', category: 'disruption' },
  TICKET_NOT_REISSUED: { label: 'Ticket not reissued for the new flight', category: 'integrity' },
  TRANSACTION_STUCK: { label: 'Order change left half done', category: 'integrity' },
  PARTNER_UNRESOLVED: { label: 'Partner carrier message unresolved', category: 'integrity' },
  ORPHANED_SERVICE: { label: 'Service not attached to a flight on this order', category: 'integrity' },
  CASE_UNWORKED: { label: 'Work item left unassigned', category: 'integrity' },
  COMMITMENT_MISSED: { label: 'Promise to the customer missed', category: 'customer_effort' },
  NOTIFICATION_FAILED: { label: 'Customer not reached', category: 'customer_effort' },
  INFORMATION_INCONSISTENT: { label: 'Channels showed different information', category: 'customer_effort' },
  COMPENSATION_UNASSESSED: { label: 'Compensation owed but not assessed', category: 'disruption' },
  SERVICE_UNFULFILLABLE: { label: 'Service sold but not delivered', category: 'integrity' },
  COMPENSATION_DUPLICATE: { label: 'Compensation paid twice', category: 'integrity' },
  DOCUMENT_CHECK_OUTDATED: { label: 'Travel documents not rechecked for the new route', category: 'integrity' },
  OTHER_CHANGE: { label: 'Other order change', category: 'admin' },
};

const DISRUPTIVE = new Set(['FLIGHT_DELAY', 'SCHEDULE_CHANGE', 'FLIGHT_CANCELLED', 'MISSED_CONNECTION', 'SEGMENT_CANCELLED', 'ANCILLARY_FAILED', 'DISRUPTION_WAIVER', 'CARE_MISSING', 'REFUND_OVERDUE', 'DENIED_BOARDING', 'CABIN_DOWNGRADE']);
// operational record lists on the order (entity arrays merged by entityId)
const RECORD_LISTS = ['paymentFunctions', 'tickets', 'boardingStatuses', 'partnerMessages', 'notifications', 'servicingCases', 'exceptions', 'transactions', 'documentChecks', 'channelViews', 'connections'];

// ---------- order helpers ----------
const products = (o) => o?.products || [];
const productById = (o, id) => products(o).find((p) => p.entityId === id);
const isFlightSegment = (p) => p?.productType === 'FLIGHT' && p?.productSubType === 'SEGMENT';
const isAncillary = (p) => p?.productCategory === 'ANCILLARY';
// A booked extra or special service request that belongs to one flight segment.
const isBookedService = (p) => isAncillary(p) || p?.productCategory === 'SSR';
const parentSegmentId = (p) => (p?.productRelationships || []).find((r) => r.relationshipType === 'PARENT')?.productRefIds?.[0];
const serviceLabel = (p) => (p?.productSubType || p?.productType || 'service').toLowerCase().replace(/_/g, ' ');

function flightLabel(p) {
  const mc = p?.productAttributes?.productSpecificAttributes?.marketingCarrierInfo;
  const cs = p?.productAttributes?.categorySpecificAttributes;
  const num = mc ? `${mc.carrierCode || ''}${mc.marketingCarrierNumberText || ''}` : `segment #${p?.entityId}`;
  const route = cs?.dep?.locationCode && cs?.arrival?.locationCode ? ` ${cs.dep.locationCode}-${cs.arrival.locationCode}` : '';
  return `${num}${route}`;
}
const words = (s) => String(s ?? '').toLowerCase().replace(/_/g, ' ');
const flightNumber = (p) => p?.productAttributes?.productSpecificAttributes?.marketingCarrierInfo?.marketingCarrierNumberText;
const depTime = (p) => p?.productAttributes?.categorySpecificAttributes?.dep?.scheduledDateTime;
const arrTime = (p) => p?.productAttributes?.categorySpecificAttributes?.arrival?.scheduledDateTime;
const daysBetween = (a, b) => (a && b ? Math.round(minutesBetween(a, b) / 1440) : null);

// local date and hour as written in the timestamp (its own UTC offset), for overnight and unsociable times
// Production orders write times in UTC with the airport's offset in a separate timeZone ("GMT+05:30");
// shift such a time to that offset so its date and hour are local (same instant).
function localTime(iso, tz) {
  const m = /GMT([+-])(\d{1,2}):?(\d{2})?/.exec(tz || '');
  if (!iso || !m || !/(Z|[+-]00:?00)$/.test(iso)) return iso;
  const sign = m[1] === '-' ? -1 : 1;
  const off = sign * (Number(m[2]) * 60 + Number(m[3] || 0));
  const hh = String(m[2]).padStart(2, '0'), mm = m[3] || '00';
  return new Date(Date.parse(iso) + off * 60000).toISOString().slice(0, 19) + `${m[1]}${hh}:${mm}`;
}
const depLocal = (p) => localTime(depTime(p), p?.productAttributes?.categorySpecificAttributes?.dep?.timeZone);
const localParts = (t) => { const m = String(t || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/); return m ? { date: m[1], hour: Number(m[2]) } : null; };
/** The wait for the new flight runs through the night: it leaves on a later local day, 6+ hours after the original. */
function overnightWait(oldDep, newDep) {
  const a = localParts(oldDep), b = localParts(newDep);
  return !!(a && b && b.date > a.date && minutesBetween(oldDep, newDep) >= 6 * 60);
}
const unsociableHour = (t) => { const p = localParts(t); return !!p && (p.hour < 6 || p.hour >= 23); };
// how much a booked service matters when it is lost: special assistance, then dietary meals, then paid extras
const ASSISTANCE = /^(WCH[RSCP]|MAAS|BLND|DEAF|DPNA|MEDA|UMNR|STCR|OXYG|POXY|SPECIAL_ASSISTANCE|WHEELCHAIR)$/;
function serviceKind(p, si) {
  const code = String(p?.productSubType || '');
  const stc = String(p?.productAttributes?.categorySpecificAttributes?.serviceTypeCode || '');
  if (ASSISTANCE.test(code) || ASSISTANCE.test(stc) || /ASSIST|WHEELCHAIR/.test(code)) return 'assistance';
  if (p?.productCategory === 'SSR' && (/ML$/.test(code) || /ML$/.test(stc) || /MEAL/.test(code))) return 'meal';
  const ent = p?.attributeExtensions?.entitlementSource;
  if (ent === 'PAID' || (si?.price?.amount || 0) > 0) return 'paid';
  if (ent === 'FARE' || ent === 'LOYALTY' || ent === 'INCLUDED') return 'included';
  return 'standard';
}
const KIND_RANK = { assistance: 4, meal: 3, paid: 2, standard: 1, included: 0 };
const worstKind = (kinds) => kinds.reduce((w, k) => (KIND_RANK[k] > KIND_RANK[w] ? k : w), kinds[0] || 'standard');

function paxName(o, id) {
  const i = (o?.individuals || []).find((x) => x.entityId === id);
  return i ? `${i.givenName || ''} ${i.surname || ''}`.trim() : `passenger #${id}`;
}

function relIds(si, type) {
  return (si?.relationships || []).filter((r) => r.entityRefType === type).flatMap((r) => r.entityRefIds || []);
}

/** Iterate service items of an order (or patch): yields { oi, si } */
function* serviceItems(o) {
  for (const oi of o?.orderItems || []) for (const si of oi?.serviceItems || []) yield { oi, si };
}

function findServiceItem(o, oiId, siId) {
  const oi = (o?.orderItems || []).find((x) => x.entityId === oiId);
  return oi ? (oi.serviceItems || []).find((x) => x.entityId === siId) : undefined;
}

function noteText(notes) {
  return (notes || []).map((n) => n.noteContent || '').join(' ');
}

// ---------- main ----------
export function extractTimeline(history) {
  const versions = getVersions(history);
  const state = {};
  const out = [];
  const snapshots = {};
  // cancelled: flight products the carrier cancelled (id -> {version, dep, arr}); reportedLost: service items
  // already reported as not carried over, so a later version does not report them again.
  const ctx = { disruptionSeen: false, callCount: 0, firstDisruptionAt: null, cancelled: new Map(), reportedLost: new Set(), siSeen: new Map(), seen: new Map(), ticketed: false, checkedIn: new Set() };

  for (const group of versions) {
    const v = group.orderVersionNumber;
    for (const op of group.changeOperation || []) {
      const patch = op?.new?.order || {};
      const before = clone(state);
      const ts = patch?.lastModifiedInfo?.dateTime || patch?.createdInfo?.dateTime || null;
      const notes = patch.orderNotes || [];
      ctx.oldPatch = op?.old?.order || {};
      const events = op.changeTypeCode === 'CREATE' ? createEvents(v, patch) : modifyEvents(v, patch, before, ctx, notes);
      events.push(...recordEvents(v, patch, before, ctx), ...flagEvents(v, patch, before, ctx, events, notes));
      mergeInto(state, patch);
      postProcess(v, patch, before, state, events, ctx, notes);
      for (const { oi, si } of serviceItems(patch)) ctx.siSeen.set(`${oi.entityId}/${si.entityId}`, v);
      for (const list of RECORD_LISTS) for (const r of patch[list] || []) ctx.seen.set(`${list}/${r.entityId}`, v);
      if (patch.attributeExtensions && ('processingState' in patch.attributeExtensions || 'lock' in patch.attributeExtensions)) ctx.seen.set('orderState', v);

      for (const e of events) {
        e.version = v;
        e.timestamp = e.timestamp || ts;
        e.changeType = op.changeTypeCode;
        e.category = EVENT_TYPES[e.type]?.category || 'admin';
        e.title = e.title || EVENT_TYPES[e.type]?.label || e.type;
        if (DISRUPTIVE.has(e.type) && e.type !== 'DISRUPTION_WAIVER') {
          ctx.disruptionSeen = true;
          ctx.firstDisruptionAt = ctx.firstDisruptionAt || ts;
        }
        if (e.type === 'DISRUPTION_WAIVER') ctx.waiverSeen = true;
        e.context = { disruptionBefore: !!e.context?.disruptionBefore, ...(e.context || {}) };
      }
      out.push(...events);
    }
    snapshots[v] = clone(state);
  }
  // a rebooking is judged with the cancellation it answers: how much notice, and whether care was given
  const careGiven = out.some((e) => e.type === 'CARE_PROVIDED');
  for (const e of out.filter((x) => x.type === 'REBOOKED' && x.facts?.afterCancellation)) {
    const cancel = out.filter((x) => x.type === 'FLIGHT_CANCELLED' && x.version <= e.version).pop();
    Object.assign(e.facts, { cancelNoticeHours: cancel?.facts?.noticeHours ?? null, careProvided: careGiven });
  }
  const lastV = versions.length ? versions[versions.length - 1].orderVersionNumber : 1;
  // the latest version whose change actually carries a field, for evidence read off the final state
  ctx.whereIs = (rel) => {
    for (let i = versions.length - 1; i >= 0; i--) { const vv = versions[i].orderVersionNumber; if (resolvePath(history, evPath(vv, 'new', rel)).ok) return vv; }
    return lastV;
  };
  const lastChange = versions.length ? versions[versions.length - 1].changeOperation?.[0]?.new?.order?.lastModifiedInfo?.dateTime : null;
  // when the order was looked at: its retrievedAt if it has one (and it is not before the last change)
  const retrievedAt = history.retrievedAt && (!lastChange || minutesBetween(lastChange, history.retrievedAt) >= 0) ? history.retrievedAt : lastChange;
  for (const e of retrievalChecks(state, out, ctx, lastV, retrievedAt)) {
    if (out.some((x) => x.type === e.type)) continue; // already reported when it happened
    e.version = e.version ?? lastV;
    e.timestamp = e.timestamp || retrievedAt;
    e.changeType = 'RETRIEVAL';
    e.category = EVENT_TYPES[e.type]?.category || 'admin';
    e.title = e.title || EVENT_TYPES[e.type]?.label || e.type;
    e.context = { disruptionBefore: ctx.disruptionSeen };
    out.push(e);
  }
  out.forEach((e, i) => { e.id = `v${e.version}-e${i + 1}`; });
  return { orderId: history.orderId || state.orderId, events: out, finalState: state, snapshots, profile: profileOf(state, versions) };
}

function profileOf(state, versions) {
  const segs = products(state).filter(isFlightSegment);
  const journeys = products(state).filter((p) => p.productSubType === 'JOURNEY');
  return {
    orderId: state.orderId,
    passengers: (state.individuals || []).map((i) => `${i.titleName ? i.titleName + ' ' : ''}${i.givenName} ${i.surname}`),
    journeys: journeys.map((j) => `${j.productAttributes?.categorySpecificAttributes?.originCode}-${j.productAttributes?.categorySpecificAttributes?.destCode}`),
    flights: segs.map(flightLabel),
    createdAt: state.createdInfo?.dateTime,
    versionCount: versions.length,
    channel: state.createdInfo?.channelCode,
  };
}

function createEvents(v, o) {
  const events = [];
  const segs = products(o).filter(isFlightSegment);
  const pax = o.individuals || [];
  const paid = (o.orderBalances || []).reduce((s, b) => s + (b.totalPaid || 0), 0);
  const owed = (o.orderBalances || []).reduce((s, b) => s + (b.totalOwed || 0), 0);
  const cur = o.orderBalances?.[0]?.owedCurrency || '';
  events.push({
    type: 'BOOKING_CREATED',
    description: `Order ${o.orderId} created for ${pax.length} passenger(s) (${pax.map((p) => `${p.givenName} ${p.surname}`).join(', ')}) on ${segs.map(flightLabel).join(', ')}. Total owed ${cur} ${owed.toFixed(2)}.`,
    facts: { passengers: pax.length, flights: segs.map(flightLabel), totalOwed: owed, totalPaid: paid, currency: cur, channel: o.createdInfo?.channelCode },
    evidence: [
      { path: evPath(v, 'new', 'createdInfo.dateTime'), value: o.createdInfo?.dateTime, label: 'Created at' },
      ...segs.map((s) => ({ path: evPath(v, 'new', `products[#${s.entityId}].productAttributes.productSpecificAttributes.flightSegmentID`), value: s.productAttributes?.productSpecificAttributes?.flightSegmentID, label: flightLabel(s) })),
    ],
  });

  const anc = [];
  for (const { oi, si } of serviceItems(o)) {
    const pid = relIds(si, 'PRODUCT')[0];
    const p = productById(o, pid);
    if (!isAncillary(p)) continue;
    anc.push({ oi, si, p });
  }
  if (anc.length) {
    events.push({
      type: 'ANCILLARIES_AT_BOOKING',
      description: `${anc.length} ancillary service(s) booked with the original reservation: ${anc.map(({ si, p }) => `${p.productSubType.toLowerCase().replace(/_/g, ' ')} for ${paxName(o, relIds(si, 'INDIVIDUAL')[0])}${si.price ? ` (${money(si.price)})` : ''}`).join('; ')}.`,
      facts: { count: anc.length, items: anc.map(({ si, p }) => ({ type: p.productType, subType: p.productSubType, passenger: paxName(o, relIds(si, 'INDIVIDUAL')[0]), price: si.price?.amount ?? null })) },
      evidence: anc.map(({ oi, si, p }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].relationships`), value: `PRODUCT ${p.entityId} (${p.productSubType})`, label: p.productSubType })),
    });
  }
  const outstanding = (o.orderBalances || []).reduce((s, b) => s + (b.outstandingBalanceAmount || 0), 0);
  if (outstanding > 0) {
    events.push({ type: 'PAYMENT_DUE', description: `Outstanding balance of ${cur} ${outstanding.toFixed(2)} at booking.`, facts: { outstanding }, evidence: [{ path: evPath(v, 'new', 'orderBalances[0].outstandingBalanceAmount'), value: outstanding }] });
  }
  return events;
}

function modifyEvents(v, patch, before, ctx, notes) {
  const events = [];
  const nt = noteText(notes);
  const noteEv = notes.filter((n) => n.noteType !== 'CUSTOMER_CALL').map((n) => ({ path: evPath(v, 'new', `orderNotes[#${n.entityId}].noteContent`), value: n.noteContent, label: `${n.noteType} note` }));
  const attachNotes = (e) => { e.evidence = [...(e.evidence || []), ...noteEv]; return e; };
  const handledProducts = new Set();

  // ---- changes to existing products (disruptions, rebooking) ----
  for (const p of products(patch)) {
    const prev = productById(before, p.entityId);
    if (!prev) continue;
    const ext = p.attributeExtensions || {};
    const base = `products[#${p.entityId}]`;
    if (ext.delayInd || ext.scheduleChangeInd) {
      const mins = ext.delayMinutes ?? ext.timeChangeMinutes ?? (depTime(p) && depTime(prev) ? minutesBetween(depTime(prev), depTime(p)) : null);
      const dep = depTime(prev);
      const leadMin = dep && patch.lastModifiedInfo?.dateTime ? minutesBetween(patch.lastModifiedInfo.dateTime, dep) : null;
      const type = ext.delayInd ? 'FLIGHT_DELAY' : 'SCHEDULE_CHANGE';
      events.push(attachNotes({
        type,
        description: `${flightLabel(prev)} ${type === 'FLIGHT_DELAY' ? 'delayed' : 'retimed'} by ${mins != null ? fmtDuration(mins) : 'an unknown amount'}${ext.delayReasonCode || ext.changeReasonCode ? ` (${(ext.delayReasonCode || ext.changeReasonCode).toLowerCase().replace(/_/g, ' ')})` : ''}${ext.exceedsPolicyThresholdInd ? `, exceeding the ${fmtDuration(ext.policyThresholdMinutes || 0)} policy threshold` : ''}.${leadMin != null ? ` Customer informed ${fmtDuration(leadMin)} before the original departure.` : ''}`,
        facts: { flight: flightLabel(prev), delayMinutes: mins, reason: ext.delayReasonCode || ext.changeReasonCode || null, exceedsPolicyThreshold: !!ext.exceedsPolicyThresholdInd, policyThresholdMinutes: ext.policyThresholdMinutes ?? null, noticeMinutes: leadMin, oldDeparture: dep, newDeparture: depTime(p) },
        evidence: [
          { path: evPath(v, 'new', `${base}.attributeExtensions.${ext.delayInd ? 'delayMinutes' : 'delayMinutes'}`), value: ext.delayMinutes, label: 'Delay minutes' },
          ...(ext.exceedsPolicyThresholdInd !== undefined ? [{ path: evPath(v, 'new', `${base}.attributeExtensions.exceedsPolicyThresholdInd`), value: ext.exceedsPolicyThresholdInd, label: 'Exceeds threshold' }] : []),
          // cite the old departure only where this version's "old" side records it
          { path: evPath(v, 'old', `${base}.productAttributes.categorySpecificAttributes.dep.scheduledDateTime`), value: depTime(productById(ctx.oldPatch, p.entityId)), label: 'Old departure' },
          { path: evPath(v, 'new', `${base}.productAttributes.categorySpecificAttributes.dep.scheduledDateTime`), value: depTime(p), label: 'New departure' },
        ].filter((x) => x.value !== undefined),
      }));
      handledProducts.add(p.entityId);
      continue;
    }
    if (ext.cancelledInd || ext.cancellationInd || ext.flightStatus === 'CANCELLED' || p.status === 'CANCELLED') {
      const dep = depTime(prev);
      const ts = patch.lastModifiedInfo?.dateTime;
      const noticeHours = typeof ext.cancellationNoticeHours === 'number' ? ext.cancellationNoticeHours : dep && ts ? Math.round(minutesBetween(ts, dep) / 60) : null;
      ctx.cancelled.set(p.entityId, { version: v, dep, depLocal: depLocal(prev), arr: arrTime(prev) });
      (ctx.cancelPatch = ctx.cancelPatch || new Map()).set(p.entityId, patch);
      events.push(attachNotes({
        type: 'FLIGHT_CANCELLED',
        description: `${flightLabel(prev)} was cancelled by the carrier${ext.cancellationReasonCode ? ` (${ext.cancellationReasonCode.toLowerCase().replace(/_/g, ' ')})` : ''}${noticeHours != null ? `, ${fmtDuration(noticeHours * 60)} before departure` : ''}.`,
        facts: { flight: flightLabel(prev), reason: ext.cancellationReasonCode || null, noticeHours, dutyOfCareRequired: ext.dutyOfCareRequiredInd ?? null, dutyOfCareProvided: ext.dutyOfCareProvidedInd ?? null },
        evidence: [
          { path: evPath(v, 'new', `${base}.attributeExtensions`), value: JSON.stringify(ext) },
          ...(typeof ext.cancellationNoticeHours === 'number' ? [{ path: evPath(v, 'new', `${base}.attributeExtensions.cancellationNoticeHours`), value: ext.cancellationNoticeHours, label: 'Notice (hours)' }] : []),
        ],
      }));
      if (ext.dutyOfCareRequiredInd === true) {
        const given = ext.dutyOfCareProvidedInd === true;
        events.push(attachNotes({
          type: given ? 'CARE_PROVIDED' : 'CARE_MISSING',
          description: given ? `Hotel, meals and transfers provided under duty of care after ${flightLabel(prev)} was cancelled.` : `Duty of care was owed after ${flightLabel(prev)} was cancelled, but no hotel${ext.mealVoucherIssuedInd === false ? ' or meal vouchers were' : ' was'} provided.`,
          facts: { flight: flightLabel(prev), hotel: ext.hotelVoucherIssuedInd ?? null, meals: ext.mealVoucherIssuedInd ?? null },
          evidence: [{ path: evPath(v, 'new', `${base}.attributeExtensions.dutyOfCareProvidedInd`), value: ext.dutyOfCareProvidedInd ?? false, label: 'Duty of care provided' }],
        }));
      }
      handledProducts.add(p.entityId);
      continue;
    }
    if (ext.disruptionWaiverInd) {
      events.push(attachNotes({
        type: 'DISRUPTION_WAIVER',
        description: `Disruption waiver ${ext.waiverReferenceCode || ''} applied to ${flightLabel(prev)} (${(ext.waiverReasonCode || 'disruption').toLowerCase().replace(/_/g, ' ')}), valid ${ext.waiverValidFrom || '?'} to ${ext.waiverValidTo || '?'}.`,
        facts: { flight: flightLabel(prev), waiverReference: ext.waiverReferenceCode, reason: ext.waiverReasonCode, validFrom: ext.waiverValidFrom, validTo: ext.waiverValidTo },
        evidence: [{ path: evPath(v, 'new', `${base}.attributeExtensions.waiverReferenceCode`), value: ext.waiverReferenceCode, label: 'Waiver reference' }, { path: evPath(v, 'new', `${base}.attributeExtensions.waiverReasonCode`), value: ext.waiverReasonCode, label: 'Reason' }],
      }));
      handledProducts.add(p.entityId);
      continue;
    }
    const px = prev.attributeExtensions || {};
    if ((ext.equipmentChangeInd && !px.equipmentChangeInd) || (ext.operatingCarrierChangeInd && !px.operatingCarrierChangeInd)) {
      events.push(attachNotes({
        type: 'EQUIPMENT_CHANGE',
        description: `${flightLabel(prev)}: ${[ext.equipmentChangeInd ? `aircraft changed${ext.previousAircraftCode ? ` from ${ext.previousAircraftCode}` : ''}${ext.aircraftCode ? ` to ${ext.aircraftCode}` : ''}` : '', ext.operatingCarrierChangeInd ? `now operated by ${ext.operatingCarrier || 'another carrier'}${ext.previousOperatingCarrier ? ` instead of ${ext.previousOperatingCarrier}` : ''}` : ''].filter(Boolean).join('; ')}.`,
        facts: { flight: flightLabel(prev), equipment: !!ext.equipmentChangeInd, previousAircraft: ext.previousAircraftCode ?? null, aircraft: ext.aircraftCode ?? null, carrier: !!ext.operatingCarrierChangeInd, previousCarrier: ext.previousOperatingCarrier ?? null, newCarrier: ext.operatingCarrier ?? null },
        evidence: [
          ...(ext.equipmentChangeInd ? [{ path: evPath(v, 'new', `${base}.attributeExtensions.aircraftCode`), value: ext.aircraftCode, label: 'Aircraft' }] : []),
          ...(ext.operatingCarrierChangeInd ? [{ path: evPath(v, 'new', `${base}.attributeExtensions.operatingCarrierChangeInd`), value: true, label: 'Operating carrier changed' }] : []),
        ].filter((x) => x.value !== undefined),
      }));
      handledProducts.add(p.entityId);
      continue;
    }
    const newNum = flightNumber(p);
    if (isFlightSegment(prev) && newNum && newNum !== flightNumber(prev)) {
      const nextLabel = flightLabel(mergeInto(clone(prev), p));
      events.push(attachNotes({
        type: 'REBOOKED',
        description: `Passengers moved from ${flightLabel(prev)} to ${nextLabel}${depTime(p) ? `, now departing ${depTime(p)}` : ''}.`,
        facts: { from: flightLabel(prev), to: nextLabel, newDeparture: depTime(p), voluntary: false, followsDisruption: ctx.disruptionSeen },
        evidence: [
          { path: evPath(v, 'old', `${base}.productAttributes.productSpecificAttributes.marketingCarrierInfo.marketingCarrierNumberText`), value: flightNumber(prev), label: 'Old flight number' },
          { path: evPath(v, 'new', `${base}.productAttributes.productSpecificAttributes.marketingCarrierInfo.marketingCarrierNumberText`), value: newNum, label: 'New flight number' },
        ],
      }));
      handledProducts.add(p.entityId);
      continue;
    }
    if (isFlightSegment(prev) && depTime(p) && depTime(prev) && depTime(p) !== depTime(prev)) {
      const mins = minutesBetween(depTime(prev), depTime(p));
      events.push(attachNotes({ type: 'SCHEDULE_CHANGE', description: `${flightLabel(prev)} departure moved by ${mins >= 0 ? '+' : '-'}${fmtDuration(mins)}.`, facts: { flight: flightLabel(prev), delayMinutes: mins, exceedsPolicyThreshold: null }, evidence: [{ path: evPath(v, 'new', `${base}.productAttributes.categorySpecificAttributes.dep.scheduledDateTime`), value: depTime(p), label: 'New departure' }] }));
      handledProducts.add(p.entityId);
    }
  }

  // ---- brand-new products (rebooked segments, ancillaries, compensation, fee waivers) ----
  const newProducts = products(patch).filter((p) => !productById(before, p.entityId));
  const linked = (pid) => [...serviceItems(patch)].filter(({ si }) => relIds(si, 'PRODUCT').includes(pid));
  const rebookFor = new Map(); // cancelled product id -> the REBOOKED event that replaces it
  const carried = []; // booked services recreated on the new flight from the cancelled one
  let careEvent = events.find((e) => e.type === 'CARE_PROVIDED') || null;
  const addCare = (desc, ev, facts = {}) => {
    if (careEvent) { careEvent.evidence.push(...ev); Object.assign(careEvent.facts, facts); return; }
    careEvent = attachNotes({ type: 'CARE_PROVIDED', description: desc, facts, evidence: ev });
    events.push(careEvent);
  };
  for (const p of newProducts) {
    const base = `products[#${p.entityId}]`;
    const items = linked(p.entityId);
    const paxList = items.map(({ si }) => paxName(before, relIds(si, 'INDIVIDUAL')[0]));
    const siEv = (field, label) => items.filter(({ si }) => si.attributeExtensions && si.attributeExtensions[field] !== undefined).map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].attributeExtensions.${field}`), value: typeof si.attributeExtensions[field] === 'object' ? money(si.attributeExtensions[field]) : si.attributeExtensions[field], label }));
    const desc = (p.productAttributes?.productSpecificAttributes?.descText || [])[0];

    if (isFlightSegment(p)) {
      const relIdx = (p.productRelationships || []).findIndex((r) => r.relationshipType === 'REPLACES');
      const replaces = relIdx >= 0 ? p.productRelationships[relIdx] : null;
      const old = replaces ? productById(before, replaces.productRefIds?.[0]) : replacedCancelled(p, before, ctx, rebookFor);
      const segExt = p.attributeExtensions || {};
      const cancelledOld = old && ctx.cancelled.get(old.entityId);
      if (cancelledOld) {
        // The airline re-accommodated passengers off a flight it cancelled. Several new segments
        // replacing one cancelled flight are one rebooking (a reroute), not several.
        const segEv = { path: evPath(v, 'new', `${base}.productAttributes.productSpecificAttributes.flightSegmentID`), value: p.productAttributes?.productSpecificAttributes?.flightSegmentID, label: 'New segment' };
        const existing = rebookFor.get(old.entityId);
        if (existing) {
          const f = existing.facts;
          f.segments.push(flightLabel(p));
          f.rerouted = true;
          if (arrTime(p) && cancelledOld.arr) f.arrivalDelayMinutes = Math.max(f.arrivalDelayMinutes ?? -Infinity, minutesBetween(cancelledOld.arr, arrTime(p)));
          f.overnight = f.overnight || !!segExt.overnightRebookInd || (!f.customerChose && overnightWait(cancelledOld.depLocal || cancelledOld.dep, depLocal(p)));
          f.unsociable = f.unsociable || !!segExt.unsociableHourInd || (!f.customerChose && unsociableHour(depLocal(p)));
          existing.description = `${existing.facts.passengersText} rerouted from cancelled ${f.from} via ${f.segments.join(' + ')}${f.arrivalDelayMinutes != null ? `, arriving ${fmtDuration(f.arrivalDelayMinutes)} later than planned` : ''}.`;
          if (segEv.value !== undefined) existing.evidence.push(segEv);
          continue;
        }
        const arrivalDelayMinutes = arrTime(p) && cancelledOld.arr ? minutesBetween(cancelledOld.arr, arrTime(p)) : null;
        const passengersText = paxList.length ? paxList.join(' & ') : 'Passengers';
        // a new date the customer picked is not a wait the airline imposed
        const customerChose = /customer('s)? request|at the customer|\b(customers?|passengers?) (had )?(requested|asked|chose|prefers?|would prefer)\b/i.test(nt);
        const overnight = !customerChose && (!!segExt.overnightRebookInd || overnightWait(depLocal(old), depLocal(p)));
        const unsociable = !customerChose && (!!segExt.unsociableHourInd || unsociableHour(depLocal(p)));
        const sameUpdate = cancelledOld.version === v;
        const e = attachNotes({
          type: 'REBOOKED',
          description: `${passengersText} moved by the airline from cancelled ${flightLabel(old)} to ${flightLabel(p)} departing ${depTime(p)}${arrivalDelayMinutes != null ? `, arriving ${fmtDuration(arrivalDelayMinutes)} later than planned` : ''}${sameUpdate ? ', in the same update as the cancellation' : ''}.`,
          facts: {
            from: flightLabel(old), to: flightLabel(p), segments: [flightLabel(p)], newDeparture: depTime(p), oldDeparture: depTime(old),
            voluntary: false, underWaiver: !!ctx.waiverSeen, followsDisruption: true, afterCancellation: true, sameUpdate,
            rerouted: !!segExt.involuntaryRerouteInd, arrivalDelayMinutes, overnight, unsociable, customerChose, passengersText,
          },
          evidence: [
            segEv,
            relIdx >= 0
              ? { path: evPath(v, 'new', `${base}.productRelationships[${relIdx}].relationshipType`), value: 'REPLACES', label: `Replaces product ${old.entityId}` }
              : { path: evPath(cancelledOld.version, 'new', `products[#${old.entityId}].attributeExtensions`), value: JSON.stringify(productById(ctx.cancelPatch?.get(old.entityId) || {}, old.entityId)?.attributeExtensions ?? null), label: `Cancelled flight on the same journey (product ${old.entityId})` },
            ...(segExt.overnightRebookInd !== undefined ? [{ path: evPath(v, 'new', `${base}.attributeExtensions.overnightRebookInd`), value: segExt.overnightRebookInd, label: 'Overnight rebooking' }] : []),
            ...(segExt.unsociableHourInd !== undefined ? [{ path: evPath(v, 'new', `${base}.attributeExtensions.unsociableHourInd`), value: segExt.unsociableHourInd, label: 'Unsociable hour' }] : []),
            ...((overnight && segExt.overnightRebookInd === undefined) || (unsociable && segExt.unsociableHourInd === undefined) ? [{ path: evPath(v, 'new', `${base}.productAttributes.categorySpecificAttributes.dep.scheduledDateTime`), value: depTime(p), label: 'New departure (local time)' }] : []),
          ].filter((x) => x.value !== undefined),
        });
        events.push(e);
        rebookFor.set(old.entityId, e);
        if (segExt.hotelOfferedInd === true) {
          addCare(`Hotel accommodation offered with the rebooking onto ${flightLabel(p)}.`, [{ path: evPath(v, 'new', `${base}.attributeExtensions.hotelOfferedInd`), value: true, label: 'Hotel offered' }], { hotel: true });
        } else if (segExt.hotelOfferedInd === false && segExt.overnightRebookInd && !events.some((x) => x.type === 'CARE_MISSING')) {
          events.push(attachNotes({ type: 'CARE_MISSING', description: `Passengers rebooked overnight onto ${flightLabel(p)} with no hotel offered.`, facts: { flight: flightLabel(p), hotel: false }, evidence: [{ path: evPath(v, 'new', `${base}.attributeExtensions.hotelOfferedInd`), value: false, label: 'Hotel offered' }] }));
        }
        continue;
      }
      // "special service requests" in an airline note is not the customer asking for the change.
      const voluntary = /\b(customers?|passengers?|travell?ers?|both|all)( \w+)? (had )?(requested|asked|wanted|chose)\b|at the customer|customer('s)? request|\bciting\b/i.test(nt) && !/missed|cancel+ed by/i.test(nt);
      events.push(attachNotes({
        type: 'REBOOKED',
        description: `${paxList.length ? paxList.join(' & ') : 'Passengers'} moved ${old ? `from ${flightLabel(old)} ` : ''}to ${flightLabel(p)} departing ${depTime(p)}${voluntary ? ' at the customer’s request' : ''}.`,
        facts: { from: old ? flightLabel(old) : null, to: flightLabel(p), newDeparture: depTime(p), oldDeparture: old ? depTime(old) : null, voluntary, underWaiver: !!ctx.waiverSeen, followsDisruption: ctx.disruptionSeen },
        evidence: [
          { path: evPath(v, 'new', `${base}.productAttributes.productSpecificAttributes.flightSegmentID`), value: p.productAttributes?.productSpecificAttributes?.flightSegmentID, label: 'New segment' },
          ...(replaces ? [{ path: evPath(v, 'new', `${base}.productRelationships[${relIdx}].relationshipType`), value: 'REPLACES', label: `Replaces product ${replaces.productRefIds?.[0]}` }] : []),
        ].filter((x) => x.value !== undefined),
      }));
      continue;
    }
    const carriedItems = items.filter(({ si }) => si.attributeExtensions?.carriedOverFromServiceItemId != null);
    if (isBookedService(p) && carriedItems.length) {
      for (const { oi, si } of carriedItems) carried.push({ oi, si, prod: p });
      continue;
    }
    if (p.productCategory === 'DUTY_OF_CARE' || /HOTEL/.test(p.productSubType || '')) {
      addCare(`${desc || serviceLabel(p)} issued to ${paxList.join(' & ') || 'passengers'} while they waited for the new flight.`, [{ path: evPath(v, 'new', `${base}.productSubType`), value: p.productSubType, label: 'Duty of care' }], { hotel: /HOTEL/.test(p.productSubType || '') || undefined });
      continue;
    }
    const replacing = items.filter(({ si }) => si.attributeExtensions?.replacesServiceItemId != null);
    if (isAncillary(p) && replacing.length) {
      const rx = replacing[0].si.attributeExtensions;
      const how = rx.autoReassignedInd ? 'automatically' : rx.reassignedAfterEquipmentChangeInd ? 'by hand after the aircraft change' : 'by the airline';
      events.push(attachNotes({
        type: 'ANCILLARY_ADDED',
        title: 'Replacement seat assigned',
        description: `${desc || p.productSubType} assigned ${how} to ${paxList.join(' & ') || 'a passenger'} in place of an earlier seat${rx.originalPricePaid ? `, keeping the ${money(rx.originalPricePaid)} paid` : ''}.`,
        facts: { subType: p.productSubType, passengers: paxList, price: replacing[0].si.price?.amount ?? null, replacement: true, automatic: !!rx.autoReassignedInd, originalPricePaid: rx.originalPricePaid?.amount ?? null },
        evidence: replacing.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].attributeExtensions.replacesServiceItemId`), value: si.attributeExtensions.replacesServiceItemId, label: 'Replaces service item' })),
      }));
      continue;
    }
    if (isAncillary(p)) {
      events.push(attachNotes({
        type: 'ANCILLARY_ADDED',
        description: `${desc || p.productSubType} purchased for ${paxList.join(' & ') || 'a passenger'}${items[0]?.si?.price ? ` (${money(items[0].si.price)})` : ''}.`,
        facts: { subType: p.productSubType, passengers: paxList, price: items[0]?.si?.price?.amount ?? null },
        evidence: [{ path: evPath(v, 'new', `${base}.productSubType`), value: p.productSubType, label: 'Ancillary' }, ...items.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].price.amount`), value: si.price?.amount, label: 'Price' }))].filter((x) => x.value !== undefined),
      }));
      continue;
    }
    if (p.productCategory === 'COMPENSATION') {
      const sub = p.productSubType;
      if (sub === 'CASH_REFUND' || /REFUND/.test(sub)) {
        const exts = items.map(({ si }) => si.attributeExtensions || {});
        const pending = items.some(({ si }) => ['PENDING', 'REQUESTED', 'SUBMITTED'].includes(si.serviceStatus));
        const total = exts.reduce((s, x) => s + (x.refundAmount?.amount || 0), 0);
        const cur = exts[0]?.refundAmount?.currencyCode || '';
        // processing days: recorded, else counted from the request and completion dates (calendar days)
        const days = exts[0]?.actualProcessingDays ?? daysBetween(exts[0]?.refundRequestDate, exts[0]?.refundCompletionDate);
        const quotedMax = exts[0]?.quotedTimelineMaxDays ?? null;
        const flagged = exts.some((x) => x.refundWithinQuotedTimelineInd === false) ? false : exts.some((x) => x.refundWithinQuotedTimelineInd === true) ? true : null;
        const within = pending ? null : flagged ?? (days != null && quotedMax != null ? days <= quotedMax : exts.length ? true : null);
        const hasEntitlement = exts.some((x) => x.refundEntitledAmount || x.refundShortfallAmount);
        const shortfall = exts.reduce((s, x) => s + (x.refundShortfallAmount?.amount || 0), 0);
        const entitled = exts.reduce((s, x) => s + (x.refundEntitledAmount?.amount || 0), 0);
        events.push(attachNotes({
          type: 'REFUND',
          description: pending
            ? `Refund of ${cur} ${total.toFixed(2)} submitted for ${paxList.join(' & ')}, promised within ${exts[0]?.quotedTimelineMinDays ?? '?'}-${quotedMax ?? '?'} days${exts[0]?.committedByDate ? ` (by ${exts[0].committedByDate})` : ''}; not yet paid.`
            : `Refund of ${cur} ${total.toFixed(2)} completed for ${paxList.join(' & ')} via ${(exts[0]?.refundMethod || 'n/a').toLowerCase().replace(/_/g, ' ')} in ${days ?? '?'} days (quoted ${exts[0]?.quotedTimelineMinDays ?? '?'}-${quotedMax ?? '?'})${within === false ? ', later than quoted' : within ? ', within the quoted timeline' : ''}${shortfall > 0 ? `; ${cur} ${shortfall.toFixed(2)} short of the ${cur} ${entitled.toFixed(2)} entitlement` : hasEntitlement ? '; the full entitlement' : ''}.`,
          facts: { total, pending, withinQuotedTimeline: within, actualProcessingDays: days, quotedMaxDays: quotedMax, shortfall: hasEntitlement ? shortfall : null, entitled: hasEntitlement ? entitled : null, fullEntitlement: hasEntitlement ? shortfall <= 0 : null, afterCarrierCancellation: ctx.cancelled.size > 0, reason: p.productAttributes?.categorySpecificAttributes?.compensationReasonCode, refunds: exts.map((x) => ({ ref: x.refundReference, amount: x.refundAmount?.amount })) },
          evidence: [...siEv('refundReference', 'Refund ref'), ...siEv('refundAmount', 'Amount'), ...siEv('refundWithinQuotedTimelineInd', 'Within quoted timeline'), ...siEv('actualProcessingDays', 'Processing days'), ...siEv('refundCompletionDate', 'Completed'), ...siEv('refundShortfallAmount', 'Shortfall')],
        }));
      } else {
        const type = sub === 'TRAVEL_CREDIT' || /VOUCHER|CREDIT/.test(sub) && !/MEAL/.test(sub) ? 'GOODWILL_VOUCHER' : sub === 'MEAL_VOUCHER' ? 'MEAL_VOUCHER' : 'COMPENSATION';
        const exts = items.map(({ si }) => si.attributeExtensions || {});
        const amt = exts[0]?.voucherAmount || exts[0]?.compensationAmount ? money(exts[0].voucherAmount || exts[0].compensationAmount) : null;
        events.push(attachNotes({
          type,
          description: `${desc || sub} issued to ${paxList.join(' & ') || 'passengers'}${amt ? ` — ${amt} each` : ''}${exts[0]?.expiryDate ? `, valid until ${exts[0].expiryDate}` : ''}${exts[0]?.redemptionStatus ? ` (${exts[0].redemptionStatus.toLowerCase()})` : ''}.`,
          facts: { subType: sub, reason: p.productAttributes?.categorySpecificAttributes?.compensationReasonCode, recipients: paxList.length, amountEach: (exts[0]?.voucherAmount || exts[0]?.compensationAmount)?.amount ?? null, currency: (exts[0]?.voucherAmount || exts[0]?.compensationAmount)?.currencyCode ?? null, eventReference: exts[0]?.eventReference ?? null, expiry: exts[0]?.expiryDate ?? null, codes: exts.map((x) => x.voucherCode).filter(Boolean), valid: exts.every((x) => x.isValidInd !== false) },
          evidence: [{ path: evPath(v, 'new', `${base}.productSubType`), value: sub, label: 'Compensation type' }, ...siEv('voucherCode', 'Voucher code'), ...siEv('voucherAmount', 'Amount')],
        }));
      }
      continue;
    }
    if (p.productCategory === 'FEE' && !/WAIVER/.test(p.productSubType || '') && items.length) {
      const exts = items.map(({ si }) => si.attributeExtensions || {});
      const charged = items.reduce((s, { si }) => s + (si.price?.amount || 0), 0);
      const trigger = exts.find((x) => x.triggeringEventCode)?.triggeringEventCode || null;
      const airlineCaused = /^AIRLINE|CARRIER|SCHEDULE_CHANGE|CANCEL/.test(trigger || '') || ctx.disruptionSeen;
      events.push(attachNotes({
        type: 'CHANGE_FEE_CHARGED',
        description: `${items[0]?.si?.price?.currencyCode || ''} ${charged.toFixed(2)} charged to ${paxList.join(' & ') || 'passengers'} for the change${trigger ? ` (triggered by ${trigger.toLowerCase().replace(/_/g, ' ')})` : ''}${exts[0]?.changeOriginCode ? `, priced as a ${exts[0].changeOriginCode.toLowerCase()} change` : ''}.`,
        facts: { charged, trigger, airlineCaused, pricedAs: exts[0]?.changeOriginCode ?? null },
        evidence: [{ path: evPath(v, 'new', `${base}.productSubType`), value: p.productSubType, label: 'Fee' }, ...siEv('triggeringEventCode', 'Triggered by'), ...siEv('changeOriginCode', 'Priced as')],
      }));
      continue;
    }
    if (p.productCategory === 'FEE' && /WAIVER/.test(p.productSubType || '')) {
      const exts = items.map(({ si }) => si.attributeExtensions || {});
      const waived = exts.reduce((s, x) => s + (x.waivedAmount?.amount || 0), 0);
      events.push(attachNotes({
        type: 'FEE_WAIVED',
        description: `${desc || 'Fee waived'}: ${exts[0]?.waivedAmount ? money(exts[0].waivedAmount) : ''} per passenger waived for ${paxList.join(' & ')} (total ${waived.toFixed(2)}), ${exts[0]?.feeChargedAmount ? money(exts[0].feeChargedAmount) : '0'} charged.`,
        facts: { waivedTotal: waived, perPassenger: exts[0]?.waivedAmount?.amount ?? null, charged: exts[0]?.feeChargedAmount?.amount ?? 0, reference: exts[0]?.waiverReferenceCode },
        evidence: [...siEv('waivedAmount', 'Waived'), ...siEv('feeChargedAmount', 'Charged'), ...siEv('waiverReferenceCode', 'Waiver ref')],
      }));
      continue;
    }
    events.push(attachNotes({ type: 'OTHER_CHANGE', description: `New product ${p.productType}/${p.productSubType} added.`, facts: { productType: p.productType, subType: p.productSubType }, evidence: [{ path: evPath(v, 'new', `${base}.productSubType`), value: p.productSubType }] }));
  }

  // ---- order item / service item status changes ----
  const cancelledItems = [];
  const segCancelled = [];
  const ancFailed = [];
  const transferred = [...carried];
  const overdue = [];
  const unconfirmed = [];
  for (const { oi, si } of serviceItems(patch)) {
    const prevSi = findServiceItem(before, oi.entityId, si.entityId);
    if (!prevSi) continue;
    const pid = relIds(prevSi, 'PRODUCT')[0];
    const prod = productById(before, pid);
    const newPid = relIds(si, 'PRODUCT')[0];
    if (si.attributeExtensions?.refundWithinQuotedTimelineInd === false && prevSi.attributeExtensions?.refundWithinQuotedTimelineInd !== false) overdue.push({ oi, si });
    if (newPid && pid && newPid !== pid && isAncillary(prod)) transferred.push({ oi, si, prod, to: productById({ products: [...products(before), ...products(patch)] }, newPid) });
    // a service on a flight the carrier cancelled is judged once the rebooking is known (postProcess)
    const onCancelledFlight = ctx.cancelled.has(pid) || ctx.cancelled.has(parentSegmentId(prod));
    if (si.serviceStatus === 'CANCELLED' && prevSi.serviceStatus !== 'CANCELLED') {
      if (oi.orderItemStatus === 'CANCELLED') continue;
      if (onCancelledFlight) continue; // part of the flight cancellation, already scored there
      if (isFlightSegment(prod)) segCancelled.push({ oi, si, prod });
      else if (isAncillary(prod)) ancFailed.push({ oi, si, prod });
    }
    if (['NOT_FULFILLED', 'FAILED', 'UNFULFILLED'].includes(si.serviceStatus) && isAncillary(prod)) ancFailed.push({ oi, si, prod });
    // a confirmed service (often one just carried over) that drops back to unconfirmed
    const nowUnconfirmed = si.attributeExtensions?.confirmationStatus === 'UNCONFIRMED' || (si.serviceStatus === 'REQUESTED' && prevSi.serviceStatus === 'CONFIRMED');
    if (nowUnconfirmed && prevSi.attributeExtensions?.confirmationStatus !== 'UNCONFIRMED' && isBookedService(prod)) unconfirmed.push({ oi, si, prod });
  }
  for (const oi of patch.orderItems || []) {
    const prevOi = (before.orderItems || []).find((x) => x.entityId === oi.entityId);
    if (oi.orderItemStatus === 'CANCELLED' && prevOi?.orderItemStatus !== 'CANCELLED') cancelledItems.push(oi);
  }
  if (cancelledItems.length) {
    const afterCarrierCancellation = ctx.cancelled.size > 0;
    const carrier = !afterCarrierCancellation && /cancel+ed by (the )?(carrier|airline|operating|marketing)|carrier cancel|airline cancel|operational cancel|flight .*cancel+ed/i.test(nt) && !/requested cancel|customer request|personal/i.test(nt);
    const pax = cancelledItems.flatMap((oi) => (oi.serviceItems || []).map((si) => findServiceItem(before, oi.entityId, si.entityId)).filter(Boolean).map((si) => paxName(before, relIds(si, 'INDIVIDUAL')[0])));
    events.push(attachNotes({
      type: 'ORDER_CANCELLED',
      description: `${cancelledItems.length} order item(s) cancelled for ${[...new Set(pax)].join(' & ')} — ${afterCarrierCancellation ? 'the trip was given up after the airline cancelled the flight' : carrier ? 'initiated by the carrier' : 'customer-initiated (voluntary)'}.`,
      facts: { voluntary: !carrier && !afterCarrierCancellation, afterCarrierCancellation, orderItems: cancelledItems.map((x) => x.entityId) },
      evidence: cancelledItems.map((oi) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].orderItemStatus`), value: 'CANCELLED', label: 'Order item status' })),
    }));
  }
  if (segCancelled.length) {
    const missed = /missed|connection/i.test(nt);
    const prod = segCancelled[0].prod;
    events.push(attachNotes({
      type: missed ? 'MISSED_CONNECTION' : 'SEGMENT_CANCELLED',
      description: missed ? `Connection onto ${flightLabel(prod)} missed because of an earlier disruption; ${segCancelled.length} passenger segment(s) cancelled.` : `${flightLabel(prod)} cancelled for ${segCancelled.length} passenger segment(s).`,
      facts: { flight: flightLabel(prod), segments: segCancelled.length, involuntary: ctx.disruptionSeen || /carrier|airline|operational/i.test(nt) },
      evidence: segCancelled.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: 'CANCELLED', label: 'Service status' })),
    }));
  }
  if (ancFailed.length) {
    const kinds = ancFailed.map(({ oi, si, prod }) => serviceKind(prod, findServiceItem(before, oi.entityId, si.entityId) || si));
    events.push(attachNotes({ type: 'ANCILLARY_FAILED', description: `${ancFailed.length} booked service(s) not delivered (${ancFailed.map((x) => x.prod?.productSubType).join(', ')}).`, facts: { count: ancFailed.length, kinds, worst: worstKind(kinds) }, evidence: ancFailed.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: si.serviceStatus })) }));
  }
  if (transferred.length) {
    const names = [...new Set(transferred.map(({ prod }) => serviceLabel(prod)))];
    events.push(attachNotes({
      type: 'ANCILLARY_TRANSFERRED',
      description: `${transferred.length} booked service(s) carried over to the replacement flight (${names.join(', ')}).`,
      facts: { count: transferred.length, services: names, kinds: [...new Set(transferred.map(({ oi, si, prod }) => serviceKind(prod, findServiceItem(before, oi.entityId, si.entityId) || si)))] },
      evidence: transferred.map(({ oi, si }) => si.attributeExtensions?.carriedOverFromServiceItemId != null
        ? { path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].attributeExtensions.carriedOverFromServiceItemId`), value: si.attributeExtensions.carriedOverFromServiceItemId, label: 'Carried over from service item' }
        : { path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].relationships`), value: `PRODUCT ${relIds(si, 'PRODUCT')[0]}` }),
    }));
  }
  if (unconfirmed.length) {
    const names = [...new Set(unconfirmed.map(({ prod }) => serviceLabel(prod)))];
    events.push(attachNotes({
      type: 'ANCILLARY_FAILED',
      title: 'Booked service left unconfirmed',
      description: `${unconfirmed.length} booked service(s) dropped back to unconfirmed (${names.join(', ')})${unconfirmed.some(({ si }) => si.attributeExtensions?.handlingAgentAckInd === false) ? '; the handling agent never acknowledged it' : ''}.`,
      facts: { count: unconfirmed.length, unconfirmed: true, services: names, kinds: unconfirmed.map(({ prod, si }) => serviceKind(prod, si)), worst: worstKind(unconfirmed.map(({ prod, si }) => serviceKind(prod, si))) },
      evidence: unconfirmed.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: si.serviceStatus, label: 'Service status' })),
    }));
  }
  if (overdue.length) {
    const x = overdue[0].si.attributeExtensions || {};
    events.push(attachNotes({
      type: 'REFUND_OVERDUE',
      description: `Refund not paid by the promised date${x.committedByDate ? ` (${x.committedByDate})` : ''}${x.businessDaysElapsed != null ? `; ${x.businessDaysElapsed} business days have passed` : ''}.`,
      facts: { refunds: overdue.length, committedBy: x.committedByDate ?? null, daysElapsed: x.businessDaysElapsed ?? null },
      evidence: overdue.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].attributeExtensions.refundWithinQuotedTimelineInd`), value: false, label: 'Within quoted timeline' })),
    }));
  }

  // ---- fare conditions and cabin (an order item's attributeExtensions.fareConditions) ----
  const CABIN_RANK = { FIRST: 4, BUSINESS: 3, PREMIUM_ECONOMY: 2, PREMIUM: 2, ECONOMY: 1 };
  for (const oi of patch.orderItems || []) {
    const fc = oi.attributeExtensions?.fareConditions;
    const prevOi = (before.orderItems || []).find((x) => x.entityId === oi.entityId);
    const pf = prevOi?.attributeExtensions?.fareConditions;
    if (!fc || !pf || oi.attributeExtensions?.changeOriginCode === 'VOLUNTARY') continue;
    const who = [...new Set((prevOi.serviceItems || []).map((si) => relIds(si, 'INDIVIDUAL')[0]).filter((x) => x != null))].map((id) => paxName(before, id)).join(' & ') || 'the passenger';
    const ev = [{ path: evPath(v, 'new', `orderItems[#${oi.entityId}].attributeExtensions.fareConditions`), value: JSON.stringify(fc), label: 'Fare conditions now' }];
    if (CABIN_RANK[pf.cabin] && CABIN_RANK[fc.cabin] && CABIN_RANK[fc.cabin] < CABIN_RANK[pf.cabin]) {
      events.push(attachNotes({ type: 'CABIN_DOWNGRADE', description: `${who} moved from ${words(pf.cabin)} to ${words(fc.cabin)}${fc.seat && fc.seat !== pf.seat ? ` (seat ${pf.seat || '?'} to ${fc.seat})` : ''} by the airline.`, facts: { from: pf.cabin, to: fc.cabin, steps: CABIN_RANK[pf.cabin] - CABIN_RANK[fc.cabin], brand: fc.fareBrand }, evidence: ev }));
      continue;
    }
    const worse = [];
    if (pf.refundableInd === true && fc.refundableInd === false) worse.push('no longer refundable');
    if (typeof fc.changeFeeAmount === 'number' && fc.changeFeeAmount > (pf.changeFeeAmount ?? 0)) worse.push(`change fee ${pf.changeFeeAmount ?? 0} to ${fc.changeFeeAmount}`);
    if (typeof fc.baggagePieces === 'number' && typeof pf.baggagePieces === 'number' && fc.baggagePieces < pf.baggagePieces) worse.push(`bag allowance ${pf.baggagePieces} to ${fc.baggagePieces}`);
    if (worse.length) events.push(attachNotes({ type: 'FARE_CONDITIONS_WORSENED', description: `${who}'s fare changed${pf.fareBrand !== fc.fareBrand ? ` from ${pf.fareBrand || '?'} to ${fc.fareBrand || '?'}` : ''} without their choice: ${worse.join(', ')}.`, facts: { changes: worse, count: worse.length, fromBrand: pf.fareBrand ?? null, toBrand: fc.fareBrand ?? null }, evidence: ev }));
  }

  // ---- balances ----
  for (const b of patch.orderBalances || []) {
    const prev = (before.orderBalances || []).find((x) => x.entityId === b.entityId);
    if (prev && (b.outstandingBalanceAmount || 0) > (prev.outstandingBalanceAmount || 0)) {
      events.push({ type: 'PAYMENT_DUE', description: `Outstanding balance increased to ${b.outstandingBalanceAmount}.`, facts: { outstanding: b.outstandingBalanceAmount }, evidence: [{ path: evPath(v, 'new', `orderBalances[#${b.entityId}].outstandingBalanceAmount`), value: b.outstandingBalanceAmount }] });
    }
  }
  const refundEv = events.find((e) => e.type === 'REFUND');
  if (refundEv) {
    for (const b of patch.orderBalances || []) if (b.totalPaid !== undefined) refundEv.evidence.push({ path: evPath(v, 'new', `orderBalances[#${b.entityId}].totalPaid`), value: b.totalPaid, label: 'Balance paid after refund' });
  }

  // ---- contact / passenger changes ----
  if (patch.contacts) {
    const changes = [];
    for (const c of patch.contacts) {
      const prev = (before.contacts || []).find((x) => x.entityId === c.entityId);
      const newEmail = c.emailAddress?.[0]?.emailAddress;
      const oldEmail = prev?.emailAddress?.[0]?.emailAddress;
      if (newEmail && newEmail !== oldEmail) changes.push({ path: evPath(v, 'new', `contacts[#${c.entityId}].emailAddress[0].emailAddress`), value: newEmail, label: `Email (was ${oldEmail || 'none'})` });
      const newPhone = c.phone?.[0]?.phoneNumber || c.phoneNumber;
      if (newPhone) changes.push({ path: evPath(v, 'new', `contacts[#${c.entityId}]${c.phone ? '.phone[0].phoneNumber' : '.phoneNumber'}`), value: newPhone, label: 'Phone' });
      if (!prev) changes.push({ path: evPath(v, 'new', `contacts[#${c.entityId}].contactMode`), value: c.contactMode, label: 'New contact' });
    }
    if (changes.length) events.push(attachNotes({ type: 'CONTACT_UPDATED', description: `Contact details amended (${changes.map((c) => c.label.split(' (')[0]).join(', ')}).`, facts: { fields: changes.map((c) => c.label) }, evidence: changes }));
  }
  if (patch.individuals) {
    const changed = patch.individuals.filter((i) => (before.individuals || []).some((p) => p.entityId === i.entityId));
    if (changed.length) events.push(attachNotes({ type: 'PASSENGER_UPDATED', description: `Passenger details amended for ${changed.map((i) => paxName(before, i.entityId)).join(', ')}.`, facts: { count: changed.length }, evidence: changed.map((i) => ({ path: evPath(v, 'new', `individuals[#${i.entityId}]`), value: Object.keys(i).filter((k) => !['entityId', 'entityType', 'attributeExtensions'].includes(k)).join(', ') })) }));
  }

  // ---- customer calls ----
  for (const n of notes.filter((x) => x.noteType === 'CUSTOMER_CALL')) {
    // A call note that drove a concrete change in the same version is still a contact event,
    // but it is tagged so the scorer knows the customer had to initiate the change.
    ctx.callCount++;
    const text = n.noteContent || '';
    events.push({
      type: 'CUSTOMER_CONTACT',
      timestamp: n.timeStamp,
      description: text,
      facts: {
        callIndex: ctx.callCount,
        negativeSentiment: /frustrat|angry|upset|complain|unhappy|disappoint|annoy|furious/i.test(text),
        positiveSentiment: /thank|satisf|happy|appreciat|pleased/i.test(text),
        chasing: /check(ing)? on|status|again|follow(ing)?[- ]up|chas(e|ing)|still waiting|no update|no reference to (?:the )?previous|restarted|contact #[2-9]/i.test(text),
        disruptionContext: ctx.disruptionSeen || ctx.waiverSeen || /delay|cancel|missed|disrupt|refund|compensat/i.test(text),
        initiatedChange: events.some((e) => e !== undefined && ['REBOOKED', 'ANCILLARY_ADDED', 'ORDER_CANCELLED', 'CONTACT_UPDATED'].includes(e.type)),
        agent: n.userId,
      },
      evidence: [{ path: evPath(v, 'new', `orderNotes[#${n.entityId}].noteContent`), value: text, label: 'Call note' }],
    });
  }
  return events;
}

// A new flight segment that names no product it REPLACES: when the carrier cancelled a segment
// of the same journey that has not been rebooked yet, the new segment replaces it. Production
// orders link the two only through the journey (PARENT) product, so match on the journey first,
// then on the departure airport; a second new segment in the same update continues the reroute.
function replacedCancelled(p, before, ctx, rebookFor) {
  const journey = parentSegmentId(p);
  const open = [...ctx.cancelled.keys()].filter((id) => !ctx.rebooked?.has(id)).map((id) => productById(before, id)).filter(Boolean);
  const sameJourney = (o) => journey != null && parentSegmentId(o) === journey;
  const inUpdate = [...rebookFor.keys()].map((id) => productById(before, id)).filter(Boolean);
  const pick = inUpdate.find(sameJourney)
    || open.find((o) => sameJourney(o) && depLoc(o) === depLoc(p))
    || open.find(sameJourney)
    || open.find((o) => depLoc(o) && depLoc(o) === depLoc(p))
    || (open.length === 1 && journey == null ? open[0] : null);
  if (pick) (ctx.rebooked = ctx.rebooked || new Set()).add(pick.entityId);
  return pick || null;
}
const depLoc = (p) => p?.productAttributes?.categorySpecificAttributes?.dep?.locationCode;

function postProcess(v, patch, before, state, events, ctx, notes) {
  // Booked services (extras and special requests) on a flight the carrier cancelled: once the
  // passengers are rebooked, each must be carried over, refunded or replaced, or it was lost.
  if (events.some((e) => e.type === 'REBOOKED' && e.facts?.afterCancellation) && !/PARTIAL|FAILED|STUCK/.test(state.attributeExtensions?.processingState || '')) {
    const all = [...serviceItems(state)];
    const carriedFrom = new Set(all.map(({ si }) => si.attributeExtensions?.carriedOverFromServiceItemId).filter((x) => x != null));
    const lost = all.filter(({ oi, si }) => {
      if (oi.orderItemStatus === 'CANCELLED' || ctx.reportedLost.has(`${oi.entityId}/${si.entityId}`)) return false;
      const prod = productById(state, relIds(si, 'PRODUCT')[0]);
      if (!isBookedService(prod) || !ctx.cancelled.has(parentSegmentId(prod))) return false;
      if (['REPLACED', 'REFUNDED', 'FULFILLED', 'FLOWN', 'TRANSFERRED'].includes(si.serviceStatus)) return false;
      return !carriedFrom.has(si.entityId);
    });
    if (lost.length) {
      for (const { oi, si } of lost) ctx.reportedLost.add(`${oi.entityId}/${si.entityId}`);
      const names = lost.map(({ si }) => serviceLabel(productById(state, relIds(si, 'PRODUCT')[0])));
      events.push({
        type: 'ANCILLARY_FAILED',
        title: 'Booked service not carried over',
        description: `${lost.length} booked service(s) left behind on the cancelled flight and not set up on the new one (${[...new Set(names)].join(', ')}).`,
        facts: { count: lost.length, lostInRebooking: true, services: [...new Set(names)], specialAssistance: lost.some(({ si }) => productById(state, relIds(si, 'PRODUCT')[0])?.productCategory === 'SSR'), kinds: lost.map(({ si }) => serviceKind(productById(state, relIds(si, 'PRODUCT')[0]), si)), worst: worstKind(lost.map(({ si }) => serviceKind(productById(state, relIds(si, 'PRODUCT')[0]), si))) },
        // cite the version that last recorded each item's status
        evidence: lost.map(({ oi, si }, i) => ({ path: evPath(findServiceItem(patch, oi.entityId, si.entityId) ? v : ctx.siSeen.get(`${oi.entityId}/${si.entityId}`) ?? v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: si.serviceStatus, label: `${names[i]} status` })),
      });
    }
  }
  // flown / fulfilled / closure need the merged state
  const flownNow = [];
  const fulfilledNow = [];
  for (const { oi, si } of serviceItems(patch)) {
    const prevSi = findServiceItem(before, oi.entityId, si.entityId);
    if (!prevSi) continue;
    const prod = productById(state, relIds(prevSi, 'PRODUCT')[0]);
    if (si.serviceStatus === 'FLOWN' && prevSi.serviceStatus !== 'FLOWN') flownNow.push({ oi, si, prod });
    if (si.serviceStatus === 'FULFILLED' && prevSi.serviceStatus !== 'FULFILLED' && isAncillary(prod)) fulfilledNow.push({ oi, si, prod });
  }
  const noteEv = (notes || []).filter((n) => n.noteType !== 'CUSTOMER_CALL').map((n) => ({ path: evPath(v, 'new', `orderNotes[#${n.entityId}].noteContent`), value: n.noteContent, label: `${n.noteType} note` }));
  if (flownNow.length) {
    const flightItems = [...serviceItems(state)].filter(({ oi, si }) => isFlightSegment(productById(state, relIds(si, 'PRODUCT')[0])) && oi.orderItemStatus !== 'CANCELLED' && si.serviceStatus !== 'CANCELLED');
    const allFlown = flightItems.length > 0 && flightItems.every(({ si }) => si.serviceStatus === 'FLOWN');
    events.push({
      type: allFlown ? 'JOURNEY_COMPLETED' : 'SEGMENT_FLOWN',
      description: allFlown ? `All ${flightItems.length} passenger flight segments flown${ctx.disruptionSeen ? ' (after an earlier disruption)' : ' with no recorded disruption'}.` : `${flownNow.length} passenger segment(s) flown.`,
      facts: { flownSegments: flownNow.length, totalSegments: flightItems.length, afterDisruption: ctx.disruptionSeen, flights: [...new Set(flownNow.map((x) => flightLabel(x.prod)))] },
      evidence: [...flownNow.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: 'FLOWN', label: 'Service status' })), ...noteEv],
    });
  }
  if (fulfilledNow.length) {
    events.push({
      type: 'ANCILLARIES_FULFILLED',
      description: `${fulfilledNow.length} ancillary service(s) delivered as booked (${fulfilledNow.map((x) => x.prod.productSubType.toLowerCase().replace(/_/g, ' ')).join(', ')}).`,
      facts: { count: fulfilledNow.length },
      evidence: fulfilledNow.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: 'FULFILLED', label: 'Service status' })),
    });
  }
  const closeNote = (notes || []).find((n) => /case closed|no further action/i.test(n.noteContent || ''));
  if (closeNote || (patch.orderLockInd === true && before.orderLockInd !== true && !events.length)) {
    events.push({
      type: 'CASE_CLOSED',
      description: closeNote ? closeNote.noteContent : 'Order locked.',
      facts: { locked: patch.orderLockInd === true, resolutionDelayMinutes: ctx.firstDisruptionAt && patch.lastModifiedInfo?.dateTime ? minutesBetween(ctx.firstDisruptionAt, patch.lastModifiedInfo.dateTime) : null },
      evidence: [
        ...(closeNote ? [{ path: evPath(v, 'new', `orderNotes[#${closeNote.entityId}].noteContent`), value: closeNote.noteContent, label: 'Closure note' }] : []),
        ...(patch.orderLockInd !== undefined ? [{ path: evPath(v, 'new', 'orderLockInd'), value: patch.orderLockInd, label: 'Order lock' }] : []),
      ],
    });
  } else if (!events.length) {
    const n = (notes || [])[0];
    if (n) events.push({ type: 'NOTE', description: n.noteContent, facts: { noteType: n.noteType }, evidence: [{ path: evPath(v, 'new', `orderNotes[#${n.entityId}].noteContent`), value: n.noteContent }] });
    else events.push({ type: 'OTHER_CHANGE', description: `Version ${v} changed: ${Object.keys(patch).filter((k) => !['attributeExtensions', 'orderVersionNumber', 'lastModifiedInfo'].includes(k)).join(', ') || 'audit info only'}.`, facts: {}, evidence: [{ path: evPath(v, 'new', 'orderVersionNumber'), value: v }] });
  }
}

// ---------- operational records ----------
// Payments, tickets, boarding, partner messages, notifications, servicing cases, exceptions and
// transactions are entity lists on the order. Changes are read version by version; whatever is still
// wrong when the order was last seen is read once, at the last version (retrievalChecks).

// a service item that no longer holds a place on the flight
const INACTIVE_SERVICE = /CANCEL|REPLACED|REFUND|DENIED|NO_SHOW|SPLIT_OUT|EXCHANGED|INVALID|UNABLE/;
const FAILED_PAYMENT = /DECLIN|EXPIR|SETTLEMENT_FAILED|^FAILED$|REJECT|CHARGEBACK/;
const PAID_STATUS = /CAPTURED|SETTLED|^PAID$/;
const isEmd = (t) => t?.documentType === 'EMD' || t?.attributeExtensions?.documentType === 'EMD';
const payAmount = (p) => p?.paymentAmount || p?.amount;
const recordOf = (o, list, id) => (o?.[list] || []).find((x) => x.entityId === id);
const merged = (o, list, r) => ({ ...(recordOf(o, list, r.entityId) || {}), ...r });
const segLabelById = (o, id) => { const p = productById(o, id); return p ? flightLabel(p) : id != null ? `segment #${id}` : 'the flight'; };

function recordEvents(v, patch, before, ctx) {
  const events = [];
  const after = { ...before, products: [...products(before), ...products(patch).filter((p) => !productById(before, p.entityId))] };
  for (const t of patch.tickets || []) { const m = merged(before, 'tickets', t); if (/ISSUED/.test(m.ticketStatus || '') && !isEmd(m)) ctx.ticketed = true; }

  if ((patch.paymentFunctions || []).some((r) => r.attributeExtensions?.ticketedBeforeSettlementInd)) ctx.ticketed = true;
  for (const r of patch.paymentFunctions || []) {
    const prev = recordOf(before, 'paymentFunctions', r.entityId);
    const p = merged(before, 'paymentFunctions', r);
    if (!r.paymentStatus || !FAILED_PAYMENT.test(p.paymentStatus || '') || FAILED_PAYMENT.test(prev?.paymentStatus || '')) continue;
    const stage = /SETTLE/.test(p.paymentStatus) ? 'settlement' : 'authorisation';
    events.push({
      type: 'PAYMENT_FAILED',
      description: `Payment ${p.entityId}${p.paymentPurpose ? ` (${words(p.paymentPurpose)})` : ''}${payAmount(p) ? ` of ${money(payAmount(p))}` : ''} failed at ${stage}: ${words(p.paymentStatus)}${ctx.ticketed ? ', after the ticket had already been issued' : ''}.`,
      facts: { paymentId: p.entityId, purpose: p.paymentPurpose ?? null, stage, status: p.paymentStatus, afterConfirmation: ctx.ticketed, amount: payAmount(p)?.amount ?? null },
      evidence: [{ path: evPath(v, 'new', `paymentFunctions[#${r.entityId}].paymentStatus`), value: r.paymentStatus, label: 'Payment status' }],
    });
  }

  for (const r of patch.boardingStatuses || []) {
    const prev = recordOf(before, 'boardingStatuses', r.entityId);
    const b = merged(before, 'boardingStatuses', r);
    if (b.checkedInInd) ctx.checkedIn.add(`${b.individualId}/${b.segmentProductId}`);
    if (/DENIED/.test(b.boardingOutcome || '') && !/DENIED/.test(prev?.boardingOutcome || '')) {
      const involuntary = /INVOLUNTARY/.test(b.boardingOutcome) || !/VOLUNTARY/.test(b.boardingOutcome);
      events.push({
        type: 'DENIED_BOARDING',
        description: `${paxName(after, b.individualId)} ${involuntary ? 'was denied boarding' : 'gave up their seat'} on ${segLabelById(after, b.segmentProductId)}${b.reason ? ` (${words(b.reason)})` : ''}.`,
        facts: { involuntary, checkedIn: !!b.checkedInInd, reason: b.reason ?? null, flight: segLabelById(after, b.segmentProductId) },
        evidence: [{ path: evPath(v, 'new', `boardingStatuses[#${r.entityId}].boardingOutcome`), value: r.boardingOutcome, label: 'Boarding outcome' }],
      });
    }
  }

  for (const r of patch.transactions || []) {
    const prev = recordOf(before, 'transactions', r.entityId);
    const t = merged(before, 'transactions', r);
    const stuck = /FAIL|PARTIAL|ABORT|TIMEOUT/.test(t.transactionStatus || '') && !/^(PERFORMED|COMPLETED|DONE)$/.test(t.rollbackStatus || '');
    if (!stuck || (prev && /FAIL|PARTIAL|ABORT|TIMEOUT/.test(prev.transactionStatus || ''))) continue;
    const failed = (t.steps || []).find((x) => /FAIL/.test(x.stepStatus || ''));
    events.push({
      type: 'TRANSACTION_STUCK',
      description: `${words(t.transactionType || 'order change')} ${t.entityId} stopped part way${failed ? ` at ${words(failed.step)}${failed.error ? ` ("${failed.error}")` : ''}` : ''}; rollback ${words(t.rollbackStatus || 'unknown')}${t.retryScheduledInd === false ? ', no retry scheduled' : ''}.`,
      facts: { transactionType: t.transactionType ?? null, failedStep: failed?.step ?? null, rollback: t.rollbackStatus ?? null, retryScheduled: t.retryScheduledInd ?? null, notStarted: (t.steps || []).filter((x) => /NOT_STARTED/.test(x.stepStatus || '')).map((x) => x.step) },
      evidence: [{ path: evPath(v, 'new', `transactions[#${r.entityId}].transactionStatus`), value: t.transactionStatus, label: 'Transaction status' }],
    });
  }
  return events;
}

// a date plus n days (business days skip Saturday and Sunday), as YYYY-MM-DD
function addDays(date, n, business) {
  const d = new Date(`${String(date).slice(0, 10)}T00:00:00Z`);
  for (let left = n; left > 0;) { d.setUTCDate(d.getUTCDate() + 1); if (!business || (d.getUTCDay() % 6 !== 0)) left--; }
  return d.toISOString().slice(0, 10);
}
const hoursBetween = (a, b) => (a && b ? Math.round(minutesBetween(a, b) / 6) / 10 : null);

/** What is still wrong when the order was last seen. Returns new events (version = last, unless set). */
function retrievalChecks(state, out, ctx, lastV, at) {
  const events = [];
  const seenV = (list, id) => ctx.seen.get(`${list}/${id}`) ?? lastV;
  const path = (list, id, field) => evPath(seenV(list, id), 'new', `${list}[#${id}]${field ? `.${field}` : ''}`);
  const has = (type) => out.some((e) => e.type === type);
  const cancelledOrder = (state.orderItems || []).length > 0 && (state.orderItems || []).every((oi) => oi.orderItemStatus === 'CANCELLED');
  const activeFlights = new Map(); // segment product id -> [service items]
  for (const { oi, si } of serviceItems(state)) {
    const p = productById(state, relIds(si, 'PRODUCT')[0]);
    if (!isFlightSegment(p) || oi.orderItemStatus === 'CANCELLED' || INACTIVE_SERVICE.test(si.serviceStatus || '')) continue;
    if (ctx.cancelled.has(p.entityId)) continue;
    if (!activeFlights.has(p.entityId)) activeFlights.set(p.entityId, []);
    activeFlights.get(p.entityId).push({ oi, si });
  }

  // a cancelled flight with nothing done about it
  for (const e of out.filter((x) => x.type === 'FLIGHT_CANCELLED')) {
    const later = out.filter((x) => x.version >= e.version && ['REBOOKED', 'REFUND', 'ORDER_CANCELLED', 'GOODWILL_VOUCHER'].includes(x.type));
    if (later.length || cancelledOrder || has('COMMITMENT_MISSED') || (state.servicingCases || []).some((c) => (c.commitments || []).length) || (ctx.noteCommitments || []).some((m) => m.v >= e.version)) continue;
    events.push({ type: 'NO_ALTERNATIVE_OFFERED', description: `No new flight, refund or other option recorded for cancelled ${e.facts.flight}${at && e.timestamp ? ` ${fmtDuration(minutesBetween(e.timestamp, at))} after the cancellation` : ''}.`, facts: { flight: e.facts.flight, hoursSince: hoursBetween(e.timestamp, at) }, evidence: e.evidence.slice(0, 1) });
  }

  // overnight wait for a replacement flight with no hotel or meals
  if (!has('CARE_PROVIDED') && !has('CARE_MISSING') && !(state.dutyOfCare || []).length) {
    const rb = out.find((x) => x.type === 'REBOOKED' && x.facts?.afterCancellation && x.facts.overnight);
    const cancel = rb && out.find((x) => x.type === 'FLIGHT_CANCELLED' && x.version <= rb.version);
    const atAirport = ctx.checkedIn.size > 0;
    // with days of notice the passenger can wait at home; care is owed once they are already travelling
    const planned = rb?.facts?.sameUpdate && cancel?.facts?.noticeHours >= 12;
    if (rb && !planned && (atAirport || cancel?.facts?.noticeHours == null || cancel.facts.noticeHours < 24)) {
      events.push({ type: 'CARE_MISSING', version: rb.version, description: `Passengers waited overnight for ${rb.facts.to} with no hotel or meals recorded${atAirport ? '; they had already checked in and were at the airport' : ''}.`, facts: { flight: rb.facts.to, overnight: true, strandedAtAirport: atAirport, inferred: true }, evidence: rb.evidence.slice(0, 1) });
    }
  }

  // an order change left half done, or an order still locked
  const ost = state.attributeExtensions || {};
  if (!has('TRANSACTION_STUCK') && ((ost.processingState && !/IDLE|COMPLETE/.test(ost.processingState)) || ost.lock)) {
    events.push({ type: 'TRANSACTION_STUCK', version: ctx.seen.get('orderState') ?? lastV, description: `Order left in processing state ${words(ost.processingState || 'locked')}${ost.failedStep ? ` after ${words(ost.failedStep)} failed${ost.failureReason ? ` (${ost.failureReason})` : ''}` : ''}${(ost.pendingSteps || []).length ? `; still to do: ${ost.pendingSteps.map(words).join(', ')}` : ''}${ost.rollbackPerformedInd === false ? '; no rollback' : ''}${ost.lock ? `, locked by ${ost.lock.lockedBy} since ${ost.lock.lockedAt}` : ''}.`, facts: { processingState: ost.processingState ?? null, locked: !!ost.lock }, evidence: [{ path: evPath(ctx.seen.get('orderState') ?? lastV, 'new', 'attributeExtensions.processingState'), value: ost.processingState, label: 'Processing state' }].filter((x) => x.value !== undefined) });
  }

  // tickets that do not cover the flights the passengers now hold
  // coupons name the flight by its flightSegmentID
  const tickets = (state.tickets || []).filter((t) => !isEmd(t) && (t.coupons || []).length);
  if (tickets.length && !cancelledOrder && !has('TRANSACTION_STUCK') && !events.some((e) => e.type === 'TRANSACTION_STUCK')) {
    const segIdOf = (pid) => productById(state, pid)?.productAttributes?.productSpecificAttributes?.flightSegmentID;
    const activeSegIds = new Set([...activeFlights.keys()].map(segIdOf));
    const live = (c, t) => !/VOID|REFUND|EXCHANGED|SUSPENDED/.test(c.couponStatus || '') && !/VOID|REFUND|EXCHANGED|CANCEL/.test(t.ticketStatus || '');
    // a flight the passengers have flown was evidently covered, whatever the ticket record says
    const flown = (pid) => activeFlights.get(pid).every(({ si }) => si.serviceStatus === 'FLOWN');
    const uncovered = [...activeFlights.keys()].filter((pid) => segIdOf(pid) != null && !flown(pid) && !tickets.some((t) => (t.coupons || []).some((c) => c.flightSegmentID === segIdOf(pid) && live(c, t))));
    if (uncovered.length) {
      const stale = tickets.filter((t) => (t.coupons || []).some((c) => live(c, t) && !activeSegIds.has(c.flightSegmentID)));
      events.push({
        type: 'TICKET_NOT_REISSUED',
        description: `No valid ticket covers ${uncovered.map((pid) => segLabelById(state, pid)).join(', ')}${stale.length ? `; ticket ${stale.map((t) => t.entityId).join(', ')} is still valid only for the old flight` : ''}.`,
        facts: { flights: uncovered.map((pid) => segLabelById(state, pid)), staleTickets: stale.map((t) => t.entityId) },
        evidence: (stale.length ? stale : tickets).slice(0, 2).map((t) => ({ path: path('tickets', t.entityId, 'coupons'), value: JSON.stringify(t.coupons), label: `Ticket ${t.entityId} coupons` })),
      });
    }
  }

  // partner carrier messages that never resolved, and data the partner rejected
  const OK_MSG = /^(ACKNOWLEDGED|RESPONDED|CONFIRMED|PROCESSED|DELIVERED|COMPLETED|SUCCESS)$/;
  const badMsgs = (state.partnerMessages || []).filter((m) => /FAIL|ERROR|REJECT/.test(m.processingStatus || '') || (m.messageStatus && !OK_MSG.test(m.messageStatus)));
  const rejectedFqtv = products(state).filter((p) => isFlightSegment(p) && /REJECT/.test(p.attributeExtensions?.fqtvStatus || ''));
  if (badMsgs.length || rejectedFqtv.length) {
    const loop = badMsgs.some((m) => (m.attempts || 0) >= 10 && m.escalatedInd !== true);
    events.push({
      type: 'PARTNER_UNRESOLVED',
      description: `${[...badMsgs.map((m) => `${words(m.messageType || 'message')} with ${m.partner || 'a partner'}: ${words(m.processingStatus && /FAIL|ERROR|REJECT/.test(m.processingStatus) ? m.processingStatus : m.messageStatus)}${m.attempts ? ` after ${m.attempts} attempts` : ''}${m.lastError ? ` (${m.lastError})` : ''}${m.response?.text ? ` (${m.response.text})` : ''}`), ...rejectedFqtv.map((p) => `frequent flyer data rejected on ${flightLabel(p)}`)].join('; ')}.`,
      facts: { count: badMsgs.length + rejectedFqtv.length, partners: [...new Set(badMsgs.map((m) => m.partner).filter(Boolean))], retryLoop: loop, attempts: Math.max(0, ...badMsgs.map((m) => m.attempts || 0)) },
      evidence: [...badMsgs.map((m) => ({ path: path('partnerMessages', m.entityId, m.processingStatus && /FAIL|ERROR|REJECT/.test(m.processingStatus) ? 'processingStatus' : 'messageStatus'), value: /FAIL|ERROR|REJECT/.test(m.processingStatus || '') ? m.processingStatus : m.messageStatus, label: `${m.messageType || 'message'} status` })), ...rejectedFqtv.map((p) => ({ path: evPath(ctx.whereIs(`products[#${p.entityId}].attributeExtensions.fqtvStatus`), 'new', `products[#${p.entityId}].attributeExtensions.fqtvStatus`), value: p.attributeExtensions.fqtvStatus, label: 'Frequent flyer status' }))],
    });
  }

  // services that belong to no flight on this order (left over from another order)
  const orphans = activeServices(state).filter(({ si }) => {
    const p = productById(state, relIds(si, 'PRODUCT')[0]);
    const parent = parentSegmentId(p);
    return !!p.attributeExtensions?.externalOrderRef || (parent == null ? products(state).some(isFlightSegment) : !productById(state, parent));
  });
  if (orphans.length) {
    const p0 = productById(state, relIds(orphans[0].si, 'PRODUCT')[0]);
    events.push({ type: 'ORPHANED_SERVICE', description: `${orphans.length} booked service(s) (${[...new Set(orphans.map(({ si }) => serviceLabel(productById(state, relIds(si, 'PRODUCT')[0]))))].join(', ')}) are not attached to any flight on this order${p0.attributeExtensions?.externalOrderRef ? `; they still point to order ${p0.attributeExtensions.externalOrderRef}` : ''}.`, facts: { count: orphans.length, externalOrderRef: p0.attributeExtensions?.externalOrderRef ?? null }, evidence: orphans.slice(0, 3).map(({ oi, si }) => ({ path: evPath(ctx.siSeen.get(`${oi.entityId}/${si.entityId}`) ?? 1, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].relationships`), value: `PRODUCT ${relIds(si, 'PRODUCT')[0]}`, label: 'Service' })) });
  }

  // a paid extra never marked delivered although the journey has been flown
  const flightItems = [...activeFlights.values()].flat();
  const explained = out.some((e) => ['ANCILLARY_FAILED', 'PARTNER_UNRESOLVED', 'ORPHANED_SERVICE', 'TRANSACTION_STUCK', 'SERVICE_UNFULFILLABLE'].includes(e.type));
  if (!explained && flightItems.length && flightItems.every(({ si }) => si.serviceStatus === 'FLOWN')) {
    const undelivered = activeServices(state).filter(({ si }) => (si.price?.amount || 0) > 0 && (/^(CONFIRMED|PENDING|REQUESTED|HELD)$/.test(si.serviceStatus || '') || si.attributeExtensions?.deliveredInd === false));
    if (undelivered.length) {
      const names = undelivered.map(({ si }) => serviceLabel(productById(state, relIds(si, 'PRODUCT')[0])));
      events.push({ type: 'SERVICE_UNFULFILLABLE', description: `Paid ${[...new Set(names)].join(', ')} still shows ${words(undelivered[0].si.serviceStatus)} after the journey was flown: never delivered, and nothing was raised.`, facts: { service: names[0], paid: true, undeliveredAfterTravel: true, recordedUndelivered: undelivered.some(({ si }) => si.attributeExtensions?.deliveredInd === false), amount: undelivered.reduce((sum, { si }) => sum + (si.price?.amount || 0), 0) }, evidence: undelivered.slice(0, 3).map(({ oi, si }) => (si.attributeExtensions?.deliveredInd === false
        ? { path: evPath(ctx.whereIs(`orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].attributeExtensions.deliveredInd`), 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].attributeExtensions.deliveredInd`), value: false, label: 'Delivered' }
        : { path: evPath(ctx.siSeen.get(`${oi.entityId}/${si.entityId}`) ?? 1, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: si.serviceStatus, label: 'Service status' })) });
    }
  }

  // a seat product the aircraft does not have (a lie-flat seat sold on a recliner cabin)
  for (const { oi, si } of activeServices(state)) {
    const p = productById(state, relIds(si, 'PRODUCT')[0]);
    const csa = p?.productAttributes?.categorySpecificAttributes || {};
    const need = p?.attributeExtensions?.requiredSeatType || (/LFLT|LIE.?FLAT|FLAT.?BED/i.test(`${p?.productSubType} ${csa.serviceTypeCode} ${(p?.productAttributes?.productSpecificAttributes?.descText || []).join(' ')}`) ? 'LIE_FLAT' : null);
    const seg = productById(state, parentSegmentId(p));
    const segCabin = seg?.productAttributes?.productSpecificAttributes?.cabinType?.cabinTypeName;
    const byCabin = seg?.attributeExtensions?.cabinSeatTypes; // { BUSINESS: "RECLINER", ECONOMY: "STANDARD" }
    const cabins = seg?.productAttributes?.productSpecificAttributes?.datedOperatingLeg?.[0]?.carrierType?.cabins
      || (byCabin ? Object.entries(byCabin).filter(([c]) => !segCabin || c === segCabin).map(([cabin, seatType]) => ({ cabin, seatType: /FLAT/.test(seatType) ? 'LIE_FLAT' : seatType })) : null);
    if (!need || !cabins?.length || cabins.some((c) => c.seatType === need)) continue;
    events.push({ type: 'SERVICE_UNFULFILLABLE', version: ctx.siSeen.get(`${oi.entityId}/${si.entityId}`) ?? 1, description: `${serviceLabel(p)} (${words(need)} seat) was sold on ${flightLabel(seg)}, but its aircraft (${seg.productAttributes.productSpecificAttributes.datedOperatingLeg[0].carrierType.carrierTypeName || 'operating aircraft'}) has only ${[...new Set(cabins.map((c) => words(c.seatType)))].join(' and ')} seats.`, facts: { service: serviceLabel(p), required: need, available: cabins.map((c) => c.seatType), paid: serviceKind(p, si) === 'paid' || (si.price?.amount || 0) > 0 || /LFLT|LIE.?FLAT/i.test(`${p.productSubType} ${csa.serviceTypeCode}`) }, evidence: [p.attributeExtensions?.requiredSeatType ? { path: evPath(ctx.siSeen.get(`${oi.entityId}/${si.entityId}`) ?? 1, 'new', `products[#${p.entityId}].attributeExtensions.requiredSeatType`), value: need, label: 'Seat sold' } : { path: evPath(ctx.whereIs(`products[#${seg.entityId}].attributeExtensions.cabinSeatTypes`), 'new', `products[#${seg.entityId}].attributeExtensions.cabinSeatTypes`), value: JSON.stringify(byCabin), label: 'Cabin seat types' }] });
  }

  // work items nobody picked up, and promises past their due date
  const unworked = [
    ...(state.exceptions || []).filter((x) => /OPEN|NEW|UNASSIGNED/.test(x.exceptionStatus || '') && x.assignedTo == null && (!at || !x.raisedAt || minutesBetween(x.raisedAt, at) >= 60)).map((x) => ({ list: 'exceptions', id: x.entityId, what: `${words(x.exceptionType)} exception`, urgent: /REACCOM|DUTY|CARE/.test(x.exceptionType || ''), field: 'assignedTo', since: x.raisedAt })),
    ...(state.servicingCases || []).filter((c) => /OPEN|NEW|UNASSIGNED/.test(c.caseStatus || '') && c.assignedTo == null && (!at || !c.openedAt || minutesBetween(c.openedAt, at) >= (c.targetResponseMinutes ?? 60))).map((c) => ({ list: 'servicingCases', id: c.entityId, what: `${words(c.category)} case`, urgent: /URGENT|HIGH/.test(c.priority || '') || /DUTY|CARE|REACCOM/.test(c.category || ''), field: 'assignedTo', since: c.openedAt })),
  ];
  for (const [id, c] of ctx.noteCases || []) {
    if (!/UNASSIGNED|OPEN|NEW/.test(c.status || '') || c.assigned != null) continue;
    if (!at || !c.ts || minutesBetween(c.ts, at) < (c.target ?? 60)) continue;
    unworked.push({ note: c, id, what: `${words(c.category || 'servicing')} case`, urgent: /URGENT|HIGH/.test(c.priority || '') || /DUTY|CARE|REACCOM/.test(c.category || ''), since: c.ts });
  }
  if (unworked.length) {
    events.push({ type: 'CASE_UNWORKED', description: `${unworked.map((u) => `${u.what} ${u.id} still unassigned${at && u.since ? ` after ${fmtDuration(minutesBetween(u.since, at))}` : ''}`).join('; ')}.`, facts: { count: unworked.length, urgent: unworked.some((u) => u.urgent), items: unworked.map((u) => u.what), withCareMissing: (has('CARE_MISSING') || events.some((e) => e.type === 'CARE_MISSING')) && unworked.every((u) => /duty|care|reaccom/i.test(u.what)) }, evidence: unworked.map((u) => (u.note ? u.note.evidence : { path: path(u.list, u.id, 'assignedTo'), value: null, label: `${u.what} assignee` })) });
  }
  const missed = [];
  for (const c of state.servicingCases || []) (c.commitments || []).forEach((m, i) => { if (at && m.dueAt && /OPEN|PENDING|NEW/.test(m.commitmentStatus || 'OPEN') && minutesBetween(m.dueAt, at) > 0) missed.push({ c, m, i }); });
  // promises recorded on notes: kept once a refund follows (for a refund promise) or the case is worked again
  for (const m of ctx.noteCommitments || []) {
    if (!at || minutesBetween(m.due, at) <= 0) continue;
    const kept = /REFUND/.test(m.type) ? out.some((e) => e.type === 'REFUND' && e.version > m.v) : (ctx.caseNotes || []).some((n) => n.v > m.v && (m.caseId == null || n.caseId === m.caseId));
    if (!kept) missed.push({ note: m });
  }
  if (missed.length) {
    events.push({ type: 'COMMITMENT_MISSED', description: `${missed.map(({ c, m, note }) => (note ? `${words(note.type)} promised${note.caseId ? ` in case ${note.caseId}` : ''}, due ${note.due}, not done (${fmtDuration(minutesBetween(note.due, at))} late)` : `${words(m.commitmentType || 'promise')} promised in case ${c.entityId}, due ${m.dueAt}, not done${at ? ` (${fmtDuration(minutesBetween(m.dueAt, at))} late)` : ''}`)).join('; ')}.`, facts: { count: missed.length, types: missed.map(({ m, note }) => (note ? note.type : m.commitmentType)), hoursLate: Math.max(...missed.map(({ m, note }) => hoursBetween(note ? note.due : m.dueAt, at) || 0)), closedCase: missed.some(({ c }) => /CLOSED/.test(c?.caseStatus || '')) }, evidence: missed.map(({ c, m, i, note }) => (note ? note.evidence : { path: path('servicingCases', c.entityId, `commitments[${i}].commitmentStatus`), value: m.commitmentStatus, label: `${m.commitmentType || 'promise'} status` })) });
  }

  // the customer was never reached about a disruption
  const notes = state.notifications || [];
  const byTrigger = new Map();
  for (const n of notes) { if (!byTrigger.has(n.trigger)) byTrigger.set(n.trigger, []); byTrigger.get(n.trigger).push(n); }
  const unreached = [...byTrigger].filter(([, ns]) => ns.some((n) => /FAIL|UNDELIVER|BOUNCE|REJECT/.test(n.deliveryStatus || '')) && !ns.some((n) => /DELIVERED|READ|OPENED/.test(n.deliveryStatus || '')));
  if (unreached.length) {
    const disruption = unreached.some(([t]) => /CANCEL|DELAY|SCHEDULE|REACCOM|REBOOK|DISRUPT|GATE|DIVERT/.test(t || ''));
    const failed = unreached.flatMap(([, ns]) => ns);
    events.push({ type: 'NOTIFICATION_FAILED', description: `${unreached.map(([t]) => words(t)).join(' and ')} message(s) never reached the customer (${[...new Set(failed.map((n) => `${words(n.channel)}: ${n.error || words(n.deliveryStatus)}`))].join('; ')}).`, facts: { triggers: unreached.map(([t]) => t), disruption, channels: [...new Set(failed.map((n) => n.channel))] }, evidence: failed.slice(0, 3).map((n) => ({ path: path('notifications', n.entityId, 'deliveryStatus'), value: n.deliveryStatus, label: `${n.trigger} delivery` })) });
  }

  // different channels showed the customer different things
  const views = state.channelViews || [];
  const seatSeen = new Map();
  for (const w of views) for (const a of w.seatAssignments || []) { const k = `${a.individualId}/${a.segmentProductId}`; if (!seatSeen.has(k)) seatSeen.set(k, new Set()); seatSeen.get(k).add(a.seat ?? 'none'); }
  const versionsSeen = new Set(views.map((w) => w.viewedOrderVersion).filter((x) => x != null));
  if ([...seatSeen.values()].some((x) => x.size > 1) || versionsSeen.size > 1) {
    const stale = views.filter((w) => w.viewedOrderVersion != null && w.viewedOrderVersion < Math.max(...versionsSeen));
    events.push({ type: 'INFORMATION_INCONSISTENT', description: `Channels showed different versions of the order${stale.length ? ` (${stale.map((w) => `${words(w.channel)} read version ${w.viewedOrderVersion} from ${words(w.source)}`).join('; ')})` : ''}.`, facts: { channels: views.map((w) => w.channel), staleChannels: stale.map((w) => w.channel) }, evidence: (stale.length ? stale : views).slice(0, 3).map((w) => ({ path: path('channelViews', w.entityId, 'viewedOrderVersion'), value: w.viewedOrderVersion, label: `${w.channel} version` })) });
  }

  // a delay of 3 hours or more, the flight since flown, with no compensation looked at
  if (!has('COMPENSATION') && !has('GOODWILL_VOUCHER') && !has('COMPENSATION_UNASSESSED')) {
    const long = out.find((e) => e.type === 'FLIGHT_DELAY' && (e.facts?.delayMinutes ?? 0) >= 180);
    const flown = [...serviceItems(state)].some(({ si }) => si.serviceStatus === 'FLOWN');
    if (long && flown) events.push({ type: 'COMPENSATION_UNASSESSED', description: `${long.facts.flight} was delayed ${fmtDuration(long.facts.delayMinutes)}; the journey was completed and no compensation was assessed or offered.`, facts: { flight: long.facts.flight, arrivalDelayMinutes: long.facts.delayMinutes }, evidence: long.evidence.slice(0, 1) });
  }
  // a long delay on a flown flight with no compensation looked at
  if (!has('COMPENSATION') && !events.some((e) => e.type === 'COMPENSATION_UNASSESSED')) {
    for (const p of products(state).filter(isFlightSegment)) {
      const act = p.productAttributes?.categorySpecificAttributes?.arrival?.actualDateTime;
      const sch = arrTime(p);
      const mins = act && sch ? minutesBetween(sch, act) : null;
      if (mins != null && mins >= 180) {
        events.push({ type: 'COMPENSATION_UNASSESSED', description: `${flightLabel(p)} arrived ${fmtDuration(mins)} late; no compensation was assessed or offered.`, facts: { flight: flightLabel(p), arrivalDelayMinutes: mins }, evidence: [{ path: evPath(ctx.whereIs(`products[#${p.entityId}].productAttributes.categorySpecificAttributes.arrival.actualDateTime`), 'new', `products[#${p.entityId}].productAttributes.categorySpecificAttributes.arrival.actualDateTime`), value: act, label: 'Actual arrival' }] });
        break;
      }
    }
  }

  // compensation paid twice for the same event
  const comps = out.filter((e) => e.type === 'COMPENSATION');
  const byReason = new Map();
  for (const c of comps) { const k = c.facts?.reason || 'compensation'; if (byReason.has(k)) { c.facts.duplicate = true; events.push({ type: 'COMPENSATION_DUPLICATE', version: c.version, description: `${words(k)} compensation issued a second time for the same event (first in version ${byReason.get(k).version}).`, facts: { reason: k, amount: c.facts.amountEach ?? null }, evidence: c.evidence.slice(0, 1) }); } else byReason.set(k, c); }

  // the same item paid for twice
  const pays = state.paymentFunctions || [];
  const retryOf = (p) => p.attributeExtensions?.retryOfPaymentId ?? p.attributeExtensions?.retryOfPaymentRefId;
  const dup = pays.filter((p) => retryOf(p) && PAID_STATUS.test(p.paymentStatus || '') && PAID_STATUS.test(recordOf(state, 'paymentFunctions', retryOf(p))?.paymentStatus || ''));
  if (dup.length) {
    events.push({ type: 'DUPLICATE_CHARGE', description: `Charged twice: ${dup.map((p) => `${p.entityId} (${money(payAmount(p))}) retried ${retryOf(p)} although both were settled`).join('; ')}.`, facts: { count: dup.length, amount: dup.reduce((sum, p) => sum + (payAmount(p)?.amount || 0), 0) }, evidence: dup.flatMap((p) => [{ path: path('paymentFunctions', p.entityId, 'paymentStatus'), value: p.paymentStatus, label: `${p.entityId} status` }, { path: path('paymentFunctions', retryOf(p), 'paymentStatus'), value: recordOf(state, 'paymentFunctions', retryOf(p))?.paymentStatus, label: `${retryOf(p)} status` }]) });
  }

  // a reroute after the travel documents were checked for the old route
  const checks = (state.documentChecks || []).filter((d) => d.checkedAt);
  const reroute = out.filter((e) => e.type === 'REBOOKED' && e.facts?.rerouted);
  if (checks.length && reroute.length) {
    const lastCheck = checks.reduce((a, b) => (minutesBetween(a.checkedAt, b.checkedAt) > 0 ? b : a));
    const after = reroute.filter((e) => e.timestamp && minutesBetween(lastCheck.checkedAt, e.timestamp) > 0);
    if (after.length) events.push({ type: 'DOCUMENT_CHECK_OUTDATED', description: `Travel documents were last checked for ${lastCheck.itinerary || 'the original route'} (${(lastCheck.countries || []).join(', ')}) before the passenger was rerouted via ${after[0].facts.segments?.join(' + ') || after[0].facts.to}; no new check is recorded.`, facts: { checkedAt: lastCheck.checkedAt, itinerary: lastCheck.itinerary ?? null, countries: lastCheck.countries || [], newRoute: after[0].facts.segments || [after[0].facts.to] }, evidence: [{ path: path('documentChecks', lastCheck.entityId, 'checkedAt'), value: lastCheck.checkedAt, label: 'Last document check' }, ...after[0].evidence.slice(0, 1)] });
  }

  // connections declared on a journey ({ inboundFlightSegmentID, outboundFlightSegmentID, minimumConnectionMinutes })
  const segBySid = (sid) => products(state).find((p) => isFlightSegment(p) && p.productAttributes?.productSpecificAttributes?.flightSegmentID === sid);
  for (const p of products(state)) {
    for (const cx of p.attributeExtensions?.connections || []) {
      const from = segBySid(cx.inboundFlightSegmentID), to = segBySid(cx.outboundFlightSegmentID);
      if (!from || !to || !activeFlights.has(to.entityId) || has('MISSED_CONNECTION') || events.some((e) => e.type === 'MISSED_CONNECTION')) continue;
      const arr = from.productAttributes?.categorySpecificAttributes?.arrival;
      const fromArr = arr?.actualDateTime || arr?.estimatedDateTime || arr?.scheduledDateTime;
      if (!fromArr || !depTime(to)) continue;
      const gap = minutesBetween(fromArr, depTime(to));
      const min = cx.minimumConnectionMinutes ?? 45;
      if (gap < min) events.push({ type: 'MISSED_CONNECTION', description: `${flightLabel(from)} now arrives ${fromArr}, leaving ${fmtDuration(Math.max(gap, 0))} to make ${flightLabel(to)} at ${cx.locationCode || 'the connection'} (minimum ${min} min); the onward flight was not protected.`, facts: { airport: cx.locationCode ?? null, gapMinutes: gap, minimumMinutes: min, unprotected: true }, evidence: [{ path: evPath(ctx.whereIs(`products[#${from.entityId}].productAttributes.categorySpecificAttributes.arrival.scheduledDateTime`), 'new', `products[#${from.entityId}].productAttributes.categorySpecificAttributes.arrival.scheduledDateTime`), value: fromArr, label: 'Inbound arrival' }, { path: evPath(ctx.whereIs(`products[#${p.entityId}].attributeExtensions.connections`), 'new', `products[#${p.entityId}].attributeExtensions.connections`), value: JSON.stringify(cx), label: 'Connection' }] });
    }
  }

  // a refund still pending after the date it was promised for
  if (!has('REFUND_OVERDUE') && at) {
    for (const { oi, si } of serviceItems(state)) {
      const x = si.attributeExtensions || {};
      if (!x.refundReference || !/PENDING|REQUESTED|SUBMITTED/.test(si.serviceStatus || '') || x.refundCompletionDate) continue;
      const due = x.committedByDate || (x.refundRequestDate && x.quotedTimelineMaxDays != null ? addDays(x.refundRequestDate, x.quotedTimelineMaxDays, x.quotedTimelineBasis === 'BUSINESS_DAYS') : null);
      if (!due || minutesBetween(`${due.slice(0, 10)}T23:59:59Z`, at) <= 0) continue;
      events.push({ type: 'REFUND_OVERDUE', version: ctx.siSeen.get(`${oi.entityId}/${si.entityId}`) ?? lastV, description: `Refund ${x.refundReference}${x.refundAmount ? ` of ${money(x.refundAmount)}` : ''} was due by ${due.slice(0, 10)} and is still ${words(si.serviceStatus)}.`, facts: { refunds: 1, committedBy: due.slice(0, 10) }, evidence: [{ path: evPath(ctx.siSeen.get(`${oi.entityId}/${si.entityId}`) ?? lastV, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: si.serviceStatus, label: 'Refund status' }] });
      break;
    }
  }

  // a completed refund that left money owed back to the customer
  const bal = (state.orderBalances || [])[0];
  const refunds = out.filter((e) => e.type === 'REFUND' && !e.facts?.pending);
  if (bal && Number(bal.outstandingBalanceAmount) < 0 && refunds.length && !refunds.some((e) => e.facts.shortfall > 0) && ![...serviceItems(state)].some(({ si }) => si.attributeExtensions?.refundReference && /PENDING|REQUESTED|SUBMITTED/.test(si.serviceStatus || ''))) {
    const r = refunds[refunds.length - 1];
    Object.assign(r.facts, { shortfall: -Number(bal.outstandingBalanceAmount), fullEntitlement: false });
    r.description += ` The order still owes the customer ${(-Number(bal.outstandingBalanceAmount)).toFixed(2)}.`;
    r.evidence.push({ path: evPath(ctx.whereIs('orderBalances[#' + bal.entityId + '].outstandingBalanceAmount'), 'new', `orderBalances[#${bal.entityId}].outstandingBalanceAmount`), value: bal.outstandingBalanceAmount, label: 'Outstanding balance' });
  }

  // an order still live although nothing was ever collected for it
  const failedPay = out.find((e) => e.type === 'PAYMENT_FAILED');
  if (failedPay && !cancelledOrder && !(state.paymentFunctions || []).some((p) => PAID_STATUS.test(p.paymentStatus || ''))) failedPay.facts.nothingCollected = true;

  // a connection that no longer works after a delay, with the onward flight not protected
  for (const cx of state.connections || []) {
    const from = productById(state, cx.fromSegmentProductId);
    const to = productById(state, cx.toSegmentProductId);
    if (!from || !to || !activeFlights.has(to.entityId) || has('MISSED_CONNECTION')) continue;
    const arr = from.productAttributes?.categorySpecificAttributes?.arrival;
    const fromArr = arr?.actualDateTime || arr?.estimatedDateTime;
    if (!fromArr || !depTime(to)) continue;
    const gap = minutesBetween(fromArr, depTime(to));
    if (gap < (cx.minimumConnectionMinutes ?? 45)) {
      events.push({ type: 'MISSED_CONNECTION', description: `${flightLabel(from)} now arrives ${fromArr}, leaving ${fmtDuration(gap)} to make ${flightLabel(to)} at ${cx.airport || 'the connection'} (minimum ${cx.minimumConnectionMinutes ?? 45} min); the onward flight was not protected.`, facts: { airport: cx.airport ?? null, gapMinutes: gap, minimumMinutes: cx.minimumConnectionMinutes ?? null, unprotected: true }, evidence: [{ path: evPath(ctx.whereIs(`products[#${from.entityId}].productAttributes.categorySpecificAttributes.arrival`), 'new', `products[#${from.entityId}].productAttributes.categorySpecificAttributes.arrival`), value: JSON.stringify(arr), label: 'Arrival (estimated)' }] });
    }
  }
  return events;
}

/** Booked extras and special service requests still live on the order. */
function activeServices(o) {
  return [...serviceItems(o)].filter(({ oi, si }) => isBookedService(productById(o, relIds(si, 'PRODUCT')[0])) && oi.orderItemStatus !== 'CANCELLED' && !INACTIVE_SERVICE.test(si.serviceStatus || ''));
}

// Held seats that do not exist on the aircraft's new seat map ({ rows: "1-18", columns: [A, C, …] }).
function seatsOffMap(o, segId, map) {
  const [lo, hi] = String(map.rows || '').split('-').map(Number);
  const cols = new Set(map.columns || []);
  const out = [];
  for (const { si } of serviceItems(o)) {
    const seat = si.attributeExtensions?.seatNumber;
    if (!seat || INACTIVE_SERVICE.test(si.serviceStatus || '')) continue;
    const prod = productById(o, relIds(si, 'PRODUCT')[0]);
    if (relIds(si, 'PRODUCT')[0] !== segId && parentSegmentId(prod) !== segId) continue;
    const m = /^(\d+)([A-Z])$/.exec(seat);
    if (!m) continue;
    const row = Number(m[1]);
    if ((lo && hi && (row < lo || row > hi)) || (cols.size && !cols.has(m[2]))) out.push({ seat, kind: isFlightSegment(prod) ? 'standard' : serviceKind(prod, si) });
  }
  return out;
}

// Hours from a change to the departure of the flight it touches (a journey: its first segment).
function hoursToDeparture(o, p, at) {
  const full = productById(o, p.entityId) || p;
  const seg = isFlightSegment(full) ? full : products(o).filter((x) => isFlightSegment(x) && parentSegmentId(x) === p.entityId && depTime(x)).sort((a, b) => minutesBetween(depTime(b), depTime(a)))[0];
  const dep = seg && (depTime(p) || depTime(productById(o, seg.entityId) || seg));
  return dep && at ? Math.round(minutesBetween(at, dep) / 60) : null;
}

// ---------- production flags ----------
// Production orders mark what went wrong with attributeExtensions flags on products, service items,
// payments, fare components, travellers and the order itself, and with operational notes. These read
// them into the same event types the record lists produce; `seen` stops a defect being reported twice.
const NOTE_RULES = [
  { type: 'CASE_UNWORKED', re: /unassigned for|no agent (?:has )?picked|not picked up|sat (?:in the queue|there) .*(?:no one|nobody)/i },
  { type: 'NOTIFICATION_FAILED', re: /delivery status:? *(?:failed|undeliver)|number not (?:reachable|routable)|message bounced/i },
  { type: 'COMMITMENT_MISSED', re: /commitment .*not actioned|not actioned .*commitment|promised .*(?:never|not) (?:done|processed|happened)|no (?:refund|callback|confirmation|voucher)\b[^.]*(?:received|issued|recorded|found)|none issued|no rebooking was performed/i },
  { type: 'INFORMATION_INCONSISTENT', re: /conflicting (?:answers|information)|quoted a different|disputes? .*different figure|stale (?:schedule )?data|cached [^.]*(?:not|had not) refreshed/i },
  { type: 'PARTNER_UNRESOLVED', re: /retried [^.]*\(\d{2,} attempts\)|no (?:alert or )?escalation (?:was )?raised/i, facts: { retryLoop: true } },
  { type: 'PARTNER_UNRESOLVED', re: /did not match the passport|was malformed|submission was rejected|entitlements [^.]*not recognised/i, facts: { dataQuality: true } },
  { type: 'PARTNER_UNRESOLVED', re: /(?:confirmation|message|response)[^.]* could not be processed|failed (?:to )?process(?:ing)? [^.]*(?:confirmation|message)|unrecognised segment reference/i },
  { type: 'SERVICE_UNFULFILLABLE', re: /charged but not (?:provided|delivered)|paid (?:for )?but (?:not|never) (?:provided|delivered|received)/i },
  { type: 'TICKET_NOT_REISSUED', re: /no reissue (?:was )?performed|coupons?(?:\(s\))? still show/i },
  { type: 'ORPHANED_SERVICE', re: /no active segment to attach|linked to (?:a )?(?:cancelled|replaced) segment/i },
];

function flagEvents(v, patch, before, ctx, versionEvents, notes) {
  const out = [];
  ctx.flagged = ctx.flagged || new Set();
  const once = (key, e) => { if (ctx.flagged.has(key)) return; ctx.flagged.add(key); out.push(e); };
  const have = (type) => versionEvents.some((e) => e.type === type) || out.some((e) => e.type === type);
  const after = { ...before, products: [...products(before).map((p) => ({ ...p, ...(productById(patch, p.entityId) || {}) })), ...products(patch).filter((p) => !productById(before, p.entityId))], individuals: before.individuals || patch.individuals };
  const ev = (rel, value, label) => ({ path: evPath(v, 'new', rel), value, label });

  // flight segments
  for (const p of products(patch)) {
    const x = p.attributeExtensions || {};
    const base = `products[#${p.entityId}].attributeExtensions`;
    const label = flightLabel(productById(after, p.entityId) || p);
    if (x.involuntaryRerouteInd) for (const e of versionEvents.filter((e) => e.type === 'REBOOKED')) e.facts.rerouted = true;
    if (x.involuntaryRerouteInd && (x.passengerRequestedInd === false || /NOT_REQUESTED|REJECTED|DECLINED/.test(x.passengerAcceptanceStatus || ''))) for (const e of versionEvents.filter((e) => e.type === 'REBOOKED')) e.facts.rerouteWithoutChoice = true;
    if (x.involuntaryDowngradeInd && x.passengerConsentInd !== true && !have('CABIN_DOWNGRADE')) once(`dgp/${p.entityId}`, { type: 'CABIN_DOWNGRADE', description: `Passengers on ${label} were moved down from the ${x.previousCabinTypeCode ? `${x.previousCabinTypeCode} ` : ''}cabin by the airline, without consent${x.downgradeRefundRaisedInd === false ? '; no refund of the difference was raised' : ''}.`, facts: { from: x.previousCabinTypeCode ?? null, refundRaised: x.downgradeRefundRaisedInd ?? null }, evidence: [ev(`${base}.involuntaryDowngradeInd`, true, 'Involuntary downgrade')] });
    if (/REJECT/.test(x.fqtvTransmissionStatus || '') || x.loyaltyTierRecognisedByOperatingCarrierInd === false) once(`fqtv/${p.entityId}`, { type: 'PARTNER_UNRESOLVED', description: `Frequent flyer data for ${label} was rejected by the operating carrier${x.fqtvRejectionReasonCode ? ` (${words(x.fqtvRejectionReasonCode)})` : ''}, so tier benefits will not be recognised.`, facts: { count: 1, dataQuality: true }, evidence: [ev(`${base}.${x.fqtvTransmissionStatus ? 'fqtvTransmissionStatus' : 'loyaltyTierRecognisedByOperatingCarrierInd'}`, x.fqtvTransmissionStatus ?? false, 'Frequent flyer data')] });
    if (x.seatReassignmentPerformedInd === false && x.seatMap) {
      const lost = seatsOffMap(after, p.entityId, x.seatMap);
      if (lost.length && !have('ANCILLARY_FAILED')) once(`seatmap/${p.entityId}`, { type: 'ANCILLARY_FAILED', title: 'Seats lost in an aircraft change', description: `${label} now has seats ${x.seatMap.rows || '?'} ${(x.seatMap.columns || []).join('')}; held seat(s) ${lost.map((l) => l.seat).join(', ')} no longer exist and no new seats were assigned.`, facts: { count: lost.length, seatsLost: true, kinds: lost.map((l) => l.kind), worst: worstKind(lost.map((l) => l.kind)) }, evidence: [ev(`${base}.seatReassignmentPerformedInd`, false, 'Seats reassigned')] });
    }
    if (x.connectionBrokenInd && !have('MISSED_CONNECTION')) once(`cx/${p.entityId}`, { type: 'MISSED_CONNECTION', description: `Connection onto ${label} broken: ${x.availableConnectionMinutes ?? '?'} min available against a ${x.minimumConnectionMinutes ?? '?'} min minimum, and the onward flight was not protected.`, facts: { gapMinutes: x.availableConnectionMinutes ?? null, minimumMinutes: x.minimumConnectionMinutes ?? null, unprotected: true }, evidence: [ev(`${base}.connectionBrokenInd`, true, 'Connection broken')] });
    if (x.overnightRebookInd || x.unsociableHourInd) {
      for (const e of versionEvents.filter((e) => e.type === 'REBOOKED')) Object.assign(e.facts, { overnight: e.facts.overnight || !!x.overnightRebookInd, unsociable: e.facts.unsociable || !!x.unsociableHourInd });
      if (x.hotelOfferedInd === false && !have('CARE_MISSING') && !have('CARE_PROVIDED')) once(`care/${p.entityId}`, { type: 'CARE_MISSING', description: `Passengers were rebooked onto ${label}${x.overnightRebookInd ? ' the next day' : ' at an unsociable hour'} and no hotel was offered.`, facts: { flight: label, overnight: !!x.overnightRebookInd, strandedAtAirport: ctx.checkedIn.size > 0 }, evidence: [ev(`${base}.hotelOfferedInd`, false, 'Hotel offered')] });
    }
    const unreached = x.passengerNotifiedInd === false || /FAIL|UNDELIVER|BOUNCE/.test(x.notificationDeliveryStatus || '');
    if ((x.scheduleChangeInd || x.cancelledInd || x.delayInd) && unreached) {
      const what = x.cancelledInd ? 'cancellation of' : x.delayInd ? 'delay to' : 'schedule change to';
      const hours = hoursToDeparture(after, p, patch.lastModifiedInfo?.dateTime);
      once(`notify/${p.entityId}`, { type: 'NOTIFICATION_FAILED', description: `The customer was not told about the ${what} ${label}${x.notificationDeliveryStatus ? ` (message ${words(x.notificationDeliveryStatus)})` : ''}${x.scheduleChangeFlagRaisedInd === false ? '; the change was never flagged for action' : ''}${hours != null ? `, ${fmtDuration(hours * 60)} before departure` : ''}.`, facts: { triggers: [x.cancelledInd ? 'CANCELLATION' : x.delayInd ? 'DELAY' : 'SCHEDULE_CHANGE'], disruption: true, urgent: hours == null || hours <= 72, hoursToDeparture: hours, notFlagged: x.scheduleChangeFlagRaisedInd === false }, evidence: [ev(`${base}.${x.passengerNotifiedInd === false ? 'passengerNotifiedInd' : 'notificationDeliveryStatus'}`, x.passengerNotifiedInd === false ? false : x.notificationDeliveryStatus, 'Passenger notified')] });
    }
    if (x.compensationAssessedInd === false) once(`comp/${p.entityId}`, { type: 'COMPENSATION_UNASSESSED', description: `${label}: compensation under ${x.regulatoryRegime || 'the applicable rules'} was not assessed.`, facts: { flight: label, regime: x.regulatoryRegime ?? null }, evidence: [ev(`${base}.compensationAssessedInd`, false, 'Compensation assessed')] });
    const transit = x.transitCountryCode ? [x.transitCountryCode] : x.newTransitCountryCodes || [];
    if (x.transitDocumentCheckPerformedInd === false || (x.documentRecheckPerformedInd === false && transit.length)) once(`doc/${p.entityId}`, { type: 'DOCUMENT_CHECK_OUTDATED', description: `Passengers rerouted on ${label} without a new travel document check${transit.length ? ` for ${transit.join(', ')}` : ''}.`, facts: { countries: transit }, evidence: [ev(`${base}.${x.transitDocumentCheckPerformedInd === false ? 'transitDocumentCheckPerformedInd' : 'documentRecheckPerformedInd'}`, false, 'Document check')] });
  }

  // service items
  const dupComp = new Set();
  for (const { oi, si } of serviceItems(patch)) {
    const x = si.attributeExtensions || {};
    const base = `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}]`;
    const old = findServiceItem(before, oi.entityId, si.entityId);
    const status = si.serviceStatus ?? old?.serviceStatus;
    const p = productById(after, relIds(si, 'PRODUCT')[0] ?? relIds(old, 'PRODUCT')[0]);
    const who = paxName(after, relIds(si, 'INDIVIDUAL')[0] ?? relIds(old, 'INDIVIDUAL')[0]);
    const mx = { ...(old?.attributeExtensions || {}), ...x };
    // a held seat the new aircraft no longer has: the order marks it INVALIDATED (e.g. SEAT_MAP_CHANGE)
    // instead of moving it to an equivalent seat. One event per version, however many seats.
    if (status === 'INVALIDATED' && old && old.serviceStatus !== 'INVALIDATED' && isBookedService(p)) {
      let e = out.find((x) => x.facts?.invalidated);
      if (!e && !have('ANCILLARY_FAILED')) {
        const seg = productById(before, parentSegmentId(p)) || productById(after, parentSegmentId(p));
        e = { type: 'ANCILLARY_FAILED', title: 'Seats lost in an aircraft change', description: '', facts: { count: 0, seatsLost: true, invalidated: true, flight: seg ? flightLabel(seg) : null, reason: x.invalidationReasonCode ?? null, kinds: [], seats: [] }, evidence: [] };
        out.push(e);
      }
      if (e) {
        const f = e.facts;
        const seat = x.previousSeatNumber || p?.productAttributes?.productSpecificAttributes?.seatNumber;
        f.count++; f.kinds.push(serviceKind(p, old)); f.worst = worstKind(f.kinds);
        if (seat) f.seats.push(seat);
        e.evidence.push(ev(`${base}.serviceStatus`, 'INVALIDATED', 'Service status'));
        e.description = `${f.count} held seat(s)${f.seats.length ? ` (${f.seats.join(', ')})` : ''}${f.flight ? ` on ${f.flight}` : ''} invalidated${f.reason ? ` (${words(f.reason)})` : ''}: the new aircraft has no such seat and none was assigned in its place.`;
      }
    }
    if (x.checkedInInd) ctx.checkedIn.add(`${relIds(si, 'INDIVIDUAL')[0] ?? relIds(old, 'INDIVIDUAL')[0]}/${relIds(si, 'PRODUCT')[0] ?? relIds(old, 'PRODUCT')[0]}`);
    if (/DENIED/.test(x.boardingStatus || '') && !/DENIED/.test(old?.attributeExtensions?.boardingStatus || '') && !have('DENIED_BOARDING')) {
      const involuntary = /INVOLUNTARY/.test(x.boardingStatus) || !/VOLUNTARY/.test(x.boardingStatus);
      once(`dbx/${v}`, { type: 'DENIED_BOARDING', description: `${who} ${involuntary ? 'was denied boarding' : 'volunteered to give up their seat'} on ${flightLabel(p)}${x.deniedBoardingReasonCode ? ` (${words(x.deniedBoardingReasonCode)}${x.oversoldSeats ? `, oversold by ${x.oversoldSeats}` : ''})` : ''}.`, facts: { involuntary, checkedIn: !!mx.checkedInInd, reason: x.deniedBoardingReasonCode ?? null }, evidence: [ev(`${base}.attributeExtensions.boardingStatus`, x.boardingStatus, 'Boarding status')] });
    }
    if (si.serviceStatus === 'UNABLE_TO_FULFIL' || x.fulfilmentFailureReasonCode) once(`unf/${oi.entityId}/${si.entityId}`, { type: 'SERVICE_UNFULFILLABLE', description: `${serviceLabel(p)} sold to ${who} cannot be delivered${x.fulfilmentFailureReasonCode ? ` (${words(x.fulfilmentFailureReasonCode)})` : ''}${x.inventoryValidationPerformedInd === false ? '; it was never checked against the flight at sale' : ''}.`, facts: { service: serviceLabel(p), reason: x.fulfilmentFailureReasonCode ?? null, paid: serviceKind(p, si) === 'paid' }, evidence: [ev(`${base}.serviceStatus`, si.serviceStatus, 'Service status')].filter((e) => e.value !== undefined) });
    if (x.travellerActiveInOrderInd === false || (x.expectedOrderRefId && x.orderRefId && x.expectedOrderRefId !== x.orderRefId)) once(`orph/${oi.entityId}/${si.entityId}`, { type: 'ORPHANED_SERVICE', description: `${serviceLabel(p)} for ${who} still points to order ${x.orderRefId || '?'}${x.expectedOrderRefId ? ` instead of ${x.expectedOrderRefId}` : ''}${x.travellerActiveInOrderInd === false ? ', where the traveller is no longer active' : ''}.`, facts: { count: 1, externalOrderRef: x.orderRefId ?? null }, evidence: [ev(`${base}.attributeExtensions.orderRefId`, x.orderRefId, 'Order reference')] });
    if (x.involuntaryDowngradeInd && x.passengerConsentInd !== true && !have('CABIN_DOWNGRADE')) once(`dg/${oi.entityId}`, { type: 'CABIN_DOWNGRADE', description: `${who} was moved from cabin ${x.bookedCabinCode || '?'} to ${x.assignedCabinCode || '?'} by the airline${x.downgradeReasonCode ? ` (${words(x.downgradeReasonCode)})` : ''}, without consent.`, facts: { from: x.bookedCabinCode ?? null, to: x.assignedCabinCode ?? null, reason: x.downgradeReasonCode ?? null }, evidence: [ev(`${base}.attributeExtensions.involuntaryDowngradeInd`, true, 'Involuntary downgrade')] });
    if (status === 'DENIED_BOARDING' && si.serviceStatus && !have('DENIED_BOARDING')) {
      const involuntary = x.deniedBoardingTypeCode !== 'VOLUNTARY';
      once(`db/${v}`, { type: 'DENIED_BOARDING', description: `${who} ${involuntary ? 'was denied boarding' : 'volunteered to give up their seat'} on ${flightLabel(productById(after, parentSegmentId(p)) || p)}${x.oversaleCount ? ` (flight oversold by ${x.oversaleCount})` : ''}.`, facts: { involuntary, checkedIn: !!x.checkedInInd }, evidence: [ev(`${base}.serviceStatus`, 'DENIED_BOARDING', 'Service status')] });
    }
    if (x.allowanceReducedInd && !have('FARE_CONDITIONS_WORSENED')) once(`bag/${v}`, { type: 'FARE_CONDITIONS_WORSENED', description: `${who}'s baggage allowance was reduced from ${x.originalAllowancePieces ?? '?'} pieces when the fare was mapped from ${x.mappedFromFareBasis || '?'} to ${x.mappedToFareBasis || '?'}.`, facts: { bagsBefore: x.originalAllowancePieces ?? null, changes: ['bags'] }, evidence: [ev(`${base}.attributeExtensions.allowanceReducedInd`, true, 'Allowance reduced')] });
    const retries = x.retryCount ?? x.partnerRequestAttempts ?? 0;
    const lastAnswer = x.lastResponse ?? x.lastError ?? '';
    const partner = x.slaBreachedInd ? `unconfirmed by the partner for ${x.hoursPending ?? '?'}h against a ${x.confirmationSlaHours ?? '?'}h target (${words(x.lastPartnerMessageStatus || 'no answer')})`
      : x.fulfilmentStatus === 'UNKNOWN' || x.deliveryStatus === 'UNKNOWN' ? `status unknown after ${x.partnerStatusQueryAttempts ?? '?'} queries to ${x.partnerSystem || x.partnerStatusQueryCarrierCode || 'the partner'} (${words(x.lastQueryResult || x.partnerStatusQueryResult || 'no answer')})`
      : retries >= 3 && !/^(OK|ACK|CONFIRMED|SUCCESS)/.test(lastAnswer) && !/^(CONFIRMED|HK|ACCEPTED)$/.test(x.transferConfirmationStatus || '') ? `${words(x.partnerMessageType || 'request')} retried ${retries} times${x.escalatedInd === false ? ' without escalation' : ''} (${lastAnswer ? words(lastAnswer) : 'no answer'})` : null;
    if (partner) once(`pm/${oi.entityId}/${si.entityId}`, { type: 'PARTNER_UNRESOLVED', description: `${serviceLabel(p)} for ${who}: ${partner}.`, facts: { count: 1, retryLoop: retries >= 10 && x.escalatedInd !== true, attempts: retries || x.partnerStatusQueryAttempts || null }, evidence: [ev(`${base}.attributeExtensions`, JSON.stringify(x), 'Partner status')] });
    // the same event (eventReference, or the flight it happened on) paid out again under a new reference
    const eventKey = x.eventReference || (x.compensationReference || x.compensationAmount ? mx.eventFlightSegmentID : null);
    if (eventKey && (mx.compensationAmount || mx.voucherAmount)) {
      const prior = ctx.compRefs?.get(eventKey);
      const newPayout = prior && (x.compensationReference ? x.compensationReference !== prior.ref : true);
      if (prior && prior.v < v && newPayout && mx.priorPayoutCheckPerformedInd !== true) dupComp.add(eventKey);
      (ctx.compRefs = ctx.compRefs || new Map()).set(eventKey, prior ? { v: prior.v, ref: x.compensationReference ?? prior.ref } : { v, ref: x.compensationReference ?? null });
    }
  }
  for (const ref of dupComp) {
    for (const e of versionEvents.filter((e) => e.type === 'COMPENSATION' || e.type === 'GOODWILL_VOUCHER')) e.facts.duplicate = true;
    once(`dupc/${ref}`, { type: 'COMPENSATION_DUPLICATE', description: `Compensation for ${ref} issued again (first in version ${ctx.compRefs.get(ref).v}), with no check for an earlier payout.`, facts: { reason: ref }, evidence: [ev('orderItems', ref, 'Event reference')] });
  }

  // payments: ticketed before the money was settled
  for (const r of patch.paymentFunctions || []) if (r.attributeExtensions?.ticketedBeforeSettlementInd) ctx.ticketed = true;

  // fare repriced during an involuntary rebook, without telling the customer
  const fc = (patch.fareComponents || []).find((f) => f.attributeExtensions?.repricedDuringInvoluntaryRebookInd && f.attributeExtensions?.fareAttributeChangeNotifiedInd === false);
  if (fc && !have('FARE_CONDITIONS_WORSENED')) once(`fc/${v}`, { type: 'FARE_CONDITIONS_WORSENED', description: 'The fare was repriced during the involuntary rebooking and the changed fare conditions were not communicated.', facts: { changes: ['repriced'], notified: false }, evidence: [ev(`fareComponents[#${fc.entityId}].attributeExtensions.repricedDuringInvoluntaryRebookInd`, true, 'Repriced')] });

  // fare rules or allowance made worse while the airline moved the passenger
  const involuntaryNow = products(patch).some((p) => { const x = p.attributeExtensions || {}; return x.involuntaryRebookInd || x.involuntaryRerouteInd || x.scheduleChangeRebookInd; }) || versionEvents.some((e) => e.type === 'REBOOKED' && e.facts?.afterCancellation);
  if (involuntaryNow && !have('FARE_CONDITIONS_WORSENED')) {
    const worse = [];
    let at = null;
    for (const r of patch.orderRules || []) {
      const old = recordOf(before, 'orderRules', r.entityId);
      if (!old) continue;
      const kind = words(r.typeOfRestriction || old.typeOfRestriction || 'change');
      const fee = r.feeAmount?.amount, was = old.feeAmount?.amount;
      if (fee != null && was != null && fee > was) { worse.push(`${kind} fee ${was} to ${fee}`); at = at || `orderRules[#${r.entityId}].feeAmount.amount`; }
      if (String(r.refundDescription) === 'false' && String(old.refundDescription) === 'true') { worse.push('no longer refundable'); at = at || `orderRules[#${r.entityId}].refundDescription`; }
      if (r.allowedModificationInd === false && old.allowedModificationInd === true) { worse.push(`${kind} no longer allowed`); at = at || `orderRules[#${r.entityId}].allowedModificationInd`; }
    }
    for (const f of patch.fareComponents || []) {
      const now = f.attributeExtensions?.freeBaggageAllowance?.pieces, was = recordOf(before, 'fareComponents', f.entityId)?.attributeExtensions?.freeBaggageAllowance?.pieces;
      if (now != null && was != null && now < was) { worse.push(`bag allowance ${was} to ${now} piece(s)`); at = at || `fareComponents[#${f.entityId}].attributeExtensions.freeBaggageAllowance.pieces`; }
    }
    if (worse.length) once(`fw/${v}`, { type: 'FARE_CONDITIONS_WORSENED', description: `While the airline moved the passenger, the fare conditions got worse: ${worse.join('; ')}.`, facts: { changes: worse }, evidence: [ev(at, worse[0], 'Fare conditions')] });
  }

  // a change fee or fare difference collected for a move the airline caused
  for (const r of patch.paymentFunctions || []) {
    if (recordOf(before, 'paymentFunctions', r.entityId) || !/CHANGE_FEE|FARE_DIFFERENCE|PENALTY|REISSUE_FEE|REBOOKING_FEE/.test(r.paymentPurpose || '') || have('CHANGE_FEE_CHARGED')) continue;
    if (FAILED_PAYMENT.test(r.paymentStatus || '')) continue;
    const airlineCaused = ctx.cancelled.size > 0 || ctx.disruptionSeen;
    once(`fee/${r.entityId}`, { type: 'CHANGE_FEE_CHARGED', description: `${payAmount(r) ? money(payAmount(r)) : 'A charge'} collected as ${words(r.paymentPurpose)}${airlineCaused ? ' after the airline had disrupted the booking' : ''}.`, facts: { charged: payAmount(r)?.amount ?? null, trigger: r.paymentPurpose, airlineCaused }, evidence: [ev(`paymentFunctions[#${r.entityId}].paymentPurpose`, r.paymentPurpose, 'Payment purpose')] });
  }

  // traveller data that fails validation
  const badData = (patch.individuals || []).find((i) => i.attributeExtensions?.formatValidInd === false);
  if (badData) once(`dq/${badData.entityId}`, { type: 'PARTNER_UNRESOLVED', description: `Data for ${paxName(after, badData.entityId)} fails format validation, so partners reject it.`, facts: { count: 1, dataQuality: true }, evidence: [ev(`individuals[#${badData.entityId}].attributeExtensions.formatValidInd`, false, 'Format valid')] });

  // an order change applied only in part
  const tx = patch.attributeExtensions?.transactionState;
  if (tx && /PARTIAL|FAILED|STUCK|INCOMPLETE/.test(tx) && !have('TRANSACTION_STUCK')) once(`tx/${patch.attributeExtensions.transactionId || v}`, { type: 'TRANSACTION_STUCK', description: `Order change ${patch.attributeExtensions.transactionId || ''} ${words(tx)}${patch.attributeExtensions.failedStep ? ` at ${words(patch.attributeExtensions.failedStep)}` : ''}${patch.attributeExtensions.autoRecoveryAttemptedInd === false ? '; no automatic recovery was attempted' : ''}.`, facts: { failedStep: patch.attributeExtensions.failedStep ?? null, retryScheduled: patch.attributeExtensions.autoRecoveryAttemptedInd ?? null }, evidence: [ev('attributeExtensions.transactionState', tx, 'Transaction state')] });

  // what notes record in their attributeExtensions: promises, work items, the order version an agent saw
  for (const n of notes || []) {
    const x = n.attributeExtensions || {};
    const at = ev(`orderNotes[#${n.entityId}].attributeExtensions`, JSON.stringify(x), `${n.noteType || 'note'} details`);
    if (x.commitmentType && x.commitmentDueDateTime) (ctx.noteCommitments = ctx.noteCommitments || []).push({ v, type: x.commitmentType, due: x.commitmentDueDateTime, caseId: x.caseId ?? null, evidence: at });
    if (x.caseStatus) (ctx.noteCases = ctx.noteCases || new Map()).set(x.caseId || `note-${v}`, { v, ts: n.timeStamp || patch.lastModifiedInfo?.dateTime, status: x.caseStatus, assigned: x.assignedAgentId ?? null, priority: x.priority, category: x.caseCategory, target: x.targetResponseMinutes, evidence: at });
    if (x.caseId && !x.caseStatus && ctx.noteCases?.has(x.caseId)) ctx.noteCases.get(x.caseId).status = 'WORKED';
    if (x.caseId) (ctx.caseNotes = ctx.caseNotes || []).push({ v, caseId: x.caseId });
    if (x.orderVersionViewed != null && x.orderVersionViewed < v - 1 && !have('INFORMATION_INCONSISTENT')) once(`stale/${v}`, { type: 'INFORMATION_INCONSISTENT', description: `${x.channelCode ? `${words(x.channelCode)} ` : ''}answered the customer from order version ${x.orderVersionViewed}${x.dataSource ? ` (${words(x.dataSource)})` : ''} although the order was already at version ${v - 1}: "${n.noteContent}"`, facts: { channel: x.channelCode ?? null, staleVersion: x.orderVersionViewed, source: x.dataSource ?? null }, evidence: [ev(`orderNotes[#${n.entityId}].attributeExtensions.orderVersionViewed`, x.orderVersionViewed, 'Order version viewed')] });
  }

  // what operational notes report
  for (const n of notes || []) {
    for (const rule of NOTE_RULES) {
      if (!rule.re.test(n.noteContent || '') || have(rule.type)) continue;
      once(`note/${rule.type}`, { type: rule.type, description: `${n.noteContent}`, facts: { fromNote: true, disruption: rule.type === 'NOTIFICATION_FAILED' ? /cancel|delay|schedule|disrupt/i.test(n.noteContent) : undefined, count: 1, ...(rule.facts || {}) }, evidence: [ev(`orderNotes[#${n.entityId}].noteContent`, n.noteContent, `${n.noteType} note`)] });
    }
  }
  return out;
}
