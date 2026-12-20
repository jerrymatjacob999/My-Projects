// Golden data set: orders, each with the score the business agreed it should get.
// The evaluation scores every order and checks the result against that expected score.
// Browser-safe (no Node APIs): the Evaluation page and the CLI (eval/run.mjs --golden) both use it.
//
// File format (JSON):
// {
//   "goldenSet": "Airline disruption golden set",      name shown in reports
//   "description": "Agreed by the CX team, Dec 2026",  optional
//   "tolerance": 5,                                     default allowed difference, in points (optional, default 5)
//   "cases": [
//     {
//       "caseId": "B1-01",                    unique id (optional; defaults to the order's orderId)
//       "scenarioId": "B1",                   cases with the same scenario are reported together
//       "scenarioName": "Flight cancelled, rebooked next day",
//       "expectedScore": 45,                  0–100, required
//       "tolerance": 5,                       optional, overrides the default for this case
//       "label": "FAILURE",                   optional; FAILURE / CONTROL (default: below 70 = FAILURE)
//       "notes": "Why this score",            optional
//       "order": { ...order history... }      the order JSON, or "file": "60002.json" when the order
//     }                                       files are uploaded together with the golden set
//   ]
// }
// A bare array of cases is accepted too, and so are "expected", "expected_score" and "history".

import { bandFor, orderFormatProblem, ORDER_FORMAT_HELP } from '../../js/util.js';
import { isOutdatedConversion } from './changelog-convert.mjs';

export const DEFAULT_TOLERANCE = 5;
const num = (v) => (v === '' || v == null ? NaN : Number(v));

/** True when an object looks like an order history the scorer can read. */
export const isOrderHistory = (h) => !orderFormatProblem(h);

/**
 * Validates a golden set and turns it into evaluation rows.
 * @param doc        the parsed JSON
 * @param opts.files Map(fileName -> order history) for cases that reference a file
 * @param opts.threshold  score below which an order counts as a bad experience (for derived labels)
 * @returns { name, description, tolerance, rows, orders: Map(file -> history), notes, errors, formatHelp, outdatedConversions }
 *          outdatedConversions counts orders converted by an earlier version of the change-log
 *          converter; warnings (also in notes) explains what that does to their scores.
 *          formatHelp explains the order format once when any case was skipped for its shape.
 *          rows are index rows (file, orderId, label, scenarioId, …, expectedScore, tolerance).
 */
export function parseGolden(doc, { files = new Map(), threshold = 70, fileName = 'golden set', tolerance } = {}) {
  if (typeof doc === 'string') doc = JSON.parse(doc);
  const cases = Array.isArray(doc) ? doc : Array.isArray(doc?.cases) ? doc.cases : null;
  if (!cases) throw new Error(`${fileName} is not a golden set: it needs a "cases" list (see the template).`);
  const defTol = Number.isFinite(num(tolerance)) ? num(tolerance) : Number.isFinite(num(doc?.tolerance)) ? num(doc.tolerance) : DEFAULT_TOLERANCE;
  const rows = [], orders = new Map(), errors = [], notes = [];
  let formatHelp = '';
  const seen = new Set();
  const base = (p) => String(p || '').split('/').pop();
  cases.forEach((c, i) => {
    const where = `Case ${i + 1}${c?.caseId ? ` (${c.caseId})` : ''}`;
    if (!c || typeof c !== 'object') { errors.push(`${where} is not an object.`); return; }
    const order = c.order || c.history || (c.file ? files.get(base(c.file)) : null);
    if (!order) { errors.push(c.file ? `${where}: the order file ${c.file} was not uploaded.` : `${where} has no "order" (the order history JSON) and no "file".`); return; }
    const problem = orderFormatProblem(order);
    if (problem) { formatHelp = ORDER_FORMAT_HELP; errors.push(`${where}: the order cannot be scored: ${problem}`); return; }
    const expected = num(c.expectedScore ?? c.expected_score ?? (typeof c.expected === 'object' ? c.expected?.score : c.expected));
    if (Number.isNaN(expected) && [c.expectedScore, c.expected_score, c.expected].every((v) => v == null || v === '')) { errors.push(`${where} has no agreed score yet ("expectedScore").`); return; }
    if (!Number.isFinite(expected) || expected < 0 || expected > 100) { errors.push(`${where}: "expectedScore" must be a number from 0 to 100.`); return; }
    const tolRaw = num(c.tolerance ?? c.expected?.tolerance);
    const tol = Number.isFinite(tolRaw) && tolRaw >= 0 ? tolRaw : defTol;
    let id = String(c.caseId || c.id || order.orderId || `case-${i + 1}`);
    if (seen.has(id)) { let k = 2; while (seen.has(`${id}#${k}`)) k++; notes.push(`Two cases use the id ${id}; the second is called ${id}#${k}.`); id = `${id}#${k}`; }
    seen.add(id);
    const label = String(c.label || '').toUpperCase();
    const file = `${id}.json`;
    orders.set(file, order);
    rows.push({
      file, orderId: id, caseId: id,
      label: label === 'FAILURE' || label === 'CONTROL' ? label : expected < threshold ? 'FAILURE' : 'CONTROL',
      labelDerived: !(label === 'FAILURE' || label === 'CONTROL'), sourceLabel: label,
      scenarioId: String(c.scenarioId || c.scenario || ''), scenarioName: String(c.scenarioName || c.title || ''),
      category: String(c.category || ''), createdUtc: '', versions: null, passengers: null,
      expectedScore: expected, tolerance: tol, expectedBand: bandFor(Math.round(expected)), goldenNotes: c.notes ? String(c.notes) : '',
    });
  });
  const outdatedConversions = [...orders.values()].filter(isOutdatedConversion).length;
  const warnings = outdatedConversions ? [outdatedWarning(outdatedConversions, rows.length)] : [];
  notes.unshift(...warnings);
  const derived = rows.filter((r) => r.labelDerived);
  if (derived.length) {
    const other = [...new Set(derived.map((r) => String(r.sourceLabel || '')).filter(Boolean))];
    notes.push(`${other.length ? `Cases labelled ${other.join(', ')}` : 'Cases without a label'} are labelled from their agreed score: below ${threshold} went wrong for the customer (FAILURE), ${threshold} or more went well (CONTROL).`);
  }
  for (const r of rows) delete r.sourceLabel;
  const nBad = rows.filter((r) => r.label === 'FAILURE').length;
  if (rows.length && (nBad === rows.length || nBad === 0)) notes.push(nBad ? `Every case in this set went wrong for the customer (all agreed scores are below ${threshold}). Golden-set agreement is measured, but Accuracy also needs cases that went well (label CONTROL, agreed score ${threshold} or more), so it will show only how many bad orders were caught.` : `Every case in this set went well (all agreed scores are ${threshold} or more). Accuracy also needs cases that went wrong (label FAILURE), so it will show only how many good orders were left alone.`);
  return { name: String(doc?.goldenSet || doc?.name || fileName), description: String(doc?.description || ''), tolerance: defTol, rows, orders, notes, errors, formatHelp, outdatedConversions, warnings };
}

