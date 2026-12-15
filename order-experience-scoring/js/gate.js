// Feedback and eval gate. Human feedback reaches memory only if it passes these checks:
//   Is it specific? Is it grounded in fields that actually exist on the order?
//   Is it generalizable, or a one-off exception? Is it actionable as a rule or exemplar?
//   Is it a duplicate of, or does it contradict, existing memory?
// The deterministic checks always run. With a model configured, a model judge also runs,
// and the stricter verdict wins on specific/grounded checks.

import { collectVocabulary, jaccard, uid } from './util.js';
import { EVENT_TYPES } from './extractor.js';
import { callModel, GATE_TOOL, gateSystemPrompt, memoryForPrompt } from './llm.js';

const TYPE_KEYWORDS = [
  ['MISSED_CONNECTION', /missed connection|missed (the )?connect/i],
  ['CUSTOMER_CONTACT', /\b(call|calls|called|calling|contact(s|ed)? (the )?(airline|customer service|support)|chas(e|ing)|repeat contact|phone)/i],
  ['FLIGHT_CANCELLED', /flight (was )?cancel+ed|cancel+ed by (the )?(carrier|airline)/i],
  ['SCHEDULE_CHANGE', /schedule change|retim/i],
  ['FLIGHT_DELAY', /\bdelay/i],
  ['MEAL_VOUCHER', /meal (voucher|coupon)/i],
  ['GOODWILL_VOUCHER', /goodwill|travel (voucher|credit)|\bvoucher/i],
  ['FEE_WAIVED', /fee waiv|waived (the )?(change )?fee|change fee/i],
  ['DISRUPTION_WAIVER', /disruption waiver|\bwaiver/i],
  ['REFUND', /refund/i],
  ['REBOOKED', /rebook|alternat(e|ive) flight|re-?accommodat/i],
  ['ANCILLARIES_FULFILLED', /fulfil/i],
  ['ANCILLARIES_AT_BOOKING', /ancillar(y|ies) (at|with|during) (the )?(original )?booking/i],
  ['ANCILLARY_ADDED', /ancillar|extra (bag|seat)|legroom|lounge|checked bag/i],
  ['JOURNEY_COMPLETED', /journey (was )?complet|complet(ed|ion) of (the )?journey|flown/i],
  ['ORDER_CANCELLED', /cancellation|cancel+ed (the )?(order|trip|booking)/i],
  ['CONTACT_UPDATED', /email|contact details|phone number/i],
  ['CASE_CLOSED', /case clos/i],
];

