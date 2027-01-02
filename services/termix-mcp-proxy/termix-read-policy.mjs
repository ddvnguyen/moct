// termix-read-policy.mjs — the read-only gate for the Termix Operations
// Center proxy (M-1188, Phase 1).
//
// The proxy never trusts the upstream to be read-only: Termix write-blocking
// for `operations:read` has not been verified (M-1101: both action calls
// failed on argument shape). So the policy here is the allow-list of what a
// client may do through the proxy. Default deny: any method or tool id
// outside the read surface is rejected before any bytes reach the upstream.
//
// No secrets in this file. Paths are relative so the module can be
// unit-tested and imported from both the proxy and its test file.

import { readFileSync } from "node:fs";

// JSON-RPC methods that are not tool calls. `tools/call` is the only method
// that can invoke a tool, so it is the only one that needs a tool allow-list.
const READ_ONLY_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
]);

// Explicitly denied methods, so a client is told WHY instead of a generic
// "method not allowed". Anything not in either set is denied anyway.
const JSONRPC_ERROR = -32600;

const DENIED_METHODS = new Set([
  "tools/call",
  "resources/read",
  "resources/list",
  "resources/read_template",
  "prompts/get",
  "prompts/list",
  "completion/complete",
  "logging/setLevel",
  "sampling/createMessage",
  "roots/list",
]);

const MAX_BATCH_MESSAGES = 1;

export class DeniedError extends Error {
  // JSON-RPC error code for a request the proxy will not forward.
  static CODE = JSONRPC_ERROR;
  constructor(message, reason) {
    super(message);
    this.name = "DeniedError";
    this.reason = reason;
  }
}

/**
 * Read policy: the allow-lists a request must satisfy. `tools` is a Set/array
 * of tool ids; `snippets` maps a key `${toolId}\0${snippetId}\0${host}` to
 * {toolId, snippetId, host, arguments}.
 *
 * Empty allow-lists deny every tool/snippet until the real `tools/list` is
 * verified against Termix with the scoped key — tightened by the operator
 * from that output, never widened to make a test pass.
 */
export function createPolicy(tools, snippets, gated) {
  // Allow a single options object: createPolicy({ tools, snippets, gated }).
  if (tools && typeof tools === "object" && !Array.isArray(tools) && !(tools instanceof Set)) {
    const opts = tools;
    tools = opts.tools ?? opts.read ?? opts.readOnly ?? [];
    snippets = opts.snippets ?? {};
    gated = opts.gated ?? opts.gatedTools ?? opts.write ?? [];
  }
  const toolSet = new Set(tools ?? []);
  const snippetMap = new Map();
  for (const [key, entry] of Object.entries(snippets ?? {})) {
    snippetMap.set(key, entry);
  }
  const gatedSet = new Set(gated ?? []);
  return {
    tools: toolSet,
    snippets: snippetMap,
    gated: gatedSet,
    /** @returns {string | null} tool id for a `tools/call`, else null */
    inspect(message) {
      return inspectMessage(this, message);
    },
  };
}

/**
 * Inspect one JSON-RPC message against a policy and return its tool id (or
 * null when the message is not a tool call). Throws DeniedError when the
 * message may not pass through the proxy.
 */
export function inspectMessage(policy, message) {
  // A deny-all policy (empty tool/snippet sets, no fail-closed flag) is a
  // valid policy: it denies every tool call but still allows the meta
  // methods below. The only "unavailable" policy is a missing one.
  if (policy === null || policy === undefined) {
    throw new DeniedError("read policy is unavailable", "policy_unavailable");
  }
  // A missing/invalid manifest fails closed with an empty allow-list, so
  // every tool call is denied and only the protocol-level meta methods
  // remain. It must never look like "allow everything".
  const effective = policy.failed
    ? { tools: new Set(), snippets: new Map(), gated: new Set() }
    : policy;
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    throw new DeniedError("JSON-RPC message must be an object", "invalid_message");
  }
  if (message.jsonrpc !== "2.0") {
    throw new DeniedError("JSON-RPC version must be 2.0", "invalid_jsonrpc");
  }
  if (typeof message.method !== "string" || message.method === "") {
    throw new DeniedError("JSON-RPC message needs a string method", "invalid_method");
  }

  if (message.method === "tools/call") {
    const params = message.params ?? {};
    const toolId = typeof params.name === "string" ? params.name : null;
    if (!toolId) throw new DeniedError("tools/call needs a string params.name", "missing_tool");
    if (!effective.tools.has(toolId) && !effective.gated.has(toolId)) {
      throw new DeniedError(`tool "${toolId}" is not on the read-only allow-list`, "tool_denied");
    }
    const args =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments
        : {};
    // A tool that carries a snippet id or a free-form command in its
    // arguments must match one pinned (tool, snippet, host) combination
    // exactly — no extra or missing keys. A plain read call with neither
    // key is a normal read and passes. The pin applies to any tool that
    // appears in the snippet list too, so a caller cannot skip the pin by
    // omitting the snippet keys.
    if (
      [...effective.snippets.values()].some((e) => e.toolId === toolId) ||
      "snippetId" in args ||
      "command" in args
    ) {
      const pinned = resolveSnippet(effective, toolId, args);
      if (pinned === undefined) {
        throw new DeniedError(
          `snippet invocation for "${toolId}" is not on the fixed-combination list`,
          "snippet_denied",
        );
      }
    }
    return toolId;
  }

  if (DENIED_METHODS.has(message.method)) {
    throw new DeniedError(
      `method "${message.method}" is denied by the read-only proxy`,
      "method_denied",
    );
  }
  if (!READ_ONLY_METHODS.has(message.method)) {
    throw new DeniedError(
      `method "${message.method}" is not on the read-only allow-list`,
      "method_denied",
    );
  }
  return null;
}

