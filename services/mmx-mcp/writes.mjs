// Write tools for mmx-mcp (M-1124). Every write is sent to Multica's REST API
// with a `mag_` agent token (M-983), so the author shows as that agent (Claude
// Arc), never as the Owner. The Owner's PAT (MULTICA_TOKEN) is only used for
// reads and is never sent on a write: with no valid agent token a write fails
// with a clear error instead of falling back.
//
// The five tools mirror the write tools of Multica's `/mcp` gateway (same names
// and arguments, plus an optional `workspace` argument, added by the server: each workspace has its own agent token).
import { cfg } from "./status.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
export const ownerRequestStore = new AsyncLocalStorage();
import { agentTokenFor, currentWorkspace, currentWorkspaceId } from "./workspaces.mjs";
import { isTokenExpired, resolveActiveIdentity } from "./identities.mjs";

export const agentId = process.env.MULTICA_AGENT_ID || "";
const WRITE_TIMEOUT_MS = Number(process.env.MULTICA_WRITE_TIMEOUT_MS || 30000);
const WRITE_ANN = (idempotent) => ({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: idempotent,
  openWorldHint: false,
});
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const edits = (description) => ({
  type: "array",
  description,
  items: {
    type: "object",
    properties: { old_text: { type: "string" }, new_text: { type: "string" } },
    required: ["old_text", "new_text"],
    additionalProperties: false,
  },
});
const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const enc = encodeURIComponent;

export class WriteError extends Error {}

// Problem with the write identity of one workspace (default: the call's), or "".
export function writeIdentityProblem(ws = currentWorkspace()) {
  const label = ws.slug || ws.id || "this workspace";
  const resolved = resolveActiveIdentity(ws);
  if (resolved.unknown) {
    return `writes are disabled: unknown cloud identity "${resolved.slug}". Registered identities: ${resolved.registered.join(", ") || "(none)"}. Pass a valid \`identity\` argument or call mmx_identity({ action: "use", identity: "<slug>" }).`;
  }
  if (!resolved.identity) {
    if (!resolved.registered.length) {
      return `writes are disabled in workspace ${label}: no mag_ agent token is configured for it (MULTICA_AGENT_TOKENS or MMX_IDENTITIES_FILE). The owner token is not used as a fallback. To enable writes, a workspace owner mints a mag_ token for the agent (POST /api/agents/{id}/tokens, human-only) and registers it for this workspace.`;
    }
    const avail = resolved.registered.join(", ");
    return `writes are disabled in workspace ${label}: no cloud identity selected (registered: ${avail}). Pass \`identity\` on this call, call mmx_identity({ action: "use", identity: "<slug>" }), or use an identity-bound connector URL (/i/<slug>/mcp). The owner token and Claude Arc are not used as a fallback.`;
  }
  const token = resolved.wsEntry?.token || "";
  if (!token)
    return `writes are disabled in workspace ${label} for identity "${resolved.slug}": no mag_ agent token is configured for it. The owner token is not used as a fallback. To enable writes, a workspace owner mints a mag_ token for the agent (POST /api/agents/{id}/tokens, human-only) and registers it for this workspace.`;
  if (!token.startsWith("mag_"))
    return `writes are disabled in workspace ${label} for identity "${resolved.slug}": its configured token is not a mag_ agent token`;
  if (token === cfg.token)
    return `writes are disabled in workspace ${label} for identity "${resolved.slug}": the agent token must not be the owner token`;
  if (isTokenExpired(resolved.wsEntry?.expires_at))
    return `writes are disabled in workspace ${label} for identity "${resolved.slug}": its mag_ token expired at ${resolved.wsEntry.expires_at}. Rotate the token before writing.`;
  return "";
}

export async function api(method, path, body, extraHeaders = {}, { allowOwnerRead = false } = {}) {
  const isRead = allowOwnerRead && /^(GET|HEAD)$/i.test(String(method || ""));
  let token = "";
  if (isRead) {
    // Explicit read-only callers (thread_list / thread_read) need no cloud identity:
    // use the active identity's mag_ token when available, else fall back to the
    // owner PAT used by all other read tools.
    token = agentTokenFor() || cfg.token;
    if (!token) {
      const problem = writeIdentityProblem();
      throw new WriteError(problem || "reads are disabled: no token is configured");
    }
  } else {
    const problem = writeIdentityProblem();
    if (problem) throw new WriteError(problem);
    token = agentTokenFor();
  }
  let res;
  try {
    res = await fetch(cfg.url + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Workspace-ID": currentWorkspaceId(),
        ...(ownerRequestStore.getStore()?.ownerRequest ? { "X-MMX-Owner-Request": "1" } : {}),
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    });
  } catch (err) {
    throw new WriteError(
      `Multica is unreachable (${err.name === "TimeoutError" ? "timeout" : err.message})`,
    );
  }
  const text = await res.text();
  if (res.status === 401) {
    throw new WriteError(
      "write refused: the agent token is invalid, expired or revoked (HTTP 401). Mint a new mag_ token and update MULTICA_AGENT_TOKENS; the owner token is not used as a fallback.",
    );
  }
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try {
      msg = JSON.parse(text).error || JSON.parse(text).message || msg;
    } catch {
      /* not json */
    }
    throw new WriteError(`Multica returned HTTP ${res.status} for ${method} ${path}: ${msg}`);
  }
  return text.trim() ? JSON.parse(text) : {};
}