const NEG_STRONG = /(increase|raise|bigger|larger|higher|heavier|more)\s+(the\s+)?(penalt|deduction|drop|negative)|penali[sz]e[ds]?\s+(more|harder|heavily|further)|harsher|stricter|too (generous|lenient|high|soft|positive)|cost more|costs? (an? )?(extra|further|additional|another)\b|should (lose|hurt|count against)|more negative|overrat/i;
const POS = /(penali[sz]e[ds]?|deduct(ed)?)\s+less|less (harsh|negative|severe|penal)|(shouldn'?t|should not|not)\s+be\s+penali|too (harsh|severe|strict|low|negative|punitive)|reward|more credit|give (more )?credit|boost|more positive|underrat|(increase|raise)\s+(the\s+)?(score|impact|credit|points|reward)|count (more )?in (the|their) favou?r|\b(earn|add|gain|worth|get)s?\s+(?:(?:an?|another|extra|further|additional|more)\s+)*(?:\d+(?:\.\d+)?\s*)?(?:(?:extra|further|additional|more)\s+)?(points?|pts)\b|points? back/i;
const NEG_WEAK = /penali[sz]|reduce|lower|decrease|deduct|negative/i;
const POS_WEAK = /increase|raise|higher|credit|positive/i;
const VAGUE = /^(this |the )?(score )?(is |looks |seems )?(wrong|bad|off|not right|incorrect|weird|too (high|low))\.?$/i;
const GENERAL = /\b(always|whenever|any|all|every|in general|generally|should|typically|as a rule|repeat(ed)?|similar|such|each|across)\b/i;
const ONE_OFF = /\b(this order|this passenger|this customer|this case|this time|only here|one-?off|exception|just here|in this instance)\b/i;

export function detectEventType(text) {
  for (const [t, re] of TYPE_KEYWORDS) if (re.test(text)) return t;
  return null;
}

export function detectDirection(text) {
  if (NEG_STRONG.test(text)) return -1;
  if (POS.test(text)) return 1;
  if (NEG_WEAK.test(text)) return -1;
  if (POS_WEAK.test(text)) return 1;
  return 0;
}

/** Narrow a rule to the matching sub-case, e.g. "repeat calls" -> callIndex >= 2. */
export function describeCondition(c) {
  if (!c) return '';
  if ('equals' in c) return `${c.fact} = ${c.equals}`;
  if ('gte' in c) return `${c.fact} ≥ ${c.gte}`;
  if ('lte' in c) return `${c.fact} ≤ ${c.lte}`;
  return c.fact;
}

export function inferCondition(text, eventType) {
  if (eventType === 'CUSTOMER_CONTACT') {
    if (/repeat|again|second|multiple|more than once/i.test(text)) return { fact: 'callIndex', gte: 2 };
    if (/chas|status|follow/i.test(text)) return { fact: 'chasing', equals: true };
    if (/frustrat|angry|upset|complain/i.test(text)) return { fact: 'negativeSentiment', equals: true };
    if (/routine|regular|general (query|enquir)/i.test(text)) return { fact: 'disruptionContext', equals: false };
  }
  if (['FLIGHT_DELAY', 'SCHEDULE_CHANGE'].includes(eventType)) {
    const m = text.match(/(?:over|more than|above|exceed(?:ing)?|beyond|longer than)\s+(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?)/i);
    if (m) return { fact: 'delayMinutes', gte: Math.round(Number(m[1]) * (/^h/i.test(m[2]) ? 60 : 1)) };
    if (/short notice|late notice|last[- ]minute/i.test(text)) return { fact: 'noticeMinutes', lte: 24 * 60 };
    if (/threshold/i.test(text)) return { fact: 'exceedsPolicyThreshold', equals: true };
  }
  if (eventType === 'REFUND' && /late|outside|beyond|delayed/i.test(text)) return { fact: 'withinQuotedTimeline', equals: false };
  if (eventType === 'REFUND' && /within (the )?quoted|on time/i.test(text)) return { fact: 'withinQuotedTimeline', equals: true };
  if (eventType === 'REBOOKED' && /voluntar|customer[- ]request|own request/i.test(text)) return { fact: 'voluntary', equals: true };
  if (eventType === 'JOURNEY_COMPLETED' && /after (a |the )?disruption|disrupted|despite (a |the )?disruption/i.test(text)) return { fact: 'afterDisruption', equals: true };
  return null;
}

export function detectMagnitude(text) {
  // ignore money, durations and percentages so "a refund of 300 USD" or "5 hours" is never read as points
  const t = String(text).replace(/\b(?:USD|EUR|GBP|INR)\s?\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s?(?:USD|EUR|GBP|INR|%|hours?\b|hrs?\b|h\b|minutes?\b|mins?\b|days?\b|weeks?\b)/gi, ' ');
  const m = t.match(/(\d+(?:\.\d+)?)\s*(?:(?:more|extra|further|additional|fewer|less)\s+)?(?:points?|pts)\b/i) || t.match(/(?:by|of|another|extra|additional|further)\s+(\d+(?:\.\d+)?)/i);
  return m ? Number(m[1]) : null;
}

/** Deterministic gate. */
export function deterministicGate(fb, { history, result, memory }) {
  const text = String(fb.text || '').trim();
  const event = fb.eventId ? result.events.find((e) => e.id === fb.eventId) : null;
  const vocab = collectVocabulary(history);
  const versions = new Set(result.events.map((e) => e.version).filter((v) => v != null));
  const flights = new Set(result.events.flatMap((e) => [e.facts?.flight, e.facts?.from, e.facts?.to, ...(e.facts?.flights || [])]).filter(Boolean).map((f) => String(f).split(' ')[0]));
  const typesOnOrder = new Set(result.events.map((e) => e.type));
  const names = new Set((result.profile?.passengers || []).flatMap((p) => p.split(' ')).filter((w) => w.length > 2 && !/^(MR|MRS|MS|MSTR|MISS|DR)$/i.test(w)));

  const typeFromText = detectEventType(text);
  const eventType = event ? (event.type === 'MODEL_DETECTED' && typeFromText ? typeFromText : event.type) : typeFromText;
  const dirText = detectDirection(text);
  const mag = detectMagnitude(text);
  const hasSuggestedImpact = typeof fb.suggestedImpact === 'number' && !Number.isNaN(fb.suggestedImpact) && !!event;
  const hasSuggestedOverall = typeof fb.suggestedOverall === 'number' && !Number.isNaN(fb.suggestedOverall);

  // 1. specific
  const specificPass = text.length >= 20 && !VAGUE.test(text) && (dirText !== 0 || mag !== null || hasSuggestedImpact || hasSuggestedOverall);
  const specific = { pass: specificPass, reason: specificPass ? `States a ${dirText > 0 ? 'more lenient' : dirText < 0 ? 'stricter' : 'concrete'} change${mag !== null ? ` of ${mag} points` : ''}${hasSuggestedImpact ? ` (target impact ${fb.suggestedImpact})` : ''}${hasSuggestedOverall ? ` (target score ${fb.suggestedOverall})` : ''}.` : text.length < 20 ? 'Too short to act on. Say what should change, and by how much.' : 'There is no direction or amount. Say whether the impact should be higher or lower, and by how much.' };

  // 2. grounded
  const unresolved = [];
  for (const m of text.matchAll(/\bv(?:ersion)?\s?(\d{1,3})\b/gi)) if (!versions.has(Number(m[1]))) unresolved.push(`version ${m[1]}`);
  for (const m of text.matchAll(/\b([A-Z]{2}\d{2,4})\b/g)) if (!flights.has(m[1]) && !vocab.values.has(m[1])) unresolved.push(`flight ${m[1]}`);
  for (const m of text.matchAll(/\b([A-Z]{2,}[A-Z0-9-]*\d{3,}[A-Z0-9-]*)\b/g)) if (!/^[A-Z]{2}\d{2,4}$/.test(m[1]) && !/^MEM-/.test(m[1]) && !vocab.values.has(m[1]) && !result.orderId?.includes(m[1])) unresolved.push(`code ${m[1]}`);
  for (const m of text.matchAll(/\b([a-z]+[A-Z][A-Za-z]+)\b/g)) if (!vocab.keys.has(m[1])) unresolved.push(`field ${m[1]}`);
  for (const m of text.matchAll(/\b(?:USD|EUR|GBP|INR)\s?(\d+(?:\.\d+)?)|\b(\d+(?:\.\d+)?)\s?(?:USD|EUR|GBP|INR)\b/g)) if (!vocab.values.has(String(Number(m[1] ?? m[2])))) unresolved.push(`amount ${m[0]}`);
  if (fb.eventId && !event) unresolved.push(`event ${fb.eventId}`);
  const anchor = event ? `event ${event.id} (${event.title})` : eventType && typesOnOrder.has(eventType) ? `${EVENT_TYPES[eventType]?.label || eventType} events on this order` : hasSuggestedOverall ? 'the overall score' : null;
  const groundedPass = !!anchor && unresolved.length === 0;
  const grounded = { pass: groundedPass, reason: groundedPass ? `Anchored to ${anchor}; every reference resolves against the order.` : !anchor ? 'Not tied to any event or field on this order. Pick an event, or name one that occurred.' : `These references do not exist on the order: ${unresolved.join(', ')}.` };

  // 3. generalizable
  const mentionsName = [...names].some((n) => new RegExp(`\\b${n}\\b`, 'i').test(text));
  const mentionsCode = /\b[A-Z]{2,}[A-Z0-9-]*\d{3,}/.test(text);
  const oneOff = ONE_OFF.test(text) || mentionsName || mentionsCode;
  const generalPass = GENERAL.test(text) && !oneOff && !!eventType;
  const generalizable = { pass: generalPass, reason: generalPass ? `Reads as a pattern for every ${EVENT_TYPES[eventType]?.label?.toLowerCase() || eventType} event, not just this order.` : oneOff ? `One-off: it refers to ${mentionsName ? 'a named passenger' : mentionsCode ? 'a specific code' : 'this specific order'}. Stored as an exemplar for this order only.` : 'Not phrased as a general rule ("whenever…", "should always…"). Treated as an exemplar for this order.' };

  // 4. actionable
  let proposal = null;
  const currentImpact = event?.impact ?? null;
  if (generalPass && eventType && (dirText !== 0 || (hasSuggestedImpact && currentImpact !== null && fb.suggestedImpact !== currentImpact))) {
    const dir = dirText !== 0 ? dirText : Math.sign(fb.suggestedImpact - currentImpact);
    const size = mag ?? (hasSuggestedImpact && currentImpact !== null ? Math.abs(fb.suggestedImpact - currentImpact) : 2);
    const condition = inferCondition(text, eventType);
    proposal = { kind: 'rule', eventType, adjustment: dir * size, text, ...(condition ? { condition } : {}) };
  } else if (event && (hasSuggestedImpact || dirText !== 0)) {
    const expectedImpact = hasSuggestedImpact ? fb.suggestedImpact : Math.round((currentImpact + dirText * (mag ?? 2)) * 10) / 10;
    proposal = { kind: 'exemplar', eventType: event.type, orderId: result.orderId, version: event.version, eventId: event.id, expectedImpact, text };
  } else if (hasSuggestedOverall) {
    proposal = { kind: 'exemplar', eventType: null, orderId: result.orderId, expectedOverall: fb.suggestedOverall, text };
  }
  const actionable = { pass: !!proposal, reason: proposal ? (proposal.kind === 'rule' ? `Becomes a rule: ${proposal.adjustment > 0 ? '+' : ''}${proposal.adjustment} points on every ${eventType} event${proposal.condition ? ` where ${describeCondition(proposal.condition)}` : ''}.` : proposal.expectedOverall !== undefined ? `Becomes an exemplar: expected overall score ${proposal.expectedOverall} for ${result.orderId}.` : `Becomes an exemplar: ${proposal.eventId} should score ${proposal.expectedImpact > 0 ? '+' : ''}${proposal.expectedImpact}.`) : 'Cannot be turned into a rule or exemplar. Pick an event and give a direction or a target impact.' };

  // 5. duplicate / contradiction
  const { duplicate, contradiction } = compareWithMemory(proposal, memory);
  return { checks: { specific, grounded, generalizable, actionable, duplicate, contradiction }, proposal };
}

export function compareWithMemory(proposal, memory) {
  let duplicate = { pass: true, reason: 'No existing memory says the same thing.' };
  let contradiction = { pass: true, reason: 'No conflict with existing memory.' };
  if (!proposal) return { duplicate, contradiction };
  for (const m of memory.filter((x) => x.status === 'active')) {
    if (proposal.kind === 'rule' && m.kind === 'rule' && m.eventType === proposal.eventType && sameCondition(m.condition, proposal.condition)) {
      if (Math.sign(m.adjustment) === Math.sign(proposal.adjustment) && (jaccard(m.text, proposal.text) >= 0.35 || Math.abs(m.adjustment - proposal.adjustment) <= 1)) {
        duplicate = { pass: false, ref: m.id, reason: `Same as ${m.id} ("${m.text}", ${m.adjustment > 0 ? '+' : ''}${m.adjustment}).` };
      } else if (Math.sign(m.adjustment) !== Math.sign(proposal.adjustment)) {
        contradiction = { pass: false, ref: m.id, reason: `Pulls the opposite way from ${m.id} ("${m.text}", ${m.adjustment > 0 ? '+' : ''}${m.adjustment}).` };
      }
    }
    if (proposal.kind === 'exemplar' && m.kind === 'exemplar' && m.orderId === proposal.orderId && (m.eventType ?? null) === (proposal.eventType ?? null) && (m.version ?? null) === (proposal.version ?? null)) {
      const same = (m.expectedImpact ?? m.expectedOverall) === (proposal.expectedImpact ?? proposal.expectedOverall);
      if (same) duplicate = { pass: false, ref: m.id, reason: `${m.id} already sets this target.` };
      else contradiction = { pass: false, ref: m.id, reason: `${m.id} already sets a different target (${m.expectedImpact ?? m.expectedOverall}).` };
    }
  }
  return { duplicate, contradiction };
}

function sameCondition(a, b) {
  return JSON.stringify(a || null) === JSON.stringify(b || null) || !a || !b;
}

export function decide(checks, proposal) {
  if (!checks.specific.pass || !checks.grounded.pass || !checks.actionable.pass || !proposal) return { decision: 'REJECTED' };
  if (!checks.duplicate.pass) return { decision: 'REJECTED', note: 'duplicate' };
  if (!checks.contradiction.pass) return { decision: 'NEEDS_REVIEW', note: 'contradiction' };
  return { decision: 'ACCEPTED' };
}

/** Full gate: deterministic checks, plus a model judge if one is configured. */
export async function evaluateFeedback(fb, { history, result, store, settings, fetchImpl }) {
  const memory = store.activeMemory();
  const det = deterministicGate(fb, { history, result, memory });
  let { checks, proposal } = det;
  let judge = 'deterministic';
  let judgeError = null;

  if (settings && settings.provider !== 'offline' && settings.apiKey) {
    try {
      const event = fb.eventId ? result.events.find((e) => e.id === fb.eventId) : null;
      const resp = await callModel(settings, {
        system: gateSystemPrompt(Object.keys(EVENT_TYPES)),
        messages: [{ role: 'user', content: `FEEDBACK: ${JSON.stringify({ text: fb.text, suggestedImpact: fb.suggestedImpact ?? null, suggestedOverall: fb.suggestedOverall ?? null })}
TARGET: ${event ? JSON.stringify({ id: event.id, version: event.version, type: event.type, title: event.title, impact: event.impact, rationale: event.rationale, facts: event.facts }) : `overall score ${result.overallScore}`}
ORDER: ${JSON.stringify({ orderId: result.orderId, profile: result.profile, events: result.events.map((e) => ({ id: e.id, version: e.version, type: e.type, impact: e.impact, facts: e.facts })) })}
EXISTING MEMORY: ${JSON.stringify(memory.map(memoryForPrompt))}
DETERMINISTIC PRE-CHECK: ${JSON.stringify(det.checks)}` }],
        tool: GATE_TOOL,
      }, fetchImpl);
      const j = resp.json;
      if (j?.specific) {
        judge = 'deterministic + model';
        const both = (a, b, label) => ({ pass: a.pass && b.pass, reason: a.pass && b.pass ? b.reason : (!a.pass ? a.reason : `${label} (model): ${b.reason}`) });
        checks = {
          specific: both(checks.specific, j.specific, 'Specific'),
          grounded: both(checks.grounded, j.grounded, 'Grounded'),
          generalizable: { pass: j.generalizable.pass && checks.grounded.pass, reason: j.generalizable.reason },
          actionable: checks.actionable.pass || j.actionable.pass ? { pass: true, reason: checks.actionable.pass ? checks.actionable.reason : j.actionable.reason } : { pass: false, reason: j.actionable.reason },
          duplicate: checks.duplicate,
          contradiction: checks.contradiction,
        };
        const p = j.proposal || {};
        const validType = p.eventType && EVENT_TYPES[p.eventType];
        if (checks.generalizable.pass && validType && typeof p.adjustment === 'number' && p.adjustment !== 0) {
          const condition = inferCondition(fb.text, p.eventType);
          proposal = { kind: 'rule', eventType: p.eventType, adjustment: p.adjustment, text: p.text || fb.text, ...(condition ? { condition } : {}) };
        } else if (proposal?.kind === 'rule' && !checks.generalizable.pass) {
          const ev = fb.eventId ? result.events.find((e) => e.id === fb.eventId) : null;
          proposal = ev ? { kind: 'exemplar', eventType: ev.type, orderId: result.orderId, version: ev.version, eventId: ev.id, expectedImpact: typeof p.expectedImpact === 'number' ? p.expectedImpact : ev.impact + proposal.adjustment, text: p.text || fb.text } : proposal;
        } else if (proposal && p.text) {
          proposal = { ...proposal, text: p.text };
        }
        const cmp = compareWithMemory(proposal, memory);
        checks.duplicate = j.duplicateOf && memory.some((m) => m.id === j.duplicateOf) ? { pass: false, ref: j.duplicateOf, reason: `Model judge: duplicates ${j.duplicateOf}.` } : cmp.duplicate;
        checks.contradiction = j.contradicts && memory.some((m) => m.id === j.contradicts) ? { pass: false, ref: j.contradicts, reason: `Model judge: contradicts ${j.contradicts}.` } : cmp.contradiction;
      }
    } catch (err) {
      judgeError = String(err.message || err);
    }
  }

  const { decision, note } = decide(checks, proposal);
  const entry = {
    id: uid('FB'),
    createdAt: new Date().toISOString(),
    orderId: result.orderId,
    eventId: fb.eventId || null,
    eventTitle: fb.eventId ? result.events.find((e) => e.id === fb.eventId)?.title : 'Overall score',
    text: fb.text,
    reviewer: fb.reviewer || 'anonymous',
    suggestedImpact: fb.suggestedImpact ?? null,
    suggestedOverall: fb.suggestedOverall ?? null,
    checks,
    proposal,
    decision,
    note: note || null,
    judge,
    judgeError,
    memoryId: null,
  };
  if (decision === 'ACCEPTED') entry.memoryId = commitProposal(store, entry).id;
  store.logFeedback(entry);
  return entry;
}

export function commitProposal(store, entry, { retire } = {}) {
  if (retire) store.updateMemory(retire, { status: 'retired', retiredBy: entry.id });
  return store.addMemory({ ...entry.proposal, source: { feedbackId: entry.id, orderId: entry.orderId, eventId: entry.eventId, reviewer: entry.reviewer } });
}

/** Human decision on a NEEDS_REVIEW item. */
export function resolveReview(store, feedbackId, approve, { retireConflicting = true } = {}) {
  const entry = store.feedback.find((f) => f.id === feedbackId);
  if (!entry || entry.decision !== 'NEEDS_REVIEW') return null;
  if (approve) {
    const mem = commitProposal(store, entry, { retire: retireConflicting ? entry.checks.contradiction.ref : undefined });
    store.updateFeedback(feedbackId, { decision: 'ACCEPTED', note: `approved by reviewer${retireConflicting ? `; retired ${entry.checks.contradiction.ref}` : ''}`, memoryId: mem.id });
  } else {
    store.updateFeedback(feedbackId, { decision: 'REJECTED', note: 'rejected by reviewer' });
  }
  return store.feedback.find((f) => f.id === feedbackId);
}
