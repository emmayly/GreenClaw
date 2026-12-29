import test from "node:test";
import assert from "node:assert/strict";
import { plan, energyWh, SLOT } from "../src/planner.js";
import example from "../examples/two-grids.json" with { type: "json" };

test("paper energy coefficients and ordered placement", () => {
  assert.ok(
    Math.abs(energyWh({ input: 10000, output: 1500 }) - 33.805) < 1e-10,
  );
  const result = plan(example);
  assert.deepEqual(
    result.placements.map((p) => [p.region, p.start, p.end]),
    [
      ["west", 900, 1800],
      ["east", 1800, 3600],
    ],
  );
  assert.ok(Math.abs(result.grams - 1.1364875) < 1e-9);
});

test("immediate fallback respects the real deadline, then fastest band", () => {
  for (const deadline of [1800, 100]) {
    const result = plan({
      ...example,
      deadline,
      regions: [example.regions[0], { id: "slow", score: 0.4, ci: [0] }],
    });
    assert.equal(result.mode, "best-effort");
    assert.equal(result.placements[0].region, "west");
    assert.equal(result.placements[0].start, 0);
  }
});

test("bad signals fail explicitly", () => {
  for (const region of [
    { ci: [-1] },
    { ci: [NaN] },
    { ci: [1], score: 0 },
    { ci: [] },
  ])
    assert.throws(
      () => plan({ ...example, regions: [{ id: "a", ...region }] }),
      RangeError,
    );
});

// Independent enumeration of all legal region/start sequences, including waits.
function exhaustive(job, k = 0, free = 0, last = job.current) {
  if (k * SLOT >= job.seconds) return 0;
  let best = Infinity;
  const wh =
    (energyWh(job.usage) * Math.min(SLOT, job.seconds - k * SLOT)) /
    job.seconds;
  for (const g of job.regions) {
    const width = Math.ceil(1 / g.score);
    for (let start = free; start + width <= g.ci.length; start++) {
      const gap = (start - free) * SLOT + (k === 0 ? job.cacheAge : 0);
      const misses = last && (last !== g.id || gap > job.retention);
      const penalty = misses
        ? (job.usage.cached * 0.001602 * g.ci[start]) / 1000
        : 0;
      const cost = g.ci
        .slice(start, start + width)
        .reduce((sum, x) => sum + (x * wh) / width / 1000, 0);
      best = Math.min(
        best,
        penalty + cost + exhaustive(job, k + 1, start + width, g.id),
      );
    }
  }
  return best;
}

test("optimized recurrence matches 300 deterministic exhaustive cases", () => {
  let seed = 73;
  function draw(n) {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  }
  for (let i = 0; i < 300; i++) {
    const h = 1 + draw(7);
    const job = {
      seconds: 1 + draw(2700),
      deadline: (h + 1) * SLOT,
      retention: draw(4) * SLOT,
      cacheAge: draw(1801),
      current: draw(2) ? "a" : undefined,
      usage: { input: 100, output: 100, cached: draw(5000) },
      regions: ["a", "b", "c"].map((id) => ({
        id,
        score: [1, 0.75, 0.4][draw(3)],
        ci: Array.from({ length: h }, () => draw(500)),
      })),
    };
    const expected = exhaustive(job);
    const actual = plan(job);
    if (expected === Infinity) assert.equal(actual.mode, "best-effort");
    else {
      assert.equal(actual.mode, "scheduled");
      assert.ok(Math.abs(expected - actual.grams) < 1e-9, JSON.stringify(job));
    }
  }
});
