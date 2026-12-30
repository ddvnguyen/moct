// all-mcp-gateway: constant 3-tool MCP gateway (search_tools, describe_tool, codemode).
import http from "node:http";
import fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { loadConfig, watchConfig, getConfig, onConfigChange } from "./config.mjs";
import { UpstreamManager } from "./upstream.mjs";
import { searchTools, describeTools } from "./search.mjs";
import { createSandbox, runCodemode } from "./codemode.mjs";

const VERSION = "0.1.0";
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8799);
const GATE_PORT = Number(process.env.GATE_PORT || 8798);

// Access config
const ACCESS_ISSUER = (process.env.ACCESS_TEAM_DOMAIN || "").replace(/\/+$/, "");
const ACCESS_AUDS = (process.env.ACCESS_AUD || "").split(",").map((s) => s.trim()).filter(Boolean);
const ACCESS_ON = Boolean(ACCESS_ISSUER && ACCESS_AUDS.length);
const jwks = ACCESS_ON ? createRemoteJWKSet(new URL(`${ACCESS_ISSUER}/cdn-cgi/access/certs`)) : null;

// Client tokens (tailnet)
function parseClientTokens(raw) {
  const out = [];
  for (const part of String(raw || "").split(",")) {
    const t = part.trim();
    if (!t) continue;
    const idx = t.indexOf(":");
    if (idx < 0) { out.push({ token: t, label: "anon" }); continue; }
    out.push({ token: t.slice(idx + 1), label: t.slice(0, idx) });
  }
  return out;
}
const CLIENT_TOKENS = parseClientTokens(process.env.MMX_CLIENT_TOKENS || process.env.ALL_MCP_CLIENT_TOKENS);

const OWNER_EMAILS = new Set((process.env.MMX_OWNER_EMAILS || process.env.ALL_MCP_OWNER_EMAILS || "")
  .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));

const upstream = new UpstreamManager();

let sandbox = null;
let cachedTools = [];

async function refreshUpstream() {
  const cfg = getConfig();
  await upstream.reconnectAll(cfg);
  cachedTools = upstream.allTools();
  // rebuild sandbox tools lazily per call (use cachedTools)
  return cachedTools;
}

function buildSandbox() {
  return createSandbox(cachedTools, (ns, tool, args) => upstream.callTool(ns, tool, args));
}

// Auth helpers
async function validateJwt(req) {
  const token = req.headers["cf-access-jwt-assertion"];
  if (typeof token !== "string" || !token) return { ok: false, present: false };
  if (!jwks) return { ok: false, present: true };
  try {
    const { payload } = await jwtVerify(token, jwks, { issuer: ACCESS_ISSUER, audience: ACCESS_AUDS });
    const email = (payload.email || "").toLowerCase();
    if (OWNER_EMAILS.size > 0 && !OWNER_EMAILS.has(email)) return { ok: false, present: true };
    return { ok: true, present: true, email };
  } catch {
    return { ok: false, present: true };
  }
}

function bearerClient(authHeader) {
  const m = /^Bearer\s+(.+)$/i.exec(authHeader || "");
  if (!m) return null;
  const tok = m[1].trim();
  return CLIENT_TOKENS.find((c) => c.token === tok) || null;
}

async function authenticate(req) {
  // returns { ok, status, wwwAuthenticate? }
  const jwtRes = await validateJwt(req);
  if (jwtRes.present) {
    return jwtRes.ok ? { ok: true } : { ok: false, status: 403 };
  }
  const bc = bearerClient(req.headers.authorization);
  if (req.headers.authorization) {
    return bc ? { ok: true } : { ok: false, status: 403 };
  }
  return { ok: false, status: 401, wwwAuthenticate: 'Bearer realm="OAuth"' };
}

// MCP server factory
function createMcpServer() {
  const server = new Server({ name: "all-mcp-gateway", version: VERSION }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "search_tools",
          description: "Keyword/fuzzy search over connected upstream MCP tools. Returns name, namespace, description only.",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", description: "Search query" },
              namespace: { type: "string", description: "Optional namespace filter" },
            },
            additionalProperties: false,
          },
        },
        {
          name: "describe_tool",
          description: "Return exact input schemas for 1-5 requested tools.",
          inputSchema: {
            type: "object",
            properties: {
              names: { type: "array", items: { type: "string" }, description: "Tool names (namespace_tool or tool name)" },
            },
            required: ["names"],
            additionalProperties: false,
          },
        },
        {
          name: "codemode",
          description: "Execute an async JS body in a QuickJS WASM sandbox with injected tools.<namespace>_<tool>(args), ALL_TOOLS, text(), image(), store()/load().",
          inputSchema: {
            type: "object",
            properties: {
              code: { type: "string", description: "Async JS function body" },
            },
            required: ["code"],
            additionalProperties: false,
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (name === "search_tools") {
      const tools = searchTools(cachedTools, { query: args?.query, namespace: args?.namespace });
      return { content: [{ type: "text", text: JSON.stringify(tools) }] };
    }
    if (name === "describe_tool") {
      const descs = describeTools(cachedTools, args?.names || []);
      return { content: [{ type: "text", text: JSON.stringify(descs) }] };
    }
    if (name === "codemode") {
      const code = String(args?.code || "");
      const sb = buildSandbox();
      try {
        const result = await runCodemode(sb, code, { store: args?.store });
        await sb.close();
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err) {
        try { await sb.close(); } catch {}
        return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: { kind: "sandbox", message: err?.message || String(err) } }) }], isError: true };
      }
    }
    throw new Error(`unknown tool: ${name}`);
  });

  return server;
}

// HTTP server
const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname === "/healthz") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok");
    return;
  }
  if (url.pathname !== "/mcp") {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found\n");
    return;
  }

  // authenticate
  const auth = await authenticate(req);
  if (!auth.ok) {
    const headers = { "Content-Type": "text/plain" };
    if (auth.wwwAuthenticate) headers["WWW-Authenticate"] = auth.wwwAuthenticate;
    res.writeHead(auth.status, headers);
    res.end(auth.status === 401 ? "Unauthorized\n" : "Forbidden\n");
    return;
  }

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const server = createMcpServer();
  await server.connect(transport);
  await transport.handleRequest(req, res);
});

async function main() {
  // load env file if present
  const envFile = process.env.ALL_MCP_ENV_FILE || "/etc/all-mcp/env";
  try {
    const raw = fs.readFileSync(envFile, "utf8");
    for (const line of raw.split(/\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}

  loadConfig();
  watchConfig();
  onConfigChange(async () => { try { await refreshUpstream(); } catch (e) { console.error("refresh failed:", e?.message); } });
  await refreshUpstream();

  httpServer.listen(PORT, HOST, () => {
    console.log(`all-mcp-gateway listening on ${HOST}:${PORT}`);
    console.log(`upstreams: ${Object.keys(getConfig().mcpServers || {}).join(", ") || "(none)"}`);
    console.log(`tools: search_tools, describe_tool, codemode`);
  });

  const shutdown = async () => {
    await upstream.close();
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => { console.error(err?.message || err); process.exit(1); });
}

export { createMcpServer, authenticate, validateJwt, refreshUpstream, buildSandbox };
