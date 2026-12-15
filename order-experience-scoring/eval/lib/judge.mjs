// RAGAS-style LLM judge. It is the only component that reads the ground-truth narrative
// (orderSummary); the scorer never sees it. It grades the scorer's output, not the order.
// Besides the built-in measures (root cause, unsupported claims, severity) it scores any number
// of custom KPIs that a user defines as a prompt, in the same call.

import { callModel } from '../../js/llm.js';

export const DEFAULT_JUDGE_SYSTEM = `You evaluate an automated airline "order experience score". You receive:
1. GROUND TRUTH: a narrative of what really happened to the customer, and the fault scenario the order was built to exhibit (or "no fault" for a control order). It may be missing for unlabelled orders.
2. SCORER OUTPUT: the score (0-100, baseline 80; bands Excellent >= 85, Good 70-84, Fair 50-69, Poor < 50), its summary, key drivers and per-event impacts with rationales.

Judge strictly and only from these inputs:
- rootCause: "identified" if the scorer's events or summary name the actual fault (not just a generic disruption around it); "partial" if it names a symptom but not the fault; "missed" if absent. For a no-fault control, "identified" means the scorer did not invent a fault, "missed" means it penalised the customer for a fault that did not happen. Use "not_applicable" when there is no ground truth.
- unsupportedClaims: statements that contradict the ground truth. Do not list omissions here.
- severity and expected range: what a fair experience score would be for this customer.
- custom metrics, if any: score each from 0 (fails the criterion) to 1 (fully meets it) and give a one-sentence reason.
Call submit_judgement.`;

export function judgeTool(customKpis = []) {
  const props = {
    rootCause: { type: 'string', enum: ['identified', 'partial', 'missed', 'not_applicable'], description: 'Did the scorer identify what went wrong (or, for a no-fault order, correctly find no fault)?' },
    rootCauseNote: { type: 'string', description: 'One sentence: which scorer event or statement shows it, or what was missed.' },
    unsupportedClaims: { type: 'array', items: { type: 'string' }, description: 'Statements in the scorer output that contradict or are not supported by the ground truth. Empty if none.' },
    severity: { type: 'string', enum: ['too_lenient', 'about_right', 'too_harsh', 'not_applicable'], description: 'Is the overall score appropriate for the experience described?' },
    expectedMin: { type: 'number', description: 'Lowest score (0-100) you would accept for this experience' },
    expectedMax: { type: 'number', description: 'Highest score (0-100) you would accept' },
  };
  const required = ['rootCause', 'rootCauseNote', 'unsupportedClaims', 'severity', 'expectedMin', 'expectedMax'];
  if (customKpis.length) {
    props.custom = {
      type: 'array', description: 'One entry per custom metric, in the order given.',
      items: { type: 'object', properties: { id: { type: 'string', enum: customKpis.map((k) => k.id) }, score: { type: 'number', description: '0 to 1' }, reason: { type: 'string' } }, required: ['id', 'score', 'reason'] },
    };
    required.push('custom');
  }
  return { name: 'submit_judgement', description: 'Submit the evaluation of the scorer output.', schema: { type: 'object', properties: props, required } };
}
export const JUDGE_TOOL = judgeTool();

export function judgeMessage({ row, summary, trial, customKpis = [] }) {
  const truth = summary
    ? `Scenario: ${row.label === 'CONTROL' ? 'no fault (control)' : row.label === 'FAILURE' ? 'FAULT' : 'unlabelled'}${row.scenarioId ? ` - ${row.scenarioId} ${row.scenarioName || ''}` : ''}${row.category ? ` (${row.category})` : ''}\nNarrative: ${summary}`
    : 'Not available for this order: judge the custom metrics from the scorer output alone and use not_applicable for root cause and severity.';
  const events = trial.events.map(([id, type, impact, why]) => `- ${id} ${type} ${impact > 0 ? '+' : ''}${impact}${why ? `: ${why}` : ''}`).join('\n');
  let msg = `GROUND TRUTH\n${truth}\n\nSCORER OUTPUT\nScore: ${trial.score} (${trial.band})\nSummary: ${trial.summary || ''}\nKey drivers: ${(trial.keyDrivers || []).join(' | ')}\nEvents:\n${events}`;
  if (customKpis.length) msg += `\n\nCUSTOM METRICS (score each 0-1)\n${customKpis.map((k) => `- ${k.id} "${k.name}": ${k.prompt}`).join('\n')}`;
  return msg;
}

export async function judgeOne(settings, { row, summary, trial, systemPrompt, customKpis = [] }, fetchImpl) {
  const t0 = Date.now();
  try {
    const resp = await callModel(settings, { system: systemPrompt || DEFAULT_JUDGE_SYSTEM, messages: [{ role: 'user', content: judgeMessage({ row, summary, trial, customKpis }) }], tool: judgeTool(customKpis), effort: settings.effort }, fetchImpl);
    const j = resp.json || {};
    if (!summary) { j.rootCause = 'not_applicable'; j.severity = 'not_applicable'; }
    if (Array.isArray(j.custom)) j.custom = Object.fromEntries(j.custom.filter((c) => c && c.id).map((c) => [c.id, { score: Math.max(0, Math.min(1, Number(c.score) || 0)), reason: c.reason || '' }]));
    return { ...j, model: resp.model, usage: resp.usage, latencyMs: Date.now() - t0 };
  } catch (e) {
    return { error: e.message, latencyMs: Date.now() - t0 };
  }
}
