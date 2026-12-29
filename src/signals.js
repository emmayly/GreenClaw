import { readFile } from "node:fs/promises";
import { SLOT } from "./planner.js";

// Replay chronologically ordered latency samples, ignoring future observations.
// Keep a rolling minimum over the preceding week (Section 6.3).
export function performanceScore(samples, now, alpha = 0.5) {
  if (!(alpha > 0 && alpha < 1)) throw new RangeError("alpha");
  const minima = [];
  let head = 0,
    previous = -Infinity,
    smooth,
    score = 1;
  for (const { at, ms } of samples) {
    const time = Date.parse(at);
    if (
      !Number.isFinite(time) ||
      time < previous ||
      !Number.isFinite(ms) ||
      ms <= 0
    )
      throw new Error("Invalid latency history");
    if (time > now) break;
    previous = time;
    while (minima[head]?.time < time - 7 * 86400000) head++;
    score = Math.min(1, (minima[head]?.ms ?? ms) / ms);
    smooth =
      smooth === undefined ? score : alpha * score + (1 - alpha) * smooth;
    while (minima.length > head && minima.at(-1).ms >= ms) minima.pop();
    minima.push({ time, ms });
  }
  return Math.min(score, smooth ?? 1);
}

// Accept the latest local forecast vintage. No interpolation beyond coverage.
export async function readGrid(path, now) {
  const {
    id,
    start,
    ci,
    latency = [],
  } = JSON.parse(await readFile(path, "utf8"));
  const offset = Math.floor((now - Date.parse(start)) / (SLOT * 1000));
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Array.isArray(ci) ||
    offset >= ci.length
  )
    throw new Error("Forecast does not cover current time");
  return { id, ci: ci.slice(offset), score: performanceScore(latency, now) };
}
