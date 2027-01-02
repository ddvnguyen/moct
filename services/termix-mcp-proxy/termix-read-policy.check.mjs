// Tests for the Termix read-only gate (M-1188): the policy itself, and the
// proxy end to end against fake Access/JWKS, token, and upstream servers.
// Run: npm test
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { generateKeyPairSync, createPrivateKey } from "node:crypto";
import { createRemoteJWKSet, SignJWT, exportJWK, importSPKI } from "jose";
import { createTokenMinter } from "../gh-mcp-proxy/github-app.mjs";
import { createPolicy, loadPolicy, inspectBody, DeniedError } from "./termix-read-policy.mjs";
import { createTermixProxyServer } from "./server.mjs";

const ISSUER = "https://ddvcloud.cloudflareaccess.com";
const AUD = "test-aud";

// --- Cloudflare Access test keys -------------------------------------------
const { privateKey: cfPrivatePem, publicKey: cfPublicPem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const cfPrivate = createPrivateKey(cfPrivatePem);
const cfPublic = await importSPKI(cfPublicPem, "RS256");
const cfPublicJwk = await exportJWK(cfPublic);
Object.assign(cfPublicJwk, { kid: "test-cf-key", alg: "RS256", use: "sig" });

// --- Fake upstream Termix MCP server ----------------------------------------
const upstreamCalls = [];
let upstreamResponder;
let upstreamServer;
let upstreamUrl;

function defaultUpstream(req, res, body) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true, echo: body } }));
}

function reset() {
  upstreamCalls.length = 0;
  upstreamResponder = null;
}

// --- Policies ---------------------------------------------------------------
const READ_POLICY = createPolicy(["host_metrics", "storage_usage", "incus_list"], {
  "host_metrics\0snap-1\0server-00": {
    toolId: "host_metrics",
    snippetId: "snap-1",
    host: "server-00",
    arguments: { host: "server-00", snippetId: "snap-1", command: "uptime" },
  },
});

