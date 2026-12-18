// Orders kept as a flat change log are converted to the versioned histories the scorer reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isChangeLog, convertChangeLog, convertGoldenSet, isOutdatedConversion, CONVERTER_VERSION } from '../eval/lib/changelog-convert.mjs';
import { orderFormatProblem } from '../js/util.js';
import { extractTimeline } from '../js/extractor.js';
import { parseGolden } from '../eval/lib/golden.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const types = (h) => extractTimeline(h).events.map((e) => e.type);

const base = (extra = {}) => ({
  orderId: 'XA-ORD-TEST1', ownerCode: 'XA', orderStatus: 'CONFIRMED', currency: 'EUR', bookingChannel: 'WEB',
  retrievedAt: '2026-12-20T10:00:00Z',
  passengers: [{ paxId: 'PAX1', ptc: 'ADT', givenName: 'Ada', surname: 'Stone', contact: { email: 'ada@example.com', phone: '+44 7700 900001' } }],
  segments: [
    { segmentId: 'SEG1', marketingCarrier: 'XA', marketingFlightNumber: '100', origin: 'FRA', destination: 'LIS', scheduledDeparture: '2026-12-10T08:00:00+01:00', scheduledArrival: '2026-12-10T10:00:00+00:00', status: 'CANCELLED', cancellationReason: 'CREW' },
    { segmentId: 'SEG2', marketingCarrier: 'XA', marketingFlightNumber: '102', origin: 'FRA', destination: 'LIS', scheduledDeparture: '2026-12-11T08:00:00+01:00', scheduledArrival: '2026-12-11T10:00:00+00:00', status: 'CONFIRMED' },
  ],
  orderItems: [
    { orderItemId: 'OI-1', type: 'FLIGHT', paxRefs: ['PAX1'], segmentRefs: ['SEG2'], status: 'CONFIRMED', price: { amount: 200, currency: 'EUR' } },
    { orderItemId: 'OI-2', type: 'SEAT', serviceCode: 'SEAT', description: 'Paid seat 12A', paxRefs: ['PAX1'], segmentRefs: ['SEG1'], status: 'CANCELLED', price: { amount: 25, currency: 'EUR' } },
  ],
  payments: [{ paymentId: 'PAY-1', purpose: 'ORDER', amount: { amount: 225, currency: 'EUR' }, status: 'CAPTURED' }],
  servicingCases: [{ caseId: 'CS-1', channel: 'PHONE', category: 'DISRUPTION', status: 'OPEN', openedAt: '2026-12-09T20:00:00Z', agentId: 'AG-1', notes: [{ text: 'Customer asked where the paid seat went.' }], commitments: [{ type: 'CALLBACK', dueAt: '2026-12-10T20:00:00Z', status: 'OPEN' }] }],
  changeGroup: [
    { changeGroupId: 'CG-1', orderVersion: 1, timestamp: '2026-11-01T10:00:00Z', initiatorType: 'PASSENGER', reasonCode: 'BOOKING', description: 'Order created', changes: [{ action: 'ADD', entity: 'PASSENGER', entityId: 'PAX1' }, { action: 'ADD', entity: 'SEGMENT', entityId: 'SEG1' }, { action: 'ADD', entity: 'ORDER_ITEM', entityId: 'OI-1' }, { action: 'ADD', entity: 'ORDER_ITEM', entityId: 'OI-2' }, { action: 'ADD', entity: 'PAYMENT', entityId: 'PAY-1' }] },
    { changeGroupId: 'CG-2', orderVersion: 2, timestamp: '2026-12-09T18:00:00Z', initiatorType: 'AIRLINE_OPS', reasonCode: 'CANCELLATION', description: 'Flight cancelled', changes: [{ action: 'UPDATE', entity: 'SEGMENT', entityId: 'SEG1', field: 'status', oldValue: 'CONFIRMED', newValue: 'CANCELLED' }] },
    { changeGroupId: 'CG-3', orderVersion: 3, timestamp: '2026-12-09T18:05:00Z', initiatorType: 'SYSTEM', reasonCode: 'INVOLUNTARY_REBOOK', description: 'Automatic reaccommodation', changes: [{ action: 'ADD', entity: 'SEGMENT', entityId: 'SEG2' }, { action: 'UPDATE', entity: 'ORDER_ITEM', entityId: 'OI-1', field: 'segmentRefs', oldValue: ['SEG1'], newValue: ['SEG2'] }, { action: 'UPDATE', entity: 'ORDER_ITEM', entityId: 'OI-2', field: 'status', oldValue: 'CONFIRMED', newValue: 'CANCELLED' }] },
    { changeGroupId: 'CG-4', orderVersion: 4, timestamp: '2026-12-09T20:00:00Z', initiatorType: 'AGENT', reasonCode: 'SERVICING', description: 'Servicing case opened', changes: [{ action: 'ADD', entity: 'SERVICING_CASE', entityId: 'CS-1' }] },
  ],
  ...extra,
});

