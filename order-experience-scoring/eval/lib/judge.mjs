// RAGAS-style LLM judge. It is the only component that reads the ground-truth narrative
// (orderSummary); the scorer never sees it. It grades the scorer's explanation, not the order.

import { callModel } from '../../js/llm.js';

export const JUDGE_TOOL = {
  name: 'submit_judgement',
  description: 'Submit the evaluation of the scorer output against the ground-truth narrative.',
  schema: {
    type: 'object',
    properties: {
      rootCause: { type: 'string', enum: ['identified', 'partial', 'missed', 'not_applicable'], description: 'Did the scorer identify what went wrong (or, for a no-fault order, correctly find no fault)?' },
      rootCauseNote: { type: 'string', description: 'One sentence: which scorer event or statement shows it, or what was missed.' },
      unsupportedClaims: { type: 'array', items: { type: 'string' }, description: 'Statements in the scorer summary/drivers that contradict or are not supported by the narrative. Empty if none.' },
      severity: { type: 'string', enum: ['too_lenient', 'about_right', 'too_harsh'], description: 'Is the overall score appropriate for the experience the narrative describes?' },
      expectedMin: { type: 'number', description: 'Lowest score (0-100) you would accept for this experience' },
      expectedMax: { type: 'number', description: 'Highest score (0-100) you would accept' },
    },
    required: ['rootCause', 'rootCauseNote', 'unsupportedClaims', 'severity', 'expectedMin', 'expectedMax'],
  },
};

export const JUDGE_SYSTEM = `You evaluate an automated airline "order experience score". You receive:
1. GROUND TRUTH: a narrative of what really happened to the customer, and the fault scenario the order was built to exhibit (or "no fault" for a control order).
2. SCORER OUTPUT: the score (0-100, baseline 80; bands Excellent >= 85, Good 70-84, Fair 50-69, Poor < 50), its summary, key drivers and per-event impacts.

Judge strictly and only from these inputs:
- rootCause: "identified" if the scorer's events or summary name the actual fault (not just a generic disruption around it); "partial" if it names a symptom but not the fault; "missed" if absent. For a no-fault control, "identified" means the scorer did not invent a fault, "missed" means it penalised the customer for a fault that did not happen.
- unsupportedClaims: statements that contradict the ground truth. Do not list omissions here.
- severity and expected range: what a fair experience score would be for this customer.
Call submit_judgement.`;

export function judgeMessage({ row, summary, trial }) {
  return `GROUND TRUTH
Scenario: ${row.label === 'CONTROL' ? 'no fault (control)' : 'FAULT'} - ${row.scenarioId} ${row.scenarioName} (${row.category})
Narrative: ${summary}

SCORER OUTPUT
Score: ${trial.score} (${trial.band})
Summary: ${trial.summary || ''}
Key drivers: ${(trial.keyDrivers || []).join(' | ')}
Events: ${trial.events.map(([id, type, impact]) => `${id} ${type} ${impact > 0 ? '+' : ''}${impact}`).join('; ')}`;
}

export async function judgeOne(settings, { row, summary, trial }, fetchImpl) {
  const t0 = Date.now();
  try {
    const resp = await callModel(settings, { system: JUDGE_SYSTEM, messages: [{ role: 'user', content: judgeMessage({ row, summary, trial }) }], tool: JUDGE_TOOL, effort: settings.effort }, fetchImpl);
    const j = resp.json || {};
    return { ...j, model: resp.model, usage: resp.usage, latencyMs: Date.now() - t0 };
  } catch (e) {
    return { error: e.message, latencyMs: Date.now() - t0 };
  }
}
