// dsh-mcp-proxy (M-1246): pass-through to dsh-mcp-server-pro on dsh-z, served at
// https://dsh-mcp.ddvnguyen.com/mcp with the same sign-in as mmx-mcp /mcp
// (Cloudflare Access JWT, or a per-client bearer token). It declares no tools.
//
// Only an allow-list of headers is forwarded, so cookies, cf-access-* and the
// caller's Authorization never reach DSH. The query string is never forwarded.
import http from "node:http";
import { pipeline } from "node:stream";
import { pathToFileURL } from "node:url";
import { createRemoteJWKSet, jwtVerify } from "jose";
// Same auth code as mmx-mcp; on the host this resolves to /opt/mmx-mcp/auth.mjs.
import { parseClientTokens, bearerClient } from "../mmx-mcp/auth.mjs";

const REQUEST_HEADERS = [
  "content-type",
  "content-length",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
];
const DROP_RESPONSE_HEADERS = new Set([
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

export function createProxyServer({
  upstreamUrl,
  upstreamToken,
  clients = [],
  jwks,
  issuer,
  audiences = [],
}) {
  const upstream = new URL(upstreamUrl);

  const signedIn = async (req) => {
    if (bearerClient(req.headers.authorization, clients)) return true;
    const jwt = req.headers["cf-access-jwt-assertion"];
    if (!jwks || typeof jwt !== "string" || !jwt) return false;
    try {
      await jwtVerify(jwt, jwks, { issuer, audience: audiences });
      return true;
    } catch {
      return false;
    }
  };

  const reply = (res, status, message, headers = {}) =>
    res.writeHead(status, { "content-type": "text/plain", ...headers }).end(message);

  return http.createServer(async (req, res) => {
    const path = req.url.split("?")[0];
    if (path === "/healthz") return reply(res, 200, "ok");
    if (path !== "/mcp") return reply(res, 404, "Not found\n");
    if (!(await signedIn(req)))
      return reply(res, 403, "Cloudflare Access sign-in or a client token required\n");
    if (!["GET", "POST", "DELETE"].includes(req.method))
      return reply(res, 405, "Method not allowed\n", { allow: "GET, POST, DELETE" });
    if (res.destroyed) return;

    const headers = { authorization: `Bearer ${upstreamToken}` };
    for (const name of REQUEST_HEADERS)
      if (req.headers[name] !== undefined) headers[name] = req.headers[name];

    const upstreamReq = http.request(upstream, { method: req.method, headers }, (upstreamRes) => {
      const out = {};
      for (const [k, v] of Object.entries(upstreamRes.headers))
        if (!DROP_RESPONSE_HEADERS.has(k)) out[k] = v;
      res.writeHead(upstreamRes.statusCode, out);
      res.flushHeaders(); // SSE: the client must see the stream open before the first event
      pipeline(upstreamRes, res, () => {});
    });
    upstreamReq.on("error", (err) => {
      console.error("upstream error:", err.code || "unknown");
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) reply(res, 502, "Upstream error\n");
    });
    // Client gone (also mid-SSE): drop the upstream leg.
    res.on("close", () => {
      if (!res.writableFinished) upstreamReq.destroy();
    });
    pipeline(req, upstreamReq, () => {});
  });
}

function main() {
  const env = process.env;
  const issuer = (env.ACCESS_TEAM_DOMAIN || "").replace(/\/+$/, "");
  const audiences = (env.ACCESS_AUD || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!env.DSH_MCP_URL || !env.DSH_MCP_TOKEN || !issuer || !audiences.length) {
    console.error("DSH_MCP_URL, DSH_MCP_TOKEN, ACCESS_TEAM_DOMAIN and ACCESS_AUD must be set");
    process.exit(1);
  }
  const server = createProxyServer({
    upstreamUrl: env.DSH_MCP_URL,
    upstreamToken: env.DSH_MCP_TOKEN,
    clients: parseClientTokens(env.MMX_CLIENT_TOKENS),
    jwks: createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)),
    issuer,
    audiences,
  });
  const host = env.HOST || "127.0.0.1";
  const port = Number(env.PORT || 8797);
  server.listen(port, host, () => console.log(`dsh-mcp-proxy on http://${host}:${port}/mcp`));
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => process.exit(0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
