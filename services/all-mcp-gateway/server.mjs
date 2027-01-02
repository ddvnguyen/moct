// all-mcp-gateway: constant 3-tool MCP gateway (search_tools, describe_tool, codemode).

import fs from "node:fs";
import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { clampTimeoutMs, createSandbox, DEFAULT_TIMEOUT_MS, runCodemode } from "./codemode.mjs";
import { getConfig, loadConfig, onConfigChange, watchConfig } from "./config.mjs";
import { classifyTool } from "./policy.mjs";
import { describeTools, searchTools } from "./search.mjs";
import { UpstreamManager } from "./upstream.mjs";

const VERSION = "0.1.0";
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8799);
const GATE_PORT = Number(process.env.GATE_PORT || 8798);
const GATE_HOST = process.env.GATE_HOST || "0.0.0.0";
const IDENTITY_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const IDENTITY_PATH_RE = /^\/i\/([a-z0-9][a-z0-9_-]{0,31})\/mcp\/?$/i;

export function normalizeIdentitySlug(raw) {
  const s = String(raw || "")
    .trim()
    .toLowerCase();
  return IDENTITY_SLUG_RE.test(s) ? s : null;
}

/**
 * 3-layer identity resolution (most specific wins):
 *   1. explicit arg (per-call mmx_* `identity` or codemode `identity`)
 *   2. store.__identity (persisted via codemode storeWrites from mmx_identity use)
 *   3. connector path (/i/<slug>/mcp or /mcp?identity=<slug>)
 *   4. tailnet bearer token label (mapped via ALL_MCP_CLIENT_IDENTITIES or label slug)
 *   5. configured default_identity (ALL_MCP_DEFAULT_IDENTITY, default null -> fail-closed)
 */
export function resolveIdentity({
  argIdentity,
  storeIdentity,
  pathIdentity,
  bearerLabel,
  defaultIdentity,
} = {}) {
  if (argIdentity !== undefined && argIdentity !== null && String(argIdentity).trim() !== "") {
    const a = normalizeIdentitySlug(argIdentity);
    if (!a) {
      throw new Error(
        `invalid identity "${String(argIdentity).trim()}" (must match ${IDENTITY_SLUG_RE})`,
      );
    }
    return { slug: a, source: "arg" };
  }
  if (
    storeIdentity !== undefined &&
    storeIdentity !== null &&
    String(storeIdentity).trim() !== ""
  ) {
    const s = normalizeIdentitySlug(storeIdentity);
    if (!s) {
      throw new Error(
        `invalid store identity "${String(storeIdentity).trim()}" (must match ${IDENTITY_SLUG_RE})`,
      );
    }
    return { slug: s, source: "store" };
  }
  const p = normalizeIdentitySlug(pathIdentity);
  if (p) return { slug: p, source: "path" };
  const b = bearerLabel && bearerLabel !== "anon" ? normalizeIdentitySlug(bearerLabel) : null;
  if (b) return { slug: b, source: "bearer" };
  const d = normalizeIdentitySlug(defaultIdentity);
  if (d) return { slug: d, source: "default" };
  return { slug: null, source: "none" };
}

export function extractPathIdentity(url) {
  const m = IDENTITY_PATH_RE.exec(url.pathname || "");
  if (m) return { matched: true, slug: normalizeIdentitySlug(m[1]) };
  if (url.pathname === "/mcp") {
    const q = url.searchParams?.get("identity");
    return { matched: true, slug: q ? normalizeIdentitySlug(q) : null };
  }
  return { matched: false, slug: null };
}

export function stripToolboxHeaders(headers) {
  if (!headers || typeof headers !== "object") return;
  delete headers["x-toolbox-identity"];
  delete headers["x-toolbox-owner-email"];
}

