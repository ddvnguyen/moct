// all-mcp-gateway: declarative upstream registry with hot-reload.
//
// Config file: /etc/all-mcp/mcpServers.json (override via ALL_MCP_CONFIG).
// Shape: { "mcpServers": { "<namespace>": { "transport": "streamable-http"|"stdio",
//   "url": "...", "command": "...", "args": [...], "env": {...}, "headers": {...} } } }
// Secrets come from /etc/all-mcp/env (loaded into process.env at startup) or
// from the entry's env/headers (which may reference ${ENV_VAR}).
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_CONFIG_PATH = process.env.ALL_MCP_CONFIG || "/etc/all-mcp/mcpServers.json";
const RELOAD_DEBOUNCE_MS = 250;

let current = { mcpServers: {} };
let missing = {}; // namespace -> [ENV_VAR names referenced by ${...} but unset or empty]
let listeners = [];
let watcher = null;
let debounceTimer = null;

function expandEnv(value, absent) {
  if (typeof value === "string") {
    return value.replace(/\$\{([^}]+)\}/g, (_, name) => {
      const resolved = process.env[name];
      if (!resolved) {
        absent.add(name);
        return "";
      }
      return resolved;
    });
  }
  if (Array.isArray(value)) return value.map((v) => expandEnv(v, absent));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandEnv(v, absent);
    return out;
  }
  return value;
}

// Namespaces whose entries reference unset secrets. The upstream manager skips
// these instead of connecting unauthenticated, and they connect on the next
// reload once the secret is present in the environment.
export function getMissingSecrets() {
  return Object.fromEntries(Object.entries(missing).map(([ns, names]) => [ns, [...names]]));
}

export function loadConfig(filePath = DEFAULT_CONFIG_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      current = { mcpServers: {} };
      missing = {};
      return current;
    }
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid JSON in ${filePath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object") throw new Error(`invalid config in ${filePath}`);
  const servers =
    parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {};
  const expanded = {};
  const absentByNs = {};
  for (const [ns, entry] of Object.entries(servers)) {
    const absent = new Set();
    expanded[ns] = expandEnv(entry, absent);
    if (absent.size) absentByNs[ns] = [...absent].sort();
  }
  current = { mcpServers: expanded };
  missing = absentByNs;
  return current;
}

export function getConfig() {
  return current;
}

export function onConfigChange(cb) {
  listeners.push(cb);
  return () => {
    listeners = listeners.filter((l) => l !== cb);
  };
}

function notify() {
  for (const cb of listeners) {
    try {
      cb(current);
    } catch (err) {
      console.error("config listener error:", err?.message || err);
    }
  }
}

export function watchConfig(filePath = DEFAULT_CONFIG_PATH) {
  if (watcher) return;
  try {
    watcher = fs.watch(path.dirname(filePath), { persistent: false }, (_event, filename) => {
      if (filename && path.basename(filePath) !== filename) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        try {
          loadConfig(filePath);
          notify();
        } catch (err) {
          console.error("config reload failed:", err?.message || err);
        }
      }, RELOAD_DEBOUNCE_MS);
    });
  } catch {
    // directory may not exist yet; fall back to no hot-reload
  }
}

export function stopWatch() {
  if (watcher) {
    watcher.close();
    watcher = null;
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}
