// Explicit, operator-run sampling for an OpenAI-compatible endpoint. Each
// sample is a model request and may incur charges. Never forward chat history.
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { StateStore, latencyKey } from "../../src/agents/greenclaw/storage.ts";
import { resolveStateDir } from "../../src/config/paths.ts";

const { values: v } = parseArgs({
  options: {
    provider: { type: "string" },
    model: { type: "string" },
    base: { type: "string" },
    forecast: { type: "string" },
    count: { type: "string", default: "1" },
    interval: { type: "string", default: "900" },
  },
});
if (!v.provider || !v.model || !v.base || !v.forecast) {
  throw new Error("Supply --provider --model --base --forecast");
}
const base = new URL(v.base);
if (
  base.username ||
  base.password ||
  base.search ||
  base.hash ||
  !(
    base.protocol === "https:" ||
    (base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))
  )
) {
  throw new Error("Use HTTPS or a local HTTP endpoint");
}
const count = Number(v.count),
  interval = Number(v.interval);
if (
  !Number.isSafeInteger(count) ||
  count < 1 ||
  !Number.isSafeInteger(interval) ||
  interval < 60 ||
  interval > 86400
) {
  throw new Error("Use positive sample count and 60–86400 seconds between samples");
}
const store = new StateStore(join(resolveStateDir(), "greenclaw"), "probe");
const key = latencyKey(v.provider + "/" + v.model, v.base, v.forecast);
const token = process.env.GREENCLAW_PROBE_KEY;
for (let i = 0; i < count; i++) {
  if (i) {
    await wait(interval * 1000);
  }
  const start = Date.now();
  const response = await fetch(v.base.replace(/\/+$/, "") + "/chat/completions", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    body: JSON.stringify({
      model: v.model,
      messages: [{ role: "user", content: "Reply OK." }],
      stream: true,
      max_tokens: 8,
    }),
  });
  if (!response.ok || !response.body) {
    throw new Error("Probe HTTP " + response.status);
  }
  let pending = "",
    ms;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (!ms) {
      const part = await reader.read();
      if (part.done) {
        throw new Error("No streamed completion");
      }
      pending += part.value;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:") || line.includes("[DONE]")) {
          continue;
        }
        const delta = JSON.parse(line.slice(5)).choices?.[0]?.delta;
        if (delta?.content) {
          ms = Math.max(1, Date.now() - start);
          break;
        }
      }
    }
  } finally {
    await reader.cancel();
  }
  const sample = { at: new Date().toISOString(), ms };
  await store.record(key, sample);
  console.log(JSON.stringify(sample));
}
