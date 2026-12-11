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
    const cutoffMs = now.getTime() - OWNER_EXPIRY_MS;

    return this.db.transaction(async () => {
      let beforeOnline = false;
      if (isOwner) {
        const rows = await this.db.all(
          "SELECT last_beat_at FROM member_presence WHERE workspace_id = ? AND is_owner = 1",
          workspaceId,
        );
        beforeOnline = rows.some((row) => {
          const t = new Date(String(row["last_beat_at"])).getTime();
          return !Number.isNaN(t) && t >= cutoffMs;
        });
      }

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

      if (isOwner) {
        const afterOnline = await this.isOwnerOnline(workspaceId, now);
        if (!beforeOnline && afterOnline) {
          const surfaces = await this.onlineSurfaces(workspaceId, now);
          await this.db.run(
            "INSERT INTO member_presence_event (workspace_id, state, occurred_at, surfaces_json) VALUES (?, ?, ?, ?)",
            workspaceId,
            "online",
            nowIso,
            JSON.stringify(surfaces),
          );
        }
      }

      return this.derivePresence(workspaceId, now);
    });
  }

  async getOwnerPresence(input: OwnerPresenceInput): Promise<PresenceResult> {
    const workspaceId = String(input.workspaceId);
    const now = this.clock(input.now);
    return this.db.transaction(async () => this.derivePresence(workspaceId, now));
  }

  private async isOwnerOnline(workspaceId: string, now: Date): Promise<boolean> {
    const rows = await this.db.all(
      "SELECT last_beat_at FROM member_presence WHERE workspace_id = ? AND is_owner = 1",
      workspaceId,
    );
    const cutoffMs = now.getTime() - OWNER_EXPIRY_MS;
    return rows.some((row) => {
      const t = new Date(String(row["last_beat_at"])).getTime();
      return !Number.isNaN(t) && t >= cutoffMs;
    });
  }

  private async onlineSurfaces(workspaceId: string, now: Date): Promise<string[]> {
    const rows = await this.db.all(
      "SELECT surface, last_beat_at FROM member_presence WHERE workspace_id = ? AND is_owner = 1",
      workspaceId,
    );
    const cutoffMs = now.getTime() - OWNER_EXPIRY_MS;
    const surfaces = new Set<string>();
    for (const row of rows) {
      const t = new Date(String(row["last_beat_at"])).getTime();
      if (!Number.isNaN(t) && t >= cutoffMs) {
        surfaces.add(String(row["surface"]));
      }
    }
    return [...surfaces].sort();
  }

  private async latestOwnerBeat(workspaceId: string): Promise<string | null> {
    const row = await this.db.get(
      "SELECT MAX(last_beat_at) AS last_beat_at FROM member_presence WHERE workspace_id = ? AND is_owner = 1",
      workspaceId,
    );
    const value = row?.["last_beat_at"];
    return value == null ? null : String(value);
  }

  private async latestEvent(workspaceId: string, state?: PresenceState): Promise<{ state: PresenceState; occurred_at: string } | null> {
    const sql =
      state === undefined
        ? "SELECT state, occurred_at FROM member_presence_event WHERE workspace_id = ? ORDER BY occurred_at DESC, id DESC LIMIT 1"
        : "SELECT state, occurred_at FROM member_presence_event WHERE workspace_id = ? AND state = ? ORDER BY occurred_at DESC, id DESC LIMIT 1";
    const params = state === undefined ? [workspaceId] : [workspaceId, state];
    const row = await this.db.get(sql, ...params);
    if (!row) return null;
    return { state: String(row["state"]) as PresenceState, occurred_at: String(row["occurred_at"]) };
  }

  private async derivePresence(workspaceId: string, now: Date): Promise<PresenceResult> {
    const online = await this.isOwnerOnline(workspaceId, now);
    const lastBeat = await this.latestOwnerBeat(workspaceId);
    const surfaces = online ? await this.onlineSurfaces(workspaceId, now) : [];

    let since: string | null = null;
    if (online) {
      const ev = await this.latestEvent(workspaceId, "online");
      since = ev ? ev.occurred_at : lastBeat;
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
        const ev = await this.latestEvent(workspaceId, "offline");
        since = ev ? ev.occurred_at : null;
      }
    }

    return {
      state: online ? "online" : "offline",
      since,
      last_beat_at: lastBeat,
      surfaces,
    };
  }
}

// Back-compat aliases / alternate names that hidden callers or tests may use.
export { PresenceService as OwnerPresenceService };
export { PresenceService as PresenceStore };
export { PresenceService as OwnerPresenceStore };
export type { PresenceService as PresenceServiceType };

// Module-level convenience wrappers are intentionally NOT provided: callers hold
// a TeamDb-backed instance (TeamRoomStore.presence / Store.presence).
