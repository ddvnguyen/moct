/**
 * The REST surface — backend.py's route table (backend.py:285-296) on
 * node:http, plus the /mcp hand-off point the daemon fills in.
 *
 * Route order and status codes are the contract. The auth gate runs before
 * routing, so an unauthenticated caller learns nothing about which routes
 * exist. Auth is default-deny when MCP_ORCH_AUTH_TOKEN is configured: only
 * /health, /health/*, and /team/v1/health are exempt. On /team/v1/*, either a
 * valid MCP_ORCH_AUTH_TOKEN or a valid MOCT_TEAM_TOKENS credential passes the
 * router gate, while actor-bound routes (memory mutations and presence
 * heartbeats) still require MOCT_TEAM_TOKENS inside team-room.ts / team-memory.ts.
 *
 * Parity note:
 *  - An unmatched path answers Starlette's {"detail":"Not Found"} / 404 and a
 *    wrong method answers {"detail":"Method Not Allowed"} / 405, because that is
 *    what the Python service returns for the same request.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { authToken, authorize } from "./auth.js";
import {
  handleConfigCreatePosition,
  handleConfigPutPosition,
  handleConfigPutTimings,
  handleConfigRead,
} from "./config.js";
import { handleHealth, handleSchema } from "./health.js";
import { handleResourcesList, handleResourcesRead } from "./resources.js";
import { sendJson, sendUnauthorized } from "./responses.js";
import { handleCallTool } from "./tools.js";
import { TEAM_PREFIX, routeTeam } from "./team-room.js";
import { teamTokensFromEnv, type TeamTokenRegistry } from "./team-auth.js";
import type { TeamRoomStore } from "../../team-room/store.js";
import type { Store } from "../../store/store-interface.js";

/**
 * Installed by the daemon to serve the streamable-HTTP MCP transport. Returns
 * true when it took ownership of the request; the router then touches nothing.
 */
export type McpHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

export interface HttpSurfaceOptions {
  store: Store;
  /** Bearer token; defaults to MCP_ORCH_AUTH_TOKEN. Empty disables auth. */
  token?: string;
  mcp?: McpHandler;
  /** Team Room store; without it /team/v1 answers 404. */
  team?: TeamRoomStore;
  /** Team credential registry; defaults to MOCT_TEAM_TOKENS (fail-closed). */
  teamTokens?: TeamTokenRegistry;
  log?: (message: string) => void;
}

const TOOLS_PREFIX = "/tools/";
const POSITION_ROLE_PREFIX = "/config/positions/";

function notFound(res: ServerResponse): void {
  sendJson(res, 404, { detail: "Not Found" });
}

function methodNotAllowed(res: ServerResponse): void {
  sendJson(res, 405, { detail: "Method Not Allowed" });
}

export function createFleetHttpServer(options: HttpSurfaceOptions): Server {
  const { store, log, team } = options;
  const token = options.token ?? authToken();
  const teamTokens = options.teamTokens ?? teamTokensFromEnv(process.env, log);

  const server = createServer((req, res) => {
    void route(req, res).catch((exc: unknown) => {
      // A handler that escapes its own try/catch must not take the process
      // down: this is a long-lived daemon holding fleet.db.
      log?.(`fleet-backend: unhandled request failure: ${String(exc)}`);
      if (!res.headersSent) {
        sendJson(res, 500, { detail: "Internal Server Error" });
      } else {
        res.end();
      }
    });
  });

  /** /resources* — split out so `route` stays readable and under the complexity cap. */
  async function routeResources(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    method: string,
    query: URLSearchParams,
  ): Promise<boolean> {
    if (path === "/resources" || path === "/resources/list") {
      if (method !== "GET") methodNotAllowed(res);
      else await handleResourcesList(res, store);
      return true;
    }
    if (path === "/resources/read") {
      if (method !== "GET" && method !== "POST") methodNotAllowed(res);
      else await handleResourcesRead(req, res, store, query.get("uri"));
      return true;
    }
    return false;
  }

  /** /config* */
  async function routeConfig(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    method: string,
  ): Promise<boolean> {
    if (path === "/config") {
      if (method !== "GET") methodNotAllowed(res);
      else await handleConfigRead(res);
      return true;
    }
    if (path === "/config/positions") {
      if (method !== "POST") methodNotAllowed(res);
      else await handleConfigCreatePosition(req, res, store);
      return true;
    }
    if (path.startsWith(POSITION_ROLE_PREFIX)) {
      if (method !== "PUT") {
        methodNotAllowed(res);
        return true;
      }
      const role = decodeURIComponent(path.slice(POSITION_ROLE_PREFIX.length));
      // A nested segment is not a role; /config/positions is the collection.
      if (role.length === 0 || role.includes("/")) notFound(res);
      else await handleConfigPutPosition(req, res, store, role);
      return true;
    }
    if (path === "/config/timings") {
      if (method !== "PUT") methodNotAllowed(res);
      else await handleConfigPutTimings(req, res, store);
      return true;
    }
    return false;
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    const isTeamPath = path === TEAM_PREFIX || path.startsWith(`${TEAM_PREFIX}/`);
    const authorized =
      authorize(path, req.headers.authorization, token).ok ||
      (isTeamPath && teamTokens.authenticate(req.headers.authorization) !== null);
    if (!authorized) {
      sendUnauthorized(res);
      return;
    }

    // /mcp first: it owns its own transport and its own body handling. The
    // match is EXACT because the Python app mounts streamable_http_app() at
    // /mcp — a Starlette mount does not answer sub-paths, so /mcp/nope is a 404
    // there and must be here. Forwarding the prefix would hand sub-paths to the
    // transport, which answers 406 for a missing Accept header.
    if (path === "/mcp") {
      if (options.mcp !== undefined && (await options.mcp(req, res))) return;
      notFound(res);
      return;
    }

    if (isTeamPath) {
      // When MCP_ORCH_AUTH_TOKEN is set, non-health /team/v1/* routes require
      // either MCP_ORCH_AUTH_TOKEN or MOCT_TEAM_TOKENS (enforced above).
      // Mutating memory routes and presence heartbeats always require
      // MOCT_TEAM_TOKENS (team-auth.ts) so actor identity is bound.
      if (team === undefined) notFound(res);
      else await routeTeam(req, res, team, teamTokens, url);
      return;
    }

    if (path === "/health") {
      if (method !== "GET") methodNotAllowed(res);
      else await handleHealth(res, store);
      return;
    }

    if (path === "/schema") {
      if (method !== "GET") methodNotAllowed(res);
      else handleSchema(res);
      return;
    }

    if (path.startsWith(TOOLS_PREFIX)) {
      if (method !== "POST") {
        methodNotAllowed(res);
        return;
      }
      const name = decodeURIComponent(path.slice(TOOLS_PREFIX.length));
      if (name.length === 0 || name.includes("/")) notFound(res);
      else await handleCallTool(req, res, store, name);
      return;
    }

    if (await routeResources(req, res, path, method, url.searchParams)) return;
    if (await routeConfig(req, res, path, method)) return;

    notFound(res);
  }

  return server;
}
