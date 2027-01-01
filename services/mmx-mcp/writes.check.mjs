// Run: npm test (node --test; named .check so the repo vitest run skips it). write tools send the mag_ agent token, never the owner token.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const calls = [];
let reply = () => ({ status: 200, body: { id: "x", identifier: "M-1" } });
const fake = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  calls.push({
    method: req.method,
    url: req.url,
    auth: req.headers.authorization,
    ws: req.headers["x-workspace-id"],
    idem: req.headers["idempotency-key"],
    body: raw ? JSON.parse(raw) : undefined,
  });
  const r = reply();
  res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.MULTICA_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.MULTICA_TOKEN = "mul_owner_pat";
process.env.MULTICA_WORKSPACE_ID = "ws-1";
process.env.MULTICA_AGENT_TOKEN = "mag_agent_token";
const w = await import("./writes.mjs");
const tool = (n) => w.WRITE_TOOLS.find((t) => t.def.name === n);

test("every write uses the agent token and workspace, never the owner PAT", async () => {
  calls.length = 0;
  await tool("add_comment").run({
    issue: "M-9",
    content: "hi",
    parent_comment_id: "p1",
    idempotency_key: "k",
  });
  await tool("create_issue").run({ title: "t", assignee_id: "a", assignee_type: "agent" });
  await tool("update_issue").run({ issue: "M-9", status: "in_review", assignee_id: "" });
  await tool("create_doc").run({ title: "d" });
  await tool("edit_doc").run({ doc_id: "d1", edits: [{ old_text: "a", new_text: "b" }] });
  assert.equal(calls.length, 5);
  for (const c of calls) {
    assert.equal(c.auth, "Bearer mag_agent_token");
    assert.equal(c.ws, "ws-1");
  }
  assert.deepEqual(calls[0].body, { content: "hi", parent_id: "p1" });
  assert.equal(calls[0].idem, "k");
  assert.equal(calls[0].url, "/api/issues/M-9/comments");
  assert.deepEqual(calls[2].body, { status: "in_review", assignee_id: null, assignee_type: null });
  assert.equal(calls[4].url, "/api/docs/d1/edits");
});

test("a rejected agent token fails with a clear error and sends no second request", async () => {
  calls.length = 0;
  reply = () => ({ status: 401, body: { error: "invalid token" } });
  await assert.rejects(
    tool("add_comment").run({ issue: "M-9", content: "hi" }),
    /agent token is invalid, expired or revoked.*owner token is not used as a fallback/,
  );
  assert.equal(calls.length, 1);
  reply = () => ({ status: 200, body: {} });
});

test("write tools are exactly the five gateway writes and none is read-only", () => {
  assert.deepEqual(w.WRITE_TOOLS.map((t) => t.def.name).sort(), [
    "add_comment",
    "create_doc",
    "create_issue",
    "edit_doc",
    "update_issue",
  ]);
  for (const t of w.WRITE_TOOLS) assert.equal(t.def.annotations.readOnlyHint, false);
});

test("identity check refuses missing, non-mag_ and owner tokens", async () => {
  assert.equal(w.writeIdentityProblem(), "");
  const { execFileSync } = await import("node:child_process");
  const probe = (agent) =>
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const w=await import("./writes.mjs");try{await w.WRITE_TOOLS[2].run({issue:"M-1",content:"x"})}catch(e){console.log(e.message)}`,
      ],
      {
        cwd: import.meta.dirname,
        env: {
          PATH: process.env.PATH,
          MULTICA_URL: process.env.MULTICA_URL,
          MULTICA_TOKEN: "mul_owner_pat",
          MULTICA_WORKSPACE_ID: "ws-1",
          MULTICA_AGENT_TOKEN: agent,
        },
      },
    ).toString();
  calls.length = 0;
  assert.match(probe(""), /no mag_ agent token is configured/);
  assert.match(probe("mul_owner_pat"), /is not a mag_ agent token/);
  assert.equal(calls.length, 0); // nothing was sent with any token
});

test.after(() => fake.close());
