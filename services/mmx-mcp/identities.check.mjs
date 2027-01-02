// Run: npm test (node --test; named .check so the repo vitest run skips it).
// Covers M-1385: cloud identity registry, AsyncLocalStorage isolation,
// fail-closed unbound writes, legacy claude-arc compatibility, mmx_identity
// list/current/use, no plaintext mag_ token leakage, and mutation helpers.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-identities-"));
const regFile = path.join(tmpDir, "identities.json");
process.env.MMX_IDENTITIES_FILE = regFile;
process.env.MULTICA_WORKSPACE_ID = "ws-moct";
process.env.MULTICA_AGENT_TOKEN = "mag_legacy_claude_arc_secret_123456";
process.env.MULTICA_AGENT_ID = "agent-arc-000";
process.env.MULTICA_TOKEN = "mul_owner_pat_secret";
process.env.MULTICA_URL = "http://127.0.0.1:1";

const ids = await import("./identities.mjs");
const writes = await import("./writes.mjs");
const idTool = ids.IDENTITY_TOOLS.find((t) => t.def.name === "identity");
const ws = { id: "ws-moct", slug: "moct" };

function resetFile() {
  try {
    fs.unlinkSync(regFile);
  } catch {}
  ids.resetRegistryCache();
}

test("legacy fallback works when registry file is absent and not via gateway", () => {
  resetFile();
  const r = ids.resolveActiveIdentity(ws);
  assert.equal(r.slug, "claude-arc");
  assert.equal(r.source, "legacy");
  assert.equal(writes.writeIdentityProblem(ws), "");
});

test("registerIdentity writes 0600 atomic JSON and redacts plaintext mag_ tokens", () => {
  resetFile();
  const soon = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString();
  const out = ids.registerIdentity({
    slug: "gemini",
    display_name: "Gemini (Cloud)",
    provider: "google",
    mode: "created",
    workspaces: {
      "ws-moct": {
        agent_id: "11111111-1111-1111-1111-111111111111",
        agent_name: "Gemini (Cloud)",
        subtype: "external",
        token: "mag_gemini_super_secret_token_xyz",
        expires_at: soon,
      },
    },
  });
  const mode = fs.statSync(regFile).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(out.slug, "gemini");
  assert.equal(out.expiring_soon, true);
  assert.equal(JSON.stringify(out).includes("mag_gemini_super_secret_token_xyz"), false);
  assert.match(out.token_prefix, /^mag_gemini/);
});

test("direct callers keep legacy claude-arc once identities are registered; gateway stays fail-closed", () => {
  // gemini is registered from previous test
  const direct = ids.resolveActiveIdentity(ws);
  assert.equal(direct.slug, "claude-arc");
  assert.equal(direct.source, "legacy");
  assert.equal(writes.writeIdentityProblem(ws), "");

  const gw = ids.runWithIdentity({ viaGateway: true, resolutionSource: "none" }, () => ({
    resolved: ids.resolveActiveIdentity(ws),
    problem: writes.writeIdentityProblem(ws),
  }));
  assert.equal(gw.resolved.slug, null);
  assert.equal(gw.resolved.source, "none");
  assert.match(gw.problem, /no cloud identity selected/);
  assert.match(gw.problem, /gemini/);
  assert.match(gw.problem, /mmx_identity/);
  assert.match(gw.problem, /Claude Arc are not used as a fallback/);
});

