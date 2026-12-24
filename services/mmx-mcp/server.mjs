// mmx-mcp: one MCP endpoint for Claude Duet that combines
//   1. status tools (machines, agents, open tasks, active runs, token use),
//   2. every tool of Multica's public MCP gateway (issues, comments, docs, ...),
//   3. every tool of the MOCT memory MCP (`multica moct-mcp`: memory_*).
// Upstream tool lists are read live, so new upstream tools appear here without
// a code change. Multica write tools (create_issue, update_issue, add_comment,
// create_doc, edit_doc) are served locally with a mag_ agent token, so they show
// as the Claude Arc agent (M-1124); the gateway's own write tools, which would act
// as the Owner's PAT, are never exposed. They CAN wake agents: that is intended.
//
// Transport: stateless streamable HTTP on POST /mcp. Access to the public
// hostname is gated by Cloudflare Access (Managed OAuth) in front of it; tailnet
// clients may use a bearer token instead (auth.mjs).
import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { createRemoteJWKSet, jwtVerify } from "jose";
import * as status from "./status.mjs";
import { parseClientTokens, bearerClient } from "./auth.mjs";
import * as writes from "./writes.mjs";
import * as threads from "./threads.mjs";
import * as wsTools from "./workspace-tools.mjs";
import * as contextTools from "./context-tools.mjs";
import { withWorkspace, resolveWorkspace, WorkspaceError } from "./workspaces.mjs";

const { cfg } = status;
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8794);
const MULTICA_MCP_URL = process.env.MULTICA_MCP_URL || `${cfg.url}/mcp`;
const MULTICA_BIN = process.env.MULTICA_BIN || "multica";
// Cloudflare Access: team domain like https://<team>.cloudflareaccess.com, and
// the Access application's AUD tag. Every /mcp request must then carry a valid
// Cf-Access-Jwt-Assertion. ACCESS_AUD may list several comma-separated tags so
// the legacy host and the path-hosted app can both front this process.
const ACCESS_ISSUER = (process.env.ACCESS_TEAM_DOMAIN || "").replace(/\/+$/, "");
const ACCESS_AUDS = (process.env.ACCESS_AUD || "").split(",").map((s) => s.trim()).filter(Boolean);
const ACCESS_ON = Boolean(ACCESS_ISSUER && ACCESS_AUDS.length);
const jwks = ACCESS_ON ? createRemoteJWKSet(new URL(`${ACCESS_ISSUER}/cdn-cgi/access/certs`)) : null;
// Tailnet clients that cannot do Access sign-in send their own bearer token. Public
// requests never get this far without Access, which the edge enforces.
const CLIENT_TOKENS = parseClientTokens(process.env.MMX_CLIENT_TOKENS);
const AUTH_ON = ACCESS_ON || CLIENT_TOKENS.length > 0;
const MOCT_ENABLED = Boolean(process.env.MOCT_BASE_URL);

if (!cfg.url || !cfg.token || !cfg.workspace) {
  console.error("MULTICA_URL, MULTICA_TOKEN and MULTICA_WORKSPACE_ID must be set");
  process.exit(1);
}
// This server can write as the token's owner, so never listen beyond loopback
// without sign-in checks, and reject a half-set Access config.
if (Boolean(ACCESS_ISSUER) !== Boolean(ACCESS_AUDS.length) || (!ACCESS_ON && !["127.0.0.1", "::1", "localhost"].includes(HOST))) {
  console.error("ACCESS_TEAM_DOMAIN and ACCESS_AUD must both be set (required unless HOST is loopback)");
  process.exit(1);
}
if (writes.writeIdentityProblem()) console.error(`warning: ${writes.writeIdentityProblem()} (reads still work; writes will fail, never fall back to the owner token)`);
if (MOCT_ENABLED && !process.env.MOCT_EXPERT_ID) {
  console.error("MOCT_EXPERT_ID (multica:agent:<uuid>) must be set when MOCT_BASE_URL is set");
  process.exit(1);
}

// ---- Status tools (local) ----------------------------------------------------

