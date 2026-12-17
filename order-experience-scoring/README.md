# Order Experience Scoring

Scores how a passenger **experienced** an airline order by reading the order's full version
history (NDC/ONE Order style `changeGroup → changeOperationGroup → changeOperation`). It
explains every point it gives, answers traceability questions, and learns from human feedback
that passes an evaluation gate.

It implements **Approach 1: where the intelligence lives**:

```mermaid
flowchart LR
  A[Order history] --> B[Frontier model]
  B --> C[Contextual score]
  C --> D[Human feedback]
  D --> E{Feedback & eval gate}
  E -- accepted --> F[(Memory)]
  E -- rejected / needs review --> D
  F -- rules, exemplars, previous responses --> B
```

The gate asks the five questions from the design:
*Is it specific? Is it grounded in fields that actually exist on the order? Is it generalizable or
a one-off exception? Is it actionable as a rule or exemplar? Is it a duplicate or contradictory?*

---

## Quick start

No build step and no dependencies. It's plain HTML and ES modules.

```bash
cd order-experience-scoring
npm start            # http://localhost:8080  (or: python3 -m http.server 8080)
```

The five sample orders load automatically. Upload more with **Upload JSON**, or drag files
onto the page.

**Scoring runs live on Claude (`claude-opus-5-5`) by default.** On first visit the app asks for
your Anthropic API key (create one at console.anthropic.com → API keys). Until a key is set, a
"Connect Claude" banner is shown and the scores are an offline heuristic preview. Once the key
is saved, every order is scored live, three at a time, starting with the open one.

| Provider | Model (default) | Notes |
|---|---|---|
| **Anthropic Claude (default)** | `claude-opus-5-5` (also `claude-sonnet-5-5`, `claude-haiku-5-5`) | Called from the browser. Structured output via a strict tool, adaptive thinking, adjustable effort |
| OpenAI-compatible | `openai/gpt-oss-120b` | Any `/chat/completions` endpoint: OpenRouter (default), Groq (`https://api.groq.com/openai/v1`, model `openai/gpt-oss-120b`), Together, or self-hosted vLLM |
| Offline (fallback) | `heuristic-v1` | Deterministic points per event; no key required |

Settings also has **Effort** (`low` … `max`, default `high`: how hard Claude thinks; lower is
cheaper and faster) and **Max output tokens** (default 16000). **Test connection** makes one tiny
call to check the key.

How the Claude call is made (`js/llm.js`):

- `tool_choice: auto` plus a `strict: true` tool schema. Claude Opus 5.5 and Sonnet 5.5 reject
  forced tool choice. If Claude replies without calling the tool, the app asks once more.
- `thinking: {type: "adaptive"}` and `output_config.effort`. No `temperature`: current Claude
  models reject sampling parameters.
- **Refusal fallback is on.** For Opus and Sonnet the request carries `fallbacks: "default"`
  (beta header `server-side-fallback-2026-07-01`). If Claude's safety classifier declines, the
  API re-runs the request on Anthropic's recommended fallback model, and the app shows which
  model answered. If an account does not accept the beta, the app retries without it. Remove
  `fallbacks` in `callAnthropic` to turn this off.
- A `refusal` or `max_tokens` stop is reported as a clear error instead of an empty score.
- Follow-up traceability questions replay Claude's earlier turns unchanged, including thinking
  blocks.

**Live results are cached** in the browser per order. A reload costs no tokens unless the order,
the active memory or the engine settings changed. **Re-score** always calls the model again.

The API key is stored only in your browser's `localStorage`. The browser sends it straight to
the provider, never to GitHub.

### Hosted on GitHub Pages

`.github/workflows/order-experience-scoring.yml` runs the tests on every push and pull request.
On the default branch it also publishes this folder to GitHub Pages. One-time setup:
**Settings → Pages → Build and deployment → Source: GitHub Actions**. The app is then served at
`https://<user>.github.io/<repo>/`.

### CLI

```bash
export ANTHROPIC_API_KEY=…                                # your key; the CLI then uses live Claude
node cli/score.mjs samples/*.json
node cli/score.mjs --model claude-sonnet-5-5 --effort medium --verbose order.json
node cli/score.mjs --provider offline samples/*.json      # heuristic, no key
OPENAI_API_KEY=…    node cli/score.mjs --provider openai --model openai/gpt-oss-120b --base-url https://api.groq.com/openai/v1 order.json
npm test                                                  # 34 tests, model APIs mocked
```

---

## How it works

### 1. Order history → event timeline (`js/extractor.js`)
Each version's patch is replayed onto a running order state, merged by `entityId`. Each version
is diffed against the state before it and turned into typed events:

