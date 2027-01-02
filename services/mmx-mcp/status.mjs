// Status tools: compact summaries built from Multica's read API (GET only,
// allowlisted paths). The workspace comes from the call context (workspaces.mjs).
import { currentWorkspaceId } from "./workspaces.mjs";
export const cfg = {
  url: (process.env.MULTICA_URL || "").replace(/\/+$/, ""),
  token: process.env.MULTICA_TOKEN || "",
  workspace: process.env.MULTICA_WORKSPACE_ID || "",
  timeoutMs: Number(process.env.MULTICA_TIMEOUT_MS || 10000),
};
const MULTICA_URL = cfg.url,
  MULTICA_TOKEN = cfg.token,
  TIMEOUT_MS = cfg.timeoutMs;

// ---- Multica read client (GET only, allowlisted paths) ----------------------

const ID = "[A-Za-z0-9-]+";
const ALLOWED = [
  /^\/api\/runtimes$/,
  /^\/api\/agents$/,
  /^\/api\/projects$/,
  /^\/api\/issues$/,
  new RegExp(`^/api/issues/${ID}/usage$`),
  new RegExp(`^/api/issues/${ID}/task-runs$`),
  /^\/api\/agent-task-snapshot$/,
  new RegExp(`^/api/tasks/${ID}/usage$`),
];

export class MulticaError extends Error {}

