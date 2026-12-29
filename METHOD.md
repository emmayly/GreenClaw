# Method and limitations

## What the planner minimizes

[planner.ts](src/agents/greenclaw/planner.ts) implements Sections 3, 6.4–6.5 and 7. Given baseline work T, each segment represents up to 900 seconds. A region with score S reserves ceil(1/S) slots per segment. The default buffer removes 900 seconds from the planning horizon. Each slot is priced with its forecast intensity.

Equation 4 assigns 0.00178 Wh per uncached input token, 0.01067 Wh per output token and 0.000178 Wh per cache hit. Multiplying Wh by gCO₂e/kWh and dividing by 1,000 yields estimated grams. These are proxies for remote inference energy. Local execution, networking and embodied emissions are outside the estimate.

The implementation allocates aggregate energy in proportion to baseline segment work, then uniformly across reserved slots. A move or a pause longer than the retention window adds the incremental energy of turning cache hits into uncached input at the destination. The default window is 24 hours. Set `current`, `cacheAge` and `cachedTokens` to represent existing context. The cached token count defaults to `usage.cached` and stays fixed within a planning invocation.

### Recurrence and checks

At each possible start, the algorithm admits all predecessors finishing at that time. It compares the cheapest unexpired predecessor in the same region with the cheapest eligible predecessor anywhere plus the rebuild penalty. A global minimum that is already warm cannot improve by paying a nonnegative penalty. A monotonic queue per region drops expired or dominated states. Every state enters and leaves at most once. This yields O(KRH) time and up to O(KRH) space including backpointers for K segments, R regions and H slots.

When a buffered plan is infeasible, immediate execution uses the lowest current cost among regions meeting the actual deadline. If none qualify, this implementation uses a 5% band around the fastest duration. Fallback cost uses the current intensity and unrounded predicted duration. The simulator separately prices elapsed time during replay.

[Planner tests](scripts/greenclaw/planner.test.mjs) compare the optimized algorithm against exhaustive enumeration on 300 seeded instances, including partial segments, congestion, cache expiry, prior context and infeasible horizons. [Runtime tests](scripts/greenclaw/runtime.test.mjs) exercise the dispatch path with simulated time.

## Runtime signals

[estimator.ts](src/agents/greenclaw/estimator.ts) adapts the stepwise research workflow for the embedded runner. It extracts local task signals, asks Gemma for task features and an ordered phase plan, and estimates low, typical and high durations for every phase in one final request. Local aggregation applies a minimum for repeated items. The calibration uses the upper Table 3 anchors, 267.6 tokens per step and the appendix generation rates. Unknown models and manual estimates use 67 tokens/s. This differs from the earlier Python experiment’s fixed 300 tokens per step. Set `GREENCLAW_AGGREGATION` to `high` (default), `typical` or `lean` (low estimate plus a risk allowance). The local model has a 4,096-token context, so long requests may truncate.

At the next eligible dispatch after a slot, the estimator compares the phase plan to the latest 12 observations. These include tool names with success or failure and up to 350 characters of text per assistant response. Each newly completed phase requires a distinct, ordered event. Partial progress needs a separate event. Failed calls and text flagged as future work cannot support these claims. Event matching is a model judgment and can still be wrong.

For a phase estimate, progress is weighted by the planned duration of each phase. The current phase combines the model judgment (80%) with tool and token counts (20%). Without an assessment, the runner uses the larger of the two count fractions. Progress is capped at 98% while work remains. The remaining time combines the initial estimate and the observed active time divided by progress, weighted equally. These weights are implementation choices.

### Service latency

[signals.ts](src/agents/greenclaw/signals.ts) compares each latency to the preceding seven-day minimum and applies Equation 5 with alpha 0.5. It uses the smaller of the instantaneous and smoothed scores. Each scheduled run records time to the first streamed update. A shared history is keyed by provider, model, base URL and forecast argument. GreenClaw refreshes it when replanning, including after each wait.

For an optional independent probe, use the exact provider, model, OpenAI-compatible base URL and forecast argument configured for the runner. The example assumes a local model named `my-model`.

```sh
node --import tsx scripts/greenclaw/probe.mjs --provider local --model my-model \
  --base http://127.0.0.1:11434/v1 --forecast gb --count 4 --interval 900
```

Each sample sends a short streaming chat request and measures time to first content. **Probes can incur charges.** Use a trusted endpoint. If authentication is required, the probe sends `GREENCLAW_PROBE_KEY` to that endpoint. It sends no user messages or conversation history. The probe and runner must share an OpenClaw state directory.

### Usage and emissions

[accounting.ts](src/agents/greenclaw/accounting.ts) consumes OpenClaw’s normalized usage and supports OpenAI prompt totals with cached tokens, Anthropic cache reads and writes, and Ollama token counts. Cache writes use the uncached rate. Before the first call the planner approximates input at four characters per token. Later calls use reported input and cache reads. The accounting estimate distributes each call’s energy across forecast intervals by elapsed time. Missing usage or incomplete forecast coverage makes cumulative grams unknown (`null`) for the rest of the run.

## Forecast sources

For a local feed, set the forecast argument to the path of a file with this shape. Replace the example timestamps with current UTC times and refresh the file atomically. The runner reads it again when it replans.

```json
{
  "id": "AT",
  "start": "2030-02-01T10:00:00Z",
  "ci": [210, 160, 105, 80, 135, 155, 180, 190],
  "latency": [
    { "at": "2030-02-01T09:45:00Z", "ms": 240 },
    { "at": "2030-02-01T10:00:00Z", "ms": 300 }
  ]
}
```

