import { readFile } from "node:fs/promises";
import { plan, SLOT, energyWh } from "./src/planner.js";

// Replay the same workload against held-out intensities when supplied.
// Only forecast values reach the optimizer.
function replay(placements, job) {
  let current = job.current,
    end = -(job.cacheAge ?? 0),
    remaining = job.seconds,
    grams = 0;
  for (const p of placements) {
    const grid = job.regions.find((g) => g.id === p.region);
    const ci = grid.actual ?? grid.ci;
    const work = Math.min(remaining, (p.end - p.start) * (grid.score ?? 1));
    const segment = placements.length === 1 ? remaining : Math.min(SLOT, work);
    if (
      current &&
      (current !== grid.id || p.start - end > (job.retention ?? 86400))
    ) {
      grams +=
        ((job.cachedTokens ?? job.usage.cached ?? 0) *
          0.001602 *
          ci[p.start / SLOT]) /
        1000;
    }
    for (let t = p.start; t < p.end; t += SLOT) {
      const intensity = ci[t / SLOT];
      if (!Number.isFinite(intensity) || intensity < 0)
        throw new Error("Missing replay intensity");
      grams +=
        (((((energyWh(job.usage) * segment) / job.seconds) *
          Math.min(SLOT, p.end - t)) /
          (p.end - p.start)) *
          intensity) /
        1000;
    }
    current = grid.id;
    end = p.end;
    remaining -= segment;
  }
  return grams;
}

const job = JSON.parse(await readFile(process.argv[2], "utf8"));
const result = plan(job);
const first = job.regions[0];
const baseline = replay(
  [{ region: first.id, start: 0, end: job.seconds / (first.score ?? 1) }],
  job,
);
const scheduled = replay(result.placements, job);
console.log(
  JSON.stringify(
    {
      ...result,
      replay: {
        immediateGrams: baseline,
        scheduledGrams: scheduled,
        savingsPercent: baseline ? 100 * (1 - scheduled / baseline) : null,
      },
    },
    null,
    2,
  ),
);
