// End-to-end tests for server.mjs against a fake Cloudflare JWKS, a fake
// GitHub App API (token minting), and a fake upstream MCP server.
// Run: npm test
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { createRemoteJWKSet, SignJWT, generateKeyPair, exportJWK } from "jose";
import { createTokenMinter, DEFAULT_PERMISSIONS } from "./github-app.mjs";
import { createProxyServer } from "./server.mjs";

const ISSUER = "https://ddvcloud.cloudflareaccess.com";
const AUD = "98c5eec4450de326e6ca966acc60531903e2d2971973178308a950180f636267";

// --- Cloudflare Access test keys -------------------------------------------
const { privateKey: cfPrivate, publicKey: cfPublic } = await generateKeyPair("RS256");
const cfPublicJwk = await exportJWK(cfPublic);
Object.assign(cfPublicJwk, { kid: "test-cf-key", alg: "RS256", use: "sig" });

// --- GitHub App test key ------------------------------------------------------
const { privateKey: ghPrivatePem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

// --- Fake servers --------------------------------------------------------------
const state = {};
let jwksServer, mintServer, upstreamServer;
let jwksUrl, mintBase, upstreamUrl;

function defaultMint(req, res, body) {
  state.mintSeq = (state.mintSeq || 0) + 1;
  res.writeHead(201, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      token: `ghs_test_${state.mintSeq}`,
      expires_at: new Date(Date.now() + 3600e3).toISOString(),
      permissions: body.permissions,
      repositories: (body.repositories || []).map((name) => ({
        name,
        owner: { login: "ddvnguyen" },
      })),
    }),
  );
}

function defaultUpstream(req, res, body) {
  res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "sess-1" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
}

before(async () => {
  jwksServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [cfPublicJwk] }));
  });
  mintServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {}
      state.mintCalls.push({ url: req.url, headers: req.headers, body });
      (state.mintResponder || defaultMint)(req, res, body);
    });
  });
  upstreamServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      state.upstreamCalls.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw,
      });
      (state.upstreamResponder || defaultUpstream)(req, res, raw);
    });
  });
  await Promise.all([
    new Promise((r) => jwksServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => mintServer.listen(0, "127.0.0.1", r)),
    new Promise((r) => upstreamServer.listen(0, "127.0.0.1", r)),
  ]);
  jwksUrl = `http://127.0.0.1:${jwksServer.address().port}/certs`;
  mintBase = `http://127.0.0.1:${mintServer.address().port}`;
  upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}/mcp/x/all`;
});

after(async () => {
  await Promise.all([
    new Promise((r) => jwksServer.close(r)),
    new Promise((r) => mintServer.close(r)),
    new Promise((r) => upstreamServer.close(r)),
  ]);
});

function reset({ mintResponder, upstreamResponder } = {}) {
  state.mintCalls = [];
  state.upstreamCalls = [];
  state.mintSeq = 0;
  state.mintResponder = mintResponder || null;
  state.upstreamResponder = upstreamResponder || null;
}

/** Fresh proxy + minter per test (fresh token cache). */
async function makeProxy(t) {
  const minter = createTokenMinter({
    appId: "3906823",
    installationId: "136596398",
    privateKeyPem: ghPrivatePem,
    apiBase: mintBase,
    repos: ["hydra_vortex"],
    permissions: { ...DEFAULT_PERMISSIONS },
  });
  const proxy = createProxyServer({
    jwks: createRemoteJWKSet(new URL(jwksUrl)),
    accessIssuer: ISSUER,
    accessAudiences: [AUD],
    getUpstreamToken: (opts) => minter.getToken(opts),
    upstreamUrl,
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  t.after(() => proxy.close());
  return `http://127.0.0.1:${proxy.address().port}`;
}

async function signCf(overrides = {}) {
  const { issuer = ISSUER, audience = AUD, expiresAt = "1h", subject = "owner" } = overrides;
  let jwt = new SignJWT({ sub: subject })
    .setProtectedHeader({ alg: "RS256", kid: "test-cf-key" })
    .setIssuer(issuer)
    .setAudience(audience);
  jwt =
    typeof expiresAt === "number"
      ? jwt.setExpirationTime(expiresAt)
      : jwt.setExpirationTime(expiresAt);
  return jwt.sign(cfPrivate);
}

const mcpBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

async function call(
  base,
  { token, method = "POST", path = "/mcp", headers = {}, body = mcpBody } = {},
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

describe("Access JWT gate", () => {
  test("missing, empty, garbage, wrong-issuer, wrong-audience, expired JWT -> 403", async (t) => {
    reset();
    const base = await makeProxy(t);
    assert.equal((await call(base, {})).status, 403, "missing");
    assert.equal((await call(base, { token: "" })).status, 403, "empty");
    assert.equal((await call(base, { token: "not-a-jwt" })).status, 403, "garbage");
    assert.equal(
      (await call(base, { token: await signCf({ issuer: "https://evil.example.com" }) })).status,
      403,
      "wrong issuer",
    );
    assert.equal(
      (await call(base, { token: await signCf({ audience: "some-other-aud" }) })).status,
      403,
      "wrong audience",
    );
    assert.equal(
      (await call(base, { token: await signCf({ expiresAt: Math.floor(Date.now() / 1000) - 60 }) }))
        .status,
      403,
      "expired",
    );
    assert.equal(state.upstreamCalls.length, 0);
    assert.equal(state.mintCalls.length, 0);
  });

  test("valid JWT -> 200 proxied with minted token, body forwarded", async (t) => {
    reset();
    const base = await makeProxy(t);
    const res = await call(base, { token: await signCf() });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { jsonrpc: "2.0", id: 1, result: { ok: true } });
    assert.equal(state.upstreamCalls.length, 1);
    assert.equal(state.upstreamCalls[0].url, "/mcp/x/all");
    assert.equal(state.upstreamCalls[0].headers.authorization, "Bearer ghs_test_1");
    assert.equal(
      state.upstreamCalls[0].headers["content-length"],
      String(Buffer.byteLength(mcpBody)),
    );
    assert.equal(state.upstreamCalls[0].body, mcpBody);
  });
});

describe("header hygiene", () => {
  test("allow-listed MCP headers forwarded; JWT, cookies, auth, forwarded-for never leak", async (t) => {
    reset();
    const base = await makeProxy(t);
    const res = await call(base, {
      token: await signCf(),
      headers: {
        cookie: "session=secret",
        authorization: "Bearer attacker-supplied",
        "x-forwarded-for": "1.2.3.4",
        "mcp-session-id": "sess-xyz",
        "mcp-protocol-version": "2025-03-26",
      },
    });
    assert.equal(res.status, 200);
    const up = state.upstreamCalls[0].headers;
    assert.equal(up["mcp-session-id"], "sess-xyz");
    assert.equal(up["mcp-protocol-version"], "2025-03-26");
    assert.equal(up.cookie, undefined);
    assert.equal(up["x-forwarded-for"], undefined);
    assert.equal(up["cf-access-jwt-assertion"], undefined);
    assert.equal(up.authorization, "Bearer ghs_test_1"); // minted, not attacker's
  });

  test("WWW-Authenticate, Set-Cookie, and hop-by-hop response headers stripped", async (t) => {
    reset({
      upstreamResponder: (req, res) => {
        res.setHeader("WWW-Authenticate", 'Bearer resource_metadata="https://example.com"');
        res.setHeader("Set-Cookie", "session=abc");
        res.setHeader("Proxy-Authenticate", "Basic");
        res.setHeader("X-Custom", "keep-me");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      },
    });
    const base = await makeProxy(t);
    const res = await call(base, { token: await signCf() });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("www-authenticate"), null);
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(res.headers.get("proxy-authenticate"), null);
    assert.equal(res.headers.get("x-custom"), "keep-me");
  });
});

describe("routing", () => {
  test("non-/mcp -> 404, disallowed method -> 405", async (t) => {
    reset();
    const base = await makeProxy(t);
    const token = await signCf();
    assert.equal((await call(base, { token, path: "/nope" })).status, 404);
    assert.equal((await call(base, { token, path: "/mcp/extra" })).status, 404);
    assert.equal((await call(base, { token, method: "DELETE" })).status, 405);
    assert.equal((await call(base, { token, method: "PUT" })).status, 405);
  });
});

