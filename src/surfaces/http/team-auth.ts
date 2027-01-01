/**
 * Credential-derived actor identity for the /team/v1 HTTP surface (M-1167).
 *
 * `MOCT_TEAM_TOKENS` is a JSON object mapping raw bearer tokens to the actor
 * they stand for:
 *
 *   {
 *     "<32+-char token>": {"kind":"human","id":"multica:user:<uuid>","isOwner":true},
 *     "<32+-char token>": {"kind":"member","id":"multica:agent:<uuid>"}
 *   }
 *
 * Tokens are hashed with SHA-256 at parse time and compared in constant time
 * over every entry; the raw token is never stored or logged. The registry is
 * fail-closed: unset, empty or malformed env yields an empty registry, and
 * every mutation answers 401 while reads stay open.
 *
 * `MOCT_TEAM_TOKENS_FILE` names a 0600 file holding that JSON object; when it
 * is set it is the only source (a missing or unreadable file fails closed,
 * with a warning that never echoes the path's content). This keeps raw JSON
 * out of systemd EnvironmentFile lines, where quoting is fragile.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { sendJson } from "./responses.js";
import type { MemoryActor } from "../../team-room/memory.js";

const MIN_TOKEN_LENGTH = 32;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const TEAM_UNAUTHORIZED_MESSAGE = "missing or invalid team credential";

export interface TeamPrincipal {
  readonly actor: MemoryActor;
  readonly isOwner: boolean;
}

export interface TeamTokenRegistry {
  readonly size: number;
  /** Resolves the Authorization header to its bound principal, or null. */
  authenticate(authorization: string | undefined): TeamPrincipal | null;
}

interface TokenEntry {
  readonly digest: Buffer;
  readonly principal: TeamPrincipal;
}

const EMPTY_REGISTRY: TeamTokenRegistry = {
  size: 0,
  authenticate: () => null,
};

function bearerToken(authorization: string | undefined): string | null {
  if (typeof authorization !== "string") return null;
  const match = /^Bearer[ ]+(\S+)$/i.exec(authorization.trim());
  return match === null ? null : match[1]!;
}

function parseEntry(token: string, descriptor: unknown): TokenEntry | null {
  if (token.length < MIN_TOKEN_LENGTH || /\s/.test(token)) return null;
  if (typeof descriptor !== "object" || descriptor === null || Array.isArray(descriptor))
    return null;
  const d = descriptor as Record<string, unknown>;
  const kind = d["kind"];
  if (kind !== "human" && kind !== "member") return null;
  const id = d["id"];
  if (typeof id !== "string") return null;
  const prefix = kind === "human" ? "multica:user:" : "multica:agent:";
  if (!id.startsWith(prefix) || !UUID_RE.test(id.slice(prefix.length))) return null;
  const rawOwner = d["isOwner"];
  if (rawOwner !== undefined && typeof rawOwner !== "boolean") return null;
  // Only a human credential may claim the Owner presence flag.
  if (rawOwner === true && kind !== "human") return null;
  return {
    digest: createHash("sha256").update(token, "utf8").digest(),
    principal: { actor: { kind, id }, isOwner: rawOwner === true },
  };
}

/**
 * Parses `MOCT_TEAM_TOKENS`. Malformed entries are ignored; at most one warning
 * is emitted for the whole registry and it never contains a token or actor id.
 */
export function parseTeamTokens(
  raw: string | undefined,
  warn?: (message: string) => void,
): TeamTokenRegistry {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return EMPTY_REGISTRY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    warn?.("fleet-backend: ignoring MOCT_TEAM_TOKENS: not valid JSON");
    return EMPTY_REGISTRY;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    warn?.("fleet-backend: ignoring MOCT_TEAM_TOKENS: expected a JSON object");
    return EMPTY_REGISTRY;
  }
  const entries: TokenEntry[] = [];
  let rejected = 0;
  for (const [token, descriptor] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = parseEntry(token, descriptor);
    if (entry === null) rejected += 1;
    else entries.push(entry);
  }
  if (rejected > 0) {
    warn?.(
      `fleet-backend: ignoring ${rejected} malformed MOCT_TEAM_TOKENS ${rejected === 1 ? "entry" : "entries"}`,
    );
  }
  if (entries.length === 0) return EMPTY_REGISTRY;
  return {
    size: entries.length,
    authenticate(authorization) {
      const presented = bearerToken(authorization);
      if (presented === null) return null;
      const digest = createHash("sha256").update(presented, "utf8").digest();
      let matched: TeamPrincipal | null = null;
      for (const entry of entries) {
        // Equal-length digests: timingSafeEqual never throws, and the loop runs
        // over every entry so a hit and a miss cost the same.
        if (timingSafeEqual(entry.digest, digest)) matched = entry.principal;
      }
      return matched;
    },
  };
}

/** Builds the registry from the daemon environment. Call once at startup. */
export function teamTokensFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  warn?: (message: string) => void,
): TeamTokenRegistry {
  const file = (env["MOCT_TEAM_TOKENS_FILE"] ?? "").trim();
  if (file.length > 0) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      warn?.("fleet-backend: ignoring MOCT_TEAM_TOKENS_FILE: file is not readable");
      return EMPTY_REGISTRY;
    }
    return parseTeamTokens(raw, warn);
  }
  return parseTeamTokens(env["MOCT_TEAM_TOKENS"], warn);
}

export function sendTeamUnauthorized(res: ServerResponse): void {
  sendJson(res, 401, { ok: false, code: "UNAUTHORIZED", error: TEAM_UNAUTHORIZED_MESSAGE });
}
