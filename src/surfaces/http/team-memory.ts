/**
 * /team/v1/memory — team memory over HTTP (schema v8). Reads are open (loopback
 * and unauthenticated, the caller names the reader's scope). Every mutation
 * derives its actor from the bearer credential in `MOCT_TEAM_TOKENS`
 * (team-auth.ts) and ignores any `actor` in the body; a missing or invalid
 * credential answers 401 before the body is read.
 *
 * Refusals answer {ok:false,code,error[,details]} with the MemoryError status;
 * the code is stable so the client can branch on it. Human-only verbs (restore,
 * purge, settings) are routes here but are not exposed as expert tools.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "./responses.js";
import { sendTeamUnauthorized, type TeamTokenRegistry } from "./team-auth.js";
import {
  MEMORY_HOMES,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MemoryError,
  type HomeKind,
  type MemoryActor,
  type MemoryScope,
  type MemoryStatus,
  type MemoryType,
  type TeamMemoryStore,
} from "../../team-room/memory.js";

type Json = Record<string, unknown>;

function invalid(message: string): MemoryError {
  return new MemoryError(400, "INVALID_INPUT", message);
}

function asObject(body: unknown): Json {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw invalid("body must be a JSON object");
  return body as Json;
}

function optString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw invalid(`${field} must be a string`);
  return value;
}

function reqString(value: unknown, field: string): string {
  const s = optString(value, field);
  if (s === undefined || s.trim().length === 0) throw invalid(`${field} is required`);
  return s;
}

function reqVersion(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(`${field} must be a positive integer`);
  }
  return value;
}

function optVersion(value: unknown, field: string): number | undefined {
  return value === undefined || value === null ? undefined : reqVersion(value, field);
}

function optBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw invalid(`${field} must be a boolean`);
  return value;
}

function csv(raw: string | null): string[] {
  return raw === null || raw === ""
    ? []
    : raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
}

function parseList<T extends string>(
  raw: string | null,
  allowed: readonly string[],
  field: string,
): T[] | undefined {
  const items = csv(raw);
  if (items.length === 0) return undefined;
  for (const item of items) if (!allowed.includes(item)) throw invalid(`unknown ${field} ${item}`);
  return items as T[];
}

function parseStatus(raw: string | null): MemoryStatus | "all" | undefined {
  if (raw === null || raw === "") return undefined;
  if (raw !== "all" && !(MEMORY_STATUSES as readonly string[]).includes(raw))
    throw invalid(`unknown status ${raw}`);
  return raw as MemoryStatus | "all";
}

function queryNumber(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name);
  if (raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw invalid(`${name} must be a non-negative integer`);
  return n;
}

/** Reader scope from the query string: workspaceId, expertId, channels, tasks, all=1. */
function parseScope(query: URLSearchParams, opts: { expertRequired?: boolean } = {}): MemoryScope {
  const rawExpert = query.get("expertId") ?? "";
  // Single-record routes (GET, versions, PATCH, verbs) gate on the workspace
  // and let the orchestrator `all` flag or the record's own expert tag carry
  // the rest: the Memory page and the proxy's lookup call these without an
  // expert to name. Search/getMany/inject keep requiring both.
  const expertId =
    opts.expertRequired === false && rawExpert.trim().length === 0
      ? "-"
      : reqString(rawExpert, "expertId");
  return {
    workspaceId: reqString(query.get("workspaceId"), "workspaceId"),
    expertId,
    channels: csv(query.get("channels")),
    tasks: csv(query.get("tasks")),
    all: query.get("all") === "1" || query.get("all") === "true",
  };
}

const RECORD_VERBS = new Set(["widen", "approve", "retract", "restore", "purge"]);

/**
 * Explicit mutation allowlist. Reads stay open, including the POST read routes
 * (`POST /memory/get`). Keep in sync with the dispatch branches below.
 */
function isMemoryMutation(path: string, method: string): boolean {
  if (path === "/memory") return method === "POST";
  if (path === "/memory/settings") return method === "PUT";
  if (!path.startsWith("/memory/")) return false;
  const parts = path.slice("/memory/".length).split("/");
  if (parts.length === 1) return method === "PATCH";
  if (parts.length === 2 && RECORD_VERBS.has(parts[1] ?? "")) return method === "POST";
  return false;
}