export const need = (args, k) => {
  const v = typeof args[k] === "string" ? args[k].trim() : "";
  if (!v) throw new WriteError(`${k} is required`);
  return v;
};
const copy = (args, payload, ...keys) => {
  for (const k of keys) if (typeof args[k] === "string" && args[k] !== "") payload[k] = args[k];
};
const issueUrl = (ident) =>
  ident && process.env.MULTICA_PUBLIC_URL
    ? `${process.env.MULTICA_PUBLIC_URL.replace(/\/+$/, "")}/issues/${enc(ident)}`
    : undefined;
const withUrl = (issue) => {
  const u = issueUrl(issue?.identifier);
  return u ? { ...issue, url: u } : issue;
};

export const WRITE_TOOLS = [
  {
    def: {
      name: "create_issue",
      title: "Create issue (as the agent)",
      description:
        "Create a new Multica issue, recorded as the Claude Arc agent. Assigning an agent or squad (with an active status such as todo) dispatches work.",
      annotations: WRITE_ANN(false),
      inputSchema: schema(
        {
          title: str("Issue title."),
          description: str("Markdown issue description."),
          status: str(
            "Status key (e.g. backlog, todo, in_progress). Defaults to workspace default.",
          ),
          priority: str("Priority: urgent, high, medium, low, or none."),
          project_id: str("Optional project UUID."),
          parent_issue_id: str("Optional parent issue UUID."),
          assignee_type: str(
            "Assignee kind: member, agent, or squad (required when assignee_id is set).",
          ),
          assignee_id: str("Assignee UUID."),
          due_date: str("Optional due date in YYYY-MM-DD format."),
        },
        ["title"],
      ),
    },
    async run(a) {
      const payload = { title: need(a, "title") };
      copy(
        a,
        payload,
        "description",
        "status",
        "priority",
        "project_id",
        "parent_issue_id",
        "assignee_type",
        "assignee_id",
        "due_date",
      );
      const created = await api("POST", "/api/issues", payload);
      const result = { issue: withUrl(created) };
      if (created?.run_outcome) {
        result.run_started =
          created.run_outcome.status === "queued" ||
          created.run_outcome.status === "coalesced" ||
          created.run_outcome.status === "steered";
        if (!result.run_started)
          result.run_reason =
            created.run_outcome.reason_code || created.run_outcome.status || "no_run_triggered";
      }
      return result;
    },
  },
  {
    def: {
      name: "update_issue",
      title: "Update issue (as the agent)",
      description:
        "Update an issue's fields (status, assignee, title, priority, project, description) or apply find-and-replace description_edits, recorded as the Claude Arc agent.",
      annotations: WRITE_ANN(true),
      inputSchema: schema(
        {
          issue: str("Issue identifier (e.g. M-123) or UUID."),
          title: str("New issue title."),
          status: str("New status key."),
          priority: str("New priority (urgent, high, medium, low, none)."),
          project_id: str("Project UUID (pass empty string to clear)."),
          parent_issue_id: str("Parent issue UUID (pass empty string to clear)."),
          assignee_type: str(
            "Assignee kind: member, agent, or squad (pass empty string to unassign).",
          ),
          assignee_id: str("Assignee UUID (pass empty string to unassign)."),
          description: str("Full replacement Markdown description (prefer description_edits)."),
          description_base_revision: int(
            "description_revision read from get_issue when replacing description.",
          ),
          description_edits: edits("Targeted find-and-replace edits to the description."),
          expected_revision: int("Optional optimistic-lock revision from get_issue."),
        },
        ["issue"],
      ),
    },
    async run(a) {
      const ref = enc(need(a, "issue"));
      let updated;
      if (Array.isArray(a.description_edits) && a.description_edits.length) {
        updated = await api("POST", `/api/issues/${ref}/description/edits`, {
          edits: a.description_edits,
        });
      }
      const payload = {};
      const nullable = new Set(["project_id", "parent_issue_id", "assignee_type", "assignee_id"]);
      for (const f of [
        "title",
        "status",
        "priority",
        "project_id",
        "parent_issue_id",
        "assignee_type",
        "assignee_id",
        "description",
      ]) {
        if (!(f in a)) continue;
        payload[f] =
          nullable.has(f) && typeof a[f] === "string" && a[f].trim() === "" ? null : a[f];
      }
      if ("assignee_id" in payload && payload.assignee_id === null && !("assignee_type" in payload))
        payload.assignee_type = null;
      else if (
        "assignee_type" in payload &&
        payload.assignee_type === null &&
        !("assignee_id" in payload)
      )
        payload.assignee_id = null;
      if ("description_base_revision" in a)
        payload.description_base_revision = Number(a.description_base_revision);
      if ("expected_revision" in a)
        payload.expected_revision = Number(
          updated?.revision > 0 ? updated.revision : a.expected_revision,
        );
      if (!Object.keys(payload).length && !updated)
        throw new WriteError("at least one field or description_edits must be provided");
      if (Object.keys(payload).length) updated = await api("PUT", `/api/issues/${ref}`, payload);
      const result = { issue: withUrl(updated) };
      const changedAssignee = "assignee_type" in payload || "assignee_id" in payload;
      const changedStatus = "status" in payload;
      if (changedAssignee || changedStatus) {
        const outcome = updated?.run_outcome;
        result.run_started = Boolean(
          outcome &&
            (outcome.status === "queued" ||
              outcome.status === "coalesced" ||
              outcome.status === "steered"),
        );
        if (!result.run_started)
          result.run_reason = outcome?.reason_code || outcome?.status || "no_run_triggered";
      }
      return result;
    },
  },
  {
    def: {
      name: "add_comment",
      title: "Add comment (as the agent)",
      description:
        "Post a comment to a Multica issue (top-level, or a reply via parent_comment_id), recorded as the Claude Arc agent. Mentions like [@Name](mention://agent/<id>) trigger agents.",
      annotations: WRITE_ANN(false),
      inputSchema: schema(
        {
          issue: str("Issue identifier (e.g. M-123) or UUID."),
          content: str("Markdown comment body."),
          parent_comment_id: str("Optional parent comment UUID to reply inside a thread."),
          idempotency_key: str(
            "Optional unique key to make retries safe without duplicate comments.",
          ),
        },
        ["issue", "content"],
      ),
    },
    async run(a) {
      const ref = enc(need(a, "issue"));
      const payload = { content: need(a, "content") };
      if (typeof a.parent_comment_id === "string" && a.parent_comment_id.trim())
        payload.parent_id = a.parent_comment_id.trim();
      const headers =
        typeof a.idempotency_key === "string" && a.idempotency_key.trim()
          ? { "Idempotency-Key": a.idempotency_key.trim() }
          : {};
      const created = await api("POST", `/api/issues/${ref}/comments`, payload, headers);
      const outcomes = Array.isArray(created?.trigger_outcomes) ? created.trigger_outcomes : [];
      const queued = outcomes.some(
        (o) => o.status === "queued" || o.status === "coalesced" || o.status === "steered",
      );
      const result = { comment: created };
      result.run_started = queued;
      if (!queued) {
        const reasons = outcomes.map((o) => o.reason_code || o.status).filter(Boolean);
        result.run_reason = reasons.length ? reasons.join(", ") : "no_agent_triggered";
      }
      return result;
    },
  },
  {
    def: {
      name: "create_doc",
      title: "Create doc (as the agent)",
      description:
        "Create a new doc in the workspace knowledge base, recorded as the Claude Arc agent.",
      annotations: WRITE_ANN(false),
      inputSchema: schema(
        {
          title: str("Doc title."),
          content: str("Markdown content."),
          folder_id: str("Optional destination folder UUID."),
          visibility: str("Visibility: workspace (default) or private."),
          message: str("Optional version history commit message."),
        },
        ["title"],
      ),
    },
    async run(a) {
      const payload = {
        title: need(a, "title"),
        content: typeof a.content === "string" ? a.content : "",
      };
      copy(a, payload, "folder_id", "visibility", "message");
      return { doc: await api("POST", "/api/docs", payload) };
    },
  },
  {
    def: {
      name: "edit_doc",
      title: "Edit doc (as the agent)",
      description:
        "Edit an existing doc via find-and-replace edits (preferred) or a base_revision-checked full update, recorded as the Claude Arc agent.",
      annotations: WRITE_ANN(true),
      inputSchema: schema(
        {
          doc_id: str("Doc UUID."),
          edits: edits("Find-and-replace edits to apply to the current doc content."),
          title: str("Updated title (used with base_revision)."),
          content: str("Full replacement Markdown content (requires base_revision from get_doc)."),
          base_revision: int(
            "Current revision from get_doc; required when updating title/content without edits.",
          ),
          message: str("Optional version history message."),
        },
        ["doc_id"],
      ),
    },
    async run(a) {
      const id = enc(need(a, "doc_id"));
      if (Array.isArray(a.edits) && a.edits.length) {
        const payload = { edits: a.edits };
        copy(a, payload, "message");
        return { doc: await api("POST", `/api/docs/${id}/edits`, payload) };
      }
      if (!("title" in a) && !("content" in a))
        throw new WriteError("provide either edits or title/content with base_revision");
      if (!("base_revision" in a))
        throw new WriteError(
          "base_revision (from get_doc) is required when updating title or content without edits",
        );
      const payload = { base_revision: Number(a.base_revision) };
      if ("title" in a) payload.title = String(a.title);
      if ("content" in a) payload.content = String(a.content);
      copy(a, payload, "message");
      return { doc: await api("PATCH", `/api/docs/${id}`, payload) };
    },
  },
];
