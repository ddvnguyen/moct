// Persistent cloud identity registry & request-scoped AsyncLocalStorage for mmx-mcp (M-1385).
//
// Each cloud client (Claude, Gemini, Stitch Loop, ...) gets its own Multica
// `subtype="external"` agent and worker-scoped `mag_` token per workspace so
// writes, comments, docs, threads, and MOCT memory are attributed distinctly.
//
// Store path: $MMX_IDENTITIES_FILE (default /var/lib/mmx-mcp/identities.json,
// mode 0600, atomic .tmp + rename). Never committed to git and never returns
// plaintext `mag_` tokens in tool responses or logs.
//
// Legacy fallback: MULTICA_AGENT_TOKENS / MULTICA_AGENT_TOKEN are loaded as a
// built-in read-only identity `claude-arc` so existing direct mmx-mcp callers
// and unit tests continue working. When the registry has entries (or a request
// arrived through all-mcp-gateway), unbound writes fail closed instead of
// silently borrowing Claude Arc or the Owner PAT.
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";

export const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const LEGACY_SLUG = "claude-arc";
export const EXPIRING_SOON_MS = 14 * 24 * 60 * 60 * 1000;

export const identityStore = new AsyncLocalStorage();

export class IdentityError extends Error {}

export function identitiesFilePath(env = process.env) {
  return env.MMX_IDENTITIES_FILE || "/var/lib/mmx-mcp/identities.json";
}

export function normalizeSlug(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase();
}

export function isValidSlug(raw) {
  return SLUG_RE.test(normalizeSlug(raw));
}

export function tokenPrefixOf(token) {
  const t = String(token || "");
  if (!t) return "";
  return t.length <= 12 ? `${t.slice(0, 4)}…` : `${t.slice(0, 12)}…`;
}

export function isTokenExpired(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return false;
  const ts = Date.parse(String(expiresAt));
  if (!Number.isFinite(ts)) return false;
  return ts <= nowMs;
}

export function isTokenExpiringSoon(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return false;
  const ts = Date.parse(String(expiresAt));
  if (!Number.isFinite(ts)) return false;
  return ts > nowMs && ts - nowMs < EXPIRING_SOON_MS;
}

function emptyRegistry() {
  return { version: 1, default_identity: null, identities: {} };
}

let cached = { file: "", mtimeMs: -1, size: -1, data: emptyRegistry() };

function readRegistryFile(filePath = identitiesFilePath()) {
  try {
    const stat = fs.statSync(filePath);
    if (cached.file === filePath && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.data;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const data =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? {
            version: Number(parsed.version || 1),
            default_identity:
              typeof parsed.default_identity === "string" && parsed.default_identity.trim()
                ? normalizeSlug(parsed.default_identity)
                : null,
            identities:
              parsed.identities &&
              typeof parsed.identities === "object" &&
              !Array.isArray(parsed.identities)
                ? parsed.identities
                : {},
          }
        : emptyRegistry();
    cached = { file: filePath, mtimeMs: stat.mtimeMs, size: stat.size, data };
    return data;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      cached = { file: filePath, mtimeMs: -1, size: -1, data: emptyRegistry() };
      return cached.data;
    }
    throw new IdentityError(`failed to load identities file ${filePath}: ${err.message}`);
  }
}

export function resetRegistryCache() {
  cached = { file: "", mtimeMs: -1, size: -1, data: emptyRegistry() };
}

function writeRegistryFile(data, filePath = identitiesFilePath()) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
  resetRegistryCache();
}

export function parseLegacyTokens(env = process.env) {
  const out = new Map(); // lowercased ws id or slug -> token
  const raw = env.MULTICA_AGENT_TOKENS || "";
  if (raw.trim()) {
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      console.error("warning: MULTICA_AGENT_TOKENS is not valid JSON; ignored");
    }
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === "string" && v) out.set(k.toLowerCase(), v);
      }
    }
  }
  const legacy = env.MULTICA_AGENT_TOKEN || "";
  const defaultWs = env.MULTICA_WORKSPACE_ID || "";
  if (legacy && defaultWs && !out.has(defaultWs.toLowerCase())) {
    out.set(defaultWs.toLowerCase(), legacy);
  }
  return out;
}

