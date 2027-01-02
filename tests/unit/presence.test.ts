import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { TursoRepository } from "../../src/store/turso-repository.js";
import { PresenceService } from "../../src/team-room/presence.js";
import type { TeamDb } from "../../src/store/team-db.js";
import { TeamRoomStore } from "../../src/team-room/store.js";

let root = "";
let repo: TursoRepository;

afterEach(async () => {
  if (repo) await repo.close();
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

async function make(clock: { t: number }) {
  root = mkdtempSync(path.join(tmpdir(), "moct-presence-"));
  repo = await TursoRepository.open(root, path.join(root, "fleet.db"));
  const team = new TeamRoomStore(repo.teamDb(), null, null, () => new Date(clock.t));
  return { team, clock, repo };
}

describe("presence — owner beats", () => {
  it("first owner beat flips offline -> online and writes 1 transition event", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { team, repo } = await make(clock);
    const r = await team.presence.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    expect(r.state).toBe("online");
    const events = await repo
      .teamDb()
      .all("SELECT * FROM member_presence_event WHERE workspace_id='ws'");
    expect(events.length).toBe(1);
    expect(events[0].state).toBe("online");
  });

  it("repeated beats within 150s write 0 extra transition events", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { team, repo } = await make(clock);
    await team.presence.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    clock.t += 60_000;
    await team.presence.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    const events = await repo
      .teamDb()
      .all("SELECT * FROM member_presence_event WHERE workspace_id='ws'");
    expect(events.length).toBe(1);
  });

  it("non-owner beats do not mark owner online", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { team } = await make(clock);
    const r = await team.presence.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: false,
      clientId: "c1",
      surface: "web",
    });
    expect(r.state).toBe("offline");
  });

  it("multi-client/multi-surface keeps owner online until newest beat expires past 150s", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { team } = await make(clock);
    await team.presence.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    clock.t += 100_000;
    await team.presence.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c2",
      surface: "desktop",
    });
    clock.t += 60_000; // 160s total: c1 expired, c2 still fresh
    const r1 = await team.getOwnerPresence({ workspaceId: "ws" });
    expect(r1.state).toBe("online");
    clock.t += 100_000; // 260s total: c2 expired
    const r2 = await team.getOwnerPresence({ workspaceId: "ws" });
    expect(r2.state).toBe("offline");
  });

  function instrumentTeamDb(base: TeamDb) {
    const counts = {
      transactions: 0,
      presenceReads: 0,
      presenceUpserts: 0,
      eventReads: 0,
      eventInserts: 0,
    };
    const reset = () => {
      counts.transactions = 0;
      counts.presenceReads = 0;
      counts.presenceUpserts = 0;
      counts.eventReads = 0;
      counts.eventInserts = 0;
    };
    const recordSql = (sql: string) => {
      if (/^\s*SELECT\b.*\bFROM\s+member_presence\b/i.test(sql)) counts.presenceReads += 1;
      if (/^\s*INSERT\s+INTO\s+member_presence\b/i.test(sql) && !/member_presence_event/i.test(sql))
        counts.presenceUpserts += 1;
      if (/^\s*SELECT\b.*\bFROM\s+member_presence_event\b/i.test(sql)) counts.eventReads += 1;
      if (/^\s*INSERT\s+INTO\s+member_presence_event\b/i.test(sql)) counts.eventInserts += 1;
    };
    const db: TeamDb = {
      get: (sql, ...params) => {
        recordSql(sql);
        return base.get(sql, ...params);
      },
      all: (sql, ...params) => {
        recordSql(sql);
        return base.all(sql, ...params);
      },
      run: (sql, ...params) => {
        recordSql(sql);
        return base.run(sql, ...params);
      },
      transaction: (fn) => {
        counts.transactions += 1;
        return base.transaction(fn);
      },
      vacuumInto: (file) => base.vacuumInto(file),
      checkpoint: () => base.checkpoint(),
    };
    return { db, counts, reset };
  }

  it("expiry past 150s flips online -> offline", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { team, repo } = await make(clock);
    await team.presence.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    clock.t += 160_000;
    const r = await team.getOwnerPresence({ workspaceId: "ws" });
    expect(r.state).toBe("offline");
    const events = await repo
      .teamDb()
      .all("SELECT * FROM member_presence_event WHERE workspace_id='ws' AND state='offline'");
    expect(events.length).toBe(1);
  });

  it("steady-state getOwnerPresence is lock-free and uses 1 presence + 1 event query", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { repo } = await make(clock);
    const spy = instrumentTeamDb(repo.teamDb());
    const svc = new PresenceService(spy.db, () => new Date(clock.t));

    // Offline steady-state (no events yet)
    spy.reset();
    const empty = await svc.getOwnerPresence({ workspaceId: "ws" });
    expect(empty).toEqual({ state: "offline", since: null, last_beat_at: null, surfaces: [] });
    expect(spy.counts).toEqual({
      transactions: 0,
      presenceReads: 1,
      presenceUpserts: 0,
      eventReads: 1,
      eventInserts: 0,
    });

    // Online steady-state with multiple surfaces
    await svc.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    await svc.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c2",
      surface: "desktop",
    });
    spy.reset();
    const online = await svc.getOwnerPresence({ workspaceId: "ws" });
    expect(online.state).toBe("online");
    expect(online.surfaces).toEqual(["desktop", "web"]);
    expect(spy.counts).toEqual({
      transactions: 0,
      presenceReads: 1,
      presenceUpserts: 0,
      eventReads: 1,
      eventInserts: 0,
    });

    // Trigger expiry transition (escalates once)
    clock.t += 160_000;
    spy.reset();
    const expired = await svc.getOwnerPresence({ workspaceId: "ws" });
    expect(expired.state).toBe("offline");
    expect(expired.surfaces).toEqual([]);
    expect(spy.counts.transactions).toBe(1);
    expect(spy.counts.eventInserts).toBe(1);

    // Offline steady-state after expiry transition (lock-free, no redundant event query)
    spy.reset();
    const stillOffline = await svc.getOwnerPresence({ workspaceId: "ws" });
    expect(stillOffline.state).toBe("offline");
    expect(stillOffline.since).toBe(expired.since);
    expect(stillOffline.last_beat_at).toBe(online.last_beat_at);
    expect(spy.counts).toEqual({
      transactions: 0,
      presenceReads: 1,
      presenceUpserts: 0,
      eventReads: 1,
      eventInserts: 0,
    });
  });

  it("steady-state owner recordHeartbeat uses 1 read, 1 upsert, and 1 event op", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { repo } = await make(clock);
    const spy = instrumentTeamDb(repo.teamDb());
    const svc = new PresenceService(spy.db, () => new Date(clock.t));

    // First owner beat (offline -> online): 1 read, 1 upsert, 1 event insert
    spy.reset();
    const first = await svc.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    expect(first.state).toBe("online");
    expect(first.surfaces).toEqual(["web"]);
    expect(spy.counts).toEqual({
      transactions: 1,
      presenceReads: 1,
      presenceUpserts: 1,
      eventReads: 0,
      eventInserts: 1,
    });

    // Repeat owner beat within 150s (online -> online): 1 read, 1 upsert, 1 event read
    clock.t += 60_000;
    spy.reset();
    const repeat = await svc.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "desktop",
    });
    expect(repeat.state).toBe("online");
    expect(repeat.since).toBe(first.since);
    expect(repeat.surfaces).toEqual(["desktop"]);
    expect(spy.counts).toEqual({
      transactions: 1,
      presenceReads: 1,
      presenceUpserts: 1,
      eventReads: 1,
      eventInserts: 0,
    });
  });

  it("concurrent expiry reads insert only one offline event", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { team, repo } = await make(clock);
    await team.presence.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    clock.t += 160_000;

    const results = await Promise.all([
      team.getOwnerPresence({ workspaceId: "ws" }),
      team.getOwnerPresence({ workspaceId: "ws" }),
      team.getOwnerPresence({ workspaceId: "ws" }),
    ]);
    for (const r of results) {
      expect(r.state).toBe("offline");
    }
    const events = await repo
      .teamDb()
      .all("SELECT * FROM member_presence_event WHERE workspace_id='ws' AND state='offline'");
    expect(events.length).toBe(1);
  });

  it("double-checked expiry escalation lets a concurrent heartbeat win cleanly", async () => {
    const clock = { t: Date.parse("2026-12-11T00:00:00.000Z") };
    const { repo } = await make(clock);
    const base = repo.teamDb();
    const plain = new PresenceService(base, () => new Date(clock.t));
    await plain.recordHeartbeat({
      workspaceId: "ws",
      actorRef: "u",
      isOwner: true,
      clientId: "c1",
      surface: "web",
    });
    clock.t += 160_000;

    let injected = false;
    const racingDb: TeamDb = {
      ...base,
      transaction: async (fn) => {
        if (!injected) {
          injected = true;
          // Simulate a heartbeat committing after the lock-free read observed expiry
          // and before this reader acquired the write lock.
          await plain.recordHeartbeat({
            workspaceId: "ws",
            actorRef: "u",
            isOwner: true,
            clientId: "c1",
            surface: "web",
          });
        }
        return base.transaction(fn);
      },
    };
    const racingSvc = new PresenceService(racingDb, () => new Date(clock.t));
    const r = await racingSvc.getOwnerPresence({ workspaceId: "ws" });
    expect(r.state).toBe("online");
    expect(injected).toBe(true);
    const offlineEvents = await base.all(
      "SELECT * FROM member_presence_event WHERE workspace_id='ws' AND state='offline'",
    );
    expect(offlineEvents.length).toBe(0);
  });
});
