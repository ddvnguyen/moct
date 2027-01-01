// Run: node --test rsi-tools.check.mjs (part of npm test).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const calls = [];
let reply = (req) => ({ status: 200, body: { total_runs: 1 } });
const fake = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  calls.push({
    method: req.method,
    url: req.url,
    auth: req.headers.authorization,
    ws: req.headers["x-workspace-id"],
    body: raw ? JSON.parse(raw) : undefined,
  });
  const r = reply(req);
  res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.MULTICA_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.MULTICA_TOKEN = "mul_owner_pat";
process.env.MULTICA_WORKSPACE_ID = "ws-1";

const c = await import("./rsi-tools.mjs");
const tool = (n) => c.RSI_TOOLS.find((t) => t.def.name === n);

test("rsi tools are read-only", () => {
  for (const t of c.RSI_TOOLS) {
    assert.equal(t.def.annotations.readOnlyHint, true);
  }
});

test("rsi_scorecard calls rsi-rollup with query params", async () => {
  calls.length = 0;
  reply = () => ({ status: 200, body: { total_runs: 5, view: "summary" } });
  const out = await tool("rsi_scorecard").run({
    since: "2026-01-01T00:00:00Z",
    until: "2026-01-02T00:00:00Z",
    view: "cells",
  });
  assert.equal(out.total_runs, 5);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.match(calls[0].url, /\/api\/workspaces\/ws-1\/metrics\/rsi-rollup/);
  assert.match(calls[0].url, /since=/);
  assert.match(calls[0].url, /view=cells/);
  assert.equal(calls[0].auth, "Bearer mul_owner_pat");
});

test("run_scores calls run-scores with filters", async () => {
  calls.length = 0;
  reply = () => ({ status: 200, body: { run_scores: [], count: 0 } });
  const out = await tool("run_scores").run({
    limit: 10,
    role: "engineer",
    complexity: "C1",
    summary_only: false,
  });
  assert.equal(out.count, 0);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/workspaces\/ws-1\/metrics\/run-scores/);
  assert.match(calls[0].url, /limit=10/);
  assert.match(calls[0].url, /role=engineer/);
  assert.match(calls[0].url, /complexity=C1/);
  assert.match(calls[0].url, /summary_only=false/);
});

test("rsi tools list", () => {
  assert.deepEqual(c.RSI_TOOLS.map((t) => t.def.name).sort(), ["rsi_scorecard", "run_scores"]);
});

test.after(() => fake.close());
