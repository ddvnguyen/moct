/**
 * Team memory (schema v8, design v5). Real fleet.db files in a scratch dir and a
 * fake clock; the HTTP cases run the real server through the shared harness.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TursoRepository } from "../../src/store/turso-repository.js";
import { TeamRoomStore } from "../../src/team-room/store.js";
import {
  MEMORY_EXPIRY_MS,
  MEMORY_INJECT_LAYER_CAP_TOKENS,
  MemoryError,
  type MemoryActor,
  type MemoryRecord,
  type MemoryVersion,
  type NoteInput,
} from "../../src/team-room/memory.js";
import { startHarness } from "./http-harness.js";
import { parseTeamTokens } from "../../src/surfaces/http/team-auth.js";

const dirs: string[] = [];
const repos: TursoRepository[] = [];
afterEach(async () => {
  while (repos.length > 0) await repos.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const HUMAN: MemoryActor = { kind: "human", id: "human:owner" };
const LEAD: MemoryActor = { kind: "member", id: "member:lead" };
const ARCH: MemoryActor = { kind: "member", id: "member:architect" };
const ALICE: MemoryActor = { kind: "member", id: "member:alice" };
const BOB: MemoryActor = { kind: "member", id: "member:bob" };
const WS = "ws-1";
const CH = "channel:c1";
const CH2 = "channel:c2";
const TASK = "task:t1";

interface World {
  root: string;
  repo: TursoRepository;
  memory: TeamMemoryStore;
  clock: { t: number };
}

async function makeWorld(): Promise<World> {
  const root = mkdtempSync(path.join(tmpdir(), "moct-memory-"));
  dirs.push(root);
  const dbPath = path.join(root, "fleet.db");
  const repo = await TursoRepository.open(root, dbPath);
  repos.push(repo);
  const clock = { t: Date.parse("2026-10-01T00:00:00Z") };
  const team = new TeamRoomStore(repo.teamDb(), dbPath, null, () => new Date(clock.t));
  await team.memory.updateSettings({ orchestrators: [LEAD.id, ARCH.id], actor: HUMAN });
  return { root, repo, memory: team.memory, clock };
}

/**
 * A real v8 fleet.db: the v8 memory DDL extracted from main
 * (tests/fixtures/v8-team-memory.sql), with one legacy null-workspace expert
 * row, its tag and its version row. Opening it must run the v9 rebuild (which
 * drops the old table CHECK), keep the legacy row, and let a stamped write
 * land afterwards. Written with node:sqlite so the file is a genuine v8
 * file, not a simulation; the Turso connection only opens it. Reopen is not
 * asserted here: this Turso version drops uncheckpointed WAL rows on close,
 * which would make a close/reopen round-trip lose the seed.
 */
async function makeV8World(): Promise<World> {
  const root = mkdtempSync(path.join(tmpdir(), "moct-memory-v8-"));
  dirs.push(root);
  const dbPath = path.join(root, "fleet.db");
  const sql = readFileSync(new URL("../fixtures/v8-team-memory.sql", import.meta.url), "utf8");
  const seed = new DatabaseSync(dbPath);
  for (const stmt of sql
    .split(/\n\s*\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0))
    seed.exec(stmt);
  seed
    .prepare(`INSERT INTO team_memory_records(id, workspace_id, type, title, body, attrs, home_kind, home_ref, priority, pinned,
       status, flag, supersedes, superseded_by, conflicts_with, task_ref, unique_key, author_kind, author_id,
       created_at, updated_at, last_used_at, use_count, version)
     VALUES ('mem_v8legacy', NULL, 'how_to_work', 'v8 habit', 'v8 habit — body', NULL, 'expert', 'member:alice',
       60, 0, 'active', NULL, NULL, NULL, '[]', NULL, NULL, 'member', 'member:alice',
       '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', NULL, 0, 1)`)
    .run();
  seed
    .prepare(
      "INSERT INTO team_memory_tags(record_id, kind, ref) VALUES ('mem_v8legacy', 'expert', 'member:alice')",
    )
    .run();
  seed
    .prepare(`INSERT INTO team_memory_versions(memory_id, version, action, workspace_id, type, home_kind, home_ref, tags_json,
       title, body, attrs, priority, pinned, status, actor_kind, actor_id, reason, at)
     VALUES ('mem_v8legacy', 1, 'create', NULL, 'how_to_work', 'expert', 'member:alice', '[]',
       'v8 habit', 'v8 habit — body', NULL, 60, 0, 'active', 'member', 'member:alice', '', '2026-10-01T00:00:00.000Z')`)
    .run();
  seed.close();
  // Opening with the PR head must rebuild the records table (dropping the old
  // CHECK), backfill both owners, and leave tags, links and versions intact.
  const repo = await TursoRepository.open(root, dbPath);
  repos.push(repo);
  const clock = { t: Date.parse("2026-10-01T00:00:00.000Z") };
  const team = new TeamRoomStore(repo.teamDb(), dbPath, null, () => new Date(clock.t));
  await team.memory.updateSettings({ orchestrators: [LEAD.id, ARCH.id], actor: HUMAN });
  return { root, repo, memory: team.memory, clock };
}

async function refusal(promise: Promise<unknown>): Promise<MemoryError> {
  try {
    await promise;
  } catch (exc) {
    if (exc instanceof MemoryError) return exc;
    throw exc;
  }
  throw new Error("expected a MemoryError");
}

type Input = Record<string, unknown>;
type Home = { kind: string; ref: string };
const homes = {
  team: { kind: "team", ref: WS },
  channel: { kind: "channel", ref: CH },
  task: { kind: "task", ref: TASK },
};
const rule = (title: string, home: Home = homes.channel, extra: Input = {}): Input => ({
  type: "rule",
  title,
  body: `${title} — body`,
  attrs: { level: "must" },
  home,
  workspaceId: WS,
  ...extra,
});
const convention = (title: string, home: Home = homes.channel, extra: Input = {}): Input => ({
  type: "convention",
  title,
  body: `${title} — body`,
  home,
  workspaceId: WS,
  ...extra,
});
const decision = (title: string, home: Home = homes.task, extra: Input = {}): Input => ({
  type: "decision",
  title,
  body: `${title} — body`,
  attrs: { decidedBy: "human", sourceRef: "thread:d1" },
  home,
  workspaceId: WS,
  taskRef: TASK,
  ...extra,
});
const task = (state = "open", extra: Input = {}): Input => ({
  type: "task",
  title: "Team memory backend",
  body: "",
  attrs: { taskRef: TASK, state, owner: "member:alice" },
  home: homes.task,
  workspaceId: WS,
  ...extra,
});
const branch = (state = "open", extra: Input = {}): Input => ({
  type: "branch",
  title: "feat/team-memory-v8",
  attrs: { repo: "ddvnguyen/moct", branch: "feat/team-memory-v8", state },
  home: homes.channel,
  workspaceId: WS,
  taskRef: TASK,
  ...extra,
});
const howTo = (title: string, expert: MemoryActor): Input => ({
  type: "how_to_work",
  title,
  body: `${title} — body`,
  home: { kind: "expert", ref: expert.id },
  workspaceId: WS,
});

const note = (memory: TeamMemoryStore, input: Input, actor: MemoryActor) =>
  memory.note({ ...(input as unknown as NoteInput), actor });

async function write(
  memory: TeamMemoryStore,
  input: Input,
  actor: MemoryActor,
): Promise<MemoryRecord> {
  const result = await note(memory, input, actor);
  if (result.record === null)
    throw new Error(`held back by near matches: ${JSON.stringify(result.nearMatches)}`);
  return result.record;
}

const scope = (
  expert: MemoryActor,
  extra: { channels?: string[]; tasks?: string[]; all?: boolean } = {},
) => ({
  workspaceId: WS,
  expertId: expert.id,
  ...extra,
});

/** A body that puts one record near a third of the always-load cap. */
const big = (n: number) => `${n}`.padEnd(1999, "x");

describe("team memory — types, homes and validation", () => {
  it("refuses a type in a home it cannot live in, and bad attrs", async () => {
    const { memory } = await makeWorld();
    expect((await refusal(note(memory, rule("r", homes.task), HUMAN))).code).toBe(
      "SCOPE_FORBIDDEN",
    );
    expect(
      (await refusal(note(memory, convention("c", { kind: "team", ref: "ws-other" }), HUMAN))).code,
    ).toBe("SCOPE_FORBIDDEN");
    expect(
      (await refusal(note(memory, rule("r", homes.channel, { attrs: { level: "maybe" } }), HUMAN)))
        .code,
    ).toBe("INVALID_INPUT");
    expect(
      (
        await refusal(
          note(memory, decision("d", homes.task, { attrs: { decidedBy: "human" } }), HUMAN),
        )
      ).code,
    ).toBe("INVALID_INPUT");
    expect(
      (await refusal(note(memory, convention("c", homes.channel, { attrs: { extra: 1 } }), HUMAN)))
        .code,
    ).toBe("INVALID_INPUT");
    expect((await refusal(note(memory, convention("x".repeat(201)), HUMAN))).code).toBe(
      "CONTENT_TOO_LONG",
    );
  });

  it("refuses credentials in title, body or attrs and names only the rule", async () => {
    const { memory } = await makeWorld();
    const key = `sk-${"a1B2".repeat(8)}`;
    for (const input of [
      convention(`token ${key}`),
      convention("safe", homes.channel, { body: `use ${key}` }),
      decision("d", homes.task, { attrs: { decidedBy: key, sourceRef: "thread:d1" } }),
    ]) {
      const exc = await refusal(note(memory, input, HUMAN));
      expect(exc.code).toBe("SECRET_DETECTED");
      expect(exc.message).not.toContain(key);
    }
  });

  it("tags the task picture with the team, and branches with repo and branch", async () => {
    const { memory } = await makeWorld();
    const d = await write(memory, decision("use typed records"), HUMAN);
    expect(d.tags).toEqual(
      expect.arrayContaining([
        { kind: "task", ref: TASK },
        { kind: "team", ref: WS },
      ]),
    );
    const b = await write(memory, branch(), LEAD);
    expect(b.tags).toEqual(
      expect.arrayContaining([
        { kind: "channel", ref: CH },
        { kind: "team", ref: WS },
        { kind: "repo", ref: "ddvnguyen/moct" },
        { kind: "branch", ref: "ddvnguyen/moct#feat/team-memory-v8" },
      ]),
    );
    expect(b.uniqueKey).toBe("branch:ddvnguyen/moct#feat/team-memory-v8");
    const how = await write(memory, howTo("I review diffs before tests", ALICE), ALICE);
    expect(how.workspaceId).toBe(WS);
  });
});

