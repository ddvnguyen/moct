import test from "node:test";
import assert from "node:assert/strict";
import { UpstreamManager } from "./upstream.mjs";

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