async function mmxGet(path, query = {}) {
  if (!ALLOWED.some((re) => re.test(path))) {
    throw new MulticaError(`path not allowed: ${path}`);
  }
  const url = new URL(MULTICA_URL + path);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${MULTICA_TOKEN}`,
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
    const body = (await res.text()).slice(0, 200);
    throw new MulticaError(`Multica returned HTTP ${res.status} for ${path}: ${body}`);
  }
  return res.json();
}

// ---- Shaping helpers ---------------------------------------------------------

// "Claude (flip5-server-03)" -> "flip5-server-03"
function deviceOf(rt) {
  const m = /\(([^()]+)\)\s*$/.exec(rt.name || "");
  if (m) return m[1];
  return (rt.device_info || "").split(" · ")[0] || "unknown";
}

function ago(ts) {
  if (!ts) return null;
  const s = Math.round((Date.now() - Date.parse(ts)) / 1000);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

async function loadRuntimes() {
  const rts = await mmxGet("/api/runtimes");
  return rts.map((r) => ({
    id: r.id,
    name: r.custom_name || r.name,
    provider: r.provider,
    device: deviceOf(r),
    status: r.status,
    last_seen: r.last_seen_at,
    last_seen_ago: ago(r.last_seen_at),
    max_concurrent_tasks: r.max_concurrent_tasks,
  }));
}

export async function machines({ include_offline = true } = {}) {
  const rts = await loadRuntimes();
  const byDevice = new Map();
  for (const r of rts) {
    const d = byDevice.get(r.device) || {
      device: r.device,
      online: false,
      last_seen: null,
      runtimes: [],
    };
    if (r.status === "online") d.online = true;
    if (!d.last_seen || (r.last_seen && r.last_seen > d.last_seen)) d.last_seen = r.last_seen;
    d.runtimes.push({
      name: r.name,
      provider: r.provider,
      status: r.status,
      last_seen_ago: r.last_seen_ago,
    });
    byDevice.set(r.device, d);
  }
  let list = [...byDevice.values()].map((d) => ({
    ...d,
    last_seen_ago: ago(d.last_seen),
    runtimes_online: d.runtimes.filter((r) => r.status === "online").length,
    runtimes_total: d.runtimes.length,
  }));
  if (!include_offline) list = list.filter((d) => d.online);
  list.sort((a, b) => Number(b.online) - Number(a.online) || a.device.localeCompare(b.device));
  return {
    machines_online: list.filter((d) => d.online).length,
    machines_total: byDevice.size,
    runtimes_online: rts.filter((r) => r.status === "online").length,
    runtimes_total: rts.length,
    machines: list,
  };
}

export async function agents({ include_archived = false } = {}) {
  const [list, rts] = await Promise.all([mmxGet("/api/agents"), loadRuntimes()]);
  const rtById = new Map(rts.map((r) => [r.id, r]));
  const out = list
    .filter((a) => include_archived || !a.archived_at)
    .map((a) => {
      const rt = rtById.get(a.runtime_id);
      return {
        id: a.id,
        name: a.name,
        status: a.status,
        role: a.role || undefined,
        model: a.model || undefined,
        runtime: rt ? rt.name : null,
        device: rt ? rt.device : null,
        runtime_status: rt ? rt.status : "unbound",
        archived: Boolean(a.archived_at),
      };
    })
    .sort(
      (a, b) =>
        (a.status === "working" ? 0 : 1) - (b.status === "working" ? 0 : 1) ||
        a.name.localeCompare(b.name),
    );
  return {
    working: out.filter((a) => a.status === "working").length,
    total: out.length,
    agents: out,
  };
}

export const OPEN_CATEGORIES = ["backlog", "todo", "in_progress", "in_review", "blocked"];

export async function openTasks({ category, project, assignee, limit = 50 } = {}) {
  const [data, agentList, projects] = await Promise.all([
    mmxGet("/api/issues", { open_only: "true" }),
    mmxGet("/api/agents"),
    mmxGet("/api/projects").catch(() => []),
  ]);
  const agentName = new Map(agentList.map((a) => [a.id, a.name]));
  const projList = Array.isArray(projects) ? projects : projects.projects || [];
  const projName = new Map(projList.map((p) => [p.id, p.title || p.name]));
  let issues = (data.issues || []).map((i) => ({
    id: i.identifier,
    title: i.title,
    status: i.status_name || i.status,
    category: i.status_category,
    priority: i.priority,
    assignee:
      i.assignee_type === "agent"
        ? agentName.get(i.assignee_id) || i.assignee_id
        : i.assignee_type
          ? i.assignee_type
          : null,
    project: projName.get(i.project_id) || null,
    updated: i.last_activity_at || i.updated_at,
    updated_ago: ago(i.last_activity_at || i.updated_at),
  }));
  if (category) issues = issues.filter((i) => i.category === category);
  if (project) {
    const p = project.toLowerCase();
    issues = issues.filter((i) => (i.project || "").toLowerCase().includes(p));
  }
  if (assignee) {
    const a = assignee.toLowerCase();
    issues = issues.filter((i) =>
      String(i.assignee || "")
        .toLowerCase()
        .includes(a),
    );
  }
  const counts = Object.fromEntries(
    OPEN_CATEGORIES.map((c) => [c, issues.filter((i) => i.category === c).length]),
  );
  issues.sort((a, b) => (b.updated || "").localeCompare(a.updated || ""));
  return {
    total: issues.length,
    by_category: counts,
    shown: Math.min(limit, issues.length),
    issues: issues.slice(0, limit),
  };
}

export async function activeRuns() {
  const [snap, agentList, rts] = await Promise.all([
    mmxGet("/api/agent-task-snapshot"),
    mmxGet("/api/agents"),
    loadRuntimes(),
  ]);
  const agentName = new Map(agentList.map((a) => [a.id, a.name]));
  const rtById = new Map(rts.map((r) => [r.id, r]));
  const active = snap
    .filter((t) => !["completed", "failed", "cancelled"].includes(t.status))
    .map((t) => {
      const rt = rtById.get(t.runtime_id);
      return {
        task_id: t.id,
        status: t.status,
        agent: agentName.get(t.agent_id) || t.agent_id,
        issue: t.issue_identifier || null,
        issue_title: t.issue_title || null,
        kind: t.kind,
        device: rt ? rt.device : null,
        attempt: `${t.attempt}/${t.max_attempts}`,
        created_ago: ago(t.created_at),
        started_ago: ago(t.started_at),
      };
    });
  return {
    running: active.filter((t) => t.status === "running").length,
    queued: active.filter((t) => t.status !== "running").length,
    runs: active,
  };
}

function sumUsageRows(rows) {
  const t = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  for (const r of rows || []) {
    t.input_tokens += r.input_tokens || 0;
    t.output_tokens += r.output_tokens || 0;
    t.cache_read_tokens += r.cache_read_tokens || 0;
    t.cache_write_tokens += r.cache_write_tokens || 0;
  }
  return t;
}

export async function taskUsage({ issue, include_runs = true }) {
  const u = await mmxGet(`/api/issues/${encodeURIComponent(issue)}/usage`);
  const out = {
    issue,
    input_tokens: u.total_input_tokens,
    output_tokens: u.total_output_tokens,
    cache_read_tokens: u.total_cache_read_tokens,
    cache_write_tokens: u.total_cache_write_tokens,
    runs_with_usage: u.metered_task_count,
    runs_finished: u.terminal_task_count,
    runs_without_usage_report: u.unreported_task_count,
    cost_usd: u.cost_usd_ticks ? u.cost_usd_ticks / 1e10 : 0,
  };
  if (include_runs) {
    const [runs, agentList] = await Promise.all([
      mmxGet(`/api/issues/${encodeURIComponent(issue)}/task-runs`),
      mmxGet("/api/agents"),
    ]);
    const agentName = new Map(agentList.map((a) => [a.id, a.name]));
    const recent = (runs || []).slice(0, 15);
    out.runs = await Promise.all(
      recent.map(async (r) => {
        let tokens = null;
        try {
          const tu = await mmxGet(`/api/tasks/${r.id}/usage`);
          if (tu.usage && tu.usage.length)
            tokens = {
              ...sumUsageRows(tu.usage),
              models: tu.usage.map((x) => x.model).filter(Boolean),
            };
        } catch {
          tokens = null;
        }
        return {
          task_id: r.id,
          agent: agentName.get(r.agent_id) || r.agent_id,
          status: r.status,
          created: r.created_at,
          tokens,
        };
      }),
    );
  }
  return out;
}

export async function statusSummary() {
  const [m, a, o, r] = await Promise.all([
    machines({ include_offline: true }),
    agents(),
    openTasks({ limit: 10 }),
    activeRuns(),
  ]);
  return {
    machines: {
      online: m.machines_online,
      total: m.machines_total,
      list: m.machines.map(
        (d) =>
          `${d.device}: ${d.online ? "online" : "offline"} (${d.runtimes_online}/${d.runtimes_total} runtimes, seen ${d.last_seen_ago})`,
      ),
    },
    agents: {
      working: a.working,
      total: a.total,
      working_now: a.agents.filter((x) => x.status === "working").map((x) => x.name),
    },
    open_tasks: {
      total: o.total,
      by_category: o.by_category,
      recently_active: o.issues.map((i) => `${i.id} [${i.status}] ${i.title}`),
    },
    active_runs: {
      running: r.running,
      queued: r.queued,
      runs: r.runs.map((x) => `${x.agent} → ${x.issue || x.kind} (${x.status})`),
    },
  };
}
