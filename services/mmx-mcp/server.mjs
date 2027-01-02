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
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import * as status from "./status.mjs";
import { parseClientTokens, bearerClient } from "./auth.mjs";
import * as writes from "./writes.mjs";
import * as threads from "./threads.mjs";
import * as wsTools from "./workspace-tools.mjs";
import * as contextTools from "./context-tools.mjs";
import * as control from "./control.mjs";
import * as basalt from "./basalt.mjs";
import * as admin from "./admin.mjs";
import * as rsiTools from "./rsi-tools.mjs";
import * as identities from "./identities.mjs";
import { iconFile, iconEntries } from "./icons.mjs";
import {
  withWorkspace,
  resolveWorkspace,
  WorkspaceError,
  gatewayUrlProblem,
} from "./workspaces.mjs";

const VERSION = "0.3.0";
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
const ACCESS_AUDS = (process.env.ACCESS_AUD || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const ACCESS_ON = Boolean(ACCESS_ISSUER && ACCESS_AUDS.length);
const jwks = ACCESS_ON
  ? createRemoteJWKSet(new URL(`${ACCESS_ISSUER}/cdn-cgi/access/certs`))
  : null;
// Tailnet clients that cannot do Access sign-in send their own bearer token. Public
// requests never get this far without Access, which the edge enforces.
const CLIENT_TOKENS = parseClientTokens(process.env.MMX_CLIENT_TOKENS);
const GATEWAY_SERVICE_TOKEN = (process.env.MMX_GATEWAY_SERVICE_TOKEN || "").trim();
const GATEWAY_SERVICE_HASH = GATEWAY_SERVICE_TOKEN
  ? createHash("sha256").update(GATEWAY_SERVICE_TOKEN).digest()
  : null;
const OWNER_EMAILS = new Set(
  (process.env.MMX_OWNER_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
);
const AUTH_ON = ACCESS_ON || CLIENT_TOKENS.length > 0 || Boolean(GATEWAY_SERVICE_HASH);

function isGatewayBearer(authHeader) {
  if (!GATEWAY_SERVICE_HASH) return false;
  const token = /^Bearer +(\S+) *$/i.exec(authHeader || "")?.[1];
  if (!token) return false;
  return timingSafeEqual(GATEWAY_SERVICE_HASH, createHash("sha256").update(token).digest());
}
const MOCT_ENABLED = Boolean(process.env.MOCT_BASE_URL);
const HOME_WS = process.env.MULTICA_WORKSPACE_ID || "";

// A gateway URL of the form /w/<slug>/mcp pins every gateway read to one
// workspace; multi-workspace needs the unbound /mcp gateway.
const mcpUrlWarning = gatewayUrlProblem(MULTICA_MCP_URL);
if (mcpUrlWarning) console.error(`warning: ${mcpUrlWarning}`);

if (!cfg.url || !cfg.token || !cfg.workspace) {
  console.error("MULTICA_URL, MULTICA_TOKEN and MULTICA_WORKSPACE_ID must be set");
  process.exit(1);
}
// This server can write as the token's owner, so never listen beyond loopback
// without sign-in checks, and reject a half-set Access config.
if (
  Boolean(ACCESS_ISSUER) !== Boolean(ACCESS_AUDS.length) ||
  (!ACCESS_ON && !["127.0.0.1", "::1", "localhost"].includes(HOST))
) {
  console.error(
    "ACCESS_TEAM_DOMAIN and ACCESS_AUD must both be set (required unless HOST is loopback)",
  );
  process.exit(1);
}
if (writes.writeIdentityProblem())
  console.error(
    `warning: ${writes.writeIdentityProblem()} (reads still work; writes will fail, never fall back to the owner token)`,
  );
if (MOCT_ENABLED && !process.env.MOCT_EXPERT_ID) {
  console.error("MOCT_EXPERT_ID (multica:agent:<uuid>) must be set when MOCT_BASE_URL is set");
  process.exit(1);
}

// ---- Status tools (local) ----------------------------------------------------

const RO = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const obj = (properties = {}, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const STATUS_TOOLS = [
  {
    def: {
      name: "status_summary",
      title: "MMX status summary",
      description:
        "One-call overview: machines online, working agents, open task counts, active runs. Read only.",
      inputSchema: obj(),
      annotations: RO,
    },
    run: () => status.statusSummary(),
  },
  {
    def: {
      name: "machines",
      title: "Machines online",
      description:
        "Machines (daemon hosts) and their agent runtimes, with online status and last-seen time. Read only.",
      inputSchema: obj({
        include_offline: {
          type: "boolean",
          description: "Include offline machines (default true)",
        },
      }),
      annotations: RO,
    },
    run: (a) => status.machines(a),
  },
  {
    def: {
      name: "agents",
      title: "Agents",
      description:
        "Agents with status (idle/working), model, and the runtime/machine each is bound to. Read only.",
      inputSchema: obj({
        include_archived: {
          type: "boolean",
          description: "Include archived agents (default false)",
        },
      }),
      annotations: RO,
    },
    run: (a) => status.agents(a),
  },
  {
    def: {
      name: "open_tasks",
      title: "Open tasks",
      description:
        "Open issues (not done/cancelled), most recently active first, with counts per status category. Read only.",
      inputSchema: obj({
        category: {
          type: "string",
          enum: status.OPEN_CATEGORIES,
          description: "Only this status category",
        },
        project: { type: "string", description: "Project title contains this text" },
        assignee: { type: "string", description: "Assignee name contains this text" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Max issues to list (default 50)",
        },
      }),
      annotations: RO,
    },
    run: (a) => status.openTasks(a),
  },
  {
    def: {
      name: "active_runs",
      title: "Active runs",
      description:
        "Agent runs that are running or queued right now, with agent, issue and machine. Read only.",
      inputSchema: obj(),
      annotations: RO,
    },
    run: () => status.activeRuns(),
  },
  {
    def: {
      name: "task_usage",
      title: "Token use for a task",
      description:
        "Token use for one issue (e.g. M-1117): totals, plus per-run tokens for its 15 most recent runs. Read only.",
      inputSchema: obj(
        {
          issue: {
            type: "string",
            pattern: "^[A-Za-z0-9-]+$",
            description: "Issue identifier like M-1117, or issue UUID",
          },
          include_runs: {
            type: "boolean",
            description: "Include per-run breakdown (default true)",
          },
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
        const c = new Client({ name: "mmx-mcp", version: VERSION });
        c.onclose = () => {
          if (this.client === c) this.client = null;
        };
        await c.connect(this.makeTransport());
        this.client = c;
        return c;
      })().finally(() => {
        this.connecting = null;
      });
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
        return {
          content: [{ type: "text", text: `${this.name} upstream error: ${err.message}` }],
          isError: true,
        };
      }
    }
  }
}

const upstreams = [
  new Upstream(
    "multica",
    () =>
      new StreamableHTTPClientTransport(new URL(MULTICA_MCP_URL), {
        requestInit: { headers: { Authorization: `Bearer ${cfg.token}` } },
      }),
  ),
];
// MOCT tools are served from one `multica moct-mcp` stdio process per workspace
// (M-1145): the upstream reads its identity from env, so a call for another
// workspace goes to that workspace's own process with MOCT_WORKSPACE_ID=multica:ws:<id>
// and its expert (MOCT_EXPERT_IDS map, falling back to MOCT_EXPERT_ID). The home
// process keeps the original env exactly.
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const expertRef = (v) => (UUID_RE.test(v) ? `multica:agent:${v}` : v);
const MOCT_EXPERTS = (() => {
  const raw = (process.env.MOCT_EXPERT_IDS || "").trim();
  const map = new Map();
  if (!raw) return map;
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj))
        if (typeof v === "string" && v.trim()) map.set(k.toLowerCase(), expertRef(v.trim()));
      return map;
    }
  } catch {
    /* fall through to the warning */
  }
  console.error(
    "warning: MOCT_EXPERT_IDS must be a JSON object (workspace slug|id -> multica:agent:<uuid>); ignored",
  );
  return map;
})();

