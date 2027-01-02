// RSI scorecard / run scores tools for mmx-mcp (M-1280 scope item 6).
// Read-only wrappers over Multica's mmx run-scoring metrics endpoints:
//   GET /api/workspaces/:ws/metrics/rsi-rollup  -> rsi_scorecard
//   GET /api/workspaces/:ws/metrics/run-scores  -> run_scores
// Reads use the owner PAT (no agent-token write path).
import { currentWorkspaceId } from "./workspaces.mjs";
import { cfg, MulticaError } from "./status.mjs";

const enc = encodeURIComponent;
const TIMEOUT_MS = Number(process.env.MULTICA_TIMEOUT_MS || cfg.timeoutMs || 30000);

async function mmxGet(path, query = {}) {
  const base = (process.env.MULTICA_URL || cfg.url || "").replace(/\/+$/, "");
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${process.env.MULTICA_TOKEN || cfg.token}`,
        "X-Workspace-ID": currentWorkspaceId(),
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new MulticaError(
      `Multica is unreachable (${err.name === "TimeoutError" ? "timeout" : err.message})`,
    );
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    throw new MulticaError(`Multica returned HTTP ${res.status} for GET ${path}: ${body}`);
  }
  return res.json();
}

const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });

export const RSI_TOOLS = [
  {
    def: {
      name: "rsi_scorecard",
      title: "RSI scorecard",
      description:
        "Read-only RSI rollup scorecard for the workspace (summary view by default; cells view for full stratification). Window is [since, until).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: schema({
        since: str("Window start (RFC3339). Default: 24h ago."),
        until: str("Window end (RFC3339), exclusive."),
        view: {
          type: "string",
          enum: ["summary", "cells"],
          description: "summary (default, <=4 KB) or cells (full stratification, no size cap).",
        },
      }),
    },
    async run(a) {
      const ws = currentWorkspaceId();
      const query = {};
      if (a?.since) query.since = a.since;
      if (a?.until) query.until = a.until;
      if (a?.view) query.view = a.view;
      const data = await mmxGet(`/api/workspaces/${enc(ws)}/metrics/rsi-rollup`, query);
      return data;
    },
  },
  {
    def: {
      name: "run_scores",
      title: "Run scores",
      description:
        "Read-only list of mmx run scores for the workspace, with optional filters. Read only.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: schema({
        limit: int("Max rows (default 50, max 100)."),
        issue_id: str("Issue UUID or human identifier filter."),
        role: str("Agent role filter, lowercase as stored (e.g. engineer, architect)."),
        complexity: str("Complexity tier filter: C1, C2, C3, C4 or C5."),
        since: str("Since RFC3339."),
        summary_only: bool("Summary only (default true)."),
      }),
    },
    async run(a) {
      const ws = currentWorkspaceId();
      const query = {};
      if (a?.limit) query.limit = a.limit;
      if (a?.issue_id) query.issue_id = a.issue_id;
      if (a?.role) query.role = a.role;
      if (a?.complexity) query.complexity = a.complexity;
      if (a?.since) query.since = a.since;
      if (a?.summary_only !== undefined) query.summary_only = a.summary_only;
      const data = await mmxGet(`/api/workspaces/${enc(ws)}/metrics/run-scores`, query);
      return data;
    },
  },
];
