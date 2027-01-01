import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UpstreamManager } from "./upstream.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_SERVER = path.join(__dirname, "fake-stdio-mcp.mjs");
const NODE = process.execPath;

test("connectAll skips upstreams with unset secrets without connecting", async () => {
  const up = new UpstreamManager();
  const config = { mcpServers: {
    stitch: { transport: "streamable-http", url: "http://127.0.0.1:9/mcp", headers: { "X-Goog-Api-Key": "" } },
  } };
  const results = await up.connectAll(config, { stitch: ["STITCH_API_KEY"] });
  assert.deepEqual(results, [{ namespace: "stitch", ok: false, skipped: true, missing: ["STITCH_API_KEY"] }]);
  assert.equal(up.clients.size, 0);
  await up.close();
});

test("connectAll isolates a failing upstream so the rest still report", async () => {
  const up = new UpstreamManager();
  const config = { mcpServers: {
    broken: { transport: "streamable-http", url: "http://127.0.0.1:9/mcp" },
  } };
  const results = await up.connectAll(config, {});
  assert.equal(results.length, 1);
  assert.equal(results[0].namespace, "broken");
  assert.equal(results[0].ok, false);
  assert.equal(results[0].skipped, undefined);
  await up.close();
});

test("stdio upstream connects, lists tools, calls a tool, and receives merged env", async () => {
  const up = new UpstreamManager();
  const config = { mcpServers: {
    fake: { transport: "stdio", command: NODE, args: [FAKE_SERVER], env: { FAKE_ENV_MARKER: "stitch-secret-value" } },
  } };
  const results = await up.connectAll(config, {});
  assert.equal(results.length, 1);
  assert.equal(results[0].namespace, "fake");
  assert.equal(results[0].ok, true);
  assert.equal(results[0].count, 2);
  assert.equal(up.clients.size, 1);
  const call = await up.callTool("fake", "env_probe", {});
  const text = call?.content?.[0]?.text;
  assert.ok(text, "expected tool result text");
  const parsed = JSON.parse(text);
  assert.equal(parsed.marker, "stitch-secret-value");
  assert.equal(parsed.hasPath, true);
  await up.close();
  assert.equal(up.clients.size, 0);
});

test("stdio upstream forwards cwd to the child process", async () => {
  const up = new UpstreamManager();
  const config = { mcpServers: {
    fake: { transport: "stdio", command: NODE, args: [FAKE_SERVER], cwd: __dirname, env: {} },
  } };
  const results = await up.connectAll(config, {});
  assert.equal(results[0].ok, true);
  const call = await up.callTool("fake", "env_probe", {});
  const parsed = JSON.parse(call.content[0].text);
  assert.equal(parsed.cwd, __dirname);
  await up.close();
});

test("stdio upstream echo tool returns provided args", async () => {
  const up = new UpstreamManager();
  const config = { mcpServers: {
    fake: { transport: "stdio", command: NODE, args: [FAKE_SERVER], env: {} },
  } };
  await up.connectAll(config, {});
  const call = await up.callTool("fake", "echo", { text: "hello-loop" });
  const parsed = JSON.parse(call.content[0].text);
  assert.equal(parsed.echoed, "hello-loop");
  await up.close();
});

test("reconnectAll closes stdio children and reconnects cleanly", async () => {
  const up = new UpstreamManager();
  const config = { mcpServers: {
    fake: { transport: "stdio", command: NODE, args: [FAKE_SERVER], env: {} },
  } };
  await up.connectAll(config, {});
  assert.equal(up.clients.size, 1);
  const res = await up.reconnectAll(config, {});
  assert.equal(res.length, 1);
  assert.equal(res[0].ok, true);
  assert.equal(up.clients.size, 1);
  await up.close();
  assert.equal(up.clients.size, 0);
});
