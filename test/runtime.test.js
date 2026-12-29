import test from "node:test";
import assert from "node:assert/strict";
import { register } from "../index.js";
import { estimate, remaining } from "../src/estimator.js";
import { performanceScore } from "../src/signals.js";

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
  const prior = await estimate("test", "gpt-5.4", async () => replies.shift());
  assert.equal(prior.seconds, 20);
  assert.equal(remaining(prior, { active: 14, tools: 2, output: 0 }), 12);
});

test("opt-in, scheduling, counters, concurrent tool gates and cleanup", async () => {
  const hooks = {},
    logs = [];
  let time = 0,
    waits = 0;
  const ctx = { agentId: "worker", runId: "one", sessionKey: "s" };
  register(
    {
      on: (name, fn) => (hooks[name] = fn),
      pluginConfig: { agentId: "worker", forecastPath: "local" },
      logger: { info: (x) => logs.push(JSON.parse(x)), warn: assert.fail },
    },
    {
      now: () => time,
      wait: async (ms) => {
        waits++;
        time += ms;
      },
      load: async () => ({
        id: "fixed",
        ci: waits % 2 ? [10, 20, 30, 40] : [100, 10, 20, 30],
      }),
    },
  );
  await hooks.before_model_resolve({ prompt: "ordinary" }, ctx);
  assert.equal(logs.length, 0);
  await hooks.before_model_resolve(
    { prompt: "[greenclaw deadline=1970-01-01T03:00:00Z seconds=600] run" },
    ctx,
  );
  assert.equal(waits, 1);
  hooks.before_message_write(
    {
      message: { role: "assistant", usage: { output: 25000, cacheRead: 1000 } },
    },
    ctx,
  );
  hooks.after_tool_call({}, ctx);
  assert.equal(logs.at(-1).cacheRead, 1000);
  time += 910000;
  waits = 0;
  await Promise.all([
    hooks.before_tool_call({}, ctx),
    hooks.before_tool_call({}, ctx),
  ]);
  assert.equal(waits, 1);
  assert.ok(logs.at(-1).seconds !== 600);
  hooks.agent_end({}, ctx);
  time += 910000;
  const n = logs.length;
  await hooks.before_tool_call({}, ctx);
  assert.equal(logs.length, n);
});
