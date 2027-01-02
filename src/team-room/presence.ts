/**
 * Owner presence (M-829, M-822 Slice 1A). MOCT-owned source of truth for
 * whether the Owner (any is_owner beat) is online, derived from 60s web-app
 * heartbeats. Persistence: `member_presence` (one row per beat key) +
 * `member_presence_event` (transitions only).
 *
 * `recordHeartbeat` upserts a beat and records an `offline -> online`
 * transition when the Owner state flips. `getOwnerPresence` derives the
 * current state (online if any is_owner beat is within 150s) and records a
 * lazy `online -> offline` transition on read when expiry flips it.
 */
import type { TeamDb } from "../store/team-db.js";

export type PresenceState = "online" | "offline";

export interface PresenceResult {
  state: PresenceState;
  since: string | null;
  last_beat_at: string | null;
  surfaces: string[];
}

export interface HeartbeatInput {
  workspaceId: string;
  actorRef: string;
  isOwner: boolean;
  clientId: string;
  surface: string;
  now?: unknown;
}

export interface OwnerPresenceInput {
  workspaceId: string;
  now?: unknown;
}

const OWNER_EXPIRY_MS = 150_000;

interface OwnerBeatRow {
  surface: string;
  last_beat_at: string;
}

interface OwnerPresenceSummary {
  online: boolean;
  lastBeat: string | null;
  surfaces: string[];
}

function summarizeOwnerBeats(rows: readonly OwnerBeatRow[], now: Date): OwnerPresenceSummary {
  const cutoffMs = now.getTime() - OWNER_EXPIRY_MS;
  let lastBeat: string | null = null;
  const surfaceSet = new Set<string>();
  let online = false;

  for (const row of rows) {
    const beat = row.last_beat_at;
    if (lastBeat === null || beat > lastBeat) {
      lastBeat = beat;
    }
    const t = new Date(beat).getTime();
    if (!Number.isNaN(t) && t >= cutoffMs) {
      online = true;
      surfaceSet.add(row.surface);
    }
  }

  return {
    online,
    lastBeat,
    surfaces: online ? [...surfaceSet].sort() : [],
  };
}

