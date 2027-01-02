// Run: npm test. Run-control tools (M-1145): writes use the mag_ agent token
// only (never the owner PAT), reads use the owner PAT, cancel_agent_tasks is a
// preview unless confirm:true, and every result carries workspace + actor.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const WS = [
  { id: "ws-1", slug: "moct", name: "MOCT", issue_prefix: "M" },
  { id: "ws-2", slug: "hydra", name: "HydraInfer", issue_prefix: "H" },
  { id: "ws-3", slug: "insights", name: "Insights", issue_prefix: "I" },
];
const AGENT = "11111111-1111-1111-1111-111111111111";
const OTHER_AGENT = "22222222-2222-2222-2222-222222222222";
const T1 = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"; // running
const T2 = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"; // queued
const T3 = "cccccccc-cccc-cccc-cccc-cccccccccccc"; // completed (terminal)
const T4 = "dddddddd-dddd-dddd-dddd-dddddddddddd"; // other agent's running run
const SNAPSHOT = [
  {
    id: T1,
    agent_id: AGENT,
    status: "running",
    kind: "issue",
    issue_identifier: "M-1",
    issue_title: "First",
    created_at: "2026-12-24T10:00:00Z",
    started_at: "2026-12-24T10:00:05Z",
  },
  {
    id: T2,
    agent_id: AGENT,
    status: "queued",
    kind: "issue",
    issue_identifier: "M-2",
    issue_title: "Second",
    created_at: "2026-12-24T10:01:00Z",
  },
  {
    id: T3,
    agent_id: AGENT,
    status: "completed",
    kind: "issue",
    issue_identifier: "M-3",
    issue_title: "Old",
    created_at: "2026-12-24T09:00:00Z",
  },
  {
    id: T4,
    agent_id: OTHER_AGENT,
    status: "running",
    kind: "autopilot",
    issue_identifier: "M-4",
    created_at: "2026-12-24T10:02:00Z",
  },
];
const MESSAGES = [
  { seq: 1, type: "text", content: "x".repeat(300), created_at: "2026-12-24T10:00:06Z" },
  {
    seq: 2,
    type: "tool_use",
    tool: "bash",
    input: { cmd: "ls" },
    created_at: "2026-12-24T10:00:07Z",
  },
  { seq: 3, type: "text", content: "done", created_at: "2026-12-24T10:00:08Z" },
];

const calls = [];
let mode = { legacyTaskGet: false };
const fake = http.createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : undefined;
  calls.push({
    method: req.method,
    url: req.url,
    auth: req.headers.authorization,
    ws: req.headers["x-workspace-id"],
    body,
  });
  const send = (status, payload, type = "application/json") =>
    res
      .writeHead(status, { "content-type": type })
      .end(type === "application/json" ? JSON.stringify(payload) : payload);
  if (req.url === "/api/workspaces") return send(200, WS);
  if (req.url === "/api/agent-task-snapshot") return send(200, SNAPSHOT);
  if (req.method === "GET" && /^\/api\/tasks\/[^/]+$/.test(req.url)) {
    if (mode.legacyTaskGet) return send(404, "404 page not found\n", "text/plain");
    const id = req.url.split("/").pop();
    if (id === T1)
      return send(200, {
        id: T1,
        status: "running",
        kind: "issue",
        agent_id: AGENT,
        issue_identifier: "M-1",
        issue_title: "First",
        attempt: 1,
        max_attempts: 2,
        result: { text: "y".repeat(3000) },
      });
    return send(404, { error: "task not found" });
  }
  if (req.method === "GET" && /^\/api\/tasks\/[^/]+\/messages/.test(req.url)) {
    const since = Number(new URL(req.url, "http://x").searchParams.get("since") || 0);
    return send(
      200,
      MESSAGES.filter((m) => m.seq > since),
    );
  }
  if (
    req.method === "POST" &&
    /^\/api\/tasks\/[^/]+\/cancel$/.test(req.url) &&
    /^Bearer mag_/.test(req.headers.authorization || "")
  ) {
    return send(200, {
      id: req.url.split("/")[3],
      status: "cancelled",
      agent_id: AGENT,
      kind: "issue",
    });
  }
  if (req.method === "POST" && /^\/api\/tasks\/[^/]+\/rerun$/.test(req.url)) {
    return send(202, {
      id: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
      status: "queued",
      agent_id: AGENT,
      kind: "issue",
    });
  }
  if (req.method === "POST" && /^\/api\/tasks\/[^/]+\/reassign$/.test(req.url)) {
    return send(200, {
      cancelled_task: { id: T2, status: "cancelled" },
      task: {
        id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
        status: "queued",
        agent_id: body.agent_id,
      },
      coalesced: false,
      assignee_updated: true,
    });
  }
  return send(404, { error: `unexpected ${req.method} ${req.url}` });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.MULTICA_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.MULTICA_TOKEN = "mul_owner_pat";