test('a flat change log becomes a readable versioned history with the events the scorer models', () => {
  const flat = base();
  assert.equal(isChangeLog(flat), true);
  assert.match(orderFormatProblem(flat), /flat change log/);
  const h = convertChangeLog(flat);
  assert.equal(orderFormatProblem(h), null);
  assert.equal(isChangeLog(h), false);
  const t = types(h);
  for (const e of ['BOOKING_CREATED', 'FLIGHT_CANCELLED', 'REBOOKED', 'ANCILLARY_FAILED', 'CUSTOMER_CONTACT']) assert.ok(t.includes(e), `${e} in ${t}`);
  const ev = extractTimeline(h).events;
  assert.equal(ev.find((e) => e.type === 'REBOOKED').facts.afterCancellation, true);
  assert.equal(ev.find((e) => e.type === 'ANCILLARY_FAILED').facts.lostInRebooking, true);
  // the cancelled flight's departure is rebuilt from the log, not taken from the replacement
  const v1 = h.changeGroup[0].changeOperationGroup[0].changeOperation[0].new.order;
  assert.equal(v1.products.filter((p) => p.productSubType === 'SEGMENT').length, 1);
  // the order as retrieved is a last note-only version that names the missed callback
  const lastV = h.changeGroup[0].changeOperationGroup.at(-1).changeOperation[0].new.order;
  assert.match(lastV.orderNotes[0].noteContent, /callback promised in case CS-1/);
  // deterministic
  assert.deepEqual(convertChangeLog(base()), h);
});

test('retiming, delays, refunds past their committed date and voluntary changes are read correctly', () => {
  const sched = base({
    segments: [{ ...base().segments[1], segmentId: 'SEG1', scheduledDeparture: '2026-12-10T12:00:00+01:00', estimatedDeparture: '2026-12-10T14:30:00+01:00' }],
    orderItems: [{ ...base().orderItems[0], segmentRefs: ['SEG1'] }], servicingCases: [],
    changeGroup: [
      { ...base().changeGroup[0], changes: [{ action: 'ADD', entity: 'SEGMENT', entityId: 'SEG1' }, { action: 'ADD', entity: 'ORDER_ITEM', entityId: 'OI-1' }] },
      { changeGroupId: 'CG-2', timestamp: '2026-12-01T09:00:00Z', initiatorType: 'AIRLINE_OPS', reasonCode: 'SCHEDULE_CHANGE', description: 'Schedule change', changes: [{ action: 'UPDATE', entity: 'SEGMENT', entityId: 'SEG1', field: 'scheduledDeparture', oldValue: '2026-12-10T08:00:00+01:00', newValue: '2026-12-10T12:00:00+01:00' }] },
      { changeGroupId: 'CG-3', timestamp: '2026-12-10T07:00:00Z', initiatorType: 'AIRLINE_OPS', reasonCode: 'DELAY', description: 'Delay', changes: [{ action: 'UPDATE', entity: 'SEGMENT', entityId: 'SEG1', field: 'estimatedDeparture', oldValue: null, newValue: '2026-12-10T14:30:00+01:00' }] },
    ],
  });
  const ev = extractTimeline(convertChangeLog(sched)).events;
  assert.equal(ev.find((e) => e.type === 'SCHEDULE_CHANGE').facts.delayMinutes, 240);
  assert.equal(ev.find((e) => e.type === 'FLIGHT_DELAY').facts.delayMinutes, 150);

  const refund = base({
    orderStatus: 'CANCELLED', servicingCases: [],
    segments: [base().segments[0]], orderItems: [{ ...base().orderItems[0], segmentRefs: ['SEG1'], status: 'CANCELLED' }],
    refunds: [{ refundId: 'RF-1', reason: 'CARRIER_CANCELLATION', requestedAt: '2026-12-09T19:00:00Z', amount: { amount: 225, currency: 'EUR' }, status: 'PENDING', committedBy: '2026-12-16T23:59:59Z', commitmentBasis: '7 business days' }],
    changeGroup: [
      { ...base().changeGroup[0], changes: [{ action: 'ADD', entity: 'SEGMENT', entityId: 'SEG1' }, { action: 'ADD', entity: 'ORDER_ITEM', entityId: 'OI-1' }] },
      base().changeGroup[1],
      { changeGroupId: 'CG-3', timestamp: '2026-12-09T19:00:00Z', initiatorType: 'PASSENGER', reasonCode: 'REFUND_REQUEST', description: 'Refund requested', changes: [{ action: 'ADD', entity: 'REFUND', entityId: 'RF-1' }, { action: 'UPDATE', entity: 'ORDER', entityId: 'XA-ORD-TEST1', field: 'orderStatus', oldValue: 'CONFIRMED', newValue: 'CANCELLED' }] },
    ],
  });
  const rt = types(convertChangeLog(refund));
  for (const e of ['FLIGHT_CANCELLED', 'REFUND', 'ORDER_CANCELLED', 'REFUND_OVERDUE']) assert.ok(rt.includes(e), `${e} in ${rt}`);
  // retrieved before the committed date: not overdue
  assert.ok(!types(convertChangeLog({ ...refund, retrievedAt: '2026-12-12T10:00:00Z' })).includes('REFUND_OVERDUE'));

  // a date change the customer asked for is not a carrier cancellation
  const vol = base({ servicingCases: [], orderItems: [base().orderItems[0]], changeGroup: [
    { ...base().changeGroup[0], changes: [{ action: 'ADD', entity: 'SEGMENT', entityId: 'SEG1' }, { action: 'ADD', entity: 'ORDER_ITEM', entityId: 'OI-1' }] },
    { changeGroupId: 'CG-2', timestamp: '2026-12-01T09:00:00Z', initiatorType: 'AGENT', reasonCode: 'VOLUNTARY_CHANGE', description: 'Date change', changes: [{ action: 'ADD', entity: 'SEGMENT', entityId: 'SEG2' }, { action: 'UPDATE', entity: 'SEGMENT', entityId: 'SEG1', field: 'status', oldValue: 'CONFIRMED', newValue: 'CANCELLED' }, { action: 'UPDATE', entity: 'ORDER_ITEM', entityId: 'OI-1', field: 'segmentRefs', oldValue: ['SEG1'], newValue: ['SEG2'] }] },
  ] });
  const ve = extractTimeline(convertChangeLog(vol)).events;
  assert.ok(!ve.some((e) => ['FLIGHT_CANCELLED', 'SEGMENT_CANCELLED'].includes(e.type)));
  assert.equal(ve.find((e) => e.type === 'REBOOKED').facts.voluntary, true);
});

