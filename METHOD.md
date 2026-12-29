# Method and limitations

## What the planner minimizes

[planner.js](src/planner.js) implements Sections 3, 6.4–6.5 and 7. Given baseline work T, each segment represents up to 900 seconds. A region with score S reserves ceil(1/S) slots per segment. The default buffer removes 900 seconds from the planning horizon. Each slot is priced with its forecast intensity.

Equation 4 assigns 0.00178 Wh per uncached input token, 0.01067 Wh per output token and 0.000178 Wh per cache hit. Multiplying Wh by gCO₂e/kWh and dividing by 1,000 yields estimated grams. These are proxies for remote inference energy. Local execution, networking and embodied emissions are outside the estimate.

The implementation allocates aggregate energy in proportion to baseline segment work, then uniformly across reserved slots. A move or a pause longer than the retention window adds the incremental energy of turning cache hits into uncached input at the destination. The default window is 24 hours. Set `current`, `cacheAge` and `cachedTokens` to represent existing context. The cached token count defaults to `usage.cached` and stays fixed within a planning invocation.

### Recurrence and checks

At each possible start, the algorithm admits all predecessors finishing at that time. It compares the cheapest unexpired predecessor in the same region with the cheapest eligible predecessor anywhere plus the rebuild penalty. A global minimum that is already warm cannot improve by paying a nonnegative penalty. A monotonic queue per region drops expired or dominated states. Every state enters and leaves at most once. This yields O(KRH) time and up to O(KRH) space including backpointers for K segments, R regions and H slots.

When a buffered plan is infeasible, immediate execution uses the lowest current cost among regions meeting the actual deadline. If none qualify, this implementation uses a 5% band around the fastest duration. Fallback cost uses the current intensity and unrounded predicted duration. The simulator separately prices elapsed time during replay.

[Planner tests](test/planner.test.js) compare the optimized algorithm against exhaustive enumeration on 300 seeded instances, including partial segments, congestion, cache expiry, prior context and infeasible horizons. [Runtime tests](test/runtime.test.js) exercise the hook contract with simulated time.

## Runtime signals

[estimator.js](src/estimator.js) implements the Section 6.2 stages with compact prompts adapted from Appendix A. It extracts features, decomposes phases and requests adjusted steps and overhead per phase. It uses the upper end of Table 3 ranges, 267.6 tokens per step and the appendix generation rates. Unknown models and manual estimates use 67 tokens/s. The local model uses a 4,096-token context, so long requests may truncate.

The progress heuristic takes the larger fraction of predicted steps represented by completed tools and predicted output represented by generated tokens. It caps progress at 98% while work remains, and equally weights the initial duration and observed active time divided by progress. These are implementation choices. There is no explicit completed-phase signal from the host. Initial input is approximated at four characters per token. Later estimates use the latest reported input and cache reads.

[signals.js](src/signals.js) replays latency history using the preceding seven-day minimum and Equation 5 with alpha 0.5. It uses the smaller of the instantaneous and smoothed scores. Supply a rolling measurement feed from the endpoint you use. The plugin reads existing predictions and telemetry, without training EnsembleCI or issuing billable probes. A planning slot uses the forecast bucket containing its start.

## Execution boundaries

[index.js](index.js) waits before model resolution and checks for elapsed intervals before tool calls. It refreshes the plan every 15 minutes while waiting. A long model call or tool runs to completion. Runs without subsequent tool calls cannot be paused again. OpenClaw owns the session history and tool results. Waiting preserves the live invocation in memory. Restarting the gateway interrupts pending waits and requires normal host recovery. No independent durable job queue is provided.

The plugin monitors assistant usage by session key and skips ambiguous concurrent matches. Tool events use run IDs. Identical parallel tool waits share one promise. The plugin neither changes provider routing nor retries tools. The grid ID is an accounting assumption when the provider does not disclose placement. Spatial decisions are simulator-only until a provider adapter can enforce model-compatible routing. The paper’s deadline argument depends on bounded execution times and safe suspension points. Real runs can exceed their deadline.