process.env.MULTICA_WORKSPACE_ID = "ws-1";
process.env.MULTICA_AGENT_ID = AGENT;
process.env.MULTICA_AGENT_TOKEN = "mag_moct";
process.env.MULTICA_AGENT_TOKENS = JSON.stringify({ hydra: "mag_hydra" });
const c = await import("./control.mjs");
const { withWorkspace } = await import("./workspaces.mjs");
const tool = (n) => c.CONTROL_TOOLS.find((t) => t.def.name === n);
const writes = () => calls.filter((x) => x.method === "POST");

test("control tools are registered and annotated", () => {
  assert.deepEqual(c.CONTROL_TOOLS.map((t) => t.def.name).sort(), [
    "cancel_agent_tasks",
    "cancel_run",
    "get_run",
    "reassign_run",
    "rerun_run",
    "run_logs",
  ]);
  for (const t of c.CONTROL_TOOLS) {
    const ro = t.def.annotations.readOnlyHint;
    assert.equal(ro, ["get_run", "run_logs"].includes(t.def.name));
  }
  assert.equal(tool("cancel_run").def.annotations.destructiveHint, true);
  assert.equal(tool("cancel_agent_tasks").def.annotations.destructiveHint, true);
  assert.equal(tool("rerun_run").def.annotations.destructiveHint, false);
});

test("cancel_run sends the workspace's mag_ token, reports before/after and audit", async () => {
  calls.length = 0;
  const r = await withWorkspace("", () => tool("cancel_run").run({ task_id: T1, reason: "stuck" }));
  const [post] = writes();
  assert.equal(post.url, `/api/tasks/${T1}/cancel`);
  assert.equal(post.auth, "Bearer mag_moct");
  assert.equal(post.ws, "ws-1");
  assert.equal(r.before.status, "running");
  assert.equal(r.after.status, "cancelled");
  assert.equal(r.cancelled, true);
  assert.equal(r.reason, "stuck");
  assert.deepEqual(r.actor, { type: "agent", id: AGENT });
  assert.equal(r.workspace.slug, "moct");
  // hydra uses its own agent token and workspace header
  calls.length = 0;
  const h = await withWorkspace("hydra", () => tool("cancel_run").run({ task_id: T1 }));
  assert.equal(writes()[0].auth, "Bearer mag_hydra");
  assert.equal(writes()[0].ws, "ws-2");
  assert.equal(h.workspace.slug, "hydra");
});

test("a workspace without an agent token refuses run-control writes, never the owner PAT", async () => {
  calls.length = 0;
  await assert.rejects(
    withWorkspace("insights", () => tool("cancel_run").run({ task_id: T1 })),
    /writes are disabled in workspace insights.*not used as a fallback/,
  );
  await assert.rejects(
    withWorkspace("insights", () => tool("rerun_run").run({ task_id: T1 })),
    /writes are disabled in workspace insights/,
  );
  assert.equal(writes().length, 0);
  assert.ok(calls.every((x) => x.auth !== "Bearer mul_owner_pat" || x.method === "GET"));
});

