/**
 * Reader scope for the plugin (M-1229). Two fixed rules, both from the approved plan:
 *
 *  - The plugin reads memory as ONE plugin principal, never as an agent or the
 *    human. expertId is a constant owned by this module: no caller can name it,
 *    "all" is never set, so no agent's expert-home memory is visible through the plugin.
 *  - Refs use the multica-x prefixes (server/internal/moct/refs.go): workspace
 *    "multica:ws:<uuid>", issue "multica:issue:<uuid>". Hooks send bare UUIDs; the
 *    prefixing happens here, once.
 */
import type { MemoryScope } from "../team-room/memory.js";

export const PLUGIN_EXPERT_ID = "multica:plugin:com.moct.memory-insights";
export const WORKSPACE_REF_PREFIX = "multica:ws:";
export const ISSUE_REF_PREFIX = "multica:issue:";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

export function workspaceRef(workspaceUuid: string): string {
  return WORKSPACE_REF_PREFIX + workspaceUuid.toLowerCase();
}

export function issueRef(issueUuid: string): string {
  return ISSUE_REF_PREFIX + issueUuid.toLowerCase();
}

/** The only scope the plugin ever reads with. Built from verified ids, never from arguments. */
export function pluginReaderScope(workspaceUuid: string, issueUuid?: string): MemoryScope {
  return {
    workspaceId: workspaceRef(workspaceUuid),
    expertId: PLUGIN_EXPERT_ID,
    channels: [],
    tasks: issueUuid === undefined ? [] : [issueRef(issueUuid)],
  };
}
