import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, getConfig } from "./config.mjs";

test("loadConfig missing file -> empty", () => {
  const p = path.join(os.tmpdir(), "nope-" + Date.now() + ".json");
  const cfg = loadConfig(p);
  assert.deepEqual(cfg, { mcpServers: {} });
});

test("loadConfig expands env vars", () => {
  process.env.TEST_KEY = "secret123";
  const p = path.join(os.tmpdir(), "cfg-" + Date.now() + ".json");
  fs.writeFileSync(p, JSON.stringify({ mcpServers: { stitch: { transport: "streamable-http", url: "https://x", headers: { "X-Goog-Api-Key": "${TEST_KEY}" } } } }));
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
