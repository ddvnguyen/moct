import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, authenticate, validateStartupConfig, isOwnerEmail } from "./server.mjs";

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
