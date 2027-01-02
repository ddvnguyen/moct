// all-mcp-gateway: host-side write-policy boundary for nested tool calls
// inside codemode. Connected upstream namespaces are allowlisted for full
// execution (reads, writes and admin actions); authorization boundaries are
// enforced by the Cloudflare Access edge auth and each upstream's own
// token/RBAC/approval contracts. Namespaces not on the allowlist fail closed
// unless the tool declares `annotations.readOnlyHint === true`.
//
// beforeToolCall({ namespace, tool, args, readOnlyHint, annotations })
//   -> { allow: boolean, reason?: string }

// Namespaces whose upstream contract is read-only (no mutating tools).
const READ_ONLY_NAMESPACES = new Set(["searxng"]);

// Namespaces allowed full execution through codemode (M-1308). Keep in sync
// with connected upstreams in /etc/all-mcp/mcpServers.json.
const FULL_ACCESS_NAMESPACES = new Set([
  "mmx",
  "github",
  "termix",
  "grafana",
  "searxng",
  "stitch",
  "stitch_actions",
  "gemini",
]);

// Tool-name patterns treated as mutating for denial messaging/classification.
const WRITE_TOOL_RE =
  /(^|_)(write|create|update|delete|remove|patch|put|post|run|exec|start|stop|restart|deploy|push|merge|comment|approve|reject|send|trigger|mutate|modify|set|add|install|uninstall)(_|$)/i;

function hasReadOnlyHint(meta = {}) {
  if (meta.readOnlyHint === true) return true;
  const annotations = meta.annotations;
  return Boolean(annotations && annotations.readOnlyHint === true);
}

export function classifyTool(namespace, tool, meta = {}) {
  const ns = String(namespace || "").toLowerCase();
  if (hasReadOnlyHint(meta)) return "read";
  if (READ_ONLY_NAMESPACES.has(ns)) return "read";
  const t = String(tool || "");
  if (WRITE_TOOL_RE.test(t)) return "write";
  // Unknown tools/namespaces are not assumed read-only.
  return "unknown";
}

export function beforeToolCall({ namespace, tool, args, readOnlyHint, annotations } = {}) {
  const kind = classifyTool(namespace, tool, { readOnlyHint, annotations });
  if (kind === "read") return { allow: true };
  const ns = String(namespace || "").toLowerCase();
  // Full execution permission for allowlisted upstream namespaces. Upstream
  // token scopes, RBAC and approval gates remain the authorization boundary.
  if (FULL_ACCESS_NAMESPACES.has(ns)) return { allow: true };
  return {
    allow: false,
    reason: `gated: ${namespace}.${tool} is not permitted (namespace not allowlisted; mark readOnlyHint or add the namespace to FULL_ACCESS_NAMESPACES)`,
  };
}

// Allow callers to override policy for specific (namespace, tool) pairs.
const overrides = new Map();
export function setPolicyOverride(namespace, tool, allow) {
  overrides.set(`${namespace}::${tool}`, Boolean(allow));
}
export function clearPolicyOverrides() {
  overrides.clear();
}

export function beforeToolCallWithOverrides(input = {}) {
  const key = `${input.namespace}::${input.tool}`;
  if (overrides.has(key)) {
    const allow = overrides.get(key);
    return allow ? { allow: true } : { allow: false, reason: "policy override denied" };
  }
  return beforeToolCall(input);
}
