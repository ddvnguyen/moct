// Run-control tools for mmx-mcp (M-1145). Inspect, cancel and restart agent runs
// in any of the owner's workspaces:
//   reads   (get_run, run_logs, cancel_agent_tasks preview) use the owner PAT;
//   writes  (cancel_run, cancel_agent_tasks confirm, rerun_run, reassign_run)
//           use the workspace's mag_ agent token (writes.mjs), fail closed, never
//           the owner PAT.
// Backend: POST /api/tasks/{id}/cancel|rerun|reassign, GET /api/tasks/{id}/messages,
// GET /api/tasks/{id} (added in multica-x for M-1145) and GET /api/agent-task-snapshot.
import { cfg, MulticaError } from "./status.mjs";
import { agentId, api as writeApi, need, WriteError } from "./writes.mjs";
import { currentWorkspace, currentWorkspaceId } from "./workspaces.mjs";

const enc = encodeURIComponent;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const READ_TIMEOUT_MS = Number(process.env.MULTICA_WRITE_TIMEOUT_MS || 30000);
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const RO = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const START = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export class ControlError extends Error {}

const clip = (text, max) =>
  typeof text === "string" && text.length > max
    ? `${text.slice(0, max)}… [+${text.length - max} chars]`
    : text;
const clipJson = (value, max) => {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return clip(text, max);
};
const uuid = (args, key) => {
  const v = need(args, key);
  if (!UUID.test(v)) throw new WriteError(`${key} must be a task/agent UUID`);
  return v;
};
const audit = () => ({
  workspace: { id: currentWorkspaceId(), slug: currentWorkspace().slug || undefined },
  actor: agentId ? { type: "agent", id: agentId } : { type: "agent" },
});

// ---- Multica reads (owner PAT, allowlisted paths) ----------------------------

