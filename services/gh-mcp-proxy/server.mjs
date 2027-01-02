// gh-mcp-proxy: reverse proxy for GitHub's hosted cloud MCP server.
//
// Validates the Cloudflare Access JWT on every request, mints a scoped
// GitHub App installation token (see github-app.mjs) and injects it
// upstream, and strips WWW-Authenticate so GitHub's OAuth challenge cannot
// leak back to the client (Gemini). Streams SSE responses without buffering.
//
// Only /mcp is forwarded. Only allow-listed MCP headers reach GitHub.
// The Access JWT and cookies never leave this process. No key, JWT, token,
// or request/response body is ever logged.

import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { createTokenMinter, loadGitHubAppConfig } from "./github-app.mjs";

export const DEFAULT_UPSTREAM_URL = "https://api.githubcopilot.com/mcp/x/all";

// Headers we allow through to GitHub (request direction)
export const ALLOWED_REQUEST_HEADERS = new Set([
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
]);

// Headers stripped from upstream responses: WWW-Authenticate (OAuth leak),
// Set-Cookie, and every hop-by-hop header.
export const STRIP_RESPONSE_HEADERS = new Set([
  "www-authenticate",
  "set-cookie",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

export async function validateAccessJwt(req, { jwks, issuer, audiences }) {
  const token = req.headers["cf-access-jwt-assertion"];
  if (typeof token !== "string" || !token) return false;
  try {
    await jwtVerify(token, jwks, { issuer, audience: audiences });
    return true;
  } catch {
    return false;
  }
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let overflow = false;
    req.on("data", (chunk) => {
      if (overflow) return; // drain and drop: response is already a 413
      size += chunk.length;
      if (size > MAX_REQUEST_BODY_BYTES) {
        overflow = true;
        chunks.length = 0;
        reject(Object.assign(new Error("request body too large"), { code: "BODY_TOO_LARGE" }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!overflow) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

function fail(res, status, message, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "Content-Type": "text/plain", ...extraHeaders });
  res.end(message);
}

/**
 * Build the proxy HTTP server. Dependencies are injectable for tests;
 * production (main below) wires the real Cloudflare JWKS, the GitHub App
 * token minter, and the fixed https://api.githubcopilot.com/mcp/x/all
 * upstream.
 */
export function createProxyServer({
  jwks,
  accessIssuer,
  accessAudiences,
  getUpstreamToken,
  upstreamUrl = DEFAULT_UPSTREAM_URL,
}) {
  const upstream = new URL(upstreamUrl);
  const transport = upstream.protocol === "https:" ? https : http;

  return http.createServer(async (req, res) => {
    let currentUpstreamReq = null;

    const onUpstreamError = (err) => {
      console.error("Upstream error:", err?.code || "unknown");
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Upstream error\n");
      } else if (!res.writableEnded) {
        res.destroy();
      }
    };

    // Client disconnect: abort the upstream leg. (req "close" fires as soon
    // as the request body ends in Node 16+, so it must not be used here.)
    res.on("close", () => {
      if (!res.writableEnded && currentUpstreamReq && !currentUpstreamReq.destroyed) {
        currentUpstreamReq.destroy();
      }
    });
    req.on("error", (err) => {
      console.error("Request error:", err?.code || "unknown");
      if (currentUpstreamReq && !currentUpstreamReq.destroyed) currentUpstreamReq.destroy();
      if (!res.writableEnded) res.destroy();
    });

    try {
      let url;
      try {
        url = new URL(req.url, "http://proxy.invalid");
      } catch {
        fail(res, 400, "Bad request\n");
        return;
      }
      if (url.pathname !== "/mcp") {
        fail(res, 404, "Not found\n");
        return;
      }
      // POST (JSON-RPC) and GET (SSE stream). DELETE -> 405: the hosted
      // MCP is used stateless here, there is no session to clean up.
      if (req.method !== "POST" && req.method !== "GET") {
        fail(res, 405, "Method not allowed\n", { Allow: "POST, GET" });
        return;
      }

      // Loopback callers (e.g. all-mcp-gateway on the same container) are trusted
      // internal service-to-service traffic and do not carry an Access JWT.
      const remote = (req.socket && req.socket.remoteAddress) || "";
      const isLoopback =
        process.env.TRUST_LOOPBACK === "1" &&
        (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1");
      if (
        !isLoopback &&
        !(await validateAccessJwt(req, { jwks, issuer: accessIssuer, audiences: accessAudiences }))
      ) {
        fail(res, 403, "Cloudflare Access sign-in required\n");
        return;
      }

      // Buffer the (single JSON-RPC message) body so an upstream 401 can be
      // retried once with a force-refreshed token and the same bytes.
      let body = Buffer.alloc(0);
      if (req.method === "POST") {
        try {
          body = await readRequestBody(req);
        } catch (err) {
          if (err?.code === "BODY_TOO_LARGE") {
            fail(res, 413, "Request body too large\n");
          } else {
            fail(res, 400, "Bad request\n");
          }
          return;
        }
      } else {
        req.resume();
      }
      if (res.writableEnded || res.destroyed) return;

      const forwardHeaders = {};
      for (const name of ALLOWED_REQUEST_HEADERS) {
        const value = req.headers[name];
        if (value !== undefined) forwardHeaders[name] = value;
      }

      const attempt = (token) =>
        new Promise((resolve, reject) => {
          const upstreamReq = transport.request(
            {
              hostname: upstream.hostname,
              port: upstream.port || (upstream.protocol === "https:" ? 443 : 80),
              path: `${upstream.pathname}${upstream.search}`,
              method: req.method,
              headers: {
                ...forwardHeaders,
                Authorization: `Bearer ${token}`,
                Host: upstream.host,
                // Buffered body: announce its length explicitly (the
                // client's content-length is not allow-listed through).
                ...(req.method === "POST" ? { "Content-Length": String(body.length) } : {}),
              },
            },
            resolve,
          );
          currentUpstreamReq = upstreamReq;
          upstreamReq.on("error", reject);
          if (body.length > 0) upstreamReq.write(body);
          upstreamReq.end();
        });

      let token;
      try {
        token = await getUpstreamToken();
      } catch {
        fail(res, 502, "Upstream authentication failed\n");
        return;
      }

      let upstreamRes;
      try {
        upstreamRes = await attempt(token);
      } catch (err) {
        onUpstreamError(err);
        return;
      }

      // Upstream 401: the minted token may have been revoked/expired out
      // from under the cache. Force-refresh once and retry with the same
      // buffered body; never loop.
      if (upstreamRes.statusCode === 401) {
        upstreamRes.resume();
        try {
          token = await getUpstreamToken({ forceRefresh: true });
        } catch {
          fail(res, 502, "Upstream authentication failed\n");
          return;
        }
        try {
          upstreamRes = await attempt(token);
        } catch (err) {
          onUpstreamError(err);
          return;
        }
      }

      const responseHeaders = {};
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase()) && value !== undefined) {
          responseHeaders[key] = value;
        }
      }
      upstreamRes.on("error", (err) => {
        console.error("Upstream response error:", err?.code || "unknown");
        if (!res.writableEnded) res.destroy();
      });

      if (res.writableEnded || res.destroyed) {
        upstreamRes.resume();
        return;
      }
      res.writeHead(upstreamRes.statusCode, responseHeaders);
      // Stream without buffering (critical for SSE).
      upstreamRes.pipe(res);
    } catch (err) {
      console.error("Proxy error:", err?.code || "unknown");
      if (!res.headersSent && !res.writableEnded) {
        fail(res, 502, "Upstream error\n");
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  });
}

// ---- Startup (production wiring, fail fast) -----------------------------------

async function main() {
  const ACCESS_ISSUER = (process.env.ACCESS_TEAM_DOMAIN || "").replace(/\/+$/, "");
  const ACCESS_AUDS = (process.env.ACCESS_AUD || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!ACCESS_ISSUER || ACCESS_AUDS.length === 0) {
    console.error("ACCESS_TEAM_DOMAIN and ACCESS_AUD must both be set");
    process.exit(1);
  }

  let ghConfig;
  try {
    ghConfig = loadGitHubAppConfig(process.env);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const HOST = process.env.HOST || "127.0.0.1";
  const PORT = Number(process.env.PORT || 8795);
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    console.error("PORT must be a valid port number");
    process.exit(1);
  }

  const jwks = createRemoteJWKSet(new URL(`${ACCESS_ISSUER}/cdn-cgi/access/certs`));
  const tokenMinter = createTokenMinter(ghConfig);
  const server = createProxyServer({
    jwks,
    accessIssuer: ACCESS_ISSUER,
    accessAudiences: ACCESS_AUDS,
    getUpstreamToken: (opts) => tokenMinter.getToken(opts),
  });

  server.listen(PORT, HOST, () => {
    console.log(`gh-mcp-proxy listening on ${HOST}:${PORT}`);
    console.log(`Upstream: ${DEFAULT_UPSTREAM_URL}`);
    console.log(`Access issuer: ${ACCESS_ISSUER}`);
    console.log(
      `GitHub App installation: ${ghConfig.installationId} repos=${ghConfig.repos.join(",")}`,
    );
  });

  const shutdown = () => {
    console.log("closing server...");
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(err?.message || "startup failed");
    process.exit(1);
  });
}
