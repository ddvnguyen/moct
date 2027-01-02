import test from "node:test";
import assert from "node:assert/strict";
import { createSandbox, runCodemode, OUTPUT_CAP_CHARS } from "./codemode.mjs";

test("sandbox runs simple code", async () => {
  const sb = createSandbox([], async () => ({}));
  const r = await runCodemode(sb, "return 1 + 2;");
  await sb.close();
  assert.equal(r.ok, true);
  assert.equal(r.value, 3);
});

test("sandbox has no fs/fetch/process/require", async () => {
  const sb = createSandbox([], async () => ({}));
  const r = await runCodemode(
    sb,
    "return { fs: typeof fs, fetch: typeof fetch, process: typeof process, require: typeof require };",
  );
  await sb.close();
  assert.equal(r.ok, true);
  assert.equal(r.value.fs, "undefined");
  assert.equal(r.value.fetch, "undefined");
  assert.equal(r.value.process, "undefined");
  assert.equal(r.value.require, "undefined");
});

test("sandbox tool injection works", async () => {
  const tools = [
    {
      name: "greet",
      namespace: "ns",
      description: "greet",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    },
  ];
  const callFn = async (ns, tool, args) => ({ hello: args?.name || "world" });
  const sb = createSandbox(tools, callFn);
  const r = await runCodemode(sb, "const x = await tools.ns_greet({ name: 'Buffy' }); return x;");
  await sb.close();
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { hello: "Buffy" });
});

test("sandbox allows allowlisted namespaces without readOnlyHint", async () => {
  const tools = [
    {
      name: "memory_search",
      namespace: "mmx",
      description: "search",
      inputSchema: { type: "object" },
    },
  ];
  let called = false;
  const sb = createSandbox(tools, async () => {
    called = true;
    return { ok: true };
  });
  const r = await runCodemode(
    sb,
    "try { return await tools.mmx_memory_search({}); } catch (e) { return 'denied: ' + e.message; }",
  );
  await sb.close();
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { ok: true });
  assert.equal(called, true);
});

test("sandbox denies tools in non-allowlisted namespaces without readOnlyHint", async () => {
  const tools = [
    {
      name: "memory_search",
      namespace: "unknown",
      description: "search",
      inputSchema: { type: "object" },
    },
  ];
  let called = false;
  const sb = createSandbox(tools, async () => {
    called = true;
    return { ok: true };
  });
  const r = await runCodemode(
    sb,
    "try { await tools.unknown_memory_search({}); return 'allowed'; } catch (e) { return 'denied: ' + e.message; }",
  );
  await sb.close();
  assert.equal(r.ok, true);
  assert.match(r.value, /denied/);
  assert.equal(called, false);
});

test("sandbox allows tools marked readOnlyHint", async () => {
  const tools = [
    {
      name: "memory_search",
      namespace: "mmx",
      description: "search",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    },
  ];
  const sb = createSandbox(tools, async () => ({ hits: 1 }));
  const r = await runCodemode(sb, "return await tools.mmx_memory_search({});");
  await sb.close();
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { hits: 1 });
});

test("sandbox allows termix writes through the gateway", async () => {
  const tools = [
    {
      name: "run_command",
      namespace: "termix",
      description: "run",
      inputSchema: { type: "object" },
    },
  ];
  const callFn = async () => ({ ok: true });
  const sb = createSandbox(tools, callFn);
  const r = await runCodemode(
    sb,
    "try { return await tools.termix_run_command({}); } catch (e) { return 'denied: ' + e.message; }",
  );
  await sb.close();
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { ok: true });
});

test("output cap truncates text()", async () => {
  const sb = createSandbox([], async () => ({}));
  const big = "a".repeat(50000);
  const r = await runCodemode(sb, `text(${JSON.stringify(big)}); return 'done';`);
  await sb.close();
  assert.equal(r.ok, true);
  const text = r.output.map((o) => o.text || "").join("");
  assert.ok(text.length <= OUTPUT_CAP_CHARS);
});

test("output cap covers returned value", async () => {
  const tools = [
    {
      name: "huge",
      namespace: "ns",
      description: "huge",
      inputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    },
  ];
  const sb = createSandbox(tools, async () => ({ data: "v".repeat(OUTPUT_CAP_CHARS * 3) }));
  const r = await runCodemode(sb, "return await tools.ns_huge({});");
  await sb.close();
  assert.equal(r.ok, true);
  assert.ok(JSON.stringify(r).length <= OUTPUT_CAP_CHARS);
  assert.equal(typeof r.value, "string");
});

test("store/load passes through store and reports storeWrites", async () => {
  const sb = createSandbox([], async () => ({}));
  const saved = { runs: 2 };
  const r = await runCodemode(sb, "store('runs', (load('runs') ?? 0) + 1); return load('runs');", {
    store: saved,
  });
  await sb.close();
  assert.equal(r.ok, true);
  assert.equal(r.value, 3);
  assert.deepEqual(r.storeWrites, { set: { runs: 3 }, delete: [] });
});