const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const obj = (properties = {}, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const STATUS_TOOLS = [
  {
    def: { name: "status_summary", title: "MMX status summary", description: "One-call overview: machines online, working agents, open task counts, active runs. Read only.", inputSchema: obj(), annotations: RO },
    run: () => status.statusSummary(),
  },
  {
    def: {
      name: "machines", title: "Machines online", description: "Machines (daemon hosts) and their agent runtimes, with online status and last-seen time. Read only.",
      inputSchema: obj({ include_offline: { type: "boolean", description: "Include offline machines (default true)" } }), annotations: RO,
    },
    run: (a) => status.machines(a),
  },
  {
    def: {
      name: "agents", title: "Agents", description: "Agents with status (idle/working), model, and the runtime/machine each is bound to. Read only.",
      inputSchema: obj({ include_archived: { type: "boolean", description: "Include archived agents (default false)" } }), annotations: RO,
    },
    run: (a) => status.agents(a),
  },
  {
    def: {
      name: "open_tasks", title: "Open tasks", description: "Open issues (not done/cancelled), most recently active first, with counts per status category. Read only.",
      inputSchema: obj({
        category: { type: "string", enum: status.OPEN_CATEGORIES, description: "Only this status category" },
        project: { type: "string", description: "Project title contains this text" },
        assignee: { type: "string", description: "Assignee name contains this text" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Max issues to list (default 50)" },
      }),
      annotations: RO,
    },
    run: (a) => status.openTasks(a),
  },
  {
    def: { name: "active_runs", title: "Active runs", description: "Agent runs that are running or queued right now, with agent, issue and machine. Read only.", inputSchema: obj(), annotations: RO },
    run: () => status.activeRuns(),
  },
  {
    def: {
      name: "task_usage", title: "Token use for a task", description: "Token use for one issue (e.g. M-1117): totals, plus per-run tokens for its 15 most recent runs. Read only.",
      inputSchema: obj(
        {
          issue: { type: "string", pattern: "^[A-Za-z0-9-]+$", description: "Issue identifier like M-1117, or issue UUID" },
          include_runs: { type: "boolean", description: "Include per-run breakdown (default true)" },
        },
        ["issue"],
      ),
      annotations: RO,
    },
    run: (a) => status.taskUsage(a),
  },
];

// ---- Upstream MCP servers (proxied) -------------------------------------------

class Upstream {
  constructor(name, makeTransport) {
    this.name = name;
    this.makeTransport = makeTransport;
    this.client = null;
    this.connecting = null;
    this.tools = [];
    this.toolsAt = 0;
  }
  async connect() {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = (async () => {
        const c = new Client({ name: "mmx-mcp", version: "0.2.0" });
        c.onclose = () => { if (this.client === c) this.client = null; };
        await c.connect(this.makeTransport());
        this.client = c;
        return c;
      })().finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }
  reset() {
    const c = this.client;
    this.client = null;
    this.toolsAt = 0;
    if (c) c.close().catch(() => {});
  }
  async listTools() {
    if (Date.now() - this.toolsAt < 60_000) return this.tools;
    try {
      const c = await this.connect();
      const { tools } = await c.listTools();
      this.tools = tools;
      this.toolsAt = Date.now();
    } catch (err) {
      console.error(`[${this.name}] listTools failed: ${err.message}`);
      this.reset();
    }
    return this.tools; // last known list (possibly empty) when upstream is down
  }
  async callTool(name, args, readOnly) {
    for (let attempt = 0; ; attempt++) {
      let sent = false;
      try {
        const c = await this.connect();
        sent = true;
        return await c.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
      } catch (err) {
        // McpError is an answer (or timeout) on a working connection: keep it.
        const connectionFailed = !(err instanceof McpError);
        if (connectionFailed) this.reset();
        // A write that was sent may have been applied: never send it twice.
        if (attempt === 0 && connectionFailed && (readOnly || !sent)) continue;
        return { content: [{ type: "text", text: `${this.name} upstream error: ${err.message}` }], isError: true };
      }
    }
  }
}

const upstreams = [
  new Upstream(
    "multica",
    () => new StreamableHTTPClientTransport(new URL(MULTICA_MCP_URL), { requestInit: { headers: { Authorization: `Bearer ${cfg.token}` } } }),
  ),
];
if (MOCT_ENABLED) {
  upstreams.push(
    new Upstream(
      "moct",
      () =>
        new StdioClientTransport({
          command: MULTICA_BIN,
          args: ["moct-mcp"],
          env: {
            PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
            HOME: process.env.HOME || process.cwd(),
            MOCT_BASE_URL: process.env.MOCT_BASE_URL,
            MOCT_WORKSPACE_ID: process.env.MOCT_WORKSPACE_ID || `multica:ws:${cfg.workspace}`,
            MOCT_EXPERT_ID: process.env.MOCT_EXPERT_ID,
            ...(process.env.MOCT_READ_EXPERT_ID ? { MOCT_READ_EXPERT_ID: process.env.MOCT_READ_EXPERT_ID } : {}),
            ...(process.env.MOCT_TASK_REF ? { MOCT_TASK_REF: process.env.MOCT_TASK_REF } : {}),
            ...(process.env.MOCT_CHANNEL_REF ? { MOCT_CHANNEL_REF: process.env.MOCT_CHANNEL_REF } : {}),
          },
          stderr: "inherit",
        }),
    ),
  );
}

// tool name -> handler; status tools win name clashes, then upstream order.
const WS_ARG = {
  type: "string",
  description: "Workspace slug, id or name (see the `workspaces` tool). Default: the server's home workspace.",
};
// Status, write and thread tools act on one workspace per call.
const withWsArg = (t) => ({ ...t, def: { ...t.def, inputSchema: { ...t.def.inputSchema, properties: { ...t.def.inputSchema.properties, workspace: WS_ARG } } } });

async function toolTable() {
  const table = new Map();
  for (const t of wsTools.WORKSPACE_TOOLS) table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  for (const t0 of STATUS_TOOLS) { const t = withWsArg(t0); table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) }); }
  const lists = await Promise.all(upstreams.map((u) => u.listTools().then((tools) => [u, tools])));
  for (const t0 of writes.WRITE_TOOLS) { const t = withWsArg(t0); table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) }); }
  for (const t0 of threads.THREAD_TOOLS) { const t = withWsArg(t0); table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) }); }
  for (const t0 of contextTools.CONTEXT_TOOLS) { const t = withWsArg(t0); table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) }); }
  for (const [u, tools] of lists) {
    for (const def of tools) {
      if (table.has(def.name)) continue;
      // Fail closed: the owner-token Multica gateway only serves reads. A write it
      // adds later stays hidden until it gets an agent-token implementation.
      if (u.name === "multica" && def.annotations?.readOnlyHint !== true) continue;
      const wsAware = u.name === "multica" && def.inputSchema?.properties?.workspace;
      table.set(def.name, {
        def,
        // Multica gateway reads take a workspace slug; default to the home one so
        // a call without it keeps working now the owner PAT sees several.
        call: async (a) => {
          if (!wsAware) return u.callTool(def.name, a, def.annotations?.readOnlyHint === true);
          try {
            const ws = await resolveWorkspace(typeof a.workspace === "string" ? a.workspace : "");
            return u.callTool(def.name, { ...a, workspace: ws.slug || ws.id }, true);
          } catch (err) {
            return { content: [{ type: "text", text: err.message }], isError: true };
          }
        },
      });
    }
  }
  return table;
}

