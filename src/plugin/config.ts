/**
 * Environment for the plugin listener (M-1229). There is NO default port: the
 * listener starts only when BOTH MOCT_PLUGIN_PORT and MOCT_PLUGIN_INSTALLATIONS
 * are set, because several moct-be instances can share one host.
 *
 *   MOCT_PLUGIN_PORT           listen port on 127.0.0.1 (no default)
 *   MOCT_PLUGIN_INSTALLATIONS  JSON: {"<installation-uuid>": {"workspaceId": "...", "secret": "whsec_<hex>"}}
 *                              binds each Multica installation to ONE workspace and
 *                              its signing key. Hook calls naming an unbound
 *                              installation, or a workspace other than the bound one, are refused.
 *   MOCT_PLUGIN_MCP_TOKENS     JSON: {"<raw credential>": "<workspaceId>"}; the value of the
 *                              moct_memory_mcp_credential config field. Workspace comes from
 *                              this map, never from tool arguments.
 *
 * Malformed JSON or a bad secret throws at startup: a listener that silently
 * ignores a broken registry would look healthy while refusing every call.
 */
import { keyFromWhsec } from "./signature.js";

export interface PluginInstallationBinding {
  readonly installationId: string;
  readonly workspaceId: string;
  readonly key: Buffer;
}

export interface PluginEnv {
  readonly port: number;
  readonly installations: ReadonlyMap<string, PluginInstallationBinding>;
  readonly mcpTokens: ReadonlyMap<string, string>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns undefined when the listener must stay off (either variable unset). */
export function pluginEnvFromEnv(env: NodeJS.ProcessEnv = process.env): PluginEnv | undefined {
  const rawPort = env["MOCT_PLUGIN_PORT"];
  const rawInstallations = env["MOCT_PLUGIN_INSTALLATIONS"];
  if (!rawPort || !rawInstallations) return undefined;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("MOCT_PLUGIN_PORT must be a TCP port");
  return {
    port,
    installations: parseInstallations(rawInstallations),
    mcpTokens: parseMcpTokens(env["MOCT_PLUGIN_MCP_TOKENS"] ?? "{}"),
  };
}

export function parseInstallations(raw: string): ReadonlyMap<string, PluginInstallationBinding> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("MOCT_PLUGIN_INSTALLATIONS must be a JSON object");
  const out = new Map<string, PluginInstallationBinding>();
  for (const [installationId, value] of Object.entries(parsed)) {
    if (!UUID.test(installationId))
      throw new Error("MOCT_PLUGIN_INSTALLATIONS keys must be installation UUIDs");
    if (
      !isRecord(value) ||
      typeof value["workspaceId"] !== "string" ||
      value["workspaceId"] === ""
    ) {
      throw new Error(`MOCT_PLUGIN_INSTALLATIONS.${installationId} needs a workspaceId`);
    }
    if (typeof value["secret"] !== "string")
      throw new Error(`MOCT_PLUGIN_INSTALLATIONS.${installationId} needs a secret`);
    out.set(installationId.toLowerCase(), {
      installationId: installationId.toLowerCase(),
      workspaceId: value["workspaceId"],
      key: keyFromWhsec(value["secret"]),
    });
  }
  return out;
}

export function parseMcpTokens(raw: string): ReadonlyMap<string, string> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("MOCT_PLUGIN_MCP_TOKENS must be a JSON object");
  const out = new Map<string, string>();
  for (const [token, workspaceId] of Object.entries(parsed)) {
    if (token.length < 32)
      throw new Error("MOCT_PLUGIN_MCP_TOKENS tokens must be at least 32 characters");
    if (typeof workspaceId !== "string" || workspaceId === "")
      throw new Error("MOCT_PLUGIN_MCP_TOKENS values must be workspace ids");
    out.set(token, workspaceId);
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
