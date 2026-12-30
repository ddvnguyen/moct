import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, authenticate } from "./server.mjs";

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