test("writes.api allows GET reads for unbound gateway callers but fails closed on writes", async () => {
  const http = await import("node:http");
  const received = [];
  const fake = http.createServer((req, res) => {
    received.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const prevUrl = (await import("./status.mjs")).cfg.url;
  (await import("./status.mjs")).cfg.url = `http://127.0.0.1:${fake.address().port}`;
  try {
    const res = await ids.runWithIdentity({ viaGateway: true, resolutionSource: "none" }, () =>
      writes.api("GET", "/api/projects", undefined, {}, { allowOwnerRead: true }),
    );
    assert.deepEqual(res, { ok: true });
    assert.equal(received.length, 1);
    assert.equal(received[0].auth, "Bearer mul_owner_pat_secret");

    await assert.rejects(
      ids.runWithIdentity({ viaGateway: true, resolutionSource: "none" }, () =>
        writes.api("POST", "/api/issues", { title: "nope" }),
      ),
      /no cloud identity selected/,
    );
    assert.equal(received.length, 1); // POST was never sent
  } finally {
    (await import("./status.mjs")).cfg.url = prevUrl;
    fake.close();
  }
});

test("unknown explicit identity fails closed listing registered slugs", () => {
  const problem = ids.runWithIdentity(
    { identitySlug: "nonexistent", resolutionSource: "path" },
    () => writes.writeIdentityProblem(ws),
  );
  assert.match(problem, /unknown cloud identity "nonexistent"/);
  assert.match(problem, /gemini/);
});

test("AsyncLocalStorage isolates concurrent identities safely", async () => {
  ids.registerIdentity({
    slug: "stitch-loop",
    display_name: "Stitch Loop",
    provider: "stitch",
    workspaces: {
      "ws-moct": {
        agent_id: "22222222-2222-2222-2222-222222222222",
        token: "mag_stitch_secret_token_abc",
      },
    },
  });
  const results = await Promise.all([
    ids.runWithIdentity({ identitySlug: "gemini", resolutionSource: "path" }, async () => {
      await new Promise((r) => setTimeout(r, 15));
      return ids.resolveActiveIdentity(ws).wsEntry.agent_id;
    }),
    ids.runWithIdentity({ identitySlug: "stitch-loop", resolutionSource: "path" }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return ids.resolveActiveIdentity(ws).wsEntry.agent_id;
    }),
  ]);
  assert.deepEqual(results, [
    "11111111-1111-1111-1111-111111111111",
    "22222222-2222-2222-2222-222222222222",
  ]);
});

test("mmx_identity list, current, and use work without leaking tokens", async () => {
  const listed = await idTool.run({ action: "list" }, { workspace: ws });
  assert.ok(listed.identities.some((i) => i.slug === "gemini"));
  assert.ok(listed.identities.some((i) => i.slug === "stitch-loop"));
  const json = JSON.stringify(listed);
  assert.equal(json.includes("mag_gemini_super_secret_token_xyz"), false);
  assert.equal(json.includes("mag_stitch_secret_token_abc"), false);

  const used = await idTool.run({ action: "use", identity: "gemini" }, { workspace: ws });
  assert.equal(used.active_identity, "gemini");
  assert.equal(used.agent_id, "11111111-1111-1111-1111-111111111111");
  assert.equal(used.moct_expert_id, "multica:agent:11111111-1111-1111-1111-111111111111");
  assert.equal(JSON.stringify(used).includes("mag_gemini_super_secret_token_xyz"), false);

  const cur = await ids.runWithIdentity(
    { identitySlug: "stitch-loop", resolutionSource: "path" },
    () => idTool.run({ action: "current" }, { workspace: ws }),
  );
  assert.equal(cur.active_identity, "stitch-loop");
  assert.equal(cur.resolution_source, "path");
  assert.equal(cur.valid_token, true);
});

test("rotateIdentityToken, expired token rejection, and removeIdentity work", () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  ids.rotateIdentityToken("gemini", "ws-moct", {
    token: "mag_gemini_expired_token_999",
    expires_at: past,
  });
  const problem = ids.runWithIdentity({ identitySlug: "gemini", resolutionSource: "path" }, () =>
    writes.writeIdentityProblem(ws),
  );
  assert.match(problem, /expired at/);
  const rem = ids.removeIdentity("stitch-loop");
  assert.deepEqual(rem, { removed: "stitch-loop" });
  assert.equal(ids.getIdentity("stitch-loop"), null);
  assert.throws(() => ids.removeIdentity("claude-arc"), /built-in legacy/);
});

test("setDefaultIdentity resolves when no explicit identity is set", () => {
  ids.setDefaultIdentity("gemini");
  const r = ids.resolveActiveIdentity(ws);
  assert.equal(r.slug, "gemini");
  assert.equal(r.source, "default");
  ids.setDefaultIdentity(null);
});