| Category | Events |
|---|---|
| Disruption | `FLIGHT_DELAY`, `SCHEDULE_CHANGE`, `FLIGHT_CANCELLED`, `MISSED_CONNECTION`, `SEGMENT_CANCELLED`, `ANCILLARY_FAILED` |
| Recovery | `REBOOKED`, `DISRUPTION_WAIVER`, `FEE_WAIVED`, `GOODWILL_VOUCHER`, `MEAL_VOUCHER`, `COMPENSATION`, `REFUND`, `ANCILLARY_TRANSFERRED` |
| Customer effort | `CUSTOMER_CONTACT` (call index, chasing, sentiment, disruption context) |
| Commercial / lifecycle / admin | `BOOKING_CREATED`, `ANCILLARIES_AT_BOOKING`, `ANCILLARY_ADDED`, `ORDER_CANCELLED` (voluntary vs carrier), `PAYMENT_DUE`, `JOURNEY_COMPLETED`, `ANCILLARIES_FULFILLED`, `CONTACT_UPDATED`, `PASSENGER_UPDATED`, `CASE_CLOSED`, `NOTE` |

Every event carries **evidence paths** into the raw history, for example
`v2.new.order.products[#3].attributeExtensions.delayMinutes` (`[#n]` = entity with `entityId` n).
`resolvePath()` can check each one, and the tests confirm that every path on every sample resolves.

The free-text `orderSummary` in the sample files is **never** used for scoring. The *Order data*
tab shows it only as a reference to compare against.

### 2. Contextual score (`js/scorer.js`, `js/heuristic.js`, `js/llm.js`)
- Every order starts from a **baseline of 80**. Each event gets an **impact** in points.
  `score = clamp(80 + Σ impacts, 0, 100)`. Bands: Excellent ≥ 85, Good 70–84, Fair 50–69, Poor < 50.
- **Frontier model**: receives the order profile, the event timeline with evidence, the active
  memory and its own previous score for the order. It returns an impact, rationale, cited paths
  and the memory ids it applied for each event. It may also propose events the extractor missed.
  - **Reference points**: each event comes with its standard impact from the offline points scale
    (matching memory rules already counted). Claude uses it by default and moves at most 3 points,
    naming the fact that justifies the move. The same facts therefore get the same points from one
    run to the next, and memory rules such as "an extra 2 points" always add to the same base.
  - **Privacy**: passenger names, e-mail addresses, the order number and ticket numbers are replaced
    with placeholders ("Passenger 1", "this order") before anything is sent (`js/privacy.js`), and
    swapped back in Claude's explanations. Two customers with the same experience get the same
    input, whatever their name or booking number.
  The app then **verifies** the output:
  - Cited paths that don't exist are dropped and flagged.
  - Proposed events without valid evidence are rejected.
  - If the model's stated total differs from the sum of its event impacts, the arithmetic total
    is shown, so every point traces back to an event.
- **Offline heuristic**: transparent points per event (for example, a 4h15 delay is −14, a
  policy-threshold breach −2, short notice −2, a goodwill voucher +6, a repeat call −1 per
  repeat). Each event shows the factor breakdown.

Sample results (offline engine, for reference; live Claude scores will differ):

| Order | Scenario | Score |
|---|---|---|
| SYN_ORD_1187 | Ancillaries at booking, flown as scheduled | 88 Excellent |
| SYN_ORD_8134 | Voluntary cancellation, refund inside the quoted window | 86 Excellent |
| SYN_ORD_1329 | Cyclone waiver, rebooked, change fee waived | 83 Good |
| SYN_ORD_9247 | 5h30 short-notice delay, goodwill voucher | 70 Good |
| SYN_ORD_4102 | 4h15 schedule change, missed connection, 3 calls, meal coupons | 51 Fair |

### 3. Explanations & traceability (`js/trace.js`)
- **Event timeline**: each version, its events, the impact, the reasons and expandable evidence.
  A ✓ marks each path that resolves on the order.
- **Waterfall chart**: baseline → each event → final score. Click a bar to jump to its event.
- **Ask tab**: questions like *"How was the score calculated?"*, *"What happened in v3?"*,
  *"Which memory rules were applied?"*, *"What changed since the previous run?"*. With a model,
  answers are free-form but restricted to the scored context and cite versions and paths.
  Offline, a deterministic retriever answers with the same citations.

### 4. Human feedback → eval gate → memory (`js/gate.js`, `js/memory.js`)
Give feedback on any event, or on the overall score. The gate runs deterministic checks, and adds
a model judge when a model is configured. The stricter verdict wins for *specific* and *grounded*.

| Check | Deterministic logic |
|---|---|
| Specific | Long enough, not vague, and has a direction ("penalise more", "too harsh") or an amount/target |
| Grounded | Tied to a real event; every version, flight, code, camelCase field and amount it mentions exists on the order |
| Generalizable | General wording ("whenever", "always", "repeat…") and no passenger names, codes or "this order" → **rule**; otherwise → **exemplar** (this order only) |
| Actionable | Maps to `eventType + adjustment` (with an inferred condition such as `callIndex ≥ 2` or `delayMinutes ≥ 180`), or to a target impact or score |
| Duplicate / contradiction | Same event type and condition: same direction → rejected as a duplicate; opposite direction → **needs human review** (approve retires the old rule) |