function parseClientIdentities(raw) {
  if (!raw || !String(raw).trim()) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

function splitList(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseClientTokens(raw) {
  const out = [];
  for (const part of String(raw || "").split(",")) {
    const t = part.trim();
    if (!t) continue;
    const idx = t.indexOf(":");
    if (idx < 0) {
      out.push({ token: t, label: "anon" });
      continue;
    }
    out.push({ token: t.slice(idx + 1), label: t.slice(0, idx) });
  }
  return out;
}

// Pure env readers so startup validation and owner checks can be unit tested.
export function readAccessConfig(env = process.env) {
  const issuer = (env.ACCESS_TEAM_DOMAIN || "").replace(/\/+$/, "");
  const auds = splitList(env.ACCESS_AUD);
  const ownerEmails = new Set(
    splitList(env.MMX_OWNER_EMAILS || env.ALL_MCP_OWNER_EMAILS || "").map((e) => e.toLowerCase()),
  );
  const accessOn = Boolean(issuer && auds.length > 0);
  return { issuer, auds, ownerEmails, accessOn };
}

// Fail closed: when Cloudflare Access is configured, an empty owner allow-list
// must refuse to start instead of accepting any valid Access JWT.
export function validateStartupConfig(env = process.env) {
  const access = readAccessConfig(env);
  if (access.accessOn && access.ownerEmails.size === 0) {
    throw new Error(
      "refusing to start: Cloudflare Access is enabled (ACCESS_TEAM_DOMAIN + ACCESS_AUD) but MMX_OWNER_EMAILS/ALL_MCP_OWNER_EMAILS is empty; any valid Access JWT would be accepted",
    );
  }
  return access;
}

export function isOwnerEmail(email, env = process.env) {
  const { ownerEmails } = readAccessConfig(env);
  const e = String(email || "").toLowerCase();
  return ownerEmails.size > 0 && ownerEmails.has(e);
}

let runtime = null;
function getRuntime() {
  if (runtime) return runtime;
  const access = readAccessConfig(process.env);
  runtime = {
    ...access,
    jwks: access.accessOn
      ? createRemoteJWKSet(new URL(`${access.issuer}/cdn-cgi/access/certs`))
      : null,
    clientTokens: parseClientTokens(
      process.env.MMX_CLIENT_TOKENS || process.env.ALL_MCP_CLIENT_TOKENS,
    ),
    clientIdentities: parseClientIdentities(process.env.ALL_MCP_CLIENT_IDENTITIES),
    defaultIdentity: normalizeIdentitySlug(
      process.env.ALL_MCP_DEFAULT_IDENTITY || process.env.MMX_DEFAULT_IDENTITY || "",
    ),
    mmxGatewayToken: (process.env.MMX_GATEWAY_SERVICE_TOKEN || "").trim(),
  };
  return runtime;
}
function resetRuntime() {
  runtime = null;
}

const upstream = new UpstreamManager();

let cachedTools = [];

async function refreshUpstream() {
  const cfg = getConfig();
  await upstream.reconnectAll(cfg);
  cachedTools = upstream.allTools();
  // rebuild sandbox tools lazily per call (use cachedTools)
  return cachedTools;
}

function extractAuditStatus(result) {
  const text = result?.content?.[0]?.text;
  if (result?.isError) {
    try {
      return JSON.parse(text).httpStatus ?? "tool_error";
    } catch {
      return "tool_error";
    }
  }
  if (typeof text === "string") {
    try {
      const parsed = JSON.parse(text);
      if (parsed?.dryRun === true) return "dry_run";
      if (parsed?.state) return String(parsed.state);
    } catch {}
  }
  return "ok";
}

function resolveTargetId(args, ns) {
  if (!args || typeof args !== "object") return null;
  if (ns === "gemini") {
    return args.account !== undefined && args.account !== null && String(args.account) !== ""
      ? String(args.account)
      : null;
  }
  const val = args.taskId ?? args.solutionId ?? args.insightId ?? args.id;
  return val !== undefined && val !== null && String(val) !== "" ? String(val) : null;
}

function extractSelectedIdentity(result) {
  if (!result || result.isError) return null;
  if (typeof result.structuredContent?.active_identity === "string") {
    return normalizeIdentitySlug(result.structuredContent.active_identity);
  }
  const text = result?.content?.[0]?.text;
  if (typeof text === "string") {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.active_identity === "string") {
        return normalizeIdentitySlug(parsed.active_identity);
      }
    } catch {}
  }
  return null;
}

