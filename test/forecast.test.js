import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readGrid } from "../src/signals.js";
import { register } from "../index.js";

test("import excludes future vintages and actuals, expires at coverage end", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "greenclaw-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const csv = join(dir, "grid.csv");
  const json = join(dir, "grid.json");
  await writeFile(
    csv,
    [
      "forecast_start,actual_t+0,predicted_t+0,predicted_t+1",
      "2026-02-01 00:00:00,999,100,120",
      "2026-02-01 00:15:00,999,400,420",
    ].join("\n"),
  );
  execFileSync(process.execPath, [
    "forecast.js",
    csv,
    "AT",
    json,
    "2026-02-01T00:10:00Z",
  ]);
  const start = Date.parse("2026-02-01T00:00:00Z");
  assert.deepEqual((await readGrid(json, start)).ci, [100, 120]);
  assert.deepEqual((await readGrid(json, start + 900000)).ci, [120]);
  await assert.rejects(readGrid(json, start + 1800000), /cover/);
  await assert.rejects(readGrid(json, start - 1), /cover/);
});

test("missing forecast allows immediate execution", async () => {
  const hooks = {};
  const warnings = [];
  register(
    {
      pluginConfig: { agentId: "worker", forecastPath: "missing" },
      logger: { warn: (x) => warnings.push(x) },
      on: (name, fn) => (hooks[name] = fn),
    },
    {
      now: () => 0,
      wait: assert.fail,
      load: async () => {
        throw new Error("missing forecast");
      },
    },
  );
  const ctx = { agentId: "worker", runId: "a" };
  await hooks.before_model_resolve(
    { prompt: "[greenclaw deadline=1970-01-01T01:00:00Z seconds=20] task" },
    ctx,
  );
  await hooks.before_tool_call({}, ctx);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /continuing immediately/);
});
