# Order experience score — evaluation (offline-mock-memory)

offline/heuristic-v1 · memory mock-memory.json (89 active) · 1000 orders · 3 trial(s) · baseline offline-no-memory

**Not ready to rely on yet.** Of 820 orders where something went wrong for the customer, the score flagged 414 (about 5 in 10). It also wrongly flagged 48 of 180 orders that went well (about 1 in 4).

**Recommended next steps**

1. Do not adopt the change being tested as it is: it made the score less accurate than offline-no-memory.
2. Add detection for the 13 kinds of problem the scorer cannot see yet (listed under Findings). This is the single biggest improvement available.
3. Give more credit for good recovery in the scoring rules, prompt or memory, so staff are not sent to customers who were already looked after.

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

- **Fail: The score catches about 5 in 10 bad experiences and wrongly flags about 1 in 4 good ones.** Of 820 orders where something went wrong for the customer, 414 scored below 70 and were correctly flagged; the other 406 looked fine to the score. Of 180 orders that went well, 48 were wrongly flagged as bad experiences. Overall the score gets 62% right, counting bad and good orders equally (the target is 85%). *What to do:* Do not use the score on its own to decide which customers need follow-up yet. Moving the line from 70 to 67 would help a little (68% right), but the bigger gains come from the fixes below.
- **Fail: The score only partly tells bad experiences apart from good ones.** Take one order that went wrong and one that went well: the score rates the bad one lower 65 times out of 100 (guessing would give 50, a perfect score 100). On average, bad experiences score 70.5 and good ones 77.6, a gap of only 7.1 points. *What to do:* This is a problem with what the score can see, not with where the line is drawn. First add detection for the kinds of problem the scorer cannot see yet (listed below).
- **Fail: 13 of 41 kinds of problem are invisible to the scorer.** The part of the system that reads the order history cannot recognise these problems yet, so the score only sees the routine changes around them. For example: Queue or workflow item not worked; Travel document or visa validity broken by a reroute; Partner retry loop without resolution; Fare attribute silently changed; and 9 more. *What to do:* Add detection for the 13 kinds of problem the scorer cannot see yet (listed under Findings). This is the single biggest improvement available.
- **Fail: 21 kinds of problem usually go unnoticed.** Customers who had these problems mostly got a score of 70 or more, so they would not be flagged for follow-up. The worst: Operating carrier or equipment change (typical score 94); Involuntary cabin or product downgrade (typical score 90); Service sold that the operating carrier cannot fulfil (typical score 89); Duplicate or excess collection (typical score 89); and 17 more. *What to do:* Most of these are problems the scorer cannot see yet. Add detection for them first, then re-run this evaluation.
- **Fail: Serious problems are often scored too kindly.** Each kind of problem has an expected score range (for example a severe failure should score under 60). 47% of orders landed in their range. 480 orders scored higher than their problem deserves and 48 scored lower. *What to do:* Make the penalties for serious problems larger, so their scores better reflect how bad the experience was.
- **Fail: Scores shifted compared with offline-no-memory: about 1 in 8 orders changed rating.** 12.4% of orders moved to a different rating (for example from Good to Fair), and 5.6% switched between "bad experience" and "fine". On average a score moved 1.96 points, and scores fell by 0.53 overall. The share the score gets right went from 64.4% to 61.9%. *What to do:* Do not adopt the change being tested as it is: it made the score less accurate than offline-no-memory.
- **Warn: 16 kinds of problem the scorer can see are rarely flagged as the cause.** The scorer recognises these events but usually does not count them against the experience. For example: Refund past committed timeline (flagged in 0% of cases); Involuntary change repriced as voluntary (flagged in 0% of cases); Paid ancillary not carried to the new segment (flagged in 0% of cases); Service sold that the operating carrier cannot fulfil (flagged in 0% of cases); and 12 more. *What to do:* Review how much weight the scoring rules or prompt give to events the scorer recognises but rarely counts as the cause.
- **Warn: 4 kinds of well-handled disruption are scored as bad experiences.** In these orders the airline did the right thing, for example rebooking or refunding on time, yet the score still rates the experience as poor. It punishes the disruption itself more than it rewards a good recovery. Examples: Cancellation rebooked with all services carried over (typical score 66); EU261/UK261 delay proactively assessed and paid (typical score 68); Overnight rebook with hotel and meals provided (typical score 57); Special assistance and meal carried over after change (typical score 69). *What to do:* Give more credit for good recovery in the scoring rules, prompt or memory, so staff are not sent to customers who were already looked after.
- **Warn: 8 kinds of problem get very different scores from one customer to the next.** Customers with the same kind of problem can be rated quite differently, depending on what else happened on their booking. For example: Repeat contact on an unresolved issue (scores from 38 to 84); Fee charged that policy waives (scores from 49 to 88); Inconsistent information given across contacts (scores from 54 to 89); Queue or workflow not worked (scores from 55 to 89); and 4 more. *What to do:* For the kinds of problem with the widest spread of scores, check which other events push the score up or down, and whether that is fair.
- **Pass: Scoring the same order again gives the same result.** Each of 1,000 orders was scored 3 times and got the same score every time. This is expected for the free offline scorer, which follows fixed rules; run the evaluation with Claude to check the AI's consistency. *What to do:* No action needed.
- **Pass: Every reason given for a score can be traced back to the order record.** All 50,196 pieces of evidence the score cites exist in the orders. *What to do:* No action needed.
- **Pass: Names, dates and booking numbers do not affect the score.** Changing passenger names, shifting all dates or renumbering the booking left every score unchanged, as it should. *What to do:* No action needed.
- **Pass: No technical failures.** 6,000 scoring attempts ran without errors. This run had no API cost. *What to do:* No action needed.
