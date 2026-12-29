import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Estimate, Progress } from "./estimator.js";
import type { Sample } from "./signals.js";

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function latencyKey(endpoint: string, baseUrl: string | undefined, forecast: string) {
  return digest([endpoint, baseUrl?.replace(/\/+$/, ""), forecast]);
}

export type Snapshot = {
  version: 1;
  task: string;
  endpoint: string;
  leaf?: string;
  wake: number;
  prior: Estimate;
  active: number;
  progress?: Progress;
  tools: number;
  calls: number;
  input: number;
  output: number;
  cached: number;
  lastCall?: number;
  lastGrid?: string;
  totalGrams: number;
  incomplete: boolean;
};

const day = 86400000;
export class StateStore {
  constructor(
    private root: string,
    private session: string,
  ) {}
  private async folder() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
  }
  private checkpoint() {
    return join(this.root, digest(this.session) + ".wait.json");
  }
  async save(snapshot: Snapshot) {
    await this.folder();
    const path = this.checkpoint(),
      tmp = path + "." + randomUUID();
    try {
      await writeFile(tmp, JSON.stringify(snapshot), { flag: "wx", mode: 0o600 });
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  async read(task: string, endpoint: string) {
    const state = JSON.parse(await readFile(this.checkpoint(), "utf8")) as Snapshot;
    if (
      state.version !== 1 ||
      state.task !== task ||
      state.endpoint !== endpoint ||
      !Number.isFinite(state.wake) ||
      !(state.prior?.seconds > 0) ||
      !Number.isInteger(state.calls) ||
      state.calls < 0 ||
      (state.calls > 0 && !state.leaf)
    ) {
      throw new Error("GreenClaw checkpoint does not match this task and model");
    }
    return state;
  }
  async clear() {
    await rm(this.checkpoint(), { force: true });
  }

  // Use daily partitions so independent sessions can append without a read/write race.
  private bucket(key: string, index: number) {
    return join(this.root, digest(key) + "-" + index + ".jsonl");
  }
  async record(key: string, sample: Sample) {
    await this.folder();
    const index = Math.floor(Date.parse(sample.at) / day);
    await appendFile(this.bucket(key, index), JSON.stringify(sample) + "\n", { mode: 0o600 });
    await rm(this.bucket(key, index - 8), { force: true });
  }
  async history(key: string, now: number) {
    const rows: Sample[] = [];
    for (let i = Math.floor(now / day) - 7; i <= Math.floor(now / day); i++) {
      const content = await readFile(this.bucket(key, i), "utf8").catch(
        (e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") {
            throw e;
          }
          return "";
        },
      );
      for (const line of content.split("\n")) {
        if (!line) {
          continue;
        }
        try {
          const sample = JSON.parse(line) as Sample;
          const time = Date.parse(sample.at);
          if (time >= now - 7 * day && time <= now && Number.isFinite(sample.ms) && sample.ms > 0) {
            rows.push(sample);
          }
        } catch {
          /* Ignore a torn final append. */
        }
      }
    }
    return rows.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
}
