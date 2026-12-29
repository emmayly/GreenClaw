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

[estimator.ts](src/agents/greenclaw/estimator.ts) implements the Section 6.2 stages with compact prompts adapted from Appendix A. It extracts features, decomposes phases and requests adjusted steps and overhead per phase. It uses the upper end of Table 3 ranges, 267.6 tokens per step and the appendix generation rates. Unknown models and manual estimates use 67 tokens/s. The local model uses a 4,096-token context, so long requests may truncate.

The progress heuristic takes the larger fraction of predicted steps represented by completed tools and predicted output represented by generated tokens. It caps progress at 98% while work remains, and equally weights the initial duration and observed active time divided by progress. These are implementation choices. There is no explicit completed-phase signal from the host. Initial input is approximated at four characters per token. Later estimates use the latest reported input and cache reads.

[signals.ts](src/agents/greenclaw/signals.ts) replays latency history using the preceding seven-day minimum and Equation 5 with alpha 0.5. It uses the smaller of the instantaneous and smoothed scores. Supply a rolling measurement feed from the endpoint you use. The runner records time to the first streamed update within each run. Optional historical latency samples extend this baseline across runs. A planning slot uses the forecast bucket containing its start.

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

For wide EnsembleCI exports, run `node scripts/greenclaw/forecast.mjs AT_forecasted.csv AT grid.json` whenever the upstream data changes. The converter reads unquoted numeric CSV with a leading `forecast_start` column and consecutive `predicted_t+0`, `predicted_t+1` columns. It excludes actuals and future forecasts. Naive timestamps are interpreted as UTC. The converter writes forecast fields only. Training the external predictor is outside this repository.

The `gb` option uses the [Carbon Intensity API](https://carbon-intensity.github.io/api-definitions/) forward 24-hour GB national forecast. It selects the half-hour forecast covering each 15-minute slot start. Only the requested time is included in the URL. No task data is sent to this service.

## Execution boundaries

OpenClaw keeps the active session and its normal transcript. A wait is cancellable and runs outside the provider idle watchdog. It never interrupts an in-flight tool or model stream. A call that spans an interval postpones replanning until the next dispatch. Waiting holds the live process and does not provide automatic recovery of a pending timer after a restart. The deadline argument assumes bounded execution times. Slow calls, host timeouts or estimation errors can still cause missed deadlines.

Scheduling applies to the built-in Pi agent loop. External CLI backends, custom harnesses and auxiliary provider calls outside that loop have no GreenClaw dispatch gate. The forecast grid is an operator assumption. Live selection needs an adapter that can verify equivalent endpoints, data residency and serving placement.

## Optional multi-region simulation

In the example job, `seconds` and `deadline` are relative to arrival. The first region is the immediate baseline. Region scores lie in (0, 1]. Supply an optional `actual` intensity array per region for held-out replay. Provide enough samples for both policies. The bundled example is synthetic and does not reproduce the paper’s benchmark results.
