/**
 * TursoRepository — THE ONLY FILE in this package importing
 * @tursodatabase/database (hard rule, CI-gated).
 *
 * SQL-mode port of mcp-orchestration/state/store.py against fleet.db v1
 * (orch_* tables + meta; see store/schema.ts for the rename mapping).
 * Single connection, single writer; lock() serializes read-modify-write
 * critical sections with an async mutex (intra-process) inside a real
 * SQLite transaction — BEGIN IMMEDIATE / COMMIT / ROLLBACK, SAVEPOINT for
 * nesting (cross-process, mirroring Python Store.lock's SQL mode).
 */
import { connect } from "@tursodatabase/database";
import type { Database } from "@tursodatabase/database";
import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { FLEET_SCHEMA_SQL, APPLIED_SCHEMA_VERSIONS } from "./schema.js";
import { StateError, makeRowFilter, type RowFilter, type Store } from "./store-interface.js";
import type { SeatRow, SeatSessionRow, TeamRow } from "./store-interface.js";
import type { TeamDb } from "./team-db.js";
import { PresenceService } from "../team-room/presence.js";
import {
  coerceTrack,
  defaultHandoff,
  defaultHeartbeatBinding,
  newId,
  pyDumps,
  pyInt,
  pyRepr,
  slugify,
  utcnowIso,
  type Decision,
  type FleetEvent,
  type Project,
  type Track,
  type TurnDelta,
} from "../domain/models.js";
import { SYSTEM_PROJECT_SLUG } from "../domain/models.js";

const EVENT_COLUMNS = "id, project_id, track_id, type, ts, payload";
const DECISION_COLUMNS =
  "id, project_id, track_id, ts, decision, rationale, source, irreversible, author, payload";

function jload(v: unknown): unknown {
  if (v === null || v === undefined || v === "") return null;
  try {
    return JSON.parse(String(v));
  } catch {
    return null;
  }
}

function decodeAmendments(raw: unknown): Record<string, unknown>[] {
  if (raw === null || raw === undefined || raw === "") return [];
  if (Array.isArray(raw))
    return raw.filter((e) => e !== null && typeof e === "object" && !Array.isArray(e));
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e) => e !== null && typeof e === "object" && !Array.isArray(e));
  } catch {
    return [];
  }
}

function encodeAmendments(entries: unknown): string {
  if (!entries) return "[]";
  return pyDumps(entries);
}

function filterWhere(filter: RowFilter | null): [string, unknown[]] {
  const f = filter ?? makeRowFilter();
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (f.types && f.types.size) {
    const types = [...f.types].sort();
    clauses.push(`type IN (${types.map(() => "?").join(",")})`);
    params.push(...types);
  }
  if (f.trackIds && f.trackIds.size) {
    const ids = [...f.trackIds].sort();
    let group = `track_id IN (${ids.map(() => "?").join(",")})`;
    if (f.includeNullTrack) group = `(${group} OR track_id IS NULL)`;
    clauses.push(group);
    params.push(...ids);
  }
  if (f.since) {
    clauses.push("ts >= ?");
    params.push(f.since);
  }
  return [clauses.join(" AND "), params];
}

function eventFromRow(row: Record<string, unknown>): Record<string, unknown> {
  const raw = row["payload"];
  let payload: Record<string, unknown> = {};
  if (raw) {
    try {
      const decoded: unknown = JSON.parse(String(raw));
      if (decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)) {
        payload = decoded as Record<string, unknown>;
      }
    } catch (exc) {
      throw new StateError(
        `corrupt event payload (events.id=${row["id"]}): ${(exc as Error).message}`,
      );
    }
  }
  return {
    project_id: row["project_id"],
    track_id: row["track_id"],
    type: row["type"],
    ts: row["ts"],
    payload,
  };
}

function decisionFromRow(row: Record<string, unknown>): Record<string, unknown> {
  let full: Record<string, unknown> = {};
  if (row["payload"]) {
    try {
      const decoded: unknown = JSON.parse(String(row["payload"]));
      if (decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)) {
        full = decoded as Record<string, unknown>;
      }
    } catch {
      full = {};
    }
  }
  if (Object.keys(full).length) return full;
  return {
    id: row["id"],
    project_id: row["project_id"],
    track_id: row["track_id"],
    ts: row["ts"],
    decision: row["decision"],
    rationale: row["rationale"],
    source: row["source"],
    irreversible: Boolean(row["irreversible"]),
    author: row["author"],
  };
}

export class TursoRepository implements Store {
  readonly root: string;
  private readonly dbPath: string;
  private db: Database | null = null;
  private mutex: Promise<void> = Promise.resolve();
  /**
   * AsyncLocalStorage marks the async call chain currently inside this
   * repo's transaction. A nested lock() on the SAME repo (e.g. turn_report
   * calling worker_report) takes a SAVEPOINT instead of re-acquiring the
   * mutex (which would deadlock) or double-BEGIN-ing (which would fail).
   * A concurrent rival runs in a different async chain, sees no context,
   * and serializes on the mutex + BEGIN IMMEDIATE as usual. Mirrors
   * Python Store.lock's `conn.in_transaction` outer/inner split.
   */
  private readonly txContext = new AsyncLocalStorage<true>();

  private constructor(root: string, dbPath: string) {
    this.root = root;
    this.dbPath = dbPath;
  }

  /**
   * One-shot script execution against a database file (fixture loading,
   * harness setup). Keeps ALL driver contact inside this module so the
   * turso-import gate holds for every other file in the package.
   */
  static async execScript(dbPath: string, sql: string): Promise<void> {
    const db = await TursoRepository.connectWithRetry(path.resolve(dbPath));
    try {
      await db.exec(sql);
    } finally {
      await db.close();
    }
  }

  /** One-shot row query (harness verification reads). */
  static async queryRows(
    dbPath: string,
    sql: string,
    ...params: unknown[]
  ): Promise<Record<string, unknown>[]> {
    const db = await TursoRepository.connectWithRetry(path.resolve(dbPath));
    try {
      return (await db.all(sql, ...params)) as Record<string, unknown>[];
    } finally {
      await db.close();
    }
  }