function toDate(value: unknown, fallback: () => Date): Date {
  if (value instanceof Date) return new Date(value.getTime());
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  if (typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallback();
}

function iso(d: Date): string {
  return d.toISOString();
}

export class PresenceService {
  constructor(
    private readonly db: TeamDb,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private clock(inputNow: unknown): Date {
    return toDate(inputNow, this.now);
  }

  async recordHeartbeat(input: HeartbeatInput): Promise<PresenceResult> {
    const workspaceId = String(input.workspaceId);
    const actorRef = String(input.actorRef);
    const clientId = String(input.clientId);
    const surface = String(input.surface);
    const isOwner = Boolean(input.isOwner);
    const now = this.clock(input.now);
    const nowIso = iso(now);

    return this.db.transaction(async () => {
      const existingRows = isOwner
        ? await this.db.all(
            "SELECT actor_ref, client_id, surface, last_beat_at FROM member_presence WHERE workspace_id = ? AND is_owner = 1",
            workspaceId,
          )
        : [];

      await this.db.run(
        `INSERT INTO member_presence (workspace_id, actor_ref, client_id, is_owner, surface, last_beat_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, actor_ref, client_id) DO UPDATE SET
           is_owner = excluded.is_owner,
           surface = excluded.surface,
           last_beat_at = excluded.last_beat_at`,
        workspaceId,
        actorRef,
        clientId,
        isOwner ? 1 : 0,
        surface,
        nowIso,
      );

      if (!isOwner) {
        return this.derivePresenceInTx(workspaceId, now);
      }

      const beforeBeats: OwnerBeatRow[] = existingRows.map((row) => ({
        surface: String(row["surface"]),
        last_beat_at: String(row["last_beat_at"]),
      }));
      const before = summarizeOwnerBeats(beforeBeats, now);

      const afterBeats: OwnerBeatRow[] = [];
      let replaced = false;
      for (const row of existingRows) {
        if (String(row["actor_ref"]) === actorRef && String(row["client_id"]) === clientId) {
          afterBeats.push({ surface, last_beat_at: nowIso });
          replaced = true;
        } else {
          afterBeats.push({
            surface: String(row["surface"]),
            last_beat_at: String(row["last_beat_at"]),
          });
        }
      }
      if (!replaced) {
        afterBeats.push({ surface, last_beat_at: nowIso });
      }
      const after = summarizeOwnerBeats(afterBeats, now);

      let since: string | null = null;
      if (!before.online && after.online) {
        await this.db.run(
          "INSERT INTO member_presence_event (workspace_id, state, occurred_at, surfaces_json) VALUES (?, ?, ?, ?)",
          workspaceId,
          "online",
          nowIso,
          JSON.stringify(after.surfaces),
        );
        since = nowIso;
      } else if (after.online) {
        const ev = await this.latestEvent(workspaceId, "online");
        since = ev ? ev.occurred_at : after.lastBeat;
      } else {
        const lastEv = await this.latestEvent(workspaceId);
        if (lastEv && lastEv.state === "online") {
          await this.db.run(
            "INSERT INTO member_presence_event (workspace_id, state, occurred_at, surfaces_json) VALUES (?, ?, ?, ?)",
            workspaceId,
            "offline",
            nowIso,
            JSON.stringify([]),
          );
          since = nowIso;
        } else {
          since = lastEv ? lastEv.occurred_at : null;
        }
      }

      return {
        state: after.online ? "online" : "offline",
        since,
        last_beat_at: after.lastBeat,
        surfaces: after.surfaces,
      };
    });
  }

  async getOwnerPresence(input: OwnerPresenceInput): Promise<PresenceResult> {
    const workspaceId = String(input.workspaceId);
    const now = this.clock(input.now);

    const summary = summarizeOwnerBeats(await this.readOwnerBeats(workspaceId), now);
    if (summary.online) {
      const ev = await this.latestEvent(workspaceId, "online");
      return {
        state: "online",
        since: ev ? ev.occurred_at : summary.lastBeat,
        last_beat_at: summary.lastBeat,
        surfaces: summary.surfaces,
      };
    }

    const lastEv = await this.latestEvent(workspaceId);
    if (lastEv && lastEv.state === "online") {
      // Escalate only for a suspected online -> offline transition and double-check
      // inside the write lock so concurrent readers never duplicate offline events
      // and concurrent heartbeats win cleanly.
      return this.db.transaction(async () => this.derivePresenceInTx(workspaceId, now));
    }

    return {
      state: "offline",
      since: lastEv ? lastEv.occurred_at : null,
      last_beat_at: summary.lastBeat,
      surfaces: [],
    };
  }

  private async readOwnerBeats(workspaceId: string): Promise<OwnerBeatRow[]> {
    const rows = await this.db.all(
      "SELECT surface, last_beat_at FROM member_presence WHERE workspace_id = ? AND is_owner = 1",
      workspaceId,
    );
    return rows.map((row) => ({
      surface: String(row["surface"]),
      last_beat_at: String(row["last_beat_at"]),
    }));
  }

  private async latestEvent(
    workspaceId: string,
    state?: PresenceState,
  ): Promise<{ state: PresenceState; occurred_at: string } | null> {
    const sql =
      state === undefined
        ? "SELECT state, occurred_at FROM member_presence_event WHERE workspace_id = ? ORDER BY occurred_at DESC, id DESC LIMIT 1"
        : "SELECT state, occurred_at FROM member_presence_event WHERE workspace_id = ? AND state = ? ORDER BY occurred_at DESC, id DESC LIMIT 1";
    const params = state === undefined ? [workspaceId] : [workspaceId, state];
    const row = await this.db.get(sql, ...params);
    if (!row) return null;
    return {
      state: String(row["state"]) as PresenceState,
      occurred_at: String(row["occurred_at"]),
    };
  }

  private async derivePresenceInTx(workspaceId: string, now: Date): Promise<PresenceResult> {
    const summary = summarizeOwnerBeats(await this.readOwnerBeats(workspaceId), now);

    let since: string | null = null;
    if (summary.online) {
      const ev = await this.latestEvent(workspaceId, "online");
      since = ev ? ev.occurred_at : summary.lastBeat;
    } else {
      const lastEv = await this.latestEvent(workspaceId);
      if (lastEv && lastEv.state === "online") {
        // lazy transition online -> offline
        const nowIso = iso(now);
        await this.db.run(
          "INSERT INTO member_presence_event (workspace_id, state, occurred_at, surfaces_json) VALUES (?, ?, ?, ?)",
          workspaceId,
          "offline",
          nowIso,
          JSON.stringify([]),
        );
        since = nowIso;
      } else {
        since = lastEv ? lastEv.occurred_at : null;
      }
    }

    return {
      state: summary.online ? "online" : "offline",
      since,
      last_beat_at: summary.lastBeat,
      surfaces: summary.surfaces,
    };
  }
}

// Module-level convenience wrappers are intentionally NOT provided: callers hold
// a TeamDb-backed instance (TeamRoomStore.presence / Store.presence).
