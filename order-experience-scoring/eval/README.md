# Evaluation harness

Runs a golden data set or a labelled set of order histories through the order experience scorer,
then reports on **11 KPIs**. The main KPIs are **golden-set agreement** (does each order get the
score the team agreed?), **accuracy**, **score drift** and **repeatability**. Like RAGAS,
each metric is a small, documented calculation with a pass/warn/fail threshold. There is also an
optional LLM judge for the metrics that need judgement (root-cause recall, explanation
faithfulness, severity). It has no dependencies and runs on Node 18+.

```
dataset (zip | folder)  ──►  run.mjs  ──►  runs/<name>.json  ──►  report.mjs  ──►  reports/<name>/report.html
   labels from the index       N trials per order          (+ a baseline run)        kpis.json, summary.md
   orderSummary removed        + perturbed copies
                               + optional LLM judge
```

## Golden data set (the main check)

A **golden set** is a JSON file of orders for each scenario, each with the score the team agreed it
should get. The evaluation scores every order and checks the result against that agreed score. This
is KPI 1, **Golden-set agreement**.

```json
{
  "goldenSet": "Airline disruption golden set",
  "description": "Agreed by the CX team, Dec 2026",
  "tolerance": 5,
  "cases": [
    {
      "caseId": "B1-01",
      "scenarioId": "B1",
      "scenarioName": "Flight cancelled, rebooked next day",
      "expectedScore": 45,
      "tolerance": 5,
      "label": "FAILURE",
      "notes": "Why the team agreed on this score",
      "order": { "orderId": "…", "changeGroup": [ … ] }
    }
  ]
}
```

* `expectedScore` (0–100) and `order` (the order history JSON) are required. Instead of embedding
  `order`, a case can name a `"file"`: upload the order files together with the golden set, or keep
  them next to it for the CLI (or pass `--orders <folder>`).
* Each order must be a versioned order history like the sample orders:
  `changeGroup[].changeOperationGroup[]`, with `orderVersionNumber` and `changeOperation[].new.order`.
  A flat change log (`changeGroup[]` of `{ changeGroupId, changes[] }`) gives the scorer no events to
  read, so it is refused when the set is loaded, rather than scored at the 80 baseline. An order
  that reaches a run in the wrong shape is recorded as not scored, with no model or judge call.
  Convert such orders first (see below).
* `label` is `FAILURE` (went wrong for the customer) or `CONTROL` (went well). Any other label, such
  as `AT_RISK`, or none, is read from the agreed score: below 70 is `FAILURE`, 70 or more `CONTROL`.
* Include some `CONTROL` cases. KPI 2 **Accuracy** and KPI 6 **Discrimination** count false alarms on
  orders that went well, so a set where every case went wrong cannot measure them. The report then
  shows only how many bad orders were caught ("41 of 41 caught") and marks Accuracy as not measured.
  About one control for every three bad cases is enough.

### Orders kept as a flat change log

`node eval/convert.mjs <golden-set.json | order.json | folder> [--out <file or folder>]` (or
`npm run eval:convert -- …`) converts them to versioned histories. On the Evaluation page, loading a
golden set with such orders shows **Convert to versioned histories and load**; then use **Download as
golden set** to keep the converted file. A golden set keeps its cases, agreed scores and notes; only
the orders change.

Each converted order records the converter version in `conversion.converterVersion`. When the app
improves the converter, a file converted earlier misses what the scorer now reads: the first version
kept payments, tickets and notifications only as text notes, so those orders score too high. Loading
such a file shows a red **Check this file first** warning, and the report's golden-set finding says
the results are not reliable. Load the original change-log file again instead: the app converts it
with the current rules. Keep the change-log file as the master copy and treat a downloaded converted
file as a snapshot.

The conversion is mechanical and the same for every order. It never reads a scenario, label, agreed
score or case note. Earlier values are rebuilt from each change's `oldValue`.

* **Mapped to fields the scorer reads:**
  * flights cancelled by the carrier, schedule changes and delays
  * rebooking onto a replacement flight
  * booked services that were cancelled, dropped or not delivered
  * ancillaries bought and change fees charged
  * refunds, including a refund still unpaid after its committed date when the order was retrieved
  * compensation, coupons flown, an outstanding balance, and customer contacts from servicing cases
* **Mapped to the order's own lists:** payments become `paymentFunctions` and tickets become
  `tickets` (coupons keyed by `flightSegmentID`), with the production field names and statuses.
