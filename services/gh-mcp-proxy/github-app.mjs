// GitHub App installation-token minter for gh-mcp-proxy (M-1150).
//
// Mirrors server/internal/integrations/githubapp/githubapp.go in
// ddvnguyen/multica-x: RS256 App JWT -> POST
// /app/installations/{id}/access_tokens with explicit repository and
// permission scoping. The minted token is cached in memory and renewed
// 5 minutes before expiry; concurrent callers share one in-flight mint.
//
// Secrets discipline: the private key, App JWT, minted token, and any
// mint-failure response body never appear in logs or error messages.

import { readFileSync } from "node:fs";
import { createPrivateKey } from "node:crypto";
import { SignJWT } from "jose";

export const DEFAULT_API_BASE = "https://api.github.com";
export const DEFAULT_PERMISSIONS = Object.freeze({
  contents: "write",
  pull_requests: "write",
  issues: "write",
  actions: "write",
  workflows: "write",
});

const TOKEN_RENEW_SKEW_MS = 5 * 60 * 1000;
const PERMISSION_LEVELS = new Set(["read", "write"]);
const PERMISSION_KEY_RE = /^[a-z][a-z0-9_]*$/;

/** Repository names as the GitHub API expects them: bare name, no owner/. */
export function normalizeRepos(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(
      "GITHUB_MCP_REPOS must be set (comma-separated repository names, e.g. hydra_vortex)",
    );
  }
  const repos = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.split("/").pop().trim());
  if (repos.length === 0 || repos.some((r) => !/^[A-Za-z0-9_.-]+$/.test(r))) {
    throw new Error("GITHUB_MCP_REPOS must be a comma-separated list of repository names");
  }
  return [...new Set(repos)];
}

export function parsePermissions(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ...DEFAULT_PERMISSIONS };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw new Error('GITHUB_MCP_PERMISSIONS must be a JSON object (e.g. {"contents":"write"})');
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length === 0
  ) {
    throw new Error("GITHUB_MCP_PERMISSIONS must be a non-empty JSON object");
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (!PERMISSION_KEY_RE.test(key) || !PERMISSION_LEVELS.has(value)) {
      throw new Error(
        'GITHUB_MCP_PERMISSIONS values must be "read" or "write" with lowercase permission names',
      );
    }
  }
  return parsed;
}

/**
 * Load GitHub App config from env. Throws generic errors (never echoing a
 * value) so the caller can fail fast at startup.
 */
export function loadGitHubAppConfig(env = process.env, readFile = readFileSync) {
  const appId = (env.GITHUB_APP_ID || "").trim();
  const installationId = (env.GITHUB_APP_INSTALLATION_ID || "").trim();
  if (!appId) throw new Error("GITHUB_APP_ID must be set");
  if (!/^\d+$/.test(appId)) throw new Error("GITHUB_APP_ID must be numeric");
  if (!/^\d+$/.test(installationId))
    throw new Error("GITHUB_APP_INSTALLATION_ID must be set and numeric");
  const repos = normalizeRepos(env.GITHUB_MCP_REPOS || "");
  const permissions = parsePermissions(env.GITHUB_MCP_PERMISSIONS);

  let privateKeyPem = "";
  const keyFile = (env.GITHUB_APP_PRIVATE_KEY_FILE || "").trim();
  if (keyFile) {
    try {
      privateKeyPem = String(readFile(keyFile, "utf8"));
    } catch {
      throw new Error("GITHUB_APP_PRIVATE_KEY_FILE is not readable");
    }
  } else if (env.GITHUB_APP_PRIVATE_KEY) {
    // Env values cannot carry real newlines reliably; accept \n escapes.
    privateKeyPem = String(env.GITHUB_APP_PRIVATE_KEY).includes("\\n")
      ? String(env.GITHUB_APP_PRIVATE_KEY).replace(/\\n/g, "\n")
      : String(env.GITHUB_APP_PRIVATE_KEY);
  }
  if (!privateKeyPem.includes("BEGIN") || !privateKeyPem.includes("PRIVATE KEY")) {
    throw new Error(
      "GitHub App private key must be set via GITHUB_APP_PRIVATE_KEY_FILE or GITHUB_APP_PRIVATE_KEY",
    );
  }

  return {
    appId,
    installationId,
    privateKeyPem,
    apiBase: (env.GITHUB_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, ""),
    repos,
    permissions,
  };
}

