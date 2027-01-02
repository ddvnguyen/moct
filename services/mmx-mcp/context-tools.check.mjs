// Run: node --test context-tools.check.mjs (part of npm test). Context summary
// writes go through the mag_ agent token only; reads use the owner PAT.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const calls = [];
let reply = (req) => ({
  status: 200,
  body: [{ issue_id: "i1", total_comments: 8, new_comments: 2, new_chars: 12000 }],
});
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
  if (r.status === 204) {
    res.writeHead(204).end();
    return;
  }
  res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.MULTICA_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.MULTICA_TOKEN = "mul_owner_pat";
process.env.MULTICA_WORKSPACE_ID = "ws-1";
process.env.MULTICA_AGENT_TOKEN = "mag_agent_token";

const c = await import("./context-tools.mjs");
const tool = (n) => c.CONTEXT_TOOLS.find((t) => t.def.name === n);

test("context writes use only the mag_ agent token", async () => {
  calls.length = 0;
  reply = () => ({ status: 200, body: { id: "s1", scope_type: "issue", scope_id: "i1" } });
  await tool("context_summary_put").run({
    scope_id: "i1",
    summary_md: "md",
    watermark_at: "2026-01-01T00:00:00Z",
    model: "m",
  });
  reply = () => ({ status: 204 });
  const del = await tool("context_summary_delete").run({ scope_id: "i1" });
  assert.deepEqual(del, { ok: true });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.auth, "Bearer mag_agent_token");
    assert.equal(call.ws, "ws-1");
  }
  assert.equal(calls[1].method, "DELETE");
});

test("context reads use the owner PAT", async () => {
  calls.length = 0;
  reply = () => ({ status: 200, body: [] });
  const empty = await tool("context_summary_candidates").run({});
  assert.equal(calls[0].auth, "Bearer mul_owner_pat");
  assert.deepEqual(empty, { candidates: [], total: 0 });

  reply = () => ({
    status: 200,
    body: [{ issue_id: "i1", total_comments: 8, new_comments: 2, new_chars: 12000 }],
  });
  const nonEmpty = await tool("context_summary_candidates").run({});
  assert.deepEqual(nonEmpty, {
    candidates: [{ issue_id: "i1", total_comments: 8, new_comments: 2, new_chars: 12000 }],
    total: 1,
  });
});

test.after(() => fake.close());

test("context tools include the four digest tools", () => {
  assert.deepEqual(c.CONTEXT_TOOLS.map((t) => t.def.name).sort(), [
    "context_summary_candidates",
    "context_summary_delete",
    "context_summary_get",
    "context_summary_put",
  ]);
});