* **Mapped to record lists:** boarding, partner messages, notifications, servicing cases with their
  commitments, exceptions, transactions, connections, document checks and channel views. Production
  orders say the same things with `attributeExtensions` flags and notes; both are read (see
  [What the scorer reads](#what-the-scorer-reads)).
* **Mapped to extensions:** fare conditions (cabin, brand, refundability, change fee, bags) on each
  flight item, aircraft, cabin seat types and operating carrier changes on segments, and the seat
  type a seat product promises.
* **Snapshot at retrieval:** the order as it stood when it was retrieved is added as a last version,
  so problems still open at that time (an unpaid refund, an unworked case) are visible.
* `tolerance` is how far the score may be from the agreed score and still pass. It defaults to the
  set's `tolerance`, or 5 points.
* `label` is optional. Without it, an agreed score below 70 counts as a bad experience (FAILURE), so
  the accuracy KPI works too.
* The agreed scores, case ids and notes are never shown to the scorer.
* An index CSV can carry the same information in `expectedScore` and `tolerance` columns.

**On the Evaluation page:** in step 1, click **Upload golden set (JSON)** (select the order files
too if the cases name files), **Try the sample golden set**, or **Download golden-set template**.
The table under the summary shows every order's label, scenario, agreed score and tolerance, and
you can edit them there. **Download as golden set** saves the orders with their agreed scores as a
golden-set file. That is how you build one from any uploaded orders. **Fill empty agreed scores from
the last run** starts you from what the scorer gave, for the team to review and correct.

**From the command line:**

```bash
node eval/run.mjs --golden eval/golden/sample-golden.json --memory none --trials 3
node eval/report.mjs --run eval/runs/offline-<date>.json
```

The run prints how many orders were within tolerance and lists the misses. The report's
**Golden-set agreement** section shows:

* **Measures:** the share within tolerance, the average miss, the bias (whether scores run high or
  low), the largest miss, and whether the rating band and good/bad verdict match.
* **Chart:** each order's score against its agreed score ± tolerance.
* **Tables:** every order and every scenario.

The default targets are **90%** of orders within tolerance (warn below 90%, fail below 75%) and an
average miss of **5 points** or less (warn up to 8). You can change them in step 4, KPI definitions.

`eval/golden/sample-golden.json` is a sample built from the 5 bundled orders. **Its agreed scores
are examples only:** replace them with the scores your team agrees. `eval/golden/template.json` is
the empty template.

## What the scorer reads

Besides flights, services, refunds, fees and notes, the scorer reads these signals. Each becomes an
event with evidence paths into the history. A defect reported when it happened is not reported again
when the order is last seen.

| Defect | Production flag or record | Converted change log |
|---|---|---|
| Payment failed | `paymentFunctions[].paymentStatus` DECLINED, AUTHORIZATION_EXPIRED, SETTLEMENT_FAILED; `ticketedBeforeSettlementInd` | same |
| Charged twice | `paymentFunctions[].attributeExtensions.retryOfPaymentId` or `retryOfPaymentRefId`, both SETTLED | same |
| Fee for an airline-caused change | a new payment with `paymentPurpose` CHANGE_FEE or FARE_DIFFERENCE after a cancellation or disruption | same |
| Ticket not reissued | an active, unflown flight with no open coupon in `tickets` | same |
| Rebooked after a cancellation | a REPLACES relationship, or a new segment on the same journey (`productSubType` JOURNEY) as a segment with `cancelledInd`; `involuntaryRebookInd`, `involuntaryRerouteInd`, `passengerAcceptanceStatus` NOT_REQUESTED | same |
| Denied boarding | service item `serviceStatus` DENIED_BOARDING or `boardingStatus` DENIED_BOARDING_INVOLUNTARY, `deniedBoardingTypeCode`, `checkedInInd` | `boardingStatuses` |
| Cabin downgrade | `involuntaryDowngradeInd` without `passengerConsentInd` | fare conditions cabin |
| Fare conditions worse | `allowanceReducedInd`; fare component `repricedDuringInvoluntaryRebookInd` not notified; during an involuntary rebook, a higher `orderRules` fee, `refundDescription` or `allowedModificationInd` turned off, fewer `freeBaggageAllowance.pieces` | fare conditions |
| Missed connection | `connectionBrokenInd`; journey `connections` with `minimumConnectionMinutes` against arrival and departure times | `connections` and arrival times |
| Overnight or unsociable rebook | `overnightRebookInd`, `unsociableHourInd`, `hotelOfferedInd`, or the airport local times | local times |
| Service not delivered | `UNABLE_TO_FULFIL`, `fulfilmentFailureReasonCode`, `deliveredInd` false; a paid extra still open after the journey was flown; a lie-flat seat (`serviceTypeCode` LFLT) on a cabin whose `cabinSeatTypes` has none; held seats off the new `seatMap` | seat type on the aircraft |
| Service attached to no flight | `travellerActiveInOrderInd` false, `expectedOrderRefId` | `externalOrderRef`, missing parent |
| Partner never confirmed | `slaBreachedInd`, `fulfilmentStatus` or `deliveryStatus` UNKNOWN, `retryCount` or `partnerRequestAttempts`, `transferConfirmationStatus`, `escalatedInd`; traveller `formatValidInd` false; `fqtvTransmissionStatus` REJECTED, `loyaltyTierRecognisedByOperatingCarrierInd` false | `partnerMessages`, frequent-flyer status |
| Change left half done | order `transactionState` or `processingState` PARTIALLY_APPLIED or FAILED, with `failedStep`, `pendingSteps`, `rollbackPerformedInd` | `transactions`, processing state |
| Customer not told | `passengerNotifiedInd` false or `notificationDeliveryStatus` FAILED on a schedule change, delay or cancellation; costs less when departure is more than 3 days away | `notifications` |
| Compensation not assessed | `compensationAssessedInd` false; a flown journey with `delayMinutes` 180 or more and no compensation or goodwill voucher | flown with arrival 3h+ late |
| Refund late or short | refund item `committedByDate`, or `refundRequestDate` + `quotedTimelineMaxDays` (`quotedTimelineBasis` BUSINESS_DAYS), passed while still pending; a negative final `outstandingBalanceAmount` after the refund | refunds |
| Compensation paid twice | same `eventReference` or `eventFlightSegmentID` again with a new `compensationReference`, without `priorPayoutCheckPerformedInd` | same reason twice |
| Documents not rechecked | `transitDocumentCheckPerformedInd` or `documentRecheckPerformedInd` false with `newTransitCountryCodes` | `documentChecks` older than the reroute |
| Queue not worked, promise missed, message undelivered, conflicting answers, bad passenger data | operational and call notes; note `attributeExtensions` `caseStatus` UNASSIGNED with `targetResponseMinutes`, `commitmentDueDateTime`, `orderVersionViewed` older than the order | `servicingCases`, `exceptions`, `notifications`, `channelViews` |

Times in production orders are UTC with the airport offset in `timeZone`; overnight and unsociable
hours are judged in local time. Note-based rules match common operational phrasing. A model reads the
notes as written, so it can catch wording the rules miss.

**When the order was looked at.** Late refunds, missed promises and unworked queues depend on when
the order is judged. By default that is the time of the last change. If your golden cases are judged
"as of" a later date, add it to each order as `retrievedAt` (an ISO time, for example
`"retrievedAt": "2026-12-22T09:00:00Z"`). The scorer reads it; it never reads `orderSummary`, so a
date written only there is not seen. Without `retrievedAt`, cases such as "refund still pending a
week after the promised date" can only be judged on what had happened by the last change.

### Calibration

The offline points use severity tiers (`DEFECT`, `LOST_SERVICE` and `CANCELLATION` in
`js/heuristic.js`): minor about −5, moderate −10 to −15, major −20 to −25, critical −30 and over. The
anchor is the golden set's "flight cancelled and rebooked next day = 45". An overnight wait costs
points only when nothing was done about it: hotel and meals, or days of notice with the new flight
confirmed at once, keep a cancellation Good.

Measured with the offline engine:

| Check | Before | After |
|---|---|---|
| "What went wrong" golden set v1 (flat change log, converted), 41 cases: within ±5 of the agreed score | 1 | 19 |
| … average miss | 26.3 | 5.6 |
| "What went wrong" golden set v2 (production versioned histories), within ±5 | 5 | 26 |
| … within ±10 | 8 | 39 |
| … average miss | 23.1 | 4.9 |
| 1,000 synthetic production orders: failures scored below 70 | 386 of 820 | 736 of 820 |
| … no-fault controls wrongly scored below 70 | 1 of 180 | 12 of 180 |

The v2 cases that still miss by more than 5 are mostly judged "as of" a date that exists only in
their summary (add `retrievedAt`, above), or are scored differently from a similar case elsewhere in
the set (an overdue refund costs 25 points in one case and less in another).

The points were fitted on the 41-case golden set, so its figures flatter the scorer. The 1,000-order
set was used only to check that the rules read production flags and that controls stay Good. A
golden set the scorer was not tuned on is the honest measure: keep some agreed cases aside.

## Evaluation page (UI)

`eval.html` is the same harness in the browser, with no install. Open it from the **Evaluation**
link in the app's top bar (`npm start`, then http://localhost:8080/eval.html, or the GitHub Pages
site). It works in five steps:

1. **Order histories and golden set.** Upload a golden set (see above), or upload the dataset zip as delivered, JSON files plus an index CSV, or a
   folder, or use the 5 bundled samples. Files are read in the browser and never uploaded. Labels
   come from the index CSV (`file`, `label`, `scenarioId`, and optionally `scenarioName`,
   `category`, `createdUtc`). Without an index you can label up to 100 orders in a table.
   Unlabelled orders still get repeatability, robustness, grounding, operations and custom KPIs.
2. **Engine and Claude key.** Offline (free) or Claude, the model and effort, and your API key.
   The key is sent only to api.anthropic.com, is never written into a strategy or run file, and
   is saved in this browser only if you tick "Remember". **Test key** makes one tiny call. Choose the
   memory to score with: none, this browser's memory, the 100-item mock memory, or an uploaded
   memory JSON. The Claude scoring prompt can be edited, for example to A/B-test a prompt against a
   baseline run.
3. **Test strategy.**
   * Runs per order: how many times each order is scored, for repeatability.
   * Which orders: all, a stratified sample of N, or N per scenario.
   * The decision threshold.
   * Robustness edits.
   * The LLM judge, with its own editable prompt. The judge can use **any provider and model**:
     "Same as scoring" reuses the step 2 provider and key; any other provider gets its own model,
     key, endpoint and authentication header, with **Load models** and **Test judge**. For example,
     you can score with Claude Haiku and judge with Claude Sonnet, or score offline and judge with
     an OpenAI or Gemini model. The judge key is kept in this browser only if you tick Remember.
   * Parallel calls, a budget cap, the drift baseline (a saved run or an uploaded run JSON), the run
     name and the seed.
4. **KPI definitions.**
   * Turn any of the 11 KPIs off, rename it, reword the question it answers, and set its pass/warn
     levels.
   * Add **custom KPIs defined by a prompt**. The LLM judge scores every order 0–1 against each
     prompt, and pass/warn apply to the mean. "Add example KPIs" adds three to start from.
   * The scenario expectations (tiers, signals, paired controls) are editable as JSON.
   * The whole strategy exports and imports as JSON, and the CLI accepts an exported strategy as
     `--expectations`.
5. **Run.**
   * The plan shows the call count, input tokens measured on your orders, the cost at list prices
     and a rough duration.
   * A paid run needs a ticked confirmation that states the number of calls and the cost.
   * Progress shows spend and time left. **Cancel** keeps what was scored and **Resume** continues.

The report appears on the page with downloads for the HTML report, the run JSON and kpis.json.
**Recompute** applies changed KPI settings without re-scoring. Runs are kept in the browser
(IndexedDB): open a run's report, use it as the drift baseline, download it or delete it, and
import run JSON files made by the CLI.

## Quick start (CLI)

```bash
cd order-experience-scoring

# 1. Score every order 3 times with the offline engine (free, about 10 s for 1,000 orders)
node eval/run.mjs --data ~/Downloads/synthetic_order_histories_1000.zip --memory none --name offline-no-memory

# 2. Score again with a different setup (here: with the 100-item mock memory)
node eval/run.mjs --data ~/Downloads/synthetic_order_histories_1000.zip --memory memory/mock-memory.json --name offline-mock-memory

# 3. Report the second run, using the first as the drift baseline
node eval/report.mjs --run eval/runs/offline-mock-memory.json --baseline eval/runs/offline-no-memory.json
open eval/reports/offline-mock-memory/report.html
```

`--data` takes the zip as delivered, a folder with `order_index.csv` and `orders/`, or a `.jsonl.gz`.

## Scoring with Claude (paid)

```bash
export ANTHROPIC_API_KEY=...        # your key; it is read from the environment only

# Always look at the plan and estimate first: this makes no API calls
node eval/run.mjs --data ds.zip --engine anthropic --sample per-scenario:3 --trials 3 --perturb none --estimate

# Small pilot run (~60 calls), capped at $10
node eval/run.mjs --data ds.zip --engine anthropic --sample 20 --trials 3 --perturb none --budget-usd 10 --yes

# Full measurement run: 3 orders per scenario x 3 trials, plus the judge
node eval/run.mjs --data ds.zip --engine anthropic --sample per-scenario:3 --trials 3 --perturb rename \
  --judge anthropic --budget-usd 80 --yes --name opus-5-5-high
node eval/report.mjs --run eval/runs/opus-5-5-high.json --baseline eval/runs/offline-no-memory.json

# Another provider with your own key (OpenAI, Gemini, Azure, Mistral, Groq, OpenRouter, Ollama, or a gateway)
OPENAI_API_KEY=... node eval/run.mjs --data ds.zip --engine openai --model <model-id> --sample 20 --trials 3 --yes
LLM_API_KEY=... node eval/run.mjs --data ds.zip --engine custom --base-url https://gateway.example.com/v1 \
  --auth-header X-Api-Key --auth-prefix none --model <model-id> --sample 20 --judge custom --yes
```

* Each provider reads its own key variable (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `AZURE_OPENAI_API_KEY`, …) or `LLM_API_KEY`.
* `--judge <provider>` runs the judge on any provider, with `--judge-model`. On the same provider as `--engine` it reuses the endpoint and model. For another provider, `--judge-base-url`, `--judge-auth-header` and `--judge-auth-prefix` set its endpoint. Its key comes from that provider's variable or `JUDGE_API_KEY`. For example: `JUDGE_API_KEY=... node eval/run.mjs --golden g.json --engine anthropic --model claude-haiku-5-5 --judge openai --judge-model <model-id> --yes`.
* The judge sees placeholders instead of passenger names, e-mails and order numbers, like the scorer.
* List prices are known only for Claude, so other providers show a $0 estimate and `--budget-usd` cannot stop them.

* A paid run does not start without `--yes`. `--budget-usd` stops new calls once the spend estimated from real usage reaches the cap.
* Progress is checkpointed every 25 calls. After an interruption or a budget stop, re-run with `--resume` and the same `--name`.
* Transient errors (429, 5xx, 529 overloaded) are retried with backoff. Other failures are recorded and counted by KPI 10.
* Estimates at list prices for Claude Opus 5.5, effort high, no memory. They assume about 4,000 output tokens per call (thinking plus the tool call):
  * About $0.09 per scoring call.
  * About $46 for the 504-call stratified run.
  * About $91 for all 1,000 orders scored once.
  * The 100-item memory adds about 7,500 input tokens per call.
  * The report shows the real token counts and spend.

## Reading the report

The report opens with a **summary for business readers**:
* A verdict: not ready to rely on yet, usable with care, or ready to use.
* One sentence on how many bad experiences the score catches and how many good orders it wrongly flags.
* What needs attention, the recommended next steps, and what works well.
* A short glossary of the terms used.

The **Findings** follow in plain language, problems first. Each finding says what it means and what
to do, and keeps the statistics under "Technical detail". The KPI sections below hold the full
numbers and charts for analysts.

## The 11 KPIs

| # | KPI | Main metric (pass / warn) | Also reported |
|---|---|---|---|
| 1 | **Golden-set agreement** | Share of golden orders scored within tolerance of the agreed score (≥ 90% / ≥ 75%); average miss ≤ 5 / ≤ 8 pts | Bias (too high or too low), largest miss, RMSE, rating-band and good/bad verdict agreement, every trial within tolerance, per order and per scenario |
| 2 | **Accuracy** | Balanced accuracy of "score < 70 means failure" (≥ 85% / ≥ 70%); recall and specificity must also pass | Confusion matrix, precision, F1, the best threshold, per category, per trial |
| 3 | **Score drift** | Mean \|Δ\| per order vs a baseline run (≤ 2 / ≤ 5 pts); band changes ≤ 5% / ≤ 10% | Mean Δ, p95, PSI, verdict flips, change in accuracy, by category, largest moves, within-run drift between trials, temporal drift by month created |
| 4 | **Repeatability** | Mean SD of the same order across trials (≤ 1.5 / ≤ 3 pts); band flips ≤ 2% / ≤ 5% | % identical, verdict flips, repeatability coefficient, ICC, event-impact SD, least repeatable scenarios and orders |
| 5 | **Scenario consistency** | Median SD within a scenario (≤ 4 / ≤ 8 pts) | Scenario map (range, IQR, mean against the expected band), modal band share, variance explained by scenario |
| 6 | **Discrimination** | ROC AUC, failures below controls (≥ 0.9 / ≥ 0.75) | ROC curve, mean gap, Cohen's d, matched failure/control pairs |
| 7 | **Severity alignment** | Share of scores inside the expected range for the scenario's tier (≥ 80% / ≥ 60%) | Too lenient / too harsh per tier, rank correlation, judge verdict |
| 8 | **Root-cause detection** | Share of failure orders where the fault's signal event appears with a negative impact (≥ 80% / ≥ 60%) | Extractor coverage gaps, unexplained changes, judge root-cause recall |
| 9 | **Grounding and faithfulness** | Cited evidence paths that resolve on the order (≥ 99% / ≥ 95%) | Dropped paths, rejected model events, skipped events, judge faithfulness |
| 10 | **Robustness** | Mean \|Δ\| after edits that should not matter: names, dates, ids (≤ 1 / ≤ 3 pts) | Per edit, band flips, noise floor from repeatability |
| 11 | **Operations** | Calls that failed after retries (≤ 1% / ≤ 5%) | Latency p50/p95, tokens, cost per call and per 1,000 orders, fallbacks |

## Configuration: `config/expectations.json`

Thresholds and the per-scenario ground truth beyond the label are **reviewer assumptions**, kept in
one editable file. After an edit, re-run `report.mjs`; no re-scoring is needed.

* `decisionThreshold`: the score below which an order counts as a failed experience (70).
* `tiers`: the expected score range per severity (severe, major, moderate, handled, clean).
* `scenarios.<id>`:
  * `tier`.
  * `signals`: the event types that show the fault.
  * `gap`: names a fault the extractor has no event type for.
  * `pairedControl`: the no-fault scenario it must score below.
* `thresholds`: the pass/warn levels per KPI. `also` adds secondary checks; the worst grade wins.
* `kpis.<id>` (optional): `{ "enabled": false }` drops a KPI; `name` and `question` relabel it.
* `customKpis` (optional): `[{ "id": "ck1", "name": "...", "prompt": "what the judge checks", "pass": 0.8, "warn": 0.6 }]`.
  Scored by the judge (`--judge <provider>`), numbered after the built-in KPIs.
* `judgeSystemPrompt` (optional): replaces the judge's system prompt.

`--expectations` also accepts a strategy exported from the Evaluation page. Its judge and scoring
prompts are used too. `--scoring-prompt <file>` replaces the Claude scoring system prompt for one run.

## Guarantees

* **No label leakage.**
  * The harness deletes `orderSummary` before scoring and never passes file names or index columns to the scorer.
  * Only the judge reads the narrative.
* **Same code path as the app.**
  * Every score comes from `scoreOrder()` in `js/scorer.js`, with memory frozen.
  * "Previous score" anchoring is off, so trials are independent.
* **Reproducible.** Sampling and perturbations are seeded (`--seed`).

## Files

* `../eval.html`, `../js/eval-app.js`, `../css/eval.css`: the Evaluation page.
* `run.mjs`: the runner CLI.
* `report.mjs`: the report CLI. `--fail-on fail` makes it usable as a CI gate.
* `lib/dataset-core.mjs`: CSV parsing, the zip reader, stratified sampling and leakage stripping (browser-safe).
* `lib/dataset.mjs`: Node file and zip loading on top of it.
* `lib/engines.mjs`: the offline and Claude engines, retries, pricing and trial records.
* `lib/runner.mjs`: trials, perturbations, the judge, the budget cap and resume.
* `lib/perturb.mjs`: the robustness edits.
* `lib/judge.mjs`: the LLM judge.
* `lib/kpis.mjs`: the 11 KPIs and the findings.
* `lib/golden.mjs`: reads, checks and builds golden sets.
* `lib/report-html.mjs`: the HTML and Markdown reports.
* `runs/`: run records (git-ignored, about 4.5 MB per 1,000 orders × 3 trials).
* `reports/`: generated reports. `reports/offline-mock-memory/` is the committed reference run.