function buildLegacyIdentity(env = process.env) {
  const tokens = parseLegacyTokens(env);
  if (!tokens.size) return null;
  const workspaces = {};
  for (const [wsKey, token] of tokens.entries()) {
    workspaces[wsKey] = {
      agent_id: env.MULTICA_AGENT_ID || "",
      agent_name: env.MULTICA_AGENT_NAME || "Claude Arc",
      subtype: "agent",
      token,
      token_prefix: tokenPrefixOf(token),
      token_scope: "worker",
      expires_at: null,
      moct_expert_id: env.MOCT_EXPERT_ID || "",
    };
  }
  return {
    slug: LEGACY_SLUG,
    display_name: env.MULTICA_AGENT_NAME || "Claude Arc",
    provider: "legacy",
    mode: "reused",
    built_in: true,
    read_only: true,
    created_at: null,
    workspaces,
  };
}

export function loadRegistry({ env = process.env, filePath = identitiesFilePath(env) } = {}) {
  const fileData = readRegistryFile(filePath);
  const defaultFromEnv = env.MMX_DEFAULT_IDENTITY ? normalizeSlug(env.MMX_DEFAULT_IDENTITY) : null;
  const defaultIdentity = defaultFromEnv || fileData.default_identity || null;
  const entries = new Map();
  for (const [k, v] of Object.entries(fileData.identities)) {
    const slug = normalizeSlug(k);
    if (!isValidSlug(slug) || !v || typeof v !== "object") continue;
    entries.set(slug, { ...v, slug });
  }
  const hasRegistered = entries.size > 0;
  const legacy = buildLegacyIdentity(env);
  if (legacy && !entries.has(LEGACY_SLUG)) {
    entries.set(LEGACY_SLUG, legacy);
  }
  return { defaultIdentity, hasRegistered, entries, fileData };
}

export function registeredSlugs(options = {}) {
  const { entries } = loadRegistry(options);
  return [...entries.keys()].sort();
}

export function getIdentity(slug, options = {}) {
  const s = normalizeSlug(slug);
  if (!s) return null;
  return loadRegistry(options).entries.get(s) || null;
}

export function workspaceEntryFor(identity, ws) {
  if (!identity || !identity.workspaces || typeof identity.workspaces !== "object") return null;
  const idKey = String(ws?.id || "").toLowerCase();
  const slugKey = String(ws?.slug || "").toLowerCase();
  const entries = Object.entries(identity.workspaces);
  if (idKey) {
    const hit = entries.find(([k]) => k.toLowerCase() === idKey);
    if (hit) return hit[1];
  }
  if (slugKey) {
    const hit = entries.find(([k]) => k.toLowerCase() === slugKey);
    if (hit) return hit[1];
  }
  return null;
}

function redactWorkspaceEntry(wsKey, entry, nowMs = Date.now()) {
  const expired = isTokenExpired(entry?.expires_at, nowMs);
  const expiringSoon = isTokenExpiringSoon(entry?.expires_at, nowMs);
  const hasToken = Boolean(entry?.token && String(entry.token).startsWith("mag_"));
  return {
    workspace: wsKey,
    agent_id: entry?.agent_id || null,
    agent_name: entry?.agent_name || null,
    subtype: entry?.subtype || "external",
    token_prefix: entry?.token_prefix || tokenPrefixOf(entry?.token),
    token_scope: entry?.token_scope || "worker",
    expires_at: entry?.expires_at || null,
    expired,
    expiring_soon: expiringSoon,
    valid_token: hasToken && !expired,
    moct_expert_id:
      entry?.moct_expert_id || (entry?.agent_id ? `multica:agent:${entry.agent_id}` : null),
  };
}

