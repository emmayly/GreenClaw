// Real OpenClaw CLI, embedded Pi agent and read tool. Only inference is stubbed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const home = await mkdtemp(join(tmpdir(), "greenclaw-smoke-"));
const workspace = join(home, "workspace");
const config = join(home, "openclaw.json");
const grid = join(home, "grid.json");
const requests = [];
const restart = process.argv.includes("--restart");
const marker = join(home, "first-response");
const hook = new URL("./restart-clock.mjs", import.meta.url).href;
const server = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) {
    body += part;
  }
  const request = JSON.parse(body);
  if (request.max_tokens === 8 && request.messages?.[0]?.content === "Reply OK.") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
    return;
  }
  requests.push(request);
  const first = requests.length === 1;
  const delta = first
    ? {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: "proof.txt" }) },
          },
        ],
      }
    : { role: "assistant", content: "GREENCLAW_OK" };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta, finish_reason, usage) =>
    res.write(
      "data: " +
        JSON.stringify({
          id: "completion-" + requests.length,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "fixture",
          choices: [{ index: 0, delta, finish_reason }],
          usage,
        }) +
        "\n\n",
    );
  if (first && restart) {
    await writeFile(marker, "ready");
  }
  chunk(delta, null);
  chunk({}, first ? "tool_calls" : "stop", {
    prompt_tokens: 200,
    completion_tokens: restart && first ? 19000 : 10,
    total_tokens: restart && first ? 19200 : 210,
  });
  res.end("data: [DONE]\n\n");
});
try {
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  await mkdir(workspace);
  await writeFile(join(workspace, "proof.txt"), "proof-of-tool-execution");
  await writeFile(
    grid,
    JSON.stringify({
      id: "example",
      start: new Date().toISOString(),
      ci: restart ? [5, 450, 10, 200, 300, 400] : [20, 100, 200, 300],
    }),
  );
  await writeFile(
    config,
    JSON.stringify({
      agents: {
        defaults: { workspace, skipBootstrap: true, model: { primary: "fixture/fixture" } },
      },
      models: {
        providers: {
          fixture: {
            baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
            api: "openai-completions",
            apiKey: "local-fixture",
            models: [{ id: "fixture", name: "fixture", contextWindow: 64000, maxTokens: 4096 }],
          },
        },
      },
      plugins: { enabled: false },
      tools: { allow: ["read"] },
      logging: { level: "info", file: join(home, "run.log") },
    }),
  );
  const probe = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      "scripts/greenclaw/probe.mjs",
      "--provider",
      "fixture",
      "--model",
      "fixture",
      "--forecast",
      grid,
      "--base",
      "http://127.0.0.1:" + server.address().port + "/v1",
    ],
    { env: { PATH: process.env.PATH, HOME: home, OPENCLAW_STATE_DIR: join(home, "probe-state") } },
  );
  assert.ok(JSON.parse(probe.stdout).ms > 0);
  const args = [
    "openclaw.mjs",
    "agent",
    "--local",
    "--timeout",
    "7200",
    "--session-id",
    "greenclaw-smoke",
    "--message",
    "Read proof.txt",
    "--greenclaw-deadline",
    new Date(Date.now() + 7200000).toISOString(),
    "--greenclaw-forecast",
    grid,
    "--greenclaw-seconds",
    "300",
    "--json",
  ];
  const run = () =>
    promisify(execFile)(process.execPath, args, {
      timeout: 300000,
      env: {
        PATH: process.env.PATH,
        ...(restart ? { NODE_OPTIONS: "--import=" + hook, GREENCLAW_TEST_MARKER: marker } : {}),
        HOME: home,
        OPENCLAW_HOME: home,
        OPENCLAW_STATE_DIR: join(home, "state"),
        OPENCLAW_CONFIG_PATH: config,
      },
    });
  if (restart) {
    await assert.rejects(run(), (err) => {
      assert.equal(err.code, 77, err.stderr?.slice(0, 900));
      return true;
    });
    assert.equal(requests.length, 1);
    await writeFile(join(workspace, "proof.txt"), "TOOL_REPLAYED");
    args.push("--greenclaw-resume");
  }
  const { stdout, stderr } = await run();
  const output = stdout + stderr;
  if (restart) {
    assert.match(output, /GreenClaw restored/);
    assert.ok(!JSON.stringify(requests).includes("TOOL_REPLAYED"));
  }
  assert.match(output, /GREENCLAW_OK/);
  assert.equal(requests.length, 2);
  assert.ok(
    requests[1].messages.some(
      (m) => m.role === "tool" && JSON.stringify(m).includes("proof-of-tool-execution"),
    ),
  );
  const log = output;
  assert.match(log, /GreenClaw plan/);
  assert.match(log, /GreenClaw usage.*"calls":2,"tools":1/);
  console.log("Passed: CLI → planner → inference → read tool → inference → final reply");
} finally {
  server.close();
  await rm(home, { recursive: true, force: true });
}