async function runLocal(t, args) {
  try {
    const { workspace, ...rest } = args || {};
    const data = t.def.name === "workspaces" ? await t.run(rest) : await withWorkspace(workspace, () => t.run(rest));
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data };
  } catch (err) {
    const msg = err instanceof status.MulticaError || err instanceof writes.WriteError || err instanceof WorkspaceError ? err.message : `internal error: ${err.message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

function buildServer() {
  const server = new Server(
    { name: "mmx", version: "0.2.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "MMX (Multica) for Claude Duet, across all of the owner's workspaces: call `workspaces` to list them (with include_status for a summary of each), then pass `workspace` (slug) to any status, Multica, write or thread tool; without it the home workspace is used. Writes in a workspace with no agent identity (write_identity: none) fail; they never fall back to the owner. MOCT memory tools stay on the home workspace. Status tools (status_summary, machines, agents, open_tasks, active_runs, task_usage) are read only. " +
        "Multica tools (list_issues, get_issue, search, create_issue, update_issue, add_comment, docs, ...) and MOCT memory tools (memory_*) are passed through. " +
        "Multica writes (create_issue, update_issue, add_comment, create_doc, edit_doc) are recorded as the Claude Arc agent, not the owner; commenting on, assigning or moving an agent's issue can start an agent run. Thread tools (thread_list, thread_read, thread_post) read and post in the Workspace and Project threads; a thread post is recorded as Claude Arc and never starts an agent run. Start with status_summary.",
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...(await toolTable()).values()].map((t) => t.def) }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const t = (await toolTable()).get(req.params.name);
    if (!t) return { content: [{ type: "text", text: `unknown tool: ${req.params.name}` }], isError: true };
    return t.call(req.params.arguments || {});
  });
  return server;
}

// ---- HTTP ----------------------------------------------------------------------

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2_000_000) throw new Error("body too large");
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

const rpcError = (res, status, code, message) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));

const httpServer = http.createServer(async (req, res) => {
  // The public path is /mmx/mcp on multica.ddvnguyen.com; the legacy host
  // mmx-mcp.ddvnguyen.com reaches the same process at /mcp without a prefix.
  const { pathname: rawPath } = new URL(req.url, "http://x");
  const pathname = rawPath === "/mmx" || rawPath.startsWith("/mmx/") ? rawPath.slice(4) || "/" : rawPath;
  if (pathname === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  if (pathname !== "/mcp") {
    res.writeHead(404).end();
    return;
  }
  if (AUTH_ON && !bearerClient(req.headers.authorization, CLIENT_TOKENS)) {
    try {
      if (!ACCESS_ON) throw new Error("Access is off");
      await jwtVerify(String(req.headers["cf-access-jwt-assertion"] || ""), jwks, { issuer: ACCESS_ISSUER, audience: ACCESS_AUDS });
    } catch {
      rpcError(res, 403, -32000, "Cloudflare Access sign-in or a client token required");
      return;
    }
  }
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    rpcError(res, 405, -32000, "Method not allowed"); // stateless: no SSE stream, no sessions
    return;
  }
  let body;
  try {
    body = await readJson(req);
  } catch {
    rpcError(res, 400, -32700, "Parse error");
    return;
  }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error("mcp request failed:", err);
    if (!res.headersSent) res.writeHead(500).end();
  }
});

const shutdown = () => {
  for (const u of upstreams) u.reset();
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

httpServer.listen(PORT, HOST, () =>
  console.log(`mmx-mcp on http://${HOST}:${PORT}/mcp and /mmx/mcp (upstreams: ${upstreams.map((u) => u.name).join(", ")})`),
);
