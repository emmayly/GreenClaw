import { setTimeout as sleep } from "node:timers/promises";
import { energyWh, plan, SLOT } from "./src/planner.js";
import { readGrid } from "./src/signals.js";
import { estimate, remaining } from "./src/estimator.js";

export function register(
  api,
  { now = Date.now, wait = sleep, load = readGrid, predict = estimate } = {},
) {
  const config = api.pluginConfig ?? {};
  const runs = new Map();

  async function schedule(run) {
    try {
      while (!run.abort.signal.aborted && now() < run.deadline) {
        const grid = await load(config.forecastPath, now());
        const time = now();
        const active =
          run.started === undefined
            ? 0
            : (time - run.started - run.idle) / 1000;
        const seconds = remaining(run.prior, {
          active,
          tools: run.tools,
          output: run.output,
        });
        // Live location selection is temporarily unavailable for APIs without
        // explicit serving-region controls. Keep the original provider endpoint.
        // Future adapters can supply compatible, verified regional endpoints and
        // apply the chosen route before a model call. Never send a guessed field.
        const result = plan({
          regions: [grid],
          seconds,
          deadline: Math.max(0, (run.deadline - time) / 1000),
          usage: {
            input: run.input,
            output: Math.max(1, run.prior.output - run.output),
            cached: run.cached,
          },
          current: run.lastCall === undefined ? undefined : grid.id,
          cacheAge:
            run.lastCall === undefined ? 0 : (time - run.lastCall) / 1000,
          retention: config.retentionSeconds,
        });
        const next = result.placements[0];
        api.logger.info(
          JSON.stringify({
            event: "greenclaw.plan",
            mode: result.mode,
            seconds,
            grid: grid.id,
            waitSeconds: next.start,
            estimatedGrams: result.grams,
          }),
        );
        if (!next.start) {
          run.started ??= time;
          run.until = time + SLOT * 1000;
          return;
        }
        // Refresh after one interval even when the optimum is hours away.
        await wait(SLOT * 1000, undefined, { signal: run.abort.signal });
        if (run.started !== undefined) run.idle += now() - time;
      }
      run.until = Infinity;
    } catch (error) {
      run.until = Infinity;
      if (!run.abort.signal.aborted)
        api.logger.warn("GreenClaw continuing immediately: " + error.message);
    }
  }

  api.on("before_model_resolve", async ({ prompt }, ctx) => {
    if (
      !config.forecastPath ||
      !config.agentId ||
      ctx.agentId !== config.agentId ||
      !ctx.runId ||
      runs.has(ctx.runId)
    )
      return;
    const match =
      /^\[greenclaw deadline=([^\s\]]+)(?: seconds=(\d+))?\](?:\s|$)/.exec(
        prompt,
      );
    if (!match) return;
    const deadline = Date.parse(match[1]);
    if (!(deadline > now()) || !match[1].endsWith("Z")) return;
    const seconds = Number(match[2]);
    let prior;
    if (Number.isSafeInteger(seconds) && seconds > 0)
      prior = { seconds, steps: (seconds * 67) / 267.6, output: seconds * 67 };
    else if (config.useOllama) {
      try {
        prior = await predict(prompt.slice(match[0].length), ctx.modelId);
      } catch {
        api.logger.warn(
          "GreenClaw estimate unavailable, continuing immediately",
        );
        return;
      }
    } else {
      api.logger.warn("GreenClaw requires seconds or useOllama");
      return;
    }
    const run = {
      deadline,
      prior,
      session: ctx.sessionKey,
      tools: 0,
      output: 0,
      cached: 0,
      input: Math.ceil(prompt.length / 4),
      idle: 0,
      abort: new AbortController(),
    };
    runs.set(ctx.runId, run);
    await schedule(run);
  });

  // Read counters synchronously. OpenClaw remains the owner of the transcript.
  api.on("before_message_write", ({ message, sessionKey }, ctx) => {
    const key = sessionKey ?? ctx.sessionKey;
    if (!key || message.role !== "assistant" || !message.usage) return;
    const matching = [...runs.values()].filter((run) => run.session === key);
    if (matching.length !== 1) return;
    const run = matching[0];
    const {
      input = 0,
      output = 0,
      cacheRead = 0,
      cacheWrite = 0,
    } = message.usage;
    run.output += output;
    run.input = input + cacheWrite;
    run.cached = cacheRead;
    run.lastCall = now();
    api.logger.info(
      JSON.stringify({
        event: "greenclaw.usage",
        input,
        output,
        cacheRead,
        cacheWrite,
        estimatedWh: energyWh({ input: run.input, output, cached: cacheRead }),
      }),
    );
  });
  api.on("after_tool_call", (event, ctx) => {
    const run = runs.get(ctx.runId ?? event.runId);
    if (run) run.tools++;
  });
  api.on("before_tool_call", async (event, ctx) => {
    const run = runs.get(ctx.runId ?? event.runId);
    if (!run || now() < run.until) return;
    // Concurrent tools share a single wait and never replay tool calls.
    run.pending ??= schedule(run).finally(() => {
      run.pending = undefined;
    });
    await run.pending;
  });
  api.on("agent_end", (_, ctx) => {
    runs.get(ctx.runId)?.abort.abort();
    runs.delete(ctx.runId);
  });
}

export default { id: "greenclaw", name: "GreenClaw", register };
