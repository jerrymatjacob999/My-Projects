// Offline scoring engine. Transparent, deterministic points per event, plus learned memory.
// Used when no model is configured, in tests and the CLI, and as the reference the
// frontier model is compared against.

import { clamp, bandFor, fmtDuration } from './util.js';
import { EVENT_TYPES } from './extractor.js';

export const BASELINE = 80;

function delayPoints(mins) {
  const m = Math.abs(mins ?? 0);
  if (m < 30) return -2;
  if (m < 60) return -4;
  if (m < 120) return -7;
  if (m < 180) return -10;
  return -14;
}

// Points for cancellations and how they were recovered. A plain cancellation, even with a
// rebooking, stays a poor experience; it recovers to Good only with clear evidence of care:
// rebooked at once, every booked service carried over, hotel and meals, or a full refund.
export const CANCELLATION = {
  cancelled: -18,
  shortNoticeHours: 24, shortNotice: -3,
  longNoticeHours: 14 * 24, longNotice: 3,
  rebooked: 2,
  sameUpdate: 2,
  rerouted: -3,
  unsociable: -2,
  carriedOver: 3,
  lostService: -6,
  careProvided: 6,
  careMissing: -8,
  refundPending: 2,
  refundShort: -8,
  refundFull: 2,
  refundOverdue: -10,
};

