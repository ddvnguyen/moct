// Run: npm test. Multi-workspace behaviour (M-1130): the workspace comes from the
// `workspace` argument, each workspace writes with its own mag_ token, and a
// workspace with no token fails instead of using the owner PAT.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const calls = [];
const WS = [
  { id: "ws-1", slug: "moct", name: "MOCT", issue_prefix: "M" },
  { id: "ws-2", slug: "hydra", name: "HydraInfer", issue_prefix: "H" },
  { id: "ws-3", slug: "insights", name: "Insights", issue_prefix: "I" },
];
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
  const send = (status, body) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.url === "/api/workspaces") return send(200, WS);
  if (req.url === "/api/runtimes" || req.url === "/api/agents" || req.url === "/api/projects")
    return send(200, []);
  if (req.url.startsWith("/api/issues?")) return send(200, { issues: [], total: 0 });
  if (req.url === "/api/agent-task-snapshot") return send(200, []);
  if (req.url.startsWith("/api/workspaces/") && req.url.includes("/mmx/threads/resolve"))
    return send(200, {
      id: `t-${req.headers["x-workspace-id"]}`,
      issue_id: `i-${req.headers["x-workspace-id"]}`,
      allowed_agent_ids: [],
    });
  return send(201, { id: "new", author_type: "agent" });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.MULTICA_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.MULTICA_TOKEN = "mul_owner_pat";
process.env.MULTICA_WORKSPACE_ID = "ws-1";
process.env.MULTICA_AGENT_TOKEN = "mag_moct";
process.env.MULTICA_AGENT_TOKENS = JSON.stringify({ hydra: "mag_hydra" });
const { withWorkspace, WorkspaceError } = await import("./workspaces.mjs");
const w = await import("./writes.mjs");
const th = await import("./threads.mjs");
const st = await import("./status.mjs");
const wt = await import("./workspace-tools.mjs");
const write = (n) => w.WRITE_TOOLS.find((t) => t.def.name === n);

test("a write goes to the chosen workspace with that workspace's agent token", async () => {
  calls.length = 0;
  await withWorkspace("hydra", () => write("add_comment").run({ issue: "H-1", content: "x" }));
  await withWorkspace("", () => write("add_comment").run({ issue: "M-1", content: "x" }));
  await withWorkspace("MOCT", () => write("add_comment").run({ issue: "M-2", content: "x" }));
  const posts = calls.filter((c) => c.method === "POST");
  assert.deepEqual(
    posts.map((c) => [c.ws, c.auth]),
    [
      ["ws-2", "Bearer mag_hydra"],
      ["ws-1", "Bearer mag_moct"],
      ["ws-1", "Bearer mag_moct"],
    ],
  );
});

test("a workspace with no agent token fails and sends nothing, never the owner PAT", async () => {
  calls.length = 0;
  await assert.rejects(
    withWorkspace("insights", () => write("create_issue").run({ title: "t" })),
    /writes are disabled in workspace insights.*not used as a fallback/,
  );
  await assert.rejects(
    withWorkspace("insights", () => th.THREAD_TOOLS[2].run({ content: "x" })),
    /writes are disabled in workspace insights/,
  );
  assert.equal(calls.filter((c) => c.method !== "GET").length, 0);
  assert.ok(calls.every((c) => c.auth !== "Bearer mul_owner_pat" || c.url === "/api/workspaces"));
});

test("an unknown workspace is refused with the available slugs", async () => {
  await assert.rejects(
    withWorkspace("nope", async () => {}),
    (e) => e instanceof WorkspaceError && /moct, hydra, insights/.test(e.message),
  );
});

test("status reads and thread resolve use the chosen workspace id", async () => {
  calls.length = 0;
  await withWorkspace("insights", () => st.statusSummary());
  assert.ok(calls.filter((c) => c.url !== "/api/workspaces").every((c) => c.ws === "ws-3"));
  calls.length = 0;
  await withWorkspace("hydra", () => th.THREAD_TOOLS[0].run({}));
  assert.ok(
    calls.some(
      (c) => c.url === "/api/workspaces/ws-2/mmx/threads/resolve" && c.auth === "Bearer mag_hydra",
    ),
  );
});

test("workspaces tool lists all with write identity and a status summary each", async () => {
  const r = await wt.WORKSPACE_TOOLS[0].run({ include_status: true });
  assert.deepEqual(
    r.workspaces.map((x) => [x.slug, x.write_identity, x.default]),
    [
      ["moct", "agent_token", true],
      ["hydra", "agent_token", false],
      ["insights", "none", false],
    ],
  );
  assert.ok(r.workspaces.every((x) => x.status && !x.status_error));
});

test.after(() => fake.close());