/**
 * Handles every path under /memory. `path` is relative to /team/v1. Returns
 * false when the path is not a memory route.
 */
export async function routeMemory(
  req: IncomingMessage,
  res: ServerResponse,
  memory: TeamMemoryStore,
  teamTokens: TeamTokenRegistry,
  url: URL,
  path: string,
  method: string,
  readBody: () => Promise<unknown>,
): Promise<boolean> {
  if (path !== "/memory" && !path.startsWith("/memory/")) return false;
  try {
    await dispatch(req, res, memory, teamTokens, url, path, method, readBody);
  } catch (exc) {
    if (!(exc instanceof MemoryError)) throw exc;
    sendJson(res, exc.status, {
      ok: false,
      code: exc.code,
      error: exc.message,
      ...(exc.details ? { details: exc.details } : {}),
    });
  }
  return true;
}

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  memory: TeamMemoryStore,
  teamTokens: TeamTokenRegistry,
  url: URL,
  path: string,
  method: string,
  readBody: () => Promise<unknown>,
): Promise<void> {
  const query = url.searchParams;
  const principal = isMemoryMutation(path, method)
    ? teamTokens.authenticate(req.headers.authorization)
    : null;
  if (isMemoryMutation(path, method) && principal === null) {
    sendTeamUnauthorized(res);
    return;
  }
  const actorOf = (): MemoryActor => {
    if (principal === null)
      throw new MemoryError(401, "UNAUTHORIZED", "missing or invalid team credential");
    return principal.actor;
  };

  if (path === "/memory") {
    if (method === "GET") {
      return sendJson(
        res,
        200,
        await memory.search({
          scope: parseScope(query),
          q: query.get("q") ?? undefined,
          types: parseList<MemoryType>(query.get("types"), MEMORY_TYPES, "type"),
          homes: parseList<HomeKind>(query.get("homes"), MEMORY_HOMES, "home"),
          status: parseStatus(query.get("status")),
          limit: queryNumber(query, "limit"),
          cursor: query.get("cursor"),
        }),
      );
    }
    if (method === "POST") {
      const body = asObject(await readBody());
      const home = asObject(body["home"] ?? null);
      const result = await memory.note({
        type: body["type"],
        title: body["title"],
        body: body["body"],
        attrs: body["attrs"],
        home: { kind: home["kind"], ref: home["ref"] },
        workspaceId: reqString(body["workspaceId"], "workspaceId"),
        taskRef: optString(body["taskRef"], "taskRef") ?? null,
        pinned: optBool(body["pinned"], "pinned"),
        confirmNew: optBool(body["confirmNew"], "confirmNew"),
        supersedes: optString(body["supersedes"], "supersedes") ?? null,
        supersedesVersion: optVersion(body["supersedesVersion"], "supersedesVersion"),
        actor: actorOf(),
      });
      // 200 when nothing was written (near matches held it back, or an unchanged upsert).
      const created = result.record !== null && result.upsert !== "unchanged";
      return sendJson(res, created ? 201 : 200, result);
    }
    return methodNotAllowed(res);
  }

  if (path === "/memory/get") {
    if (method !== "POST") return methodNotAllowed(res);
    const body = asObject(await readBody());
    const ids = body["ids"];
    if (!Array.isArray(ids)) throw invalid("ids must be a list");
    return sendJson(res, 200, await memory.getMany(ids as string[], parseScope(url.searchParams)));
  }

  if (path === "/memory/settings") {
    if (method === "GET") return sendJson(res, 200, await memory.settings());
    if (method === "PUT") {
      const body = asObject(await readBody());
      return sendJson(
        res,
        200,
        await memory.updateSettings({
          expertApproval: body["expertApproval"],
          orchestrators: body["orchestrators"],
          injectLayerTokens: body["injectLayerTokens"],
          actor: actorOf(),
        }),
      );
    }
    return methodNotAllowed(res);
  }

  if (path === "/memory/inject") {
    if (method !== "GET") return methodNotAllowed(res);
    return sendJson(
      res,
      200,
      await memory.inject({
        expertId: reqString(query.get("expertId"), "expertId"),
        workspaceId: reqString(query.get("workspaceId"), "workspaceId"),
        channelRef: query.get("channelRef") ?? undefined,
        taskRef: query.get("taskRef") ?? undefined,
        layerTokens: queryNumber(query, "layerTokens"),
      }),
    );
  }

  if (path === "/memory/rule-feed") {
    if (method !== "GET") return methodNotAllowed(res);
    return sendJson(res, 200, {
      versions: await memory.ruleFeed(
        reqString(query.get("workspaceId"), "workspaceId"),
        queryNumber(query, "limit"),
      ),
    });
  }

  if (path === "/memory/usage") {
    if (method !== "GET") return methodNotAllowed(res);
    return sendJson(
      res,
      200,
      await memory.usage(reqString(query.get("workspaceId"), "workspaceId")),
    );
  }

  const parts = path.slice("/memory/".length).split("/").map(decodeURIComponent);
  const id = parts[0] ?? "";
  if (id.length === 0 || parts.length > 2) return notFound(res);

  if (parts.length === 1) {
    if (method === "GET") {
      // Read-only lookup scoped like a getMany of one: a foreign-workspace id
      // is a 404, and routine UI/proxy reads never increment use_count or reset
      // last_used_at.
      const got = await memory.lookupMany(
        [id],
        parseScope(url.searchParams, { expertRequired: false }),
      );
      if (got.records.length === 0)
        throw new MemoryError(404, "NOT_FOUND", "no such memory record");
      return sendJson(res, 200, got.records[0]);
    }
    if (method === "PATCH") {
      const body = asObject(await readBody());
      return sendJson(
        res,
        200,
        await memory.patch(id, {
          baseVersion: reqVersion(body["baseVersion"], "baseVersion"),
          actor: actorOf(),
          title: body["title"],
          body: body["body"],
          attrs: body["attrs"],
          pinned: body["pinned"],
          priority: body["priority"],
          conflictsWith: body["conflictsWith"],
          reason: optString(body["reason"], "reason"),
          scope: parseScope(url.searchParams, { expertRequired: false }),
        }),
      );
    }
    return methodNotAllowed(res);
  }

  const verb = parts[1] ?? "";
  if (verb === "versions") {
    if (method !== "GET") return methodNotAllowed(res);
    return sendJson(res, 200, {
      versions: await memory.versions(id, parseScope(url.searchParams, { expertRequired: false })),
    });
  }
  if (!RECORD_VERBS.has(verb)) return notFound(res);
  if (method !== "POST") return methodNotAllowed(res);
  const body = asObject(await readBody());
  const actor = actorOf();
  const reason = optString(body["reason"], "reason");
  const scope = parseScope(url.searchParams, { expertRequired: false });
  switch (verb) {
    case "widen": {
      const to = asObject(body["to"] ?? null);
      return sendJson(
        res,
        200,
        await memory.widen(id, {
          to: { kind: to["kind"], ref: to["ref"] },
          baseVersion: reqVersion(body["baseVersion"], "baseVersion"),
          actor,
          reason,
          scope,
        }),
      );
    }
    case "approve":
      return sendJson(
        res,
        200,
        await memory.approve(id, {
          baseVersion: reqVersion(body["baseVersion"], "baseVersion"),
          actor,
          reason,
          scope,
        }),
      );
    case "retract":
      return sendJson(
        res,
        200,
        await memory.retract(id, {
          baseVersion: reqVersion(body["baseVersion"], "baseVersion"),
          actor,
          reason,
          scope,
        }),
      );
    case "restore":
      return sendJson(
        res,
        200,
        await memory.restore(id, {
          version: reqVersion(body["version"], "version"),
          baseVersion: reqVersion(body["baseVersion"], "baseVersion"),
          actor,
          reason,
          scope,
        }),
      );
    default:
      return sendJson(res, 200, await memory.purge(id, { actor, reason, scope }));
  }
}

function notFound(res: ServerResponse): void {
  sendJson(res, 404, { ok: false, error: "not found" });
}

function methodNotAllowed(res: ServerResponse): void {
  sendJson(res, 405, { ok: false, error: "method not allowed" });
}
