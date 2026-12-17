// Turns a raw order history (versioned change operations) into a normalised, evidence-backed
// event timeline. Deterministic: the same input always gives the same events. Both the frontier
// model and the offline engine score these events, so every score is anchored to real fields.

import { getVersions, mergeInto, clone, evPath, minutesBetween, fmtDuration, money } from './util.js';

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
  OTHER_CHANGE: { label: 'Other order change', category: 'admin' },
};

const DISRUPTIVE = new Set(['FLIGHT_DELAY', 'SCHEDULE_CHANGE', 'FLIGHT_CANCELLED', 'MISSED_CONNECTION', 'SEGMENT_CANCELLED', 'ANCILLARY_FAILED', 'DISRUPTION_WAIVER', 'CARE_MISSING', 'REFUND_OVERDUE']);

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
const flightNumber = (p) => p?.productAttributes?.productSpecificAttributes?.marketingCarrierInfo?.marketingCarrierNumberText;
const depTime = (p) => p?.productAttributes?.categorySpecificAttributes?.dep?.scheduledDateTime;
const arrTime = (p) => p?.productAttributes?.categorySpecificAttributes?.arrival?.scheduledDateTime;
const daysBetween = (a, b) => (a && b ? Math.round(minutesBetween(a, b) / 1440) : null);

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
  const ctx = { disruptionSeen: false, callCount: 0, firstDisruptionAt: null, cancelled: new Map(), reportedLost: new Set(), siSeen: new Map() };

  for (const group of versions) {
    const v = group.orderVersionNumber;
    for (const op of group.changeOperation || []) {
      const patch = op?.new?.order || {};
      const before = clone(state);
      const ts = patch?.lastModifiedInfo?.dateTime || patch?.createdInfo?.dateTime || null;
      const notes = patch.orderNotes || [];
      ctx.oldPatch = op?.old?.order || {};
      const events = op.changeTypeCode === 'CREATE' ? createEvents(v, patch) : modifyEvents(v, patch, before, ctx, notes);
      mergeInto(state, patch);
      postProcess(v, patch, before, state, events, ctx, notes);
      for (const { oi, si } of serviceItems(patch)) ctx.siSeen.set(`${oi.entityId}/${si.entityId}`, v);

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
      const mins = ext.delayMinutes ?? (depTime(p) && depTime(prev) ? minutesBetween(depTime(prev), depTime(p)) : null);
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
      ctx.cancelled.set(p.entityId, { version: v, dep, arr: arrTime(prev) });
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
      const old = replaces ? productById(before, replaces.productRefIds?.[0]) : null;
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
          f.overnight = f.overnight || !!segExt.overnightRebookInd;
          f.unsociable = f.unsociable || !!segExt.unsociableHourInd;
          existing.description = `${existing.facts.passengersText} rerouted from cancelled ${f.from} via ${f.segments.join(' + ')}${f.arrivalDelayMinutes != null ? `, arriving ${fmtDuration(f.arrivalDelayMinutes)} later than planned` : ''}.`;
          if (segEv.value !== undefined) existing.evidence.push(segEv);
          continue;
        }
        const arrivalDelayMinutes = arrTime(p) && cancelledOld.arr ? minutesBetween(cancelledOld.arr, arrTime(p)) : null;
        const passengersText = paxList.length ? paxList.join(' & ') : 'Passengers';
        const sameUpdate = cancelledOld.version === v;
        const e = attachNotes({
          type: 'REBOOKED',
          description: `${passengersText} moved by the airline from cancelled ${flightLabel(old)} to ${flightLabel(p)} departing ${depTime(p)}${arrivalDelayMinutes != null ? `, arriving ${fmtDuration(arrivalDelayMinutes)} later than planned` : ''}${sameUpdate ? ', in the same update as the cancellation' : ''}.`,
          facts: {
            from: flightLabel(old), to: flightLabel(p), segments: [flightLabel(p)], newDeparture: depTime(p), oldDeparture: depTime(old),
            voluntary: false, underWaiver: !!ctx.waiverSeen, followsDisruption: true, afterCancellation: true, sameUpdate,
            rerouted: !!segExt.involuntaryRerouteInd, arrivalDelayMinutes, overnight: !!segExt.overnightRebookInd, unsociable: !!segExt.unsociableHourInd, passengersText,
          },
          evidence: [
            segEv,
            { path: evPath(v, 'new', `${base}.productRelationships[${relIdx}].relationshipType`), value: 'REPLACES', label: `Replaces product ${old.entityId}` },
            ...(segExt.overnightRebookInd !== undefined ? [{ path: evPath(v, 'new', `${base}.attributeExtensions.overnightRebookInd`), value: segExt.overnightRebookInd, label: 'Overnight rebooking' }] : []),
            ...(segExt.unsociableHourInd !== undefined ? [{ path: evPath(v, 'new', `${base}.attributeExtensions.unsociableHourInd`), value: segExt.unsociableHourInd, label: 'Unsociable hour' }] : []),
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
        const amt = exts[0]?.voucherAmount ? money(exts[0].voucherAmount) : null;
        events.push(attachNotes({
          type,
          description: `${desc || sub} issued to ${paxList.join(' & ') || 'passengers'}${amt ? ` — ${amt} each` : ''}${exts[0]?.expiryDate ? `, valid until ${exts[0].expiryDate}` : ''}${exts[0]?.redemptionStatus ? ` (${exts[0].redemptionStatus.toLowerCase()})` : ''}.`,
          facts: { subType: sub, reason: p.productAttributes?.categorySpecificAttributes?.compensationReasonCode, recipients: paxList.length, amountEach: exts[0]?.voucherAmount?.amount ?? null, currency: exts[0]?.voucherAmount?.currencyCode ?? null, expiry: exts[0]?.expiryDate ?? null, codes: exts.map((x) => x.voucherCode).filter(Boolean), valid: exts.every((x) => x.isValidInd !== false) },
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
    events.push(attachNotes({ type: 'ANCILLARY_FAILED', description: `${ancFailed.length} paid ancillary service(s) not delivered (${ancFailed.map((x) => x.prod?.productSubType).join(', ')}).`, facts: { count: ancFailed.length }, evidence: ancFailed.map(({ oi, si }) => ({ path: evPath(v, 'new', `orderItems[#${oi.entityId}].serviceItems[#${si.entityId}].serviceStatus`), value: si.serviceStatus })) }));
  }
  if (transferred.length) {
    const names = [...new Set(transferred.map(({ prod }) => serviceLabel(prod)))];
    events.push(attachNotes({
      type: 'ANCILLARY_TRANSFERRED',
      description: `${transferred.length} booked service(s) carried over to the replacement flight (${names.join(', ')}).`,
      facts: { count: transferred.length, services: names },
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
      facts: { count: unconfirmed.length, unconfirmed: true, services: names },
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
        chasing: /check(ing)? on|status|again|follow(ing)?[- ]up|chase|still waiting|no update/i.test(text),
        disruptionContext: ctx.disruptionSeen || ctx.waiverSeen || /delay|cancel|missed|disrupt|refund|compensat/i.test(text),
        initiatedChange: events.some((e) => e !== undefined && ['REBOOKED', 'ANCILLARY_ADDED', 'ORDER_CANCELLED', 'CONTACT_UPDATED'].includes(e.type)),
        agent: n.userId,
      },
      evidence: [{ path: evPath(v, 'new', `orderNotes[#${n.entityId}].noteContent`), value: text, label: 'Call note' }],
    });
  }
  return events;
}

function postProcess(v, patch, before, state, events, ctx, notes) {
  // Booked services (extras and special requests) on a flight the carrier cancelled: once the
  // passengers are rebooked, each must be carried over, refunded or replaced, or it was lost.
  if (events.some((e) => e.type === 'REBOOKED' && e.facts?.afterCancellation)) {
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
        facts: { count: lost.length, lostInRebooking: true, services: [...new Set(names)], specialAssistance: lost.some(({ si }) => productById(state, relIds(si, 'PRODUCT')[0])?.productCategory === 'SSR') },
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
