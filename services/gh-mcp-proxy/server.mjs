// gh-mcp-proxy: reverse proxy for GitHub's hosted cloud MCP server.
//
// Validates Cloudflare Access JWT on every request, injects a fine-grained PAT
// upstream, and strips WWW-Authenticate so GitHub's OAuth challenge cannot leak
// back to the client (Gemini). Streams SSE responses without buffering.
//
// Only /mcp is forwarded. Only allow-listed MCP headers reach GitHub.
// The Access JWT and cookies never leave this process.

import http from "node:http";
import https from "node:https";
import { createRemoteJWKSet, jwtVerify } from "jose";

// ---- Configuration (fail fast) ------------------------------------------------

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8795);
const PAT = process.env.GITHUB_MCP_PAT;
const ACCESS_ISSUER = (process.env.ACCESS_TEAM_DOMAIN || "").replace(/\/+$/, "");
const ACCESS_AUDS = (process.env.ACCESS_AUD || "").split(",").map((s) => s.trim()).filter(Boolean);

if (!PAT) {
  console.error("GITHUB_MCP_PAT must be set (fine-grained PAT for GitHub MCP)");
  process.exit(1);
}
if (!ACCESS_ISSUER || ACCESS_AUDS.length === 0) {
  console.error("ACCESS_TEAM_DOMAIN and ACCESS_AUD must both be set");
  process.exit(1);
}

const jwks = createRemoteJWKSet(new URL(`${ACCESS_ISSUER}/cdn-cgi/access/certs`));
const UPSTREAM_HOST = "api.githubcopilot.com";
const UPSTREAM_PATH = "/mcp/x/all";

// Headers we allow through to GitHub (request direction)
const ALLOWED_REQUEST_HEADERS = new Set([
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
]);

// Headers we strip from the response
const STRIP_RESPONSE_HEADERS = new Set(["www-authenticate"]);

// ---- JWT validation -----------------------------------------------------------

async function validateAccessJwt(req) {
  const token = req.headers["cf-access-jwt-assertion"];
  if (!token) return false;
  try {
    await jwtVerify(String(token), jwks, {
      issuer: ACCESS_ISSUER,
      audience: ACCESS_AUDS,
    });
    return true;
  } catch {
    return false;
  }
}

// ---- HTTP server --------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  // Only allow /mcp
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found\n");
    return;
  }

  // Only allow POST and GET (GET for SSE streams)
  if (req.method !== "POST" && req.method !== "GET") {
    res.writeHead(405, { Allow: "POST, GET" });
    res.end("Method not allowed\n");
    return;
  }

  // Validate Cloudflare Access JWT
  if (!(await validateAccessJwt(req))) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Cloudflare Access sign-in required\n");
    return;
  }

  // Build upstream request
  const upstreamOptions = {
    hostname: UPSTREAM_HOST,
    port: 443,
    path: UPSTREAM_PATH,
    method: req.method,
    headers: {
      "Authorization": `Bearer ${PAT}`,
      "Host": UPSTREAM_HOST,
    },
  };

  // Forward only allow-listed headers
  for (const [key, value] of Object.entries(req.headers)) {
    if (ALLOWED_REQUEST_HEADERS.has(key.toLowerCase()) && value) {
      upstreamOptions.headers[key] = value;
    }
  }

  const upstreamReq = https.request(upstreamOptions, (upstreamRes) => {
    // Copy status code
    const responseHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase()) && value) {
        responseHeaders[key] = value;
      }
    }

    res.writeHead(upstreamRes.statusCode, responseHeaders);

    // Stream response without buffering (critical for SSE)
    upstreamRes.pipe(res);
  });

  upstreamReq.on("error", (err) => {
    console.error("Upstream error:", err.message);
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "text/plain" });
    }
    res.end("Upstream error\n");
  });

  // Handle client disconnect
  req.on("close", () => {
    if (!res.writableEnded) {
      upstreamReq.destroy();
    }
  });

  res.on("close", () => {
    if (!upstreamReq.destroyed) {
      upstreamReq.destroy();
    }
  });

  // Forward request body
  if (req.method === "POST") {
    req.pipe(upstreamReq);
  } else {
    upstreamReq.end();
  }
});

// ---- Startup ------------------------------------------------------------------

server.listen(PORT, HOST, () => {
  console.log(`gh-mcp-proxy listening on ${HOST}:${PORT}`);
  console.log(`Upstream: https://${UPSTREAM_HOST}${UPSTREAM_PATH}`);
  console.log(`Access issuer: ${ACCESS_ISSUER}`);
  console.log(`Access audiences: ${ACCESS_AUDS.join(", ")}`);
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("SIGTERM received, closing server...");
  server.close(() => process.exit(0));
});

process.on("SIGINT", () => {
  console.log("SIGINT received, closing server...");
  server.close(() => process.exit(0));
});