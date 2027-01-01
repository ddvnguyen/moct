/**
 * POST /plugin/hooks/digest — the event hook for com.moct.memory-insights (M-1229).
 *
 * WHAT IT WRITES (and nothing else):
 *  - plugin_digest_ledger: one row per accepted delivery. Keyed by
 *    dedupe_key = sha256(installation_id | event_type | JSON(input)). Event
 *    deliveries carry no delivery_id, and Multica retries resend the same input,
 *    so a retry hashes to the same key and is a no-op. Reusing an invocation_id for
 *    different content is refused with 409.
 *  - plugin_run_activity: task.started / task.completed / task.failed (ids, status, time).
 *  - plugin_timeline: comment.created (comment id + length only, never the body) and
 *    issue.status_changed (new status).
 * It never writes memory records and never returns or stores task output.
 */
import { createHash } from "node:crypto";
import type { TeamDb } from "../store/team-db.js";
import { isUuid } from "./scope.js";

export const DIGEST_EVENT_TYPES = [
  "comment.created",
  "issue.status_changed",
  "task.started",
  "task.completed",
  "task.failed",
] as const;
export type DigestEventType = (typeof DIGEST_EVENT_TYPES)[number];

export interface DigestBody {
  readonly invocation_id: string;
  readonly event_type?: string;
  readonly workspace_id: string;
  readonly installation_id: string;
  readonly issue_id?: string;
  readonly input?: unknown;
}

export type DigestOutcome =
  | { status: "recorded"; dedupeKey: string }
  | { status: "duplicate"; dedupeKey: string }
  | { status: "invalid"; code: string; message: string }
  | { status: "invocation_reused"; message: string };

export function digestDedupeKey(installationId: string, eventType: string, input: unknown): string {
  const canonicalInput = JSON.stringify(input ?? null);
  return createHash("sha256")
    .update(`${installationId}|${eventType}|${canonicalInput}`)
    .digest("hex");
}

type Parsed =
  | {
      ok: true;
      rows:
        | { table: "plugin_run_activity"; status: string; taskId: string }
        | { table: "plugin_timeline"; refId: string | null; length: number | null };
    }
  | { ok: false; code: string; message: string };

function parseEvent(eventType: string, input: unknown): Parsed {
  const record =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  if (
    eventType === "task.started" ||
    eventType === "task.completed" ||
    eventType === "task.failed"
  ) {
    if (!isUuid(record["task_id"]))
      return { ok: false, code: "BAD_INPUT", message: "task events need input.task_id (uuid)" };
    const status = eventType.slice("task.".length);
    return {
      ok: true,
      rows: { table: "plugin_run_activity", status, taskId: record["task_id"].toLowerCase() },
    };
  }
  if (eventType === "comment.created") {
    // The Multica bus sends the comment.created payload from handler/comment.go
    // createdPayload: input.comment is the CommentResponse (id + content, plus
    // fields we ignore). Keep only the id and the content length, never the body.
    const comment = record["comment"];
    const fields =
      typeof comment === "object" && comment !== null ? (comment as Record<string, unknown>) : {};
    if (!isUuid(fields["id"]))
      return {
        ok: false,
        code: "BAD_INPUT",
        message: "comment.created needs input.comment.id (uuid)",
      };
    const content = fields["content"];
    if (typeof content !== "string")
      return {
        ok: false,
        code: "BAD_INPUT",
        message: "comment.created needs input.comment.content (string)",
      };
    const length = [...content].length;
    return {
      ok: true,
      rows: { table: "plugin_timeline", refId: fields["id"].toLowerCase(), length },
    };
  }
  if (eventType === "issue.status_changed") {
    // Payload from handler/issue.go updatedPayload: input.issue is the full
    // IssueResponse and input.prev_status is the previous status string.
    const issue = record["issue"];
    const fields =
      typeof issue === "object" && issue !== null ? (issue as Record<string, unknown>) : {};
    const to = fields["status"];
    if (typeof to !== "string" || to === "" || to.length > 64) {
      return {
        ok: false,
        code: "BAD_INPUT",
        message: "issue.status_changed needs input.issue.status",
      };
    }
    return { ok: true, rows: { table: "plugin_timeline", refId: to, length: null } };
  }
  return { ok: false, code: "UNKNOWN_EVENT", message: `event_type ${eventType} is not handled` };
}

/**
 * Writes one accepted delivery. The caller has already verified the signature and
 * checked that installation_id and workspace_id match the bound installation.
 */
export async function recordDigest(
  db: TeamDb,
  body: DigestBody,
  workspaceUuid: string,
  nowIso: string,
): Promise<DigestOutcome> {
  const eventType = body.event_type ?? "";
  if (!(DIGEST_EVENT_TYPES as readonly string[]).includes(eventType)) {
    return {
      status: "invalid",
      code: "UNKNOWN_EVENT",
      message: `event_type ${eventType} is not handled`,
    };
  }
  if (!isUuid(body.issue_id))
    return { status: "invalid", code: "BAD_INPUT", message: "issue_id must be a uuid" };
  const parsed = parseEvent(eventType, body.input);
  if (!parsed.ok) return { status: "invalid", code: parsed.code, message: parsed.message };

  const issueId = body.issue_id.toLowerCase();
  const dedupeKey = digestDedupeKey(body.installation_id.toLowerCase(), eventType, body.input);
  const workspaceId = workspaceUuid.toLowerCase();

  return db.transaction(async (): Promise<DigestOutcome> => {
    const seen = await db.get(
      "SELECT dedupe_key FROM plugin_digest_ledger WHERE dedupe_key = ?",
      dedupeKey,
    );
    if (seen) return { status: "duplicate", dedupeKey };
    const reused = await db.get(
      "SELECT dedupe_key FROM plugin_digest_ledger WHERE invocation_id = ?",
      body.invocation_id,
    );
    if (reused) {
      return {
        status: "invocation_reused",
        message: "invocation_id was already used for different content",
      };
    }
    await db.run(
      "INSERT INTO plugin_digest_ledger (dedupe_key, invocation_id, installation_id, workspace_id, event_type, received_at) VALUES (?, ?, ?, ?, ?, ?)",
      dedupeKey,
      body.invocation_id,
      body.installation_id.toLowerCase(),
      workspaceId,
      eventType,
      nowIso,
    );
    const row = parsed.rows;
    if (row.table === "plugin_run_activity") {
      await db.run(
        "INSERT INTO plugin_run_activity (workspace_id, issue_id, task_id, status, occurred_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?)",
        workspaceId,
        issueId,
        row.taskId,
        row.status,
        nowIso,
        dedupeKey,
      );
    } else {
      await db.run(
        "INSERT INTO plugin_timeline (workspace_id, issue_id, event_type, ref_id, length, occurred_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
        workspaceId,
        issueId,
        eventType,
        row.refId,
        row.length,
        nowIso,
        dedupeKey,
      );
    }
    return { status: "recorded", dedupeKey };
  });
}
