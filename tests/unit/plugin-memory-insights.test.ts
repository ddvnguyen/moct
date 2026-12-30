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
import { parseInstallations, parseMcpTokens, pluginEnvFromEnv, type PluginEnv } from "../../src/plugin/config.js";
import { digestDedupeKey, recordDigest } from "../../src/plugin/digest.js";
import { pluginReaderScope, PLUGIN_EXPERT_ID, issueRef, workspaceRef } from "../../src/plugin/scope.js";
import { startPluginListener } from "../../src/plugin/listener.js";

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
  while (servers.length > 0) await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
  while (repos.length > 0) await repos.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const NOW_MS = Date.parse("2026-12-30T12:00:00Z");
const nowSeconds = Math.floor(NOW_MS / 1000);

async function world(): Promise<{ env: PluginEnv; db: TeamDb; memory: TeamMemoryStore; base: string }> {
  const root = mkdtempSync(path.join(tmpdir(), "moct-plugin-"));
  dirs.push(root);
  const dbPath = path.join(root, "fleet.db");
  const repo = await TursoRepository.open(root, dbPath);
  repos.push(repo);
  const team = new TeamRoomStore(repo.teamDb(), dbPath, null, () => new Date(NOW_MS));
  const env: PluginEnv = {
    port: 0,
    installations: parseInstallations(JSON.stringify({ [INSTALLATION]: { workspaceId: WS, secret: SECRET } })),
    mcpTokens: parseMcpTokens(JSON.stringify({ [MCP_TOKEN]: WS })),
  };
  const server = await startPluginListener({ env, db: repo.teamDb(), memory: team.memory, now: () => new Date(NOW_MS) });
  servers.push(server);
  const port = (server.address() as AddressInfo).port;
  return { env, db: repo.teamDb(), memory: team.memory, base: `http://127.0.0.1:${port}` };
}

function signedHeaders(rawBody: string, installation = INSTALLATION, ts = String(nowSeconds)): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-multica-timestamp": ts,
    "x-multica-signature": signHookBody(keyFromWhsec(SECRET), ts, Buffer.from(rawBody)),
    "x-multica-plugin-installation": installation,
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
    actor: { type: "member", id: "x" },
    input: { comment_id: COMMENT_ID, length: 42 },
    ...overrides,
  });
}

describe("signature", () => {
  const key = keyFromWhsec(SECRET);
  it("accepts a correctly signed body within tolerance", () => {
    const body = Buffer.from('{"a":1}');
    const sig = signHookBody(key, String(nowSeconds), body);
    expect(verifyHookSignature({ key, timestamp: String(nowSeconds), signature: sig, rawBody: body, nowSeconds })).toEqual({ ok: true });
  });
  it("rejects stale timestamps, tampered bodies and missing headers", () => {
    const body = Buffer.from("{}");
    const sig = signHookBody(key, String(nowSeconds - 301), body);
    expect(verifyHookSignature({ key, timestamp: String(nowSeconds - 301), signature: sig, rawBody: body, nowSeconds })).toEqual({ ok: false, reason: "stale_timestamp" });
    const good = signHookBody(key, String(nowSeconds), body);
    expect(verifyHookSignature({ key, timestamp: String(nowSeconds), signature: good, rawBody: Buffer.from("{ }"), nowSeconds })).toEqual({ ok: false, reason: "bad_signature" });
    expect(verifyHookSignature({ key, timestamp: undefined, signature: good, rawBody: body, nowSeconds })).toEqual({ ok: false, reason: "missing_headers" });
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
    expect(() => parseInstallations(JSON.stringify({ "not-a-uuid": { workspaceId: WS, secret: SECRET } }))).toThrow();
    expect(() => parseMcpTokens(JSON.stringify({ short: WS }))).toThrow();
  });
});

describe("scope", () => {
  it("builds the plugin principal with ref prefixes and no 'all'", () => {
    const scope = pluginReaderScope(WS, ISSUE);
    expect(scope).toEqual({ workspaceId: workspaceRef(WS), expertId: PLUGIN_EXPERT_ID, channels: [], tasks: [issueRef(ISSUE)] });
    expect(scope).not.toHaveProperty("all");
  });
});

