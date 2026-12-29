# GreenClaw

**Carbon-aware execution for OpenClaw agents**

GreenClaw adds deadline-aware scheduling directly to OpenClaw’s embedded agent runner. Give an agent a task, a completion deadline and a grid forecast. Before dispatching a model request, the runner decides whether to start now or wait for a cleaner interval. The agent retains its conversation, tools and results across waits.

This is the implementation for _GreenClaw: Carbon Emission Mitigation for Autonomous AI Agents_. It is built on the [OpenClaw v2026.4.12 source tree](https://github.com/openclaw/openclaw/tree/1c0672b74f66038fd4ee76fbf1c21715887149d8). The upstream [README](README.openclaw.md) and [MIT license](LICENSE) are included. This repository has its own CI workflow.

## Run a task

Use Node.js 24 and pnpm 10.32.1. Run commands from this checkout so the CLI uses this version of the runner. No GreenClaw plugin installation is needed.

```sh
pnpm install --frozen-lockfile
pnpm build
node openclaw.mjs agent --help
```

Configure an embedded model provider through [OpenClaw setup](README.openclaw.md) if you have not already done so. The example below gives a task three hours and supplies a baseline estimate of 20 minutes. It uses Great Britain as the assumed electricity grid. Choose a forecast appropriate to your deployment.

```sh
deadline=$(node -p 'new Date(Date.now() + 3 * 3600000).toISOString()')
node openclaw.mjs agent --local --agent main \
  --greenclaw-deadline "$deadline" \
  --greenclaw-forecast gb \
  --greenclaw-seconds 1200 \
  --message "Review the test results in the workspace and summarize recurring failures."
```

The command may wait for real 15-minute intervals. Leave the process running. The deadline is a planning target. The host timeout still applies. An ordinary run without GreenClaw flags or an agent policy follows the original execution path.

| Option                 | Meaning                                                       |
| ---------------------- | ------------------------------------------------------------- |
| `--greenclaw-deadline` | Future UTC timestamp ending in `Z`                            |
| `--greenclaw-forecast` | Local forecast JSON path or `gb` for a live national forecast |
| `--greenclaw-seconds`  | Optional positive baseline runtime in seconds                 |

Omit `--greenclaw-seconds` to estimate duration from the task with the local Ollama model `batiai/gemma4-e4b:q4` on port 11434. GreenClaw sends the prompt to that local estimator. A supplied duration bypasses it. Requests with too little slack to benefit from estimation proceed immediately. If the estimator or forecast is unavailable, the runner logs a fallback and continues.

### Schedule a dedicated gateway agent

For repeated tasks, set these environment variables **on the gateway process**. Change `batch` to an existing agent ID. Each eligible run gets its own execution window.

```sh
GREENCLAW_AGENT=batch GREENCLAW_WINDOW_SECONDS=10800 \
GREENCLAW_FORECAST=gb GREENCLAW_SECONDS=1200 \
node openclaw.mjs gateway
```

This policy applies to the selected embedded agent’s user, manual and cron runs. Heartbeats and maintenance triggers are excluded. Use a dedicated agent because waits occupy a session and execution lane. Do not enable an earlier GreenClaw plugin alongside this runner. CLI flags take precedence over the environment policy. Neither path treats incoming message text as scheduling configuration.

## How a run works

1. The [CLI](src/cli/program/register.agent.ts) passes timing options separately from the user message. The [embedded runner](src/agents/pi-embedded-runner/run.ts) creates a task controller.
2. The [estimator](src/agents/greenclaw/estimator.ts) predicts baseline work. [Signals](src/agents/greenclaw/signals.ts) supply grid forecasts and a latency score.
3. The [planner](src/agents/greenclaw/planner.ts) finds the lowest predicted carbon schedule that fits before the buffered deadline. If none fits, the agent starts immediately.
4. The [controller](src/agents/greenclaw/controller.ts) wraps model dispatch inside the [OpenClaw attempt](src/agents/pi-embedded-runner/run/attempt.ts). It waits before requests and observes assistant usage, latency and completed tools. At the next model boundary after an interval, it replans the remaining work.

Look for `GreenClaw plan`, `GreenClaw usage` and `GreenClaw immediate` in OpenClaw logs. A plan reports the selected wait in seconds and estimated remaining carbon. Usage reports cumulative estimated emissions for the run. These are model-based estimates.

**Location control.** The live runner preserves the configured endpoint. A grid label does not select or establish the model’s serving location. The multi-region planner supports experiments and future providers with explicit routing controls. See [method, inputs and limitations](METHOD.md).

## Verify the integration

```sh
node --import tsx --test scripts/greenclaw/*.test.mjs
node scripts/greenclaw/smoke.mjs
```

The second command requires a built checkout. It starts an isolated OpenClaw CLI with a temporary workspace and a loopback model fixture. The first response requests the real OpenClaw `read` tool. The test checks that the file contents reach the second request and that GreenClaw observes both requests and the completed tool. No provider account is needed.

The optional [simulator](scripts/greenclaw/simulate.mjs) uses the same planner. Run `node --import tsx scripts/greenclaw/simulate.mjs scripts/greenclaw/two-grids.json` for a synthetic two-grid example.

## Citing GreenClaw

If you use GreenClaw in your research, please consider citing our paper using the following BibTeX entry.

```bibtex
@unpublished{greenclaw2026,
  author = {Anonymous},
  title  = {{GreenClaw}: Carbon Emission Mitigation for Autonomous {AI} Agents},
  year   = {2026},
  note   = {Research manuscript}
}
```