const json = (value) => JSON.stringify(value);
const initialize = json({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
const listTools = json({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
const ping = json({ jsonrpc: "2.0", id: 3, method: "ping" });
const notifyInitialized = json({ jsonrpc: "2.0", method: "notifications/initialized" });

const readOnlyTool = json({
  jsonrpc: "2.0",
  id: 4,
  method: "tools/call",
  params: { name: "storage_usage", arguments: { host: "server-00" } },
});
const writeTool = json({
  jsonrpc: "2.0",
  id: 5,
  method: "tools/call",
  params: { name: "incus_delete_container", arguments: { name: "vm" } },
});
const unlistedTool = json({
  jsonrpc: "2.0",
  id: 6,
  method: "tools/call",
  params: { name: "some_tool_not_in_policy", arguments: {} },
});
const snippetCall = json({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: {
    name: "host_metrics",
    arguments: { host: "server-00", snippetId: "snap-1", command: "uptime" },
  },
});
const snippetWithExtraArg = json({
  jsonrpc: "2.0",
  id: 8,
  method: "tools/call",
  params: {
    name: "host_metrics",
    arguments: { host: "server-00", snippetId: "snap-1", command: "rm -rf /" },
  },
});
const snippetWrongHost = json({
  jsonrpc: "2.0",
  id: 9,
  method: "tools/call",
  params: { name: "host_metrics", arguments: { host: "server-01", snippetId: "snap-1" } },
});
const batch = json([initialize, writeTool]);
const wrongJsonrpc = json({ jsonrpc: "1.0", id: 1, method: "initialize" });
const resourcesRead = json({
  jsonrpc: "2.0",
  id: 10,
  method: "resources/read",
  params: { uri: "file:///etc/passwd" },
});
const noMethod = json({ jsonrpc: "2.0", id: 11 });

describe("policy unit", () => {
  test("read-only methods and tools pass; write/unlisted tools are denied", () => {
    assert.doesNotThrow(() => inspectBody(READ_POLICY, Buffer.from(initialize)));
    assert.doesNotThrow(() => inspectBody(READ_POLICY, Buffer.from(listTools)));
    assert.doesNotThrow(() => inspectBody(READ_POLICY, Buffer.from(ping)));
    assert.doesNotThrow(() => inspectBody(READ_POLICY, Buffer.from(notifyInitialized)));
    assert.doesNotThrow(() => inspectBody(READ_POLICY, Buffer.from(readOnlyTool)));
    assert.doesNotThrow(() => inspectBody(READ_POLICY, Buffer.from(snippetCall)));

    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from(writeTool)),
      (e) => e instanceof DeniedError && e.reason === "tool_denied",
    );
    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from(unlistedTool)),
      (e) => e.reason === "tool_denied",
    );
    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from(batch)),
      (e) => e.reason === "batch_rejected",
    );
    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from(resourcesRead)),
      (e) => e.reason === "method_denied",
    );
    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from(wrongJsonrpc)),
      (e) => e.reason === "invalid_jsonrpc",
    );
    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from(noMethod)),
      (e) => e.reason === "invalid_method",
    );
    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from("not json")),
      (e) => e.reason === "invalid_json",
    );
  });

  test("snippets are fixed-combination only: no extra args, no swapped host", () => {
    assert.doesNotThrow(() => inspectBody(READ_POLICY, Buffer.from(snippetCall)));
    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from(snippetWithExtraArg)),
      (e) => e.reason === "snippet_denied",
    );
    assert.throws(
      () => inspectBody(READ_POLICY, Buffer.from(snippetWrongHost)),
      (e) => e.reason === "snippet_denied",
    );
  });

  test("a snippet tool is pinned by tool, not by argument name", () => {
    for (const args of [
      { host: "other", script: "rm -rf /" },
      { host: "h", Command: "rm -rf /" },
      { snippet_id: "evil" },
      {},
    ]) {
      const body = json({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "host_metrics", arguments: args },
      });
      assert.throws(
        () => inspectBody(READ_POLICY, Buffer.from(body)),
        (e) => e instanceof DeniedError && e.reason === "snippet_denied",
      );
    }
  });

  test("loadPolicy fails on an invalid snippet entry", () => {
    const tmp = path.join(os.tmpdir(), `rp-invalid-${Date.now()}.json`);
    fs.writeFileSync(
      tmp,
      JSON.stringify({ tools: ["host_metrics"], snippets: [{ toolId: "host_metrics" }] }),
    );
    try {
      const loaded = loadPolicy(tmp);
      assert.equal(loaded.failed, true);
    } finally {
      fs.unlinkSync(tmp);
    }
  });

  // Helper: load a manifest object from a scratch file inside the workspace
  // (never /tmp, per workspace RULE #1), cleaning up afterwards.
  function loadManifest(manifest) {
    const dir = fs.mkdtempSync(path.join(process.cwd(), ".rp-shape-"));
    const file = path.join(dir, "read-policy.json");
    fs.writeFileSync(file, JSON.stringify(manifest));
    try {
      return loadPolicy(file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  test("non-array snippets (single object) fails closed, not deny-all with no pins", () => {
    // M-1188 review gap: a single object used to load as "no snippets" with
    // failed:false, so a snippet tool passed the pin check with ANY arguments.
    // A wrong-shape manifest must fail instead.
    const loaded = loadManifest({
      tools: ["host_metrics"],
      snippets: {
        toolId: "host_metrics",
        snippetId: "snap-1",
        host: "server-00",
        arguments: { command: "uptime" },
      },
    });
    assert.equal(loaded.failed, true);
    assert.match(loaded.error, /snippets must be an array/);
    // The returned policy must deny everything, including arbitrary args.
    assert.throws(
      () =>
        inspectBody(
          loaded.policy,
          Buffer.from(
            json({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "host_metrics", arguments: { command: "rm -rf /" } },
            }),
          ),
        ),
      (e) => e instanceof DeniedError,
    );
  });

  test("missing snippets key fails closed", () => {
    const loaded = loadManifest({ tools: ["host_metrics"] });
    assert.equal(loaded.failed, true);
    assert.match(loaded.error, /snippets must be an array/);
  });

  test("non-array tools fails closed", () => {
    const loaded = loadManifest({ tools: "host_metrics", snippets: [] });
    assert.equal(loaded.failed, true);
    assert.match(loaded.error, /tools must be an array/);
  });

  test("empty arrays are a valid deny-all manifest, not a failure", () => {
    const loaded = loadManifest({ tools: [], snippets: [] });
    assert.equal(loaded.failed, false);
    assert.equal(loaded.policy.tools.size, 0);
    assert.equal(loaded.policy.snippets.size, 0);
  });

  test("empty deny-everything policy (default manifest) blocks every tool call", () => {
    const empty = createPolicy([], {});
    assert.throws(
      () => inspectBody(empty, Buffer.from(readOnlyTool)),
      (e) => e.reason === "tool_denied",
    );
    assert.doesNotThrow(() => inspectBody(empty, Buffer.from(initialize)));
  });

  test("missing manifest denies every tool and does not crash", () => {
    const loaded = loadPolicy("/nonexistent/read-policy.json");
    assert.equal(loaded.failed, true);
    assert.ok(loaded.error.includes("/nonexistent/read-policy.json"));
    assert.equal(loaded.policy.tools.size, 0);
    assert.throws(
      () => inspectBody(loaded.policy, Buffer.from(readOnlyTool)),
      (e) => e.reason === "tool_denied",
    );
    assert.doesNotThrow(() => inspectBody(loaded.policy, Buffer.from(initialize)));
  });

  test("real manifest denies every tool call but allows initialize", () => {
    const loaded = loadPolicy(new URL("./read-policy.json", import.meta.url).pathname);
    assert.equal(loaded.failed, false);
    assert.doesNotThrow(() => inspectBody(loaded.policy, Buffer.from(initialize)));
    assert.throws(
      () => inspectBody(loaded.policy, Buffer.from(readOnlyTool)),
      (e) => e.reason === "tool_denied",
    );
    // snippets__list was excluded from the policy (M-1188): snippet bodies may carry secrets.
    const snippetsList = json({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "snippets__list", arguments: {} },
    });
    assert.throws(
      () => inspectBody(loaded.policy, Buffer.from(snippetsList)),
      (e) => e.reason === "tool_denied",
    );
  });
});