function buildSandbox({
  actor = "unknown",
  ownerEmail = null,
  codemodeIdentity = null,
  storeIdentity = null,
  pathIdentity = null,
  bearerLabel = null,
  defaultIdentity = null,
  mmxGatewayToken = "",
  tools = cachedTools,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  callToolFn = (ns, tool, args, opts) => upstream.callTool(ns, tool, args, opts),
  auditLog = (entry) => console.log(JSON.stringify(entry)),
  onIdentitySelected = null,
} = {}) {
  const toolMeta = new Map(tools.map((t) => [`${t.namespace}::${t.name}`, t]));
  let sessionSelectedIdentity = null;
  return createSandbox(
    tools,
    async (ns, tool, args) => {
      const meta = toolMeta.get(`${ns}::${tool}`);
      const isRead =
        classifyTool(ns, tool, {
          annotations: meta?.annotations,
          readOnlyHint: meta?.annotations?.readOnlyHint === true,
        }) === "read";
      const resolvedId = resolveIdentity({
        argIdentity: args?.identity || codemodeIdentity,
        storeIdentity: sessionSelectedIdentity || storeIdentity,
        pathIdentity,
        bearerLabel,
        defaultIdentity,
      });
      const forwardHeaders = {};
      if (ns === "mmx" || ns === "mmx_admin") {
        if (mmxGatewayToken) forwardHeaders.Authorization = `Bearer ${mmxGatewayToken}`;
        if (resolvedId.slug) forwardHeaders["X-Toolbox-Identity"] = resolvedId.slug;
        if (ownerEmail) forwardHeaders["X-Toolbox-Owner-Email"] = ownerEmail;
      }
      const callOpts = Object.keys(forwardHeaders).length
        ? { timeoutMs, headers: forwardHeaders }
        : { timeoutMs };
      if (isRead) {
        return callToolFn(ns, tool, args, callOpts);
      }
      const workspace = args?.workspace ? String(args.workspace) : null;
      const targetId = resolveTargetId(args, ns);
      try {
        const result = await callToolFn(ns, tool, args, callOpts);
        if (ns === "mmx" && tool === "identity" && args?.action === "use" && !result?.isError) {
          const active = extractSelectedIdentity(result);
          if (active) {
            sessionSelectedIdentity = active;
            if (typeof onIdentitySelected === "function") onIdentitySelected(active);
          }
        }
        const outcome = result?.isError ? "error" : "ok";
        auditLog({
          event: "tool_audit",
          ts: new Date().toISOString(),
          actor: actor || "unknown",
          identity: resolvedId.slug,
          namespace: ns,
          tool,
          workspace,
          targetId,
          outcome,
          status: extractAuditStatus(result),
        });
        return result;
      } catch (err) {
        auditLog({
          event: "tool_audit",
          ts: new Date().toISOString(),
          actor: actor || "unknown",
          identity: resolvedId.slug,
          namespace: ns,
          tool,
          workspace,
          targetId,
          outcome: "error",
          status: err?.httpStatus ?? err?.code ?? "error",
        });
        throw err;
      }
    },
    { timeoutMs },
  );
}

// Auth helpers
async function validateJwt(req) {
  const token = req.headers["cf-access-jwt-assertion"];
  if (typeof token !== "string" || !token) return { ok: false, present: false };
  const cfg = getRuntime();
  if (!cfg.jwks) return { ok: false, present: true };
  try {
    const { payload } = await jwtVerify(token, cfg.jwks, {
      issuer: cfg.issuer,
      audience: cfg.auds,
    });
    const email = String(payload.email || "").toLowerCase();
    // Fail closed: an empty owner allow-list authorizes nobody.
    if (cfg.ownerEmails.size === 0 || !cfg.ownerEmails.has(email))
      return { ok: false, present: true };
    return { ok: true, present: true, email };
  } catch {
    return { ok: false, present: true };
  }
}