Each value represents gCO₂e/kWh for a consecutive 15-minute bucket. Supply enough buckets to cover the scheduling window. Latency observations are optional. With no observations, the performance score starts at one.

For wide EnsembleCI exports, run `node scripts/greenclaw/forecast.mjs AT_forecasted.csv AT grid.json` whenever the upstream data changes. The converter reads unquoted numeric CSV with a leading `forecast_start` column and consecutive `predicted_t+0`, `predicted_t+1` columns. It excludes actuals and future forecasts. Naive timestamps are interpreted as UTC. The converter writes forecast fields only.

The `gb` option uses the [Carbon Intensity API](https://carbon-intensity.github.io/api-definitions/) forward 24-hour GB national forecast. It selects the half-hour forecast covering each 15-minute slot start. Only the requested time is included in the URL. No task data is sent to this service.

### Run EnsembleCI

The [forecast worker](scripts/greenclaw/ensembleci.py) uses the original [EnsembleCI multi-output predictor](https://github.com/emmayly/EnsembleCI/tree/613929b8e227105205c95e7317247bbd12dd63a3). It runs separately from OpenClaw so the agent can read snapshots without loading Python or training models. Only use trusted checkouts and model directories. The worker imports Python code and loads serialized model objects.

Run these commands from the GreenClaw checkout with Python 3.10 or 3.11. This quick configuration tests the pipeline using small random forests and five days of GB measurements.

```sh
gcdir="$HOME/.greenclaw"
mkdir -p "$gcdir"
git clone https://github.com/emmayly/EnsembleCI.git "$gcdir/EnsembleCI"
git -C "$gcdir/EnsembleCI" checkout 613929b8e227105205c95e7317247bbd12dd63a3
python3 -m venv "$gcdir/venv"
"$gcdir/venv/bin/python" -m pip install typing_extensions 'autogluon.tabular==1.4.0'
"$gcdir/venv/bin/python" scripts/greenclaw/ensembleci.py gb GB \
  "$gcdir/gb-model" "$gcdir/gb.json" --source "$gcdir/EnsembleCI" \
  --minutes 30 --horizon 8 --train --quick --watch
```

Wait for the first publication before starting the agent in another terminal. Use `--greenclaw-forecast "$HOME/.greenclaw/gb.json"`. The worker trains once, publishes atomically and refreshes predictions every 15 minutes. Omit `--train --quick` to reuse the saved model. Omit `--watch` for a single snapshot. To train the larger GBM, FASTAI and CAT configuration, install `'autogluon.tabular[lightgbm,catboost,fastai]==1.4.0'` in the same environment, choose a new model directory and use `--train` without `--quick`. Training cost grows with the number of output periods.

For your own grid, replace `gb GB` with a CSV path and grid ID. Use UTC period starts in `timestamp`, measured `carbon_intensity` and numeric fuel shares such as `mix_wind`. Set `--minutes` to 15, 30 or 60. The worker uses the 24 most recent completed observations, calendar features and optional `--weather` CSV fields named `forecast_*` keyed by UTC `timestamp`. For backtests, supply only weather forecasts available at the corresponding prediction time. Set `--as-of` to a UTC cutoff and keep training strictly within that history. Training needs at least 50 complete windows.

`--horizon` counts native measurement periods. Eight half-hours become 16 quarter-hour slots by repeating each prediction twice. For a full day use 48 half-hours or 96 quarter-hours. Coverage starts immediately after the last measurement, so reporting delays reduce the remaining usable horizon. The worker rejects stale output. It does not measure the paper’s accuracy or reproduce its training corpus.

## Execution boundaries

OpenClaw keeps the active session and its normal transcript. A wait is cancellable and runs outside the provider idle watchdog. It never interrupts an in-flight tool or model stream. A call that spans an interval postpones replanning until the next dispatch. Waiting holds the live process and its execution lane. The gateway does not restart suspended tasks automatically. The deadline argument assumes bounded execution times. Slow calls, host timeouts or estimation errors can still cause missed deadlines.

For explicit local session IDs, [storage.ts](src/agents/greenclaw/storage.ts) atomically saves pending waits under `greenclaw/` in the OpenClaw state directory. Files use owner-only permissions on POSIX. A checkpoint includes a task digest, phase descriptions that may contain sensitive text, timing, counters and the scheduled wake time. Keep this directory private. Latency history is stored separately in daily files. Only the preceding seven days are read. Inactive histories can remain on disk.

On explicit resume, the runner verifies the task, model and saved transcript boundary. At a post-tool wait it continues from the recorded tool result. For a new session whose initial message has yet to reach disk, it submits the original prompt. Avoid concurrent use of a suspended session. This mechanism covers process loss during a checkpointed wait and provides no exactly-once guarantee for external side effects.

Scheduling applies to the built-in Pi agent loop. External CLI backends, custom harnesses and auxiliary provider calls outside that loop have no GreenClaw dispatch gate. The forecast grid is an operator assumption. Live selection needs an adapter that can verify equivalent endpoints, data residency and serving placement.

## Optional multi-region simulation

In the example job, `seconds` and `deadline` are relative to arrival. The first region is the immediate baseline. Region scores lie in (0, 1]. Supply an optional `actual` intensity array per region for held-out replay. Provide enough samples for both policies. The bundled example is synthetic and does not reproduce the paper’s benchmark results.
