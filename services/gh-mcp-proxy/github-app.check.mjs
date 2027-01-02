// Real tests for the GitHub App token minter (github-app.mjs) against a
// fake GitHub App API. Run: npm test
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { jwtVerify, importSPKI } from "jose";
import {
  createTokenMinter,
  loadGitHubAppConfig,
  normalizeRepos,
  parsePermissions,
  signAppJwt,
  DEFAULT_PERMISSIONS,
} from "./github-app.mjs";

const { privateKey: ghPrivatePem, publicKey: ghPublicPem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const ghPublicKey = await importSPKI(ghPublicPem, "RS256");

// GitHub's downloaded App private keys (and the live multica
// github-app.pem) are PKCS#1 ("BEGIN RSA PRIVATE KEY"), not PKCS#8.
const { privateKey: ghPrivatePkcs1Pem, publicKey: ghPublicPkcs1Pem } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
});
const ghPublicPkcs1Key = await importSPKI(ghPublicPkcs1Pem, "RS256");

const state = {};
let mintServer;
let mintBase;

function defaultMintResponder(req, res, body) {
  state.mintSeq = (state.mintSeq || 0) + 1;
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  res.writeHead(201, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      token: `ghs_test_${state.mintSeq}`,
      expires_at: state.mintExpiresAt || expires,
      permissions: body.permissions,
      repositories: (body.repositories || []).map((name) => ({
        name,
        owner: { login: "ddvnguyen" },
      })),
    }),
  );
}

before(async () => {
  mintServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw || "{}");
      } catch {}
      state.calls.push({ url: req.url, headers: req.headers, body });
      (state.responder || defaultMintResponder)(req, res, body);
    });
  });
  await new Promise((r) => mintServer.listen(0, "127.0.0.1", r));
  mintBase = `http://127.0.0.1:${mintServer.address().port}`;
});

after(() => mintServer.close());

function reset(responder) {
  state.calls = [];
  state.mintSeq = 0;
  state.mintExpiresAt = null;
  state.responder = responder || null;
}

function makeMinter(overrides = {}) {
  return createTokenMinter({
    appId: "3906823",
    installationId: "136596398",
    privateKeyPem: ghPrivatePem,
    apiBase: mintBase,
    repos: ["hydra_vortex"],
    permissions: { ...DEFAULT_PERMISSIONS },
    ...overrides,
  });
}