/**
 * Resolve a snippet invocation to its pinned argument payload, or undefined
 * when (tool, snippet, host) is not on the fixed list. Arguments are
 * compared strictly (deep equality) so a client cannot swap a value in.
 */
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

export function resolveSnippet(policy, toolId, arguments_) {
  const args =
    arguments_ && typeof arguments_ === "object" && !Array.isArray(arguments_) ? arguments_ : {};
  for (const entry of policy.snippets.values()) {
    if (entry.toolId !== toolId) continue;
    if (args.host !== entry.host) continue;
    if (args.snippetId !== entry.snippetId) continue;
    const pinned = entry.arguments ?? {};
    if (!deepEqual(pinned, args)) continue;
    return pinned;
  }
  return undefined;
}

function pickKeys(obj, keys) {
  const out = {};
  for (const key of keys) {
    if (key in obj) out[key] = obj[key];
  }
  return out;
}

/**
 * Parse and inspect a raw JSON-RPC body against a policy. Throws
 * DeniedError for anything the proxy must not forward. Batches are
 * rejected.
 */
export function inspectBody(policy, body) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new DeniedError("body is not valid JSON", "invalid_json");
  }
  if (Array.isArray(parsed)) {
    throw new DeniedError("JSON-RPC batches are rejected by the read-only proxy", "batch_rejected");
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new DeniedError("JSON-RPC message must be an object", "invalid_message");
  }
  inspectMessage(policy, parsed);
  return body;
}

/**
 * Load the read-only allow-lists from a manifest file (or build a policy
 * from them). Missing/invalid manifest = deny everything and report
 * `failed` (fail closed), never deny nothing.
 *
 * Manifest shape:
 * { "tools": ["tool-a"],
 *   "snippets": [ { "toolId": "tool-a", "snippetId": "snap-1",
 *                  "host": "server-00",
 *                  "arguments": { "host": "server-00", "snippetId": "snap-1" } } ] }
 */
export function loadPolicy(manifestPath) {
  let raw;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (err) {
    // Fail closed: deny every tool and report the failure. The proxy refuses
    // to start on this state (see server.mjs), but a direct caller must get
    // the same deny, not an empty allow-list that permits everything.
    const deny = createPolicy([], {});
    return {
      failed: true,
      error: `read policy manifest not readable: ${manifestPath}`,
      policy: deny,
      errorCause: err?.code,
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    const deny = createPolicy([], {});
    return { failed: true, error: "read policy manifest is not valid JSON", policy: deny };
  }
  if (!manifest || typeof manifest !== "object") {
    const deny = createPolicy([], {});
    return { failed: true, error: "read policy manifest must be an object", policy: deny };
  }
  // Fail closed on a malformed manifest SHAPE, not just malformed entries:
  // a non-array `snippets` (e.g. a single object) used to load as "no
  // snippets" with `failed: false`, which let snippet tools pass the pin
  // check with ANY arguments (M-1188 review gap). Same for `tools`. An
  // empty array is still a valid deny-all state; a wrong shape is an error.
  if (!Array.isArray(manifest.tools)) {
    const deny = createPolicy([], {});
    return { failed: true, error: "read policy manifest tools must be an array", policy: deny };
  }
  if (!Array.isArray(manifest.snippets)) {
    const deny = createPolicy([], {});
    return { failed: true, error: "read policy manifest snippets must be an array", policy: deny };
  }
  // `gated` is optional for backward compatibility, but when present it must
  // be an array of tool ids (fail closed on a wrong shape, like snippets).
  const hasGated = Object.prototype.hasOwnProperty.call(manifest, "gated");
  if (hasGated && !Array.isArray(manifest.gated)) {
    const deny = createPolicy([], {});
    return { failed: true, error: "read policy manifest gated must be an array", policy: deny };
  }
  const tools = manifest.tools.filter((t) => typeof t === "string");
  const gated = hasGated ? manifest.gated.filter((t) => typeof t === "string") : [];
  const snippets = {};
  const entries = manifest.snippets;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      const deny = createPolicy([], {});
      return {
        failed: true,
        error: "read policy manifest contains an invalid snippet entry",
        policy: deny,
      };
    }
    if (
      typeof entry.toolId !== "string" ||
      typeof entry.snippetId !== "string" ||
      typeof entry.host !== "string"
    ) {
      const deny = createPolicy([], {});
      return {
        failed: true,
        error: "read policy manifest contains an invalid snippet entry",
        policy: deny,
      };
    }
    if (!entry.arguments || typeof entry.arguments !== "object" || Array.isArray(entry.arguments)) {
      const deny = createPolicy([], {});
      return {
        failed: true,
        error: "read policy manifest contains an invalid snippet entry",
        policy: deny,
      };
    }
    snippets[`${entry.toolId}\u0000${entry.snippetId}\u0000${entry.host}`] = {
      toolId: entry.toolId,
      snippetId: entry.snippetId,
      host: entry.host,
      arguments: entry.arguments,
    };
  }
  return { failed: false, error: "", policy: createPolicy(tools, snippets, gated) };
}