test("cancel_agent_tasks previews by default and only cancels with confirm:true", async () => {
  calls.length = 0;
  const preview = await withWorkspace("", () =>
    tool("cancel_agent_tasks").run({ agent_id: AGENT }),
  );
  assert.equal(preview.dry_run, true);
  assert.deepEqual(
    preview.matched.map((t) => t.task_id),
    [T1, T2],
  ); // no terminal T3, no other agent T4
  assert.equal(writes().length, 0);
  // an explicit dry_run:true wins even with confirm:true
  const held = await withWorkspace("", () =>
    tool("cancel_agent_tasks").run({ agent_id: AGENT, confirm: true, dry_run: true }),
  );
  assert.equal(held.dry_run, true);
  assert.equal(writes().length, 0);
  // filters narrow the match
  const byIssue = await withWorkspace("", () =>
    tool("cancel_agent_tasks").run({ agent_id: AGENT, issue: "M-2" }),
  );
  assert.deepEqual(
    byIssue.matched.map((t) => t.task_id),
    [T2],
  );
  calls.length = 0;
  const acted = await withWorkspace("", () =>
    tool("cancel_agent_tasks").run({ agent_id: AGENT, confirm: true }),
  );
  assert.equal(acted.dry_run, false);
  assert.equal(acted.cancelled, 2);
  assert.equal(acted.failed, 0);
  assert.deepEqual(
    writes()
      .map((x) => x.url)
      .sort(),
    [`/api/tasks/${T1}/cancel`, `/api/tasks/${T2}/cancel`].sort(),
  );
  for (const w of writes()) assert.equal(w.auth, "Bearer mag_moct");
});

test("get_run reads with the owner PAT, clips the result, and handles missing routes", async () => {
  calls.length = 0;
  const r = await withWorkspace("", () => tool("get_run").run({ task_id: T1 }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].auth, "Bearer mul_owner_pat");
  assert.equal(calls[0].url, `/api/tasks/${T1}`);
  assert.equal(r.run.status, "running");
  assert.equal(r.run.issue_identifier, "M-1");
  assert.match(r.run.result, /\[\+10 chars\]$|… \[\+\d+ chars\]$/);
  await assert.rejects(
    tool("get_run").run({ task_id: "99999999-9999-9999-9999-999999999999" }),
    /HTTP 404.*task not found/,
  );
  mode.legacyTaskGet = true;
  await assert.rejects(
    tool("get_run").run({ task_id: T1 }),
    /not available on this Multica server.*M-1145/,
  );
  mode.legacyTaskGet = false;
});

test("run_logs returns the newest messages clipped, honours since and limit", async () => {
  calls.length = 0;
  const r = await tool("run_logs").run({ task_id: T1, limit: 2, max_chars: 100 });
  assert.equal(calls[0].auth, "Bearer mul_owner_pat");
  assert.equal(calls[0].url, `/api/tasks/${T1}/messages`);
  assert.equal(r.total, 3);
  assert.equal(r.returned, 2);
  assert.deepEqual(
    r.messages.map((m) => m.seq),
    [2, 3],
  );
  const r2 = await tool("run_logs").run({ task_id: T1, since: 1 });
  assert.equal(calls.at(-1).url, `/api/tasks/${T1}/messages?since=1`);
  assert.deepEqual(
    r2.messages.map((m) => m.seq),
    [2, 3],
  );
  assert.equal(r2.messages[0].input, '{"cmd":"ls"}');
});

test("rerun_run and reassign_run send the mag_ token and expected bodies", async () => {
  calls.length = 0;
  const rr = await withWorkspace("", () => tool("rerun_run").run({ task_id: T1, fresh: true }));
  assert.equal(writes()[0].url, `/api/tasks/${T1}/rerun`);
  assert.deepEqual(writes()[0].body, { fresh: true });
  assert.equal(writes()[0].auth, "Bearer mag_moct");
  assert.equal(rr.run.status, "queued");
  assert.equal(rr.fresh, true);
  calls.length = 0;
  const ra = await withWorkspace("", () =>
    tool("reassign_run").run({ task_id: T2, agent_id: OTHER_AGENT }),
  );
  assert.equal(writes()[0].url, `/api/tasks/${T2}/reassign`);
  assert.deepEqual(writes()[0].body, { agent_id: OTHER_AGENT });
  assert.equal(ra.assignee_updated, true);
  assert.equal(ra.run.agent_id, OTHER_AGENT);
  assert.equal(ra.cancelled_task.status, "cancelled");
});

test("bad ids are refused before any request is made", async () => {
  calls.length = 0;
  await assert.rejects(
    tool("cancel_run").run({ task_id: "not-a-uuid" }),
    /task_id must be a task\/agent UUID/,
  );
  await assert.rejects(
    tool("reassign_run").run({ task_id: T2, agent_id: "nope" }),
    /agent_id must be a task\/agent UUID/,
  );
  assert.equal(calls.length, 0);
});

test.after(() => fake.close());
