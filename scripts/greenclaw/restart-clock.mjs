// Test process only. Move the clock past a slot after the first model response,
// then simulate process loss inside the subsequent scheduling wait.
import { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers/promises";

const marker = process.env.GREENCLAW_TEST_MARKER;
if (marker) {
  const realNow = Date.now;
  const resume = process.argv.includes("--greenclaw-resume");
  Date.now = () => realNow() + (resume ? 1801000 : existsSync(marker) ? 901000 : 0);
  const sleep = timers.setTimeout;
  timers.setTimeout = (ms, ...rest) => {
    if (!resume && ms > 890000 && ms <= 900000 && existsSync(marker)) {
      process.exit(77);
    }
    return sleep(ms, ...rest);
  };
  syncBuiltinESMExports();
}
