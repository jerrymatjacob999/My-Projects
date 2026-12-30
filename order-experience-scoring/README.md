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

### Choosing a Claude model (Opus, Sonnet, Haiku)

With **Anthropic Claude** selected, the **Model** list in Settings (and on the Evaluation page)
offers:

| Model | Use it for | Price per million tokens (in / out) | Effort |
|---|---|---|---|
| Claude Opus 5.5 (default) | best scoring quality | $4 / $20 | low–max |
| Claude Sonnet 5.5 | balanced quality at about half the cost | $2 / $10 | low–max |
| Claude Haiku 5.5 | fastest and cheapest, for large evaluation runs | $0.10 / $0.50 | low–max |
| Claude Sonnet 5 | previous Sonnet | $2 / $10 | low–max |
| Claude Sonnet 4.6 | older Sonnet | $3 / $15 | low, medium, high, max (xhigh is sent as high) |
| Claude Haiku 4.5 | older Haiku | $1 / $5 | none: sent without effort or thinking |

**Other model id…** takes any other model your key can use, and **Load models** lists them all.
The Effort note under the list says what the chosen model is actually sent. The Evaluation page
estimates cost with each model's price, so a Haiku run shows its lower estimate before it starts.
From the command line: `--model claude-sonnet-5-5` or `--model claude-haiku-5-5`.

### Use your own LLM (any provider, your own key)

Open **Settings**, pick a **Provider**, paste that provider's API key, choose a model (or click
**Load models** to list the ones your key can use) and **Save**. Each provider keeps its own
key, model and endpoint in the browser, so you can switch back and forth without re-typing.
The Evaluation page uses the same list and the same saved keys.