describe("team memory — visibility", () => {
  it("shows a worker its team, its channels, the task picture and its own expert notes, nothing else", async () => {
    const { memory } = await makeWorld();
    const teamConv = await write(memory, convention("team naming", homes.team), HUMAN);
    const ch1 = await write(memory, convention("frontend style guide"), HUMAN);
    const ch2 = await write(
      memory,
      convention("backend logging format", { kind: "channel", ref: CH2 }),
      HUMAN,
    );
    const d = await write(memory, decision("task decision"), HUMAN);
    const mine = await write(memory, howTo("alice habit", ALICE), HUMAN);
    const bobs = await write(memory, howTo("bob habit", BOB), HUMAN);
    const other = await write(
      memory,
      convention("other ws", { kind: "team", ref: "ws-2" }, { workspaceId: "ws-2" }),
      HUMAN,
    );

    const ids = async (s: ReturnType<typeof scope>) =>
      (await memory.search({ scope: s, limit: 20 })).results.map((r) => r.id).sort();
    // No channel or task: team, the task picture (team-tagged) and own expert notes.
    expect(await ids(scope(ALICE))).toEqual([teamConv.id, d.id, mine.id].sort());
    expect(await ids(scope(ALICE, { channels: [CH] }))).toEqual(
      [teamConv.id, ch1.id, d.id, mine.id].sort(),
    );
    // Orchestrator scope: everything in the Workspace and every how_to_work, never another Workspace.
    const all = await ids(scope(LEAD, { all: true }));
    expect(all).toEqual([teamConv.id, ch1.id, ch2.id, d.id, mine.id, bobs.id].sort());
    expect(all).not.toContain(other.id);
  });

  it("get answers invisible, unknown and purged ids as missing, and counts as a citation", async () => {
    const { memory } = await makeWorld();
    const hidden = await write(
      memory,
      convention("alpha secret plan", { kind: "channel", ref: CH2 }),
      HUMAN,
    );
    const seen = await write(memory, convention("visible guideline"), HUMAN);
    const gone = await write(memory, convention("purgeable entry"), HUMAN);
    await memory.purge(gone.id, { actor: HUMAN });
    const got = await memory.getMany(
      [hidden.id, seen.id, gone.id, "mem_nope"],
      scope(ALICE, { channels: [CH] }),
    );
    expect(got.records.map((r) => r.id)).toEqual([seen.id]);
    expect(got.missing.sort()).toEqual([hidden.id, gone.id, "mem_nope"].sort());
    expect((await memory.get(seen.id))?.useCount).toBe(1);
    // search is not a citation
    await memory.search({ scope: scope(ALICE, { channels: [CH] }) });
    expect((await memory.get(seen.id))?.useCount).toBe(1);
    // read-only lookupMany returns the same records, links and missing set without citing
    const looked = await memory.lookupMany(
      [hidden.id, seen.id, gone.id, "mem_nope"],
      scope(ALICE, { channels: [CH] }),
    );
    expect(looked.records.map((r) => r.id)).toEqual([seen.id]);
    expect(looked.missing.sort()).toEqual([hidden.id, gone.id, "mem_nope"].sort());
    expect((await memory.get(seen.id))?.useCount).toBe(1);
    expect((await memory.get(seen.id))?.lastUsedAt).not.toBeNull();
    const fresh = await write(memory, convention("never cited guideline"), HUMAN);
    const freshLook = await memory.lookupMany([fresh.id], scope(ALICE, { channels: [CH] }));
    expect(freshLook.records.map((r) => r.id)).toEqual([fresh.id]);
    expect((await memory.get(fresh.id))?.useCount).toBe(0);
    expect((await memory.get(fresh.id))?.lastUsedAt).toBeNull();
  });

  it("finds records by every keyword, case-insensitive, and pages with a cursor", async () => {
    const { memory } = await makeWorld();
    await write(memory, convention("Deploy with copy install", homes.team), HUMAN);
    await write(memory, convention("Release cadence weekly", homes.team), HUMAN);
    const hit = await memory.search({ scope: scope(ALICE), q: "COPY deploy" });
    expect(hit.results.map((r) => r.title)).toEqual(["Deploy with copy install"]);
    const page = await memory.search({ scope: scope(ALICE), limit: 1 });
    expect(page.total).toBe(2);
    expect(page.nextCursor).toBe("1");
    expect(
      (await memory.search({ scope: scope(ALICE), limit: 1, cursor: page.nextCursor })).nextCursor,
    ).toBeNull();
  });
});
describe("team memory — workspace containment (M-546)", () => {
  interface ScopeWs {
    workspaceId: string;
    expertId: string;
    channels?: string[];
    tasks?: string[];
    all?: boolean;
  }
  const scopeWs = (
    workspaceId: string,
    expert: MemoryActor,
    extra: { channels?: string[]; tasks?: string[]; all?: boolean } = {},
  ): ScopeWs => ({
    workspaceId,
    expertId: expert.id,
    ...extra,
  });
  const other = (title: string): Input => ({ ...howTo(title, ALICE), workspaceId: "ws-2" });

  it("stamps the workspace on expert-home writes", async () => {
    const { memory } = await makeWorld();
    expect((await write(memory, howTo("alice habit", ALICE), HUMAN)).workspaceId).toBe(WS);
  });

  it("keeps one expert's stamped memory out of another workspace", async () => {
    const { memory } = await makeWorld();
    const mine = await write(memory, howTo("alice habit", ALICE), HUMAN);
    const theirs = await write(memory, other("alice other habit"), HUMAN);

    const ids = async (s: ScopeWs) =>
      (await memory.search({ scope: s, limit: 20 })).results.map((r) => r.id).sort();
    expect(await ids(scopeWs(WS, ALICE))).toEqual([mine.id]);
    expect(await ids(scopeWs("ws-2", ALICE))).toEqual([theirs.id]);
    expect(await ids(scopeWs(WS, BOB))).toEqual([]);
    // Orchestrator scope stays inside its own workspace.
    expect(await ids(scopeWs(WS, LEAD, { all: true }))).toEqual([mine.id]);
    expect(await ids(scopeWs("ws-2", LEAD, { all: true }))).toEqual([theirs.id]);

    // getMany answers a foreign-workspace id as missing, never as a record.
    const cross = await memory.getMany([mine.id], scopeWs("ws-2", ALICE));
    expect(cross.records).toEqual([]);
    expect(cross.missing).toEqual([mine.id]);

    // inject loads the expert bucket of this workspace only.
    const here = await memory.inject({ expertId: ALICE.id, workspaceId: WS });
    const there = await memory.inject({ expertId: ALICE.id, workspaceId: "ws-2" });
    expect(here.entries.map((e) => e.id)).toEqual([mine.id]);
    expect(there.entries.map((e) => e.id)).toEqual([theirs.id]);

    // A scoped versions check sees the home workspace and nothing else.
    expect(await memory.visible(mine.id, scopeWs(WS, ALICE))).toBe(true);
    expect(await memory.visible(mine.id, scopeWs("ws-2", ALICE))).toBe(false);
    expect(await memory.visible(mine.id, scopeWs(WS, BOB))).toBe(false);
  });

  it("confines legacy null-workspace rows to their owning expert", async () => {
    const { memory, repo } = await makeWorld();
    const db = repo.teamDb();
    const at = "2026-10-01T00:00:00.000Z";
    await db.run(
      `INSERT INTO team_memory_records(id, workspace_id, owner_workspace_id, type, title, body, attrs, home_kind, home_ref, priority, pinned,
         status, flag, supersedes, superseded_by, conflicts_with, task_ref, unique_key, author_kind, author_id,
         created_at, updated_at, last_used_at, use_count, version)
       VALUES (?, NULL, ?, 'how_to_work', ?, ?, NULL, 'expert', ?, 60, 0, 'active', NULL, NULL, NULL, '[]', NULL, NULL,
         'member', ?, ?, ?, NULL, 0, 1)`,
      "mem_legacy",
      ALICE.id,
      "legacy habit",
      "legacy habit — body",
      ALICE.id,
      ALICE.id,
      at,
      at,
    );
    await db.run(
      "INSERT INTO team_memory_tags(record_id, kind, ref) VALUES (?, 'expert', ?)",
      "mem_legacy",
      ALICE.id,
    );

    const ids = async (s: ScopeWs) =>
      (await memory.search({ scope: s, limit: 20 })).results.map((r) => r.id);
    // The owning expert still sees its legacy row, in any workspace; nobody else does.
    expect(await ids(scopeWs(WS, ALICE))).toEqual(["mem_legacy"]);
    expect(await ids(scopeWs("ws-2", ALICE))).toEqual(["mem_legacy"]);
    expect(await ids(scopeWs(WS, BOB))).toEqual([]);
    // Even the orchestrator scope no longer leaks it across experts.
    expect(await ids(scopeWs(WS, LEAD, { all: true }))).toEqual([]);
    expect(await memory.visible("mem_legacy", scopeWs(WS, BOB))).toBe(false);
  });

  it("migrates a v8 database to v9: legacy row survives, stamped writes land", async () => {
    const { memory, repo } = await makeV8World();
    const ids = async (s: ScopeWs) =>
      (await memory.search({ scope: s, limit: 20 })).results.map((r) => r.id);
    // The legacy row survives with its tag and version intact.
    expect(await ids(scopeWs(WS, ALICE))).toEqual(["mem_v8legacy"]);
    expect(await ids(scopeWs("ws-2", ALICE))).toEqual(["mem_v8legacy"]);
    expect(await ids(scopeWs(WS, BOB))).toEqual([]);
    expect((await memory.versions("mem_v8legacy")).map((v) => v.action)).toEqual(["create"]);
    // A stamped write lands on the rebuilt table (the old CHECK is gone).
    const stamped = await write(memory, howTo("stamped after migrate", ALICE), HUMAN);
    expect(stamped.workspaceId).toBe(WS);
    expect(await ids(scopeWs(WS, ALICE))).toEqual(["mem_v8legacy", stamped.id].sort());
    expect(await ids(scopeWs("ws-2", ALICE))).toEqual(["mem_v8legacy"]);
    // The rebuilt table carries no old CHECK and the owner backfill stuck.
    const rebuilt = (await repo
      .teamDb()
      .get(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_memory_records'",
      )) as Record<string, unknown>;
    expect(String(rebuilt["sql"])).not.toContain("workspace_id IS NULL");
    expect(String(rebuilt["sql"])).toContain("owner_workspace_id");
    const rebuiltVersions = (await repo
      .teamDb()
      .get(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_memory_versions'",
      )) as Record<string, unknown>;
    expect(String(rebuiltVersions["sql"])).toContain("'conflicts'");
    expect((await memory.get("mem_v8legacy"))?.ownerWorkspaceId).toBe(ALICE.id);
  });

  it("dedupes near matches inside one workspace, not across them", async () => {
    const { memory } = await makeWorld();
    await write(memory, howTo("alice habit", ALICE), HUMAN);
    const again = await note(memory, other("alice habit"), HUMAN);
    expect(again.record?.workspaceId).toBe("ws-2");
  });

  it("scopes the expert always-load budget to the requesting workspace", async () => {
    const { memory } = await makeWorld();
    const mine = await write(memory, howTo("squash before merging", ALICE), HUMAN);
    await memory.patch(mine.id, { baseVersion: 1, actor: HUMAN, pinned: true });
    const usage = await memory.usage(WS);
    expect(usage.homes.find((h) => h.home.kind === "expert")?.largest.map((c) => c.id)).toEqual([
      mine.id,
    ]);
    expect(await memory.usage("ws-other")).toEqual(
      expect.objectContaining({ workspaceId: "ws-other", homes: [] }),
    );
  });
});

