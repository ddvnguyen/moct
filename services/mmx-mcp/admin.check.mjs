// Run: npm test. Config admin tools (M-1145): grouped action tools use the
// workspace's mag_ agent token for every call, never the owner PAT; mutations
// return before/after plus actor/workspace; 403 admin-scope refusals are clear
// and never fall back; unknown/invalid actions fail before any request.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const WS = [
  { id: "ws-1", slug: "moct", name: "MOCT", issue_prefix: "M" },
  { id: "ws-2", slug: "hydra", name: "HydraInfer", issue_prefix: "H" },
  { id: "ws-3", slug: "insights", name: "Insights", issue_prefix: "I" },
];
const AGENT = "11111111-1111-1111-1111-111111111111";
const SKILL = "33333333-3333-3333-3333-333333333333";
const SQUAD = "44444444-4444-4444-4444-444444444444";
const RT = "55555555-5555-5555-5555-555555555555";
const AP = "66666666-6666-6666-6666-666666666666";
const PROFILE = "77777777-7777-7777-7777-777777777777";
const SERVER = "88888888-8888-8888-8888-888888888888";
const PROJECT = "99999999-9999-9999-9999-999999999999";
const WF = "aaaaaaaa-0000-0000-0000-000000000001";
const catalog = {
  ws1: { id: "ws-1", slug: "moct", name: "MOCT", description: "old" },
  ws2: { id: "ws-2", slug: "hydra", name: "HydraInfer", description: "old hydra" },
};

const calls = [];
let fail = null;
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
  const send = (status, payload) =>
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
  if (fail && fail(req))
    return send(403, {
      error:
        "only a person signed in to Multica can do this, not an agent run or machine token; ask the user to do it themselves in Multica",
    });
  if (req.url === "/api/workspaces" && req.method === "GET") return send(200, WS);
  if (req.method === "GET" && req.url === "/api/workspaces/ws-1") return send(200, catalog.ws1);
  if (req.method === "GET" && req.url === "/api/workspaces/ws-2") return send(200, catalog.ws2);
  if (req.method === "PATCH" && req.url.startsWith("/api/workspaces/ws-")) {
    const base = req.url.endsWith("ws-2") ? catalog.ws2 : catalog.ws1;
    return send(200, { ...base, ...(body || {}) });
  }
  if (req.method === "GET" && req.url === `/api/agents/${AGENT}`)
    return send(200, {
      id: AGENT,
      name: "Old",
      instructions: "old",
      mcp_config: { token: "secret" },
      custom_env: { X: "1" },
    });
  if (req.method === "PUT" && req.url === `/api/agents/${AGENT}`)
    return send(200, {
      id: AGENT,
      name: "Old",
      instructions: body?.instructions,
      mcp_config: { token: "secret" },
    });
  if (req.method === "GET" && req.url === `/api/agents/${AGENT}/skills`)
    return send(200, [{ id: SKILL, enabled: true }]);
  if (req.method === "GET" && req.url === `/api/agents/${AGENT}/mcp-servers`) return send(200, []);
  if (req.method === "GET" && req.url.startsWith("/api/agents?"))
    return send(200, [{ id: AGENT, name: "Old" }]);
  if (req.method === "GET" && req.url === `/api/autopilots/${AP}`)
    return send(200, { id: AP, status: "active", title: "Auto" });
  if (req.method === "GET" && req.url === "/api/runtimes")
    return send(200, [{ id: RT, status: "online" }]);
  if (req.method === "GET" && req.url === `/api/workspaces/ws-1/runtime-profiles/${PROFILE}`)
    return send(200, { id: PROFILE, display_name: "old" });
  if (req.method === "GET" && req.url === `/api/workspaces/ws-1/mcp-servers`)
    return send(200, [{ id: SERVER, name: "srv" }]);
  if (req.method === "GET" && req.url === `/api/workspaces/ws-1/tiers`)
    return send(200, [{ id: "tier-1", name: "T" }]);
  if (req.method === "GET" && req.url === `/api/projects/${PROJECT}`)
    return send(200, { id: PROJECT, title: "Old" });
  if (req.method === "GET" && req.url === `/api/issue-workflows/${WF}`)
    return send(200, { id: WF, name: "Default" });
  if (req.method === "GET" && req.url.startsWith("/api/issue-statuses"))
    return send(200, [{ id: "status-1", name: "Todo" }]);
  if (req.method === "GET" && req.url === "/api/issue-statuses")
    return send(200, [{ id: "status-1", name: "Todo" }]);
  if (req.method === "GET" && req.url === `/api/labels/${SKILL}`)
    return send(200, { id: SKILL, name: "bug" });
  if (req.method === "GET") return send(200, []);
  const out = {
    id: "new-or-updated",
    ...(body && typeof body === "object" && !Array.isArray(body) ? body : {}),
  };
  if (req.url.includes("/mcp-servers") && body?.config) out.config = body.config;
  return send(200, out);
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
process.env.MULTICA_URL = `http://127.0.0.1:${fake.address().port}`;
process.env.MULTICA_TOKEN = "mul_owner_pat";
process.env.MULTICA_WORKSPACE_ID = "ws-1";
process.env.MULTICA_AGENT_ID = AGENT;
process.env.MULTICA_AGENT_TOKEN = "mag_moct";
process.env.MULTICA_AGENT_TOKENS = JSON.stringify({ hydra: "mag_hydra" });
const admin = await import("./admin.mjs");
const { withWorkspace } = await import("./workspaces.mjs");
const tool = (n) => admin.ADMIN_TOOLS.find((t) => t.def.name === n);
const muts = () => calls.filter((c) => c.method !== "GET");
const noOwnerOnApi = () =>
  calls.filter((c) => c.url !== "/api/workspaces").every((c) => c.auth !== "Bearer mul_owner_pat");

