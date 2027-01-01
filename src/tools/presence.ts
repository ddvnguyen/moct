/**
 * Owner presence tool (M-829). Read-only `owner_presence` for direct MOCT MCP
 * consumers, backed by the same PresenceService as /team/v1/presence.
 */
import type { Store } from "../store/store-interface.js";
import type { ToolDomain, ToolSpec } from "./registry.js";

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

async function ownerPresence(
  store: Store,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspaceId = str(args, "workspaceId") || str(args, "workspace_id");
  if (!workspaceId) {
    return { ok: false, error: "workspaceId is required" };
  }
  const result = await store.presence.getOwnerPresence({
    workspaceId,
    ...(args["now"] !== undefined ? { now: args["now"] } : {}),
  });
  return { ok: true, ...result };
}

const ownerPresenceSpec: ToolSpec = {
  name: "owner_presence",
  description:
    "Read-only Owner presence derived from MOCT heartbeats. Returns {state, since, last_beat_at, surfaces}.",
  inputSchema: {
    type: "object",
    properties: {
      workspaceId: { type: "string", description: "workspace id" },
      workspace_id: { type: "string", description: "alias for workspaceId" },
      now: { description: "optional instant for derivation (ISO string or epoch ms)" },
    },
    required: ["workspaceId"],
  },
  run: (store, args) => ownerPresence(store, args),
};

export const PRESENCE_DOMAIN: ToolDomain = {
  namespace: "presence",
  tools: [ownerPresenceSpec],
};
