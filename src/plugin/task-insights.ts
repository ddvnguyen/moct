/**
 * POST /plugin/hooks/task-insights — the ui hook behind the "Context & Memory" issue
 * panel (M-1229). Read-only. The issue comes from the SIGNED body (issue_id), never
 * from input, so the panel cannot be pointed at another issue.
 *
 * Shows: active MOCT memory for the issue (plugin scope) and run activity plus
 * timeline rows the digest hook captured. Fork-only views (Task Insights, Context
 * Receipt, Memory Report) live in Multica and are not reachable from here: recorded as a gap.
 */
import type { TeamDb } from "../store/team-db.js";
import type { TeamMemoryStore } from "../team-room/memory.js";
import { pluginReaderScope, isUuid } from "./scope.js";

export const TASK_INSIGHTS_RECORD_LIMIT = 20;

export interface TaskInsightsBody {
  readonly workspace_id: string;
  readonly installation_id: string;
  readonly issue_id?: string;
}

export interface TaskInsightsPayload {
  memory: { id: string; type: string; title: string | null; body: string | null }[];
  runs: { task_id: string; status: string; occurred_at: string }[];
  timeline: {
    event_type: string;
    ref_id: string | null;
    length: number | null;
    occurred_at: string;
  }[];
}

export async function taskInsights(
  db: TeamDb,
  memory: TeamMemoryStore,
  body: TaskInsightsBody,
  workspaceUuid: string,
): Promise<TaskInsightsPayload | { error: string }> {
  if (!isUuid(body.issue_id)) return { error: "issue_id must be a uuid" };
  const issueId = body.issue_id.toLowerCase();
  const workspaceId = workspaceUuid.toLowerCase();
  const scope = pluginReaderScope(workspaceUuid, issueId);

  const found = await memory.search({ scope, status: "active", limit: TASK_INSIGHTS_RECORD_LIMIT });
  const runs = await db.all(
    "SELECT task_id, status, occurred_at FROM plugin_run_activity WHERE workspace_id = ? AND issue_id = ? ORDER BY id DESC LIMIT ?",
    workspaceId,
    issueId,
    TASK_INSIGHTS_RECORD_LIMIT,
  );
  const timeline = await db.all(
    "SELECT event_type, ref_id, length, occurred_at FROM plugin_timeline WHERE workspace_id = ? AND issue_id = ? ORDER BY id DESC LIMIT ?",
    workspaceId,
    issueId,
    TASK_INSIGHTS_RECORD_LIMIT,
  );

  return {
    memory: found.results.map((r) => ({ id: r.id, type: r.type, title: r.title, body: r.body })),
    runs: runs.map((r) => ({
      task_id: String(r["task_id"]),
      status: String(r["status"]),
      occurred_at: String(r["occurred_at"]),
    })),
    timeline: timeline.map((r) => ({
      event_type: String(r["event_type"]),
      ref_id: r["ref_id"] === null ? null : String(r["ref_id"]),
      length: r["length"] === null ? null : Number(r["length"]),
      occurred_at: String(r["occurred_at"]),
    })),
  };
}