test("admin tools are the nine grouped action tools, annotated as mutating", () => {
  assert.deepEqual(admin.ADMIN_TOOLS.map((t) => t.def.name).sort(), [
    "agents_admin",
    "autopilots_admin",
    "issue_catalog_admin",
    "mcp_servers_admin",
    "projects_admin",
    "runtimes_admin",
    "squads_admin",
    "tiers_admin",
    "workspace_admin",
  ]);
  for (const t of admin.ADMIN_TOOLS) {
    assert.equal(t.def.annotations.readOnlyHint, false, t.def.name);
    assert.equal(t.def.annotations.destructiveHint, true, t.def.name);
    assert.ok(t.def.inputSchema.properties.action.enum.length > 1, t.def.name);
    assert.deepEqual(t.def.inputSchema.required, ["action"], t.def.name);
    assert.match(t.def.description, /before\/after|before\/after/i, t.def.name);
    assert.equal(
      t.def.inputSchema.properties.workspace,
      undefined,
      "server adds the workspace argument",
    );
  }
});

test("a workspace-scoped mutation uses that workspace's agent token and returns audit before/after", async () => {
  calls.length = 0;
  const r = await withWorkspace("hydra", () =>
    tool("workspace_admin").run({ action: "update", name: "Hydra v2" }),
  );
  const patch = calls.find((c) => c.method === "PATCH" && c.url === "/api/workspaces/ws-2");
  assert.ok(patch, "PATCH went to the chosen workspace");
  assert.equal(patch.auth, "Bearer mag_hydra");
  assert.equal(patch.ws, "ws-2");
  assert.deepEqual(patch.body, { name: "Hydra v2" });
  assert.equal(r.read_only, false);
  assert.equal(r.workspace.id, "ws-2");
  assert.equal(r.workspace.slug, "hydra");
  assert.deepEqual(r.actor, { type: "agent", id: AGENT });
  assert.equal(r.before.name, "HydraInfer");
  assert.equal(r.after.name, "Hydra v2");
  assert.ok(noOwnerOnApi());
});

test("an unscoped token 403 names the admin scope fix and never falls back to the owner PAT", async () => {
  calls.length = 0;
  fail = (req) => req.method === "PATCH" && req.url === "/api/workspaces/ws-1";
  await assert.rejects(
    tool("workspace_admin").run({ action: "update", name: "x" }),
    (err) =>
      err instanceof admin.AdminError &&
      /admin-scoped mag_ agent token/.test(err.message) &&
      /owner PAT are not used as a fallback/.test(err.message),
  );
  const writes = muts();
  assert.equal(writes.length, 1, "the refused mutation was sent once");
  assert.equal(writes[0].auth, "Bearer mag_moct");
  assert.ok(noOwnerOnApi());
  fail = null;
});

