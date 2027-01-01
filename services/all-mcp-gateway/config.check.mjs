import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, getConfig, getMissingSecrets } from "./config.mjs";

test("loadConfig missing file -> empty", () => {
  const p = path.join(os.tmpdir(), "nope-" + Date.now() + ".json");
  const cfg = loadConfig(p);
  assert.deepEqual(cfg, { mcpServers: {} });
});

test("loadConfig expands env vars", () => {
  process.env.TEST_KEY = "secret123";
  const p = path.join(os.tmpdir(), "cfg-" + Date.now() + ".json");
  fs.writeFileSync(
    p,
    JSON.stringify({
      mcpServers: {
        stitch: {
          transport: "streamable-http",
          url: "https://x",
          headers: { "X-Goog-Api-Key": "${TEST_KEY}" },
        },
      },
    }),
  );
  const cfg = loadConfig(p);
  assert.equal(cfg.mcpServers.stitch.headers["X-Goog-Api-Key"], "secret123");
  fs.unlinkSync(p);
});

test("loadConfig invalid json throws", () => {
  const p = path.join(os.tmpdir(), "bad-" + Date.now() + ".json");
  fs.writeFileSync(p, "{ not json");
  assert.throws(() => loadConfig(p));
  fs.unlinkSync(p);
});

test("loadConfig reports unset or empty secret references per namespace", () => {
  delete process.env.UNSET_STITCH_TEST_KEY;
  process.env.EMPTY_TEST_TOKEN = "";
  process.env.SET_TEST_TOKEN = "ok";
  const p = path.join(os.tmpdir(), "missing-" + Date.now() + ".json");
  fs.writeFileSync(
    p,
    JSON.stringify({
      mcpServers: {
        stitch: {
          transport: "streamable-http",
          url: "https://x",
          headers: { "X-Goog-Api-Key": "${UNSET_STITCH_TEST_KEY}" },
        },
        mmx: {
          transport: "streamable-http",
          url: "http://127.0.0.1:8794/mcp",
          headers: { Authorization: "Bearer ${EMPTY_TEST_TOKEN}" },
        },
        github: {
          transport: "streamable-http",
          url: "http://127.0.0.1:8795/mcp",
          headers: { Authorization: "Bearer ${SET_TEST_TOKEN}" },
        },
        searxng: { transport: "streamable-http", url: "http://127.0.0.1:3002/mcp" },
      },
    }),
  );
  loadConfig(p);
  assert.deepEqual(getMissingSecrets(), {
    stitch: ["UNSET_STITCH_TEST_KEY"],
    mmx: ["EMPTY_TEST_TOKEN"],
  });
  assert.equal(getConfig().mcpServers.github.headers.Authorization, "Bearer ok");
  fs.unlinkSync(p);
});
