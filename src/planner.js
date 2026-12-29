// All times are relative seconds. Each intensity sample covers one slot.
export const SLOT = 900;

function nonnegative(n, field) {
  if (!Number.isFinite(n) || n < 0) throw new RangeError(field);
  return n;
}

// Equation 4. Input excludes cache hits, as in OpenClaw's normalized usage.
export function energyWh({ input = 0, output = 0, cached = 0 }) {
  return (
    0.00178 * nonnegative(input, "input") +
    0.01067 * nonnegative(output, "output") +
    0.000178 * nonnegative(cached, "cached")
  );
}

function cheaper(a, b) {
  return !a || (b && b.grams < a.grams) ? b : a;
}

// Sections 6.4–7.2. Segment energy is spread uniformly across its reservation.
// A sliding minimum extends the recurrence to finite cache lifetimes.
export function plan({
  regions,
  seconds,
  deadline,
  buffer = SLOT,
  retention = 86400,
  usage,
  current,
  cacheAge = 0,
  cachedTokens = usage.cached ?? 0,
}) {
  nonnegative(deadline, "deadline");
  nonnegative(buffer, "buffer");
  nonnegative(retention, "retention");
  nonnegative(cacheAge, "cacheAge");
  nonnegative(cachedTokens, "cachedTokens");
  if (
    !nonnegative(seconds, "seconds") ||
    !regions.length ||
    new Set(regions.map((r) => r.id)).size !== regions.length
  )
    throw new RangeError("work or regions");
  const count = Math.ceil(seconds / SLOT);
  const horizon = Math.max(0, Math.floor((deadline - buffer) / SLOT));
  const wh = energyWh(usage);
  const grids = regions.map(({ id, ci, score = 1 }) => {
    if (
      !id ||
      !(score > 0 && score <= 1 && Number.isFinite(score)) ||
      !Array.isArray(ci) ||
      !ci.length
    )
      throw new RangeError("invalid region");
    const prefix = [0];
    for (const value of ci)
      prefix.push(prefix.at(-1) + nonnegative(value, "intensity"));
    return {
      id,
      ci,
      prefix,
      width: Math.ceil(1 / score),
      duration: seconds / score,
    };
  });
  const limit = Math.min(horizon, Math.max(...grids.map((g) => g.ci.length)));
  const rebuild = (grid, t) =>
    (cachedTokens * (0.00178 - 0.000178) * grid.ci[t]) / 1000;

  function immediate() {
    const fastest = Math.min(...grids.map((g) => g.duration));
    const cutoff = fastest <= deadline ? deadline : fastest * 1.05;
    const options = grids
      .filter((g) => g.duration <= cutoff)
      .map((g) => ({
        region: g.id,
        start: 0,
        end: g.duration,
        grams:
          (wh * g.ci[0]) / 1000 +
          (current && (current !== g.id || cacheAge > retention)
            ? rebuild(g, 0)
            : 0),
      }));
    const first = options.reduce(cheaper);
    return { mode: "best-effort", grams: first.grams, placements: [first] };
  }
  if (count * Math.min(...grids.map((g) => g.width)) > limit)
    return immediate();

  let previous;
  let best;
  for (let k = 0; k < count; k++) {
    const layer = grids.map(() => []);
    const queues = grids.map(() => ({ items: [], head: 0 }));
    let global;
    best = undefined;
    const segmentWh = (wh * Math.min(SLOT, seconds - k * SLOT)) / seconds;
    for (let t = 0; t < limit; t++) {
      // Collect all newly eligible predecessors before evaluating destinations.
      if (k)
        for (const [i, g] of grids.entries()) {
          const node = previous[i][t - g.width];
          if (!node) continue;
          global = cheaper(global, node);
          const q = queues[i];
          while (q.items.length > q.head && q.items.at(-1).grams > node.grams)
            q.items.pop();
          q.items.push(node);
        }
      if (k && !global) continue;
      for (const [i, g] of grids.entries()) {
        const end = t + g.width;
        if (end > limit || end > g.ci.length) continue;
        const cost =
          (segmentWh * (g.prefix[end] - g.prefix[t])) / g.width / 1000;
        let parent;
        let penalty = 0;
        if (k) {
          const q = queues[i];
          while (
            q.items[q.head] &&
            (t - q.items[q.head].end) * SLOT > retention
          )
            q.head++;
          const warm = q.items[q.head];
          // A warm global minimum dominates its own paid transition.
          if (warm && warm.grams <= global.grams + rebuild(g, t)) parent = warm;
          else {
            parent = global;
            penalty = rebuild(g, t);
          }
        } else if (
          current &&
          (current !== g.id || cacheAge + t * SLOT > retention)
        ) {
          penalty = rebuild(g, t);
        }
        const node = {
          region: g.id,
          start: t,
          end,
          parent,
          grams: (parent?.grams ?? 0) + cost + penalty,
        };
        layer[i][t] = node;
        best = cheaper(best, node);
      }
    }
    if (!best) return immediate();
    previous = layer;
  }
  const placements = [];
  for (let n = best; n; n = n.parent) {
    placements.push({
      region: n.region,
      start: n.start * SLOT,
      end: n.end * SLOT,
      grams: n.grams - (n.parent?.grams ?? 0),
    });
  }
  return {
    mode: "scheduled",
    grams: best.grams,
    placements: placements.reverse(),
  };
}
