import assert from "node:assert/strict";
import test from "node:test";
import { estimate, remaining } from "../../src/agents/greenclaw/estimator.ts";
import { performanceScore } from "../../src/agents/greenclaw/signals.ts";

test("slowdown is immediate and recovery smoothed", () => {
  const samples = [100, 200, 100].map((ms, i) => ({
    ms,
    at: new Date(i * 1000).toISOString(),
  }));
  assert.equal(performanceScore(samples, 1000), 0.5);
  assert.equal(performanceScore(samples, 2000), 0.875);
  samples.push({ ms: 500, at: new Date(8 * 86400000).toISOString() });
  assert.equal(performanceScore(samples, 8 * 86400000), 0.9375);
});

test("phase predictions aggregate and adjust to observed pace", async () => {
  const replies = [
    { complexity: "low" },
    { phases: [{ category: "text" }, { category: "code" }] },
    { steps: 1, overheadSeconds: 1 },
    { steps: 3, overheadSeconds: 3 },
  ];
  const prior = await estimate("test", "gpt-5.4", new AbortController().signal, async () =>
    replies.shift(),
  );
  assert.equal(prior.seconds, 20);
  assert.equal(remaining(prior, { active: 14, tools: 2, output: 0 }), 12);
});

import { GreenClaw, optionsFromFlags, agentPolicy } from "../../src/agents/greenclaw/controller.ts";
import { britishGrid } from "../../src/agents/greenclaw/signals.ts";

test("operator opt-in and deadlines", () => {
  assert.equal(optionsFromFlags({}), undefined);
  assert.throws(() => optionsFromFlags({ greenclawForecast: "gb" }), /local/);
  const env = {
    GREENCLAW_AGENT: "batch",
    GREENCLAW_WINDOW_SECONDS: "3600",
    GREENCLAW_FORECAST: "gb",
  };
  assert.equal(agentPolicy("batch", "heartbeat", env), undefined);
  assert.equal(agentPolicy("ordinary", "user", env), undefined);
  assert.equal(agentPolicy("batch", "user", env).forecast, "gb");
});

test("GB samples the half-hour forecast without using actuals", async () => {
  const grid = await britishGrid(0, new AbortController().signal, [], async () =>
    Response.json({
      data: [{ from: new Date(0), to: new Date(1800000), intensity: { forecast: 43, actual: 12 } }],
    }),
  );
  assert.deepEqual(grid.ci, [43, 43]);
});

function fixture(forecast, wait) {
  let now = 0,
    observer;
  const events = [],
    sent = [];
  const abort = new AbortController();
  const job = new GreenClaw(
    { seconds: 600, forecast: "test", deadline: 9000000 },
    "test",
    (kind, fields) => events.push({ kind, ...fields }),
    {
      now: () => now,
      forecast,
      wait:
        wait ??
        (async (ms) => {
          now += ms;
        }),
    },
  );
  const original = async (_model, context) => sent.push({ now, context });
  const agent = {
    streamFn: original,
    subscribe(fn) {
      observer = fn;
      return () => {
        observer = undefined;
      };
    },
  };
  const detach = job.attach(agent, abort.signal, 9000000);
  return {
    events,
    sent,
    abort,
    send: (ctx) => agent.streamFn({ id: "test", provider: "local" }, ctx),
    advance: (ms) => {
      now += ms;
    },
    emit: (event) => observer(event),
    finish() {
      detach();
      assert.equal(agent.streamFn, original);
      assert.equal(observer, undefined);
    },
  };
}

test("waits before dispatch, replans after tools and preserves context", async () => {
  const f = fixture(async (_, now) => ({
    id: "grid",
    ci: now % 1800000 < 900000 ? [400, 20, 80, 90] : [20, 80, 90, 100],
  }));
  await f.send("original");
  assert.equal(f.sent[0].now, 900000);
  f.advance(200);
  f.emit({ type: "message_update" });
  f.emit({
    type: "message_end",
    message: {
      role: "assistant",
      usage: { input: 100, output: 25000, cacheRead: 15, cacheWrite: 10 },
    },
  });
  f.emit({ type: "tool_execution_end" });
  f.advance(900000);
  const next = { messages: [{ role: "toolResult", content: "saved" }] };
  await f.send(next);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1].context, next);
  assert.equal(f.sent[1].now, 2700200);
  assert.equal(f.events.at(-1).tools, 1);
  assert.notEqual(f.events.at(-1).seconds, 600);
  f.finish();
});

test("cancellation during a wait never starts the request", async () => {
  const f = fixture(
    async () => ({ id: "grid", ci: [400, 20] }),
    async () => {
      f.abort.abort();
    },
  );
  await assert.rejects(f.send("x"), { name: "AbortError" });
  assert.equal(f.sent.length, 0);
  f.finish();
});

test("unavailable forecast leaves the original stream usable", async () => {
  const f = fixture(async () => {
    throw new Error("missing");
  });
  await f.send("x");
  assert.equal(f.events[0].kind, "immediate");
  assert.equal(f.sent[0].now, 0);
  f.finish();
});
