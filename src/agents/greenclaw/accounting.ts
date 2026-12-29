import { normalizeUsage, type UsageLike } from "../usage.js";
import { energyWh, SLOT } from "./planner.js";

export function measure(raw: UsageLike & { prompt_eval_count?: number; eval_count?: number }) {
  const usage = normalizeUsage({
    ...raw,
    input: raw.input ?? raw.prompt_eval_count,
    output: raw.output ?? raw.eval_count,
  });
  if (!usage) {
    return;
  }
  const { input, output, cacheWrite = 0, cacheRead = 0 } = usage;
  if (
    input === undefined ||
    output === undefined ||
    ![input, output, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    input + output + cacheRead + cacheWrite === 0
  ) {
    return;
  }
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    wh: energyWh({ input: input + cacheWrite, output, cached: cacheRead }),
  };
}

// Allocate a call's estimated energy uniformly across its occupied intervals.
// No projected value is extrapolated past the end of a forecast.
export function callGrams(
  wh: number,
  start: number,
  end: number,
  forecast?: { start: number; ci: number[] },
) {
  if (!forecast || start < forecast.start || end < start) {
    return;
  }
  const stop = Math.max(end, start + 1);
  let grams = 0;
  for (let t = start; t < stop; ) {
    const offset = Math.floor((t - forecast.start) / (SLOT * 1000));
    const intensity = forecast.ci[offset];
    if (!Number.isFinite(intensity)) {
      return;
    }
    const next = Math.min(stop, forecast.start + (offset + 1) * SLOT * 1000);
    grams += (((wh * (next - t)) / (stop - start)) * intensity) / 1000;
    t = next;
  }
  return grams;
}
