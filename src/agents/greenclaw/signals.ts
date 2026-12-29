import { readFile } from "node:fs/promises";
import { SLOT } from "./planner.js";

// Replay chronologically ordered latency samples, ignoring future observations.
// Keep a rolling minimum over the preceding week (Section 6.3).
export type Sample = { at: string; ms: number };
export function performanceScore(samples: Sample[], now: number, alpha = 0.5) {
  if (!(alpha > 0 && alpha < 1)) {
    throw new RangeError("alpha");
  }
  const minima: { time: number; ms: number }[] = [];
  let head = 0,
    previous = -Infinity,
    smooth: number | undefined,
    score = 1;
  for (const { at, ms } of samples) {
    const time = Date.parse(at);
    if (!Number.isFinite(time) || time < previous || !Number.isFinite(ms) || ms <= 0) {
      throw new Error("Invalid latency history");
    }
    if (time > now) {
      break;
    }
    previous = time;
    while (minima[head]?.time < time - 7 * 86400000) {
      head++;
    }
    score = Math.min(1, (minima[head]?.ms ?? ms) / ms);
    smooth = smooth === undefined ? score : alpha * score + (1 - alpha) * smooth;
    while (minima.length > head && minima[minima.length - 1].ms >= ms) {
      minima.pop();
    }
    minima.push({ time, ms });
  }
  return Math.min(score, smooth ?? 1);
}

// Accept the latest local forecast vintage. No interpolation beyond coverage.
export async function readGrid(path: string, now: number, recent: Sample[] = []) {
  const {
    id,
    start,
    ci,
    latency = [],
  } = JSON.parse(await readFile(path, "utf8")) as {
    id: string;
    start: string;
    ci: number[];
    latency?: Sample[];
  };
  const offset = Math.floor((now - Date.parse(start)) / (SLOT * 1000));
  if (!Number.isInteger(offset) || offset < 0 || !Array.isArray(ci) || offset >= ci.length) {
    throw new Error("Forecast does not cover current time");
  }
  return {
    id,
    start: Date.parse(start) + offset * SLOT * 1000,
    ci: ci.slice(offset),
    score: performanceScore(
      [...latency, ...recent].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at)),
      now,
    ),
  };
}

// National Energy System Operator half-hour forecasts, sampled at slot starts.
// The only data sent to this endpoint is the timestamp.
export async function britishGrid(
  now: number,
  signal: AbortSignal,
  recent: Sample[],
  request = fetch,
) {
  const from = new Date(Math.floor(now / 1800000) * 1800000).toISOString().slice(0, 16) + "Z";
  const response = await request(
    "https://api.carbonintensity.org.uk/intensity/" + from + "/fw24h",
    {
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      redirect: "error",
    },
  );
  if (!response.ok) {
    throw new Error("GB forecast HTTP " + response.status);
  }
  const { data } = (await response.json()) as {
    data: { from: string; to: string; intensity: { forecast: number } }[];
  };
  const ci: number[] = [];
  for (let t = now; t < now + 86400000; t += SLOT * 1000) {
    const row = data.find((r) => Date.parse(r.from) <= t && t < Date.parse(r.to));
    if (!row || !Number.isFinite(row.intensity.forecast)) {
      break;
    }
    ci.push(row.intensity.forecast);
  }
  if (!ci.length) {
    throw new Error("No current GB forecast");
  }
  return { id: "GB", start: now, ci, score: performanceScore(recent, now) };
}
