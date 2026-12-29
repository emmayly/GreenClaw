import { setTimeout as sleep } from "node:timers/promises";
import type { Agent, AgentEvent } from "@mariozechner/pi-agent-core";
import { estimate, remaining, type Estimate } from "./estimator.js";
import { energyWh, plan, SLOT } from "./planner.js";
import { britishGrid, readGrid, type Sample } from "./signals.js";

export type GreenClawOptions = {
  deadline: number;
  forecast: string;
  seconds?: number;
};
type Reporter = (event: string, fields: Record<string, unknown>) => void;
const system = {
  now: () => Date.now(),
  wait: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
  forecast: (source: string, now: number, signal: AbortSignal, samples: Sample[]) =>
    source === "gb" ? britishGrid(now, signal, samples) : readGrid(source, now, samples),
  estimate,
};

export function optionsFromFlags(
  flags: {
    greenclawDeadline?: string;
    greenclawForecast?: string;
    greenclawSeconds?: string;
    local?: boolean;
  },
  now = Date.now(),
): GreenClawOptions | undefined {
  const {
    greenclawDeadline: stamp,
    greenclawForecast: forecast,
    greenclawSeconds: duration,
  } = flags;
  if (stamp === undefined && forecast === undefined && duration === undefined) {
    return;
  }
  if (!flags.local) {
    throw new Error("GreenClaw flags require --local");
  }
  if (!stamp || !forecast?.trim()) {
    throw new Error("Provide --greenclaw-deadline and --greenclaw-forecast");
  }
  const deadline = Date.parse(stamp);
  if (!stamp.endsWith("Z") || !(deadline > now)) {
    throw new Error("Expected a future UTC deadline ending in Z");
  }
  const seconds = duration === undefined ? undefined : Number(duration);
  if (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds <= 0)) {
    throw new Error("Expected a positive whole number of seconds");
  }
  return { deadline, forecast, seconds };
}

// Only an operator can opt an agent into automatic scheduling. Never parse a
// forecast path, URL or arbitrary delay from inbound messages or tool results.
export function agentPolicy(
  agentId: string,
  trigger: string | undefined,
  env = process.env,
): GreenClawOptions | undefined {
  if (
    !agentId ||
    agentId !== env.GREENCLAW_AGENT ||
    !["user", "manual", "cron"].includes(trigger ?? "user")
  ) {
    return;
  }
  const windowSeconds = Number(env.GREENCLAW_WINDOW_SECONDS);
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds <= 0) {
    throw new Error("Set GREENCLAW_WINDOW_SECONDS for the scheduled agent");
  }
  return optionsFromFlags({
    local: true,
    greenclawDeadline: new Date(Date.now() + windowSeconds * 1000).toISOString(),
    greenclawForecast: env.GREENCLAW_FORECAST,
    greenclawSeconds: env.GREENCLAW_SECONDS,
  });
}

// One controller per task, shared across the embedded runner's retry attempts.
export class GreenClaw {
  private prior?: Estimate;
  private nextCheck = 0;
  private started?: number;
  private idle = 0;
  private tools = 0;
  private input: number;
  private output = 0;
  private cached = 0;
  private lastCall?: number;
  private requestStart?: number;
  private samples: Sample[] = [];
  private lastGrid?: string;
  private endpoint?: string;
  private intensity?: number;
  private totalGrams = 0;
  private calls = 0;

  constructor(
    private readonly options: GreenClawOptions,
    private readonly prompt: string,
    private readonly report: Reporter,
    private readonly clock = system,
  ) {
    this.input = Math.ceil(prompt.length / 4);
  }

  private observe(event: AgentEvent) {
    const now = this.clock.now();
    if (event.type === "tool_execution_end") {
      this.tools++;
    }
    if (event.type === "message_update" && this.requestStart !== undefined) {
      this.samples.push({
        at: new Date(now).toISOString(),
        ms: Math.max(1, now - this.requestStart),
      });
      this.requestStart = undefined;
    }
    if (event.type !== "message_end" || event.message.role !== "assistant") {
      return;
    }
    const { input, output, cacheRead, cacheWrite } = event.message.usage;
    this.calls++;
    this.output += output;
    this.input = input + cacheWrite;
    this.cached = cacheRead;
    this.lastCall = now;
    const wh = energyWh({ input: this.input, output, cached: cacheRead });
    if (this.intensity !== undefined) {
      this.totalGrams += (wh * this.intensity) / 1000;
    }
    this.report("usage", {
      calls: this.calls,
      tools: this.tools,
      input,
      output,
      cacheRead,
      cacheWrite,
      wh,
      estimatedGrams: this.intensity === undefined ? undefined : this.totalGrams,
    });
  }