Accepted items go into **memory**. Memory goes into every scoring prompt, and the offline engine
applies it too, so the loop closes. Each memory item records where it came from (feedback id,
order, event, reviewer). You can retire, delete, export and import items. Commit an export as
`memory/seed-memory.json` and every user loads it on first visit. That way learned behaviour is
reviewed in pull requests like code.

**Mock memory for demos:** `memory/mock-memory.json` holds **100 memory items**
(`MEM-0101`…`MEM-0200`) and the 111 feedback entries behind them:

- **86 items learned on other orders** (Sep–Nov 2026, `judge: mock data`). These orders are not
  loaded in the app. The file has 45 active rules across 26 event types, with graduated thresholds
  (delays ≥ 5h/10h/15h, 4th and 6th calls, refunds ≥ 30/60 days). It also has 11 retired rules:
  4 retired by a reviewer approving a contradiction, the others by hand. There are 44 one-off
  exemplars (32 event-level, 12 overall). These rules use event types or conditions that don't
  occur on the five sample orders, so they don't change those scores.
- **14 items from feedback on the five sample orders** (from 23 Nov), run through the app's real
  gate. That feedback also includes rejections (vague, ungrounded `AX999` and `300 USD`,
  duplicate), an approved contradiction, and one contradiction still waiting for review.

To load it: **Memory → Import memory JSON**, then **Re-score all orders with current memory**.
The ids don't clash with memory you made yourself, because yours start at `MEM-0001`. Offline
scores move from 51/70/83/86/88 to 45/67/85/90/92. All 89 active items are sent with every
model call, which adds roughly 8–10k input tokens per scoring request.

## Evaluation harness (`eval/`)

`eval/` is a RAGAS-style test and evaluation tool. It runs a labelled set of order histories
(for example the 1,000 synthetic orders: 820 failures in 41 scenarios and 180 no-fault controls)
through the scorer, and reports **10 KPIs**. The three main KPIs are **accuracy**, **score drift**
and **repeatability**. Every KPI has a pass/warn/fail threshold.

```bash
node eval/run.mjs --data synthetic_order_histories_1000.zip --memory none --name offline-no-memory
node eval/run.mjs --data synthetic_order_histories_1000.zip --memory memory/mock-memory.json --name offline-mock-memory
node eval/report.mjs --run eval/runs/offline-mock-memory.json --baseline eval/runs/offline-no-memory.json
```

* **Evaluation page:** `eval.html` (the **Evaluation** link in the top bar) does all of this in the
  browser. Upload the order histories, enter your Claude key, set the test strategy (runs per order,
  sample, robustness edits, judge, budget, baseline) and the KPI definitions, including custom KPIs
  written as prompts. Then run it and read or download the report.
* The `--engine anthropic` option scores with Claude. It has a cost estimate (`--estimate`), a budget cap, checkpoint/resume and an optional LLM judge.
* The reference report is in [`eval/reports/offline-mock-memory/`](eval/reports/offline-mock-memory/report.html). On GitHub Pages it is at `…/eval/reports/offline-mock-memory/report.html`.
* See [`eval/README.md`](eval/README.md) for the KPIs, configuration and guarantees.

---

## Files

```
index.html, css/styles.css   UI (no framework)
js/app.js                    UI controller
js/extractor.js              order history → evidence-backed event timeline
js/heuristic.js              offline scoring engine + memory application
js/llm.js                    Claude / OpenAI-compatible providers, prompts, tool schemas
js/scorer.js                 orchestration + grounding / consistency checks on model output
js/privacy.js                hides names, e-mails, order and ticket numbers from the model
js/gate.js                   feedback & eval gate
js/memory.js                 memory, feedback log, previous runs (localStorage / in-memory)
js/trace.js                  traceability Q&A
js/chart.js                  score waterfall (SVG)
samples/                     synthetic order histories
memory/seed-memory.json      versioned memory shipped with the app
memory/mock-memory.json      demo memory + feedback log to import from the Memory tab
cli/score.mjs, cli/serve.mjs command-line scoring, local server
tests/                       node:test suite (model APIs mocked)
eval.html, js/eval-app.js     Evaluation page: upload, strategy, KPI definitions, run, report
eval/                        evaluation harness: runner, 10 KPIs, HTML report
```

## Limitations and next steps
- Memory is stored per browser. For shared, team-wide memory, export it and commit it to
  `memory/seed-memory.json`, or add a small backend (a GitHub Issues/API-backed store or a
  database).
- Browser calls to model APIs expose the key to whoever uses that browser. For a shared
  deployment, put the model call behind a proxy (for example a serverless function) that holds
  the key.
- The extractor covers the change patterns in the samples and the scenarios in the brief.
  Unrecognised changes still appear as `OTHER_CHANGE`/`NOTE` events, so the model can score them.
