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
node openclaw.mjs agent --local --agent main --timeout 10800 \
  --greenclaw-deadline "$deadline" \
  --greenclaw-forecast gb \
  --greenclaw-seconds 1200 \
  --message "Review the test results in the workspace and summarize recurring failures."
```

The command may wait for real 15-minute intervals. Leave the process running. The deadline is a planning target. The host timeout still applies. Set `--timeout` in seconds to cover the scheduling window. The default 600 seconds is shorter than a single interval. An ordinary run without GreenClaw flags or an agent policy follows the original execution path.

| Option                 | Meaning                                                       |
| ---------------------- | ------------------------------------------------------------- |
| `--greenclaw-deadline` | Future UTC timestamp ending in `Z`                            |
| `--greenclaw-forecast` | Local forecast JSON path or `gb` for a live national forecast |
| `--greenclaw-seconds`  | Optional positive baseline runtime in seconds                 |
| `--greenclaw-resume`   | Recover a saved wait for an explicit local session            |

Omit `--greenclaw-seconds` to estimate duration from the task with the local Ollama model `batiai/gemma4-e4b:q4` on port 11434. GreenClaw sends the prompt to that local estimator, then uses tool names, success indicators and short excerpts of assistant text to estimate progress through the predicted phases. A supplied duration bypasses Ollama and uses tool and token counts for progress. Requests with too little slack to benefit from estimation proceed immediately. If the estimator or forecast is unavailable, the runner logs a fallback and continues.

### Use EnsembleCI forecasts

The shortcut `--greenclaw-forecast gb` uses the national forecast directly. To train your own forecast on measured GB intensity and generation mix, follow the [EnsembleCI setup](METHOD.md#run-ensembleci) and replace `gb` in the agent command with `"$HOME/.greenclaw/gb.json"`. The runner rereads that file when it replans. The worker also accepts local measurement CSVs for other grids.

### Recover a suspended task

For a recoverable local run, use a unique `--session-id` in place of `--agent main`. The following shell function keeps the original deadline and message for both invocations.

```sh
deadline=$(node -p 'new Date(Date.now() + 3 * 3600000).toISOString()')
session=$(node -p 'crypto.randomUUID()')
run_review() {
  node openclaw.mjs agent --local --session-id "$session" --timeout 10800 \
    --greenclaw-deadline "$deadline" --greenclaw-forecast gb \
    --greenclaw-seconds 1200 --message "Summarize the test failures." "$@"
}
run_review
```

If the process dies during a logged `GreenClaw checkpoint` wait, run `run_review --greenclaw-resume` in the same shell before the deadline. Keep the same model, session, message, timing settings, forecast source and state directory. A normal wake or cancellation removes the checkpoint. Recovery is explicit and limited to saved waits. It cannot resume an in-flight request or tool. See [execution boundaries](METHOD.md#execution-boundaries) for storage and privacy details.

### Schedule a dedicated gateway agent

For repeated tasks, set these environment variables **on the gateway process**. Change `batch` to an existing agent ID. Each eligible run gets its own execution window. Set OpenClaw’s `agents.defaults.timeoutSeconds` and any job timeout to cover it.

```sh
GREENCLAW_AGENT=batch GREENCLAW_WINDOW_SECONDS=10800 \
GREENCLAW_FORECAST=gb GREENCLAW_SECONDS=1200 \
node openclaw.mjs gateway
```

This policy applies to the selected embedded agent’s user, manual and cron runs. Heartbeats and maintenance triggers are excluded. Use a dedicated agent because waits occupy a session and execution lane. Do not enable an earlier GreenClaw plugin alongside this runner. CLI flags take precedence over the environment policy. Neither path treats incoming message text as scheduling configuration.

For a separate policy on spawned workers, set `GREENCLAW_CHILD_AGENT` to the worker agent ID and `GREENCLAW_CHILD_WINDOW_SECONDS` to its window. Optionally set `GREENCLAW_CHILD_FORECAST` (defaults to the parent forecast) and `GREENCLAW_CHILD_SECONDS`. Each matching worker plans independently from its own start time. Allow enough time for the parent to wait for its children.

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
node scripts/greenclaw/smoke.mjs --restart
```

Both smoke tests require a built checkout. Each checks the latency probe and starts an isolated OpenClaw CLI with a temporary workspace and a loopback model fixture. The first response requests the real OpenClaw `read` tool. The test checks that the file contents reach the second request and that GreenClaw observes both requests and the completed tool. The restart test advances a test clock, exits during a wait, changes the file, then checks that a new process continues with the original tool result. No provider account is needed.

The optional [simulator](scripts/greenclaw/simulate.mjs) uses the same planner. Run `node --import tsx scripts/greenclaw/simulate.mjs scripts/greenclaw/two-grids.json` for a synthetic two-grid example.