  private async schedule(model: string, signal: AbortSignal, deadline: number) {
    if (this.clock.now() < this.nextCheck || this.clock.now() >= deadline) {
      return;
    }
    try {
      // With less than two slots plus the buffer, waiting cannot help.
      // Avoid running the local timing model for deadline-critical requests.
      if (!this.prior && !this.options.seconds && deadline - this.clock.now() < 3 * SLOT * 1000) {
        this.report("immediate", { reason: "insufficient slack" });
        this.nextCheck = Infinity;
        return;
      }
      if (!this.prior) {
        const seconds = this.options.seconds;
        this.prior = seconds
          ? { seconds, steps: (seconds * 67) / 267.6, output: seconds * 67 }
          : await this.clock.estimate(
              this.prompt,
              model,
              AbortSignal.any([
                signal,
                AbortSignal.timeout(
                  Math.max(1, Math.floor(deadline - this.clock.now() - 2 * SLOT * 1000)),
                ),
              ]),
            );
      }
      while (this.clock.now() < deadline) {
        signal.throwIfAborted();
        const grid = await this.clock.forecast(
          this.options.forecast,
          this.clock.now(),
          signal,
          this.samples,
        );
        const now = this.clock.now();
        const active = this.started === undefined ? 0 : (now - this.started - this.idle) / 1000;
        const seconds = remaining(this.prior, { active, tools: this.tools, output: this.output });
        // Live location selection is temporarily disabled. The provider may
        // not expose a serving-region control. Only a future verified routing
        // adapter may offer more grids and apply a placement to an API call.
        // A forecast grid is an accounting assumption, never a routing hint.
        const result = plan({
          regions: [grid],
          seconds,
          deadline: Math.max(0, (deadline - now) / 1000),
          usage: {
            input: this.input,
            output: Math.max(1, this.prior.output - this.output),
            cached: this.cached,
          },
          current: this.lastGrid,
          cacheAge: this.lastCall === undefined ? 0 : (now - this.lastCall) / 1000,
        });
        const first = result.placements[0];
        this.report("plan", {
          mode: result.mode,
          grid: grid.id,
          seconds,
          score: grid.score,
          tools: this.tools,
          calls: this.calls,
          waitSeconds: first.start,
          estimatedGrams: result.grams,
        });
        if (!first.start) {
          this.started ??= now;
          this.nextCheck = now + SLOT * 1000;
          this.lastGrid = grid.id;
          this.intensity = grid.ci[0];
          return;
        }
        // Re-read forecasts after every idle slot, even for longer waits.
        await this.clock.wait(SLOT * 1000, signal);
        if (this.started !== undefined) {
          this.idle += this.clock.now() - now;
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      this.report("immediate", { reason: error instanceof Error ? error.name : "unavailable" });
      this.nextCheck = Infinity;
      this.intensity = undefined;
    }
  }

  attach(agent: Pick<Agent, "streamFn" | "subscribe">, abort: AbortSignal, timeoutMs: number) {
    const deadline = Math.min(this.options.deadline, this.clock.now() + timeoutMs);
    const original = agent.streamFn;
    const unsubscribe = agent.subscribe((event) => this.observe(event));
    // The Pi loop awaits streamFn after tools finish and before dispatching
    // the next API request. Keep waits outside the provider's idle watchdog.
    agent.streamFn = async (model, context, options) => {
      const signal = options?.signal ? AbortSignal.any([abort, options.signal]) : abort;
      signal.throwIfAborted();
      const endpoint = model.provider + "/" + model.id;
      if (endpoint !== this.endpoint) {
        this.endpoint = endpoint;
        this.samples = [];
        this.nextCheck = 0;
      }
      await this.schedule(model.id, signal, deadline);
      signal.throwIfAborted();
      this.requestStart = this.clock.now();
      return original(model, context, options);
    };
    return () => {
      agent.streamFn = original;
      unsubscribe();
    };
  }
}
