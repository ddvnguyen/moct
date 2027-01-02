// all-mcp-gateway: Stitch Loop action tools over stdio MCP (M-1374).
// Uses plain fetch against https://stitch.googleapis.com/v2alpha with X-Goog-Api-Key.
// Do NOT call @google/stitch SDK tasks.sendMessage (hits nonexistent HTML 404 route).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const DEFAULT_BASE_URL = "https://stitch.googleapis.com/v2alpha";
export const MAX_MESSAGE_BYTES = 8 * 1024;
export const SEND_RATE_MINUTE_MS = 60_000;
export const SEND_RATE_HOUR_MS = 3_600_000;
export const SEND_RATE_PER_HOUR = 10;
export const DEFAULT_ACTIVITY_LIMIT = 20;
export const MAX_ACTIVITY_LIMIT = 50;
export const MAX_ACTIVITY_TEXT_CHARS = 1000;
const MAX_TASK_PAGES = 50;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function validateSegment(value, label) {
  const s = String(value ?? "").trim();
  if (!s || s === "." || s === ".." || !SAFE_SEGMENT_RE.test(s)) {
    throw new Error(`invalid ${label}: must be a single safe path segment`);
  }
  return s;
}

export function lastSegment(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  const parts = s.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

function redactSecrets(text, apiKey) {
  let out = String(text ?? "");
  if (apiKey) out = out.split(apiKey).join("[REDACTED]");
  return out;
}

function redactValueSecrets(value, apiKey) {
  if (!apiKey) return value;
  if (typeof value === "string") return redactSecrets(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValueSecrets(item, apiKey));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactValueSecrets(v, apiKey);
    return out;
  }
  return value;
}

export function truncateStrings(value, maxChars = MAX_ACTIVITY_TEXT_CHARS) {
  if (typeof value === "string") {
    if (value.length <= maxChars) return value;
    const note = "...[truncated]...";
    if (maxChars <= note.length) return value.slice(0, maxChars);
    return value.slice(0, maxChars - note.length) + note;
  }
  if (Array.isArray(value)) return value.map((item) => truncateStrings(item, maxChars));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateStrings(v, maxChars);
    return out;
  }
  return value;
}

export function formatApiError(httpStatus, bodyText, apiKey) {
  let googleStatus = "";
  let message = "";
  let details = null;
  try {
    const parsed = JSON.parse(bodyText);
    const err = parsed?.error || parsed;
    if (err && typeof err === "object") {
      if (typeof err.status === "string") googleStatus = err.status;
      if (typeof err.message === "string") message = err.message;
      if (Array.isArray(err.details) && err.details.length > 0) {
        details = truncateStrings(redactValueSecrets(err.details, apiKey), 500);
      }
    }
  } catch {
    // Non-JSON error body (e.g. HTML 404). Do not echo full HTML.
  }
  const safeMsg = redactSecrets(message, apiKey).slice(0, 300);
  const parts = [`HTTP ${httpStatus}`];
  if (googleStatus) parts.push(redactSecrets(googleStatus, apiKey));
  if (safeMsg) parts.push(safeMsg);
  const err = new Error(parts.join(": "));
  err.httpStatus = httpStatus;
  if (googleStatus) err.googleStatus = redactSecrets(googleStatus, apiKey);
  if (details) err.details = details;
  return err;
}

function isActiveTask(task) {
  if (!task || typeof task !== "object") return false;
  if (task.archived === true) return false;
  const state = String(task.state || "").toUpperCase();
  if (state === "ARCHIVED" || state === "FAILED") return false;
  return true;
}

function makeToolResult(payload, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  };
}