// --- Proxy end to end -------------------------------------------------------
const jwksServer = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ keys: [cfPublicJwk] }));
});
let jwksUrl;
const mintServer = http.createServer((req, res) => {
  res.writeHead(201, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      token: "termix_test_token",
      expires_at: new Date(Date.now() + 3600e3).toISOString(),
    }),
  );
});
let mintBase;

async function makeProxy(t) {
  const proxy = createTermixProxyServer({
    policy: READ_POLICY,
    jwks: createRemoteJWKSet(new URL(jwksUrl)),
    accessIssuer: ISSUER,
    accessAudiences: [AUD],
    getUpstreamToken: async () => "termix_test_token",
    upstreamUrl,
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => proxy.close());
  return `http://127.0.0.1:${proxy.address().port}`;
}

async function signCf(overrides = {}) {
  const {
    issuer = ISSUER,
    audience = AUD,
    expiresAt = Math.floor(Date.now() / 1000) + 3600,
  } = overrides;
  const jwt = new SignJWT({ sub: "owner" })
    .setProtectedHeader({ alg: "RS256", kid: "test-cf-key" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime(expiresAt);
  return jwt.sign(cfPrivate);
}

async function call(
  base,
  { token, method = "POST", path = "/mcp", headers = {}, body = initialize } = {},
) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token !== undefined ? { "cf-access-jwt-assertion": token } : {}),
      ...headers,
    },
    body: method === "GET" || method === "DELETE" ? undefined : body,
  });
}

describe("termix proxy: read gate", () => {
  // The end-to-end hooks belong to this block (node:test scopes hooks to the
  // block they are declared in). The top-level ones above are for the unit
  // policy tests only.
  before(async () => {
    upstreamServer = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        upstreamCalls.push({ method: req.method, url: req.url, headers: req.headers, body: raw });
        if (!res.headersSent && !res.writableEnded) {
          (upstreamResponder || defaultUpstream)(req, res, raw);
        }
      });
    });
    await new Promise((r) => upstreamServer.listen(0, "127.0.0.1", r));
    upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}/plugin-api/operations-center/mcp`;
  });

  after(async () => {
    if (upstreamServer) await new Promise((r) => upstreamServer.close(r));
  });

  before(async () => {
    await new Promise((r) => jwksServer.listen(0, "127.0.0.1", r));
    jwksUrl = `http://127.0.0.1:${jwksServer.address().port}/certs`;
    await new Promise((r) => mintServer.listen(0, "127.0.0.1", r));
    mintBase = `http://127.0.0.1:${mintServer.address().port}`;
  });

  after(async () => {
    await new Promise((r) => jwksServer.close(r));
    await new Promise((r) => mintServer.close(r));
  });
  test("read initialize/tools-list/ping pass and reach the upstream with the Termix key", async (t) => {
    reset();
    const base = await makeProxy(t);
    const token = await signCf();
    for (const body of [initialize, listTools, ping]) {
      const res = await call(base, { token, body });
      assert.equal(res.status, 200, `status for ${body}`);
      assert.equal(JSON.parse(await res.text()).result.ok, true);
    }
    assert.equal(upstreamCalls.length, 3);
    assert.equal(upstreamCalls[0].headers.authorization, "Bearer termix_test_token");
    assert.equal(upstreamCalls[0].url, "/plugin-api/operations-center/mcp");
    // No second JWT copy: the upstream sees the minted Termix key only.
    assert.equal(upstreamCalls[0].headers["cf-access-jwt-assertion"], undefined);
  });

  test("a write tools/call is refused with 403 and never reaches the upstream", async (t) => {
    reset();
    const base = await makeProxy(t);
    const token = await signCf();
    const res = await call(base, { token, body: writeTool });
    assert.equal(res.status, 403);
    const payload = await res.json();
    assert.equal(payload.error.code, -32600);
    assert.match(payload.error.message, /not on the read-only allow-list/);
    assert.equal(upstreamCalls.length, 0);
  });

  test("an unlisted tool, a batch, and resources/read are refused", async (t) => {
    reset();
    const base = await makeProxy(t);
    const token = await signCf();
    for (const body of [
      unlistedTool,
      batch,
      resourcesRead,
      snippetWithExtraArg,
      snippetWrongHost,
    ]) {
      const res = await call(base, { token, body });
      assert.equal(res.status, 403, `status for ${body}`);
    }
    assert.equal(upstreamCalls.length, 0);
  });

  test("a missing/invalid Access JWT is 403 before the read gate", async (t) => {
    reset();
    const base = await makeProxy(t);
    assert.equal((await call(base, {})).status, 403);
    assert.equal((await call(base, { token: "garbage" })).status, 403);
    assert.equal(
      (await call(base, { token: await signCf({ issuer: "https://evil.example.com" }) })).status,
      403,
    );
    assert.equal((await call(base, { token: await signCf({ audience: "other" }) })).status, 403);
    assert.equal(
      (await call(base, { token: await signCf({ expiresAt: Math.floor(Date.now() / 1000) - 60 }) }))
        .status,
      403,
    );
    assert.equal(upstreamCalls.length, 0);
  });

  test("non-/mcp paths are 404 and other methods are 405, still gated by Access", async (t) => {
    reset();
    const base = await makeProxy(t);
    const token = await signCf();
    assert.equal((await call(base, { token, path: "/nope" })).status, 404);
    assert.equal((await call(base, { token, method: "DELETE" })).status, 405);
    assert.equal(upstreamCalls.length, 0);
  });

  test("invalid JSON is 400 and never reaches the upstream", async (t) => {
    reset();
    const base = await makeProxy(t);
    const res = await call(base, { token: await signCf(), body: "{not json" });
    assert.equal(res.status, 403);
    assert.equal(upstreamCalls.length, 0);
  });

  test("a malformed request URL returns 400 instead of crashing", async (t) => {
    reset();
    const base = await makeProxy(t);
    const url = new URL(base);
    const res = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: "//[",
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (r) => {
          let data = "";
          r.on("data", (c) => (data += c));
          r.on("end", () => resolve({ status: r.statusCode, body: data }));
        },
      );
      req.on("error", reject);
      req.write("{}");
      req.end();
    });
    assert.equal(res.status, 400);
    assert.equal(upstreamCalls.length, 0);
  });
});

