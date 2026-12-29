import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { measure, callGrams } from "../../src/agents/greenclaw/accounting.ts";
import { GreenClaw } from "../../src/agents/greenclaw/controller.ts";
import { StateStore } from "../../src/agents/greenclaw/storage.ts";

async function store(t) {
  const root = await mkdtemp(join(tmpdir(), "greenclaw-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return new StateStore(root, "sample");
}
test("cache normalization, missing telemetry, energy across intervals", () => {
  const usage = measure({
    prompt_tokens: 100,
    completion_tokens: 12,
    prompt_tokens_details: { cached_tokens: 40 },
  });
  assert.deepEqual(usage, measure({ input: 60, output: 12, cacheRead: 40 }));
  assert.deepEqual(
    usage,
    measure({ input_tokens: 60, output_tokens: 12, cache_read_input_tokens: 40 }),
  );
  assert.deepEqual(
    measure({ prompt_eval_count: 100, eval_count: 12 }),
    measure({ input: 100, output: 12 }),
  );
  assert.equal(measure({ input: 0, output: 0 }), undefined);
  assert.equal(measure({}), undefined);
  assert.equal(callGrams(1000, 899000, 901000, { start: 0, ci: [100, 200] }), 150);
  assert.equal(callGrams(1, 899000, 901000, { start: 0, ci: [100] }), undefined);
});
test("history persists, isolates endpoints and drops stale and future latency", async (t) => {
  const db = await store(t);
  const now = 10 * 86400000;
  for (const time of [0, now - 1, now + 1]) {
    await db.record("a", { at: new Date(time).toISOString(), ms: 29 });
  }
  assert.deepEqual(await db.history("b", now), []);
  assert.deepEqual(await db.history("a", now), [{ at: new Date(now - 1).toISOString(), ms: 29 }]);
});
test("interrupted mid-task wait restores only for the original transcript", async (t) => {
  const db = await store(t);
  let now = 0,
    notify,
    waited;
  const ctx = { deadline: 8100000, forecast: "local", checkpoint: true, seconds: 300 };
  const agent = {
    streamFn: async () => {},
    subscribe(fn) {
      notify = fn;
      return () => {};
    },
  };
  const model = { id: "m", provider: "p" };
  const signal = new AbortController().signal;
  const clock = {
    now: () => now,
    forecast: async () => ({ id: "a", ci: now === 900000 ? [100, 10, 30] : [1, 20, 50] }),
    wait: async () => {
      waited();
      await new Promise(() => {});
    },
  };
  const job = new GreenClaw(ctx, "same", () => {}, clock, db);
  await job.restore("p/m", () => "leaf");
  const detach = job.attach(agent, signal, ctx.deadline);
  await agent.streamFn(model, {});
  notify({
    type: "message_end",
    message: { role: "assistant", usage: { input: 100, output: 19000 } },
  });
  notify({ type: "tool_execution_end", toolName: "read" });
  now = 900000;
  const paused = new Promise((resolve) => {
    waited = resolve;
  });
  void agent.streamFn(model, {});
  await paused;
  await detach();
  const resume = (prompt) =>
    new GreenClaw(
      { ...ctx, resume: true },
      prompt,
      () => {},
      {
        ...clock,
        wait: async (ms) => {
          now += ms;
        },
      },
      db,
    );
  await assert.rejects(resume("different").restore("p/m", () => "leaf"));
  await assert.rejects(resume("same").restore("p/m", () => "other"));
  const recovered = resume("same");
  assert.equal(await recovered.restore("p/m", () => "leaf"), true);
  const done = recovered.attach(agent, signal, ctx.deadline);
  await agent.streamFn(model, {});
  assert.equal(now, 1800000);
  await done();
  await assert.rejects(resume("same").restore("p/m", () => "leaf"));
});

test("separate endpoints share neither forecasts nor latency histories", async (t) => {
  const db = await store(t);
  const { latencyKey } = await import("../../src/agents/greenclaw/storage.ts");
  const key = latencyKey("fixture/m", "https://example.invalid/v1/", "gb");
  const sample = { at: new Date().toISOString(), ms: 170 };
  await db.record(key, sample);
  const options = { seconds: 40, deadline: Date.now() + 3600000, forecast: "gb" };
  const clock = {
    now: Date.now,
    forecast: async (_s, _n, _a, observations) => {
      assert.deepEqual(observations, [sample]);
      return { id: "GB", ci: [1, 3, 4, 5] };
    },
  };
  let listener;
  const events = [];
  const agent = {
    streamFn: () => {},
    subscribe(fn) {
      listener = fn;
      return () => {};
    },
  };
  const job = new GreenClaw(
    options,
    "test",
    (kind, data) => events.push({ kind, ...data }),
    clock,
    db,
  );
  const detach = job.attach(agent, new AbortController().signal, 3600000);
  await agent.streamFn({ id: "m", provider: "fixture", baseUrl: "https://example.invalid/v1" }, {});
  listener({ type: "message_update" });
  listener({ type: "message_end", message: { role: "assistant", usage: { input: 0, output: 0 } } });
  await detach();
  assert.equal(events[0].kind, "plan");
  assert.equal(events.at(-1).estimatedGrams, null);
  assert.equal((await db.history(key, Date.now())).length, 2);
  assert.deepEqual(
    await db.history(latencyKey("fixture/m", "https://example.invalid/v1", "AT"), Date.now()),
    [],
  );
});

test("first wait resumes from a persisted user message or resubmits only in an empty session", async (t) => {
  const db = await store(t);
  const options = { deadline: 7200000, forecast: "fixture", seconds: 120, checkpoint: true };
  for (const leaf of [undefined, "persisted-user"]) {
    let paused;
    const pending = new Promise((resolve) => {
      paused = resolve;
    });
    const agent = {
      streamFn: () => assert.fail("dispatch before wake"),
      subscribe: () => () => {},
    };
    const clock = {
      now: () => 0,
      forecast: async () => ({ id: "a", ci: [500, 5, 200] }),
      wait: async () => {
        paused();
        await new Promise(() => {});
      },
    };
    const create = (resume) => new GreenClaw({ ...options, resume }, "task", () => {}, clock, db);
    const job = create(false);
    await job.restore("p/m", () => leaf);
    const detach = job.attach(agent, new AbortController().signal, options.deadline);
    void agent.streamFn({ provider: "p", id: "m" }, {});
    await pending;
    await detach();
    await assert.rejects(
      create(true).restore("p/m", () => "changed"),
      /transcript changed/,
    );
    await assert.rejects(
      create(true).restore("p/other", () => leaf),
      /task and model/,
    );
    assert.equal(await create(true).restore("p/m", () => leaf), Boolean(leaf));
    await db.clear();
  }
});
