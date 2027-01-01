/**
 * Plugin MCP surface for com.moct.memory-insights (M-1229): two READ-ONLY tools over
 * the team memory store. Nothing else is advertised.
 *
 *   memory_get    { ids: string[] }      records by id, within the workspace scope
 *   memory_inject { issue_id?: string }  the injected memory block for the workspace
 *                                        (narrowed to one issue when issue_id is given)
 *
 * The workspace comes only from the MCP credential (MOCT_PLUGIN_MCP_TOKENS), never
 * from arguments. The reader is always the plugin principal (scope.ts).
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import type { TeamMemoryStore } from "../team-room/memory.js";
import { PLUGIN_EXPERT_ID, isUuid, issueRef, workspaceRef, pluginReaderScope } from "./scope.js";

export const MCP_MEMORY_GET_MAX_IDS = 50;

const TOOLS = [
  {
    name: "memory_get",
    description: "Read team memory records by id. Read-only; limited to the plugin's workspace.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, maxItems: MCP_MEMORY_GET_MAX_IDS },
      },
      required: ["ids"],
      additionalProperties: false,
    },
  },
  {
    name: "memory_inject",
    description:
      "Return the injected team memory block for the workspace, optionally narrowed to one issue. Read-only.",
    inputSchema: {
      type: "object",
      properties: { issue_id: { type: "string", description: "Issue UUID (optional)" } },
      additionalProperties: false,
    },
  },
] as const;

function text(payload: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError };
}

/** Builds a low-level MCP server bound to one workspace. Created per request (stateless). */
export function createPluginMcpServer(memory: TeamMemoryStore, workspaceUuid: string): Server {
  const server = new Server(
    { name: "com.moct.memory-insights", version: "0.1.0" },
    { capabilities: { tools: { listChanged: false } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOLS] }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const name = String(request.params?.name ?? "");
    const args = (request.params?.arguments ?? {}) as Record<string, unknown>;

    if (name === "memory_get") {
      const ids = args["ids"];
      if (
        !Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > MCP_MEMORY_GET_MAX_IDS ||
        !ids.every((id) => typeof id === "string" && id !== "")
      ) {
        return text(
          { ok: false, error: `ids must be 1-${MCP_MEMORY_GET_MAX_IDS} non-empty strings` },
          true,
        );
      }
      const result = await memory.getMany(ids as string[], pluginReaderScope(workspaceUuid));
      return text({ ok: true, records: result.records, missing: result.missing });
    }

    if (name === "memory_inject") {
      const issueId = args["issue_id"];
      if (issueId !== undefined && !isUuid(issueId))
        return text({ ok: false, error: "issue_id must be a uuid" }, true);
      const scope = pluginReaderScope(workspaceUuid, issueId);
      const injection = await memory.inject({
        expertId: PLUGIN_EXPERT_ID,
        workspaceId: workspaceRef(workspaceUuid),
        ...(issueId === undefined ? {} : { taskRef: issueRef(issueId) }),
        scope,
      });
      return text({ ok: true, ...injection });
    }

    return text({ ok: false, error: `Unknown tool: ${name}` }, true);
  });

  return server;
}