/** Base points for one event before memory is applied. Returns factors that sum to the impact. */
export function basePoints(e) {
  const f = e.facts || {};
  const F = [];
  const add = (points, label) => F.push({ points, label });
  switch (e.type) {
    case 'BOOKING_CREATED': add(0, 'Booking created: neutral starting point'); break;
    case 'ANCILLARIES_AT_BOOKING': add(2, `${f.count} ancillaries chosen up front: a personalised trip`); break;
    case 'ANCILLARY_ADDED': add(1, 'Customer bought an extra service: engaged and personalised'); break;
    case 'ANCILLARY_TRANSFERRED': add(CANCELLATION.carriedOver, 'Booked services carried over to the new flight: nothing lost'); break;
    case 'ANCILLARY_FAILED':
      if (f.unconfirmed) add(CANCELLATION.lostService * Math.min(f.count || 1, 2), `Booked service left unconfirmed (${(f.services || []).join(', ')})`);
      else if (f.lostInRebooking) add(CANCELLATION.lostService * Math.min(f.count || 1, 2), `Booked service${f.count > 1 ? 's' : ''} not carried over to the new flight (${(f.services || []).join(', ')})`);
      else add(-6 * Math.min(f.count || 1, 2), 'Paid service not delivered');
      break;
    case 'FLIGHT_DELAY':
    case 'SCHEDULE_CHANGE': {
      add(delayPoints(f.delayMinutes), `Departure moved by ${fmtDuration(f.delayMinutes || 0)}`);
      if (f.exceedsPolicyThreshold) add(-2, 'Beyond the policy threshold for a significant change');
      if (f.noticeMinutes != null && f.noticeMinutes < 24 * 60) add(-2, `Short notice: told only ${fmtDuration(f.noticeMinutes)} before departure`);
      if (f.noticeMinutes != null && f.noticeMinutes >= 72 * 60) add(1, 'Plenty of notice (3+ days)');
      break;
    }
    case 'FLIGHT_CANCELLED': {
      const C = CANCELLATION;
      add(C.cancelled, 'Carrier cancelled the flight');
      if (f.noticeHours != null && f.noticeHours < C.shortNoticeHours) add(C.shortNotice, `Short notice: cancelled ${fmtDuration(f.noticeHours * 60)} before departure`);
      if (f.noticeHours != null && f.noticeHours >= C.longNoticeHours) add(C.longNotice, 'Cancelled more than two weeks ahead: time to re-plan');
      break;
    }
    case 'CARE_PROVIDED': add(CANCELLATION.careProvided, 'Hotel, meals or transfers provided while passengers waited'); break;
    case 'CARE_MISSING': add(CANCELLATION.careMissing, 'Passengers left without hotel or meals while stranded'); break;
    case 'MISSED_CONNECTION': add(-10, 'Connection missed because of an airline disruption'); break;
    case 'SEGMENT_CANCELLED': add(f.involuntary ? -10 : -3, f.involuntary ? 'Segment cancelled involuntarily' : 'Segment cancelled'); break;
    case 'DISRUPTION_WAIVER': add(3, 'Airline offered free changes ahead of a forecast disruption'); break;
    case 'REBOOKED':
      if (f.afterCancellation) {
        const C = CANCELLATION;
        add(C.rebooked, 'Airline moved the passengers to another flight');
        if (f.sameUpdate) add(C.sameUpdate, 'New flight confirmed in the same update as the cancellation: no waiting');
        if (f.rerouted) add(C.rerouted, `Rerouted with an extra stop (${(f.segments || []).join(' + ')})`);
        if (f.unsociable) add(C.unsociable, 'New flight at an unsociable hour');
        break;
      }
      if (f.voluntary && f.underWaiver) add(-3, 'Customer had to change plans because of the forecast disruption');
      else if (f.voluntary) add(0, 'Customer-requested change');
      else if (f.followsDisruption) add(5, 'Airline rebooked the customer onto an alternative flight');
      else add(-4, 'Airline-initiated flight change');
      break;
    case 'FEE_WAIVED': add(4, `Change fee waived (${f.waivedTotal ?? ''} total)`); break;
    case 'GOODWILL_VOUCHER': add(6, 'Goodwill voucher issued for the disruption'); if (f.valid === false) add(-3, 'Voucher no longer valid'); break;
    case 'MEAL_VOUCHER': add(3, 'Meal vouchers for the extended wait'); break;
    case 'COMPENSATION': add(4, 'Compensation issued'); break;
    case 'ORDER_CANCELLED':
      if (f.afterCarrierCancellation) add(0, 'Trip given up after the airline cancelled the flight (scored on the cancellation)');
      else add(f.voluntary ? 0 : -15, f.voluntary ? 'Customer chose to cancel: neutral' : 'Carrier cancelled the order');
      break;
    case 'REFUND':
      if (f.pending) add(CANCELLATION.refundPending, 'Refund submitted with a promised date');
      else if (f.withinQuotedTimeline === false) add(-8, 'Refund arrived later than quoted');
      else add(6, `Refund within the quoted timeline (${f.actualProcessingDays ?? '?'} of ${f.quotedMaxDays ?? '?'} days)`);
      if (f.shortfall > 0) add(CANCELLATION.refundShort, `Refund ${f.shortfall} short of the entitlement`);
      else if (f.fullEntitlement) add(CANCELLATION.refundFull, 'Full entitlement refunded');
      break;
    case 'CHANGE_FEE_CHARGED':
      if (f.airlineCaused) add(-8, 'Customer charged for a change the airline caused');
      else add(-2, 'Change fee charged');
      break;
    case 'REFUND_OVERDUE': add(CANCELLATION.refundOverdue, `Refund not paid by the promised date${f.committedBy ? ` (${f.committedBy})` : ''}`); break;
    case 'PAYMENT_DUE': add(-2, 'Extra payment requested'); break;
    case 'CONTACT_UPDATED':
    case 'PASSENGER_UPDATED': add(0, 'Admin update with no effect on the experience'); break;
    case 'CUSTOMER_CONTACT': {
      const friction = f.disruptionContext || f.chasing || f.negativeSentiment;
      if (!friction) { add(0, 'Routine enquiry, no friction'); if (f.callIndex >= 3) add(-1, `Call ${f.callIndex} to the airline`); break; }
      add(-1, 'Customer had to contact the airline');
      if (f.callIndex >= 2) add(-Math.min(f.callIndex - 1, 2), `Repeat contact (call #${f.callIndex})`);
      if (f.chasing) add(-1, 'Customer was chasing a status update');
      if (f.negativeSentiment) add(-3, 'Customer was frustrated');
      if (f.positiveSentiment) add(1, 'Customer expressed satisfaction');
      break;
    }
    case 'JOURNEY_COMPLETED': add(f.afterDisruption ? 2 : 4, f.afterDisruption ? 'Journey completed despite the disruption' : 'Journey completed smoothly'); break;
    case 'SEGMENT_FLOWN': add(0, 'Segment flown'); break;
    case 'ANCILLARIES_FULFILLED': add(2, 'Every booked extra delivered'); break;
    case 'CASE_CLOSED': add(0, 'Case closed and resolution recorded'); break;
    default: add(0, 'No effect on the experience');
  }
  return F;
}

