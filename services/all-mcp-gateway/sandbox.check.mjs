import test from "node:test";
import assert from "node:assert/strict";
import { createSandbox, runCodemode } from "./codemode.mjs";

test("sandbox runs simple code", async () => {
  const sb = createSandbox([], async () => ({}));
  const r = await runCodemode(sb, "return 1 + 2;");
  await sb.close();
  assert.equal(r.ok, true);
  assert.equal(r.value, 3);
});

test("sandbox has no fs/fetch/process/require", async () => {
  const sb = createSandbox([], async () => ({}));
  const r = await runCodemode(sb, "return { fs: typeof fs, fetch: typeof fetch, process: typeof process, require: typeof require };");
  await sb.close();
  assert.equal(r.ok, true);
  assert.equal(r.value.fs, "undefined");
  assert.equal(r.value.fetch, "undefined");
  assert.equal(r.value.process, "undefined");
  assert.equal(r.value.require, "undefined");
});

test("sandbox tool injection works", async () => {
  const tools = [{ name: "greet", namespace: "ns", description: "greet", inputSchema: { type: "object" } }];
  const callFn = async (ns, tool, args) => ({ hello: args?.name || "world" });
  const sb = createSandbox(tools, callFn);
  const r = await runCodemode(sb, "const x = await tools.ns_greet({ name: 'Buffy' }); return x;");
  await sb.close();
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { hello: "Buffy" });
});

test("sandbox enforces beforeToolCall gating", async () => {
  const tools = [{ name: "run_command", namespace: "termix", description: "run", inputSchema: { type: "object" } }];
  const callFn = async () => ({ ok: true });
  const sb = createSandbox(tools, callFn);
  const r = await runCodemode(sb, "try { await tools.termix_run_command({}); return 'allowed'; } catch (e) { return 'denied: ' + e.message; }");
  await sb.close();
  assert.equal(r.ok, true);
  assert.match(r.value, /denied/);
});

test("output cap truncates", async () => {
  const sb = createSandbox([], async () => ({}));
  const big = "a".repeat(50000);
  const r = await runCodemode(sb, `text(${JSON.stringify(big)}); return 'done';`);
  await sb.close();
  assert.equal(r.ok, true);
  const text = r.output.map((o) => o.text || "").join("");
  assert.ok(text.length <= 40 * 1024 + 100);
});