describe("team memory — roles", () => {
  it("keeps task and branch records with orchestrators", async () => {
    const { memory } = await makeWorld();
    expect((await refusal(note(memory, task(), ALICE))).code).toBe("SCOPE_FORBIDDEN");
    expect((await refusal(note(memory, branch(), ALICE))).code).toBe("SCOPE_FORBIDDEN");
    const t = await write(memory, task(), LEAD);
    expect(t.status).toBe("active");
    expect(
      (await refusal(memory.patch(t.id, { baseVersion: 1, actor: ALICE, body: "x" }))).code,
    ).toBe("SCOPE_FORBIDDEN");
  });

  it("lets a worker change only its own records, and never pins, priority or widen", async () => {
    const { memory } = await makeWorld();
    const conv = await write(memory, convention("alice convention"), ALICE);
    expect(
      (await refusal(memory.patch(conv.id, { baseVersion: 1, actor: BOB, body: "bob was here" })))
        .code,
    ).toBe("NOT_OWNER");
    expect((await refusal(memory.retract(conv.id, { baseVersion: 1, actor: BOB }))).code).toBe(
      "NOT_OWNER",
    );
    expect(
      (await refusal(memory.patch(conv.id, { baseVersion: 1, actor: ALICE, pinned: true }))).code,
    ).toBe("PIN_FORBIDDEN");
    expect(
      (await refusal(memory.patch(conv.id, { baseVersion: 1, actor: ALICE, priority: 90 }))).code,
    ).toBe("ORCHESTRATOR_ONLY");
    expect(
      (await refusal(memory.widen(conv.id, { to: homes.team, baseVersion: 1, actor: ALICE }))).code,
    ).toBe("ORCHESTRATOR_ONLY");
    expect((await refusal(note(memory, howTo("bob habit", BOB), ALICE))).code).toBe(
      "SCOPE_FORBIDDEN",
    );
    const edited = await memory.patch(conv.id, {
      baseVersion: 1,
      actor: ALICE,
      body: "alice convention, revised",
    });
    expect(edited.version).toBe(2);
    expect(
      (await refusal(memory.patch(conv.id, { baseVersion: 1, actor: ALICE, body: "stale" }))).code,
    ).toBe("VERSION_STALE");
    // Orchestrators change anyone's records.
    expect(
      (await memory.patch(conv.id, { baseVersion: 2, actor: LEAD, pinned: true })).pinned,
    ).toBe(true);
  });

  it("reserves restore, purge and settings for the human", async () => {
    const { memory } = await makeWorld();
    const conv = await write(memory, convention("lead convention"), LEAD);
    expect((await refusal(memory.purge(conv.id, { actor: LEAD }))).code).toBe("HUMAN_ONLY");
    expect(
      (await refusal(memory.restore(conv.id, { version: 1, baseVersion: 1, actor: LEAD }))).code,
    ).toBe("HUMAN_ONLY");
    expect(
      (await refusal(memory.updateSettings({ expertApproval: "off", actor: LEAD }))).code,
    ).toBe("HUMAN_ONLY");
    expect(
      (await refusal(memory.updateSettings({ injectLayerTokens: 5000, actor: HUMAN }))).code,
    ).toBe("INVALID_SETTING");
    expect((await refusal(memory.updateSettings({ orchestrators: [""], actor: HUMAN }))).code).toBe(
      "INVALID_SETTING",
    );
  });
});

describe("team memory — approval", () => {
  it("holds a worker's rule, decision and how_to_work as pending", async () => {
    const { memory } = await makeWorld();
    expect((await write(memory, rule("worker rule"), ALICE)).status).toBe("pending");
    expect((await write(memory, decision("worker decision"), ALICE)).status).toBe("pending");
    expect((await write(memory, howTo("worker habit", ALICE), ALICE)).status).toBe("pending");
    // M-929 hardening (Architect approval 2026-12-16): a channel rule always
    // loads, so even an orchestrator's channel rule waits for review.
    expect(
      (await write(memory, rule("lead channel policy", homes.channel, { confirmNew: true }), LEAD))
        .status,
    ).toBe("pending");
  });

  // M-929: a team/channel rule or convention always loads into every future run,
  // so it is reviewed before it can speak for the team — an orchestrator's
  // included (mem_c1ed6457 auto-activated and silenced every later tick).
  it("holds a team or channel convention as pending for any non-human writer", async () => {
    const { memory } = await makeWorld();
    expect(
      (
        await write(
          memory,
          convention("sunrise gate ritual", homes.team, { confirmNew: true }),
          ALICE,
        )
      ).status,
    ).toBe("pending");
    expect(
      (
        await write(
          memory,
          convention("harbor lantern drill", homes.channel, { confirmNew: true }),
          ALICE,
        )
      ).status,
    ).toBe("pending");
    expect(
      (
        await write(
          memory,
          convention("granite ledger review", homes.team, { confirmNew: true }),
          LEAD,
        )
      ).status,
    ).toBe("pending");
    expect(
      (
        await write(
          memory,
          convention("cedar signal practice", homes.channel, { confirmNew: true }),
          LEAD,
        )
      ).status,
    ).toBe("pending");
    // The human is the review.
    expect(
      (
        await write(
          memory,
          convention("owner team convention", homes.team, { confirmNew: true }),
          HUMAN,
        )
      ).status,
    ).toBe("active");
    expect(
      (
        await write(
          memory,
          convention("owner channel convention", homes.channel, { confirmNew: true }),
          HUMAN,
        )
      ).status,
    ).toBe("active");
  });

  it("keeps a pending convention out of search and inject until it is approved", async () => {
    const { memory } = await makeWorld();
    const pending = await note(
      memory,
      convention("never trust a green gate alone", homes.team, { confirmNew: true }),
      LEAD,
    );
    const record = pending.record!;
    expect(record.status).toBe("pending");
    expect(pending.notice).toMatch(/pending/);
    const found = await memory.search({
      scope: scope(ALICE, { all: true }),
      types: ["convention"],
    });
    expect(found.results.map((r) => r.id)).not.toContain(record.id);
    expect(
      (
        await memory.search({
          scope: scope(ALICE, { all: true }),
          types: ["convention"],
          status: "pending",
        })
      ).results.map((r) => r.id),
    ).toContain(record.id);
    expect(
      (await memory.inject({ expertId: ALICE.id, workspaceId: WS })).entries.map((e) => e.id),
    ).not.toContain(record.id);
    // Self-approval is refused; another orchestrator releases it.
    expect((await refusal(memory.approve(record.id, { baseVersion: 1, actor: LEAD }))).code).toBe(
      "SELF_APPROVAL",
    );
    expect((await memory.approve(record.id, { baseVersion: 1, actor: ARCH })).status).toBe(
      "active",
    );
    expect(
      (await memory.inject({ expertId: ALICE.id, workspaceId: WS })).entries.map((e) => e.id),
    ).toContain(record.id);
  });

  // Acceptance: a worker's team convention is pending and invisible to
  // active search / pre-run inject until approved.
  it("holds a worker's team convention pending and invisible until approved", async () => {
    const { memory } = await makeWorld();
    const pending = await note(
      memory,
      convention("harbor light code review", homes.team, { confirmNew: true }),
      ALICE,
    );
    const record = pending.record!;
    expect(record.status).toBe("pending");
    expect(pending.notice).toMatch(/pending/);
    expect(
      (
        await memory.search({ scope: scope(ALICE, { all: true }), types: ["convention"] })
      ).results.map((r) => r.id),
    ).not.toContain(record.id);
    expect(
      (await memory.inject({ expertId: ALICE.id, workspaceId: WS })).entries.map((e) => e.id),
    ).not.toContain(record.id);
    expect((await memory.approve(record.id, { baseVersion: 1, actor: LEAD })).status).toBe(
      "active",
    );
    expect(
      (await memory.inject({ expertId: ALICE.id, workspaceId: WS })).entries.map((e) => e.id),
    ).toContain(record.id);
  });

  it("does not retire a superseded record until the pending replacement is approved", async () => {
    const { memory } = await makeWorld();
    const old = await write(memory, convention("review with two eyes", homes.channel), HUMAN);
    const next = await write(
      memory,
      convention("review with two eyes, always", homes.channel, {
        supersedes: old.id,
        supersedesVersion: 1,
        confirmNew: true,
      }),
      LEAD,
    );
    expect(next.status).toBe("pending");
    expect(await memory.get(old.id)).toMatchObject({ status: "active" });
    await memory.approve(next.id, { baseVersion: 1, actor: ARCH });
    expect(await memory.get(old.id)).toMatchObject({ status: "superseded", supersededBy: next.id });
  });

  it("lets an orchestrator or the human approve, never a worker", async () => {
    const { memory } = await makeWorld();
    const r = await write(memory, rule("alice channel rule"), ALICE);
    expect((await refusal(memory.approve(r.id, { baseVersion: 1, actor: ALICE }))).code).toBe(
      "APPROVER_ONLY",
    );
    expect((await refusal(memory.approve(r.id, { baseVersion: 1, actor: BOB }))).code).toBe(
      "APPROVER_ONLY",
    );
    expect(await memory.approve(r.id, { baseVersion: 1, actor: LEAD })).toMatchObject({
      status: "active",
      version: 2,
    });
    expect((await refusal(memory.approve(r.id, { baseVersion: 2, actor: ARCH }))).code).toBe(
      "NOT_PENDING",
    );
  });

  it("never lets an author approve its own record (self-approval guard)", async () => {
    const { memory } = await makeWorld();
    const r = await write(memory, rule("lead team rule", homes.team), LEAD);
    expect(r.status).toBe("pending");
    expect((await refusal(memory.approve(r.id, { baseVersion: 1, actor: LEAD }))).code).toBe(
      "SELF_APPROVAL",
    );
    expect((await memory.get(r.id))?.status).toBe("pending");
  });

  it("refuses an approver who edited the record's text (edit-then-approve)", async () => {
    const { memory } = await makeWorld();
    const r = await write(memory, rule("worker drafted rule"), ALICE);
    const edited = await memory.patch(r.id, {
      baseVersion: 1,
      actor: LEAD,
      body: "lead rewrote this",
    });
    expect(edited.status).toBe("pending");
    expect((await refusal(memory.approve(r.id, { baseVersion: 2, actor: LEAD }))).code).toBe(
      "SELF_APPROVAL",
    );
    expect(await memory.approve(r.id, { baseVersion: 2, actor: ARCH })).toMatchObject({
      status: "active",
      version: 3,
    });
  });

  it("sends every team-scoped rule from a non-human to the human (team-rule gate)", async () => {
    const { memory } = await makeWorld();
    const r = await write(memory, rule("lead team rule", homes.team), LEAD);
    expect((await refusal(memory.approve(r.id, { baseVersion: 1, actor: ARCH }))).code).toBe(
      "HUMAN_ONLY",
    );
    expect((await memory.approve(r.id, { baseVersion: 1, actor: HUMAN })).status).toBe("active");
    // Widened into the team home by an orchestrator: back to pending for the human.
    const c = await write(memory, rule("architect review gate"), ARCH);
    const widened = await memory.widen(c.id, { to: homes.team, baseVersion: 1, actor: LEAD });
    expect(widened).toMatchObject({ status: "pending", home: homes.team });
    expect((await refusal(memory.approve(c.id, { baseVersion: 2, actor: LEAD }))).code).toBe(
      "HUMAN_ONLY",
    );
    // The human writes team rules directly.
    expect((await write(memory, rule("owner policy statement", homes.team), HUMAN)).status).toBe(
      "active",
    );
  });

  it("goes live when approval is off, and a worker edit re-gates an approved rule", async () => {
    const { memory } = await makeWorld();
    const r = await write(memory, rule("alice rule", homes.channel, { confirmNew: true }), ALICE);
    const live = await memory.approve(r.id, { baseVersion: 1, actor: LEAD });
    expect(
      (await memory.patch(r.id, { baseVersion: live.version, actor: ALICE, body: "changed" }))
        .status,
    ).toBe("pending");
    await memory.updateSettings({ expertApproval: "off", actor: HUMAN });
    // M-929: team/channel rules and conventions always load, so they stay gated
    // even when expert approval is off; a task-homed decision still respects it.
    expect(
      (
        await write(
          memory,
          rule("another worker policy", homes.channel, { confirmNew: true }),
          ALICE,
        )
      ).status,
    ).toBe("pending");
    expect(
      (
        await write(
          memory,
          decision("another worker choice", homes.task, { confirmNew: true }),
          ALICE,
        )
      ).status,
    ).toBe("active");
  });
});