  private static async connectWithRetry(dbPath: string, tries = 5): Promise<Database> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < tries; attempt++) {
      try {
        return await connect(dbPath);
      } catch (exc) {
        lastError = exc;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  static async open(root: string, dbPath: string): Promise<TursoRepository> {
    const repo = new TursoRepository(path.resolve(root), path.resolve(dbPath));
    // Turso 0.7.2 releases file locks asynchronously: retry the open so a
    // server booting right behind setup never fails on a stale lock.
    repo.db = await TursoRepository.connectWithRetry(repo.dbPath);
    try {
      await repo.db.exec("PRAGMA journal_mode=WAL;");
    } catch {
      /* best-effort, mirrors db.get_connection */
    }
    try {
      await repo.db.exec("PRAGMA synchronous=NORMAL;");
    } catch {
      /* best-effort */
    }
    try {
      await repo.db.exec("PRAGMA foreign_keys=ON;");
    } catch {
      /* best-effort */
    }
    // Deliberate deviation from Python (which sets busy_timeout=5000):
    // busy_timeout=0 FAILS FAST on a held lock instead of blocking the Node
    // event loop inside the native call (measured: a 5000-budget BEGIN blocks
    // the loop for the full budget, starving the holder's own COMMIT past the
    // waiter's deadline). Waiting is done cooperatively in
    // beginImmediateWithRetry, which yields between attempts so the holder
    // progresses — same observable behavior (~5s wait, then the original
    // error) without freezing the server.
    try {
      await repo.db.exec("PRAGMA busy_timeout=0;");
    } catch {
      /* best-effort */
    }
    await repo.db.exec(FLEET_SCHEMA_SQL);
    // v9 migration: a v8 team_memory_records table keeps NULL workspace_id on
    // expert-home rows, and its old table CHECK rejects stamped writes, which
    // CREATE TABLE IF NOT EXISTS cannot change. When the table still carries
    // the old CHECK, rebuild it in one transaction: create the new table, copy
    // every row (stamping nothing — legacy NULLs stay NULL, owned by their
    // home expert), drop the old table, rename, recreate its indexes. Tags,
    // links and versions are untouched (they name records by id, which never
    // changes). The old CHECK is detected with a plain sqlite_master SELECT:
    // on this Turso version a table-valued pragma SELECT poisons the
    // connection for later readers of the same file.
    await repo.migrateMemoryRecordsV9();
    // Allow the "conflicts" version action on databases created before it
    // joined the CHECK constraint. Idempotent: current tables return at once.
    await repo.migrateMemoryVersionsAction();
    // Clear conflicts_with edges stamped by legacy confirmNew writes (the only
    // edge kept is a supersede link). Runs once, recorded in meta.
    await repo.clearLegacyMemoryConflicts();
    await repo.migrateMemoryRecordsInjectTracking();
    // Record every applied schema version (idempotent, one meta row each).
    // FLEET_SCHEMA_SQL is CREATE TABLE IF NOT EXISTS, so opening a fleet.db
    // written by an older build applies the newer tables in place; stamping
    // each version is what records that this file now carries that DDL.
    for (const version of APPLIED_SCHEMA_VERSIONS) {
      const key = `schema_version:${version}`;
      const existing = (await repo.db.get("SELECT value FROM meta WHERE key=?", key)) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        await repo.db.run("INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)", key, utcnowIso());
      }
    }
    return repo;
  }

  /**
   * v9 rebuild of team_memory_records, in one lock-held transaction (BEGIN
   * IMMEDIATE … COMMIT, rolled back on error). A v8 table keeps NULL
   * workspace_id on expert-home rows and its old table CHECK rejects stamped
   * writes; CREATE TABLE IF NOT EXISTS cannot change either. New tables
   * (already v9) and already-rebuilt tables match neither condition below and
   * return in one cheap SELECT. Tags, links and versions are untouched (they
   * name records by id, which never changes).
   */
  private async migrateMemoryRecordsV9(): Promise<void> {
    const row = (await this.conn().get(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_memory_records'",
    )) as Record<string, unknown> | undefined;
    const sql = typeof row?.["sql"] === "string" ? (row["sql"] as string) : "";
    // The v9 shape names the new column and never the old NULL-only rule.
    if (!sql.includes("workspace_id IS NULL") || sql.includes("owner_workspace_id")) return;
    await this.lock("team-room", async () => {
      const db = this.conn();
      // Versions carry no CHECK to rebuild: a plain ADD COLUMN plus the same
      // owner backfill suffices (ALTER is not re-runnable, so only v8 tables
      // take this path — new tables already have the column).
      await db.exec(`ALTER TABLE team_memory_versions ADD COLUMN owner_workspace_id TEXT`);
      await db.exec(
        `UPDATE team_memory_versions SET owner_workspace_id = home_ref
         WHERE home_kind = 'expert' AND workspace_id IS NULL AND owner_workspace_id IS NULL`,
      );
      await db.exec(`CREATE TABLE team_memory_records_v9 (
        id TEXT PRIMARY KEY,
        -- Nullable like the new DDL: the copy carries legacy NULL-workspace
        -- expert rows, owned by their home expert until backfilled.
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
      await db.exec(`INSERT INTO team_memory_records_v9
        (id, workspace_id, type, title, body, attrs, home_kind, home_ref, priority, pinned,
         status, flag, supersedes, superseded_by, conflicts_with, task_ref, unique_key, author_kind, author_id,
         created_at, updated_at, last_used_at, use_count, version, embedding, owner_workspace_id)
       SELECT id, workspace_id, type, title, body, attrs, home_kind, home_ref, priority, pinned,
         status, flag, supersedes, superseded_by, conflicts_with, task_ref, unique_key, author_kind, author_id,
         created_at, updated_at, last_used_at, use_count, version, embedding,
         CASE WHEN home_kind = 'expert' AND workspace_id IS NULL THEN home_ref ELSE NULL END
       FROM team_memory_records`);
      await db.exec(`DROP TABLE team_memory_records`);
      await db.exec(`ALTER TABLE team_memory_records_v9 RENAME TO team_memory_records`);
      await db.exec(
        `CREATE INDEX IF NOT EXISTS idx_team_memory_records_home ON team_memory_records(workspace_id, home_kind, home_ref, status)`,
      );
      await db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_team_memory_records_unique_key ON team_memory_records(workspace_id, unique_key)`,
      );
    });
  }

  /**
   * Rebuild team_memory_versions when its action CHECK predates the
   * "conflicts" action (PATCH conflictsWith). SQLite cannot alter a CHECK in
   * place: create the new table, copy every row, drop the old one (which drops
   * its triggers), rename, and recreate the index and insert-only triggers.
   * Idempotent: a table that already names the action returns after one read.
   */
  private async migrateMemoryVersionsAction(): Promise<void> {
    const row = (await this.conn().get(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_memory_versions'",
    )) as Record<string, unknown> | undefined;
    const sql = typeof row?.["sql"] === "string" ? (row["sql"] as string) : "";
    if (sql.length === 0 || sql.includes("'conflicts'")) return;
    await this.lock("team-room", async () => {
      const db = this.conn();
      await db.exec(`CREATE TABLE team_memory_versions_v10 (
        memory_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('create', 'edit', 'pin', 'unpin', 'priority', 'widen', 'approve', 'supersede',
            'retract', 'restore', 'expire', 'purge', 'conflicts')),
        workspace_id TEXT,
        owner_workspace_id TEXT,
        type TEXT NOT NULL,
        home_kind TEXT NOT NULL,
        home_ref TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        title TEXT,
        body TEXT,
        attrs TEXT,
        priority INTEGER NOT NULL,
        pinned INTEGER NOT NULL,
        status TEXT NOT NULL,
        actor_kind TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        at TEXT NOT NULL,
        PRIMARY KEY (memory_id, version)
      )`);
      await db.exec(`INSERT INTO team_memory_versions_v10
        (memory_id, version, action, workspace_id, owner_workspace_id, type, home_kind, home_ref, tags_json,
         title, body, attrs, priority, pinned, status, actor_kind, actor_id, reason, at)
       SELECT memory_id, version, action, workspace_id, owner_workspace_id, type, home_kind, home_ref, tags_json,
         title, body, attrs, priority, pinned, status, actor_kind, actor_id, reason, at
       FROM team_memory_versions`);
      await db.exec(`DROP TABLE team_memory_versions`);
      await db.exec(`ALTER TABLE team_memory_versions_v10 RENAME TO team_memory_versions`);
      await db.exec(
        `CREATE INDEX IF NOT EXISTS idx_team_memory_versions_feed ON team_memory_versions(workspace_id, type, at)`,
      );
      await db.exec(`CREATE TRIGGER IF NOT EXISTS team_memory_versions_no_delete BEFORE DELETE ON team_memory_versions BEGIN
        SELECT RAISE(ABORT, 'team_memory_versions is INSERT-ONLY');
      END`);
      await db.exec(`CREATE TRIGGER IF NOT EXISTS team_memory_versions_purge_only BEFORE UPDATE ON team_memory_versions
        WHEN (NEW.title IS NOT OLD.title AND NEW.title IS NOT NULL
                AND NOT (length(CAST(NEW.title AS BLOB)) = length(CAST(OLD.title AS BLOB)) AND trim(NEW.title, '#') = ''))
            OR (NEW.body IS NOT OLD.body AND NEW.body IS NOT NULL
                AND NOT (length(CAST(NEW.body AS BLOB)) = length(CAST(OLD.body AS BLOB)) AND trim(NEW.body, '#') = ''))
            OR (NEW.attrs IS NOT OLD.attrs AND NEW.attrs IS NOT NULL
                AND NOT (length(CAST(NEW.attrs AS BLOB)) = length(CAST(OLD.attrs AS BLOB)) AND trim(NEW.attrs, '#') = ''))
            OR NEW.memory_id IS NOT OLD.memory_id OR NEW.version IS NOT OLD.version OR NEW.action IS NOT OLD.action
            OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.owner_workspace_id IS NOT OLD.owner_workspace_id OR NEW.type IS NOT OLD.type
            OR NEW.home_kind IS NOT OLD.home_kind OR NEW.home_ref IS NOT OLD.home_ref OR NEW.tags_json IS NOT OLD.tags_json
            OR NEW.priority IS NOT OLD.priority OR NEW.pinned IS NOT OLD.pinned OR NEW.status IS NOT OLD.status
            OR NEW.actor_kind IS NOT OLD.actor_kind OR NEW.actor_id IS NOT OLD.actor_id
            OR NEW.reason IS NOT OLD.reason OR NEW.at IS NOT OLD.at
        BEGIN
            SELECT RAISE(ABORT, 'team_memory_versions is INSERT-ONLY except purge');
        END`);
    });
  }

  /**
   * One-time migration: drop conflicts_with edges stamped by legacy
   * confirmNew writes. A supersede link ([supersedes]) is kept; every other
   * edge is cleared. The meta marker is written in the same transaction, even
   * with nothing to clear, so edges set later through PATCH survive restarts.
   * Version rows are untouched.
   */
  private async clearLegacyMemoryConflicts(): Promise<void> {
    const key = "migration:clear_legacy_memory_conflicts";
    const done = async (): Promise<boolean> =>
      Boolean(await this.conn().get("SELECT value FROM meta WHERE key=?", key));
    if (await done()) return;
    await this.lock("team-room", async () => {
      // Re-check under the write lock: another process may have just run it.
      if (await done()) return;
      const db = this.conn();
      const rows = (await db.all(
        "SELECT id, supersedes, conflicts_with FROM team_memory_records WHERE conflicts_with IS NOT NULL AND conflicts_with <> '[]'",
      )) as Record<string, unknown>[];
      for (const row of rows) {
        const supersedes = (row["supersedes"] as string | null) ?? null;
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(String(row["conflicts_with"]));
        } catch {
          parsed = null;
        }
        const keep =
          supersedes !== null &&
          Array.isArray(parsed) &&
          parsed.length === 1 &&
          parsed[0] === supersedes;
        if (!keep)
          await db.run(
            "UPDATE team_memory_records SET conflicts_with = '[]' WHERE id = ?",
            String(row["id"]),
          );
      }
      await db.run("INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)", key, utcnowIso());
    });
  }

  /**
   * Additive migration for injection tracking columns (M-1353). Existing v8/v9
   * tables gain nullable `last_injected_at` and defaulted `inject_count` via
   * ALTER TABLE. Uses sqlite_master instead of pragma_table_info to avoid
   * poisoning the Turso connection (see migrateMemoryRecordsV9).
   */
  private async migrateMemoryRecordsInjectTracking(): Promise<void> {
    const row = (await this.conn().get(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'team_memory_records'",
    )) as Record<string, unknown> | undefined;
    const sql = typeof row?.["sql"] === "string" ? (row["sql"] as string) : "";
    if (!sql) return;
    const missingLastInjected = !sql.includes("last_injected_at");
    const missingInjectCount = !sql.includes("inject_count");
    if (!missingLastInjected && !missingInjectCount) return;
    await this.lock("team-room", async () => {
      const db = this.conn();
      if (missingLastInjected) {
        await db.exec(`ALTER TABLE team_memory_records ADD COLUMN last_injected_at TEXT`);
      }
      if (missingInjectCount) {
        await db.exec(
          `ALTER TABLE team_memory_records ADD COLUMN inject_count INTEGER NOT NULL DEFAULT 0`,
        );
      }
    });
  }

  /**
   * The Team Room seam (contract §2). Every statement goes through this
   * repository's connection; writes are wrapped in lock() by the caller.
   */
  teamDb(): TeamDb {
    return {
      get: async (sql, ...params) =>
        (await this.conn().get(sql, ...params)) as Record<string, unknown> | undefined,
      all: async (sql, ...params) =>
        (await this.conn().all(sql, ...params)) as Record<string, unknown>[],
      run: async (sql, ...params) => {
        await this.conn().run(sql, ...params);
      },
      transaction: (fn) => this.lock("team-room", fn),
      vacuumInto: (file) =>
        this.serialized(async () => {
          const literal = `'${file.replace(/'/g, "''")}'`;
          await this.conn().exec(`VACUUM INTO ${literal}`);
        }),
      checkpoint: () =>
        this.serialized(async () => {
          await this.conn().exec("PRAGMA wal_checkpoint(TRUNCATE)");
        }),
    };
  }

  get presence(): PresenceService {
    return new PresenceService(this.teamDb());
  }

  async getOwnerPresence(input: { workspaceId: string; now?: unknown }) {
    return this.presence.getOwnerPresence(input);
  }
  async recordHeartbeat(input: {
    workspaceId: string;
    actorRef: string;
    isOwner: boolean;
    clientId: string;
    surface: string;
    now?: unknown;
  }) {
    return this.presence.recordHeartbeat(input);
  }

  async close(): Promise<void> {
    if (this.db) {
      await this.db.close();
      this.db = null;
    }
  }

  private conn(): Database {
    if (!this.db) throw new StateError("repository is closed");
    return this.db;
  }

  /**
   * BEGIN IMMEDIATE with bounded retry-with-backoff.
   *
   * Python honors busy_timeout=5000 and WAITS on a contended ledger; Turso
   * 0.7.2 fresh connects fail fast on busy|locked instead (the PRAGMA is set
   * but not honored for the initial lock grab). Without this retry, TS tool
   * calls error wherever Python waits — the failure mode that matters in the
   * M3 dual-alive window with both backends on one DB. Total budget ~5s to
   * match Python's observable behavior; afterwards the ORIGINAL (last busy)
   * error is thrown, never synthesized. Non-busy errors throw immediately.
   */
  private static async beginImmediateWithRetry(db: Database): Promise<void> {
    const budgetMs = 5000;
    const deadline = Date.now() + budgetMs;
    let backoffMs = 20;
    let lastError: unknown = null;
    for (;;) {
      try {
        await db.exec("BEGIN IMMEDIATE");
        return;
      } catch (exc) {
        if (!/busy|locked/i.test((exc as Error)?.message ?? String(exc))) throw exc;
        lastError = exc;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw lastError;
        await new Promise((r) => setTimeout(r, Math.min(backoffMs, remaining)));
        backoffMs = Math.min(250, Math.floor(backoffMs * 1.5));
      }
    }
  }

  /** Runs fn holding the repository mutex, with no BEGIN (for VACUUM and friends). */
  private async serialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async lock<T>(_name: string, fn: () => Promise<T>): Promise<T> {
    // Nested lock on the same repo inside an open transaction: SAVEPOINT,
    // mirroring Python Store.lock's inner arm (RELEASE / ROLLBACK TO +
    // RELEASE). The name is advisory only in SQL mode, as in Python.
    if (this.txContext.getStore() === true) {
      const db = this.conn();
      await db.exec("SAVEPOINT store_lock");
      try {
        const out = await fn();
        await db.exec("RELEASE SAVEPOINT store_lock");
        return out;
      } catch (exc) {
        try {
          await db.exec("ROLLBACK TO SAVEPOINT store_lock");
          await db.exec("RELEASE SAVEPOINT store_lock");
        } catch {
          /* best-effort, mirrors Python's except-pass */
        }
        throw exc;
      }
    }
    // Outermost boundary: intra-process serialization via the mutex plus
    // cross-process exclusion via BEGIN IMMEDIATE on the single connection
    // (mirrors Python Store.lock's SQL mode: BEGIN IMMEDIATE, commit on
    // success, rollback on error). Every lock body — saveTrack's
    // DELETE-then-N-INSERTs, turn read-compute-write triples — is atomic.
    const prev = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const db = this.conn();
      await TursoRepository.beginImmediateWithRetry(db);
      try {
        const out = await this.txContext.run(true, fn);
        await db.exec("COMMIT");
        return out;
      } catch (exc) {
        try {
          await db.exec("ROLLBACK");
        } catch {
          /* best-effort, mirrors Python's except-pass */
        }
        throw exc;
      }
    } finally {
      release();
    }
  }

  projectFile(projectId: string): string {
    return path.join(this.root, "projects", projectId, "project.json");
  }

  async writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
    // Always file-based (mirrors Store.write_json_atomic: tmp + os.replace,
    // json.dumps(indent=2) + "\n"). Used for sidecar files even in SQL mode.
    const { mkdirSync, writeFileSync, renameSync } = await import("node:fs");
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf-8");
    renameSync(tmp, filePath);
  }

  // -- projects --

  async createProject(
    name: string,
    repos?: Record<string, unknown>[] | string[] | null,
    harness = "omp",
    system = false,
  ): Promise<Project> {
    const slug = slugify(name);
    if (slug.trim().toLowerCase() === SYSTEM_PROJECT_SLUG && !system) {
      throw new StateError(
        `project slug ${pyRepr(slug)} is reserved for the system and may not be ` +
          `user-created (it identifies the ${pyRepr("Orchestration System")} project); pick another name`,
      );
    }
    return this.createProjectInner(name, slug, repos, harness, system);
  }

  private async createProjectInner(
    name: string,
    slug: string,
    repos: Record<string, unknown>[] | string[] | null | undefined,
    harness: string,
    system: boolean,
  ): Promise<Project> {
    const db = this.conn();
    const dup = (await db.get("SELECT id, slug FROM orch_projects WHERE slug=?", slug)) as
      | Record<string, unknown>
      | undefined;
    if (dup) throw new StateError(`project slug already exists: ${slug} (${dup["id"]})`);
    const project: Project = {
      id: newId("p"),
      name,
      slug,
      harness,
      created_at: utcnowIso(),
      system,
      repos: [],
    };
    for (const repo of repos || []) {
      let repoName: string;
      if (repo !== null && typeof repo === "object" && !Array.isArray(repo)) {
        const rec = repo as Record<string, unknown>;
        repoName = "name" in rec ? String(rec["name"]) : pyDictStr(rec);
      } else {
        repoName = String(repo);
      }
      project.repos.push({ name: repoName, validated: false, validated_at: null });
    }
    const reposJson = pyDumps(project.repos);
    await db.run(
      "INSERT INTO orch_projects(id, slug, name, harness, repos, created_at, system) VALUES(?, ?, ?, ?, ?, ?, ?)",
      project.id,
      project.slug,
      project.name,
      project.harness,
      reposJson,
      project.created_at,
      project.system ? 1 : 0,
    );
    await this.appendEvent(
      {
        ts: utcnowIso(),
        type: "project_created",
        project_id: project.id,
        track_id: null,
        payload: { name, repos: project.repos.map((r) => r.name), system: project.system },
      },
      project.id,
    );
    return project;
  }

  private rowToProject(row: Record<string, unknown>): Project {
    const reposRaw = row["repos"] ? JSON.parse(String(row["repos"])) : [];
    const proj: Project = {
      id: String(row["id"]),
      name: String(row["name"]),
      slug: String(row["slug"]),
      harness: String(row["harness"]),
      created_at: String(row["created_at"]),
      system: Boolean(row["system"] ?? false),
      repos: [],
    };
    proj.repos = (reposRaw as Record<string, unknown>[]).map((r) => ({
      name: String(r["name"] ?? ""),
      validated: Boolean(r["validated"] ?? false),
      validated_at: (r["validated_at"] as string | null) ?? null,
    }));
    return proj;
  }

  async getProject(projectId: string): Promise<Project> {
    const row = (await this.conn().get("SELECT * FROM orch_projects WHERE id=?", projectId)) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new StateError(`not found: ${this.projectFile(projectId)}`);
    return this.rowToProject(row);
  }

  async findProjectBySlug(slug: string): Promise<Project | null> {
    const target = String(slug || "").trim();
    if (!target) return null;
    const row = (await this.conn().get("SELECT * FROM orch_projects WHERE slug=?", target)) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.rowToProject(row);
  }

  async findSystemProject(slug: string): Promise<Project | null> {
    const project = await this.findProjectBySlug(slug);
    if (!project || !project.system) return null;
    return project;
  }

  async listProjects(): Promise<Project[]> {
    const rows = (await this.conn().all(
      "SELECT * FROM orch_projects ORDER BY created_at ASC",
    )) as Record<string, unknown>[];
    const out: Project[] = [];
    for (const row of rows) {
      try {
        out.push(this.rowToProject(row));
      } catch {
        /* skip corrupt rows */
      }
    }
    return out;
  }

  // -- tracks --

  async createTrack(
    projectId: string,
    epic: string,
    goal: string,
    repo = "",
    branch = "",
  ): Promise<Track> {
    await this.getProject(projectId);
    const cleanEpic = String(epic).trim();
    const cleanGoal = String(goal).trim();
    if (!cleanEpic || !cleanGoal) throw new StateError("must be a non-empty string");
    const now = utcnowIso();
    const track: Track = {
      id: newId("t"),
      project_id: projectId,
      epic: cleanEpic,
      goal: cleanGoal,
      repo,
      branch,
      status: "active",
      leader: null,
      heartbeats: defaultHeartbeatBinding(),
      workers: [],
      queue: [],
      handoff: defaultHandoff(),
      turn_count: 0,
      created_at: now,
      updated_at: now,
      overrides: {},
      overrides_provenance: {},
    };
    const db = this.conn();
    await db.run(
      `INSERT INTO orch_tracks(id, project_id, epic, goal, repo, branch, status, leader_binding, heartbeats, handoff, overrides, overrides_provenance, turn_count, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      track.id,
      track.project_id,
      track.epic,
      track.goal,
      track.repo,
      track.branch,
      track.status,
      null,
      pyDumps(track.heartbeats),
      pyDumps(track.handoff),
      pyDumps(track.overrides),
      pyDumps(track.overrides_provenance),
      track.turn_count,
      track.created_at,
      track.updated_at,
    );
    await this.appendEvent(
      {
        ts: utcnowIso(),
        type: "track_created",
        project_id: projectId,
        track_id: track.id,
        payload: { epic, repo, branch },
      },
      projectId,
    );
    return track;
  }

  async saveTrack(track: Track): Promise<void> {
    track.updated_at = utcnowIso();
    const db = this.conn();
    const leaderJson = track.leader ? pyDumps(track.leader) : null;
    const heartbeatsJson = track.heartbeats
      ? pyDumps(track.heartbeats)
      : pyDumps({ checkup_id: null, deep_id: null, confirmed_at: null });
    const handoffJson = track.handoff ? pyDumps(track.handoff) : pyDumps({ state: "none" });
    await db.run(
      `INSERT INTO orch_tracks(id, project_id, epic, goal, repo, branch, status, leader_binding, heartbeats, handoff, overrides, overrides_provenance, turn_count, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         epic=excluded.epic, goal=excluded.goal, repo=excluded.repo, branch=excluded.branch,
         status=excluded.status, leader_binding=excluded.leader_binding, heartbeats=excluded.heartbeats,
         handoff=excluded.handoff, overrides=excluded.overrides, overrides_provenance=excluded.overrides_provenance,
         turn_count=excluded.turn_count, updated_at=excluded.updated_at`,
      track.id,
      track.project_id,
      track.epic,
      track.goal,
      track.repo,
      track.branch,
      track.status,
      leaderJson,
      heartbeatsJson,
      handoffJson,
      pyDumps(track.overrides || {}),
      pyDumps(track.overrides_provenance || {}),
      track.turn_count,
      track.created_at,
      track.updated_at,
    );
    await db.run("DELETE FROM orch_tasks WHERE track_id=?", track.id);
    for (const item of track.queue) {
      await db.run(
        `INSERT INTO orch_tasks(id, track_id, project_id, title, detail, gate, status, progress, assignee, added_at, updated_at, note, detail_amendments)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        item.id,
        track.id,
        track.project_id,
        item.title,
        item.detail,
        item.gate,
        item.status,
        item.progress,
        item.assignee,
        item.added_at,
        item.updated_at,
        item.note,
        encodeAmendments(item.detail_amendments),
      );
    }
    await db.run("DELETE FROM orch_workers WHERE track_id=?", track.id);
    for (const w of track.workers) {
      const evalJson = w.evaluation ? pyDumps(w.evaluation) : null;
      const telemetryJson =
        w.evaluation && w.evaluation.telemetry ? pyDumps(w.evaluation.telemetry) : null;
      await db.run(
        `INSERT INTO orch_workers(track_id, agent_id, role, model, dispatched_at, status, evaluation, telemetry)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        track.id,
        w.agent_id,
        w.role,
        w.model,
        w.dispatched_at,
        w.status,
        evalJson,
        telemetryJson,
      );
    }
  }

  private trackRowToModel(
    row: Record<string, unknown>,
    tasks: Record<string, unknown>[] | null,
    workers: Record<string, unknown>[] | null,
  ): Track {
    return coerceTrackFull({
      id: row["id"],
      project_id: row["project_id"],
      epic: row["epic"],
      goal: row["goal"],
      repo: row["repo"],
      branch: row["branch"],
      status: row["status"],
      leader: jload(row["leader_binding"]),
      heartbeats: jload(row["heartbeats"]),
      handoff: jload(row["handoff"]),
      overrides: jload(row["overrides"]),
      overrides_provenance: jload(row["overrides_provenance"]),
      workers: workers ?? [],
      queue: tasks ?? [],
      turn_count: row["turn_count"],
      created_at: row["created_at"],
      updated_at: row["updated_at"],
    });
  }

  async getTrack(trackId: string): Promise<Track> {
    const db = this.conn();
    const row = (await db.get("SELECT * FROM orch_tracks WHERE id=?", trackId)) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new StateError(`track not found: ${trackId}`);
    const taskRows = (await db.all(
      "SELECT * FROM orch_tasks WHERE track_id=? ORDER BY added_at ASC",
      trackId,
    )) as Record<string, unknown>[];
    const tasks = taskRows.map((tr) => ({
      id: tr["id"],
      title: tr["title"],
      detail: tr["detail"],
      gate: tr["gate"],
      status: tr["status"],
      progress: Number(tr["progress"] ?? 0),
      assignee: tr["assignee"],
      added_at: tr["added_at"],
      updated_at: tr["updated_at"],
      note: (tr["note"] as string) || "",
      detail_amendments: decodeAmendments(tr["detail_amendments"]),
    }));
    const workerRows = (await db.all(
      "SELECT * FROM orch_workers WHERE track_id=? ORDER BY dispatched_at ASC",
      trackId,
    )) as Record<string, unknown>[];
    const workers = workerRows.map((wr) => ({
      agent_id: wr["agent_id"],
      role: wr["role"],
      model: wr["model"],
      dispatched_at: wr["dispatched_at"],
      status: wr["status"],
      evaluation: wr["evaluation"] ? JSON.parse(String(wr["evaluation"])) : null,
    }));
    return this.trackRowToModel(row, tasks, workers);
  }

  async listTracks(projectId?: string | null): Promise<Track[]> {
    const db = this.conn();
    const rows = (
      projectId
        ? await db.all(
            "SELECT * FROM orch_tracks WHERE project_id=? ORDER BY created_at ASC",
            projectId,
          )
        : await db.all("SELECT * FROM orch_tracks ORDER BY created_at ASC")
    ) as Record<string, unknown>[];
    if (rows.length === 0) return [];
    // One batched tasks query + one batched workers query (chunked to stay
    // under the SQLite variable limit), grouped by track_id in memory.
    // Output shape identical to the former per-track loop.
    const ids = rows.map((row) => String(row["id"]));
    const taskRows: Record<string, unknown>[] = [];
    const workerRows: Record<string, unknown>[] = [];
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const placeholders = chunk.map(() => "?").join(",");
      taskRows.push(
        ...((await db.all(
          `SELECT * FROM orch_tasks WHERE track_id IN (${placeholders}) ORDER BY added_at ASC`,
          ...chunk,
        )) as Record<string, unknown>[]),
      );
      workerRows.push(
        ...((await db.all(
          `SELECT * FROM orch_workers WHERE track_id IN (${placeholders}) ORDER BY dispatched_at ASC`,
          ...chunk,
        )) as Record<string, unknown>[]),
      );
    }
    const tasksByTrack = new Map<string, Record<string, unknown>[]>();
    for (const tr of taskRows) {
      const tid = String(tr["track_id"]);
      const list = tasksByTrack.get(tid);
      if (list) list.push(tr);
      else tasksByTrack.set(tid, [tr]);
    }
    const workersByTrack = new Map<string, Record<string, unknown>[]>();
    for (const wr of workerRows) {
      const tid = String(wr["track_id"]);
      const list = workersByTrack.get(tid);
      if (list) list.push(wr);
      else workersByTrack.set(tid, [wr]);
    }
    const out: Track[] = [];
    for (const row of rows) {
      try {
        const tid = String(row["id"]);
        const tasks = (tasksByTrack.get(tid) ?? []).map((tr) => ({
          id: tr["id"],
          title: tr["title"],
          detail: tr["detail"],
          gate: tr["gate"],
          status: tr["status"],
          progress: Number(tr["progress"] ?? 0),
          assignee: tr["assignee"],
          added_at: tr["added_at"],
          updated_at: tr["updated_at"],
          note: (tr["note"] as string) || "",
          detail_amendments: decodeAmendments(tr["detail_amendments"]),
        }));
        const workers = (workersByTrack.get(tid) ?? []).map((wr) => ({
          agent_id: wr["agent_id"],
          role: wr["role"],
          model: wr["model"],
          dispatched_at: wr["dispatched_at"],
          status: wr["status"],
          evaluation: wr["evaluation"] ? JSON.parse(String(wr["evaluation"])) : null,
        }));
        out.push(this.trackRowToModel(row, tasks, workers));
      } catch {
        /* skip corrupt rows */
      }
    }
    return out;
  }

  // -- events --

  async appendEvent(event: FleetEvent, projectId: string): Promise<void> {
    await this.conn().run(
      "INSERT INTO orch_events(project_id, track_id, type, ts, payload) VALUES(?, ?, ?, ?, ?)",
      projectId,
      event.track_id,
      event.type,
      event.ts,
      pyDumps(event.payload),
    );
  }

  async readEvents(projectId: string): Promise<Record<string, unknown>[]> {
    const rows = (await this.conn().all(
      "SELECT project_id, track_id, type, ts, payload FROM orch_events WHERE project_id=? ORDER BY ts ASC, id ASC",
      projectId,
    )) as Record<string, unknown>[];
    return rows.map((row) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = row["payload"]
          ? (JSON.parse(String(row["payload"])) as Record<string, unknown>)
          : {};
        if (payload === null || typeof payload !== "object" || Array.isArray(payload)) payload = {};
      } catch {
        payload = {};
      }
      return {
        project_id: row["project_id"],
        track_id: row["track_id"],
        type: row["type"],
        ts: row["ts"],
        payload,
      };
    });
  }

  // -- decisions --

  async appendDecision(decision: Decision, projectId: string): Promise<void> {
    await this.conn().run(
      "INSERT INTO orch_decisions(id, project_id, track_id, ts, decision, rationale, source, irreversible, author, payload) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      decision.id,
      projectId,
      decision.track_id,
      decision.ts,
      decision.decision,
      decision.rationale,
      decision.source,
      decision.irreversible ? 1 : 0,
      decision.author,
      pyDumps(decision),
    );
  }

  async readDecisions(projectId: string): Promise<Record<string, unknown>[]> {
    const rows = (await this.conn().all(
      "SELECT payload FROM orch_decisions WHERE project_id=? ORDER BY ts ASC, id ASC",
      projectId,
    )) as Record<string, unknown>[];
    const out: Record<string, unknown>[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(String(row["payload"])));
      } catch {
        /* skip corrupt rows */
      }
    }
    return out;
  }

  // -- turns --

  async nextTurnNumber(projectId: string, trackId: string): Promise<number> {
    const row = (await this.conn().get(
      "SELECT COALESCE(MAX(n), 0) as mx FROM orch_turns WHERE project_id=? AND track_id=?",
      projectId,
      trackId,
    )) as Record<string, unknown> | undefined;
    const mx = row && row["mx"] !== null && row["mx"] !== undefined ? Number(row["mx"]) : 0;
    return mx + 1;
  }

  async saveTurn(projectId: string, trackId: string, delta: TurnDelta): Promise<void> {
    const raw = pyDumps(delta);
    await this.conn().run(
      `INSERT INTO orch_turns(n, project_id, track_id, ts, summary, status, done, next, blockers, decisions, knowledge, author_agent, author_model, raw)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      delta.n,
      projectId,
      trackId,
      delta.ts,
      delta.summary,
      delta.status,
      pyDumps(delta.done),
      pyDumps(delta.next),
      pyDumps(delta.blockers),
      pyDumps(delta.decisions),
      pyDumps(delta.knowledge),
      delta.author_agent,
      delta.author_model,
      raw,
    );
  }

  async readTurns(projectId: string, trackId: string): Promise<Record<string, unknown>[]> {
    const rows = (await this.conn().all(
      "SELECT raw FROM orch_turns WHERE project_id=? AND track_id=? ORDER BY n ASC",
      projectId,
      trackId,
    )) as Record<string, unknown>[];
    return rows.map((row) => {
      try {
        return JSON.parse(String(row["raw"]));
      } catch (exc) {
        throw new StateError(`corrupt turn: ${(exc as Error).message}`);
      }
    });
  }

  // -- bounded reads --

  private boundedSelect(
    table: string,
    columns: string,
    projectId: string,
    filter: RowFilter | null,
    order: string,
    limit: number,
    offset: number,
  ): Promise<Record<string, unknown>[]> {
    const [whereSql, whereParams] = filterWhere(filter);
    const clauses = ["project_id = ?"];
    const params: unknown[] = [projectId];
    if (whereSql) {
      clauses.push(whereSql);
      params.push(...whereParams);
    }
    const sql = `SELECT ${columns} FROM ${table} WHERE ${clauses.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`;
    params.push(Math.max(0, Math.trunc(limit)), Math.max(0, Math.trunc(offset)));
    return this.conn().all(sql, ...params) as Promise<Record<string, unknown>[]>;
  }

  private clampLimit(v: unknown, dflt: number): number {
    try {
      return Math.max(1, pyInt(v as number));
    } catch {
      return dflt;
    }
  }

  private clampOffset(v: unknown): number {
    try {
      return Math.max(0, pyInt(v as number));
    } catch {
      return 0;
    }
  }

  async tailEvents(
    projectId: string,
    limit: number,
    offset: number,
    filter: RowFilter | null,
  ): Promise<Record<string, unknown>[]> {
    const rows = await this.boundedSelect(
      "orch_events",
      EVENT_COLUMNS,
      projectId,
      filter,
      "ts DESC, id DESC",
      this.clampLimit(limit, 50),
      this.clampOffset(offset),
    );
    return rows.map(eventFromRow);
  }

  async tailDecisions(
    projectId: string,
    limit: number,
    offset: number,
    filter: RowFilter | null,
  ): Promise<Record<string, unknown>[]> {
    const rows = await this.boundedSelect(
      "orch_decisions",
      DECISION_COLUMNS,
      projectId,
      filter,
      "ts DESC, id DESC",
      this.clampLimit(limit, 50),
      this.clampOffset(offset),
    );
    return rows.map(decisionFromRow);
  }

  async streamDecisions(
    projectId: string,
    filter: RowFilter | null,
  ): Promise<Record<string, unknown>[]> {
    const [whereSql, whereParams] = filterWhere(filter);
    const clauses = ["project_id = ?"];
    const params: unknown[] = [projectId];
    if (whereSql) {
      clauses.push(whereSql);
      params.push(...whereParams);
    }
    const rows = (await this.conn().all(
      `SELECT ${DECISION_COLUMNS} FROM orch_decisions WHERE ${clauses.join(" AND ")} ORDER BY ts ASC, id ASC`,
      ...params,
    )) as Record<string, unknown>[];
    return rows.map(decisionFromRow);
  }

  async resolveTurnNumberAt(
    projectId: string,
    trackId: string,
    since: string,
  ): Promise<number | null> {
    const rows = (await this.conn().all(
      "SELECT n, ts FROM orch_turns WHERE project_id=? AND track_id=? ORDER BY n ASC",
      projectId,
      trackId,
    )) as Record<string, unknown>[];
    for (const row of rows) {
      if (String(row["ts"] || "") >= since) return Number(row["n"]);
    }
    return null;
  }

  async readTurnsPaged(
    projectId: string,
    trackId: string,
    limit: number,
    offset: number,
    since?: string | null,
  ): Promise<Record<string, unknown>[]> {
    let lim: number;
    try {
      lim = pyInt(limit);
    } catch {
      lim = 10;
    }
    lim = Math.max(1, Math.min(100, lim));
    let off: number;
    try {
      off = pyInt(offset);
    } catch {
      off = 0;
    }
    off = Math.max(0, off);
    let minN: number | null = null;
    if (since) {
      minN = await this.resolveTurnNumberAt(projectId, trackId, since);
      if (minN === null) return [];
    }
    const clauses = ["project_id = ?", "track_id = ?"];
    const args: unknown[] = [projectId, trackId];
    if (minN !== null) {
      clauses.push("n >= ?");
      args.push(minN);
    }
    const rows = (await this.conn().all(
      `SELECT raw FROM orch_turns WHERE ${clauses.join(" AND ")} ORDER BY n DESC LIMIT ? OFFSET ?`,
      ...args,
      lim,
      off,
    )) as Record<string, unknown>[];
    return rows.map((row) => {
      try {
        return JSON.parse(String(row["raw"]));
      } catch (exc) {
        throw new StateError(`corrupt turn json: ${(exc as Error).message}`);
      }
    });
  }

  async eventsBytes(projectId: string): Promise<number> {
    const row = (await this.conn().get(
      "SELECT COALESCE(SUM(LENGTH(payload) + LENGTH(type) + LENGTH(ts)), 0) as sz FROM orch_events WHERE project_id=?",
      projectId,
    )) as Record<string, unknown> | undefined;
    return row && row["sz"] !== null && row["sz"] !== undefined ? Number(row["sz"]) : 0;
  }

  async decisionsBytes(projectId: string): Promise<number> {
    const row = (await this.conn().get(
      "SELECT COALESCE(SUM(LENGTH(payload)), 0) as sz FROM orch_decisions WHERE project_id=?",
      projectId,
    )) as Record<string, unknown> | undefined;
    return row && row["sz"] !== null && row["sz"] !== undefined ? Number(row["sz"]) : 0;
  }

  // -- suggestions --

  async readSuggestions(projectId: string): Promise<Record<string, unknown>[]> {
    const rows = (await this.conn().all(
      "SELECT * FROM orch_suggestions WHERE project_id=? ORDER BY created_at ASC",
      projectId,
    )) as Record<string, unknown>[];
    const out: Record<string, unknown>[] = [];
    for (const row of rows) {
      try {
        out.push({
          id: row["id"],
          track_id: row["track_id"],
          project_id: row["project_id"],
          agent_id: row["agent_id"],
          kind: row["kind"],
          title: row["title"],
          body: row["body"],
          tags: row["tags"] ? JSON.parse(String(row["tags"])) : [],
          status: row["status"],
          slug: row["slug"],
          created_at: row["created_at"],
          reviewed_at: row["reviewed_at"],
          reviewer: row["reviewer"],
          note: row["note"],
          result: row["result"] ? JSON.parse(String(row["result"])) : {},
        });
      } catch {
        /* skip corrupt rows */
      }
    }
    return out;
  }

  async writeSuggestions(projectId: string, suggestions: Record<string, unknown>[]): Promise<void> {
    const db = this.conn();
    await db.run("DELETE FROM orch_suggestions WHERE project_id=?", projectId);
    for (const s of suggestions) {
      await db.run(
        `INSERT INTO orch_suggestions(id, track_id, project_id, agent_id, kind, title, body, tags, status, slug, created_at, reviewed_at, reviewer, note, result)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        s["id"],
        s["track_id"],
        s["project_id"],
        s["agent_id"],
        s["kind"],
        s["title"],
        s["body"],
        pyDumps(s["tags"] || []),
        s["status"],
        s["slug"],
        s["created_at"],
        s["reviewed_at"],
        s["reviewer"],
        (s["note"] as string) || "",
        pyDumps(s["result"] || {}),
      );
    }
  }

  // -- model evaluations --

  async readModelEvaluations(projectId: string): Promise<Record<string, unknown>[]> {
    const rows = (await this.conn().all(
      "SELECT * FROM orch_model_evaluations WHERE project_id=? ORDER BY evaluated_at ASC",
      projectId,
    )) as Record<string, unknown>[];
    const out: Record<string, unknown>[] = [];
    for (const row of rows) {
      try {
        out.push({
          id: row["id"],
          track_id: row["track_id"],
          project_id: row["project_id"],
          agent_id: row["agent_id"],
          model: row["model"],
          scores: row["scores"] ? JSON.parse(String(row["scores"])) : {},
          task_complexity: row["task_complexity"],
          task_size: row["task_size"],
          telemetry: row["telemetry"] ? JSON.parse(String(row["telemetry"])) : null,
          notes: (row["notes"] as string) || "",
          reviewer: row["reviewer"],
          evaluated_at: row["evaluated_at"],
          history: row["history"] ? JSON.parse(String(row["history"])) : [],
        });
      } catch {
        /* skip corrupt rows */
      }
    }
    return out;
  }

  async writeModelEvaluations(
    projectId: string,
    evaluations: Record<string, unknown>[],
  ): Promise<void> {
    const db = this.conn();
    await db.run("DELETE FROM orch_model_evaluations WHERE project_id=?", projectId);
    for (const e of evaluations) {
      await db.run(
        `INSERT INTO orch_model_evaluations(id, track_id, project_id, agent_id, model, scores, task_complexity, task_size, telemetry, notes, reviewer, evaluated_at, history)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        e["id"],
        e["track_id"],
        e["project_id"],
        e["agent_id"],
        e["model"],
        pyDumps(e["scores"] || {}),
        orZeroInt(e["task_complexity"]),
        orZeroInt(e["task_size"]),
        e["telemetry"] !== null && e["telemetry"] !== undefined ? pyDumps(e["telemetry"]) : null,
        (e["notes"] as string) || "",
        (e["reviewer"] as string) || "",
        (e["evaluated_at"] as string) || "",
        pyDumps(e["history"] || []),
      );
    }
  }

  // -- team domain (LLM-Agents-Orchestration#70) ------------------------------
  // Teams/seats/sessions are their own tables with no FK onto orch_tasks or
  // orch_workers, so none of this is disturbed by saveTrack()'s rewrite of
  // those rows. Reads are deterministic (explicit ORDER BY) because the tools
  // surface seat order and the pool order to callers.

  async createTeam(team: TeamRow, seats: SeatRow[]): Promise<void> {
    const db = this.conn();
    await db.run(
      "INSERT INTO teams(id, name, mission, created_at) VALUES(?, ?, ?, ?)",
      team.id,
      team.name,
      team.mission,
      team.created_at,
    );
    for (const seat of seats) {
      await db.run(
        `INSERT INTO seats(team_id, seat, role, tier, first_mate, persona_md)
         VALUES(?, ?, ?, ?, ?, ?)`,
        seat.team_id,
        seat.seat,
        seat.role,
        seat.tier,
        seat.first_mate,
        seat.persona_md,
      );
    }
  }

  async getTeam(teamId: string): Promise<TeamRow | null> {
    const row = (await this.conn().get(
      "SELECT id, name, mission, created_at FROM teams WHERE id=?",
      teamId,
    )) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row["id"]),
      name: String(row["name"]),
      mission: String(row["mission"] ?? ""),
      created_at: String(row["created_at"]),
    };
  }

  async listTeams(): Promise<TeamRow[]> {
    const rows = (await this.conn().all(
      "SELECT id, name, mission, created_at FROM teams ORDER BY created_at, id",
    )) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r["id"]),
      name: String(r["name"]),
      mission: String(r["mission"] ?? ""),
      created_at: String(r["created_at"]),
    }));
  }

  async addTeamTrack(teamId: string, trackId: string): Promise<void> {
    await this.conn().run(
      "INSERT OR IGNORE INTO team_tracks(team_id, track_id) VALUES(?, ?)",
      teamId,
      trackId,
    );
  }

  async listTeamTracks(teamId: string): Promise<string[]> {
    // rowid order = the order tracks were attached, so a multi-track team
    // resolves its bootstrap track the same way on every call.
    const rows = (await this.conn().all(
      "SELECT track_id FROM team_tracks WHERE team_id=? ORDER BY rowid",
      teamId,
    )) as Record<string, unknown>[];
    return rows.map((r) => String(r["track_id"]));
  }

  async listSeats(teamId: string): Promise<SeatRow[]> {
    const rows = (await this.conn().all(
      "SELECT team_id, seat, role, tier, first_mate, persona_md FROM seats WHERE team_id=? ORDER BY seat",
      teamId,
    )) as Record<string, unknown>[];
    return rows.map(rowToSeat);
  }

  async getSeat(teamId: string, seat: string): Promise<SeatRow | null> {
    const row = await this.conn().get(
      "SELECT team_id, seat, role, tier, first_mate, persona_md FROM seats WHERE team_id=? AND seat=?",
      teamId,
      seat,
    );
    return row ? rowToSeat(row as Record<string, unknown>) : null;
  }

  async startSeatSession(session: SeatSessionRow, exclusive: boolean): Promise<void> {
    const db = this.conn();
    await this.lock(`seat-${session.team_id}-${session.seat}`, async () => {
      if (exclusive) {
        // A first-mate seat is a single identity: the new binding supersedes
        // the previous one. The closed row stays as history (end_reason records
        // why), which is what team_resolve reads 'live' against.
        await db.run(
          `UPDATE seat_sessions SET ended_at=?, end_reason='replaced'
           WHERE team_id=? AND seat=? AND ended_at IS NULL`,
          session.started_at,
          session.team_id,
          session.seat,
        );
      }
      await db.run(
        `INSERT INTO seat_sessions(team_id, seat, agent_id, model, started_at, ended_at, end_reason)
         VALUES(?, ?, ?, ?, ?, NULL, '')`,
        session.team_id,
        session.seat,
        session.agent_id,
        session.model,
        session.started_at,
      );
    });
  }

  async listLiveSeatSessions(teamId: string): Promise<SeatSessionRow[]> {
    const rows = (await this.conn().all(
      `SELECT team_id, seat, agent_id, model, started_at, ended_at, end_reason
       FROM seat_sessions WHERE team_id=? AND ended_at IS NULL ORDER BY started_at, agent_id`,
      teamId,
    )) as Record<string, unknown>[];
    return rows.map(rowToSeatSession);
  }

  async listLiveSeatSessionsForSeat(seat: string): Promise<SeatSessionRow[]> {
    const rows = (await this.conn().all(
      `SELECT team_id, seat, agent_id, model, started_at, ended_at, end_reason
       FROM seat_sessions WHERE seat=? AND ended_at IS NULL ORDER BY started_at, team_id, agent_id`,
      seat,
    )) as Record<string, unknown>[];
    return rows.map(rowToSeatSession);
  }
}