test("an unknown action or missing field is refused before any request", async () => {
  calls.length = 0;
  await assert.rejects(tool("agents_admin").run({ action: "nope" }), /action must be one of/);
  await assert.rejects(
    tool("agents_admin").run({ action: "update", name: "x" }),
    /agent_id is required/,
  );
  await assert.rejects(
    tool("workspace_admin").run({ action: "update" }),
    /at least one workspace field/,
  );
  await assert.rejects(
    tool("workspace_admin").run({ action: "update_interactions" }),
    /timeout_seconds or ask_plan_offline_timeout_seconds/,
  );
  await assert.rejects(
    tool("workspace_admin").run({ action: "update_turn_end_router", mode: "fast" }),
    /mode must be/,
  );
  await assert.rejects(
    tool("runtimes_admin").run({
      action: "profile_update",
      profile_id: PROFILE,
      runtime_type: "claude",
    }),
    /immutable/,
  );
  await assert.rejects(
    tool("projects_admin").run({ action: "set_workflow", project_id: PROJECT }),
    /workflow_id is required/,
  );
  await assert.rejects(
    tool("mcp_servers_admin").run({ action: "create", name: "srv", config: [] }),
    /config must be an object/,
  );
  assert.equal(calls.length, 0);
});

test("agents admin creates/updates with typed fields, scrubs secrets and splits skill actions", async () => {
  calls.length = 0;
  const created = await tool("agents_admin").run({
    action: "create",
    name: "Duet",
    instructions: "hi",
    model: "m1",
    runtime_id: RT,
    mcp_config: { token: "secret" },
  });
  const post = calls.find((c) => c.method === "POST" && c.url === "/api/agents");
  assert.ok(post);
  assert.equal(post.auth, "Bearer mag_moct");
  assert.equal(post.ws, "ws-1");
  assert.equal(post.body.name, "Duet");
  assert.equal(post.body.instructions, "hi");
  assert.equal(post.body.model, "m1");
  assert.equal(created.before, null);
  assert.equal(created.after.mcp_config, undefined, "mcp_config is not echoed");

  const upd = await tool("agents_admin").run({
    action: "update",
    agent_id: AGENT,
    instructions: "new",
  });
  assert.equal(upd.before.name, "Old");
  assert.equal(upd.before.mcp_config, undefined);
  assert.equal(upd.after.instructions, "new");
  assert.equal(upd.after.mcp_config, undefined);

  const set = await tool("agents_admin").run({
    action: "skills_set",
    agent_id: AGENT,
    skill_ids: [SKILL],
  });
  assert.equal(calls.at(-1).method, "PUT");
  assert.equal(calls.at(-1).url, `/api/agents/${AGENT}/skills`);
  assert.deepEqual(calls.at(-1).body, { skill_ids: [SKILL] });
  assert.equal(set.read_only, false);

  const add = await tool("agents_admin").run({
    action: "skills_add",
    agent_id: AGENT,
    skill_ids: [SKILL],
  });
  assert.equal(calls.at(-1).method, "POST");
  assert.equal(calls.at(-1).url, `/api/agents/${AGENT}/skills/add`);
  assert.equal(add.read_only, false);

  const list = await tool("agents_admin").run({ action: "list" });
  assert.equal(list.read_only, true);
  assert.ok(calls.find((c) => c.url === "/api/agents?workspace_id=ws-1"));

  await tool("agents_admin").run({ action: "archive", agent_id: AGENT });
  assert.equal(calls.at(-1).url, `/api/agents/${AGENT}/archive`);
  await assert.rejects(
    tool("agents_admin").run({ action: "skill_remove", agent_id: AGENT }),
    /skill_id is required/,
  );
});

