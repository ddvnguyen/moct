// Workspace selection for mmx-mcp (M-1130). The server serves every workspace the
// owner belongs to. The workspace of a call travels in an AsyncLocalStorage so the
// status, write and thread code can keep their signatures.
//
//  - Reads (status tools, gateway reads) use the owner PAT (MULTICA_TOKEN). The
//    PAT must NOT be bound to one workspace, or the list below has one entry.
//  - Writes use a `mag_` agent token per workspace (M-1124). Tokens come from
//    MULTICA_AGENT_TOKENS (JSON object, workspace id or slug -> token) plus the
//    legacy MULTICA_AGENT_TOKEN for MULTICA_WORKSPACE_ID. A workspace with no
//    token has no write identity: its writes fail, they never use the owner PAT.
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage();
export const defaultWorkspaceId = () => process.env.MULTICA_WORKSPACE_ID || "";
export class WorkspaceError extends Error {}

/**
 * Warning for a Multica gateway URL that pins the gateway to one workspace
 * (/w/<slug>/mcp, M-1145): the status and write tools still work per workspace,
 * but the passed-through gateway reads reject every other workspace. Returns
 * "" for an unbound gateway URL.
 */
export function gatewayUrlProblem(url) {
  const raw = String(url || "");
  if (!/\/w\/[^/]+\/mcp\/?$/.test(raw)) return "";
  return `MULTICA_MCP_URL (${raw}) is locked to one workspace; multi-workspace gateway reads need the unbound gateway (${raw.replace(/\/w\/[^/]+\/mcp\/?$/, "/mcp")})`;
}

/** Id of the workspace the current call targets (the default when none was chosen). */
export const currentWorkspaceId = () => als.getStore()?.id || defaultWorkspaceId();
export const currentWorkspace = () =>
  als.getStore() || { id: defaultWorkspaceId(), slug: "", name: "" };

let cache = { at: 0, list: [] };
const TTL_MS = 60_000;

/** The owner's workspaces, from GET /api/workspaces with the owner PAT. */
export async function listWorkspaces({ fresh = false } = {}) {
  if (!fresh && Date.now() - cache.at < TTL_MS && cache.list.length) return cache.list;
  const base = (process.env.MULTICA_URL || "").replace(/\/+$/, "");
  let res;
  try {
    res = await fetch(`${base}/api/workspaces`, {
      headers: {
        Authorization: `Bearer ${process.env.MULTICA_TOKEN || ""}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(Number(process.env.MULTICA_TIMEOUT_MS || 10000)),
    });
  } catch (err) {
    throw new WorkspaceError(
      `Multica is unreachable (${err.name === "TimeoutError" ? "timeout" : err.message})`,
    );
  }
  if (!res.ok) throw new WorkspaceError(`could not list workspaces: HTTP ${res.status}`);
  const rows = await res.json();
  const list = (Array.isArray(rows) ? rows : []).map((w) => ({
    id: w.id,
    slug: w.slug,
    name: w.name,
    issue_prefix: w.issue_prefix,
  }));
  cache = { at: Date.now(), list };
  return list;
}

/** Resolve a slug, UUID or name (case-insensitive) to one of the owner's workspaces. */
export async function resolveWorkspace(ref) {
  const list = await listWorkspaces();
  const want = typeof ref === "string" ? ref.trim() : "";
  if (!want) {
    const d = list.find((w) => w.id === defaultWorkspaceId());
    return d || { id: defaultWorkspaceId(), slug: "", name: "" };
  }
  const q = want.toLowerCase();
  const hit = list.find(
    (w) => w.id.toLowerCase() === q || w.slug?.toLowerCase() === q || w.name?.toLowerCase() === q,
  );
  if (!hit) {
    throw new WorkspaceError(
      `unknown workspace "${want}". Available: ${list.map((w) => w.slug).join(", ") || "(none: the owner token may be bound to one workspace)"}`,
    );
  }
  return hit;
}

/** Run fn with the call targeted at `ref` (slug, id or name; empty = default workspace). */
export async function withWorkspace(ref, fn) {
  const ws = await resolveWorkspace(ref);
  return als.run(ws, fn);
}

// ---- agent write tokens ---------------------------------------------------------

function parseTokens() {
  const out = new Map(); // key (id or slug, lowercased) -> token
  const raw = process.env.MULTICA_AGENT_TOKENS || "";
  if (raw.trim()) {
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      console.error("warning: MULTICA_AGENT_TOKENS is not valid JSON; ignored");
    }
    if (obj && typeof obj === "object")
      for (const [k, v] of Object.entries(obj))
        if (typeof v === "string" && v) out.set(k.toLowerCase(), v);
  }
  const legacy = process.env.MULTICA_AGENT_TOKEN;
  if (legacy && defaultWorkspaceId() && !out.has(defaultWorkspaceId().toLowerCase()))
    out.set(defaultWorkspaceId().toLowerCase(), legacy);
  return out;
}

/** mag_ agent token for a workspace (by id or slug), or "". */
export function agentTokenFor(ws = currentWorkspace()) {
  const tokens = parseTokens();
  return (
    tokens.get(String(ws.id || "").toLowerCase()) ||
    tokens.get(String(ws.slug || "").toLowerCase()) ||
    ""
  );
}

/** Keys that have a write token (for the status view; never the tokens). */
export const hasAgentToken = (ws) => Boolean(agentTokenFor(ws));
