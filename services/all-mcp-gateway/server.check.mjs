import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  clampTimeoutMs,
  DEFAULT_TIMEOUT_MS,
  GATE_MAX_TIMEOUT_MS,
  LOOPBACK_MAX_TIMEOUT_MS,
  runCodemode,
} from "./codemode.mjs";
import {
  authenticate,
  buildSandbox,
  createMcpServer,
  isOwnerEmail,
  validateStartupConfig,
} from "./server.mjs";

test("tools/list returns exactly 3 tools", async () => {
  const server = createMcpServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);
  const res = await client.listTools();
  const names = res.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["codemode", "describe_tool", "search_tools"]);
  await client.close();
  await server.close();
});

test("codemode input schema accepts store", async () => {
  const server = createMcpServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);
  const res = await client.listTools();
  const codemode = res.tools.find((t) => t.name === "codemode");
  assert.ok(codemode.inputSchema.properties.store, "store must be in the codemode input schema");
  assert.equal(codemode.inputSchema.properties.store.type, "object");
  await client.close();
  await server.close();
});

test("codemode returns storeWrites and load() reads passed store", async () => {
  const server = createMcpServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);
  const first = JSON.parse(
    (
      await client.callTool({
        name: "codemode",
        arguments: {
          code: "store('runs', (load('runs') ?? 0) + 1); return load('runs');",
          store: { runs: 4 },
        },
      })
    ).content[0].text,
  );
  assert.equal(first.ok, true);
  assert.equal(first.value, 5);
  assert.deepEqual(first.storeWrites, { set: { runs: 5 }, delete: [] });
  await client.close();
  await server.close();
});

test("authenticate: no creds -> 401 with WWW-Authenticate", async () => {
  const req = { headers: {} };
  const r = await authenticate(req);
  assert.equal(r.ok, false);
  assert.equal(r.status, 401);
  assert.equal(r.wwwAuthenticate, 'Bearer realm="OAuth"');
});

test("authenticate: invalid bearer -> 403", async () => {
  const req = { headers: { authorization: "Bearer nope" } };
  const r = await authenticate(req);
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
});

test("authenticate: gate listener rejects missing creds with 403", async () => {
  const r = await authenticate({ headers: {} }, { gate: true });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
});

test("validateStartupConfig refuses Access with empty owner list", () => {
  assert.throws(
    () =>
      validateStartupConfig({
        ACCESS_TEAM_DOMAIN: "https://ddvcloud.cloudflareaccess.com",
        ACCESS_AUD: "aud-123",
        MMX_OWNER_EMAILS: "",
      }),
    /MMX_OWNER_EMAILS/,
  );
});

test("validateStartupConfig accepts Access with owner emails", () => {
  const cfg = validateStartupConfig({
    ACCESS_TEAM_DOMAIN: "https://ddvcloud.cloudflareaccess.com/",
    ACCESS_AUD: "aud-1,aud-2",
    MMX_OWNER_EMAILS: "Owner@example.com",
  });
  assert.equal(cfg.accessOn, true);
  assert.ok(cfg.ownerEmails.has("owner@example.com"));
});

test("validateStartupConfig accepts Access disabled without owners", () => {
  assert.doesNotThrow(() => validateStartupConfig({}));
});

test("isOwnerEmail fails closed when owner list is empty", () => {
  assert.equal(isOwnerEmail("anyone@example.com", {}), false);
  assert.equal(isOwnerEmail("", { MMX_OWNER_EMAILS: "owner@example.com" }), false);
  assert.equal(isOwnerEmail("other@example.com", { MMX_OWNER_EMAILS: "owner@example.com" }), false);
  assert.equal(isOwnerEmail("OWNER@example.com", { MMX_OWNER_EMAILS: "owner@example.com" }), true);
});

test("codemode tool runs via in-memory client", async () => {
  const server = createMcpServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);
  const res = await client.callTool({ name: "codemode", arguments: { code: "return 40 + 2;" } });
  const text = res.content[0].text;
  const parsed = JSON.parse(text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.value, 42);
  await client.close();
  await server.close();
});