export function redactIdentity(identity, defaultIdentity = null, nowMs = Date.now()) {
  const wsMap = {};
  let anyExpiring = false;
  let primaryAgentId = null;
  let primarySubtype = null;
  let primaryPrefix = null;
  let primaryExpires = null;
  for (const [wsKey, entry] of Object.entries(identity.workspaces || {})) {
    const red = redactWorkspaceEntry(wsKey, entry, nowMs);
    wsMap[wsKey] = red;
    if (red.expiring_soon) anyExpiring = true;
    if (!primaryAgentId && red.agent_id) primaryAgentId = red.agent_id;
    if (!primarySubtype && red.subtype) primarySubtype = red.subtype;
    if (!primaryPrefix && red.token_prefix) primaryPrefix = red.token_prefix;
    if (!primaryExpires && red.expires_at) primaryExpires = red.expires_at;
  }
  return {
    slug: identity.slug,
    display_name: identity.display_name || identity.slug,
    provider: identity.provider || "unknown",
    mode: identity.mode || "created",
    built_in: Boolean(identity.built_in),
    agent_id: primaryAgentId,
    subtype: primarySubtype,
    token_prefix: primaryPrefix,
    expires_at: primaryExpires,
    expiring_soon: anyExpiring,
    is_default: Boolean(defaultIdentity && defaultIdentity === identity.slug),
    created_at: identity.created_at || null,
    workspaces: wsMap,
  };
}

export function listIdentities(options = {}) {
  const { defaultIdentity, entries } = loadRegistry(options);
  const nowMs = Date.now();
  return [...entries.values()]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((id) => redactIdentity(id, defaultIdentity, nowMs));
}

export function currentIdentityContext() {
  return identityStore.getStore() || null;
}

/**
 * Resolve the active identity for a workspace:
 *  1. explicit overrideSlug (per-call arg)
 *  2. identityStore.identitySlug (set from X-Toolbox-Identity or parent run)
 *  3. configured defaultIdentity (MMX_DEFAULT_IDENTITY or file default_identity)
 *  4. built-in legacy `claude-arc` ONLY when no registry entries exist and the
 *     request did NOT come from all-mcp-gateway (keeps direct legacy callers &
 *     existing unit tests working without ever silently falling back on gateway writes).
 */
export function resolveActiveIdentity(ws, overrideSlug = "", options = {}) {
  const env = options.env || process.env;
  const ctx = currentIdentityContext();
  const { defaultIdentity, hasRegistered, entries } = loadRegistry({ env, ...options });
  const explicitArg = normalizeSlug(overrideSlug);

  let slug = "";
  let source = "none";

  if (explicitArg) {
    slug = explicitArg;
    source = "arg";
  } else if (ctx?.identitySlug) {
    slug = normalizeSlug(ctx.identitySlug);
    source = ctx.resolutionSource || "path";
  } else if (defaultIdentity) {
    slug = defaultIdentity;
    source = "default";
  } else if (!hasRegistered && !ctx?.viaGateway && entries.has(LEGACY_SLUG)) {
    slug = LEGACY_SLUG;
    source = "legacy";
  }

  if (!slug) {
    return {
      slug: null,
      source: "none",
      identity: null,
      wsEntry: null,
      registered: [...entries.keys()].sort(),
    };
  }
  const identity = entries.get(slug) || null;
  if (!identity) {
    return {
      slug,
      source,
      identity: null,
      wsEntry: null,
      unknown: true,
      registered: [...entries.keys()].sort(),
    };
  }
  const wsEntry = workspaceEntryFor(identity, ws);
  return {
    slug,
    source,
    identity,
    wsEntry,
    unknown: false,
    registered: [...entries.keys()].sort(),
  };
}

export function runWithIdentity(ctx, fn) {
  return identityStore.run(
    {
      identitySlug: ctx?.identitySlug ? normalizeSlug(ctx.identitySlug) : null,
      resolutionSource: ctx?.resolutionSource || (ctx?.identitySlug ? "arg" : "none"),
      ownerVerified: Boolean(ctx?.ownerVerified),
      ownerEmail: ctx?.ownerEmail || null,
      viaGateway: Boolean(ctx?.viaGateway),
    },
    fn,
  );
}

// ---- Registry mutations (used by seeding scripts and S4 identities_admin) ----