export const TOOL_DEFINITIONS = [
  {
    name: "list_tasks",
    description: "List Stitch Loop tasks in a workspace.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Optional workspace ID (defaults to STITCH_WORKSPACE)",
        },
        pageSize: { type: "number", description: "Optional page size" },
        pageToken: { type: "string", description: "Optional pagination token" },
        filter: { type: "string", description: "Optional server filter expression" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_task",
    description: "Get a Stitch Loop task, optionally including capped/truncated activities.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
        includeActivities: { type: "boolean", description: "Include task activities" },
        limit: {
          type: "number",
          description: `Maximum activities to return (default ${DEFAULT_ACTIVITY_LIMIT}, max ${MAX_ACTIVITY_LIMIT})`,
        },
        workspace: {
          type: "string",
          description: "Optional workspace ID (defaults to STITCH_WORKSPACE)",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
  },
  {
    name: "start_task",
    description:
      "Start a Stitch Loop task for a solution assessment. Refuses if the solution already has taskCreated or an active (non-archived, non-FAILED) task. Supports dryRun.",
    inputSchema: {
      type: "object",
      properties: {
        solutionId: { type: "string", description: "Solution assessment ID" },
        title: { type: "string", description: "Optional task title (defaults to solution title)" },
        description: { type: "string", description: "Optional task description" },
        dryRun: { type: "boolean", description: "If true, return request without sending write" },
        workspace: {
          type: "string",
          description: "Optional workspace ID (defaults to STITCH_WORKSPACE)",
        },
      },
      required: ["solutionId"],
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description:
      "Send a user message to a Stitch Loop task via POST tasks/{taskId}/activities (userMessaged). Reopens a COMPLETED task and the agent replies. Max 8 KB; rate-limited to 1 per 60s and 10 per hour per task. Supports dryRun.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task ID" },
        content: { type: "string", description: "Message content (max 8 KB UTF-8)" },
        dryRun: { type: "boolean", description: "If true, return request without sending write" },
        workspace: {
          type: "string",
          description: "Optional workspace ID (defaults to STITCH_WORKSPACE)",
        },
      },
      required: ["taskId", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "get_investigation_report",
    description: "Fetch the investigation report for a Stitch insight.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        insightId: { type: "string", description: "Insight ID" },
        workspace: {
          type: "string",
          description: "Optional workspace ID (defaults to STITCH_WORKSPACE)",
        },
      },
      required: ["insightId"],
      additionalProperties: false,
    },
  },
  {
    name: "insight_action",
    description: "Run an action on a Stitch insight (undismiss or markAsRead). Supports dryRun.",
    inputSchema: {
      type: "object",
      properties: {
        insightId: { type: "string", description: "Insight ID" },
        action: { type: "string", enum: ["undismiss", "markAsRead"], description: "Action name" },
        dryRun: { type: "boolean", description: "If true, return request without sending write" },
        workspace: {
          type: "string",
          description: "Optional workspace ID (defaults to STITCH_WORKSPACE)",
        },
      },
      required: ["insightId", "action"],
      additionalProperties: false,
    },
  },
];

