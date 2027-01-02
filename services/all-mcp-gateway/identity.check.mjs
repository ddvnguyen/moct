// Run: npm test (node --test; named .check so the repo vitest run skips it).
// Covers M-1385: 3-layer identity resolution, /i/<slug>/mcp path routing,
// header spoofing strip, storeWrites.set.__identity, forwarded loopback headers,
// and tool_audit.identity without leaking prompt/comment content.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSandbox,
  createMcpServer,
  extractPathIdentity,
  resolveIdentity,
  stripToolboxHeaders,
} from "./server.mjs";

test("3-layer identity resolution precedence: arg > store > path > bearer > default > none", () => {
  assert.deepEqual(
    resolveIdentity({
      argIdentity: "gemini",
      storeIdentity: "claude",
      pathIdentity: "stitch-loop",
      bearerLabel: "dsh",
      defaultIdentity: "fallback",
    }),
    { slug: "gemini", source: "arg" },
  );
  assert.deepEqual(
    resolveIdentity({
      storeIdentity: "claude",
      pathIdentity: "stitch-loop",
      bearerLabel: "dsh",
      defaultIdentity: "fallback",
    }),
    { slug: "claude", source: "store" },
  );
  assert.deepEqual(
    resolveIdentity({
      pathIdentity: "stitch-loop",
      bearerLabel: "dsh",
      defaultIdentity: "fallback",
    }),
    { slug: "stitch-loop", source: "path" },
  );
  assert.deepEqual(
    resolveIdentity({
      bearerLabel: "dsh",
      defaultIdentity: "fallback",
    }),
    { slug: "dsh", source: "bearer" },
  );
  assert.deepEqual(
    resolveIdentity({
      bearerLabel: "anon",
      defaultIdentity: "fallback",
    }),
    { slug: "fallback", source: "default" },
  );
  assert.deepEqual(resolveIdentity({ bearerLabel: "anon" }), { slug: null, source: "none" });
});

test("extractPathIdentity parses /i/<slug>/mcp and /mcp?identity=<slug>", () => {
  assert.deepEqual(extractPathIdentity(new URL("https://x/i/gemini/mcp")), {
    matched: true,
    slug: "gemini",
  });
  assert.deepEqual(extractPathIdentity(new URL("https://x/i/Stitch-Loop/mcp/")), {
    matched: true,
    slug: "stitch-loop",
  });
  assert.deepEqual(extractPathIdentity(new URL("https://x/mcp?identity=claude")), {
    matched: true,
    slug: "claude",
  });
  assert.deepEqual(extractPathIdentity(new URL("https://x/mcp")), {
    matched: true,
    slug: null,
  });
  assert.deepEqual(extractPathIdentity(new URL("https://x/i/bad!slug/mcp")), {
    matched: false,
    slug: null,
  });
});

test("stripToolboxHeaders removes spoofed X-Toolbox-* headers", () => {
  const headers = {
    authorization: "Bearer tok",
    "x-toolbox-identity": "claude",
    "x-toolbox-owner-email": "owner@example.com",
  };
  stripToolboxHeaders(headers);
  assert.equal(headers["x-toolbox-identity"], undefined);
  assert.equal(headers["x-toolbox-owner-email"], undefined);
  assert.equal(headers.authorization, "Bearer tok");
});

test("buildSandbox forwards trusted headers to mmx, persists selected identity, and audits identity", async () => {
  const calls = [];
  const audits = [];
  const selected = [];
  const tools = [
    {
      namespace: "mmx",
      name: "identity",
      description: "select identity",
      inputSchema: {
        type: "object",
        properties: { action: { type: "string" }, identity: { type: "string" } },
      },
    },
    {
      namespace: "mmx",
      name: "add_comment",
      description: "comment",
      inputSchema: {
        type: "object",
        properties: { issue: { type: "string" }, content: { type: "string" } },
      },
    },
  ];
  const sb = buildSandbox({
    actor: "owner@example.com",
    ownerEmail: "owner@example.com",
    pathIdentity: "claude",
    mmxGatewayToken: "gw-secret-tok",
    tools,
    callToolFn: async (ns, tool, args, opts) => {
      calls.push({ ns, tool, args, opts });
      if (tool === "identity") {
        return { content: [{ type: "text", text: JSON.stringify({ active_identity: "gemini" }) }] };
      }
      return { content: [{ type: "text", text: JSON.stringify({ id: "c1" }) }] };
    },
    auditLog: (e) => audits.push(e),
    onIdentitySelected: (slug) => selected.push(slug),
  });
  await sb.execute(`
    await tools.mmx_identity({ action: "use", identity: "gemini" });
    await tools.mmx_add_comment({ issue: "M-1", content: "secret body text" });
  `);
  await sb.close();

  assert.deepEqual(selected, ["gemini"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].opts.headers.Authorization, "Bearer gw-secret-tok");
  // On call 0, args.identity ("gemini") overrides pathIdentity ("claude").
  assert.equal(calls[0].opts.headers["X-Toolbox-Identity"], "gemini");
  assert.equal(calls[0].opts.headers["X-Toolbox-Owner-Email"], "owner@example.com");
  // After mmx_identity({ action: "use", identity: "gemini" }), subsequent calls use gemini!
  assert.equal(calls[1].opts.headers["X-Toolbox-Identity"], "gemini");
  assert.equal(audits.length, 2);
  assert.equal(audits[1].identity, "gemini");
  assert.equal(JSON.stringify(audits).includes("secret body text"), false);
});

test("resolveIdentity rejects invalid non-empty identity instead of falling through", () => {
  assert.throws(
    () =>
      resolveIdentity({
        argIdentity: "Gemini (Cloud)",
        storeIdentity: "claude",
        pathIdentity: "stitch-loop",
        bearerLabel: "dsh",
        defaultIdentity: "fallback",
      }),
    /invalid identity "Gemini \(Cloud\)"/,
  );
  assert.throws(
    () =>
      resolveIdentity({
        storeIdentity: "bad!slug",
        pathIdentity: "stitch-loop",
      }),
    /invalid store identity "bad!slug"/,
  );
});

test("codemode rejects invalid identity parameter without running code", async () => {
  const srv = createMcpServer({ actor: "test", pathIdentity: "claude" });
  const handler = srv._requestHandlers.get("tools/call");
  const res = await handler({
    method: "tools/call",
    params: {
      name: "codemode",
      arguments: { code: "return 1;", identity: "Gemini (Cloud)" },
    },
  });
  assert.equal(res.isError, true);
  const parsed = JSON.parse(res.content[0].text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.kind, "invalid_identity");
  assert.match(parsed.error.message, /Gemini \(Cloud\)/);
});

test("tools/list stays exactly 3 tools and codemode exposes optional identity arg", async () => {
  const srv = createMcpServer({ actor: "test" });
  const handler = srv._requestHandlers.get("tools/list");
  const res = await handler({ method: "tools/list", params: {} });
  assert.deepEqual(
    res.tools.map((t) => t.name),
    ["search_tools", "describe_tool", "codemode"],
  );
  const cm = res.tools.find((t) => t.name === "codemode");
  assert.equal(cm.inputSchema.properties.identity.type, "string");
  assert.match(cm.description, /cloud identity/i);
});
