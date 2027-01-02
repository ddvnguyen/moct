// Run: npm test. Thread tools resolve the thread, then use only the mag_ agent token.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const calls = [];
let reply = (req) => {
  if (req.url.startsWith("/api/workspaces/ws-1/mmx/threads/resolve")) {
    const pid = new URL(req.url, "http://x").searchParams.get("project_id") || "";
    return {
      status: 200,
      body: {
        id: `t-${pid || "ws"}`,
        issue_id: `i-${pid || "ws"}`,
        project_id: pid || undefined,
        allowed_agent_ids: [],
      },
    };
  }
  if (req.url === "/api/projects")
    return {
      status: 200,
      body: { projects: [{ id: "11111111-1111-1111-1111-111111111111", title: "P1" }] },
    };
  if (req.method === "GET")
    return {
      status: 200,
      body: [
        {
          id: "c2",
          author_type: "agent",
          author_id: "a",
          content: "x".repeat(300),
          created_at: "2026-12-23T10:02:00Z",
        },
        {
          id: "c1",
          author_type: "member",
          author_id: "m",
          content: "hi",
          created_at: "2026-12-23T10:01:00Z",
        },
      ],
    };
  return { status: 201, body: { id: "new", author_type: "agent" } };
};
const fake = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  calls.push({
    method: req.method,
    url: req.url,
    auth: req.headers.authorization,
    body: raw ? JSON.parse(raw) : undefined,
  });
  const r = reply(req);
  res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.MULTICA_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.MULTICA_TOKEN = "mul_owner_pat";
process.env.MULTICA_WORKSPACE_ID = "ws-1";
process.env.MULTICA_AGENT_TOKEN = "mag_agent_token";
const t = await import("./threads.mjs");
const tool = (n) => t.THREAD_TOOLS.find((x) => x.def.name === n);
const PID = "11111111-1111-1111-1111-111111111111";

test("list, read and post all use the agent token only", async () => {
  calls.length = 0;
  const l = await tool("thread_list").run({ include_projects: true });
  assert.equal(l.threads.length, 2);
  assert.equal(l.threads[1].project_title, "P1");
  const r = await tool("thread_read").run({ limit: 1, max_chars: 100 });
  assert.equal(r.total, 2);
  assert.equal(r.comments.length, 1);
  assert.equal(r.comments[0].id, "c2"); // newest, oldest-first order
  assert.match(r.comments[0].content, /\[\+200 chars\]$/);
  await tool("thread_post").run({
    project_id: PID,
    content: "hello",
    parent_comment_id: "p",
    idempotency_key: "k",
  });
  for (const c of calls) assert.equal(c.auth, "Bearer mag_agent_token");
  const post = calls.at(-1);
  assert.equal(post.url, `/api/issues/i-${PID}/comments`);
  assert.deepEqual(post.body, { content: "hello", parent_id: "p" });
});

test("a bad project id is refused before any request; 404 explains the flag", async () => {
  calls.length = 0;
  await assert.rejects(tool("thread_read").run({ project_id: "not-a-uuid" }), /project UUID/);
  assert.equal(calls.length, 0);
  const prev = reply;
  reply = () => ({ status: 404, body: { error: "not found" } });
  await assert.rejects(tool("thread_post").run({ content: "x" }), /mmx_threads/);
  assert.equal(calls.length, 1); // resolve only, nothing posted
  reply = prev;
});

test("a rejected agent token never falls back to the owner token", async () => {
  calls.length = 0;
  reply = () => ({ status: 401, body: { error: "bad" } });
  await assert.rejects(
    tool("thread_post").run({ content: "x" }),
    /owner token is not used as a fallback/,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].auth, "Bearer mag_agent_token");
});

test.after(() => fake.close());