test("server.mjs moctFor fails closed on memory writes for unbound gateway and unknown slugs while keeping reads working", async () => {
  const { spawn } = await import("node:child_process");
  const http = await import("node:http");
  const fakeBin = path.join(tmpDir, "multica-moct-fake");
  fs.writeFileSync(
    fakeBin,
    `#!${process.execPath}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    let result;
    if (req.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "moct", version: "0" } };
    else if (req.method === "tools/list") result = { tools: [
      { name: "memory_search", description: "Search", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { q: { type: "string" } } } },
      { name: "memory_note", description: "Write", annotations: { readOnlyHint: false }, inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    ] };
    else if (req.method === "tools/call") result = {
      content: [{ type: "text", text: JSON.stringify({
        tool: req.params.name,
        expert: process.env.MOCT_EXPERT_ID || null,
        teamToken: process.env.MOCT_TEAM_TOKEN || null,
      }) }],
    };
    else result = {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  }
});
`,
  );
  fs.chmodSync(fakeBin, 0o755);

  const fakeMultica = http.createServer((req, res) => {
    if (req.url === "/api/workspaces") {
      return res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify([{ id: "ws-moct", slug: "moct", name: "MOCT", issue_prefix: "M" }]));
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => fakeMultica.listen(0, "127.0.0.1", r));

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: import.meta.dirname,
    env: {
      PATH: process.env.PATH,
      HOST: "127.0.0.1",
      PORT: "0",
      MULTICA_URL: `http://127.0.0.1:${fakeMultica.address().port}`,
      MULTICA_TOKEN: "mul_owner_pat_secret",
      MULTICA_WORKSPACE_ID: "ws-moct",
      MULTICA_MCP_URL: "http://127.0.0.1:9/mcp",
      MULTICA_AGENT_TOKEN: "mag_legacy_claude_arc_secret_123456",
      MULTICA_BIN: fakeBin,
      MMX_GATEWAY_SERVICE_TOKEN: "gw-test-token",
      MMX_CLIENT_TOKENS: JSON.stringify({ direct: "direct-test-token-0123456789abcdef01234567" }),
      MMX_IDENTITIES_FILE: regFile,
      MOCT_BASE_URL: "http://127.0.0.1:9",
      MOCT_EXPERT_ID: "multica:agent:arc-home",
      MOCT_TEAM_TOKEN: "arc-home-team-token",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const port = await new Promise((resolve, reject) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => reject(new Error(`server did not start: ${err}`)), 8000);
      child.stdout.on("data", (d) => {
        out += d;
        const m = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(out);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.stderr.on("data", (d) => (err += d));
      child.on("exit", (code) => reject(new Error(`server exited ${code}: ${err}`)));
    });
    const base = `http://127.0.0.1:${port}/mcp`;
    const call = async (name, args, extraHeaders = {}) => {
      const res = await fetch(base, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          Authorization: "Bearer gw-test-token",
          ...extraHeaders,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const body = await res.json();
      if (body.error) throw new Error(body.error.message);
      return body.result;
    };

    // Unbound gateway call: read works without Claude Arc's team token; write fails closed.
    const unboundRead = await call("memory_search", { q: "x" });
    assert.equal(unboundRead.isError, undefined, JSON.stringify(unboundRead));
    assert.equal(JSON.parse(unboundRead.content[0].text).teamToken, null);
    const unboundWrite = await call("memory_note", { text: "secret" });
    assert.equal(unboundWrite.isError, true);
    assert.match(unboundWrite.content[0].text, /no cloud identity selected/);

    // Unknown identity slug (e.g. bearer label "dsh"): read works with no team token; write fails closed.
    const dshRead = await call("memory_search", { q: "x" }, { "X-Toolbox-Identity": "dsh" });
    assert.equal(dshRead.isError, undefined, JSON.stringify(dshRead));
    assert.equal(JSON.parse(dshRead.content[0].text).teamToken, null);
    const dshWrite = await call("memory_note", { text: "secret" }, { "X-Toolbox-Identity": "dsh" });
    assert.equal(dshWrite.isError, true);
    assert.match(dshWrite.content[0].text, /unknown cloud identity "dsh"/);

    // Direct (non-gateway) call keeps legacy Claude Arc team token.
    const directRes = await fetch(base, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        Authorization: "Bearer direct-test-token-0123456789abcdef01234567",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_note", arguments: { text: "legacy" } },
      }),
    });
    const directBody = await directRes.json();
    assert.equal(directBody.result.isError, undefined, JSON.stringify(directBody.result));
    assert.equal(JSON.parse(directBody.result.content[0].text).teamToken, "arc-home-team-token");
  } finally {
    child.kill("SIGTERM");
    fakeMultica.close();
  }
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