// MOCT team credentials (M-1167): every mutating /team/v1 call needs a bearer
// token bound to the calling actor. Each workspace has its own Claude Arc agent
// (MOCT_EXPERT_IDS), so tokens are per workspace too: MOCT_TEAM_TOKEN is the
// home workspace's token and MOCT_TEAM_TOKENS maps other workspaces (slug or
// id) to theirs. A workspace with no token still reads; its writes fail 401.
const MOCT_TEAM_TOKENS = (() => {
  const raw = (process.env.MOCT_TEAM_TOKENS || "").trim();
  const map = new Map();
  if (!raw) return map;
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj))
        if (typeof v === "string" && v.trim()) map.set(k.toLowerCase(), v.trim());
      return map;
    }
  } catch {
    /* fall through to the warning */
  }
  console.error(
    "warning: MOCT_TEAM_TOKENS must be a JSON object (workspace slug|id -> token); ignored",
  );
  return map;
})();
function moctTeamToken(ws, identityInfo, isLegacyOverride) {
  const slug = identityInfo?.slug ? String(identityInfo.slug).toLowerCase() : "";
  const isLegacy =
    isLegacyOverride !== undefined
      ? Boolean(isLegacyOverride)
      : identityInfo?.source === "legacy" ||
        (slug === identities.LEGACY_SLUG &&
          !identityInfo?.unknown &&
          Boolean(identityInfo?.identity));
  const wsId = String(ws?.id || "").toLowerCase();
  const wsSlug = String(ws?.slug || "").toLowerCase();
  const agentId = String(identityInfo?.wsEntry?.agent_id || "").toLowerCase();
  // Unbound gateway calls and unknown identities must never borrow Claude Arc's team token.
  if (!isLegacy) {
    if (!slug || identityInfo?.unknown) return "";
    return (
      (wsId && MOCT_TEAM_TOKENS.get(`${slug}:${wsId}`)) ||
      (wsSlug && MOCT_TEAM_TOKENS.get(`${slug}:${wsSlug}`)) ||
      (agentId && MOCT_TEAM_TOKENS.get(agentId)) ||
      MOCT_TEAM_TOKENS.get(slug) ||
      ""
    );
  }
  if (!ws || String(ws.id || "") === HOME_WS) return process.env.MOCT_TEAM_TOKEN || "";
  return MOCT_TEAM_TOKENS.get(wsId) || MOCT_TEAM_TOKENS.get(wsSlug) || "";
}

