# GreenClaw

GreenClaw schedules OpenClaw agent work within a user-specified deadline. It chooses when to run by weighing forecast grid emissions, service slowdowns and the cost of rebuilding cached context.

This repository accompanies *GreenClaw: Carbon Emission Mitigation for Autonomous AI Agents*. It contains a standalone OpenClaw plugin, the placement algorithm and a small, reproducible simulator. The simulator can compare multiple regions. The plugin keeps the existing model endpoint.

## Try the planner

Use Node.js 22.16+ or 24. The demo and tests have no package dependencies and make no network requests.

```sh
npm test
npm run demo
```

In the [synthetic example](examples/two-grids.json), 30 minutes of work must finish within 75 minutes. GreenClaw reserves the final 15 minutes as a buffer.

| Minutes after arrival | Decision | Reason |
| --- | --- | --- |
| 0–15 | Wait | Both grids have high intensity |
| 15–30 | Run on west | Intensity falls to 40 gCO₂e/kWh |
| 30–60 | Run on east | Two slots accommodate a performance score of 0.8 |
| 60–75 | Reserve | Deadline buffer |

The example estimates 1.1365 gCO₂e for the schedule and 7.4763 gCO₂e for immediate execution on west. These numbers illustrate the algorithm on synthetic inputs. They are unrelated to the paper’s measured workloads.

Run `node simulate.js path/to/job.json` with your own inputs. All durations are seconds relative to arrival. Supply uncached input, generated output and cached input as separate token counts. Each region has a unique ID, a score in (0, 1] and a quarter-hourly array `ci` in gCO₂e/kWh. Optional `actual` values are used only during replay. The first region is the immediate baseline. Supply enough samples for both policies.

## Use with OpenClaw

Tested for plugin loading on OpenClaw 2026.4.12. Use a dedicated agent with trusted callers. Waiting occupies its run and counts against host timeouts. Configure the host and caller timeouts to cover the full deadline.

1. Clone the repository and use its absolute directory as a local plugin path. Merge the following into your OpenClaw configuration, retaining other entries and allowed plugins.
2. Provide a current [forecast file](#forecast-input) and restart the gateway. Run `openclaw plugins inspect greenclaw --json` and check for loaded status and five hooks.
3. Send the agent a prompt beginning with the marker below. Replace the example deadline with a future UTC timestamp. The marker stays in the agent prompt.

```json
{
  "plugins": {
    "allow": ["greenclaw"],
    "load": { "paths": ["/absolute/path/to/GreenClaw"] },
    "entries": {
      "greenclaw": {
        "enabled": true,
        "config": {
          "agentId": "research",
          "forecastPath": "/absolute/path/to/grid.json",
          "useOllama": false,
          "retentionSeconds": 86400
        }
      }
    }
  }
}
```

```text
[greenclaw deadline=2030-02-01T12:00:00Z seconds=1800] Summarize the experiment logs.
```

The marker must be at the start of the prompt received by the model-resolution hook. Channels that prepend metadata may prevent activation. Unmarked requests pass through. Check the gateway log for `greenclaw.plan` and `greenclaw.usage` records. They contain estimates and counters and omit prompt text and tool results.

For automatic estimation, serve `batiai/gemma4-e4b:q4` in Ollama on localhost port 11434, enable `useOllama` and omit `seconds`. This sends task text to the local model. A supplied duration always takes precedence. Missing estimates or unusable forecasts cause immediate execution.

### Forecast input

Use a local JSON file with an ISO UTC start time, sequential 15-minute predictions and optional chronological latency samples in milliseconds. Refresh it atomically as predictions and measurements arrive. The example date is illustrative.

```json
{
  "id": "AT",
  "start": "2030-02-01T10:00:00Z",
  "ci": [210, 160, 105, 80, 135, 155, 180, 190],
  "latency": [
    {"at": "2030-02-01T09:45:00Z", "ms": 240},
    {"at": "2030-02-01T10:00:00Z", "ms": 300}
  ]
}
```

To convert a wide EnsembleCI forecast export, run the following each time the upstream feed changes.

```sh
node forecast.js AT_forecasted.csv AT grid.json
```

The importer reads unquoted numeric CSV with a leading `forecast_start` column and consecutive `predicted_t+0`, `predicted_t+1`, … columns. It ignores actuals and future vintages. A fourth argument sets a historical UTC cutoff for replay. Naive timestamps are interpreted as UTC. The converter writes only forecasts. Add latency samples in your data pipeline to enable congestion adjustment. Without samples the score defaults to 1.

## Implementation and scope

See [method and limitations](METHOD.md) for the mapping to paper sections, assumptions and validation. This release does not bundle the original workloads, provider traces or trained EnsembleCI models. It supports algorithm experiments and opt-in scheduling. Reproducing the paper’s full evaluation requires those external inputs.
