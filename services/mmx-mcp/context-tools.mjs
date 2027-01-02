// Context summary tools for mmx-mcp (M-1147). Expose M-1060 issue context
// digests (candidates, get, put, delete) through MMX MCP. Reads use the owner
// PAT; writes use the mag_ agent token (fail closed, no owner fallback), same
// as writes.mjs. Endpoints are feature-gated server-side (mmx_context_summary).
import { cfg, MulticaError } from "./status.mjs";
import { currentWorkspaceId } from "./workspaces.mjs";
import { api as writeApi } from "./writes.mjs";

const CTX_TIMEOUT_MS = Number(process.env.MULTICA_WRITE_TIMEOUT_MS || 30000);
const enc = encodeURIComponent;

async function ctxGet(path) {
  const base = (process.env.MULTICA_URL || cfg.url || "").replace(/\/+$/, "");
  let res;
  try {
    res = await fetch(base + path, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${process.env.MULTICA_TOKEN || cfg.token}`,
        "X-Workspace-ID": currentWorkspaceId(),
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(CTX_TIMEOUT_MS),
    });
  } catch (err) {
    throw new MulticaError(
      `Multica is unreachable (${err.name === "TimeoutError" ? "timeout" : err.message})`,
    );
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try {
      msg = JSON.parse(text).error || JSON.parse(text).message || msg;
    } catch {
      /* not json */
    }
    throw new MulticaError(`Multica returned HTTP ${res.status} for GET ${path}: ${msg}`);
  }
  return text.trim() ? JSON.parse(text) : {};
}

const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });

export const CONTEXT_TOOLS = [
  {
    def: {
      name: "context_summary_candidates",
      title: "Context summary candidates",
      description:
        "List issues that are candidates for an M-1060 context digest (enough comments/chars, recently active). Read only.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: schema({
        min_comments: int("Min comments (default 8)."),
        min_chars: int("Min chars (default 12000)."),
        active_hours: int("Active within hours (default 72)."),
        limit: int("Max candidates (default 20, max 100)."),
      }),
    },
    async run(a) {
      const qs = new URLSearchParams();
      if (a?.min_comments) qs.set("min_comments", String(a.min_comments));
      if (a?.min_chars) qs.set("min_chars", String(a.min_chars));
      if (a?.active_hours) qs.set("active_hours", String(a.active_hours));
      if (a?.limit) qs.set("limit", String(a.limit));
      const q = qs.toString();
      const ws = currentWorkspaceId();
      const data = await ctxGet(
        `/api/workspaces/${enc(ws)}/mmx/context-summaries/candidates${q ? "?" + q : ""}`,
      );
      // MCP structuredContent requires a JSON object (record), not a bare array (-32602).
      if (Array.isArray(data)) return { candidates: data, total: data.length };
      return data;
    },
  },
  {
    def: {
      name: "context_summary_get",
      title: "Get context summary",
      description:
        "Read an issue's M-1060 context digest (scope_type=issue, scope_id=issue UUID). Read only.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: schema(
        { scope_type: str("Scope type (issue)."), scope_id: str("Issue UUID.") },
        ["scope_id"],
      ),
    },
    async run(a) {
      const scopeType = a?.scope_type || "issue";
      const ws = currentWorkspaceId();
      const data = await ctxGet(
        `/api/workspaces/${enc(ws)}/mmx/context-summaries/${enc(scopeType)}/${enc(a.scope_id)}`,
      );
      return data;
    },
  },
  {
    def: {
      name: "context_summary_put",
      title: "Put context summary",
      description:
        "Create or replace an issue's M-1060 context digest. Recorded as the Claude Arc agent (management role required).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: schema(
        {
          scope_type: str("Scope type (issue)."),
          scope_id: str("Issue UUID."),
          summary_md: str("Digest markdown (<=6000 chars)."),
          watermark_item_id: str("Watermark comment/item UUID."),
          watermark_at: str("Watermark timestamp (RFC3339)."),
          source_count: int("Number of source comments."),
          model: str("Model name that produced the digest."),
        },
        ["scope_id", "summary_md", "watermark_at", "model"],
      ),
    },
    async run(a) {
      const scopeType = a?.scope_type || "issue";
      const ws = currentWorkspaceId();
      const payload = {
        summary_md: a.summary_md,
        watermark_item_id: a.watermark_item_id || "",
        watermark_at: a.watermark_at,
        source_count: a.source_count || 0,
        model: a.model,
      };
      const text = await writeApi(
        "PUT",
        `/api/workspaces/${enc(ws)}/mmx/context-summaries/${enc(scopeType)}/${enc(a.scope_id)}`,
        payload,
      );
      return text;
    },
  },
  {
    def: {
      name: "context_summary_delete",
      title: "Delete context summary",
      description:
        "Invalidate (delete) an issue's M-1060 context digest. Recorded as the Claude Arc agent (management role required).",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: schema(
        { scope_type: str("Scope type (issue)."), scope_id: str("Issue UUID.") },
        ["scope_id"],
      ),
    },
    async run(a) {
      const scopeType = a?.scope_type || "issue";
      const ws = currentWorkspaceId();
      await writeApi(
        "DELETE",
        `/api/workspaces/${enc(ws)}/mmx/context-summaries/${enc(scopeType)}/${enc(a.scope_id)}`,
      );
      return { ok: true };
    },
  },
];
