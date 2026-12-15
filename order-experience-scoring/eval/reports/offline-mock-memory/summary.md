# Order experience score — evaluation (offline-mock-memory)

offline/heuristic-v1 · memory mock-memory.json (89 active) · 1000 orders · 3 trial(s) · baseline offline-no-memory

| # | KPI | Result | Status |
|---|---|---|---|
| 1 | Accuracy (main) | 61.9% — balanced accuracy | Fail |
| 2 | Score drift (main) | 1.96 pts — mean \|Δ\| vs baseline | Fail |
| 3 | Repeatability (main) | 0 pts — mean SD across trials | Pass |
| 4 | Scenario consistency | 3.1 pts — median within-scenario SD | Pass |
| 5 | Discrimination | 0.652 — ROC AUC | Fail |
| 6 | Severity alignment | 47.2% — scores inside the expected range | Fail |
| 7 | Root-cause detection | 30.4% — failure orders with the root cause surfaced | Fail |
| 8 | Grounding and faithfulness | 100% — cited evidence paths that resolve | Pass |
| 9 | Robustness | 0 pts — mean \|Δ\| after irrelevant edits | Pass |
| 10 | Operational reliability and cost | 0% — calls that failed after retries | Pass |

## Findings

- **Fail: Balanced accuracy 61.9% at the 70 threshold.** 414 of 820 failure orders score below 70 (recall 50.5%); 132 of 180 controls score 70 or more (specificity 73.3%). The best single threshold would be 67 (balanced accuracy 68%), so part of the error is calibration: scores sit on the wrong side of the threshold.
- **Fail: 21 failure scenarios mostly score 70 or above.** B3 Operating carrier or equipment change (mean 93.7); B5 Involuntary cabin or product downgrade (mean 90); A3 Service sold that the operating carrier cannot fulfil (mean 89.1); E4 Duplicate or excess collection (mean 88.6); D1 Order item unconfirmed beyond SLA (mean 87); E5 Paid and undelivered, nothing raised (mean 87); D2 Partner fulfilment status unretrievable (mean 86.3); A4 Order created from a split/merge with orphaned references (mean 86); G1 Partner retry loop without resolution (mean 86); G4 Data quality defect affecting fulfilment (mean 85.8); B7 Denied boarding or oversale (mean 82.8); E7 Authorisation expired before settlement (mean 79.9); and 9 more.
- **Warn: 4 control scenarios score below 70.** N02 Cancellation rebooked with all services carried over (mean 66.3); N10 EU261/UK261 delay proactively assessed and paid (mean 68.1); N13 Overnight rebook with hotel and meals provided (mean 57.1); N15 Special assistance and meal carried over after change (mean 68.8). These are disruptions the airline handled correctly; the score penalises the disruption itself more than it credits the recovery.
- **Fail: 13 of 41 failure scenarios have no event type the extractor can emit.** Add extractor rules (and event types) for: G3 Queue or workflow item not worked; H4 Travel document or visa validity broken by a reroute; G1 Partner retry loop without resolution; C6 Fare attribute silently changed; H5 Duty of care not provided; D2 Partner fulfilment status unretrievable; E6 Compensation paid twice for the same event (airline-side money fault); H1 Compensation obligation not assessed after a qualifying delay; D1 Order item unconfirmed beyond SLA; A4 Orphaned references after an order split or merge; B5 Involuntary cabin or product downgrade; D4 Ticket not reissued after an involuntary change; D6 Order stuck mid-transaction. Until then the scorer can only see the disruption around these faults, not the fault itself.
- **Warn: 16 modelled scenarios are rarely detected.** E1 Refund past committed timeline: 0% (expects REFUND); E8 Involuntary change repriced as voluntary: 0% (expects PAYMENT_DUE); C1 Paid ancillary not carried to the new segment: 0% (expects ANCILLARY_FAILED); A3 Service sold that the operating carrier cannot fulfil: 0% (expects ANCILLARY_FAILED); C2 Baggage allowance reduced by fare or carrier mapping: 0% (expects ANCILLARY_FAILED); C7 Meal or dietary service not carried: 0% (expects ANCILLARY_FAILED); B3 Operating carrier or equipment change: 0% (expects SCHEDULE_CHANGE or ANCILLARY_FAILED); E5 Paid and undelivered, nothing raised: 0% (expects ANCILLARY_FAILED); G4 Data quality defect affecting fulfilment: 0% (expects ANCILLARY_FAILED); C3 Special assistance dropped or left unconfirmed: 0% (expects ANCILLARY_FAILED); E2 Refund amount below entitlement: 0% (expects REFUND); E4 Duplicate or excess collection: 0% (expects PAYMENT_DUE); D5 Service detached from any live segment: 0% (expects ANCILLARY_FAILED); E3 Fee charged that policy waives: 0% (expects PAYMENT_DUE); F3 Inconsistent information given across contacts: 40% (expects CUSTOMER_CONTACT); F5 Notification sent to an unreachable contact number: 45% (expects MISSED_CONNECTION).
- **Fail: Drift vs baseline: mean -0.53 pts, 12.4% of orders changed band.** PSI 0.087 (stable). Balanced accuracy went from 64.4% to 61.9%, so the change hurt accuracy. Largest category shift: Servicing and communication conduct (-3.69).
- **Pass: Scores are identical on every repeat.** 1000 orders were each scored 3 times with the same result. The offline engine is deterministic, so this is expected; run the Claude engine with --trials 3 to measure model repeatability.
- **Warn: 8 scenarios score inconsistently across their orders.** F2 (SD 14.39, 38-84); E3 (SD 13.66, 49-88); F3 (SD 13.55, 54-89); G3 (SD 12.02, 55-89); F1 (SD 11.07, 56-87); F5 (SD 10.77, 52-89); E6 (SD 9.41, 62-96); C7 (SD 8.54, 56-76). The same fault scores differently depending on surrounding events; check which events drive the spread.