function moctTransport(workspaceId, expertId, teamToken) {
  const home = !workspaceId;
  const env = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME || process.cwd(),
    MOCT_BASE_URL: process.env.MOCT_BASE_URL,
    MOCT_WORKSPACE_ID: workspaceId
      ? `multica:ws:${workspaceId}`
      : process.env.MOCT_WORKSPACE_ID || `multica:ws:${cfg.workspace}`,
    MOCT_EXPERT_ID: expertId || process.env.MOCT_EXPERT_ID,
    ...(teamToken ? { MOCT_TEAM_TOKEN: teamToken } : {}),
    ...(home && process.env.MOCT_READ_EXPERT_ID
      ? { MOCT_READ_EXPERT_ID: process.env.MOCT_READ_EXPERT_ID }
      : {}),
    ...(home && process.env.MOCT_TASK_REF ? { MOCT_TASK_REF: process.env.MOCT_TASK_REF } : {}),
    ...(home && process.env.MOCT_CHANNEL_REF
      ? { MOCT_CHANNEL_REF: process.env.MOCT_CHANNEL_REF }
      : {}),
  };
  return new StdioClientTransport({
    command: MULTICA_BIN,
    args: ["moct-mcp"],
    env,
    stderr: "inherit",
  });
}

let moctHome = null;
const moctByWs = new Map();
if (MOCT_ENABLED) {
  moctHome = new Upstream("moct", () =>
    moctTransport(undefined, undefined, process.env.MOCT_TEAM_TOKEN || ""),
  );
  upstreams.push(moctHome);
  if (!process.env.MOCT_TEAM_TOKEN)
    console.error(
      "warning: MOCT_TEAM_TOKEN is unset; MOCT reads work, memory writes will fail with 401",
    );
}