/** Apply memory (rules + exemplars) to an event's factors. Mutates and returns ids applied. */
export function applyMemory(e, factors, memory, orderId) {
  const applied = [];
  for (const m of memory || []) {
    if (m.status !== 'active') continue;
    if (m.kind === 'rule' && m.eventType === e.type && typeof m.adjustment === 'number' && matchesCondition(m, e)) {
      factors.push({ points: m.adjustment, label: `Memory ${m.id}: ${m.text}`, memoryId: m.id });
      applied.push(m.id);
    }
  }
  const ex = (memory || []).find((m) => m.status === 'active' && m.kind === 'exemplar' && m.orderId === orderId && m.eventType === e.type && m.version === e.version && typeof m.expectedImpact === 'number');
  if (ex) {
    const current = factors.reduce((s, x) => s + x.points, 0);
    const delta = ex.expectedImpact - current;
    if (delta) factors.push({ points: delta, label: `Exemplar ${ex.id}: a reviewer set this event to ${ex.expectedImpact > 0 ? '+' : ''}${ex.expectedImpact}`, memoryId: ex.id });
    applied.push(ex.id);
  }
  return applied;
}

function matchesCondition(rule, e) {
  const c = rule.condition;
  if (!c || !c.fact) return true;
  const v = e.facts?.[c.fact];
  if ('equals' in c) return v === c.equals;
  if ('gte' in c) return typeof v === 'number' && v >= c.gte;
  if ('lte' in c) return typeof v === 'number' && v <= c.lte;
  return true;
}

export function scoreHeuristic(timeline, memory = []) {
  const events = timeline.events.map((e) => {
    const factors = basePoints(e);
    const memoryApplied = applyMemory(e, factors, memory, timeline.orderId);
    const impact = Math.round(factors.reduce((s, x) => s + x.points, 0) * 10) / 10;
    return { ...e, impact, factors, memoryApplied, rationale: factors.map((x) => `${x.points > 0 ? '+' : ''}${x.points} ${x.label}`).join('; ') };
  });

  // order-level reviewer calibration exemplars (overall-score feedback)
  const calib = (memory || []).find((m) => m.status === 'active' && m.kind === 'exemplar' && m.orderId === timeline.orderId && typeof m.expectedOverall === 'number' && !m.eventType);
  if (calib) {
    const raw = BASELINE + events.reduce((s, e) => s + e.impact, 0);
    const delta = Math.round(calib.expectedOverall - raw);
    if (delta) {
      events.push({ id: 'calibration', version: null, type: 'REVIEWER_CALIBRATION', category: 'admin', title: 'Reviewer calibration (memory)', description: calib.text, facts: {}, evidence: [], impact: delta, factors: [{ points: delta, label: `Exemplar ${calib.id}` }], memoryApplied: [calib.id], rationale: `Exemplar ${calib.id}: a reviewer expected an overall score of ${calib.expectedOverall}` });
    }
  }

  const total = BASELINE + events.reduce((s, e) => s + e.impact, 0);
  const overallScore = Math.round(clamp(total, 0, 100));
  return {
    orderId: timeline.orderId,
    engine: { provider: 'offline', model: 'heuristic-v1' },
    baseline: BASELINE,
    overallScore,
    band: bandFor(overallScore),
    confidence: 'rule-based',
    summary: summarise(events, overallScore),
    keyDrivers: keyDrivers(events),
    events,
    warnings: [],
  };
}

export function keyDrivers(events) {
  return [...events].filter((e) => e.impact).sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact)).slice(0, 4).map((e) => `${e.impact > 0 ? '+' : ''}${e.impact} v${e.version ?? '–'} ${e.title}`);
}

function summarise(events, score) {
  const neg = events.filter((e) => e.impact < 0).sort((a, b) => a.impact - b.impact);
  const pos = events.filter((e) => e.impact > 0).sort((a, b) => b.impact - a.impact);
  const parts = [`${bandFor(score)} experience (${score}/100) from a baseline of ${BASELINE}.`];
  if (neg.length) parts.push(`The biggest drag was ${neg[0].title.toLowerCase()} (v${neg[0].version}, ${neg[0].impact})${neg[1] ? `, followed by ${neg[1].title.toLowerCase()} (${neg[1].impact})` : ''}.`);
  else parts.push('No negative events were recorded.');
  if (pos.length) parts.push(`${pos[0].title} (v${pos[0].version}, +${pos[0].impact}) helped most${pos[1] ? `, along with ${pos[1].title.toLowerCase()} (+${pos[1].impact})` : ''}.`);
  return parts.join(' ');
}

export const EVENT_TYPE_KEYS = Object.keys(EVENT_TYPES);