describe("token minter", () => {
  test("mints a scoped token with a verifiable RS256 App JWT", async () => {
    reset();
    const minter = makeMinter();
    const token = await minter.getToken();
    assert.equal(token, "ghs_test_1");
    assert.equal(state.calls.length, 1);

    const call = state.calls[0];
    assert.equal(call.url, "/app/installations/136596398/access_tokens");
    assert.deepEqual(call.body.repositories, ["hydra_vortex"]);
    assert.deepEqual(call.body.permissions, DEFAULT_PERMISSIONS);
    assert.equal(call.headers.accept, "application/vnd.github+json");
    assert.equal(call.headers["x-github-api-version"], "2022-11-28");

    const appJwt = call.headers.authorization.replace(/^Bearer /, "");
    const header = JSON.parse(Buffer.from(appJwt.split(".")[0], "base64url").toString());
    assert.equal(header.alg, "RS256");
    const { payload } = await jwtVerify(appJwt, ghPublicKey, { issuer: "3906823" });
    assert.equal(payload.exp - payload.iat, 600); // iat now-60, exp now+540
  });

  test("caches the token and reuses it on the next call", async () => {
    reset();
    const minter = makeMinter();
    assert.equal(await minter.getToken(), "ghs_test_1");
    assert.equal(await minter.getToken(), "ghs_test_1");
    assert.equal(state.calls.length, 1);
  });

  test("refreshes before expiry when inside the 5-minute renew skew", async () => {
    reset();
    state.mintExpiresAt = new Date(Date.now() + 4 * 60 * 1000).toISOString();
    const minter = makeMinter();
    await minter.getToken();
    await minter.getToken();
    assert.equal(state.calls.length, 2);
  });

  test("singleflights concurrent minters into one API call", async () => {
    reset(async (req, res, body) => {
      await new Promise((r) => setTimeout(r, 50));
      defaultMintResponder(req, res, body);
    });
    const minter = makeMinter();
    const tokens = await Promise.all([
      minter.getToken(),
      minter.getToken(),
      minter.getToken(),
      minter.getToken(),
      minter.getToken(),
    ]);
    assert.deepEqual(tokens, Array(5).fill("ghs_test_1"));
    assert.equal(state.calls.length, 1);
  });

  test("forceRefresh mints a new token", async () => {
    reset();
    const minter = makeMinter();
    assert.equal(await minter.getToken(), "ghs_test_1");
    assert.equal(await minter.getToken({ forceRefresh: true }), "ghs_test_2");
    assert.equal(state.calls.length, 2);
  });

  test("concurrent forceRefresh bursts coalesce into one mint", async () => {
    reset(async (req, res, body) => {
      await new Promise((r) => setTimeout(r, 30));
      defaultMintResponder(req, res, body);
    });
    const minter = makeMinter();
    assert.equal(await minter.getToken(), "ghs_test_1");
    const tokens = await Promise.all([
      minter.getToken({ forceRefresh: true }),
      minter.getToken({ forceRefresh: true }),
      minter.getToken({ forceRefresh: true }),
      minter.getToken({ forceRefresh: true }),
      minter.getToken({ forceRefresh: true }),
    ]);
    assert.deepEqual(tokens, Array(5).fill("ghs_test_2"));
    assert.equal(state.calls.length, 2); // initial + one coalesced refresh
  });

  test("signs App JWTs with a PKCS#1 key (BEGIN RSA PRIVATE KEY)", async () => {
    assert.match(ghPrivatePkcs1Pem, /^-----BEGIN RSA PRIVATE KEY-----/);
    const jwt = await signAppJwt({ appId: "3906823", privateKeyPem: ghPrivatePkcs1Pem });
    const { payload } = await jwtVerify(jwt, ghPublicPkcs1Key, { issuer: "3906823" });
    assert.equal(payload.exp - payload.iat, 600);
  });

  test("mints tokens with a PKCS#1 key end to end", async () => {
    reset();
    const minter = makeMinter({ privateKeyPem: ghPrivatePkcs1Pem });
    assert.equal(await minter.getToken(), "ghs_test_1");
    const appJwt = state.calls[0].headers.authorization.replace(/^Bearer /, "");
    await jwtVerify(appJwt, ghPublicPkcs1Key, { issuer: "3906823" });
  });

  test("refuses a token granted repositories outside the requested scope", async () => {
    reset((req, res) => {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          token: "ghs_should_not_leak",
          expires_at: new Date(Date.now() + 3600e3).toISOString(),
          repositories: [{ name: "some_other_repo", owner: { login: "ddvnguyen" } }],
        }),
      );
    });
    const minter = makeMinter();
    await assert.rejects(
      () => minter.getToken(),
      (e) => !e.message.includes("ghs_should_not_leak"),
    );
  });

  test("refuses a token with no repositories granted", async () => {
    reset((req, res) => {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ token: "ghs_x", repositories: [] }));
    });
    await assert.rejects(() => makeMinter().getToken(), /no repositories/);
  });

  test("mint failure reports only the status, never the response body", async () => {
    reset((req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "secret-hint-from-github" }));
    });
    await assert.rejects(
      () => makeMinter().getToken(),
      (e) => e.message.includes("401") && !e.message.includes("secret-hint"),
    );
  });
});

describe("config parsing", () => {
  test("normalizeRepos accepts bare names and owner/name, rejects empty", () => {
    assert.deepEqual(normalizeRepos("hydra_vortex"), ["hydra_vortex"]);
    assert.deepEqual(normalizeRepos("ddvnguyen/hydra_vortex, other"), ["hydra_vortex", "other"]);
    assert.throws(() => normalizeRepos(""));
    assert.throws(() => normalizeRepos("  "));
  });

  test("parsePermissions defaults and validates", () => {
    assert.deepEqual(parsePermissions(""), DEFAULT_PERMISSIONS);
    assert.deepEqual(parsePermissions('{"contents":"read"}'), { contents: "read" });
    assert.throws(() => parsePermissions("not-json"));
    assert.throws(() => parsePermissions('{"contents":"admin"}'));
    assert.throws(() => parsePermissions("{}"));
  });

  test("loadGitHubAppConfig fails fast without echoing values", () => {
    assert.throws(() => loadGitHubAppConfig({}), /GITHUB_APP_ID/);
    assert.throws(
      () =>
        loadGitHubAppConfig({
          GITHUB_APP_ID: "123",
          GITHUB_APP_INSTALLATION_ID: "456",
          GITHUB_MCP_REPOS: "hydra_vortex",
        }),
      /private key/,
    );
    assert.throws(
      () =>
        loadGitHubAppConfig({
          GITHUB_APP_ID: "123",
          GITHUB_APP_INSTALLATION_ID: "456",
          GITHUB_MCP_REPOS: "hydra_vortex",
          GITHUB_APP_PRIVATE_KEY_FILE: "/nonexistent/key.pem",
        }),
      /not readable/,
    );
    // PKCS#1 PEM (GitHub download format) is accepted as the App key.
    const cfg = loadGitHubAppConfig({
      GITHUB_APP_ID: "123",
      GITHUB_APP_INSTALLATION_ID: "456",
      GITHUB_MCP_REPOS: "hydra_vortex",
      GITHUB_APP_PRIVATE_KEY: ghPrivatePkcs1Pem,
    });
    assert.equal(cfg.privateKeyPem, ghPrivatePkcs1Pem);
  });
});