describe("upstream 401 retry", () => {
  test("force-refreshes the token and retries once with the same body", async (t) => {
    let n = 0;
    reset({
      upstreamResponder: (req, res) => {
        n += 1;
        if (n === 1) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "bad credential" }));
        } else {
          defaultUpstream(req, res);
        }
      },
    });
    const base = await makeProxy(t);
    const res = await call(base, { token: await signCf() });
    assert.equal(res.status, 200);
    assert.equal(state.mintCalls.length, 2);
    assert.deepEqual(
      state.upstreamCalls.map((c) => c.headers.authorization),
      ["Bearer ghs_test_1", "Bearer ghs_test_2"],
    );
    assert.equal(state.upstreamCalls[1].body, mcpBody);
  });

  test("persistent upstream 401 is returned after exactly one retry", async (t) => {
    reset({
      upstreamResponder: (req, res) => {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end("{}");
      },
    });
    const base = await makeProxy(t);
    const res = await call(base, { token: await signCf() });
    assert.equal(res.status, 401);
    assert.equal(state.upstreamCalls.length, 2);
    assert.equal(state.mintCalls.length, 2);
  });

  test("mint scope mismatch -> 502 and upstream is never called", async (t) => {
    reset({
      mintResponder: (req, res) => {
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            token: "ghs_out_of_scope",
            repositories: [{ name: "other_repo" }],
          }),
        );
      },
    });
    const base = await makeProxy(t);
    const res = await call(base, { token: await signCf() });
    assert.equal(res.status, 502);
    assert.equal(state.upstreamCalls.length, 0);
    assert.ok(!(await res.text()).includes("ghs_out_of_scope"));
  });
});

describe("SSE streaming", () => {
  test("chunks arrive before the upstream closes (unbuffered)", async (t) => {
    let release;
    const gate = new Promise((r) => (release = r));
    reset({
      upstreamResponder: async (req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: one\n\n");
        await gate;
        res.write("data: two\n\n");
        res.end();
      },
    });
    const base = await makeProxy(t);
    const res = await call(base, { token: await signCf(), method: "GET" });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const first = await Promise.race([
      reader.read(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("first chunk buffered")), 3000)),
    ]);
    assert.ok(new TextDecoder().decode(first.value).includes("one"));
    release();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    assert.ok(rest.includes("two"));
  });
});

describe("fail-fast startup (spawned server.mjs)", () => {
  async function runFailFast(env) {
    const child = spawn(process.execPath, ["server.mjs"], {
      cwd: import.meta.dirname,
      env: { PATH: process.env.PATH, PORT: "18795", ...env },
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

  test("missing Cloudflare Access config exits non-zero", async () => {
    const { code, stderr } = await runFailFast({});
    assert.notEqual(code, 0);
    assert.match(stderr, /ACCESS_TEAM_DOMAIN/);
  });

  test("missing GitHub App id exits non-zero", async () => {
    const { code, stderr } = await runFailFast({
      ACCESS_TEAM_DOMAIN: ISSUER,
      ACCESS_AUD: AUD,
    });
    assert.notEqual(code, 0);
    assert.match(stderr, /GITHUB_APP_ID/);
  });

  test("missing private key exits non-zero", async () => {
    const { code, stderr } = await runFailFast({
      ACCESS_TEAM_DOMAIN: ISSUER,
      ACCESS_AUD: AUD,
      GITHUB_APP_ID: "123",
      GITHUB_APP_INSTALLATION_ID: "456",
      GITHUB_MCP_REPOS: "hydra_vortex",
    });
    assert.notEqual(code, 0);
    assert.match(stderr, /private key/);
  });

  test("missing repos exits non-zero", async () => {
    const { code, stderr } = await runFailFast({
      ACCESS_TEAM_DOMAIN: ISSUER,
      ACCESS_AUD: AUD,
      GITHUB_APP_ID: "123",
      GITHUB_APP_INSTALLATION_ID: "456",
      GITHUB_APP_PRIVATE_KEY_FILE: "/nonexistent/key.pem",
      GITHUB_MCP_REPOS: "",
    });
    assert.notEqual(code, 0);
  });
});