describe("digest", () => {
  it("dedupes retries of the same input and refuses a reused invocation_id", async () => {
    const { db } = await world();
    const first = { invocation_id: randomUUID(), event_type: "comment.created", workspace_id: WS, installation_id: INSTALLATION, issue_id: ISSUE, input: { comment_id: COMMENT_ID, length: 5 } };
    expect((await recordDigest(db, first, WS, "2026-12-30T12:00:00Z")).status).toBe("recorded");
    // Retry: new invocation id, same content -> duplicate, not a second row.
    const retry = { ...first, invocation_id: randomUUID() };
    expect((await recordDigest(db, retry, WS, "2026-12-30T12:00:01Z")).status).toBe("duplicate");
    const rows = await db.all("SELECT COUNT(*) AS n FROM plugin_timeline WHERE workspace_id = ?", WS.toLowerCase());
    expect(Number(rows[0]!["n"])).toBe(1);
    // Same invocation id, different content -> refused.
    const reused = { ...first, input: { comment_id: COMMENT_ID, length: 6 } };
    expect((await recordDigest(db, reused, WS, "2026-12-30T12:00:02Z")).status).toBe("invocation_reused");
  });
  it("rejects unknown events and bad task inputs", async () => {
    const { db } = await world();
    const base = { invocation_id: randomUUID(), workspace_id: WS, installation_id: INSTALLATION, issue_id: ISSUE };
    expect(await recordDigest(db, { ...base, event_type: "issue.created", input: {} }, WS, "t")).toMatchObject({ status: "invalid", code: "UNKNOWN_EVENT" });
    expect(await recordDigest(db, { ...base, event_type: "task.started", input: { task_id: "nope" } }, WS, "t")).toMatchObject({ status: "invalid", code: "BAD_INPUT" });
  });
  it("hashes the input, not the delivery id", () => {
    expect(digestDedupeKey(INSTALLATION, "task.started", { task_id: TASK_ID })).not.toBe(digestDedupeKey(INSTALLATION, "task.completed", { task_id: TASK_ID }));
  });
});

describe("listener routes", () => {
  it("returns 404 for fleet and team paths", async () => {
    const { base } = await world();
    for (const p of ["/mcp", "/config", "/config/x", "/team/v1/memory/search", "/"]) {
      const res = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status, p).toBe(404);
    }
  });
  it("rejects a hook with no installation header and a bad signature", async () => {
    const { base } = await world();
    const raw = digestBody();
    const noInstall = await fetch(base + "/plugin/hooks/digest", { method: "POST", headers: { "content-type": "application/json" }, body: raw });
    expect(noInstall.status).toBe(401);
    const badSig = { ...signedHeaders(raw), "x-multica-signature": "v1=" + "0".repeat(64) };
    const res = await fetch(base + "/plugin/hooks/digest", { method: "POST", headers: badSig, body: raw });
    expect(res.status).toBe(401);
  });
  it("refuses a body whose workspace or installation does not match the binding", async () => {
    const { base } = await world();
    const raw = digestBody({ workspace_id: OTHER_WS });
    const res = await fetch(base + "/plugin/hooks/digest", { method: "POST", headers: signedHeaders(raw), body: raw });
    expect(res.status).toBe(403);
  });
  it("accepts a signed digest once and reports the retry as duplicate", async () => {
    const { base } = await world();
    const raw = digestBody();
    const first = await fetch(base + "/plugin/hooks/digest", { method: "POST", headers: signedHeaders(raw), body: raw });
    expect(first.status).toBe(200);
    const retryRaw = digestBody({ invocation_id: randomUUID() });
    const retry = await fetch(base + "/plugin/hooks/digest", { method: "POST", headers: signedHeaders(retryRaw), body: retryRaw });
    expect(await retry.json()).toEqual({ status: "duplicate" });
  });
  it("serves the panel only for the signed issue", async () => {
    const { base } = await world();
    const raw = JSON.stringify({ version: 1, invocation_id: randomUUID(), hook_key: "task_insights_ui", trigger: "ui", workspace_id: WS, installation_id: INSTALLATION, issue_id: ISSUE, input: { issue_id: OTHER_WS } });
    const res = await fetch(base + "/plugin/hooks/task-insights", { method: "POST", headers: signedHeaders(raw), body: raw });
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { memory: unknown[]; runs: unknown[]; timeline: unknown[] };
    expect(payload).toEqual({ memory: [], runs: [], timeline: [] });
  });
  it("authenticates MCP by the raw credential and refuses unknown ones", async () => {
    const { base } = await world();
    const unknown = await fetch(base + "/plugin/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: "nope" }, body: "{}" });
    expect(unknown.status).toBe(401);
    const get = await fetch(base + "/plugin/mcp", { method: "GET", headers: { authorization: MCP_TOKEN } });
    expect(get.status).toBe(405);
  });
});

