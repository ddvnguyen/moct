import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { TursoRepository } from "../../src/store/turso-repository.js";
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
});