export function registerIdentity(input, options = {}) {
  const filePath = options.filePath || identitiesFilePath(options.env || process.env);
  const slug = normalizeSlug(input?.slug);
  if (!isValidSlug(slug)) {
    throw new IdentityError(`invalid identity slug "${input?.slug || ""}" (must match ${SLUG_RE})`);
  }
  if (slug === LEGACY_SLUG) {
    throw new IdentityError(`cannot overwrite built-in legacy identity "${LEGACY_SLUG}"`);
  }
  const fileData = readRegistryFile(filePath);
  const existing = fileData.identities[slug] || {
    slug,
    display_name: input.display_name || slug,
    provider: input.provider || "custom",
    mode: input.mode === "reused" ? "reused" : "created",
    created_at: new Date().toISOString(),
    workspaces: {},
  };
  if (input.display_name) existing.display_name = String(input.display_name);
  if (input.provider) existing.provider = String(input.provider);
  if (input.mode === "created" || input.mode === "reused") existing.mode = input.mode;
  if (input.workspaces && typeof input.workspaces === "object") {
    existing.workspaces = { ...(existing.workspaces || {}) };
    for (const [wsId, wsEntry] of Object.entries(input.workspaces)) {
      const token = String(wsEntry.token || "");
      if (token && !token.startsWith("mag_")) {
        throw new IdentityError(`workspace ${wsId}: token must start with mag_`);
      }
      const agentId = String(wsEntry.agent_id || "");
      existing.workspaces[wsId] = {
        agent_id: agentId,
        agent_name: String(wsEntry.agent_name || existing.display_name),
        subtype: String(wsEntry.subtype || "external"),
        token,
        token_prefix: tokenPrefixOf(token),
        token_scope: String(wsEntry.token_scope || "worker"),
        expires_at: wsEntry.expires_at || null,
        moct_expert_id: wsEntry.moct_expert_id || (agentId ? `multica:agent:${agentId}` : ""),
      };
    }
  }
  const next = {
    version: 1,
    default_identity: input.set_default ? slug : fileData.default_identity || null,
    identities: { ...fileData.identities, [slug]: existing },
  };
  writeRegistryFile(next, filePath);
  return redactIdentity(existing, next.default_identity);
}

export function rotateIdentityToken(slugRaw, workspaceId, tokenMeta, options = {}) {
  const filePath = options.filePath || identitiesFilePath(options.env || process.env);
  const slug = normalizeSlug(slugRaw);
  const fileData = readRegistryFile(filePath);
  const existing = fileData.identities[slug];
  if (!existing) throw new IdentityError(`unknown identity "${slug}"`);
  const token = String(tokenMeta?.token || "");
  if (!token.startsWith("mag_")) {
    throw new IdentityError("new token must start with mag_");
  }
  const wsKey = String(workspaceId || "").trim();
  if (!wsKey) throw new IdentityError("workspaceId is required");
  const prev = existing.workspaces?.[wsKey] || {};
  existing.workspaces = {
    ...(existing.workspaces || {}),
    [wsKey]: {
      ...prev,
      token,
      token_prefix: tokenPrefixOf(token),
      token_scope: String(tokenMeta?.token_scope || prev.token_scope || "worker"),
      expires_at: tokenMeta?.expires_at || null,
    },
  };
  const next = {
    ...fileData,
    identities: { ...fileData.identities, [slug]: existing },
  };
  writeRegistryFile(next, filePath);
  return redactIdentity(existing, next.default_identity);
}

export function removeIdentity(slugRaw, options = {}) {
  const filePath = options.filePath || identitiesFilePath(options.env || process.env);
  const slug = normalizeSlug(slugRaw);
  if (slug === LEGACY_SLUG) {
    throw new IdentityError(`cannot remove built-in legacy identity "${LEGACY_SLUG}"`);
  }
  const fileData = readRegistryFile(filePath);
  if (!fileData.identities[slug]) throw new IdentityError(`unknown identity "${slug}"`);
  const identities = { ...fileData.identities };
  delete identities[slug];
  const next = {
    ...fileData,
    default_identity: fileData.default_identity === slug ? null : fileData.default_identity,
    identities,
  };
  writeRegistryFile(next, filePath);
  return { removed: slug };
}

export function setDefaultIdentity(slugRaw, options = {}) {
  const filePath = options.filePath || identitiesFilePath(options.env || process.env);
  const slug = slugRaw ? normalizeSlug(slugRaw) : null;
  const fileData = readRegistryFile(filePath);
  if (slug && !fileData.identities[slug]) {
    throw new IdentityError(
      `unknown identity "${slug}". Registered: ${Object.keys(fileData.identities).sort().join(", ") || "(none)"}`,
    );
  }
  const next = { ...fileData, default_identity: slug };
  writeRegistryFile(next, filePath);
  return { default_identity: slug };
}