// The MOCT upstream keyed by (workspace_id, expert_id): legacy home keeps the
// shared home process; distinct cloud identities and non-home workspaces each
// get their own isolated lazy process with their own expert_id and team token.
// Unbound gateway calls and unknown identities fail closed on writes and get a
// token-less process on reads (never moctHome / Claude Arc's team token).
function moctFor(ws, overrideIdentitySlug = "", { isRead = false } = {}) {
  if (!moctHome) return null;
  const id = ws?.id || HOME_WS;
  const ctx = identities.currentIdentityContext();
  const resolved = identities.resolveActiveIdentity(ws, overrideIdentitySlug);
  const isExplicitLegacy =
    resolved.source === "legacy" ||
    (resolved.slug === identities.LEGACY_SLUG && !resolved.unknown && Boolean(resolved.identity));
  // Direct (non-gateway) calls with no registry/identity retain legacy home behavior.
  const isUnboundDirect = !ctx?.viaGateway && !resolved.slug && !resolved.unknown;
  const isLegacy = isExplicitLegacy || isUnboundDirect;

  if (!isLegacy && (resolved.unknown || !resolved.slug)) {
    if (!isRead) {
      const avail = resolved.registered?.join(", ") || "(none)";
      if (resolved.unknown) {
        throw new identities.IdentityError(
          `MOCT memory writes are disabled: unknown cloud identity "${resolved.slug}". Registered identities: ${avail}. Pass a valid \`identity\` argument or call mmx_identity({ action: "use", identity: "<slug>" }).`,
        );
      }
      throw new identities.IdentityError(
        `MOCT memory writes are disabled: no cloud identity selected (registered: ${avail}). Pass \`identity\` on this call, call mmx_identity({ action: "use", identity: "<slug>" }), or use an identity-bound connector URL (/i/<slug>/mcp). Claude Arc's team token is not used as a fallback.`,
      );
    }
    // Reads stay working with no team token (never moctHome / Claude Arc's token).
    const roKey = `${id}::readonly::${resolved.slug || "unbound"}`;
    let u = moctByWs.get(roKey);
    if (!u) {
      u = new Upstream(`moct:${ws?.slug || id}:readonly`, () =>
        moctTransport(id, process.env.MOCT_EXPERT_ID, ""),
      );
      moctByWs.set(roKey, u);
    }
    return u;
  }

  const expert = !isLegacy
    ? resolved.wsEntry?.moct_expert_id ||
      (resolved.wsEntry?.agent_id ? `multica:agent:${resolved.wsEntry.agent_id}` : "")
    : MOCT_EXPERTS.get(String(id).toLowerCase()) ||
      MOCT_EXPERTS.get(String(ws?.slug || "").toLowerCase()) ||
      process.env.MOCT_EXPERT_ID;
  if (id === HOME_WS && isLegacy) return moctHome;
  const teamToken = moctTeamToken(ws, resolved, isLegacy);
  if (!isLegacy && !isRead && !teamToken) {
    throw new identities.IdentityError(
      `MOCT memory writes are disabled for identity "${resolved.slug}": no MOCT team token configured for it. Claude Arc's team token is not used as a fallback.`,
    );
  }
  const key = `${id}::${isLegacy ? "legacy" : resolved.slug}::${expert || "none"}::${teamToken ? "rw" : "ro"}`;
  let u = moctByWs.get(key);
  if (!u) {
    const label = isLegacy ? ws?.slug || id : `${ws?.slug || id}:${resolved.slug}`;
    u = new Upstream(`moct:${label}`, () =>
      moctTransport(id, expert || (isRead ? process.env.MOCT_EXPERT_ID : ""), teamToken),
    );
    moctByWs.set(key, u);
  }
  return u;
}