function rowToSeat(row: Record<string, unknown>): SeatRow {
  return {
    team_id: String(row["team_id"]),
    seat: String(row["seat"]),
    role: String(row["role"] ?? ""),
    tier: String(row["tier"] ?? ""),
    first_mate: Number(row["first_mate"] ?? 0),
    persona_md: String(row["persona_md"] ?? ""),
  };
}

function rowToSeatSession(row: Record<string, unknown>): SeatSessionRow {
  const ended = row["ended_at"];
  return {
    team_id: String(row["team_id"]),
    seat: String(row["seat"]),
    agent_id: String(row["agent_id"]),
    model: String(row["model"] ?? ""),
    started_at: String(row["started_at"]),
    ended_at: ended === null || ended === undefined ? null : String(ended),
    end_reason: String(row["end_reason"] ?? ""),
  };
}

function orZeroInt(v: unknown): number {
  try {
    if (!v) return 0;
    return pyInt(v);
  } catch {
    return 0;
  }
}

function pyDictStr(rec: Record<string, unknown>): string {
  // str(dict) for a repo entry without a name key (matches CPython str()).
  const parts = Object.entries(rec).map(([k, val]) => `'${k}': ${pyValStr(val)}`);
  return `{${parts.join(", ")}}`;
}

function pyValStr(val: unknown): string {
  if (typeof val === "string") return `'${val}'`;
  if (val === null || val === undefined) return "None";
  if (typeof val === "boolean") return val ? "True" : "False";
  if (typeof val === "number") return String(val);
  if (Array.isArray(val)) return `[${val.map(pyValStr).join(", ")}]`;
  if (typeof val === "object") return pyDictStr(val as Record<string, unknown>);
  return String(val);
}