test('a golden set keeps its cases and agreed scores; case notes never reach the order', () => {
  const doc = { goldenSet: 'G', tolerance: 5, cases: [
    { caseId: 'X1', scenarioId: 'C1', expectedScore: 45, label: 'FAILURE', notes: 'SECRET-RATIONALE paid seat not carried', order: base() },
  ] };
  assert.match(parseGolden(doc).errors[0], /flat change log/);
  const r = convertGoldenSet(doc);
  assert.equal(r.converted, 1);
  assert.deepEqual(r.failed, []);
  const g = parseGolden(r.doc);
  assert.deepEqual(g.errors, []);
  assert.deepEqual(g.rows.map((x) => [x.orderId, x.expectedScore, x.label]), [['X1', 45, 'FAILURE']]);
  assert.ok(!JSON.stringify(r.doc.cases[0].order).includes('SECRET-RATIONALE'));
  // a set that is already versioned is left alone
  const again = convertGoldenSet(r.doc);
  assert.equal(again.converted, 0);
  assert.deepEqual(again.doc.cases, r.doc.cases);
});

test('a golden set converted by an older version of the converter is flagged, a fresh one is not', () => {
  const fresh = convertChangeLog(base());
  assert.equal(fresh.conversion.converterVersion, CONVERTER_VERSION);
  assert.equal(isOutdatedConversion(fresh), false);
  const old = JSON.parse(JSON.stringify(fresh));
  delete old.conversion.converterVersion; // version 1 wrote no version number
  assert.equal(isOutdatedConversion(old), true);
  assert.equal(isOutdatedConversion({ orderId: 'X', changeGroup: [] }), false); // not converted at all

  const doc = (order) => ({ goldenSet: 'g', cases: [{ caseId: 'C1', expectedScore: 45, label: 'FAILURE', order }, { caseId: 'C2', expectedScore: 45, label: 'FAILURE', order: fresh }] });
  const ok = parseGolden(doc(fresh));
  assert.equal(ok.outdatedConversions, 0);
  assert.deepEqual(ok.warnings, []);
  const stale = parseGolden(doc(old));
  assert.equal(stale.outdatedConversions, 1);
  assert.match(stale.warnings[0], /^1 of the 2 orders .* older version of the app/);
  assert.equal(stale.notes[0], stale.warnings[0]);
});

test('the convert CLI writes a golden set the run CLI accepts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-'));
  const src = path.join(dir, 'g.json');
  fs.writeFileSync(src, JSON.stringify({ goldenSet: 'G', cases: [{ caseId: 'X1', expectedScore: 45, order: base() }] }));
  const err = (() => { try { execFileSync('node', [path.join(ROOT, 'eval/run.mjs'), '--golden', src, '--engine', 'offline', '--trials', '1', '--out', path.join(dir, 'r.json')], { stdio: 'pipe' }); return ''; } catch (e) { return String(e.stderr); } })();
  assert.match(err, /node eval\/convert\.mjs/);
  execFileSync('node', [path.join(ROOT, 'eval/convert.mjs'), src], { stdio: 'pipe' });
  const conv = path.join(dir, 'g-versioned.json');
  assert.ok(fs.existsSync(conv));
  const outp = execFileSync('node', [path.join(ROOT, 'eval/run.mjs'), '--golden', conv, '--engine', 'offline', '--trials', '1', '--perturb', 'none', '--memory', 'none', '--out', path.join(dir, 'r.json')], { encoding: 'utf8' });
  assert.match(outp, /Golden\s+\d of 1 orders within tolerance/);
});