test("each other admin group reaches its API with typed bodies and agent-token auth", async () => {
  calls.length = 0;

  await tool("workspace_admin").run({
    action: "update_interactions",
    timeout_seconds: 300,
    ask_plan_offline_timeout_seconds: null,
  });
  assert.equal(calls.at(-1).method, "PUT");
  assert.equal(calls.at(-1).url, "/api/workspaces/ws-1/interactions");
  assert.deepEqual(calls.at(-1).body, {
    timeout_seconds: 300,
    ask_plan_offline_timeout_seconds: null,
  });

  await tool("workspace_admin").run({ action: "update_turn_end_router", mode: "shadow" });
  assert.equal(calls.at(-1).url, "/api/workspaces/ws-1/turn-end-router");
  assert.deepEqual(calls.at(-1).body, { mode: "shadow" });

  await tool("squads_admin").run({
    action: "member_add",
    squad_id: SQUAD,
    member_type: "agent",
    member_id: AGENT,
  });
  assert.equal(calls.at(-1).method, "POST");
  assert.equal(calls.at(-1).url, `/api/squads/${SQUAD}/members`);
  assert.deepEqual(calls.at(-1).body, { member_type: "agent", member_id: AGENT });

  await tool("runtimes_admin").run({
    action: "update",
    runtime_id: RT,
    max_concurrent_tasks: 4,
    shared_with: ["u1"],
  });
  assert.equal(calls.at(-1).method, "PATCH");
  assert.equal(calls.at(-1).url, `/api/runtimes/${RT}`);
  assert.deepEqual(calls.at(-1).body, { max_concurrent_tasks: 4, shared_with: ["u1"] });

  await tool("runtimes_admin").run({ action: "profile_delete", profile_id: PROFILE });
  assert.equal(calls.at(-1).method, "DELETE");
  assert.equal(calls.at(-1).url, `/api/workspaces/ws-1/runtime-profiles/${PROFILE}`);
  const profileDel = calls.at(-1);

  await tool("tiers_admin").run({
    action: "create",
    name: "T1",
    provider: "claude",
    model: "claude-sonnet",
    roles: ["leader"],
  });
  assert.equal(calls.at(-1).method, "POST");
  assert.equal(calls.at(-1).url, "/api/workspaces/ws-1/tiers");
  assert.equal(calls.at(-1).body.name, "T1");
  assert.deepEqual(calls.at(-1).body.roles, ["leader"]);

  await tool("autopilots_admin").run({ action: "update", autopilot_id: AP, status: "paused" });
  assert.equal(calls.at(-1).method, "PATCH");
  assert.equal(calls.at(-1).url, `/api/autopilots/${AP}`);
  assert.deepEqual(calls.at(-1).body, { status: "paused" });

  await tool("autopilots_admin").run({
    action: "trigger_create",
    autopilot_id: AP,
    kind: "schedule",
    cron_expression: "0 * * * *",
  });
  assert.equal(calls.at(-1).method, "POST");
  assert.equal(calls.at(-1).url, `/api/autopilots/${AP}/triggers`);
  assert.equal(calls.at(-1).body.kind, "schedule");

  const mcpCreate = await tool("mcp_servers_admin").run({
    action: "create",
    name: "srv",
    config: { url: "https://x", headers: { Authorization: "secret" } },
  });
  assert.equal(calls.at(-1).method, "POST");
  assert.equal(calls.at(-1).url, "/api/workspaces/ws-1/mcp-servers");
  assert.equal(calls.at(-1).body.name, "srv");
  assert.equal(mcpCreate.after.config, undefined, "MCP config is write-only and never echoed");

  assert.equal(profileDel.auth, "Bearer mag_moct");

  await tool("projects_admin").run({
    action: "create",
    title: "P",
    visibility: "private",
    member_ids: ["u1"],
  });
  assert.equal(calls.at(-1).method, "POST");
  assert.equal(calls.at(-1).url, "/api/projects");
  assert.equal(calls.at(-1).body.title, "P");

  await tool("projects_admin").run({
    action: "resource_delete",
    project_id: PROJECT,
    resource_id: SKILL,
  });
  assert.equal(calls.at(-1).method, "DELETE");
  assert.equal(calls.at(-1).url, `/api/projects/${PROJECT}/resources/${SKILL}`);

  await tool("issue_catalog_admin").run({
    action: "status_create",
    name: "QA",
    category: "started",
    color: "#00ff00",
  });
  assert.equal(calls.at(-1).method, "POST");
  assert.equal(calls.at(-1).url, "/api/issue-statuses");
  assert.equal(calls.at(-1).body.name, "QA");

  await tool("issue_catalog_admin").run({
    action: "statuses_reorder",
    category: "started",
    ids: ["a", "b"],
  });
  assert.equal(calls.at(-1).method, "PATCH");
  assert.equal(calls.at(-1).url, "/api/issue-statuses/reorder");
  assert.deepEqual(calls.at(-1).body, { category: "started", ids: ["a", "b"] });

  await tool("issue_catalog_admin").run({
    action: "workflow_handoff",
    workflow_id: WF,
    status_key: "todo",
    handler: { type: "agent", id: AGENT },
    instructions: "do it",
    next_status_key: "done",
  });
  assert.equal(calls.at(-1).method, "PUT");
  assert.equal(calls.at(-1).url, `/api/issue-workflows/${WF}/handoffs/todo`);
  assert.equal(calls.at(-1).body.handler.id, AGENT);

  for (const c of calls) {
    assert.match(c.auth || "", /^Bearer mag_/, `${c.method} ${c.url}`);
    assert.equal(c.ws, "ws-1", `${c.method} ${c.url}`);
  }
  assert.ok(noOwnerOnApi());
});

test("a workspace without an agent token fails closed, even for a read action", async () => {
  calls.length = 0;
  await assert.rejects(
    withWorkspace("insights", () => tool("mcp_servers_admin").run({ action: "list" })),
    /writes are disabled in workspace insights.*not used as a fallback/,
  );
  assert.equal(muts().length, 0);
  assert.ok(noOwnerOnApi());
});

test.after(() => fake.close());
