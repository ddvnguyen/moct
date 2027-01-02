// Run: node --test basalt.check.mjs (part of npm test). Basalt read-only health.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const fake = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        model: "qwen4-35b-a3b",
        loaded: true,
        loading: false,
        max_context: 122880,
      }),
    );
    return;
  }
  if (req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "qwen4-35b-a3b" }] }));
    return;
  }
  res.writeHead(404).end();
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.BASALT_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.BASALT_TIMEOUT_MS = "2000";

const c = await import("./basalt.mjs");
const tool = (n) => c.BASALT_TOOLS.find((t) => t.def.name === n);

test("basalt tool is registered and no-arg", () => {
  assert.ok(tool("basalt_health"));
  assert.deepEqual(tool("basalt_health").def.inputSchema, {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  });
  assert.equal(tool("basalt_health").def.annotations.readOnlyHint, true);
});

test("basalt_health returns health + models", async () => {
  const r = await tool("basalt_health").run({});
  assert.equal(r.ok, true);
  assert.equal(r.summary.status, "ok");
  assert.equal(r.summary.model, "qwen4-35b-a3b");
  assert.deepEqual(r.summary.models, ["qwen4-35b-a3b"]);
  assert.equal(r.summary.version, null);
});

test("basalt_health reports ok:false for a 200 non-health (HTML) response", async () => {
  const fake2 = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><body>not a health endpoint</body></html>");
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => fake2.listen(0, "127.0.0.1", r));
  process.env.BASALT_URL = `http://127.0.0.1:${fake2.address().port}`;
  const r = await c.basaltHealth();
  assert.equal(r.ok, false);
  assert.equal(r.summary.status, null);
  await new Promise((r) => fake2.close(r));
  // restore primary fake for any later tests
  process.env.BASALT_URL = `http://127.0.0.1:${fake.address().port}`;
});

test.after(() => fake.close());