test("buildSandbox emits structured audit line for non-read calls without message content", async () => {
  const audits = [];
  const tools = [
    {
      name: "list_tasks",
      namespace: "stitch_actions",
      description: "list",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    },
    {
      name: "send_message",
      namespace: "stitch_actions",
      description: "send",
      inputSchema: { type: "object" },
    },
  ];
  const secretContent = "TOP_SECRET_MESSAGE_BODY_DO_NOT_LOG";
  const sb = buildSandbox({
    actor: "owner@example.com",
    tools,
    auditLog: (entry) => audits.push(entry),
    callToolFn: async () => ({
      content: [{ type: "text", text: JSON.stringify({ dryRun: true }) }],
    }),
  });
  const r = await runCodemode(
    sb,
    `await tools.stitch_actions_list_tasks({});
     return await tools.stitch_actions_send_message({ taskId: "t-42", workspace: "ws-9", content: ${JSON.stringify(secretContent)} });`,
  );
  await sb.close();
  assert.equal(r.ok, true);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, "tool_audit");
  assert.equal(audits[0].actor, "owner@example.com");
  assert.equal(audits[0].namespace, "stitch_actions");
  assert.equal(audits[0].tool, "send_message");
  assert.equal(audits[0].workspace, "ws-9");
  assert.equal(audits[0].targetId, "t-42");
  assert.equal(audits[0].outcome, "ok");
  assert.equal(audits[0].status, "dry_run");
  assert.ok(!JSON.stringify(audits[0]).includes(secretContent));
});

test("audit line keeps the HTTP status of a failed write", async () => {
  const audits = [];
  const sb = buildSandbox({
    tools: [{ namespace: "stitch_actions", name: "send_message", inputSchema: { type: "object" } }],
    auditLog: (entry) => audits.push(entry),
    callToolFn: async () => ({
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: "HTTP 403", httpStatus: 403 }) }],
    }),
  });
  await runCodemode(sb, `return await tools.stitch_actions_send_message({ taskId: "t-1" });`);
  await sb.close();
  assert.equal(audits[0].outcome, "error");
  assert.equal(audits[0].status, 403);
});

test("codemode input schema accepts timeout_ms and clampTimeoutMs enforces caps", async () => {
  const server = createMcpServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);
  const res = await client.listTools();
  const codemode = res.tools.find((t) => t.name === "codemode");
  assert.equal(codemode.inputSchema.properties.timeout_ms.type, "number");
  await client.close();
  await server.close();

  assert.equal(clampTimeoutMs(undefined, { gate: true }), DEFAULT_TIMEOUT_MS);
  assert.equal(clampTimeoutMs(undefined, { gate: false }), DEFAULT_TIMEOUT_MS);
  assert.equal(clampTimeoutMs(45_000, { gate: true }), 45_000);
  assert.equal(clampTimeoutMs(180_000, { gate: true }), GATE_MAX_TIMEOUT_MS);
  assert.equal(clampTimeoutMs(180_000, { gate: false }), 180_000);
  assert.equal(clampTimeoutMs(900_000, { gate: false }), LOOPBACK_MAX_TIMEOUT_MS);
  assert.equal(clampTimeoutMs(-5, { gate: true }), DEFAULT_TIMEOUT_MS);
});

test("gemini non-read calls log account as targetId and never log prompt text", async () => {
  const audits = [];
  const secretPrompt = "PRIVATE_GEMINI_PROMPT_DO_NOT_LOG";
  const sb = buildSandbox({
    actor: "owner@example.com",
    tools: [
      {
        namespace: "gemini",
        name: "gemini_list_accounts",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
      },
      {
        namespace: "gemini",
        name: "gemini_chat",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: false },
      },
    ],
    auditLog: (entry) => audits.push(entry),
    callToolFn: async () => ({ content: [{ type: "text", text: "ok" }] }),
  });
  const r = await runCodemode(
    sb,
    `await tools.gemini_gemini_list_accounts({});
     return await tools.gemini_gemini_chat({ account: "hydra-01", prompt: ${JSON.stringify(secretPrompt)} });`,
  );
  await sb.close();
  assert.equal(r.ok, true);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].namespace, "gemini");
  assert.equal(audits[0].tool, "gemini_chat");
  assert.equal(audits[0].targetId, "hydra-01");
  assert.ok(!JSON.stringify(audits[0]).includes(secretPrompt));
});
