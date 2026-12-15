# Order experience score — evaluation (offline-no-memory)

offline/heuristic-v1 · memory none · 1000 orders · 3 trial(s)

| # | KPI | Result | Status |
|---|---|---|---|
| 1 | Accuracy (main) | 64.4% — balanced accuracy | Fail |
| 2 | Score drift (main) | no baseline — run with --baseline to measure | Not measured |
| 3 | Repeatability (main) | 0 pts — mean SD across trials | Pass |
| 4 | Scenario consistency | 2.09 pts — median within-scenario SD | Pass |
| 5 | Discrimination | 0.634 — ROC AUC | Fail |
| 6 | Severity alignment | 46% — scores inside the expected range | Fail |
| 7 | Root-cause detection | 29.5% — failure orders with the root cause surfaced | Fail |
| 8 | Grounding and faithfulness | 100% — cited evidence paths that resolve | Pass |
| 9 | Robustness | 0 pts — mean \|Δ\| after irrelevant edits | Pass |
| 10 | Operational reliability and cost | 0% — calls that failed after retries | Pass |

## Findings

- **Fail: Balanced accuracy 64.4% at the 70 threshold.** 400 of 820 failure orders score below 70 (recall 48.8%); 144 of 180 controls score 70 or more (specificity 80%). The best single threshold would be 66 (balanced accuracy 65.7%), so part of the error is calibration: scores sit on the wrong side of the threshold.
- **Fail: 21 failure scenarios mostly score 70 or above.** B3 Operating carrier or equipment change (mean 90.4); B5 Involuntary cabin or product downgrade (mean 88.5); A3 Service sold that the operating carrier cannot fulfil (mean 87.4); E4 Duplicate or excess collection (mean 87.4); D1 Order item unconfirmed beyond SLA (mean 86); E5 Paid and undelivered, nothing raised (mean 86); G4 Data quality defect affecting fulfilment (mean 85.4); D2 Partner fulfilment status unretrievable (mean 85.3); G1 Partner retry loop without resolution (mean 85.3); A4 Order created from a split/merge with orphaned references (mean 84); B7 Denied boarding or oversale (mean 81.4); E7 Authorisation expired before settlement (mean 81.4); and 9 more.
- **Warn: 3 control scenarios score below 70.** N02 Cancellation rebooked with all services carried over (mean 65.4); N13 Overnight rebook with hotel and meals provided (mean 57.9); N15 Special assistance and meal carried over after change (mean 66.9). These are disruptions the airline handled correctly; the score penalises the disruption itself more than it credits the recovery.
- **Fail: 13 of 41 failure scenarios have no event type the extractor can emit.** Add extractor rules (and event types) for: G3 Queue or workflow item not worked; H4 Travel document or visa validity broken by a reroute; G1 Partner retry loop without resolution; C6 Fare attribute silently changed; H5 Duty of care not provided; D2 Partner fulfilment status unretrievable; E6 Compensation paid twice for the same event (airline-side money fault); H1 Compensation obligation not assessed after a qualifying delay; D1 Order item unconfirmed beyond SLA; A4 Orphaned references after an order split or merge; B5 Involuntary cabin or product downgrade; D4 Ticket not reissued after an involuntary change; D6 Order stuck mid-transaction. Until then the scorer can only see the disruption around these faults, not the fault itself.
- **Warn: 16 modelled scenarios are rarely detected.** E1 Refund past committed timeline: 0% (expects REFUND); E8 Involuntary change repriced as voluntary: 0% (expects PAYMENT_DUE); C1 Paid ancillary not carried to the new segment: 0% (expects ANCILLARY_FAILED); A3 Service sold that the operating carrier cannot fulfil: 0% (expects ANCILLARY_FAILED); C2 Baggage allowance reduced by fare or carrier mapping: 0% (expects ANCILLARY_FAILED); C7 Meal or dietary service not carried: 0% (expects ANCILLARY_FAILED); B3 Operating carrier or equipment change: 0% (expects SCHEDULE_CHANGE or ANCILLARY_FAILED); E5 Paid and undelivered, nothing raised: 0% (expects ANCILLARY_FAILED); G4 Data quality defect affecting fulfilment: 0% (expects ANCILLARY_FAILED); C3 Special assistance dropped or left unconfirmed: 0% (expects ANCILLARY_FAILED); E2 Refund amount below entitlement: 0% (expects REFUND); E4 Duplicate or excess collection: 0% (expects PAYMENT_DUE); D5 Service detached from any live segment: 0% (expects ANCILLARY_FAILED); E3 Fee charged that policy waives: 0% (expects PAYMENT_DUE); F3 Inconsistent information given across contacts: 25% (expects CUSTOMER_CONTACT); F5 Notification sent to an unreachable contact number: 45% (expects MISSED_CONNECTION).
- **Pass: Scores are identical on every repeat.** 1000 orders were each scored 3 times with the same result. The offline engine is deterministic, so this is expected; run the Claude engine with --trials 3 to measure model repeatability.
- **Warn: 7 scenarios score inconsistently across their orders.** F2 (SD 13.33, 50-87); F3 (SD 12.07, 59-88); E3 (SD 11.16, 53-84); F1 (SD 11.14, 58-88); G3 (SD 10.71, 59-88); F5 (SD 9.15, 59-88); C7 (SD 8.13, 59-76). The same fault scores differently depending on surrounding events; check which events drive the spread.