// tool name -> handler; status tools win name clashes, then upstream order.
const WS_ARG = {
  type: "string",
  description:
    "Workspace slug, id or name (see the `workspaces` tool). Default: the server's home workspace.",
};
const IDENTITY_ARG = {
  type: "string",
  description:
    'Optional MMX cloud identity slug (e.g. "claude", "gemini", "stitch-loop") overriding session/connector identity for this call.',
};
// Status, write and thread tools act on one workspace per call.
const withWsArg = (t) => ({
  ...t,
  def: {
    ...t.def,
    inputSchema: {
      ...t.def.inputSchema,
      properties: { ...t.def.inputSchema.properties, workspace: WS_ARG },
    },
  },
});
const withWsAndIdentityArg = (t) => ({
  ...t,
  def: {
    ...t.def,
    inputSchema: {
      ...t.def.inputSchema,
      properties: { ...t.def.inputSchema.properties, workspace: WS_ARG, identity: IDENTITY_ARG },
    },
  },
});

async function toolTable() {
  const table = new Map();
  for (const t of wsTools.WORKSPACE_TOOLS)
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  for (const t0 of STATUS_TOOLS) {
    const t = withWsArg(t0);
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  }
  for (const t0 of basalt.BASALT_TOOLS) {
    table.set(t0.def.name, {
      def: t0.def,
      call: async (a) => {
        try {
          const data = await t0.run(a);
          return {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
          };
        } catch (err) {
          return {
            content: [{ type: "text", text: `internal error: ${err.message}` }],
            isError: true,
          };
        }
      },
    });
  }
  for (const t0 of identities.IDENTITY_TOOLS) {
    const t = withWsArg(t0);
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a, { passWorkspace: true }) });
  }
  const lists = await Promise.all(upstreams.map((u) => u.listTools().then((tools) => [u, tools])));
  for (const t0 of writes.WRITE_TOOLS) {
    const t = withWsAndIdentityArg(t0);
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  }
  for (const t0 of threads.THREAD_TOOLS) {
    const t = withWsAndIdentityArg(t0);
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  }
  for (const t0 of contextTools.CONTEXT_TOOLS) {
    const t = withWsAndIdentityArg(t0);
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  }
  for (const t0 of control.CONTROL_TOOLS) {
    const t = withWsAndIdentityArg(t0);
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  }
  for (const t0 of admin.ADMIN_TOOLS) {
    const t = withWsAndIdentityArg(t0);
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  }
  for (const t0 of rsiTools.RSI_TOOLS) {
    const t = withWsAndIdentityArg(t0);
    table.set(t.def.name, { def: t.def, call: (a) => runLocal(t, a) });
  }
  for (const [u, tools] of lists) {
    for (const def of tools) {
      if (table.has(def.name)) continue;
      // Fail closed: the owner-token Multica gateway only serves reads. A write it
      // adds later stays hidden until it gets an agent-token implementation.
      if (u.name === "multica" && def.annotations?.readOnlyHint !== true) continue;
      if (u.name === "moct") {
        // MOCT tools take the same `workspace` and optional `identity` arguments;
        // the upstream reads identity from its own process env, so never forward
        // `workspace` or `identity` to it.
        const t = withWsAndIdentityArg({ def });
        table.set(def.name, {
          def: t.def,
          call: async (a) => {
            const { workspace, identity, ...rest } = a || {};
            try {
              const ws = await resolveWorkspace(typeof workspace === "string" ? workspace : "");
              const isRead = def.annotations?.readOnlyHint === true;
              const target = moctFor(ws, typeof identity === "string" ? identity : "", { isRead });
              if (!target)
                return {
                  content: [
                    {
                      type: "text",
                      text: "MOCT tools are not configured on this server (MOCT_BASE_URL is unset)",
                    },
                  ],
                  isError: true,
                };
              return target.callTool(def.name, rest, isRead);
            } catch (err) {
              return { content: [{ type: "text", text: err.message }], isError: true };
            }
          },
        });
        continue;
      }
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

async function runLocal(t, args, { passWorkspace = false } = {}) {
  try {
    const { workspace, identity, ...rest } = args || {};
    const exec = async () => {
      if (t.def.name === "workspaces") return t.run(rest);
      return withWorkspace(workspace, async () => {
        if (passWorkspace) {
          const ws = await resolveWorkspace(typeof workspace === "string" ? workspace : "");
          return t.run(
            { ...rest, ...(identity !== undefined ? { identity } : {}) },
            { workspace: ws },
          );
        }
        return t.run(rest);
      });
    };
    const prevCtx = identities.currentIdentityContext();
    const hasOverride = typeof identity === "string" && identity.trim() !== "" && !passWorkspace;
    const data = hasOverride
      ? await identities.runWithIdentity(
          { ...(prevCtx || {}), identitySlug: identity, resolutionSource: "arg" },
          exec,
        )
      : await exec();
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    };
  } catch (err) {
    const msg =
      err instanceof status.MulticaError ||
      err instanceof writes.WriteError ||
      err instanceof WorkspaceError ||
      err instanceof control.ControlError ||
      err instanceof admin.AdminError ||
      err instanceof identities.IdentityError
        ? err.message
        : `internal error: ${err.message}`;
    return { content: [{ type: "text", text: msg }], isError: true };
  }
}

function buildServer() {
  const server = new Server(
    { name: "mmx", version: VERSION, icons: iconEntries() },
    {
      capabilities: { tools: {} },
      instructions:
        "MMX (Multica) for Claude Duet, across all of the owner's workspaces: call `workspaces` to list them (with include_status for a summary of each), then pass `workspace` (slug) to any status, Multica, write, thread, run-control or MOCT tool; without it the home workspace is used. Writes in a workspace with no agent identity (write_identity: none) fail; they never fall back to the owner. Status tools (status_summary, machines, agents, open_tasks, active_runs, task_usage) are read only. " +
        "Multica tools (list_issues, get_issue, search, create_issue, update_issue, add_comment, docs, ...) and MOCT memory tools (memory_*) are passed through. " +
        "Run control: cancel_run, cancel_agent_tasks (dry-run preview unless confirm:true), get_run, run_logs, rerun_run, reassign_run inspect and control agent runs by task id. " +
        "Config admin: workspace_admin (metadata + settings), agents_admin, squads_admin, runtimes_admin (runtimes + profiles), tiers_admin, autopilots_admin, mcp_servers_admin (library + bindings), projects_admin, issue_catalog_admin (labels, statuses, workflows) — grouped action tools with `action` plus typed fields; read actions return read_only:true, mutations return before/after. They use the workspace mag_ token only; actions reserved for a person (workspace settings, MCP library, runtime profiles, mcp_config/custom_args, protected agents/squads/autopilots, project deletion) need an admin-scoped mag_ token minted by a workspace owner; never the owner PAT. " +
        "Multica writes (create_issue, update_issue, add_comment, create_doc, edit_doc) and run-control actions are recorded as the Claude Arc agent, not the owner; commenting on, assigning or moving an agent's issue can start an agent run. Thread tools (thread_list, thread_read, thread_post) read and post in the Workspace and Project threads; a thread post is recorded as Claude Arc and never starts an agent run. Start with status_summary.",
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...(await toolTable()).values()].map((t) => t.def),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const t = (await toolTable()).get(req.params.name);
    if (!t)
      return {
        content: [{ type: "text", text: `unknown tool: ${req.params.name}` }],
        isError: true,
      };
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
  res
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));

const httpServer = http.createServer(async (req, res) => {
  // The public path is /mmx/mcp on multica.ddvnguyen.com; the legacy host
  // mmx-mcp.ddvnguyen.com reaches the same process at /mcp without a prefix.
  const { pathname: rawPath } = new URL(req.url, "http://x");
  const pathname =
    rawPath === "/mmx" || rawPath.startsWith("/mmx/") ? rawPath.slice(4) || "/" : rawPath;
  if (pathname === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  // The MMX icon is public (no Access sign-in): MCP clients fetch it by URL, and
  // clients that cannot reach the Access-gated host use the data: URI instead.
  const icon = iconFile(pathname);
  if (icon) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("allow", "GET, HEAD");
      res.writeHead(405).end();
      return;
    }
    res.writeHead(200, {
      "content-type": icon.type,
      "content-length": icon.body.length,
      "cache-control": "public, max-age=3600",
      "access-control-allow-origin": "*",
    });
    res.end(req.method === "HEAD" ? undefined : icon.body);
    return;
  }
  if (pathname !== "/mcp") {
    res.writeHead(404).end();
    return;
  }
  let ownerRequest = false;
  let viaGateway = false;
  let toolboxIdentity = null;
  let toolboxOwnerEmail = null;

  if (isGatewayBearer(req.headers.authorization)) {
    viaGateway = true;
    const rawId = String(req.headers["x-toolbox-identity"] || "").trim();
    if (rawId && identities.isValidSlug(rawId)) {
      toolboxIdentity = identities.normalizeSlug(rawId);
    }
    const rawEmail = String(req.headers["x-toolbox-owner-email"] || "")
      .trim()
      .toLowerCase();
    if (rawEmail && OWNER_EMAILS.size > 0 && OWNER_EMAILS.has(rawEmail)) {
      ownerRequest = true;
      toolboxOwnerEmail = rawEmail;
    }
  } else if (AUTH_ON && !bearerClient(req.headers.authorization, CLIENT_TOKENS)) {
    try {
      if (!ACCESS_ON) throw new Error("Access is off");
      const { payload } = await jwtVerify(
        String(req.headers["cf-access-jwt-assertion"] || ""),
        jwks,
        { issuer: ACCESS_ISSUER, audience: ACCESS_AUDS },
      );
      if (
        OWNER_EMAILS.size > 0 &&
        typeof payload.email === "string" &&
        OWNER_EMAILS.has(payload.email.toLowerCase())
      ) {
        ownerRequest = true;
        toolboxOwnerEmail = payload.email.toLowerCase();
      }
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
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await identities.runWithIdentity(
      {
        identitySlug: toolboxIdentity,
        resolutionSource: toolboxIdentity ? "path" : "none",
        ownerVerified: ownerRequest,
        ownerEmail: toolboxOwnerEmail,
        viaGateway,
      },
      () =>
        writes.ownerRequestStore.run({ ownerRequest }, async () => {
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
        }),
    );
  } catch (err) {
    console.error("mcp request failed:", err);
    if (!res.headersSent) res.writeHead(500).end();
  }
});

const shutdown = () => {
  for (const u of upstreams) u.reset();
  for (const u of moctByWs.values()) u.reset();
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

httpServer.listen(PORT, HOST, () => {
  const addr = httpServer.address();
  const port = addr && typeof addr === "object" ? addr.port : PORT;
  console.log(
    `mmx-mcp ${VERSION} on http://${HOST}:${port}/mcp, /mmx/mcp, /icon.png (upstreams: ${upstreams.map((u) => u.name).join(", ")})`,
  );
});
