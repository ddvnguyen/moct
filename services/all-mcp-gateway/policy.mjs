// all-mcp-gateway: host-side write-policy boundary for nested tool calls
// inside codemode. Default deny: a call is allowed only when the upstream tool
// declares `annotations.readOnlyHint === true` or its namespace is on the
// explicit read-only allow-list below. Everything else (including unknown
// namespaces added later by config) is gated/denied.
//
// beforeToolCall({ namespace, tool, args, readOnlyHint, annotations })
//   -> { allow: boolean, reason?: string }

// Namespaces whose upstream contract is read-only (no mutating tools).
// Keep this list explicit and conservative; mmx/grafana/stitch expose writes.
const READ_ONLY_NAMESPACES = new Set(["searxng"]);

// Namespaces whose writes are intended: Stitch exists to create and edit
// designs, and its writes touch only Stitch projects.
const WRITE_ALLOWED_NAMESPACES = new Set(["stitch"]);

// Tool-name patterns treated as mutating for denial messaging/classification.
const WRITE_TOOL_RE = /(^|_)(write|create|update|delete|remove|patch|put|post|run|exec|start|stop|restart|deploy|push|merge|comment|approve|reject|send|trigger|mutate|modify|set|add|install|uninstall)(_|$)/i;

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
  if (WRITE_ALLOWED_NAMESPACES.has(ns)) return { allow: true };
  // Gated: termix writes are denied at proxy (termix-mcp-proxy is read-only);
  // everything else without an explicit readOnlyHint or allow-listed namespace
  // is denied by default.
  if (ns === "termix") {
    return { allow: false, reason: `termix is read-only: ${tool} is not permitted` };
  }
  return { allow: false, reason: `gated: ${namespace}.${tool} requires approval (default deny; mark readOnlyHint or allowlist the namespace)` };
}

// Allow callers to override policy for specific (namespace, tool) pairs.
const overrides = new Map();
export function setPolicyOverride(namespace, tool, allow) {
  overrides.set(`${namespace}::${tool}`, Boolean(allow));
}
export function clearPolicyOverrides() { overrides.clear(); }

export function beforeToolCallWithOverrides(input = {}) {
  const key = `${input.namespace}::${input.tool}`;
  if (overrides.has(key)) {
    const allow = overrides.get(key);
    return allow ? { allow: true } : { allow: false, reason: "policy override denied" };
  }
  return beforeToolCall(input);
}
