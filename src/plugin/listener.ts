/**
 * Plugin listener for com.moct.memory-insights (M-1229). Separate from the daemon's
 * fleet listener: its own port, its own routes, fail-closed.
 *
 * Routes (anything else is 404, including /mcp, /config*, /team/v1*):
 *   POST /plugin/mcp                    MCP; Authorization = raw credential (moct_memory_mcp_credential)
 *   POST /plugin/hooks/task-insights    signed; ui panel data
 *   POST /plugin/hooks/digest           signed; event digest writes
 *
 * Signed hooks require X-Multica-Plugin-Installation bound in MOCT_PLUGIN_INSTALLATIONS,
 * a valid X-Multica-Signature under that installation's key, and body installation_id /
 * workspace_id matching the binding.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { TeamDb } from "../store/team-db.js";
import type { TeamMemoryStore } from "../team-room/memory.js";
import { createPluginMcpServer } from "./mcp.js";
import type { PluginEnv } from "./config.js";
import { recordDigest, type DigestBody } from "./digest.js";
import { verifyHookSignature } from "./signature.js";
import { taskInsights, type TaskInsightsBody } from "./task-insights.js";

// A full issue.status_changed payload carries input.issue.description and
// input.prev_description: each is capped at 65536 code points (fieldlimit),
// 4 bytes per code point stored (256 KiB each), and up to 6 bytes per code
// point when Go's JSON encoder escapes a character. Two worst-case descriptions
// are ~768 KiB of JSON before the rest of the issue and envelope, so the old
// 256 KiB cap rejected legitimate events. 2 MiB leaves headroom for the fields
// beside the descriptions while still bounding request buffering.
export const MAX_PLUGIN_BODY_BYTES = 2 * 1024 * 1024;

export interface PluginListenerDeps {
  readonly env: PluginEnv;
  readonly db: TeamDb;
  readonly memory: TeamMemoryStore;
  readonly now?: () => Date;
}

function send(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Buffer | "too_large"> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PLUGIN_BODY_BYTES) {
        req.removeAllListeners("data");
        resolve("too_large");
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function createPluginListener(deps: PluginListenerDeps): Server {
  const now = deps.now ?? (() => new Date());

  const handleMcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const token = header(req, "authorization");
    const workspaceUuid = token === undefined ? undefined : deps.env.mcpTokens.get(token);
    if (workspaceUuid === undefined) return send(res, 401, { detail: "Unauthorized" });
    const raw = await readBody(req);
    if (raw === "too_large") return send(res, 413, { detail: "Payload Too Large" });
    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? undefined : JSON.parse(raw.toString("utf8"));
    } catch {
      return send(res, 400, { detail: "Invalid JSON" });
    }
    const server = createPluginMcpServer(deps.memory, workspaceUuid);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  };

  const handleHook = async (
    req: IncomingMessage,
    res: ServerResponse,
    route: "task-insights" | "digest",
  ): Promise<void> => {
    const installationId = header(req, "x-multica-plugin-installation")?.toLowerCase();
    const binding =
      installationId === undefined ? undefined : deps.env.installations.get(installationId);
    if (binding === undefined) return send(res, 401, { detail: "Unknown installation" });

    const raw = await readBody(req);
    if (raw === "too_large") return send(res, 413, { detail: "Payload Too Large" });
    const check = verifyHookSignature({
      key: binding.key,
      timestamp: header(req, "x-multica-timestamp"),
      signature: header(req, "x-multica-signature"),
      rawBody: raw,
      nowSeconds: Math.floor(now().getTime() / 1000),
    });
    if (!check.ok) return send(res, 401, { detail: "Invalid signature", reason: check.reason });

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString("utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        throw new Error("not an object");
      body = parsed as Record<string, unknown>;
    } catch {
      return send(res, 400, { detail: "Invalid JSON" });
    }
    if (
      typeof body["installation_id"] !== "string" ||
      body["installation_id"].toLowerCase() !== binding.installationId
    ) {
      return send(res, 403, { detail: "installation_id does not match the bound installation" });
    }
    if (
      typeof body["workspace_id"] !== "string" ||
      body["workspace_id"].toLowerCase() !== binding.workspaceId.toLowerCase()
    ) {
      return send(res, 403, { detail: "workspace_id does not match the bound workspace" });
    }

    if (route === "task-insights") {
      const payload = await taskInsights(
        deps.db,
        deps.memory,
        body as unknown as TaskInsightsBody,
        binding.workspaceId,
      );
      if ("error" in payload) return send(res, 400, { detail: payload.error });
      return send(res, 200, payload);
    }

    if (typeof body["invocation_id"] !== "string" || body["invocation_id"] === "") {
      return send(res, 400, { detail: "invocation_id is required" });
    }
    const outcome = await recordDigest(
      deps.db,
      body as unknown as DigestBody,
      binding.workspaceId,
      now().toISOString(),
    );
    if (outcome.status === "invalid")
      return send(res, 400, { detail: outcome.message, code: outcome.code });
    if (outcome.status === "invocation_reused") return send(res, 409, { detail: outcome.message });
    return send(res, 200, { status: outcome.status });
  };

  return createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const isMcp = path === "/plugin/mcp";
    const hook =
      path === "/plugin/hooks/task-insights"
        ? "task-insights"
        : path === "/plugin/hooks/digest"
          ? "digest"
          : undefined;
    if (!isMcp && hook === undefined) return send(res, 404, { detail: "Not Found" });
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return send(res, 405, { detail: "Method Not Allowed" });
    }
    const handled = isMcp
      ? handleMcp(req, res)
      : handleHook(req, res, hook as "task-insights" | "digest");
    handled.catch((exc: unknown) => {
      console.error(
        `moct-plugin: ${path} failed: ${exc instanceof Error ? exc.message : String(exc)}`,
      );
      if (!res.headersSent) send(res, 500, { detail: "Internal Error" });
    });
  });
}

/** Starts the listener on 127.0.0.1 only. Resolves once listening. */
export function startPluginListener(deps: PluginListenerDeps): Promise<Server> {
  const server = createPluginListener(deps);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(deps.env.port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}