/** RS256 App JWT: iat back-dated 60s, exp +540s (GitHub caps at 10 min). */
export async function signAppJwt({ appId, privateKeyPem, nowMs = Date.now() }) {
  let key;
  try {
    // createPrivateKey accepts both PKCS#8 (BEGIN PRIVATE KEY) and PKCS#1
    // (BEGIN RSA PRIVATE KEY — what GitHub downloads and what the live
    // multica github-app.pem is); jose's importPKCS8 rejects PKCS#1.
    key = createPrivateKey(privateKeyPem);
  } catch {
    throw new Error("GitHub App private key is not a valid PEM");
  }
  const nowSec = Math.floor(nowMs / 1000);
  try {
    return await new SignJWT({})
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(String(appId))
      .setIssuedAt(nowSec - 60)
      .setExpirationTime(nowSec + 540)
      .sign(key);
  } catch {
    throw new Error("signing GitHub App JWT failed");
  }
}

/**
 * Create a scoped installation-token minter.
 * opts: { appId, installationId, privateKeyPem, apiBase, repos, permissions,
 *         fetchImpl, now } -- fetchImpl/now are test seams.
 */
export function createTokenMinter(opts) {
  const {
    appId,
    installationId,
    privateKeyPem,
    apiBase = DEFAULT_API_BASE,
    repos,
    permissions = { ...DEFAULT_PERMISSIONS },
    fetchImpl = fetch,
    now = () => Date.now(),
  } = opts;
  if (!appId || !installationId || !privateKeyPem) {
    throw new Error("GitHub App credentials are not configured");
  }
  if (!Array.isArray(repos) || repos.length === 0) {
    throw new Error("GITHUB_MCP_REPOS must name at least one repository");
  }
  const requested = new Set(repos.map((r) => String(r).split("/").pop().toLowerCase()));
  const base = String(apiBase).replace(/\/+$/, "");
  const endpoint = `${base}/app/installations/${installationId}/access_tokens`;

  let cached = null; // { token, expiresAtMs }
  let inflight = null; // Promise<string>

  async function mint() {
    const appJwt = await signAppJwt({ appId, privateKeyPem, nowMs: now() });
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${appJwt}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ repositories: [...requested], permissions }),
      });
    } catch {
      throw new Error("cannot reach GitHub to mint an installation token");
    }
    // Never read the failure body into an error: it can carry sensitive hints.
    if (res.status !== 201 && res.status !== 200) {
      throw new Error(`GitHub installation token mint failed with status ${res.status}`);
    }
    let parsed;
    try {
      parsed = await res.json();
    } catch {
      throw new Error("GitHub installation token: malformed response");
    }
    if (!parsed || typeof parsed.token !== "string" || !parsed.token) {
      throw new Error("GitHub installation token: empty token");
    }
    const grantedRepos = Array.isArray(parsed.repositories) ? parsed.repositories : [];
    if (grantedRepos.length === 0) {
      throw new Error("GitHub installation token: no repositories granted");
    }
    for (const repo of grantedRepos) {
      const name = typeof repo === "string" ? repo : repo?.name;
      if (!name || !requested.has(String(name).toLowerCase())) {
        throw new Error(
          "GitHub installation token: granted repositories outside the requested scope",
        );
      }
    }
    let expiresAtMs = now() + 60 * 60 * 1000;
    if (parsed.expires_at) {
      const t = Date.parse(parsed.expires_at);
      if (!Number.isNaN(t)) expiresAtMs = t;
    }
    cached = { token: parsed.token, expiresAtMs };
    return parsed.token;
  }

  function startMint() {
    const p = mint();
    inflight = p;
    const clear = () => {
      if (inflight === p) inflight = null;
    };
    p.then(clear, clear);
    return p;
  }

  // Concurrent forceRefresh callers (e.g. a burst of upstream 401s) share
  // one coalesced refresh instead of each minting its own token.
  let refreshInflight = null;

  async function getToken({ forceRefresh = false } = {}) {
    if (!forceRefresh && cached && cached.expiresAtMs - now() > TOKEN_RENEW_SKEW_MS) {
      return cached.token;
    }
    if (inflight && !forceRefresh) return inflight;
    if (refreshInflight) return refreshInflight;
    if (forceRefresh) {
      const run = (async () => {
        if (inflight) await inflight.catch(() => {});
        return startMint();
      })();
      refreshInflight = run;
      const clear = () => {
        if (refreshInflight === run) refreshInflight = null;
      };
      run.then(clear, clear);
      return run;
    }
    return startMint();
  }

  return { getToken };
}