function bearerClient(authHeader) {
  const m = /^Bearer\s+(.+)$/i.exec(authHeader || "");
  if (!m) return null;
  const tok = m[1].trim();
  return getRuntime().clientTokens.find((c) => c.token === tok) || null;
}

async function authenticate(req, { gate = false } = {}) {
  // returns { ok, status, actor?, via?, wwwAuthenticate? }
  const jwtRes = await validateJwt(req);
  if (jwtRes.present) {
    return jwtRes.ok
      ? { ok: true, actor: jwtRes.email || "access", via: "access" }
      : { ok: false, status: 403 };
  }
  const bc = bearerClient(req.headers.authorization);
  if (req.headers.authorization) {
    return bc
      ? { ok: true, actor: bc.label || "bearer", via: "bearer" }
      : { ok: false, status: 403 };
  }
  if (gate) {
    // Direct access to the gate listener without credentials fails closed.
    return { ok: false, status: 403 };
  }
  return { ok: false, status: 401, wwwAuthenticate: 'Bearer realm="OAuth"' };
}

// MCP server factory
function createMcpServer({
  actor = "unknown",
  via = "none",
  ownerEmail = null,
  pathIdentity = null,
  gate = false,
} = {}) {
  const server = new Server(
    { name: "all-mcp-gateway", version: VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: "search_tools",
          description:
            "Keyword/fuzzy search over connected upstream MCP tools. Returns name, namespace, description only.",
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
              names: {
                type: "array",
                items: { type: "string" },
                description: "Tool names (namespace_tool or tool name)",
              },
            },
            required: ["names"],
            additionalProperties: false,
          },
        },
        {
          name: "codemode",
          description:
            'Execute an async JS body in a QuickJS WASM sandbox with injected tools.<namespace>_<tool>(args), ALL_TOOLS, text(), image(), store()/load(). Pass the previous store map in `store`; changes are returned in `storeWrites` for the caller to persist. For MMX writes, pass `identity` or call `tools.mmx_identity({ action: "use", identity })` to attribute comments/posts to your cloud identity (claude, gemini, stitch-loop, ...).',
          inputSchema: {
            type: "object",
            properties: {
              code: { type: "string", description: "Async JS function body" },
              store: {
                type: "object",
                description:
                  "Persisted store values available to load(key); updates come back in result.storeWrites",
                additionalProperties: true,
              },
              identity: {
                type: "string",
                description:
                  'Optional MMX cloud identity slug (e.g. "claude", "gemini", "stitch-loop") overriding store/path/bearer identity for this codemode call.',
              },
              timeout_ms: {
                type: "number",
                description:
                  "Optional execution timeout in ms (default 60000; capped at 95000 on public Access gate and 300000 on loopback/tailnet bearer)",
              },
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
      const store =
        args?.store && typeof args.store === "object" && !Array.isArray(args.store)
          ? args.store
          : undefined;
      const timeoutMs = clampTimeoutMs(args?.timeout_ms, { gate });
      const rt = getRuntime();
      const mappedBearer = via === "bearer" ? rt.clientIdentities?.[actor] || actor : null;
      const codemodeIdentity = typeof args?.identity === "string" ? args.identity : null;
      if (codemodeIdentity !== null && codemodeIdentity.trim() !== "") {
        if (!normalizeIdentitySlug(codemodeIdentity)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: {
                    kind: "invalid_identity",
                    message: `invalid identity "${codemodeIdentity.trim()}" (must match ${IDENTITY_SLUG_RE})`,
                  },
                }),
              },
            ],
            isError: true,
          };
        }
      }
      let selectedIdentity = null;
      const sb = buildSandbox({
        actor,
        ownerEmail,
        codemodeIdentity,
        storeIdentity: typeof store?.__identity === "string" ? store.__identity : null,
        pathIdentity,
        bearerLabel: mappedBearer,
        defaultIdentity: rt.defaultIdentity,
        mmxGatewayToken: rt.mmxGatewayToken,
        timeoutMs,
        onIdentitySelected: (slug) => {
          selectedIdentity = slug;
        },
      });
      try {
        const result = await runCodemode(sb, code, { store, timeoutMs });
        if (selectedIdentity) {
          result.storeWrites = result.storeWrites || {};
          result.storeWrites.set = {
            ...(result.storeWrites.set || {}),
            __identity: selectedIdentity,
          };
          if (Array.isArray(result.storeWrites.delete)) {
            result.storeWrites.delete = result.storeWrites.delete.filter((k) => k !== "__identity");
          }
        }
        await sb.close();
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (err) {
        try {
          await sb.close();
        } catch {}
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: false,
                error: { kind: "sandbox", message: err?.message || String(err) },
              }),
            },
          ],
          isError: true,
        };
      }
    }
    throw new Error(`unknown tool: ${name}`);
  });

  return server;
}

