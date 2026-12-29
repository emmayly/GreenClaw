// Convert wide, numeric EnsembleCI CSV exports to a single causal snapshot.
// Timestamp columns without offsets are interpreted as UTC.
import { createReadStream } from "node:fs";
import { writeFile, rename } from "node:fs/promises";
import { createInterface } from "node:readline";

const [csv, id, destination, asOf = new Date().toISOString()] = process.argv.slice(2);
const now = Date.parse(asOf);
if (!destination || !Number.isFinite(now)) {
  throw new Error("Usage: node scripts/greenclaw/forecast.mjs CSV GRID OUTPUT [AS_OF_UTC]");
}
let headers, latest;
for await (const line of createInterface({ input: createReadStream(csv) })) {
  if (!line.trim()) {
    continue;
  }
  const cells = line.split(",");
  if (!headers) {
    headers = cells;
    if (headers[0] !== "forecast_start") {
      throw new Error("Expected forecast_start column");
    }
    continue;
  }
  const stamp = cells[0].replace(" ", "T");
  const time = Date.parse(/(Z|[+-]\d\d:\d\d)$/.test(stamp) ? stamp : stamp + "Z");
  if (!Number.isFinite(time)) {
    throw new Error("Invalid forecast timestamp");
  }
  if (time <= now && (!latest || time > latest.time)) {
    latest = { time, cells };
  }
}
if (!latest) {
  throw new Error("No forecast available at requested time");
}
const ci = [];
for (let i = 0; ; i++) {
  const field = headers.indexOf("predicted_t+" + i);
  if (field < 0 || !latest.cells[field]?.trim()) {
    break;
  }
  const n = Number(latest.cells[field]);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error("Invalid prediction");
  }
  ci.push(n);
}
if (now - latest.time >= ci.length * 900000) {
  throw new Error("No current forecast coverage");
}
const snapshot = { id, start: new Date(latest.time).toISOString(), ci };
const temp = destination + "." + process.pid + ".tmp";
await writeFile(temp, JSON.stringify(snapshot) + "\n", { flag: "wx" });
await rename(temp, destination);
