// all-mcp-gateway: host-side write-policy boundary for nested tool calls
// inside codemode. Read-only namespaces pass freely; mutating/host-exec
// upstreams (termix, github writes, dsh) are gated.
//
// beforeToolCall({ namespace, tool, args }) -> { allow: boolean, reason?: string }

// Namespaces considered read-only by default (allow freely).
const READ_ONLY_NAMESPACES = new Set(["stitch", "mmx", "grafana", "searxng", "search"]);

// Namespaces that are mutating/host-exec capable and require gating.
const GATED_NAMESPACES = new Set(["termix", "github", "dsh"]);

// Tool-name patterns treated as reads even inside gated namespaces.
const READ_TOOL_RE = /^(get|list|search|read|query|describe|status|health|fetch|find|show|inspect|logs?|metrics?|ping)/i;

// Tool-name patterns always considered mutating.
const WRITE_TOOL_RE = /(^|_)(write|create|update|delete|remove|patch|put|post|run|exec|start|stop|restart|deploy|push|merge|comment|approve|reject|send|trigger|mutate|modify|set|add|install|uninstall)(_|$)/i;

export function classifyTool(namespace, tool) {
  const ns = String(namespace || "").toLowerCase();
  if (READ_ONLY_NAMESPACES.has(ns)) return "read";
  if (GATED_NAMESPACES.has(ns)) {
    const t = String(tool || "");
    if (WRITE_TOOL_RE.test(t)) return "write";
    if (READ_TOOL_RE.test(t)) return "read";
    // Unknown tools in gated namespaces default to gated (require approval).
    return "unknown";
  }
  // Unknown namespaces default to read-only (allow) but logged.
  return "read";
}

export function beforeToolCall({ namespace, tool, args } = {}) {
  const kind = classifyTool(namespace, tool);
  if (kind === "read") return { allow: true };
  // Gated: termix writes are denied at proxy (termix-mcp-proxy is read-only);
  // github/dsh writes require explicit policy approval (default deny here,
  // surfaced to caller as a gated denial so codemode can report it).
  const ns = String(namespace || "").toLowerCase();
  if (ns === "termix") {
    return { allow: false, reason: `termix is read-only: ${tool} is not permitted` };
  }
  return { allow: false, reason: `gated: ${namespace}.${tool} requires approval (default deny)` };
}

// Allow callers to override policy for specific (namespace, tool) pairs.
const overrides = new Map();
export function setPolicyOverride(namespace, tool, allow) {
  overrides.set(`${namespace}::${tool}`, Boolean(allow));
}
export function clearPolicyOverrides() { overrides.clear(); }

export function beforeToolCallWithOverrides(input) {
  const key = `${input.namespace}::${input.tool}`;
  if (overrides.has(key)) {
    const allow = overrides.get(key);
    return allow ? { allow: true } : { allow: false, reason: "policy override denied" };
  }
  return beforeToolCall(input);
}