// ---- `identity` MCP tool (exposed as mmx_identity in codemode) ----

export const IDENTITY_TOOLS = [
  {
    def: {
      name: "identity",
      title: "MMX cloud identity",
      description:
        "Inspect or select the MMX cloud identity used for writes, comments, threads, and MOCT memory. Actions: list (read-only), current (read-only), use (validates slug + workspace mag_ token and selects it for this session/codemode store). Never returns plaintext tokens.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "current", "use"],
            description: "Action: list, current, or use",
          },
          identity: {
            type: "string",
            description:
              'Identity slug (required for action="use", e.g. "claude", "gemini", "stitch-loop").',
          },
        },
        required: ["action"],
        additionalProperties: false,
      },
    },
    async run(args, ctx = {}) {
      const action = String(args?.action || "")
        .trim()
        .toLowerCase();
      const ws = ctx.workspace || { id: process.env.MULTICA_WORKSPACE_ID || "", slug: "" };
      if (action === "list") {
        const identities = listIdentities();
        const { defaultIdentity } = loadRegistry();
        return {
          default_identity: defaultIdentity,
          count: identities.length,
          identities,
        };
      }
      if (action === "current") {
        const resolved = resolveActiveIdentity(ws, args?.identity || "");
        const wsEntry = resolved.wsEntry;
        const expired = isTokenExpired(wsEntry?.expires_at);
        const valid = Boolean(
          wsEntry?.token && String(wsEntry.token).startsWith("mag_") && !expired,
        );
        return {
          active_identity: resolved.unknown ? null : resolved.slug,
          requested_identity: resolved.unknown ? resolved.slug : undefined,
          resolution_source: resolved.source,
          workspace: ws.slug || ws.id || null,
          valid_token: valid,
          token_prefix: wsEntry ? wsEntry.token_prefix || tokenPrefixOf(wsEntry.token) : null,
          expires_at: wsEntry?.expires_at || null,
          expiring_soon: wsEntry ? isTokenExpiringSoon(wsEntry.expires_at) : false,
          agent_id: wsEntry?.agent_id || null,
          moct_expert_id:
            wsEntry?.moct_expert_id ||
            (wsEntry?.agent_id ? `multica:agent:${wsEntry.agent_id}` : null),
          registered_identities: resolved.registered,
        };
      }
      if (action === "use") {
        const target = normalizeSlug(args?.identity);
        if (!target) {
          throw new IdentityError(
            `identity is required for action="use". Registered: ${registeredSlugs().join(", ") || "(none)"}`,
          );
        }
        const resolved = resolveActiveIdentity(ws, target);
        if (resolved.unknown || !resolved.identity) {
          throw new IdentityError(
            `unknown identity "${target}". Registered: ${resolved.registered.join(", ") || "(none)"}`,
          );
        }
        const wsEntry = resolved.wsEntry;
        const wsLabel = ws.slug || ws.id || "this workspace";
        if (!wsEntry?.token || !String(wsEntry.token).startsWith("mag_")) {
          throw new IdentityError(
            `identity "${target}" has no mag_ token configured for workspace ${wsLabel}`,
          );
        }
        if (isTokenExpired(wsEntry.expires_at)) {
          throw new IdentityError(
            `identity "${target}" token in workspace ${wsLabel} expired at ${wsEntry.expires_at}`,
          );
        }
        return {
          active_identity: resolved.slug,
          display_name: resolved.identity.display_name || resolved.slug,
          provider: resolved.identity.provider || "unknown",
          workspace: ws.slug || ws.id || null,
          agent_id: wsEntry.agent_id || null,
          subtype: wsEntry.subtype || "external",
          token_prefix: wsEntry.token_prefix || tokenPrefixOf(wsEntry.token),
          expires_at: wsEntry.expires_at || null,
          expiring_soon: isTokenExpiringSoon(wsEntry.expires_at),
          moct_expert_id:
            wsEntry.moct_expert_id ||
            (wsEntry.agent_id ? `multica:agent:${wsEntry.agent_id}` : null),
        };
      }
      throw new IdentityError(
        `unknown identity action "${action}" (expected list, current, or use)`,
      );
    },
  },
];
