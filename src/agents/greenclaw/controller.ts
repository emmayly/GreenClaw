import { setTimeout as sleep } from "node:timers/promises";
import type { Agent, AgentEvent } from "@mariozechner/pi-agent-core";
import { measure, callGrams } from "./accounting.js";
import { estimate, remaining, assessProgress, type Progress, type Estimate } from "./estimator.js";
import { plan, SLOT } from "./planner.js";
import { britishGrid, readGrid, type Sample } from "./signals.js";
import { StateStore, digest, latencyKey } from "./storage.js";

export type GreenClawOptions = {
  deadline: number;
  forecast: string;
  seconds?: number;
  checkpoint?: boolean;
  resume?: boolean;
};
type Reporter = (event: string, fields: Record<string, unknown>) => void;
const system = {
  now: () => Date.now(),
  wait: (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
  forecast: (source: string, now: number, signal: AbortSignal, samples: Sample[]) =>
    source === "gb" ? britishGrid(now, signal, samples) : readGrid(source, now, samples),
  estimate,
  assessProgress,
};

export function optionsFromFlags(
  flags: {
    greenclawDeadline?: string;
    greenclawForecast?: string;
    greenclawSeconds?: string;
    local?: boolean;
    sessionId?: string;
    greenclawResume?: boolean;
  },
  now = Date.now(),
): GreenClawOptions | undefined {
  const {
    greenclawDeadline: stamp,
    greenclawForecast: forecast,
    greenclawSeconds: duration,
  } = flags;
  if (flags.greenclawResume && (!flags.sessionId || !stamp)) {
    throw new Error("Resume requires the original --session-id and --greenclaw-deadline");
  }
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
  return {
    deadline,
    forecast,
    seconds,
    checkpoint: Boolean(flags.sessionId),
    resume: flags.greenclawResume,
  };
}

// Only an operator can opt an agent into automatic scheduling. Never parse a
// forecast path, URL or arbitrary delay from inbound messages or tool results.
export function agentPolicy(
  agentId: string,
  trigger: string | undefined,
  env = process.env,
  child = false,
): GreenClawOptions | undefined {
  if (child && env.GREENCLAW_CHILD_AGENT) {
    return agentPolicy(agentId, trigger, {
      GREENCLAW_AGENT: env.GREENCLAW_CHILD_AGENT,
      GREENCLAW_WINDOW_SECONDS: env.GREENCLAW_CHILD_WINDOW_SECONDS,
      GREENCLAW_FORECAST: env.GREENCLAW_CHILD_FORECAST ?? env.GREENCLAW_FORECAST,
      GREENCLAW_SECONDS: env.GREENCLAW_CHILD_SECONDS,
    });
  }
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
  private forecast?: { start: number; ci: number[] };
  private callStart?: number;
  private missing = false;
  private progress?: Progress;
  private recent: string[] = [];
  private leaf?: (afterCall: boolean) => string | undefined;
  private restored = false;
  private wake = 0;
  private latencyKey = "";
  private pending = Promise.resolve();
  private totalGrams = 0;
  private calls = 0;

  constructor(
    private readonly options: GreenClawOptions,
    private readonly prompt: string,
    private readonly report: Reporter,
    private readonly clock = system,
    private readonly store?: StateStore,
  ) {
    this.input = Math.ceil(prompt.length / 4);
  }

  private task() {
    return digest([
      this.prompt,
      this.options.deadline,
      this.options.forecast,
      this.options.seconds,
    ]);
  }

  // At a tool boundary, use only the host transcript which produced the checkpoint.
  // A missing or changed transcript must never cause the original tools to run again.
  async restore(endpoint: string, leaf: (afterCall: boolean) => string | undefined) {
    this.leaf = leaf;
    if (!this.options.resume) {
      return false;
    }
    if (this.restored) {
      throw new Error("Checkpoint already claimed");
    }
    if (!this.store) {
      throw new Error("Missing GreenClaw state directory");
    }
    const saved = await this.store.read(this.task(), endpoint);
    if (saved.leaf !== leaf(saved.calls > 0)) {
      throw new Error("GreenClaw transcript changed since suspension");
    }
    this.prior = saved.prior;
    this.calls = saved.calls;
    this.tools = saved.tools;
    this.lastCall = saved.lastCall;
    this.lastGrid = saved.lastGrid;
    this.progress = saved.progress;
    this.input = saved.input;
    this.output = saved.output;
    this.cached = saved.cached;
    this.totalGrams = saved.totalGrams;
    this.missing = saved.incomplete;
    this.started = saved.calls ? this.clock.now() - saved.active * 1000 : undefined;
    this.wake = saved.wake;
    this.restored = true;
    this.report("restored", { calls: this.calls, tools: this.tools, wake: this.wake });
    return Boolean(saved.leaf);
  }

  private async pause(active: number, signal: AbortSignal) {
    const start = this.clock.now();
    const wake = start + SLOT * 1000;
    let saved = false;
    if (this.options.checkpoint && this.store && this.prior && this.endpoint) {
      const leaf = this.leaf?.(this.calls > 0);
      if (!this.calls || leaf) {
        await this.store.save({
          version: 1,
          task: this.task(),
          endpoint: this.endpoint,
          leaf,
          wake,
          prior: this.prior,
          active,
          progress: this.progress,
          tools: this.tools,
          calls: this.calls,
          input: this.input,
          output: this.output,
          cached: this.cached,
          lastCall: this.lastCall,
          lastGrid: this.lastGrid,
          totalGrams: this.totalGrams,
          incomplete: this.missing,
        });
        saved = true;
        this.report("checkpoint", { wake, calls: this.calls });
      }
    }
    try {
      await this.clock.wait(Math.max(0, wake - this.clock.now()), signal);
    } finally {
      if (saved) {
        await this.store?.clear();
      }
    }
    if (this.started !== undefined) {
      this.idle += this.clock.now() - start;
    }
  }

  private note(text: string) {
    if (this.prior?.phases) {
      this.recent.push(text.slice(0, 350));
      if (this.recent.length > 12) {
        this.recent.shift();
      }
    }
  }

  private observe(event: AgentEvent) {
    const now = this.clock.now();
    if (event.type === "tool_execution_end") {
      if (!event.isError) {
        this.tools++;
      }
      this.note((event.isError ? "failed " : "completed ") + event.toolName);
    }
    if (
      event.type === "message_update" &&
      this.requestStart !== undefined &&
      event.assistantMessageEvent?.type !== "error"
    ) {
      const sample = { at: new Date(now).toISOString(), ms: Math.max(1, now - this.requestStart) };
      this.samples.push(sample);
      this.requestStart = undefined;
      const key = this.latencyKey;
      this.pending = this.pending
        .then(() => this.store?.record(key, sample))
        .catch(() => {
          this.report("telemetry", { reason: "latency write unavailable" });
        });
    }
    if (event.type !== "message_end" || event.message.role !== "assistant") {
      return;
    }
    this.calls++;
    const message = event.message;
    const text =
      message.content
        ?.filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(" ") ?? "";
    if (text) {
      this.note("assistant: " + text);
    }
    const usage = measure(message.usage ?? {});
    this.lastCall = now;
    if (!usage) {
      this.missing = true;
      this.output += Math.ceil(text.length / 4);
      this.report("usage", {
        calls: this.calls,
        tools: this.tools,
        status: "unavailable",
        estimatedGrams: null,
      });
      return;
    }
    this.output += usage.output;
    this.input = usage.input + usage.cacheWrite;
    this.cached = usage.cacheRead;
    const grams = callGrams(usage.wh, this.callStart ?? now, now, this.forecast);
    if (grams === undefined) {
      this.missing = true;
    } else {
      this.totalGrams += grams;
    }
    this.report("usage", {
      calls: this.calls,
      tools: this.tools,
      ...usage,
      callGrams: grams ?? null,
      estimatedGrams: this.missing ? null : this.totalGrams,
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
              undefined,
              undefined,
              {
                timeout_seconds: Math.ceil((deadline - this.clock.now()) / 1000),
                baseline_latency_ms: this.samples.at(-1)?.ms,
              },
            );
      }
      if (
        this.calls &&
        this.prior.phases &&
        this.recent.length &&
        deadline - this.clock.now() > 2 * SLOT * 1000
      ) {
        try {
          this.progress = await this.clock.assessProgress(
            this.prior.phases,
            this.progress ?? { completed: 0, fraction: 0 },
            this.recent,
            AbortSignal.any([signal, AbortSignal.timeout(45000)]),
          );
          this.report("progress", { ...this.progress, phases: this.prior.phases.length });
          this.recent = [];
        } catch {
          signal.throwIfAborted();
          this.report("progress", { reason: "using counters" });
        }
      }
      while (this.clock.now() < deadline) {
        signal.throwIfAborted();
        // Refresh other runs' and optional background probes' observations.
        if (this.store) {
          await this.pending;
          this.samples = await this.store
            .history(this.latencyKey, this.clock.now())
            .catch(() => this.samples);
        }
        const grid = await this.clock.forecast(
          this.options.forecast,
          this.clock.now(),
          signal,
          this.samples,
        );
        const now = this.clock.now();
        const active = this.started === undefined ? 0 : (now - this.started - this.idle) / 1000;
        const seconds = remaining(this.prior, {
          active,
          tools: this.tools,
          output: this.output,
          progress: this.progress,
        });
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
          this.forecast = { start: grid.start ?? now, ci: grid.ci };
          return;
        }
        // Re-read forecasts after every idle slot, even for longer waits.
        await this.pause(active, signal);
      }
    } catch (error) {
      signal.throwIfAborted();
      this.report("immediate", { reason: error instanceof Error ? error.name : "unavailable" });
      this.nextCheck = Infinity;
      this.forecast = undefined;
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
        this.latencyKey = latencyKey(endpoint, model.baseUrl, this.options.forecast);
        this.samples =
          (await this.store?.history(this.latencyKey, this.clock.now()).catch(() => [])) ?? [];
        this.nextCheck = 0;
      }
      if (this.wake) {
        const delay = Math.max(
          0,
          Math.min(this.wake, deadline - 2 * SLOT * 1000) - this.clock.now(),
        );
        try {
          if (delay > 0) {
            await this.clock.wait(delay, signal);
          }
          this.idle += this.started === undefined ? 0 : delay;
        } finally {
          this.wake = 0;
          await this.store?.clear();
        }
      }
      await this.schedule(model.id, signal, deadline);
      signal.throwIfAborted();
      this.callStart = this.requestStart = this.clock.now();
      return original(model, context, options);
    };
    return () => {
      agent.streamFn = original;
      unsubscribe();
      return this.pending;
    };
  }
}
