/**
 * com.moct.memory-insights plugin listener (M-1229). Real fleet.db in a scratch dir and
 * a real listener on an ephemeral 127.0.0.1 port.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TeamDb } from "../../src/store/team-db.js";
import type { TeamMemoryStore } from "../../src/team-room/memory.js";
import { TursoRepository } from "../../src/store/turso-repository.js";
import { TeamRoomStore } from "../../src/team-room/store.js";
import { keyFromWhsec, signHookBody, verifyHookSignature } from "../../src/plugin/signature.js";
import {
  parseInstallations,
  parseMcpTokens,
  pluginEnvFromEnv,
  type PluginEnv,
} from "../../src/plugin/config.js";
import { digestDedupeKey, recordDigest } from "../../src/plugin/digest.js";
import {
  pluginReaderScope,
  PLUGIN_EXPERT_ID,
  issueRef,
  workspaceRef,
} from "../../src/plugin/scope.js";
import { MAX_PLUGIN_BODY_BYTES, startPluginListener } from "../../src/plugin/listener.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const INSTALLATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ISSUE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TASK_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const COMMENT_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SECRET = "whsec_" + "ab".repeat(32);
const MCP_TOKEN = "t".repeat(40);

const dirs: string[] = [];
const repos: TursoRepository[] = [];
const servers: Server[] = [];
afterEach(async () => {
  while (servers.length > 0)
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  while (repos.length > 0) await repos.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const NOW_MS = Date.parse("2026-12-30T12:00:00Z");
const nowSeconds = Math.floor(NOW_MS / 1000);

async function world(): Promise<{
  env: PluginEnv;
  db: TeamDb;
  memory: TeamMemoryStore;
  base: string;
}> {
  const root = mkdtempSync(path.join(tmpdir(), "moct-plugin-"));
  dirs.push(root);
  const dbPath = path.join(root, "fleet.db");
  const repo = await TursoRepository.open(root, dbPath);
  repos.push(repo);
  const team = new TeamRoomStore(repo.teamDb(), dbPath, null, () => new Date(NOW_MS));
  const env: PluginEnv = {
    port: 0,
    installations: parseInstallations(
      JSON.stringify({ [INSTALLATION]: { workspaceId: WS, secret: SECRET } }),
    ),
    mcpTokens: parseMcpTokens(JSON.stringify({ [MCP_TOKEN]: WS })),
  };
  const server = await startPluginListener({
    env,
    db: repo.teamDb(),
    memory: team.memory,
    now: () => new Date(NOW_MS),
  });
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { env, db: repo.teamDb(), memory: team.memory, base: `http://127.0.0.1:${port}` };
}

function signedHeaders(
  rawBody: string,
  installation = INSTALLATION,
  ts = String(nowSeconds),
): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-multica-timestamp": ts,
    "x-multica-signature": signHookBody(keyFromWhsec(SECRET), ts, Buffer.from(rawBody)),
    "x-multica-plugin-installation": installation,
  };
}

// Real bus payload for comment.created: handler/comment.go createdPayload, where
// input.comment is a CommentResponse. The digest reads comment.id and the length
// of comment.content; most other fields are carried along as Multica sends them.
function commentCreatedInput(
  content = "hello world",
  commentOverrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    comment: {
      id: COMMENT_ID,
      issue_id: ISSUE,
      author_type: "agent",
      author_id: TASK_ID,
      content,
      type: "comment",
      parent_id: null,
      created_at: "2026-12-30T11:59:00Z",
      updated_at: "2026-12-30T11:59:00Z",
      revision: 1,
      issue_revision: 1,
      resolved_at: null,
      resolved_by_type: null,
      resolved_by_id: null,
      pinned_at: null,
      pinned_by_type: null,
      pinned_by_id: null,
      reactions: [],
      attachments: [],
      ...commentOverrides,
    },
    issue_title: "M-1229: com.moct.memory-insights plugin listener and digest",
    issue_assignee_type: "agent",
    issue_assignee_id: TASK_ID,
    issue_status: "in_progress",
    issue_revision: 1,
    issue_updated_at: "2026-12-30T11:59:00Z",
    issue_last_activity_at: "2026-12-30T11:59:00Z",
  };
}

// Real bus payload for issue.status_changed: handler/issue.go updatedPayload,
// where input.issue is the full IssueResponse and prev_status is the old one.
function issueStatusChangedInput(
  options: {
    status?: string;
    prevStatus?: string;
    description?: string;
    prevDescription?: string;
  } = {},
): Record<string, unknown> {
  const description = options.description ?? "Issue body";
  return {
    issue: {
      id: ISSUE,
      workspace_id: WS,
      number: 1229,
      identifier: "M-1229",
      title: "M-1229: com.moct.memory-insights plugin listener and digest",
      description,
      status: options.status ?? "in_review",
      status_category: "in_review",
      status_name: "",
      priority: "urgent",
      assignee_type: "agent",
      assignee_id: TASK_ID,
      creator_type: "agent",
      creator_id: TASK_ID,
      requester_id: null,
      parent_issue_id: null,
      blocked_by: [],
      blocked_count: 0,
      duplicate_of: null,
      project_id: null,
      position: 0,
      stage: null,
      start_date: null,
      due_date: null,
      created_at: "2026-12-27T07:01:28Z",
      updated_at: "2026-12-30T12:00:00Z",
      revision: 2,
      description_revision: 0,
      last_activity_at: "2026-12-30T12:00:00Z",
      metadata: {},
      properties: {},
    },
    assignee_changed: false,
    status_changed: true,
    priority_changed: false,
    project_changed: false,
    start_date_changed: false,
    due_date_changed: false,
    description_changed: false,
    title_changed: false,
    parent_changed: false,
    stage_changed: false,
    prev_project_id: null,
    prev_parent_issue_id: null,
    prev_stage: null,
    prev_title: "M-1229: com.moct.memory-insights plugin listener and digest",
    prev_assignee_type: "agent",
    prev_assignee_id: TASK_ID,
    prev_status: options.prevStatus ?? "in_progress",
    prev_priority: "urgent",
    prev_start_date: null,
    prev_due_date: null,
    prev_description: options.prevDescription ?? description,
    creator_type: "agent",
    creator_id: TASK_ID,
    duplicate_of_issue_id: null,
    prev_duplicate_of_issue_id: null,
    blockers_changed: false,
  };
}

function digestBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    invocation_id: randomUUID(),
    attempt: 1,
    occurred_at: new Date(NOW_MS).toISOString(),
    hook_key: "context_digest_on_comment",
    trigger: "event",
    event_type: "comment.created",
    workspace_id: WS,
    installation_id: INSTALLATION,
    issue_id: ISSUE,
    actor: { type: "plugin", id: INSTALLATION },
    input: commentCreatedInput(),
    ...overrides,
  });
}

describe("signature", () => {
  const key = keyFromWhsec(SECRET);
  it("accepts a correctly signed body within tolerance", () => {
    const body = Buffer.from('{"a":1}');
    const sig = signHookBody(key, String(nowSeconds), body);
    expect(
      verifyHookSignature({
        key,
        timestamp: String(nowSeconds),
        signature: sig,
        rawBody: body,
        nowSeconds,
      }),
    ).toEqual({ ok: true });
  });
  it("rejects stale timestamps, tampered bodies and missing headers", () => {
    const body = Buffer.from("{}");
    const sig = signHookBody(key, String(nowSeconds - 301), body);
    expect(
      verifyHookSignature({
        key,
        timestamp: String(nowSeconds - 301),
        signature: sig,
        rawBody: body,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: "stale_timestamp" });
    const good = signHookBody(key, String(nowSeconds), body);
    expect(
      verifyHookSignature({
        key,
        timestamp: String(nowSeconds),
        signature: good,
        rawBody: Buffer.from("{ }"),
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: "bad_signature" });
    expect(
      verifyHookSignature({
        key,
        timestamp: undefined,
        signature: good,
        rawBody: body,
        nowSeconds,
      }),
    ).toEqual({ ok: false, reason: "missing_headers" });
  });
  it("refuses short or malformed secrets", () => {
    expect(() => keyFromWhsec("whsec_abcd")).toThrow();
    expect(() => keyFromWhsec("nope")).toThrow();
  });
});

describe("config", () => {
  it("stays off unless both the port and the installation registry are set", () => {
    expect(pluginEnvFromEnv({})).toBeUndefined();
    expect(pluginEnvFromEnv({ MOCT_PLUGIN_PORT: "8120" })).toBeUndefined();
    expect(pluginEnvFromEnv({ MOCT_PLUGIN_INSTALLATIONS: "{}" })).toBeUndefined();
  });
  it("fails closed on malformed registries", () => {
    expect(() =>
      parseInstallations(JSON.stringify({ "not-a-uuid": { workspaceId: WS, secret: SECRET } })),
    ).toThrow();
    expect(() => parseMcpTokens(JSON.stringify({ short: WS }))).toThrow();
  });
});

describe("scope", () => {
  it("builds the plugin principal with ref prefixes and no 'all'", () => {
    const scope = pluginReaderScope(WS, ISSUE);
    expect(scope).toEqual({
      workspaceId: workspaceRef(WS),
      expertId: PLUGIN_EXPERT_ID,
      channels: [],
      tasks: [issueRef(ISSUE)],
    });
    expect(scope).not.toHaveProperty("all");
  });
});

describe("digest", () => {
  it("dedupes retries of the same input and refuses a reused invocation_id", async () => {
    const { db } = await world();
    const first = {
      invocation_id: randomUUID(),
      event_type: "comment.created",
      workspace_id: WS,
      installation_id: INSTALLATION,
      issue_id: ISSUE,
      input: commentCreatedInput("hello"),
    };
    expect((await recordDigest(db, first, WS, "2026-12-30T12:00:00Z")).status).toBe("recorded");
    // Retry: new invocation id, same content -> duplicate, not a second row.
    const retry = { ...first, invocation_id: randomUUID() };
    expect((await recordDigest(db, retry, WS, "2026-12-30T12:00:01Z")).status).toBe("duplicate");
    const rows = await db.all(
      "SELECT COUNT(*) AS n FROM plugin_timeline WHERE workspace_id = ?",
      WS.toLowerCase(),
    );
    expect(Number(rows[0]!["n"])).toBe(1);
    // Same invocation id, different content -> refused.
    const reused = { ...first, input: commentCreatedInput("hello!") };
    expect((await recordDigest(db, reused, WS, "2026-12-30T12:00:02Z")).status).toBe(
      "invocation_reused",
    );
  });
  it("records the real Multica comment.created payload, keeping only id and content length", async () => {
    const { db } = await world();
    const body = {
      invocation_id: randomUUID(),
      event_type: "comment.created",
      workspace_id: WS,
      installation_id: INSTALLATION,
      issue_id: ISSUE,
      input: commentCreatedInput("héllo 🌍"),
    };
    expect((await recordDigest(db, body, WS, "2026-12-30T12:00:00Z")).status).toBe("recorded");
    const row = await db.get(
      "SELECT event_type, ref_id, length FROM plugin_timeline WHERE workspace_id = ?",
      WS.toLowerCase(),
    );
    expect(row).toMatchObject({ event_type: "comment.created", ref_id: COMMENT_ID, length: 7 });
  });
  it("records the real Multica issue.status_changed payload", async () => {
    const { db } = await world();
    const body = {
      invocation_id: randomUUID(),
      event_type: "issue.status_changed",
      workspace_id: WS,
      installation_id: INSTALLATION,
      issue_id: ISSUE,
      input: issueStatusChangedInput(),
    };
    expect((await recordDigest(db, body, WS, "2026-12-30T12:00:00Z")).status).toBe("recorded");
    const row = await db.get(
      "SELECT event_type, ref_id, length FROM plugin_timeline WHERE workspace_id = ?",
      WS.toLowerCase(),
    );
    expect(row).toMatchObject({
      event_type: "issue.status_changed",
      ref_id: "in_review",
      length: null,
    });
  });
  it("rejects unknown events and malformed real payloads", async () => {
    const { db } = await world();
    const base = {
      invocation_id: randomUUID(),
      workspace_id: WS,
      installation_id: INSTALLATION,
      issue_id: ISSUE,
    };
    expect(
      await recordDigest(db, { ...base, event_type: "issue.created", input: {} }, WS, "t"),
    ).toMatchObject({ status: "invalid", code: "UNKNOWN_EVENT" });
    expect(
      await recordDigest(
        db,
        { ...base, event_type: "task.started", input: { task_id: "nope" } },
        WS,
        "t",
      ),
    ).toMatchObject({ status: "invalid", code: "BAD_INPUT" });
    expect(
      await recordDigest(db, { ...base, event_type: "comment.created", input: {} }, WS, "t"),
    ).toMatchObject({ status: "invalid", code: "BAD_INPUT" });
    expect(
      await recordDigest(
        db,
        { ...base, event_type: "comment.created", input: { comment: { id: COMMENT_ID } } },
        WS,
        "t",
      ),
    ).toMatchObject({ status: "invalid", code: "BAD_INPUT" });
    expect(
      await recordDigest(
        db,
        { ...base, event_type: "issue.status_changed", input: { prev_status: "todo" } },
        WS,
        "t",
      ),
    ).toMatchObject({ status: "invalid", code: "BAD_INPUT" });
  });
  it("hashes the input, not the delivery id", () => {
    expect(digestDedupeKey(INSTALLATION, "task.started", { task_id: TASK_ID })).not.toBe(
      digestDedupeKey(INSTALLATION, "task.completed", { task_id: TASK_ID }),
    );
  });
});

describe("listener routes", () => {
  it("returns 404 for fleet and team paths", async () => {
    const { base } = await world();
    for (const p of ["/mcp", "/config", "/config/x", "/team/v1/memory/search", "/"]) {
      const res = await fetch(base + p, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status, p).toBe(404);
    }
  });
  it("rejects a hook with no installation header and a bad signature", async () => {
    const { base } = await world();
    const raw = digestBody();
    const noInstall = await fetch(base + "/plugin/hooks/digest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    });
    expect(noInstall.status).toBe(401);
    const badSig = { ...signedHeaders(raw), "x-multica-signature": "v1=" + "0".repeat(64) };
    const res = await fetch(base + "/plugin/hooks/digest", {
      method: "POST",
      headers: badSig,
      body: raw,
    });
    expect(res.status).toBe(401);
  });
  it("refuses a body whose workspace or installation does not match the binding", async () => {
    const { base } = await world();
    const raw = digestBody({ workspace_id: OTHER_WS });
    const res = await fetch(base + "/plugin/hooks/digest", {
      method: "POST",
      headers: signedHeaders(raw),
      body: raw,
    });
    expect(res.status).toBe(403);
  });
  it("accepts a signed digest once and reports the retry as duplicate", async () => {
    const { base } = await world();
    const raw = digestBody();
    const first = await fetch(base + "/plugin/hooks/digest", {
      method: "POST",
      headers: signedHeaders(raw),
      body: raw,
    });
    expect(first.status).toBe(200);
    const retryRaw = digestBody({ invocation_id: randomUUID() });
    const retry = await fetch(base + "/plugin/hooks/digest", {
      method: "POST",
      headers: signedHeaders(retryRaw),
      body: retryRaw,
    });
    expect(await retry.json()).toEqual({ status: "duplicate" });
  });
  it("accepts a full max-size issue.status_changed payload larger than the old 256 KiB cap", async () => {
    const { base } = await world();
    // Worst-case JSON escaping: 65536 code points escape to 6 bytes each, twice.
    const maxDescription = "\u0001".repeat(65536);
    const raw = digestBody({
      event_type: "issue.status_changed",
      input: issueStatusChangedInput({
        description: maxDescription,
        prevDescription: maxDescription,
      }),
    });
    expect(Buffer.byteLength(raw)).toBeGreaterThan(256 * 1024);
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(MAX_PLUGIN_BODY_BYTES);
    const res = await fetch(base + "/plugin/hooks/digest", {
      method: "POST",
      headers: signedHeaders(raw),
      body: raw,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "recorded" });
  });
  it("serves the panel only for the signed issue", async () => {
    const { base } = await world();
    const raw = JSON.stringify({
      version: 1,
      invocation_id: randomUUID(),
      hook_key: "task_insights_ui",
      trigger: "ui",
      workspace_id: WS,
      installation_id: INSTALLATION,
      issue_id: ISSUE,
      input: { issue_id: OTHER_WS },
    });
    const res = await fetch(base + "/plugin/hooks/task-insights", {
      method: "POST",
      headers: signedHeaders(raw),
      body: raw,
    });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      memory: unknown[];
      runs: unknown[];
      timeline: unknown[];
    };
    expect(payload).toEqual({ memory: [], runs: [], timeline: [] });
  });
  it("authenticates MCP by the raw credential and refuses unknown ones", async () => {
    const { base } = await world();
    const unknown = await fetch(base + "/plugin/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "nope" },
      body: "{}",
    });
    expect(unknown.status).toBe(401);
    const get = await fetch(base + "/plugin/mcp", {
      method: "GET",
      headers: { authorization: MCP_TOKEN },
    });
    expect(get.status).toBe(405);
  });
});

async function callMemoryInjectTool(
  base: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const client = new Client({ name: "plugin-test", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(base + "/plugin/mcp"), {
    requestInit: { headers: { authorization: MCP_TOKEN } },
  });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: "memory_inject", arguments: args });
    const text = (result.content as { type: string; text?: string }[]).find(
      (c) => c.type === "text",
    )?.text;
    if (text === undefined) throw new Error("memory_inject returned no text content");
    return JSON.parse(text) as Record<string, unknown>;
  } finally {
    await client.close();
  }
}

describe("memory_inject", () => {
  it("hides another agent's linked expert memory from the plugin scoped to an issue", async () => {
    const { db, memory, base } = await world();
    const wsRef = workspaceRef(WS);
    const human = { kind: "human" as const, id: "human:owner" };
    const task = await memory.note({
      type: "task",
      title: "M-1229 task",
      body: "",
      attrs: { taskRef: "task:t1", state: "open" },
      home: { kind: "task", ref: "task:t1" },
      workspaceId: wsRef,
      actor: human,
    });
    const taskId = task.record!.id;
    const decision = await memory.note({
      type: "decision",
      title: "Ship the plugin scope filter",
      body: "Linked decisions stay visible to the plugin.",
      attrs: { decidedBy: "human", sourceRef: "thread:d1" },
      home: { kind: "task", ref: "task:t1" },
      workspaceId: wsRef,
      taskRef: "task:t1",
      actor: human,
    });
    const expertHabit = await memory.note({
      type: "how_to_work",
      title: "Alice private habit",
      body: "Only Alice should see this expert memory.",
      home: { kind: "expert", ref: "member:alice" },
      workspaceId: wsRef,
      actor: human,
    });
    // A linked expert record is the leak case: the task join sees it, but it
    // belongs to another agent's expert home and not to the plugin scope.
    await db.run(
      "INSERT INTO team_memory_links(from_id, to_id, kind) VALUES (?, ?, 'relates')",
      taskId,
      expertHabit.record!.id,
    );
    // The plugin looks up the task record by the issue ref it injects with.
    await db.run(
      "UPDATE team_memory_records SET unique_key = ? WHERE id = ?",
      issueRef(ISSUE),
      taskId,
    );

    // Other readers are unchanged: without a scope the task-linked read still loads it.
    const unscoped = await memory.inject({
      expertId: "member:bob",
      workspaceId: wsRef,
      taskRef: issueRef(ISSUE),
    });
    expect(unscoped.entries.map((e) => e.id)).toEqual(
      expect.arrayContaining([decision.record!.id, expertHabit.record!.id]),
    );

    const pluginScope = await memory.inject({
      expertId: PLUGIN_EXPERT_ID,
      workspaceId: wsRef,
      taskRef: issueRef(ISSUE),
      scope: pluginReaderScope(WS, ISSUE),
    });
    expect(pluginScope.entries.map((e) => e.id)).toContain(decision.record!.id);
    expect(pluginScope.entries.map((e) => e.id)).not.toContain(expertHabit.record!.id);

    const viaMcp = await callMemoryInjectTool(base, { issue_id: ISSUE });
    expect(viaMcp.ok).toBe(true);
    const entries = (viaMcp.entries as { id: string }[]).map((e) => e.id);
    expect(entries).toContain(decision.record!.id);
    expect(entries).not.toContain(expertHabit.record!.id);
  });
});