/** Full-fallback port of Store._track_row_to_model (null/empty/{} JSON cols). */
function coerceTrackFull(raw: Record<string, unknown>): import("../domain/models.js").Track {
  const hbRaw = raw["heartbeats"] as Record<string, unknown> | null;
  const hoRaw = raw["handoff"] as Record<string, unknown> | null;
  const ovRaw = raw["overrides"] as Record<string, unknown> | null;
  const opRaw = raw["overrides_provenance"] as Record<string, unknown> | null;
  const hb = hbRaw && Object.keys(hbRaw).length ? hbRaw : null;
  const ho = hoRaw && Object.keys(hoRaw).length ? hoRaw : null;
  return coerceTrack({
    ...raw,
    heartbeats: Object.assign(
      {
        checkup_id: null,
        deep_id: null,
        confirmed_at: null,
        schedule_id: null,
        orchestrator_checkup_id: null,
        generation_started_at: null,
        digest_last_written_at: null,
        checkup_history: [],
      },
      hb ?? {},
    ),
    handoff: Object.assign(
      {
        state: "none",
        from_agent: null,
        to_agent: null,
        reason: "",
        started_at: null,
        completed_at: null,
      },
      ho ?? {},
    ),
    overrides: ovRaw && Object.keys(ovRaw).length ? ovRaw : {},
    overrides_provenance: opRaw && Object.keys(opRaw).length ? opRaw : {},
  });
}