function createRequestHandler({ gate = false } = {}) {
  return async (req, res) => {
    // Strip any client-supplied internal identity/owner headers at the gate.
    stripToolboxHeaders(req.headers);
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
      return;
    }
    const route = extractPathIdentity(url);
    if (!route.matched) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found\n");
      return;
    }

    const auth = await authenticate(req, { gate });
    if (!auth.ok) {
      const headers = { "Content-Type": "text/plain" };
      if (auth.wwwAuthenticate) headers["WWW-Authenticate"] = auth.wwwAuthenticate;
      res.writeHead(auth.status, headers);
      res.end(auth.status === 401 ? "Unauthorized\n" : "Forbidden\n");
      return;
    }

    const isAccessGate = auth.via === "access" || (gate && auth.via !== "bearer");
    const ownerEmail = auth.via === "access" && isOwnerEmail(auth.actor) ? auth.actor : null;
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = createMcpServer({
      actor: auth.actor,
      via: auth.via,
      ownerEmail,
      pathIdentity: route.slug,
      gate: isAccessGate,
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };
}

// HTTP servers: internal app listener (loopback) and Access gate listener.
const httpServer = http.createServer(createRequestHandler({ gate: false }));
const gateServer = http.createServer(createRequestHandler({ gate: true }));

function loadEnvFile(
  envFile = process.env.ALL_MCP_ENV_FILE || "/etc/all-mcp/env",
  targetEnv = process.env,
) {
  try {
    const raw = fs.readFileSync(envFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (m && !targetEnv[m[1]]) targetEnv[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
}

async function main() {
  // load env file before reading Access/client token config
  loadEnvFile();
  validateStartupConfig(process.env);
  resetRuntime();

  loadConfig();
  watchConfig();
  onConfigChange(async () => {
    try {
      await refreshUpstream();
    } catch (e) {
      console.error("refresh failed:", e?.message);
    }
  });
  await refreshUpstream();

  httpServer.listen(PORT, HOST, () => {
    console.log(`all-mcp-gateway listening on ${HOST}:${PORT}`);
    console.log(`upstreams: ${Object.keys(getConfig().mcpServers || {}).join(", ") || "(none)"}`);
    console.log(`tools: search_tools, describe_tool, codemode`);
  });

  if (GATE_PORT && GATE_PORT !== PORT) {
    gateServer.listen(GATE_PORT, GATE_HOST, () => {
      console.log(`all-mcp-gateway Access gate listening on ${GATE_HOST}:${GATE_PORT}`);
    });
  } else if (GATE_PORT === PORT) {
    console.warn("GATE_PORT equals PORT; Access gate listener not started");
  }

  const shutdown = async () => {
    await upstream.close();
    gateServer.close();
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}

export { authenticate, buildSandbox, createMcpServer, refreshUpstream, validateJwt };