export function createStitchClient({
  apiKey = process.env.STITCH_API_KEY || "",
  defaultWorkspace = process.env.STITCH_WORKSPACE || "",
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const cleanBase = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const inFlightSolutions = new Set();
  const sendHistory = new Map(); // `${ws}:${taskId}` -> number[] timestamps (ms)

  function resolveWorkspace(raw) {
    const ws =
      raw !== undefined && raw !== null && String(raw).trim() !== "" ? raw : defaultWorkspace;
    return validateSegment(ws, "workspace");
  }

  function workspacePrefix(ws) {
    return `workspaces/${ws}`;
  }

  async function request(method, relativePath, { query, body } = {}) {
    if (!apiKey) {
      throw new Error("STITCH_API_KEY is not configured");
    }
    const url = new URL(`${cleanBase}/${relativePath.replace(/^\/+/, "")}`);
    if (query && typeof query === "object") {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && String(v) !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }
    const headers = {
      "X-Goog-Api-Key": apiKey,
      Accept: "application/json",
    };
    const init = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchImpl(url.toString(), init);
    const text = await res.text();
    if (!res.ok) {
      throw formatApiError(res.status, text, apiKey);
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { raw: redactSecrets(text, apiKey).slice(0, 1000) };
    }
  }

  async function listTasks({ workspace, pageSize, pageToken, filter } = {}) {
    const ws = resolveWorkspace(workspace);
    const query = {};
    if (pageSize !== undefined) query.pageSize = pageSize;
    if (pageToken !== undefined) query.pageToken = pageToken;
    if (filter !== undefined) query.filter = filter;
    return request("GET", `${workspacePrefix(ws)}/tasks`, { query });
  }

  async function getTask({ taskId, includeActivities = false, limit, workspace } = {}) {
    const ws = resolveWorkspace(workspace);
    const tid = validateSegment(taskId, "taskId");
    const task = await request("GET", `${workspacePrefix(ws)}/tasks/${tid}`);
    if (!includeActivities) return task;
    const rawLimit = Number(limit ?? DEFAULT_ACTIVITY_LIMIT);
    const cappedLimit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(MAX_ACTIVITY_LIMIT, Math.floor(rawLimit)))
      : DEFAULT_ACTIVITY_LIMIT;
    const actResp = await request("GET", `${workspacePrefix(ws)}/tasks/${tid}/activities`, {
      query: { pageSize: cappedLimit },
    });
    const list = Array.isArray(actResp?.activities) ? actResp.activities : [];
    const activities = list.slice(0, cappedLimit).map((a) => truncateStrings(a));
    return {
      ...task,
      activities,
      activitiesTruncated: list.length > cappedLimit || Boolean(actResp?.nextPageToken),
    };
  }

  async function startTask({ solutionId, title, description, dryRun = false, workspace } = {}) {
    const ws = resolveWorkspace(workspace);
    const sid = validateSegment(solutionId, "solutionId");
    const lockKey = `${ws}:${sid}`;
    if (inFlightSolutions.has(lockKey)) {
      throw new Error(`start_task already in flight for solution ${sid}`);
    }
    inFlightSolutions.add(lockKey);
    try {
      const w = workspacePrefix(ws);
      const assessmentPath = `${w}/assessments/${sid}`;
      const solution = await request("GET", assessmentPath);
      if (solution?.taskCreated) {
        throw new Error(`duplicate task refused: solution ${sid} already has taskCreated`);
      }

      // Paginate through all tasks and compare the last path segment of task.assessment.
      let pageToken = "";
      for (let page = 0; page < MAX_TASK_PAGES; page++) {
        const resp = await request("GET", `${w}/tasks`, {
          query: pageToken ? { pageSize: 100, pageToken } : { pageSize: 100 },
        });
        const tasks = Array.isArray(resp?.tasks) ? resp.tasks : [];
        const match = tasks.find((t) => lastSegment(t?.assessment) === sid && isActiveTask(t));
        if (match) {
          const existingId = lastSegment(match.name || match.id) || "unknown";
          const existingState = match.state || "UNKNOWN";
          throw new Error(
            `duplicate task refused: active task ${existingId} (${existingState}) already references solution ${sid}`,
          );
        }
        if (!resp?.nextPageToken) break;
        if (page === MAX_TASK_PAGES - 1) {
          throw new Error(
            `duplicate task guard aborted: exceeded ${MAX_TASK_PAGES} task pages while checking solution ${sid}`,
          );
        }
        pageToken = resp.nextPageToken;
      }

      const resolvedTitle =
        typeof title === "string" && title.trim() !== ""
          ? title.trim()
          : typeof solution?.title === "string" && solution.title.trim() !== ""
            ? solution.title.trim()
            : "";
      if (!resolvedTitle) {
        throw new Error(`title is required: solution ${sid} has no title`);
      }

      // POST W/tasks expects the bare assessment ID (full resource path returns 400 INVALID_ARGUMENT).
      // The server automatically populates goals and insights from the linked assessment.
      const body = {
        title: resolvedTitle,
        assessment: sid,
      };
      if (typeof description === "string" && description.trim() !== "") {
        body.description = description;
      }
      const url = `${cleanBase}/${w}/tasks`;
      if (dryRun) {
        return { dryRun: true, method: "POST", url, body };
      }

      const created = await request("POST", `${w}/tasks`, { body });
      return {
        taskId: lastSegment(created?.name || created?.id) || null,
        state: created?.state || null,
      };
    } finally {
      inFlightSolutions.delete(lockKey);
    }
  }

  function checkAndRecordSendRate(key) {
    const t = now();
    const prev = (sendHistory.get(key) || []).filter((ts) => t - ts < SEND_RATE_HOUR_MS);
    const last = prev[prev.length - 1];
    if (last !== undefined && t - last < SEND_RATE_MINUTE_MS) {
      throw new Error("rate limit exceeded: max 1 message per 60 seconds per task");
    }
    if (prev.length >= SEND_RATE_PER_HOUR) {
      throw new Error("rate limit exceeded: max 10 messages per hour per task");
    }
    prev.push(t);
    sendHistory.set(key, prev);
  }

  async function sendMessage({ taskId, content, dryRun = false, workspace } = {}) {
    const ws = resolveWorkspace(workspace);
    const tid = validateSegment(taskId, "taskId");
    if (typeof content !== "string" || content.length === 0) {
      throw new Error("content must be a non-empty string");
    }
    const byteLen = Buffer.byteLength(content, "utf8");
    if (byteLen > MAX_MESSAGE_BYTES) {
      throw new Error(`content exceeds 8 KB limit (${byteLen} bytes > ${MAX_MESSAGE_BYTES})`);
    }
    const w = workspacePrefix(ws);
    const relativePath = `${w}/tasks/${tid}/activities`;
    const url = `${cleanBase}/${relativePath}`;
    const body = { userMessaged: { userMessage: content } };
    if (dryRun) {
      return { dryRun: true, method: "POST", url, body };
    }
    checkAndRecordSendRate(`${ws}:${tid}`);
    return request("POST", relativePath, { body });
  }

  async function getInvestigationReport({ insightId, workspace } = {}) {
    const ws = resolveWorkspace(workspace);
    const iid = validateSegment(insightId, "insightId");
    return request("GET", `${workspacePrefix(ws)}/insights/${iid}/investigationReport`);
  }

  async function insightAction({ insightId, action, dryRun = false, workspace } = {}) {
    const ws = resolveWorkspace(workspace);
    const iid = validateSegment(insightId, "insightId");
    const w = workspacePrefix(ws);
    let relativePath;
    let body;
    if (action === "undismiss") {
      relativePath = `${w}/insights/${iid}:undismiss`;
      body = {};
    } else if (action === "markAsRead") {
      relativePath = `${w}/insights/${iid}/setReadStatus`;
      body = { read: true };
    } else {
      throw new Error(`invalid action: must be "undismiss" or "markAsRead"`);
    }
    const url = `${cleanBase}/${relativePath}`;
    if (dryRun) {
      return { dryRun: true, method: "POST", url, body };
    }
    return request("POST", relativePath, { body });
  }

  return {
    listTasks,
    getTask,
    startTask,
    sendMessage,
    getInvestigationReport,
    insightAction,
  };
}

export function createStitchActionsServer(options = {}) {
  const client = options.client || createStitchClient(options);
  const server = new Server(
    { name: "stitch-actions", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      let result;
      switch (name) {
        case "list_tasks":
          result = await client.listTasks(args || {});
          break;
        case "get_task":
          result = await client.getTask(args || {});
          break;
        case "start_task":
          result = await client.startTask(args || {});
          break;
        case "send_message":
          result = await client.sendMessage(args || {});
          break;
        case "get_investigation_report":
          result = await client.getInvestigationReport(args || {});
          break;
        case "insight_action":
          result = await client.insightAction(args || {});
          break;
        default:
          return makeToolResult({ error: `unknown tool: ${name}` }, true);
      }
      return makeToolResult(result, false);
    } catch (err) {
      const payload = {
        error: redactSecrets(
          err?.message || String(err),
          options.apiKey || process.env.STITCH_API_KEY,
        ),
      };
      if (err?.httpStatus !== undefined) payload.httpStatus = err.httpStatus;
      if (err?.googleStatus) payload.status = err.googleStatus;
      if (err?.details) payload.details = err.details;
      return makeToolResult(payload, true);
    }
  });

  return server;
}

async function main() {
  const server = createStitchActionsServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