async function readGet(path) {
  const allowed = /^\/api\/agent-task-snapshot$/;
  if (!allowed.test(path)) throw new ControlError(`path not allowed: ${path}`);
  const base = (process.env.MULTICA_URL || cfg.url || "").replace(/\/+$/, "");
  let res;
  try {
    res = await fetch(base + path, {
      headers: {
        Authorization: `Bearer ${process.env.MULTICA_TOKEN || cfg.token}`,
        "X-Workspace-ID": currentWorkspaceId(),
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ControlError(
      `Multica is unreachable (${err.name === "TimeoutError" ? "timeout" : err.message})`,
    );
  }
  const text = await res.text();
  if (!res.ok)
    throw new ControlError(
      `Multica returned HTTP ${res.status} for GET ${path}: ${text.slice(0, 200)}`,
    );
  return text.trim() ? JSON.parse(text) : {};
}

// GET a task-scoped path and translate an old server's plain 404 (no route) into
// an actionable message; a task that exists but is outside this workspace stays
// "task not found".
async function taskGet(path, what) {
  const base = (process.env.MULTICA_URL || cfg.url || "").replace(/\/+$/, "");
  let res;
  try {
    res = await fetch(base + path, {
      headers: {
        Authorization: `Bearer ${process.env.MULTICA_TOKEN || cfg.token}`,
        "X-Workspace-ID": currentWorkspaceId(),
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ControlError(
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
    if (res.status === 404 && /404 page not found|method not allowed/i.test(text)) {
      throw new ControlError(
        `${what} is not available on this Multica server (GET ${path.replace(UUID, "{taskId}")} is missing): deploy multica-x with the M-1145 task endpoint, then restart mmx-mcp`,
      );
    }
    throw new ControlError(`Multica returned HTTP ${res.status} for GET ${path}: ${msg}`);
  }
  return text.trim() ? JSON.parse(text) : {};
}

// ---- Shaping -----------------------------------------------------------------

function shapeRun(t) {
  if (!t || typeof t !== "object") return t;
  const out = {
    task_id: t.id,
    status: t.status,
    kind: t.kind || undefined,
    agent_id: t.agent_id || undefined,
    runtime_id: t.runtime_id || undefined,
    issue_id: t.issue_id || undefined,
    issue_identifier: t.issue_identifier || undefined,
    issue_title: t.issue_title || undefined,
    created_at: t.created_at || undefined,
    dispatched_at: t.dispatched_at || undefined,
    started_at: t.started_at || undefined,
    completed_at: t.completed_at || undefined,
    error: t.error || undefined,
    failure_reason: t.failure_reason || undefined,
    attempt: t.attempt,
    max_attempts: t.max_attempts,
    branch_name: t.branch_name || undefined,
    model: t.model_override || undefined,
    restricted: t.restricted || undefined,
  };
  if (t.result !== undefined && t.result !== null) out.result = clipJson(t.result, 2000);
  return out;
}

const snapshotSummary = (t) => ({
  task_id: t.id,
  status: t.status,
  kind: t.kind || undefined,
  agent_id: t.agent_id || undefined,
  issue: t.issue_identifier || undefined,
  issue_title: t.issue_title || undefined,
  created_at: t.created_at || undefined,
  started_at: t.started_at || undefined,
});

async function snapshotTask(taskId) {
  try {
    const snap = await readGet("/api/agent-task-snapshot");
    return (Array.isArray(snap) ? snap : []).find((t) => t.id === taskId) || null;
  } catch {
    return null; // before-state is best effort; the action itself still reports its result
  }
}

function shapeMessage(m, max) {
  return {
    seq: m.seq,
    type: m.type,
    tool: m.tool || undefined,
    author: m.author_type || undefined,
    created_at: m.created_at || undefined,
    details_hidden: m.details_hidden || undefined,
    content: m.content ? clip(m.content, max) : undefined,
    input: m.input !== undefined ? clipJson(m.input, max) : undefined,
    output: m.output ? clip(m.output, max) : undefined,
    output_truncated: m.output_truncated,
  };
}

// ---- Tools -------------------------------------------------------------------

export const CONTROL_TOOLS = [
  {
    def: {
      name: "cancel_run",
      title: "Cancel a run",
      description:
        "Cancel one agent run (running or queued) by task id, recorded as the Claude Arc agent. Returns the previous status (from the live snapshot, when found) and the run after cancellation. reason is recorded in the result only; Multica's cancel endpoint takes no reason.",
      annotations: DESTRUCTIVE,
      inputSchema: schema(
        {
          task_id: str("Run (task) UUID to cancel."),
          reason: str("Optional short reason, recorded in the audit result."),
        },
        ["task_id"],
      ),
    },
    async run(a) {
      const taskId = uuid(a, "task_id");
      const before = await snapshotTask(taskId);
      const res = await writeApi("POST", `/api/tasks/${enc(taskId)}/cancel`);
      return {
        tool: "cancel_run",
        ...audit(),
        task_id: taskId,
        reason: typeof a.reason === "string" && a.reason.trim() ? a.reason.trim() : undefined,
        before: before ? snapshotSummary(before) : null,
        after: shapeRun(res),
        cancelled: res?.status === "cancelled",
      };
    },
  },
  {
    def: {
      name: "cancel_agent_tasks",
      title: "Cancel an agent's active runs",
      description:
        "Preview or cancel the active (running/queued) runs of one agent, optionally filtered by issue (identifier, title or UUID), kind or exact status. Safe by default: dry_run is true, so it lists what would be cancelled and changes nothing; pass confirm:true (and dry_run:false or omitted) to cancel each matched run.",
      annotations: DESTRUCTIVE,
      inputSchema: schema(
        {
          agent_id: str("Agent UUID whose active runs to inspect/cancel."),
          issue: str(
            "Only runs on this issue: identifier like M-1145, issue UUID, or part of the title.",
          ),
          kind: str("Only runs of this kind (e.g. issue, autopilot, chat, quick_create)."),
          status: str(
            "Only runs with this exact status (queued, dispatched, running, waiting_local_directory, deferred).",
          ),
          dry_run: {
            type: "boolean",
            description:
              "Preview only (default true). Nothing is cancelled unless confirm is true.",
          },
          confirm: {
            type: "boolean",
            description: "Set true to actually cancel the matched runs.",
          },
        },
        ["agent_id"],
      ),
    },
    async run(a) {
      const agent = uuid(a, "agent_id");
      const snap = await readGet("/api/agent-task-snapshot");
      const rows = (Array.isArray(snap) ? snap : []).filter(
        (t) => t.agent_id === agent && !TERMINAL.has(t.status),
      );
      const wantIssue = typeof a.issue === "string" ? a.issue.trim().toLowerCase() : "";
      const wantKind = typeof a.kind === "string" ? a.kind.trim() : "";
      const wantStatus = typeof a.status === "string" ? a.status.trim() : "";
      const matched = rows.filter((t) => {
        if (wantKind && String(t.kind || "") !== wantKind) return false;
        if (wantStatus && String(t.status || "") !== wantStatus) return false;
        if (wantIssue) {
          const hay = [t.issue_identifier, t.issue_id, t.issue_title]
            .filter(Boolean)
            .map((s) => String(s).toLowerCase());
          if (!hay.some((s) => s === wantIssue || s.includes(wantIssue))) return false;
        }
        return true;
      });
      const preview = matched.map(snapshotSummary);
      const acting = a.confirm === true && a.dry_run !== true;
      if (!acting) {
        return {
          tool: "cancel_agent_tasks",
          ...audit(),
          dry_run: true,
          agent_id: agent,
          filters: {
            issue: wantIssue || undefined,
            kind: wantKind || undefined,
            status: wantStatus || undefined,
          },
          matched_count: preview.length,
          matched: preview,
          note: preview.length
            ? `Preview only. Re-run with confirm:true to cancel ${preview.length} run(s).`
            : "No active runs matched; nothing to cancel.",
        };
      }
      const results = [];
      for (const t of matched) {
        try {
          const res = await writeApi("POST", `/api/tasks/${enc(t.id)}/cancel`);
          results.push({
            task_id: t.id,
            ok: true,
            status_before: t.status,
            status_after: res?.status,
          });
        } catch (err) {
          results.push({ task_id: t.id, ok: false, status_before: t.status, error: err.message });
        }
      }
      return {
        tool: "cancel_agent_tasks",
        ...audit(),
        dry_run: false,
        agent_id: agent,
        matched_count: matched.length,
        cancelled: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        results,
      };
    },
  },
  {
    def: {
      name: "get_run",
      title: "Get a run",
      description:
        "Inspect one agent run by task id: status, kind, agent, runtime, linked issue, timestamps, error/failure reason, attempt, branch and a clipped result. Read only.",
      annotations: RO,
      inputSchema: schema({ task_id: str("Run (task) UUID.") }, ["task_id"]),
    },
    async run(a) {
      const taskId = uuid(a, "task_id");
      const t = await taskGet(`/api/tasks/${enc(taskId)}`, "get_run");
      return { tool: "get_run", ...audit(), read_only: true, run: shapeRun(t) };
    },
  },
  {
    def: {
      name: "run_logs",
      title: "Read a run's transcript",
      description:
        "Read the transcript of one agent run by task id (messages/tool calls, newest last), clipped per message. Use since (sequence number) to fetch only newer messages. Read only.",
      annotations: RO,
      inputSchema: schema(
        {
          task_id: str("Run (task) UUID."),
          since: int("Only messages with seq greater than this."),
          limit: int("How many of the newest messages to return (default 40, max 200)."),
          max_chars: int(
            "Clip each content/input/output field to this many characters (default 2000, max 20000).",
          ),
        },
        ["task_id"],
      ),
    },
    async run(a) {
      const taskId = uuid(a, "task_id");
      const since = Number.isInteger(a.since) && a.since >= 0 ? Number(a.since) : null;
      const limit = Math.min(Math.max(Number(a.limit) || 40, 1), 200);
      const max = Math.min(Math.max(Number(a.max_chars) || 2000, 100), 20000);
      const q = since !== null ? `?since=${since}` : "";
      const all = await taskGet(`/api/tasks/${enc(taskId)}/messages${q}`, "run_logs");
      const list = (Array.isArray(all) ? all : all.messages || [])
        .slice()
        .sort((x, y) => Number(x.seq || 0) - Number(y.seq || 0));
      const tail = list.slice(-limit);
      return {
        tool: "run_logs",
        ...audit(),
        read_only: true,
        task_id: taskId,
        since: since !== undefined ? since : undefined,
        total: list.length,
        returned: tail.length,
        messages: tail.map((m) => shapeMessage(m, max)),
      };
    },
  },
  {
    def: {
      name: "rerun_run",
      title: "Rerun a run",
      description:
        "Start a new run from an existing issue-linked run, recorded as the Claude Arc agent. fresh:true starts without the previous run's session context. Returns the new run.",
      annotations: START,
      inputSchema: schema(
        {
          task_id: str("Source run (task) UUID to rerun."),
          fresh: {
            type: "boolean",
            description: "Start fresh (no prior session context). Default false.",
          },
        },
        ["task_id"],
      ),
    },
    async run(a) {
      const taskId = uuid(a, "task_id");
      const fresh = a.fresh === true;
      const res = await writeApi("POST", `/api/tasks/${enc(taskId)}/rerun`, { fresh });
      return { tool: "rerun_run", ...audit(), source_task_id: taskId, fresh, run: shapeRun(res) };
    },
  },
  {
    def: {
      name: "reassign_run",
      title: "Reassign a queued run",
      description:
        "Switch a still-queued issue run to another agent, recorded as the Claude Arc agent. Returns the cancelled source run, the replacement run, and whether the issue assignee was updated.",
      annotations: START,
      inputSchema: schema(
        { task_id: str("Queued run (task) UUID."), agent_id: str("Target agent UUID.") },
        ["task_id", "agent_id"],
      ),
    },
    async run(a) {
      const taskId = uuid(a, "task_id");
      const agent = uuid(a, "agent_id");
      const res = await writeApi("POST", `/api/tasks/${enc(taskId)}/reassign`, { agent_id: agent });
      return {
        tool: "reassign_run",
        ...audit(),
        source_task_id: taskId,
        target_agent_id: agent,
        cancelled_task: shapeRun(res?.cancelled_task),
        run: shapeRun(res?.task),
        coalesced: Boolean(res?.coalesced),
        assignee_updated: Boolean(res?.assignee_updated),
      };
    },
  },
];

// Exported for tests (MulticaError is re-exported so error classes share one import).
export { MulticaError };
