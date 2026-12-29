import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readGrid } from "../../src/agents/greenclaw/signals.ts";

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
    "scripts/greenclaw/forecast.mjs",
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
