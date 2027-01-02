// Thread tools for mmx-mcp (M-1125). MMX Threads (M-1062) are hidden "backing"
// issues, one for the Workspace and one per Project, found through
// GET /api/workspaces/{id}/mmx/threads/resolve. Reading and posting reuse the
// normal issue comment endpoints on the backing issue.
//
// Every call goes out with the `mag_` agent token (M-1124), so a post shows as
// the Claude Arc agent and never falls back to the owner token. Reads use the
// agent token too: `resolve` lazily creates the thread row, and it should be
// created by the agent, not the owner.
//
// Posting never starts an agent run from here: Multica's thread gate lets only
// an owner/admin *member* trigger agents in a thread, and an agent author never
// does (server/internal/handler/threads_mmx.go, applyMmxThreadTriggerGate).
import { api, need, WriteError } from "./writes.mjs";
import { currentWorkspaceId } from "./workspaces.mjs";

export class ThreadError extends WriteError {}

const enc = encodeURIComponent;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const SCOPE = str(
  'Omit (or "workspace") for the Workspace thread; pass a project UUID for that Project\'s thread.',
);
const RO = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const POST = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const projectOf = (a) => {
  const v = typeof a.project_id === "string" ? a.project_id.trim() : "";
  if (!v || v.toLowerCase() === "workspace") return "";
  if (!UUID.test(v))
    throw new ThreadError("project_id must be a project UUID, or omitted for the Workspace thread");
  return v;
};

async function resolveThread(projectId, opts = {}) {
  const q = projectId ? `?project_id=${enc(projectId)}` : "";
  try {
    return await api(
      "GET",
      `/api/workspaces/${enc(currentWorkspaceId())}/mmx/threads/resolve${q}`,
      undefined,
      {},
      opts,
    );
  } catch (err) {
    if (err instanceof WriteError && /HTTP 404/.test(err.message)) {
      throw new ThreadError(
        projectId
          ? "thread not found: Threads may be off (feature flag mmx_threads) or the project does not exist or is hidden"
          : "thread not found: Threads may be off (feature flag mmx_threads) on this Multica",
      );
    }
    throw err;
  }
}

const shape = (t, project) => ({
  scope: t.project_id ? "project" : "workspace",
  ...(t.project_id ? { project_id: t.project_id } : {}),
  ...(project ? { project_title: project } : {}),
  thread_id: t.id,
  issue_id: t.issue_id,
  allowed_agent_ids: t.allowed_agent_ids || [],
});

const clip = (text, max) =>
  typeof text === "string" && text.length > max
    ? `${text.slice(0, max)}… [+${text.length - max} chars]`
    : text;

export const THREAD_TOOLS = [
  {
    def: {
      name: "thread_list",
      title: "List MMX threads",
      description:
        "List MMX Threads: the Workspace thread, and with include_projects also every Project thread. A thread that does not exist yet is created on first look (an empty hidden backing issue). Use the returned issue_id/scope with thread_read and thread_post. Starts no agent run.",
      annotations: { ...RO, readOnlyHint: false },
      inputSchema: schema({
        include_projects: {
          type: "boolean",
          description:
            "Also resolve a thread for every project (creates missing ones). Default false.",
        },
      }),
    },
    async run(a) {
      const out = [shape(await resolveThread("", { allowOwnerRead: true }))];
      if (a.include_projects === true) {
        const res = await api("GET", "/api/projects", undefined, {}, { allowOwnerRead: true });
        for (const p of Array.isArray(res) ? res : res.projects || []) {
          try {
            out.push(shape(await resolveThread(p.id, { allowOwnerRead: true }), p.title));
          } catch (err) {
            out.push({
              scope: "project",
              project_id: p.id,
              project_title: p.title,
              error: err.message,
            });
          }
        }
      }
      return { threads: out };
    },
  },
  {
    def: {
      name: "thread_read",
      title: "Read an MMX thread",
      description:
        "Read the latest comments of the Workspace thread or one Project thread, oldest first. Each comment has author_type/author_id, content (clipped to max_chars), parent_id for replies, and created_at. Starts no agent run.",
      annotations: RO,
      inputSchema: schema({
        project_id: SCOPE,
        limit: int("How many of the newest comments to return (default 30, max 200)."),
        since: str("Only comments created after this RFC3339 time."),
        max_chars: int("Clip each comment to this many characters (default 2000)."),
      }),
    },
    async run(a) {
      const t = await resolveThread(projectOf(a), { allowOwnerRead: true });
      const limit = Math.min(Math.max(Number(a.limit) || 30, 1), 200);
      const max = Math.min(Math.max(Number(a.max_chars) || 2000, 100), 20000);
      const q =
        typeof a.since === "string" && a.since.trim() ? `?since=${enc(a.since.trim())}` : "";
      const all = await api(
        "GET",
        `/api/issues/${enc(t.issue_id)}/comments${q}`,
        undefined,
        {},
        { allowOwnerRead: true },
      );
      const list = (Array.isArray(all) ? all : all.comments || [])
        .slice()
        .sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)));
      const comments = list.slice(-limit).map((c) => ({
        id: c.id,
        author_type: c.author_type,
        author_id: c.author_id,
        parent_id: c.parent_id || undefined,
        created_at: c.created_at,
        content: clip(c.content, max),
      }));
      return { thread: shape(t), total: list.length, returned: comments.length, comments };
    },
  },
  {
    def: {
      name: "thread_post",
      title: "Post in an MMX thread (as the agent)",
      description:
        "Post a comment in the Workspace thread or one Project thread, recorded as the Claude Arc agent (never the owner; with no valid agent token it fails). A post here does NOT start an agent run: Threads only run agents when an owner or admin member triggers an allowed one, and an agent author never does, so @mentions in the text are inert. Pass parent_comment_id to reply inside a thread.",
      annotations: POST,
      inputSchema: schema(
        {
          project_id: SCOPE,
          content: str("Markdown comment body."),
          parent_comment_id: str("Optional parent comment UUID to reply to."),
          idempotency_key: str("Optional unique key so a retry does not post twice."),
        },
        ["content"],
      ),
    },
    async run(a) {
      const content = need(a, "content");
      const t = await resolveThread(projectOf(a));
      const payload = { content };
      if (typeof a.parent_comment_id === "string" && a.parent_comment_id.trim())
        payload.parent_id = a.parent_comment_id.trim();
      const headers =
        typeof a.idempotency_key === "string" && a.idempotency_key.trim()
          ? { "Idempotency-Key": a.idempotency_key.trim() }
          : {};
      const comment = await api(
        "POST",
        `/api/issues/${enc(t.issue_id)}/comments`,
        payload,
        headers,
      );
      const outcomes = Array.isArray(comment?.trigger_outcomes) ? comment.trigger_outcomes : [];
      const queued = outcomes.some(
        (o) => o.status === "queued" || o.status === "coalesced" || o.status === "steered",
      );
      const result = { thread: shape(t), comment };
      result.run_started = queued;
      if (!queued) {
        const reasons = outcomes.map((o) => o.reason_code || o.status).filter(Boolean);
        result.run_reason = reasons.length ? reasons.join(", ") : "no_agent_triggered";
      }
      return result;
    },
  },
];