/** Plain-language warning for orders converted by an earlier version of the change-log converter. */
export function outdatedWarning(n, total) {
  return `${n === total ? `All ${n} orders` : `${n} of the ${total} orders`} in this golden set were converted from a flat change log by an older version of the app. That version kept payments, tickets, notifications and other records only as text notes, which the scoring rules do not read, so these orders score too high and the golden-set results are not reliable. Load the original change-log file instead: the app converts it again with the current rules (on the command line: node eval/convert.mjs <original file>).`;
}

/** Rows read from an index CSV can carry golden columns too: expectedScore and tolerance. */
export function goldenColumns(row, defTol = DEFAULT_TOLERANCE) {
  const e = num(row.expectedScore ?? row.expected_score);
  if (!Number.isFinite(e)) return {};
  const t = num(row.tolerance);
  return { expectedScore: e, tolerance: Number.isFinite(t) ? t : defTol, expectedBand: bandFor(Math.round(e)) };
}

/**
 * A golden set built from loaded orders, for the team to review and edit.
 * @param rows   dataset rows (expectedScore filled in where known)
 * @param load   row -> order history
 */
export async function buildGolden(rows, load, { name = 'Golden set', description = '', tolerance = DEFAULT_TOLERANCE } = {}) {
  const cases = [];
  for (const r of rows) {
    const order = await load(r);
    cases.push({
      caseId: r.caseId || r.orderId, scenarioId: r.scenarioId || '', scenarioName: r.scenarioName || '',
      ...(r.category ? { category: r.category } : {}),
      expectedScore: Number.isFinite(r.expectedScore) ? r.expectedScore : null,
      ...(Number.isFinite(r.tolerance) && r.tolerance !== tolerance ? { tolerance: r.tolerance } : {}),
      ...(r.label === 'FAILURE' || r.label === 'CONTROL' ? { label: r.label } : {}),
      ...(r.goldenNotes ? { notes: r.goldenNotes } : {}),
      order,
    });
  }
  return { goldenSet: name, description, tolerance, cases };
}

/** A small template with one case, for people writing a golden set by hand. */
export function goldenTemplate() {
  return {
    goldenSet: 'My golden set',
    description: 'Orders with the score the team agreed each should get. Replace the example case with your own.',
    tolerance: DEFAULT_TOLERANCE,
    cases: [{
      caseId: 'B1-01', scenarioId: 'B1', scenarioName: 'Flight cancelled, rebooked next day',
      expectedScore: 45, tolerance: 5, label: 'FAILURE', notes: 'Why the team agreed on this score',
      order: { orderId: 'PASTE-THE-ORDER-JSON-HERE', changeGroup: [] },
    }],
  };
}