describe("team memory — always-load budget", () => {
  it("refuses with BUDGET_FULL and names the largest consumers", async () => {
    const { memory } = await makeWorld();
    const a = await write(memory, rule("rule alpha", homes.channel, { body: big(1) }), HUMAN);
    const b = await write(memory, rule("rule beta", homes.channel, { body: big(2) }), HUMAN);
    const exc = await refusal(
      note(memory, rule("rule gamma", homes.channel, { body: big(3) }), HUMAN),
    );
    expect(exc.code).toBe("BUDGET_FULL");
    expect(exc.details).toMatchObject({
      home: homes.channel,
      capTokens: MEMORY_INJECT_LAYER_CAP_TOKENS,
      neededTokens: a.tokens,
    });
    expect(
      (exc.details!["usedTokens"] as number) + (exc.details!["neededTokens"] as number),
    ).toBeGreaterThan(MEMORY_INJECT_LAYER_CAP_TOKENS);
    expect((exc.details!["largest"] as { id: string }[]).map((c) => c.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    // A pin counts against the same cap.
    const conv = await write(
      memory,
      convention("big convention", homes.channel, { body: big(4) }),
      HUMAN,
    );
    expect(
      (await refusal(memory.patch(conv.id, { baseVersion: 1, actor: LEAD, pinned: true }))).code,
    ).toBe("BUDGET_FULL");
    // Another home has its own cap.
    expect(
      (await write(memory, rule("rule gamma", homes.team, { body: big(3) }), HUMAN)).status,
    ).toBe("active");
  });

  it("keeps an approved-but-full rule pending and flags it blocked_budget", async () => {
    const { memory } = await makeWorld();
    const pending = await write(
      memory,
      rule("worker big rule", homes.channel, { body: big(9) }),
      ALICE,
    );
    await write(memory, rule("rule alpha", homes.channel, { body: big(1) }), HUMAN);
    await write(memory, rule("rule beta", homes.channel, { body: big(2) }), HUMAN);
    expect((await refusal(memory.approve(pending.id, { baseVersion: 1, actor: LEAD }))).code).toBe(
      "BUDGET_FULL",
    );
    expect(await memory.get(pending.id)).toMatchObject({
      status: "pending",
      flag: "blocked_budget",
      version: 1,
    });
    // It never auto-activates.
    await memory.sweep();
    expect((await memory.get(pending.id))?.status).toBe("pending");
  });
});

describe("team memory — task and branch records", () => {
  it("upserts on the unique key: created, unchanged, updated, one row", async () => {
    const { memory } = await makeWorld();
    const first = await note(memory, task("open"), LEAD);
    expect(first.upsert).toBe("created");
    expect(first.record?.uniqueKey).toBe(TASK);
    const again = await note(memory, task("open"), ARCH);
    expect(again.upsert).toBe("unchanged");
    expect(again.record?.id).toBe(first.record?.id);
    const done = await note(memory, task("done"), ARCH);
    expect(done.upsert).toBe("updated");
    expect(done.record).toMatchObject({
      id: first.record!.id,
      version: 2,
      attrs: { state: "done" },
    });
    expect(
      (await memory.search({ scope: scope(LEAD, { all: true }), types: ["task"], status: "all" }))
        .total,
    ).toBe(1);
  });

  it("refuses the same key in another home instead of duplicating it", async () => {
    const { memory } = await makeWorld();
    await write(memory, branch("open", { home: { kind: "channel", ref: CH2 } }), LEAD);
    expect((await refusal(note(memory, branch(), LEAD))).code).toBe("UNIQUE_CONFLICT");
  });

  it("links decisions and branches to the task they cite, either order", async () => {
    const { memory } = await makeWorld();
    const d = await write(memory, decision("schema stays additive"), HUMAN);
    const t = await write(memory, task(), LEAD);
    const b = await write(memory, branch(), LEAD);
    const got = await memory.getMany([t.id], scope(LEAD, { all: true }));
    expect(got.records[0]!.links.map((l) => `${l.kind}:${l.id}`).sort()).toEqual(
      [`decided_in:${d.id}`, `on_branch:${b.id}`].sort(),
    );
  });
});

describe("team memory — near matches, supersede and conflicts", () => {
  it("holds back a near match unless confirmed, and confirming stamps no conflict", async () => {
    const { memory } = await makeWorld();
    const first = await write(memory, convention("deploy uses copy install", homes.team), HUMAN);
    const held = await note(memory, convention("deploy uses copy install only", homes.team), LEAD);
    expect(held.record).toBeNull();
    expect(held.nearMatches.map((m) => m.id)).toEqual([first.id]);
    const confirmed = await note(
      memory,
      convention("deploy uses copy install only", homes.team, { confirmNew: true }),
      LEAD,
    );
    expect(confirmed.record?.conflictsWith).toEqual([]);
  });

  it("scopes near matches to the same home and workspace", async () => {
    const { memory } = await makeWorld();
    const team = await write(memory, convention("deploy uses copy install", homes.team), HUMAN);
    const otherWs = await write(
      memory,
      convention("deploy uses copy install", homes.channel, { workspaceId: "ws-2" }),
      HUMAN,
    );
    // Different home in the same workspace: not a near match.
    const channel = await note(memory, convention("deploy uses copy install only"), LEAD);
    expect(channel.record).not.toBeNull();
    expect(channel.nearMatches).toEqual([]);
    // Same home in another workspace: not a near match for ws-1.
    expect(otherWs.workspaceId).toBe("ws-2");
    // Same home and workspace as a live record: still held back.
    const sameTeam = await note(
      memory,
      convention("deploy uses copy install now", homes.team),
      LEAD,
    );
    expect(sameTeam.record).toBeNull();
    expect(sameTeam.nearMatches.map((m) => m.id)).toEqual([team.id]);
    // Same home and workspace in ws-2: held back by the ws-2 record only.
    const heldOther = await note(
      memory,
      convention("deploy uses copy install now", homes.channel, { workspaceId: "ws-2" }),
      LEAD,
    );
    expect(heldOther.record).toBeNull();
    expect(heldOther.nearMatches.map((m) => m.id)).toEqual([otherWs.id]);
  });

  it("edits and clears conflictsWith via patch, orchestrator-only", async () => {
    const { memory } = await makeWorld();
    const a = await write(memory, convention("conflict alpha", homes.team), HUMAN);
    const b = await write(memory, convention("conflict beta", homes.team), HUMAN);
    expect(
      (await refusal(memory.patch(a.id, { baseVersion: 1, actor: ALICE, conflictsWith: [b.id] })))
        .code,
    ).toBe("ORCHESTRATOR_ONLY");
    const linked = await memory.patch(a.id, {
      baseVersion: 1,
      actor: LEAD,
      conflictsWith: [b.id, b.id],
    });
    expect(linked).toMatchObject({ conflictsWith: [b.id], version: 2 });
    expect((await memory.versions(a.id))[0]).toMatchObject({
      action: "conflicts",
      actorId: LEAD.id,
    });
    expect(
      (await refusal(memory.patch(a.id, { baseVersion: 2, actor: LEAD, conflictsWith: "b" }))).code,
    ).toBe("INVALID_INPUT");
    expect(
      (await refusal(memory.patch(a.id, { baseVersion: 2, actor: LEAD, conflictsWith: [a.id] })))
        .code,
    ).toBe("INVALID_INPUT");
    expect(
      (
        await refusal(
          memory.patch(a.id, { baseVersion: 2, actor: LEAD, conflictsWith: [b.id], priority: 90 }),
        )
      ).code,
    ).toBe("INVALID_PATCH");
    const cleared = await memory.patch(a.id, { baseVersion: 2, actor: LEAD, conflictsWith: [] });
    expect(cleared).toMatchObject({ conflictsWith: [], version: 3 });
  });

  it("supersedes the named record, retires it, and lets a worker supersede only its own", async () => {
    const { memory } = await makeWorld();
    const old = await write(memory, convention("review before merge"), HUMAN);
    const next = await write(
      memory,
      convention("review before merge, two eyes", homes.channel, {
        supersedes: old.id,
        supersedesVersion: 1,
      }),
      HUMAN,
    );
    expect(next).toMatchObject({ supersedes: old.id, conflictsWith: [old.id], status: "active" });
    expect(await memory.get(old.id)).toMatchObject({
      status: "superseded",
      supersededBy: next.id,
      version: 2,
    });
    expect(
      (
        await refusal(
          note(memory, convention("bob takeover", homes.channel, { supersedes: next.id }), BOB),
        )
      ).code,
    ).toBe("NOT_OWNER");
  });
});

describe("team memory — startup conflicts cleanup", () => {
  it("clears legacy conflict edges once, keeps supersede links and later PATCH edges", async () => {
    const { root, repo, memory, clock } = await makeWorld();
    const dbPath = path.join(root, "fleet.db");
    const old = await write(memory, convention("legacy convention"), HUMAN);
    const next = await write(
      memory,
      convention("legacy convention, two eyes", homes.channel, {
        supersedes: old.id,
        supersedesVersion: 1,
      }),
      HUMAN,
    );
    const a = await write(memory, convention("poisoned alpha"), HUMAN);
    const b = await write(memory, convention("poisoned beta"), HUMAN);
    const db = repo.teamDb();
    await db.run(
      "UPDATE team_memory_records SET conflicts_with = ? WHERE id = ?",
      JSON.stringify([b.id]),
      a.id,
    );
    // makeWorld opened a fresh database; drop the marker to look like a legacy one.
    await db.run("DELETE FROM meta WHERE key = 'migration:clear_legacy_memory_conflicts'");
    const countVersions = async (r: TursoRepository) =>
      Number((await r.teamDb().get("SELECT COUNT(*) AS n FROM team_memory_versions"))?.["n"]);
    const before = await countVersions(repo);
    await repo.close();

    const reopened = await TursoRepository.open(root, dbPath);
    repos.push(reopened);
    const after = new TeamRoomStore(reopened.teamDb(), dbPath, null, () => new Date(clock.t))
      .memory;
    expect((await after.get(a.id))?.conflictsWith).toEqual([]);
    expect((await after.get(b.id))?.conflictsWith).toEqual([]);
    expect((await after.get(next.id))?.conflictsWith).toEqual([old.id]);
    expect((await after.get(old.id))?.status).toBe("superseded");
    expect(await countVersions(reopened)).toBe(before);

    await after.patch(a.id, { conflictsWith: [b.id], baseVersion: 1, actor: HUMAN });
    const patched = await countVersions(reopened);
    await reopened.close();
    const again = await TursoRepository.open(root, dbPath);
    repos.push(again);
    const third = new TeamRoomStore(again.teamDb(), dbPath, null, () => new Date(clock.t)).memory;
    expect((await third.get(a.id))?.conflictsWith).toEqual([b.id]);
    expect((await third.get(next.id))?.conflictsWith).toEqual([old.id]);
    expect(await countVersions(again)).toBe(patched);
  });
});

describe("team memory — widen", () => {
  it("moves a record to a wider home in place with one version and a tag snapshot", async () => {
    const { memory } = await makeWorld();
    const d = await write(memory, decision("wire format is json"), HUMAN);
    const widened = await memory.widen(d.id, {
      to: homes.channel,
      baseVersion: 1,
      actor: LEAD,
      reason: "applies channel-wide",
    });
    expect(widened).toMatchObject({ id: d.id, home: homes.channel, version: 2, status: "active" });
    expect(widened.tags).toEqual(
      expect.arrayContaining([
        { kind: "channel", ref: CH },
        { kind: "team", ref: WS },
      ]),
    );
    expect(widened.tags).not.toContainEqual({ kind: "task", ref: TASK });
    expect((await memory.versions(d.id))[0]).toMatchObject({
      action: "widen",
      reason: "applies channel-wide",
      home: homes.channel,
    });
    expect(
      (await refusal(memory.widen(d.id, { to: homes.team, baseVersion: 2, actor: LEAD }))).code,
    ).toBe("INVALID_PROMOTION");
    expect(
      (await refusal(memory.widen(d.id, { to: homes.task, baseVersion: 2, actor: LEAD }))).code,
    ).toBe("INVALID_PROMOTION");
  });
});

describe("team memory — purge", () => {
  it("removes the text from the record, every version and the database files", async () => {
    const { root, memory } = await makeWorld();
    const marker = "PURGE-MARKER-7f3a9c";
    const b = await write(memory, branch("open", { title: `branch ${marker}` }), LEAD);
    expect(
      (await note(memory, branch("merged", { title: `branch ${marker} merged` }), LEAD)).upsert,
    ).toBe("updated");
    const purged = await memory.purge(b.id, { actor: HUMAN, reason: "test" });
    expect(purged).toMatchObject({
      status: "purged",
      title: null,
      body: null,
      attrs: null,
      pinned: false,
      uniqueKey: null,
    });
    expect(purged.tags.some((t) => t.kind === "repo" || t.kind === "branch")).toBe(false);
    const versions = await memory.versions(b.id);
    expect(versions.every((v) => v.title === null && v.body === null && v.attrs === null)).toBe(
      true,
    );
    expect(versions[0]?.action).toBe("purge");
    expect(
      (
        await refusal(
          memory.restore(b.id, { version: 1, baseVersion: purged.version, actor: HUMAN }),
        )
      ).code,
    ).toBe("PURGED");
    // The unique key is free again.
    expect((await note(memory, branch(), LEAD)).upsert).toBe("created");

    let hits = 0;
    for (const file of readdirSync(root)) {
      const bytes = readFileSync(path.join(root, file));
      for (let i = bytes.indexOf(marker); i !== -1; i = bytes.indexOf(marker, i + 1)) hits += 1;
    }
    expect(hits).toBe(0);
  });

  it("refuses any change to a version row other than the purge scrub", async () => {
    const { repo, memory } = await makeWorld();
    const c = await write(memory, convention("immutable history"), HUMAN);
    const db = repo.teamDb();
    await expect(
      db.run("UPDATE team_memory_versions SET body = 'rewritten' WHERE memory_id = ?", c.id),
    ).rejects.toThrow();
    await expect(
      db.run("UPDATE team_memory_versions SET actor_id = 'x' WHERE memory_id = ?", c.id),
    ).rejects.toThrow();
    await expect(
      db.run("DELETE FROM team_memory_versions WHERE memory_id = ?", c.id),
    ).rejects.toThrow();
  });
});

describe("team memory — restore", () => {
  it("brings an earlier version back as a new version", async () => {
    const { memory } = await makeWorld();
    const c = await write(memory, convention("original wording"), HUMAN);
    await memory.patch(c.id, { baseVersion: 1, actor: HUMAN, body: "new wording" });
    expect(await memory.restore(c.id, { version: 1, baseVersion: 2, actor: HUMAN })).toMatchObject({
      version: 3,
      body: "original wording — body",
    });
  });
});

describe("team memory — expiry", () => {
  it("expires unpinned conventions and how_to_work idle 30 days; keeps rules, the task picture, pinned and cited", async () => {
    const { memory, clock } = await makeWorld();
    const idle = await write(memory, convention("idle convention"), HUMAN);
    const habit = await write(memory, howTo("idle habit", ALICE), HUMAN);
    const pinned = await write(
      memory,
      convention("pinned convention", homes.channel, { pinned: true }),
      HUMAN,
    );
    const cited = await write(memory, convention("cited convention"), HUMAN);
    const r = await write(memory, rule("old rule"), HUMAN);
    const d = await write(memory, decision("old decision"), HUMAN);
    const t = await write(memory, task(), LEAD);
    clock.t += MEMORY_EXPIRY_MS - 1000;
    await memory.getMany([cited.id], scope(LEAD, { all: true }));
    clock.t += 2000;
    expect(await memory.sweep()).toBe(2);
    for (const id of [idle.id, habit.id]) expect((await memory.get(id))?.status).toBe("expired");
    for (const id of [pinned.id, cited.id, r.id, d.id, t.id])
      expect((await memory.get(id))?.status).toBe("active");
    expect((await memory.versions(idle.id))[0]).toMatchObject({
      action: "expire",
      actorId: "system:expiry-sweep",
    });
  });

  it("keeps actively injected unpinned conventions alive past 30 days while expiring omitted/uninjected ones", async () => {
    const { memory, clock } = await makeWorld();
    const filler = "z".repeat(1990);
    const included = await write(
      memory,
      convention("injected convention", homes.team, { body: filler }),
      HUMAN,
    );
    const omitted = await write(
      memory,
      convention("omitted convention", homes.team, { body: filler }),
      HUMAN,
    );
    const dupCh = await write(
      memory,
      convention("dup conv", homes.channel, { body: "same text" }),
      HUMAN,
    );
    const dupTeam = await write(
      memory,
      convention("dup conv", homes.team, { body: "same text", confirmNew: true }),
      HUMAN,
    );
    const pinned = await write(
      memory,
      convention("pinned conv", homes.team, { pinned: true }),
      HUMAN,
    );
    const habit = await write(memory, howTo("alice injected habit", ALICE), HUMAN);

    // Advance just under 30 days and inject; included/dupCh/habit load, omitted/dupTeam do not.
    clock.t += MEMORY_EXPIRY_MS - 1000;
    const injectedAt = new Date(clock.t).toISOString();
    const inj = await memory.inject({ expertId: ALICE.id, workspaceId: WS, channelRef: CH });
    const entryIds = inj.entries.map((e) => e.id);
    const winnerId = entryIds.includes(included.id) ? included.id : omitted.id;
    const loserId = winnerId === included.id ? omitted.id : included.id;
    expect(entryIds).toContain(dupCh.id);
    expect(entryIds).not.toContain(dupTeam.id);
    expect(entryIds).toContain(habit.id);

    // Unpinned included records get lastInjectedAt/injectCount updated, never lastUsedAt/useCount.
    for (const id of [winnerId, dupCh.id, habit.id]) {
      const rec = await memory.get(id);
      expect(rec).toMatchObject({
        lastInjectedAt: injectedAt,
        injectCount: 1,
        lastUsedAt: null,
        useCount: 0,
      });
    }
    // Omitted, deduped, and pinned records are not updated.
    for (const id of [loserId, dupTeam.id, pinned.id]) {
      const rec = await memory.get(id);
      expect(rec).toMatchObject({
        lastInjectedAt: null,
        injectCount: 0,
        lastUsedAt: null,
        useCount: 0,
      });
    }

    // Past 30 days from creation, injected records survive sweep while omitted/deduped expire.
    clock.t += 2000;
    expect(await memory.sweep()).toBe(2);
    for (const id of [winnerId, dupCh.id, pinned.id, habit.id])
      expect((await memory.get(id))?.status).toBe("active");
    for (const id of [loserId, dupTeam.id]) expect((await memory.get(id))?.status).toBe("expired");
  });

  it("logs and survives a failed inject bookkeeping write without failing turn-start injection", async () => {
    const { memory } = await makeWorld();
    const conv = await write(memory, convention("survives bookkeeping error", homes.team), HUMAN);
    const storeDb = (
      memory as unknown as { db: { transaction: <T>(fn: () => Promise<T>) => Promise<T> } }
    ).db;
    const origTx = storeDb.transaction.bind(storeDb);
    let failNext = true;
    storeDb.transaction = (async <T>(fn: () => Promise<T>): Promise<T> => {
      if (failNext) {
        failNext = false;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return origTx(fn);
    }) as typeof storeDb.transaction;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const inj = await memory.inject({ expertId: ALICE.id, workspaceId: WS });
      expect(inj.entries.map((e) => e.id)).toContain(conv.id);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy.mock.calls[0]?.[0]).toContain("failed to record inject timestamps");
    } finally {
      errSpy.mockRestore();
      storeDb.transaction = origTx;
    }
  });
});

describe("team memory — inject tracking migration", () => {
  it("adds last_injected_at and inject_count when reopening a DB without them and preserves rows", async () => {
    const { root, repo, memory, clock } = await makeWorld();
    const dbPath = path.join(root, "fleet.db");
    const existing = await write(memory, convention("pre-migration convention"), HUMAN);
    const db = repo.teamDb();
    await db.run(`CREATE TABLE team_memory_records_old (
      id TEXT PRIMARY KEY,
      workspace_id TEXT,
      type TEXT NOT NULL CHECK (type IN ('rule', 'decision', 'convention', 'how_to_work', 'task', 'branch')),
      title TEXT,
      body TEXT,
      attrs TEXT,
      home_kind TEXT NOT NULL CHECK (home_kind IN ('task', 'channel', 'team', 'expert')),
      home_ref TEXT NOT NULL,
      priority INTEGER NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'superseded', 'retracted', 'expired', 'purged')),
      flag TEXT,
      supersedes TEXT,
      superseded_by TEXT,
      conflicts_with TEXT NOT NULL DEFAULT '[]',
      task_ref TEXT,
      unique_key TEXT,
      author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'member')),
      author_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_used_at TEXT,
      use_count INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL,
      embedding BLOB,
      owner_workspace_id TEXT
    )`);
    await db.run(`INSERT INTO team_memory_records_old
      (id, workspace_id, type, title, body, attrs, home_kind, home_ref, priority, pinned,
       status, flag, supersedes, superseded_by, conflicts_with, task_ref, unique_key, author_kind, author_id,
       created_at, updated_at, last_used_at, use_count, version, embedding, owner_workspace_id)
      SELECT id, workspace_id, type, title, body, attrs, home_kind, home_ref, priority, pinned,
       status, flag, supersedes, superseded_by, conflicts_with, task_ref, unique_key, author_kind, author_id,
       created_at, updated_at, last_used_at, use_count, version, embedding, owner_workspace_id
      FROM team_memory_records`);
    await db.run(`DROP TABLE team_memory_records`);
    await db.run(`ALTER TABLE team_memory_records_old RENAME TO team_memory_records`);
    await repo.close();

    const reopened = await TursoRepository.open(root, dbPath);
    repos.push(reopened);
    const schemaRow = (await reopened
      .teamDb()
      .get(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_memory_records'",
      )) as Record<string, unknown> | undefined;
    const ddl = String(schemaRow?.["sql"] ?? "");
    expect(ddl).toContain("last_injected_at");
    expect(ddl).toContain("inject_count");

    const after = new TeamRoomStore(reopened.teamDb(), dbPath, null, () => new Date(clock.t))
      .memory;
    const rec = await after.get(existing.id);
    expect(rec).toMatchObject({
      id: existing.id,
      title: existing.title,
      body: existing.body,
      lastInjectedAt: null,
      injectCount: 0,
    });
  });
});

describe("team memory — injection", () => {
  it("loads narrowest first, rules and pins always, the rest within the layer budget", async () => {
    const { memory } = await makeWorld();
    const filler = "y".repeat(1990);
    const teamRule = await write(memory, rule("team rule", homes.team), HUMAN);
    const chConv = await write(memory, convention("channel conv"), HUMAN);
    const fill1 = await write(
      memory,
      convention("filler one", homes.team, { body: filler }),
      HUMAN,
    );
    const fill2 = await write(
      memory,
      convention("filler two", homes.team, { body: filler }),
      HUMAN,
    );
    const d = await write(memory, decision("task decision"), HUMAN);
    const habit = await write(memory, howTo("alice habit", ALICE), HUMAN);
    await write(memory, howTo("bob habit", BOB), HUMAN);

    const inj = await memory.inject({
      expertId: ALICE.id,
      workspaceId: WS,
      channelRef: CH,
      taskRef: TASK,
    });
    const order = inj.entries.map((e) => e.id);
    expect(order[0]).toBe(d.id);
    expect(order.indexOf(chConv.id)).toBeLessThan(order.indexOf(teamRule.id));
    // Two ~667-token fillers do not both fit a 1000-token team layer.
    expect([order.includes(fill1.id), order.includes(fill2.id)].filter(Boolean)).toHaveLength(1);
    expect(inj.omitted).toBe(1);
    expect(inj.index.find((i) => i.home.kind === "team")?.items).toHaveLength(1);
    // Only the asking expert's how_to_work.
    expect(inj.entries.filter((e) => e.type === "how_to_work").map((e) => e.id)).toEqual([
      habit.id,
    ]);
  });

  it("loads the current task's linked branch and decisions in the task bucket", async () => {
    const { memory } = await makeWorld();
    await write(memory, task(), LEAD);
    const b = await write(memory, branch(), LEAD);
    expect(
      (await memory.inject({ expertId: ALICE.id, workspaceId: WS, taskRef: TASK })).entries.map(
        (e) => e.id,
      ),
    ).toContain(b.id);
    expect(
      (await memory.inject({ expertId: ALICE.id, workspaceId: WS })).entries.map((e) => e.id),
    ).not.toContain(b.id);
  });

  it("skips duplicate text, loads only the winner of a conflict, and writes nothing", async () => {
    const { memory } = await makeWorld();
    // Same title and body as two types, so no near-match conflict between them.
    await write(memory, rule("same text"), HUMAN);
    await write(memory, convention("same text", homes.team), HUMAN);
    const loser = await write(memory, convention("tabs for indent", homes.team), HUMAN);
    const winner = await write(memory, convention("tabs for indent always", homes.channel), HUMAN);
    const edged = await memory.patch(winner.id, {
      baseVersion: 1,
      actor: HUMAN,
      conflictsWith: [loser.id],
    });
    expect(edged.conflictsWith).toEqual([loser.id]);
    const before = await memory.get(loser.id);
    const inj = await memory.inject({ expertId: ALICE.id, workspaceId: WS, channelRef: CH });
    expect(inj.duplicates).toBe(1);
    expect(inj.conflicts).toBe(1);
    const ids = inj.entries.map((e) => e.id);
    // Same priority: the narrower (channel) record wins over the team one.
    expect(ids).toContain(winner.id);
    expect(ids).not.toContain(loser.id);
    expect(inj.index.flatMap((i) => i.items).find((i) => i.id === loser.id)).toBeDefined();
    expect(await memory.get(loser.id)).toEqual(before);
  });

  it("always loads rules and pinned records regardless of conflict edges", async () => {
    const { memory } = await makeWorld();
    const rival = await write(memory, convention("rival convention", homes.team), HUMAN);
    await memory.patch(rival.id, { baseVersion: 1, actor: LEAD, priority: 200 });
    const r = await write(memory, rule("protected rule", homes.team), HUMAN);
    const pinned = await write(
      memory,
      convention("protected pin", homes.team, { pinned: true }),
      HUMAN,
    );
    await memory.patch(r.id, { baseVersion: 1, actor: LEAD, conflictsWith: [rival.id] });
    await memory.patch(pinned.id, { baseVersion: 1, actor: LEAD, conflictsWith: [rival.id] });
    const inj = await memory.inject({ expertId: ALICE.id, workspaceId: WS });
    const ids = inj.entries.map((e) => e.id);
    expect(ids).toEqual(expect.arrayContaining([rival.id, r.id, pinned.id]));
    expect(inj.conflicts).toBe(0);
  });

  it("does not suppress a loser when the winner is omitted by the layer budget", async () => {
    const { memory } = await makeWorld();
    const winner = await write(
      memory,
      convention("budget winner", homes.channel, { body: big(1) }),
      HUMAN,
    );
    const loser = await write(memory, convention("budget loser", homes.channel), HUMAN);
    await memory.patch(winner.id, { baseVersion: 1, actor: LEAD, priority: 90 });
    const edged = await memory.patch(winner.id, {
      baseVersion: 2,
      actor: LEAD,
      conflictsWith: [loser.id],
    });
    expect(edged.conflictsWith).toEqual([loser.id]);
    const inj = await memory.inject({
      expertId: ALICE.id,
      workspaceId: WS,
      channelRef: CH,
      layerTokens: 100,
    });
    const ids = inj.entries.map((e) => e.id);
    expect(ids).toContain(loser.id);
    expect(ids).not.toContain(winner.id);
    expect(inj.omitted).toBe(1);
    expect(inj.conflicts).toBe(0);
  });

  it("does not suppress a loser when the winner is a skipped duplicate", async () => {
    const { memory } = await makeWorld();
    const duplicate = await write(memory, rule("shared text"), HUMAN);
    const winner = await write(memory, convention("shared text", homes.team), HUMAN);
    const loser = await write(memory, convention("conflict loser", homes.team), HUMAN);
    await memory.patch(winner.id, { baseVersion: 1, actor: LEAD, priority: 90 });
    const edged = await memory.patch(winner.id, {
      baseVersion: 2,
      actor: LEAD,
      conflictsWith: [loser.id],
    });
    expect(edged.conflictsWith).toEqual([loser.id]);
    const inj = await memory.inject({ expertId: ALICE.id, workspaceId: WS, channelRef: CH });
    const ids = inj.entries.map((e) => e.id);
    expect(ids).toContain(duplicate.id);
    expect(ids).not.toContain(winner.id);
    expect(ids).toContain(loser.id);
    expect(inj.duplicates).toBe(1);
    expect(inj.conflicts).toBe(0);
  });

  it("uses the setting by default and never exceeds the cap", async () => {
    const { memory } = await makeWorld();
    await memory.updateSettings({ injectLayerTokens: 1200, actor: HUMAN });
    expect((await memory.inject({ expertId: ALICE.id, workspaceId: WS })).layerTokens).toBe(1200);
    expect(
      (await memory.inject({ expertId: ALICE.id, workspaceId: WS, layerTokens: 99_999 }))
        .layerTokens,
    ).toBe(MEMORY_INJECT_LAYER_CAP_TOKENS);
  });
});

describe("team memory — rule feed", () => {
  it("lists every rule version in the Workspace, newest first", async () => {
    const { memory, clock } = await makeWorld();
    const r = await write(memory, rule("feed rule"), ALICE);
    clock.t += 1000;
    await memory.approve(r.id, { baseVersion: 1, actor: LEAD });
    await write(memory, convention("not a rule"), HUMAN);
    expect((await memory.ruleFeed(WS)).map((v) => [v.memoryId, v.action])).toEqual([
      [r.id, "approve"],
      [r.id, "create"],
    ]);
  });
});

describe("team memory — usage", () => {
  it("reports each home's always-load use with the same numbers the cap enforces", async () => {
    const { memory } = await makeWorld();
    const a = await write(memory, rule("rule alpha", homes.channel, { body: big(1) }), HUMAN);
    const b = await write(memory, rule("rule beta", homes.channel, { body: big(2) }), HUMAN);
    await write(memory, rule("team rule", homes.team), HUMAN);
    // Not always-load: an unpinned convention, an active decision (its task home is not listed),
    // a pending rule, a retracted rule.
    await write(memory, convention("plain convention", homes.channel), HUMAN);
    await write(memory, decision("ship the memory page"), HUMAN);
    await write(memory, rule("queue deploys behind approval", homes.team), ALICE);
    const gone = await write(memory, rule("retracted rule", homes.channel), HUMAN);
    await memory.retract(gone.id, { baseVersion: 1, actor: HUMAN });
    // Another Workspace's home is not listed.
    await write(memory, rule("other ws rule", homes.channel, { workspaceId: "ws-2" }), HUMAN);
    // A pending rule blocked by the full channel home is counted there.
    const blocked = await write(
      memory,
      rule("oversized onboarding checklist", homes.channel, { body: big(9) }),
      ALICE,
    );
    expect((await refusal(memory.approve(blocked.id, { baseVersion: 1, actor: LEAD }))).code).toBe(
      "BUDGET_FULL",
    );

    const usage = await memory.usage(WS);
    expect(usage).toMatchObject({
      workspaceId: WS,
      capTokens: MEMORY_INJECT_LAYER_CAP_TOKENS,
      injectLayerTokens: { min: 1, max: MEMORY_INJECT_LAYER_CAP_TOKENS },
    });
    expect(usage.homes.map((h) => h.home)).toEqual([homes.channel, homes.team]);
    const channel = usage.homes[0]!;
    expect(channel).toMatchObject({
      records: 2,
      blockedPending: 1,
      usedTokens: a.tokens + b.tokens,
    });
    expect(channel.largest.map((c) => c.id).sort()).toEqual([a.id, b.id].sort());
    // The number the page shows is the one BUDGET_FULL reports.
    const exc = await refusal(
      note(memory, rule("rule gamma", homes.channel, { body: big(3) }), HUMAN),
    );
    expect(exc.details?.["usedTokens"]).toBe(channel.usedTokens);
    expect(usage.homes[1]).toMatchObject({ records: 1, blockedPending: 0 });
  });

  it("keeps another Workspace's homes and blocked records out of this Workspace's usage", async () => {
    const { memory } = await makeWorld();
    const B = "ws-b";
    // Workspace A: a channel home with a little always-load use.
    const mine = await write(memory, rule("stage only your own files", homes.channel), HUMAN);
    // Workspace B: a rule in a home A does not have, and a full home sharing A's channel ref
    // with a pending rule blocked by it.
    await write(
      memory,
      rule("b channel two rule", { kind: "channel", ref: CH2 }, { workspaceId: B }),
      HUMAN,
    );
    await write(memory, rule("b alpha", homes.channel, { workspaceId: B, body: big(1) }), HUMAN);
    await write(memory, rule("b beta", homes.channel, { workspaceId: B, body: big(2) }), HUMAN);
    const blockedB = await write(
      memory,
      rule("b oversized checklist", homes.channel, { workspaceId: B, body: big(9) }),
      ALICE,
    );
    expect((await refusal(memory.approve(blockedB.id, { baseVersion: 1, actor: LEAD }))).code).toBe(
      "BUDGET_FULL",
    );

    const usage = await memory.usage(WS);
    expect(usage.homes).toEqual([
      {
        home: homes.channel,
        usedTokens: mine.tokens,
        records: 1,
        blockedPending: 0,
        largest: [expect.objectContaining({ id: mine.id })],
      },
    ]);
    // B sees its own two homes and its own blocked record.
    const b = await memory.usage(B);
    expect(b.homes.map((h) => h.home.ref).sort()).toEqual([CH, CH2].sort());
    expect(b.homes.find((h) => h.home.ref === CH)?.blockedPending).toBe(1);
  });

  it("scopes an expert home to its workspace, like every other home", async () => {
    const { memory } = await makeWorld();
    const mine = await write(memory, howTo("squash before merging", ALICE), ALICE);
    await memory.approve(mine.id, { baseVersion: 1, actor: HUMAN });
    await memory.patch(mine.id, { baseVersion: 2, actor: HUMAN, pinned: true });
    const elsewhere = await write(memory, howTo("review diffs file by file", ALICE), ALICE);
    await memory.approve(elsewhere.id, { baseVersion: 1, actor: HUMAN });
    await memory.patch(elsewhere.id, { baseVersion: 2, actor: HUMAN, pinned: true });
    const usage = await memory.usage(WS);
    const expert = usage.homes.find((h) => h.home.kind === "expert")!;
    expect(expert.home).toEqual({ kind: "expert", ref: ALICE.id });
    expect(expert.records).toBe(2);
    expect(expert.largest.every((c) => c.pinned)).toBe(true);
    expect(mine.workspaceId).toBe(WS);
    // Another Workspace sees none of this workspace's expert memory.
    expect((await memory.usage("ws-other")).homes).toEqual([]);
    expect((await refusal(memory.usage(""))).code).toBe("INVALID_SCOPE");
  });
});

describe("team memory — HTTP surface", () => {
  const HUMAN_TOKEN = "human-token-0123456789abcdef0123456789";
  const ALICE_TOKEN = "alice-token-0123456789abcdef0123456789";
  const LEAD_TOKEN = "lead-token-0123456789abcdef01234567890";
  const HTTP_HUMAN: MemoryActor = {
    kind: "human",
    id: "multica:user:11111111-1111-4111-8111-111111111111",
  };
  const HTTP_ALICE: MemoryActor = {
    kind: "member",
    id: "multica:agent:22222222-2222-4222-8222-222222222222",
  };
  const HTTP_LEAD: MemoryActor = {
    kind: "member",
    id: "multica:agent:33333333-3333-4333-8333-333333333333",
  };
  const HTTP_TOKENS = parseTeamTokens(
    JSON.stringify({
      [HUMAN_TOKEN]: { kind: "human", id: HTTP_HUMAN.id, isOwner: true },
      [ALICE_TOKEN]: { kind: "member", id: HTTP_ALICE.id },
      [LEAD_TOKEN]: { kind: "member", id: HTTP_LEAD.id },
    }),
  );
  const auth = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
  const json = (method: string, body: unknown, token?: string): RequestInit => ({
    method,
    headers: { "content-type": "application/json", ...(token === undefined ? {} : auth(token)) },
    body: JSON.stringify(body),
  });

  it("notes, searches, gets, patches, widens and lists versions", async () => {
    const h = await startHarness({ teamTokens: HTTP_TOKENS });
    await h.request(
      "/team/v1/memory/settings",
      json("PUT", { orchestrators: [HTTP_LEAD.id], actor: HTTP_HUMAN }, HUMAN_TOKEN),
    );
    // A spoofed body actor is ignored: the record belongs to the credential.
    const created = await h.request(
      "/team/v1/memory",
      json("POST", { ...convention("http convention"), actor: HTTP_HUMAN }, ALICE_TOKEN),
    );
    expect(created.status).toBe(201);
    const { record } = (await created.json()) as { record: MemoryRecord };
    expect(record.authorKind).toBe("member");
    expect(record.authorId).toBe(HTTP_ALICE.id);
    // M-929: a worker's new convention waits as pending until the orchestrator approves it.
    const pendingSearch = await h.get(
      `/team/v1/memory?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`,
    );
    expect(((await pendingSearch.json()) as { total: number }).total).toBe(0);
    const approved = await h.request(
      `/team/v1/memory/${record.id}/approve?workspaceId=${WS}`,
      json("POST", { baseVersion: 1, actor: HTTP_LEAD }, LEAD_TOKEN),
    );
    expect(approved.status).toBe(200);
    const search = await h.get(
      `/team/v1/memory?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`,
    );
    expect(((await search.json()) as { total: number }).total).toBe(1);
    // GET /team/v1/memory/:id is read-only: never increments useCount or sets lastUsedAt.
    const lookupRes = await h.get(
      `/team/v1/memory/${record.id}?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`,
    );
    expect(lookupRes.status).toBe(200);
    expect(await lookupRes.json()).toMatchObject({ id: record.id, useCount: 0, lastUsedAt: null });
    // POST /team/v1/memory/get stays the explicit citation path.
    const got = await h.request(
      `/team/v1/memory/get?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`,
      json("POST", { ids: [record.id] }),
    );
    expect(got.status).toBe(200);
    expect(await got.json()).toMatchObject({
      records: [expect.objectContaining({ id: record.id, useCount: 1 })],
      missing: [],
    });
    const patched = await h.request(
      `/team/v1/memory/${record.id}?workspaceId=${WS}`,
      json("PATCH", { baseVersion: 2, body: "revised", actor: HTTP_HUMAN }, ALICE_TOKEN),
    );
    expect(patched.status).toBe(200);
    const widened = await h.request(
      `/team/v1/memory/${record.id}/widen?workspaceId=${WS}`,
      json("POST", { to: homes.team, baseVersion: 3, actor: HTTP_HUMAN }, LEAD_TOKEN),
    );
    expect(await widened.json()).toMatchObject({ home: homes.team, version: 4 });
    const versions = (await (
      await h.get(`/team/v1/memory/${record.id}/versions?workspaceId=${WS}`)
    ).json()) as { versions: MemoryVersion[] };
    expect(versions.versions).toHaveLength(4);
    expect(versions.versions[0]).toMatchObject({ actorKind: "member", actorId: HTTP_LEAD.id });
    expect(versions.versions[1]).toMatchObject({ actorKind: "member", actorId: HTTP_ALICE.id });
    expect(versions.versions[2]).toMatchObject({ actorKind: "member", actorId: HTTP_LEAD.id });
  });

  it("patches conflictsWith through HTTP and refuses workers", async () => {
    const h = await startHarness({ teamTokens: HTTP_TOKENS });
    await h.request(
      "/team/v1/memory/settings",
      json("PUT", { orchestrators: [HTTP_LEAD.id], actor: HTTP_HUMAN }, HUMAN_TOKEN),
    );
    const createdA = await h.request(
      "/team/v1/memory",
      json("POST", { ...convention("conflict alpha", homes.team), actor: HTTP_HUMAN }, HUMAN_TOKEN),
    );
    const a = ((await createdA.json()) as { record: MemoryRecord }).record;
    const createdB = await h.request(
      "/team/v1/memory",
      json("POST", { ...convention("unrelated beta", homes.team), actor: HTTP_HUMAN }, HUMAN_TOKEN),
    );
    const b = ((await createdB.json()) as { record: MemoryRecord }).record;
    const denied = await h.request(
      `/team/v1/memory/${a.id}?workspaceId=${WS}`,
      json("PATCH", { baseVersion: 1, actor: HTTP_ALICE, conflictsWith: [b.id] }, ALICE_TOKEN),
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ ok: false, code: "ORCHESTRATOR_ONLY" });
    const linked = await h.request(
      `/team/v1/memory/${a.id}?workspaceId=${WS}`,
      json("PATCH", { baseVersion: 1, actor: HTTP_LEAD, conflictsWith: [b.id] }, LEAD_TOKEN),
    );
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({ conflictsWith: [b.id], version: 2 });
    const cleared = await h.request(
      `/team/v1/memory/${a.id}?workspaceId=${WS}`,
      json("PATCH", { baseVersion: 2, actor: HTTP_LEAD, conflictsWith: [] }, LEAD_TOKEN),
    );
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ conflictsWith: [], version: 3 });
  });

  it("keeps a pending channel convention out of default search until an orchestrator approves it (M-929)", async () => {
    const h = await startHarness({ teamTokens: HTTP_TOKENS });
    await h.request(
      "/team/v1/memory/settings",
      json("PUT", { orchestrators: [HTTP_LEAD.id], actor: HTTP_HUMAN }, HUMAN_TOKEN),
    );
    const created = await h.request(
      "/team/v1/memory",
      json(
        "POST",
        convention("http pending convention", homes.channel, { confirmNew: true }),
        ALICE_TOKEN,
      ),
    );
    expect(created.status).toBe(201);
    const { record } = (await created.json()) as { record: MemoryRecord };
    expect(record.status).toBe("pending");
    const searchPending = await h.get(
      `/team/v1/memory?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`,
    );
    expect(((await searchPending.json()) as { total: number }).total).toBe(0);
    const approved = await h.request(
      `/team/v1/memory/${record.id}/approve?workspaceId=${WS}`,
      json("POST", { baseVersion: 1, actor: HTTP_LEAD }, LEAD_TOKEN),
    );
    expect(approved.status).toBe(200);
    const search = await h.get(
      `/team/v1/memory?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`,
    );
    expect(((await search.json()) as { total: number }).total).toBe(1);
  });

  it("maps refusals to their status, stable code and details", async () => {
    const h = await startHarness({ teamTokens: HTTP_TOKENS });
    const secret = await h.request(
      "/team/v1/memory",
      json("POST", { ...convention(`sk-${"a1B2".repeat(8)}`), actor: HTTP_ALICE }, ALICE_TOKEN),
    );
    expect(secret.status).toBe(422);
    expect(await secret.json()).toMatchObject({ ok: false, code: "SECRET_DETECTED" });
    const purge = await h.request(
      `/team/v1/memory/mem_x/purge?workspaceId=${WS}`,
      json("POST", { actor: HTTP_ALICE }, ALICE_TOKEN),
    );
    expect(purge.status).toBe(403);
    expect(await purge.json()).toMatchObject({ code: "HUMAN_ONLY" });
    const workerTask = await h.request(
      "/team/v1/memory",
      json("POST", { ...task(), actor: HTTP_ALICE }, ALICE_TOKEN),
    );
    expect(workerTask.status).toBe(403);
    expect(await workerTask.json()).toMatchObject({ code: "SCOPE_FORBIDDEN" });
    await h.request(
      "/team/v1/memory",
      json(
        "POST",
        { ...rule("http alpha", homes.channel, { body: big(1) }), actor: HTTP_HUMAN },
        HUMAN_TOKEN,
      ),
    );
    await h.request(
      "/team/v1/memory",
      json(
        "POST",
        { ...rule("http beta", homes.channel, { body: big(2) }), actor: HTTP_HUMAN },
        HUMAN_TOKEN,
      ),
    );
    const full = await h.request(
      "/team/v1/memory",
      json(
        "POST",
        { ...rule("http gamma", homes.channel, { body: big(3) }), actor: HTTP_HUMAN },
        HUMAN_TOKEN,
      ),
    );
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({
      code: "BUDGET_FULL",
      details: { capTokens: MEMORY_INJECT_LAYER_CAP_TOKENS },
    });
    expect((await h.get("/team/v1/memory?workspaceId=ws-1")).status).toBe(400);
    expect((await h.request("/team/v1/memory/settings", { method: "DELETE" })).status).toBe(405);
  });

  it("serves settings, injection and the rule feed", async () => {
    const h = await startHarness({ teamTokens: HTTP_TOKENS });
    const put = await h.request(
      "/team/v1/memory/settings",
      json("PUT", { injectLayerTokens: 1200, actor: HTTP_ALICE }, HUMAN_TOKEN),
    );
    expect(await put.json()).toMatchObject({
      injectLayerTokens: 1200,
      expertApproval: "required",
      orchestrators: [],
    });
    const inj = await h.get(`/team/v1/memory/inject?expertId=${HTTP_ALICE.id}&workspaceId=${WS}`);
    expect(await inj.json()).toMatchObject({ layerTokens: 1200, entries: [] });
    expect(await (await h.get(`/team/v1/memory/rule-feed?workspaceId=${WS}`)).json()).toEqual({
      versions: [],
    });
    expect(await (await h.get(`/team/v1/memory/usage?workspaceId=${WS}`)).json()).toEqual({
      workspaceId: WS,
      capTokens: MEMORY_INJECT_LAYER_CAP_TOKENS,
      injectLayerTokens: { min: 1, max: MEMORY_INJECT_LAYER_CAP_TOKENS },
      homes: [],
    });
    expect((await h.get("/team/v1/memory/usage")).status).toBe(400);
    expect(
      (await h.request(`/team/v1/memory/usage?workspaceId=${WS}`, { method: "POST" })).status,
    ).toBe(405);
  });

  it("rejects unauthenticated human-claim mutations with 401 and leaves state unchanged", async () => {
    const h = await startHarness({ teamTokens: HTTP_TOKENS });
    const created = await h.request(
      "/team/v1/memory",
      json("POST", { ...convention("keep me"), actor: HTTP_ALICE }, ALICE_TOKEN),
    );
    expect(created.status).toBe(201);
    const { record } = (await created.json()) as { record: MemoryRecord };

    const unauth = [
      await h.request(
        "/team/v1/memory",
        json("POST", { ...convention("spoof"), actor: HTTP_HUMAN }),
      ),
      await h.request(
        "/team/v1/memory/settings",
        json("PUT", { injectLayerTokens: 1200, actor: HTTP_HUMAN }),
      ),
      await h.request(
        `/team/v1/memory/${record.id}?workspaceId=${WS}`,
        json("PATCH", { baseVersion: 1, body: "hacked", actor: HTTP_HUMAN }),
      ),
      await h.request(
        `/team/v1/memory/${record.id}/widen?workspaceId=${WS}`,
        json("POST", { to: homes.team, baseVersion: 1, actor: HTTP_HUMAN }),
      ),
      await h.request(
        `/team/v1/memory/${record.id}/approve?workspaceId=${WS}`,
        json("POST", { baseVersion: 1, actor: HTTP_HUMAN }),
      ),
      await h.request(
        `/team/v1/memory/${record.id}/retract?workspaceId=${WS}`,
        json("POST", { baseVersion: 1, actor: HTTP_HUMAN }),
      ),
      await h.request(
        `/team/v1/memory/${record.id}/restore?workspaceId=${WS}`,
        json("POST", { version: 1, baseVersion: 1, actor: HTTP_HUMAN }),
      ),
      await h.request(
        `/team/v1/memory/${record.id}/purge?workspaceId=${WS}`,
        json("POST", { actor: HTTP_HUMAN }),
      ),
      await h.request(
        "/team/v1/memory",
        json("POST", { ...convention("wrong token"), actor: HTTP_HUMAN }, "x".repeat(40)),
      ),
      await h.request("/team/v1/memory", {
        ...json("POST", { ...convention("basic auth"), actor: HTTP_HUMAN }),
        headers: { "content-type": "application/json", authorization: `Basic ${ALICE_TOKEN}` },
      }),
    ];
    for (const res of unauth) {
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
    }
    const after = (await (
      await h.get(
        `/team/v1/memory/${record.id}?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`,
      )
    ).json()) as MemoryRecord;
    expect(after).toMatchObject({
      title: "keep me",
      body: "keep me — body",
      version: 1,
      status: "pending",
    });
    expect(await (await h.get("/team/v1/memory/settings")).json()).toMatchObject({
      expertApproval: "required",
      orchestrators: [],
      injectLayerTokens: 1000,
    });
    // Reads stay open: search and the POST read route both answer 200 without a token.
    expect(
      (await h.get(`/team/v1/memory?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`))
        .status,
    ).toBe(200);
    expect(
      (
        await h.request(
          `/team/v1/memory/get?workspaceId=${WS}&expertId=${HTTP_ALICE.id}&channels=${CH}`,
          json("POST", { ids: [record.id] }),
        )
      ).status,
    ).toBe(200);
  });

  it("derives human-only verbs from the credential, never from a body actor claiming human", async () => {
    const h = await startHarness({ teamTokens: HTTP_TOKENS });
    await h.request(
      "/team/v1/memory/settings",
      json("PUT", { orchestrators: [HTTP_LEAD.id], actor: HTTP_HUMAN }, HUMAN_TOKEN),
    );
    // A member note claiming human is recorded as the member.
    const memberNote = await h.request(
      "/team/v1/memory",
      json("POST", { ...convention("member convention"), actor: HTTP_HUMAN }, ALICE_TOKEN),
    );
    expect(memberNote.status).toBe(201);
    const { record: memberRecord } = (await memberNote.json()) as { record: MemoryRecord };
    expect(memberRecord.authorId).toBe(HTTP_ALICE.id);
    // A team rule from a member waits for the human.
    const ruleRes = await h.request(
      "/team/v1/memory",
      json("POST", { ...rule("member team rule", homes.team), actor: HTTP_HUMAN }, ALICE_TOKEN),
    );
    expect(ruleRes.status).toBe(201);
    const { record: ruleRecord } = (await ruleRes.json()) as { record: MemoryRecord };
    expect(ruleRecord.status).toBe("pending");

    // Member credential + body actor.kind=human: human-only verbs answer 403 HUMAN_ONLY.
    const memberWrites = [
      await h.request(
        "/team/v1/memory/settings",
        json("PUT", { injectLayerTokens: 1200, actor: HTTP_HUMAN }, LEAD_TOKEN),
      ),
      await h.request(
        `/team/v1/memory/${ruleRecord.id}/approve?workspaceId=${WS}`,
        json("POST", { baseVersion: 1, actor: HTTP_HUMAN }, LEAD_TOKEN),
      ),
      await h.request(
        `/team/v1/memory/${ruleRecord.id}/restore?workspaceId=${WS}`,
        json("POST", { version: 1, baseVersion: 1, actor: HTTP_HUMAN }, LEAD_TOKEN),
      ),
      await h.request(
        `/team/v1/memory/${ruleRecord.id}/purge?workspaceId=${WS}`,
        json("POST", { actor: HTTP_HUMAN }, LEAD_TOKEN),
      ),
    ];
    for (const res of memberWrites) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "HUMAN_ONLY" });
    }
    expect(
      await (await h.get(`/team/v1/memory/${ruleRecord.id}?workspaceId=${WS}`)).json(),
    ).toMatchObject({
      status: "pending",
      version: 1,
    });
    expect(await (await h.get("/team/v1/memory/settings")).json()).toMatchObject({
      injectLayerTokens: 1000,
    });

    // A member editing its own record is recorded under the credential's member id.
    const patched = await h.request(
      `/team/v1/memory/${memberRecord.id}?workspaceId=${WS}`,
      json("PATCH", { baseVersion: 1, body: "member revised", actor: HTTP_HUMAN }, ALICE_TOKEN),
    );
    expect(patched.status).toBe(200);
    const versions = (await (
      await h.get(`/team/v1/memory/${memberRecord.id}/versions?workspaceId=${WS}`)
    ).json()) as {
      versions: MemoryVersion[];
    };
    expect(versions.versions[0]).toMatchObject({
      action: "edit",
      actorKind: "member",
      actorId: HTTP_ALICE.id,
    });

    // The human credential with a spoofed member body actor records the human and passes requireHuman.
    const humanNote = await h.request(
      "/team/v1/memory",
      json("POST", { ...convention("owner convention"), actor: HTTP_ALICE }, HUMAN_TOKEN),
    );
    expect(humanNote.status).toBe(201);
    expect(((await humanNote.json()) as { record: MemoryRecord }).record).toMatchObject({
      authorKind: "human",
      authorId: HTTP_HUMAN.id,
    });
    const approved = await h.request(
      `/team/v1/memory/${ruleRecord.id}/approve?workspaceId=${WS}`,
      json("POST", { baseVersion: 1, actor: HTTP_ALICE }, HUMAN_TOKEN),
    );
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ status: "active", version: 2 });
  });
});