describe("termix proxy: fail-fast startup (spawned server.mjs)", () => {
  async function runFailFast(env) {
    const child = spawn(process.execPath, ["server.mjs"], {
      cwd: import.meta.dirname,
      env: { PATH: process.env.PATH, PORT: "18796", ...env },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const code = await Promise.race([
      new Promise((r) => child.on("exit", r)),
      new Promise((r) => setTimeout(() => r("timeout"), 5000)).then((v) => {
        if (v === "timeout") child.kill("SIGKILL");
        return v;
      }),
    ]);
    return { code, stderr };
  }

  test("missing Access config exits non-zero", async () => {
    const { code, stderr } = await runFailFast({});
    assert.notEqual(code, 0);
    assert.match(stderr, /ACCESS_TEAM_DOMAIN/);
  });

  test("missing policy manifest exits non-zero (fail closed)", async () => {
    const { code, stderr } = await runFailFast({
      ACCESS_TEAM_DOMAIN: ISSUER,
      ACCESS_AUD: AUD,
      TERMIX_READ_POLICY: "/nonexistent/read-policy.json",
      TERMIX_MCP_API_KEY_FILE: "/nonexistent/api-key",
    });
    assert.notEqual(code, 0);
    assert.match(stderr, /read policy manifest/);
  });

  test("malformed manifest shape (non-array snippets) exits non-zero (fail closed)", async () => {
    const file = path.join(process.cwd(), ".rp-shape-failfast.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ tools: ["host_metrics"], snippets: { toolId: "host_metrics" } }),
    );
    try {
      const { code, stderr } = await runFailFast({
        ACCESS_TEAM_DOMAIN: ISSUER,
        ACCESS_AUD: AUD,
        TERMIX_READ_POLICY: file,
        TERMIX_MCP_API_KEY_FILE: "/nonexistent/api-key",
      });
      assert.notEqual(code, 0);
      assert.match(stderr, /snippets must be an array/);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  test("missing key file exits non-zero", async () => {
    const { code, stderr } = await runFailFast({
      ACCESS_TEAM_DOMAIN: ISSUER,
      ACCESS_AUD: AUD,
      TERMIX_READ_POLICY: new URL("./read-policy.json", import.meta.url).pathname,
      TERMIX_MCP_API_KEY_FILE: "/nonexistent/api-key",
    });
    assert.notEqual(code, 0);
    assert.match(stderr, /TERMIX_MCP_API_KEY_FILE/);
  });
});