| Provider | Endpoint (default) | Key | Notes |
|---|---|---|---|
| **Anthropic Claude (default)** | `https://api.anthropic.com` | console.anthropic.com → API keys | Strict tool output, adaptive thinking, adjustable effort, refusal fallback |
| OpenAI | `https://api.openai.com/v1` | platform.openai.com → API keys | |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | aistudio.google.com → Get API key | Gemini's OpenAI-compatible endpoint |
| Azure OpenAI | your deployment URL (required) | Azure portal → Keys and Endpoint | Paste the full `…/openai/deployments/<deployment>/chat/completions?api-version=…` URL; the key goes in the `api-key` header |
| Mistral | `https://api.mistral.ai/v1` | console.mistral.ai → API keys | |
| Groq | `https://api.groq.com/openai/v1` | console.groq.com → API keys | |
| OpenRouter | `https://openrouter.ai/api/v1` | openrouter.ai → Keys | One key, many model families |
| Ollama (local) | `http://localhost:11434/v1` | none | For the hosted page, start Ollama with `OLLAMA_ORIGINS` set to the site |
| **Fine-tuned airline model (local)** | `http://localhost:8090/v1` | none | Your own model trained with [FIneTune](https://github.com/jerrymatjacob999/FIneTune); start it with `scripts/mac_poc.sh serve`. See [below](#use-your-fine-tuned-airline-model) |
| **Fine-tuned airline model, learned from outcomes (local)** | `http://localhost:8090/v1` | none | The same, trained from known outcomes; sent no rule-based reference scores. See [below](#use-your-fine-tuned-airline-model) |
| **Other OpenAI-compatible endpoint** | your URL (required) | the token your gateway issued | A company AI gateway, LiteLLM, vLLM or any service that speaks `/chat/completions`. Under **Authentication header** set a different header (e.g. `X-Api-Key`) or prefix (`Token`, or `none` for the bare key) |
| Offline (fallback) | none | none | Deterministic points per event |

Notes for non-Claude providers:

- **Same scoring, same safeguards.** Every provider gets the same prompt, the same reference
  points per event and the same privacy masking (names, e-mails, order and ticket numbers are
  replaced before sending). The app checks every answer the same way: cited evidence must exist
  and the score is the sum of the event impacts.
- **Structured output.** The app asks for a function call. If a model or gateway does not
  support tools, or answers in prose, it retries once asking for plain JSON. Models that need
  `max_completion_tokens` or reject `temperature` are handled automatically.
- **A model API, not an MCP server.** The endpoint URL must answer OpenAI-style `POST …/chat/completions`
  requests. An MCP server address (for example Atlassian Rovo's `https://mcp.atlassian.com/v1/mcp`) gives an
  AI assistant tools such as Jira search; it cannot write scores and would answer every call with 404, so the
  app refuses it with an explanation. Atlassian has no public API for calling Rovo as a model; use one of the
  providers above or your company's OpenAI-compatible AI gateway.
- **Browser access (CORS).** The web page calls the provider directly from your browser. Some
  providers and most company gateways block calls from web pages. **Test connection** then says
  "Could not reach …". Use the command line (below), which has no such limit, or ask the gateway
  owner to allow the site.
- **Cost.** Only Claude has list prices built in, so the Evaluation page cannot estimate the cost
  of other providers or stop a run at a budget. Check the price with your provider.
- **Effort** applies to Claude only.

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

### Use your fine-tuned airline model

A model you fine-tuned on your own orders with the
[FIneTune](https://github.com/jerrymatjacob999/FIneTune) project (Apple MLX on a Mac) can be
chosen as the scoring engine like any other provider. It runs on your computer: no key, no cost,
and the order never leaves your machine.

1. In the FIneTune folder, after `scripts/mac_poc.sh mlx-train`, start the model server and leave
   that Terminal window open:

   ```bash
   scripts/mac_poc.sh serve          # http://localhost:8090/v1, OpenAI-compatible
   ```

2. Here, run the app locally (`npm start`, then open http://localhost:8080). Pages served over
   `https` may be stopped by the browser from calling a local `http` server.
3. **Settings → Provider → Fine-tuned airline model (local, from FIneTune)**. The model
   (`default_model`, whichever model the server was started with) and the endpoint are filled
   in. **Test connection**, then **Save**. On the Evaluation page choose the same provider to
   compare it with Claude on a labelled dataset.

From the command line: `node cli/score.mjs --provider finetuned order.json`.

**Learned from outcomes.** A model trained with FIneTune's `TEACHER=outcome` learned to score
from known outcomes, without the rule-based scale. Pick **Fine-tuned airline model, learned from
outcomes** (`--provider learned`) for it: the app then sends no reference scores, and the prompt
asks the model to judge each event from its facts. The training data comes from
`eval/export-training.mjs --teacher outcome`.

**What to expect.** The FIneTune proof of concept trains a small model (0.5B) to answer
questions about orders and to diagnose servicing failures. It has not been trained on this
app's scoring task, which asks for a strict JSON score with an impact and evidence paths for
every event. A small model that has never seen that task will often fail to return a valid score
(the app then says so for that order). To make it a good scorer, train it on scoring
examples: in FIneTune, `scripts/mac_poc.sh scoring-data`, `scoring-train`, `scoring-eval`
(see its `docs/mac_poc.md`).

**Training data.** `node eval/export-training.mjs --data <dataset> --splits <split_orders.json>
--out <dir>` writes, for each order, the exact request this app sends to the model (system
prompt, scoring message with names replaced, tool definition) and the answer to learn. The
answers come from the rule-based scale (`--teacher rules`, free) or from Claude
(`--teacher claude --model claude-haiku-5-5`, paid: `--estimate` prints the cost first,
`--yes` starts it, `--budget-usd` caps it; answers are saved so a rerun doesn't pay again).
Every answer passes the same checks as a real model's; an answer that leaves an event unscored
is left out. Orders listed as `test` get no answer. They go to
`<dir>/test_index.csv` instead, for `node eval/run.mjs --index`. Evaluation runs on a model on
this computer (`finetuned`, `ollama`) need no `--yes`, because they cost nothing.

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
OPENAI_API_KEY=… node cli/score.mjs --provider openai --list-models
OPENAI_API_KEY=… node cli/score.mjs --provider openai --model <model-id> order.json
GEMINI_API_KEY=… node cli/score.mjs --provider gemini --model <model-id> order.json
LLM_API_KEY=…    node cli/score.mjs --provider custom --base-url https://gateway.example.com/v1 \
                   --auth-header X-Api-Key --auth-prefix none --model <model-id> order.json
npm test                                                  # model APIs mocked
```

Each provider reads its own key variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`GEMINI_API_KEY`, `AZURE_OPENAI_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`,
`OPENROUTER_API_KEY`); `LLM_API_KEY` works for any of them. The evaluation runner takes the
same `--engine <provider> --base-url --auth-header --auth-prefix` options.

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
through the scorer, and reports **11 KPIs**. The main KPIs are **golden-set agreement**, **accuracy**,
**score drift** and **repeatability**. Every KPI has a pass/warn/fail threshold.

**Golden data set.** The main check runs against a golden set: a JSON file of orders for each
scenario, each with the score the team agreed it should get (`expectedScore`, with a `tolerance`).
Upload it on the Evaluation page (**Upload golden set**), or run
`node eval/run.mjs --golden golden.json`. The report then shows, for every order, the agreed score,
the score it got, the difference, and whether it is within tolerance, plus the totals per scenario.
You can edit agreed scores on the page and download the result as a golden set. See
[`eval/README.md`](eval/README.md#golden-data-set-the-main-check) for the format.

```bash
node eval/run.mjs --data synthetic_order_histories_1000.zip --memory none --name offline-no-memory
node eval/run.mjs --data synthetic_order_histories_1000.zip --memory memory/mock-memory.json --name offline-mock-memory
node eval/report.mjs --run eval/runs/offline-mock-memory.json --baseline eval/runs/offline-no-memory.json
```

* **Evaluation page:** `eval.html` (the **Evaluation** link in the top bar) does all of this in the
  browser. Upload the order histories, enter your Claude key, set the test strategy (runs per order,
  sample, robustness edits, judge, budget, baseline) and the KPI definitions, including custom KPIs
  written as prompts. Then run it and read or download the report.
* The `--engine anthropic` option scores with Claude (`--engine openai|gemini|azure|mistral|groq|openrouter|ollama|custom` uses another provider with your own key). It has a cost estimate (`--estimate`), a budget cap, checkpoint/resume and an optional LLM judge that can run on any provider and model (`--judge <provider> --judge-model <id>`; on the Evaluation page, step 3 **Judge provider**).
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
eval/                        evaluation harness: runner, golden sets, 11 KPIs, HTML report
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
