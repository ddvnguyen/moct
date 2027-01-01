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
  const config = {
    mcpServers: {
      stitch: {
        transport: "streamable-http",
        url: "http://127.0.0.1:9/mcp",
        headers: { "X-Goog-Api-Key": "" },
      },
    },
  };
  const results = await up.connectAll(config, { stitch: ["STITCH_API_KEY"] });
  assert.deepEqual(results, [
    { namespace: "stitch", ok: false, skipped: true, missing: ["STITCH_API_KEY"] },
  ]);
  assert.equal(up.clients.size, 0);
  await up.close();
});

test("connectAll isolates a failing upstream so the rest still report", async () => {
  const up = new UpstreamManager();
  const config = {
    mcpServers: {
      broken: { transport: "streamable-http", url: "http://127.0.0.1:9/mcp" },
    },
  };
  const results = await up.connectAll(config, {});
  assert.equal(results.length, 1);
  assert.equal(results[0].namespace, "broken");
  assert.equal(results[0].ok, false);
  assert.equal(results[0].skipped, undefined);
  await up.close();
});

test("stdio child gets its entry env and PATH, not other gateway secrets", async (t) => {
  process.env.FAKE_GATEWAY_SECRET = "other-upstream-token";
  t.after(() => {
    delete process.env.FAKE_GATEWAY_SECRET;
  });
  const up = new UpstreamManager();
  t.after(() => up.close());
  const config = {
    mcpServers: {
      fake: {
        transport: "stdio",
        command: NODE,
        args: [FAKE_SERVER],
        env: { FAKE_ENV_MARKER: "stitch-secret-value" },
      },
    },
  };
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
  assert.equal(parsed.leaked, null);
  await up.close();
  assert.equal(up.clients.size, 0);
});

test("stdio upstream forwards cwd to the child process", async (t) => {
  const up = new UpstreamManager();
  t.after(() => up.close());
  const config = {
    mcpServers: {
      fake: {
        transport: "stdio",
        command: NODE,
        args: [FAKE_SERVER],
        cwd: path.dirname(__dirname),
        env: {},
      },
    },
  };
  const results = await up.connectAll(config, {});
  assert.equal(results[0].ok, true);
  const call = await up.callTool("fake", "env_probe", {});
  const parsed = JSON.parse(call.content[0].text);
  assert.equal(parsed.cwd, path.dirname(__dirname));
  await up.close();
});

test("stdio upstream echo tool returns provided args", async (t) => {
  const up = new UpstreamManager();
  t.after(() => up.close());
  const config = {
    mcpServers: {
      fake: { transport: "stdio", command: NODE, args: [FAKE_SERVER], env: {} },
    },
  };
  await up.connectAll(config, {});
  const call = await up.callTool("fake", "echo", { text: "hello-loop" });
  const parsed = JSON.parse(call.content[0].text);
  assert.equal(parsed.echoed, "hello-loop");
  await up.close();
});

test("reconnectAll closes stdio children and reconnects cleanly", async (t) => {
  const up = new UpstreamManager();
  t.after(() => up.close());
  const config = {
    mcpServers: {
      fake: { transport: "stdio", command: NODE, args: [FAKE_SERVER], env: {} },
    },
  };
  await up.connectAll(config, {});
  assert.equal(up.clients.size, 1);
  const oldPid = up.clients.get("fake").transport.pid;
  const res = await up.reconnectAll(config, {});
  assert.throws(() => process.kill(oldPid, 0), { code: "ESRCH" });
  assert.equal(res.length, 1);
  assert.equal(res[0].ok, true);
  assert.equal(up.clients.size, 1);
  await up.close();
  assert.equal(up.clients.size, 0);
});
