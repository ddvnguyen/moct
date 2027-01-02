// Config admin tools for mmx-mcp (M-1145). Grouped action tools cover the MMX
// configuration APIs: workspaces & settings, agents, squads, runtimes, model
// tiers, autopilots, MCP servers, projects and the issue catalog.
//
// Every call uses the workspace's mag_ agent token (writes.mjs): reads and
// writes alike, so nothing here ever borrows the owner PAT and a workspace
// without a token fails closed. Actions the server reserves for a person or a
// trusted run (workspace settings, MCP library, runtime profiles, protected
// agents/squads/autopilots, mcp_config/custom_args, project deletion) need an
// admin-scoped mag_ token minted by a workspace owner; an ordinary token gets a
// clear refusal, not a fallback.
//
// Read actions return { read_only: true, result }. Mutations fetch the previous
// state where the API allows it and return { read_only: false, before, after },
// with actor and workspace so every config change carries its audit trail.
import { agentId, api as writeApi, need, WriteError } from "./writes.mjs";
import { currentWorkspace, currentWorkspaceId } from "./workspaces.mjs";

const enc = encodeURIComponent;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const num = (description) => ({ type: "number", description });
const bool = (description) => ({ type: "boolean", description });
const strArr = (description) => ({ type: "array", items: { type: "string" }, description });
const obj = (description) => ({ type: "object", description });
const anyOf = (description) => ({ description });
const schema = (properties, required = ["action"]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const WS_ID = () => currentWorkspaceId();
const wsBase = () => `/api/workspaces/${enc(WS_ID())}`;

export class AdminError extends Error {}

// Conservative annotations for grouped tools: they contain both read-only and
// mutating actions, so the tool is never advertised as read-only and clients
// treat destructive actions in it carefully. Read results carry read_only:true.
const ADMIN_ANN = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const audit = () => ({
  workspace: { id: currentWorkspaceId(), slug: currentWorkspace().slug || undefined },
  actor: agentId ? { type: "agent", id: agentId } : { type: "agent" },
});

// Never echo secret-bearing fields back through a tool result.
const SECRET_KEY = /(^|_)(token|secret|password|passphrase)(_|$)|^custom_env$|^mcp_config$/i;
function scrub(value) {
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY.test(k) || k === "config" || k === "webhook_url") continue;
      out[k] = scrub(v);
    }
    return out;
  }
  return value;
}

const read = (tool, data) => ({ tool, ...audit(), read_only: true, result: scrub(data) });
const changed = (tool, action, before, after, extra = {}) => ({
  tool,
  ...audit(),
  action,
  read_only: false,
  before: scrub(before),
  after: scrub(after),
  ...extra,
});
const actionOf = (args, actions) => {
  const a = typeof args.action === "string" ? args.action.trim() : "";
  if (!actions.includes(a)) throw new AdminError(`action must be one of: ${actions.join(", ")}`);
  return a;
};
const uuidArg = (args, key) => {
  const v = need(args, key);
  if (!UUID.test(v)) throw new AdminError(`${key} must be a UUID`);
  return v;
};
const pick = (args, keys) => {
  const out = {};
  for (const k of keys) if (k in args && args[k] !== undefined) out[k] = args[k];
  return out;
};
const requireSome = (out, what) => {
  if (!Object.keys(out).length) throw new AdminError(`${what} must be provided`);
  return out;
};
const requireBool = (args, key) => {
  if (typeof args[key] !== "boolean") throw new AdminError(`${key} must be true or false`);
  return args[key];
};
const requireInt = (args, key, min, max) => {
  const v = args[key];
  if (!Number.isInteger(v) || v < min || v > max)
    throw new AdminError(`${key} must be an integer between ${min} and ${max}`);
  return v;
};
const requireArray = (args, key) => {
  if (!Array.isArray(args[key])) throw new AdminError(`${key} must be an array`);
  return args[key];
};

async function call(method, path, body) {
  try {
    return await writeApi(method, path, body);
  } catch (err) {
    if (err instanceof WriteError) {
      if (/HTTP 403/.test(err.message)) {
        const ws = currentWorkspace();
        const label = ws.slug || ws.id || "this workspace";
        const actor = agentId ? ` for agent ${agentId}` : "";
        const reason = err.message.replace(/^Multica returned HTTP 403 for /, "");
        throw new AdminError(
          `config change refused in workspace ${label} (HTTP 403): ${reason}. This action needs an admin-scoped mag_ agent token${actor} in this workspace: a workspace owner mints one at POST /api/agents/{id}/tokens with {"scope":"admin"} and configures it in MULTICA_AGENT_TOKENS for the workspace. An ordinary mag_ token and the owner PAT are not used as a fallback.`,
        );
      }
      throw new AdminError(err.message);
    }
    throw err;
  }
}

// Previous state is best effort: a read failure must not hide the mutation's
// own result or refusal.
async function prior(path) {
  try {
    return await call("GET", path);
  } catch {
    return null;
  }
}

const fromList = (list, id) =>
  Array.isArray(list)
    ? list.find((x) => x && (x.id === id || x.tier_id === id || x.server_id === id)) || null
    : null;

// ---- workspace_admin ----------------------------------------------------------

const WORKSPACE_ACTIONS = [
  "get",
  "update",
  "get_interactions",
  "update_interactions",
  "get_moct",
  "update_moct",
  "get_turn_end_router",
  "update_turn_end_router",
];

const workspaceTool = {
  def: {
    name: "workspace_admin",
    title: "Workspace & settings admin",
    description:
      "Read or change one workspace's metadata and settings. Read-only actions: get, get_interactions, get_moct, get_turn_end_router. Mutations: update (name, description, context, issue_prefix), update_interactions (timeout_seconds, ask_plan_offline_timeout_seconds; null resets to default), update_moct (memory_inject), update_turn_end_router (mode off|shadow|on). Metadata and settings writes need an admin-scoped mag_ agent token; results carry actor, workspace and before/after.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: WORKSPACE_ACTIONS, description: "Action to perform." },
      name: str("Workspace name (update)."),
      description: str("Workspace description (update)."),
      context: str("Workspace context Markdown (update)."),
      issue_prefix: str("Issue prefix, e.g. M (update; cannot be empty)."),
      timeout_seconds: {
        type: ["integer", "null"],
        description:
          "ask/plan online timeout in seconds, or null for default (update_interactions).",
      },
      ask_plan_offline_timeout_seconds: {
        type: ["integer", "null"],
        description:
          "ask/plan offline timeout in seconds, or null for default (update_interactions).",
      },
      memory_inject: bool("Whether a run gets the pre-run memory block (update_moct)."),
      mode: {
        type: "string",
        enum: ["off", "shadow", "on"],
        description: "Turn-end router mode (update_turn_end_router).",
      },
    }),
  },
  async run(a) {
    const action = actionOf(a, WORKSPACE_ACTIONS);
    const base = wsBase();
    switch (action) {
      case "get":
        return read("workspace_admin", await call("GET", base));
      case "get_interactions":
        return read("workspace_admin", await call("GET", `${base}/interactions`));
      case "get_moct":
        return read("workspace_admin", await call("GET", `${base}/moct`));
      case "get_turn_end_router":
        return read("workspace_admin", await call("GET", `${base}/turn-end-router`));
      case "update": {
        if (typeof a.issue_prefix === "string" && !a.issue_prefix.trim())
          throw new AdminError("issue_prefix cannot be empty");
        const body = requireSome(
          pick(a, ["name", "description", "context", "issue_prefix"]),
          "at least one workspace field",
        );
        const before = await prior(base);
        const after = await call("PATCH", base, body);
        return changed("workspace_admin", action, before, after);
      }
      case "update_interactions": {
        const body = {};
        for (const k of ["timeout_seconds", "ask_plan_offline_timeout_seconds"])
          if (k in a) {
            if (a[k] !== null && !Number.isInteger(a[k]))
              throw new AdminError(`${k} must be an integer or null`);
            body[k] = a[k];
          }
        requireSome(body, "timeout_seconds or ask_plan_offline_timeout_seconds");
        const before = await prior(`${base}/interactions`);
        const after = await call("PUT", `${base}/interactions`, body);
        return changed("workspace_admin", action, before, after);
      }
      case "update_moct": {
        const body = { memory_inject: requireBool(a, "memory_inject") };
        const before = await prior(`${base}/moct`);
        const after = await call("PUT", `${base}/moct`, body);
        return changed("workspace_admin", action, before, after);
      }
      case "update_turn_end_router": {
        if (!["off", "shadow", "on"].includes(a.mode))
          throw new AdminError('mode must be "off", "shadow" or "on"');
        const before = await prior(`${base}/turn-end-router`);
        const after = await call("PUT", `${base}/turn-end-router`, { mode: a.mode });
        return changed("workspace_admin", action, before, after);
      }
    }
  },
};

// ---- agents_admin -------------------------------------------------------------

const AGENT_ACTIONS = [
  "list",
  "get",
  "create",
  "update",
  "archive",
  "restore",
  "skills_list",
  "skills_set",
  "skills_add",
  "skill_enabled",
  "skill_remove",
  "labels_list",
  "labels_attach",
  "labels_detach",
];
const AGENT_WRITE_FIELDS = [
  "name",
  "description",
  "instructions",
  "conversation_starters",
  "avatar_url",
  "runtime_id",
  "runtime_config",
  "session_policy",
  "model",
  "thinking_level",
  "service_tier",
  "status",
  "max_concurrent_tasks",
  "role",
  "tier_role",
  "use_tiers",
  "tier_ids",
  "subtype",
  "implements_role_id",
  "visibility",
  "permission_mode",
  "invocation_targets",
  "composio_toolkit_allowlist",
  "custom_args",
  "mcp_config",
  "tool_details_visibility",
  "skill_ids",
];

const agentsTool = {
  def: {
    name: "agents_admin",
    title: "Agents admin",
    description:
      "Inspect and configure agents in the workspace. Read-only actions: list, get, skills_list, labels_list. Mutations: create, update (instructions, model, runtime_id, tiers, status, limits, mcp_config, custom_args, ...), archive, restore, skills_set, skills_add, skill_enabled, skill_remove, labels_attach, labels_detach. Config changes use the workspace mag_ token; protected or owner-only targets need an admin-scoped token. Returns before/after for mutations.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: AGENT_ACTIONS, description: "Action to perform." },
      agent_id: str(
        "Target agent UUID (required for get/update/archive/restore/skills_*/labels_*).",
      ),
      name: str("Agent name (create/update)."),
      description: str("Agent description."),
      instructions: str("Agent instructions / system prompt."),
      conversation_starters: {
        type: "array",
        items: { type: "object" },
        description: "Conversation starters.",
      },
      avatar_url: str("Avatar URL."),
      runtime_id: str("Bound runtime UUID."),
      runtime_config: obj("Runtime config object."),
      session_policy: anyOf("Session policy object, or null to clear."),
      model: str("Model override."),
      thinking_level: str("Thinking level (empty string clears)."),
      service_tier: str("Service tier / Codex catalog id (empty string clears)."),
      status: str("Agent status."),
      max_concurrent_tasks: int("Maximum concurrent tasks."),
      role: str("Agent tier role."),
      tier_role: str("Role-only tier role."),
      use_tiers: bool("Use workspace tiers instead of a single runtime/model."),
      tier_ids: strArr("Tier UUIDs for this agent."),
      subtype: str("Agent subtype (e.g. role)."),
      implements_role_id: str("Role UUID this agent implements (empty clears)."),
      visibility: str("Visibility / permission target (update)."),
      permission_mode: str("Invocation permission mode."),
      invocation_targets: {
        type: "array",
        items: { type: "object" },
        description: "Invocation targets.",
      },
      composio_toolkit_allowlist: strArr(
        "Composio toolkit allowlist ([] clears to empty, null clears to unset).",
      ),
      custom_args: strArr("Custom CLI arguments."),
      mcp_config: anyOf("MCP config object (secret-bearing; needs admin scope)."),
      tool_details_visibility: {
        type: "string",
        enum: ["everyone", "restricted"],
        description: "Who sees this agent's tool details.",
      },
      skill_ids: strArr("Skill UUIDs for skills_set / skills_add / create."),
      skill_id: str("Skill UUID for skill_enabled / skill_remove."),
      enabled: bool("Enable or disable the agent skill (skill_enabled)."),
      label_id: str("Label UUID for labels_attach / labels_detach."),
    }),
  },
  async run(a) {
    const action = actionOf(a, AGENT_ACTIONS);
    switch (action) {
      case "list":
        return read("agents_admin", await call("GET", `/api/agents?workspace_id=${enc(WS_ID())}`));
      case "get":
        return read(
          "agents_admin",
          await call("GET", `/api/agents/${enc(uuidArg(a, "agent_id"))}`),
        );
      case "create": {
        const body = pick(a, AGENT_WRITE_FIELDS);
        need(a, "name");
        body.name = need(a, "name");
        const after = await call("POST", "/api/agents", body);
        return changed("agents_admin", action, null, after);
      }
      case "update": {
        const id = uuidArg(a, "agent_id");
        const body = requireSome(
          pick(
            a,
            AGENT_WRITE_FIELDS.filter((k) => k !== "skill_ids"),
          ),
          "at least one agent field",
        );
        const before = await prior(`/api/agents/${enc(id)}`);
        const after = await call("PUT", `/api/agents/${enc(id)}`, body);
        return changed("agents_admin", action, before, after);
      }
      case "archive":
      case "restore": {
        const id = uuidArg(a, "agent_id");
        const before = await prior(`/api/agents/${enc(id)}`);
        const after = await call("POST", `/api/agents/${enc(id)}/${action}`);
        return changed("agents_admin", action, before, after);
      }
      case "skills_list":
        return read(
          "agents_admin",
          await call("GET", `/api/agents/${enc(uuidArg(a, "agent_id"))}/skills`),
        );
      case "skills_set":
      case "skills_add": {
        const id = uuidArg(a, "agent_id");
        const skillIds = requireArray(a, "skill_ids");
        const before = await prior(`/api/agents/${enc(id)}/skills`);
        const after =
          action === "skills_set"
            ? await call("PUT", `/api/agents/${enc(id)}/skills`, { skill_ids: skillIds })
            : await call("POST", `/api/agents/${enc(id)}/skills/add`, { skill_ids: skillIds });
        return changed("agents_admin", action, before, after);
      }
      case "skill_enabled":
      case "skill_remove": {
        const id = uuidArg(a, "agent_id");
        const skillId = uuidArg(a, "skill_id");
        const before = await prior(`/api/agents/${enc(id)}/skills`);
        const after =
          action === "skill_enabled"
            ? await call("PUT", `/api/agents/${enc(id)}/skills/${enc(skillId)}/enabled`, {
                enabled: requireBool(a, "enabled"),
              })
            : await call("DELETE", `/api/agents/${enc(id)}/skills/${enc(skillId)}`);
        return changed("agents_admin", action, before, after);
      }
      case "labels_list":
        return read(
          "agents_admin",
          await call("GET", `/api/agents/${enc(uuidArg(a, "agent_id"))}/labels`),
        );
      case "labels_attach":
      case "labels_detach": {
        const id = uuidArg(a, "agent_id");
        const labelId = uuidArg(a, "label_id");
        const path = `/api/agents/${enc(id)}/labels`;
        const before = await prior(path);
        const after =
          action === "labels_attach"
            ? await call("POST", path, { label_id: labelId })
            : await call("DELETE", `${path}/${enc(labelId)}`);
        return changed("agents_admin", action, before, after);
      }
    }
  },
};

// ---- squads_admin -------------------------------------------------------------

const SQUAD_ACTIONS = [
  "list",
  "get",
  "create",
  "update",
  "delete",
  "members_list",
  "member_add",
  "member_role",
  "member_remove",
  "briefs_list",
];

const squadsTool = {
  def: {
    name: "squads_admin",
    title: "Squads admin",
    description:
      "Inspect and configure squads and their membership. Read-only actions: list, get, members_list, briefs_list. Mutations: create, update, delete, member_add, member_role, member_remove. Uses the workspace mag_ token; a protected squad needs admin scope. Returns before/after for mutations.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: SQUAD_ACTIONS, description: "Action to perform." },
      squad_id: str("Squad UUID (required except list/create)."),
      name: str("Squad name (create/update)."),
      description: str("Squad description."),
      instructions: str("Squad instructions."),
      handoff_mode: str("Squad handoff mode."),
      leader_id: str("Leader agent UUID (create/update)."),
      avatar_url: str("Avatar URL."),
      member_type: { type: "string", enum: ["agent", "member"], description: "Squad member kind." },
      member_id: str("Member UUID (agent or workspace member UUID)."),
      role: str("Member role in the squad (member_add/member_role)."),
    }),
  },
  async run(a) {
    const action = actionOf(a, SQUAD_ACTIONS);
    const squadId = () => uuidArg(a, "squad_id");
    switch (action) {
      case "list":
        return read("squads_admin", await call("GET", "/api/squads"));
      case "get":
        return read("squads_admin", await call("GET", `/api/squads/${enc(squadId())}`));
      case "create": {
        const body = { name: need(a, "name"), leader_id: uuidArg(a, "leader_id") };
        body.description = typeof a.description === "string" ? a.description : "";
        if (typeof a.avatar_url === "string") body.avatar_url = a.avatar_url;
        const after = await call("POST", "/api/squads", body);
        return changed("squads_admin", action, null, after);
      }
      case "update": {
        const id = squadId();
        const body = requireSome(
          pick(a, [
            "name",
            "description",
            "instructions",
            "handoff_mode",
            "leader_id",
            "avatar_url",
          ]),
          "at least one squad field",
        );
        const before = await prior(`/api/squads/${enc(id)}`);
        const after = await call("PUT", `/api/squads/${enc(id)}`, body);
        return changed("squads_admin", action, before, after);
      }
      case "delete": {
        const id = squadId();
        const before = await prior(`/api/squads/${enc(id)}`);
        const after = await call("DELETE", `/api/squads/${enc(id)}`);
        return changed("squads_admin", action, before, after);
      }
      case "members_list":
        return read("squads_admin", await call("GET", `/api/squads/${enc(squadId())}/members`));
      case "briefs_list":
        return read("squads_admin", await call("GET", `/api/squads/${enc(squadId())}/briefs`));
      case "member_add":
      case "member_role":
      case "member_remove": {
        const id = squadId();
        const memberType = need(a, "member_type");
        if (!["agent", "member"].includes(memberType))
          throw new AdminError('member_type must be "agent" or "member"');
        const memberId = uuidArg(a, "member_id");
        const before = await prior(`/api/squads/${enc(id)}/members`);
        let after;
        if (action === "member_add") {
          const body = { member_type: memberType, member_id: memberId };
          if (typeof a.role === "string" && a.role.trim()) body.role = a.role.trim();
          after = await call("POST", `/api/squads/${enc(id)}/members`, body);
        } else if (action === "member_role") {
          after = await call("PATCH", `/api/squads/${enc(id)}/members/role`, {
            member_type: memberType,
            member_id: memberId,
            role: need(a, "role"),
          });
        } else {
          after = await call("DELETE", `/api/squads/${enc(id)}/members`, {
            member_type: memberType,
            member_id: memberId,
          });
        }
        return changed("squads_admin", action, before, after);
      }
    }
  },
};

// ---- runtimes_admin -----------------------------------------------------------

const RUNTIME_ACTIONS = [
  "list",
  "get",
  "update",
  "usage",
  "rate_limits",
  "activity",
  "profiles_list",
  "profile_get",
  "profile_create",
  "profile_update",
  "profile_delete",
];
const RUNTIME_PATCH_FIELDS = [
  "visibility",
  "shared_with",
  "custom_name",
  "apply_to_machine",
  "max_concurrent_tasks",
  "session_policy",
];
const PROFILE_CREATE_FIELDS = [
  "daemon_id",
  "display_name",
  "protocol_family",
  "runtime_type",
  "command_name",
  "description",
  "fixed_args",
  "enabled",
];
const PROFILE_UPDATE_FIELDS = [
  "daemon_id",
  "display_name",
  "command_name",
  "description",
  "fixed_args",
  "enabled",
];

const runtimesTool = {
  def: {
    name: "runtimes_admin",
    title: "Runtimes & profiles admin",
    description:
      "Inspect runtimes and custom runtime profiles, update runtime settings and administer profiles. Read-only actions: list, get, usage, rate_limits, activity, profiles_list, profile_get. Mutations: update (visibility, shared_with, custom_name, max_concurrent_tasks, session_policy), profile_create, profile_update, profile_delete. Runtime instance deletion/unbind is out of scope. Profile writes need an admin-scoped mag_ token. Returns before/after for mutations.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: RUNTIME_ACTIONS, description: "Action to perform." },
      runtime_id: str("Runtime UUID (get/update/usage/rate_limits/activity)."),
      days: int("Usage window in days (usage; default 7, 1-365)."),
      visibility: {
        type: "string",
        enum: ["private", "public"],
        description: "Runtime visibility.",
      },
      shared_with: strArr("User UUIDs allowed when visibility is private."),
      custom_name: str("Display name override (empty clears)."),
      apply_to_machine: bool("Apply custom_name to every runtime on the machine."),
      max_concurrent_tasks: anyOf("Runtime concurrency cap integer, or null to remove."),
      session_policy: anyOf("Session policy object, or null to clear."),
      profile_id: str("Runtime profile UUID (profile_get/update/delete)."),
      daemon_id: str("Machine daemon UUID (profile_create/update)."),
      display_name: str("Profile display name (profile_create/update)."),
      protocol_family: str("Protocol family (profile_create)."),
      runtime_type: str("Runtime type (profile_create)."),
      command_name: str("Command name (profile_create/update)."),
      description: str("Profile description."),
      fixed_args: strArr("Fixed CLI arguments."),
      enabled: bool("Enable or disable the profile."),
    }),
  },
  async run(a) {
    const action = actionOf(a, RUNTIME_ACTIONS);
    const runtimeId = () => uuidArg(a, "runtime_id");
    const profileBase = `${wsBase()}/runtime-profiles`;
    switch (action) {
      case "list":
        return read("runtimes_admin", await call("GET", "/api/runtimes"));
      case "get": {
        const id = runtimeId();
        const all = await call("GET", "/api/runtimes");
        const hit = Array.isArray(all) ? all.find((r) => r && r.id === id) || null : all;
        return read("runtimes_admin", hit);
      }
      case "update": {
        const id = runtimeId();
        const body = requireSome(pick(a, RUNTIME_PATCH_FIELDS), "at least one runtime setting");
        const before = await prior("/api/runtimes");
        const after = await call("PATCH", `/api/runtimes/${enc(id)}`, body);
        return changed("runtimes_admin", action, fromList(before, id), after);
      }
      case "usage": {
        const id = runtimeId();
        const days = a.days === undefined ? 7 : requireInt(a, "days", 1, 365);
        return read(
          "runtimes_admin",
          await call("GET", `/api/runtimes/${enc(id)}/usage?days=${days}`),
        );
      }
      case "rate_limits":
        return read(
          "runtimes_admin",
          await call("GET", `/api/runtimes/${enc(runtimeId())}/rate-limits`),
        );
      case "activity":
        return read(
          "runtimes_admin",
          await call("GET", `/api/runtimes/${enc(runtimeId())}/activity`),
        );
      case "profiles_list":
        return read("runtimes_admin", await call("GET", profileBase));
      case "profile_get":
        return read(
          "runtimes_admin",
          await call("GET", `${profileBase}/${enc(uuidArg(a, "profile_id"))}`),
        );
      case "profile_create": {
        const body = pick(a, PROFILE_CREATE_FIELDS);
        for (const k of ["display_name", "command_name", "runtime_type"]) body[k] = need(a, k);
        const after = await call("POST", profileBase, body);
        return changed("runtimes_admin", action, null, after);
      }
      case "profile_update": {
        if ("runtime_type" in a || "protocol_family" in a)
          throw new AdminError(
            "runtime_type and protocol_family are immutable; create a new profile instead",
          );
        const id = uuidArg(a, "profile_id");
        const body = requireSome(pick(a, PROFILE_UPDATE_FIELDS), "at least one profile field");
        const before = await prior(`${profileBase}/${enc(id)}`);
        const after = await call("PATCH", `${profileBase}/${enc(id)}`, body);
        return changed("runtimes_admin", action, before, after);
      }
      case "profile_delete": {
        const id = uuidArg(a, "profile_id");
        const before = await prior(`${profileBase}/${enc(id)}`);
        const after = await call("DELETE", `${profileBase}/${enc(id)}`);
        return changed("runtimes_admin", action, before, after);
      }
    }
  },
};

// ---- tiers_admin --------------------------------------------------------------

const TIER_ACTIONS = [
  "list",
  "get",
  "create",
  "update",
  "delete",
  "reorder",
  "roles_list",
  "role_create",
  "role_rename",
  "role_delete",
  "members_list",
  "member_create",
  "member_update",
  "member_delete",
  "members_reorder",
  "clear_cooldown",
];
const TIER_FIELDS = [
  "name",
  "idx",
  "runtime_id",
  "provider",
  "model",
  "thinking_level",
  "service_tier",
  "cost",
  "quality",
  "provider_slots",
  "enabled",
  "roles",
  "role_settings",
  "manual_only",
  "auto_pick",
  "allow_fallback",
  "quota_kind",
  "quota_kinds",
  "ctx_max_tokens",
  "compact_at_pct",
  "context_ceiling_tokens",
  "first_output_timeout_sec",
  "cost_model",
  "cost_config",
  "custom_args",
];
const TIER_MEMBER_FIELDS = [
  "position",
  "provider",
  "model",
  "thinking_level",
  "runtime_id",
  "provider_slots",
  "resume_concurrency",
  "enabled",
];

const tiersTool = {
  def: {
    name: "tiers_admin",
    title: "Model tiers & roles admin",
    description:
      "Inspect and administer model tiers, tier roles and tier members (provider ordering, failover, cooldowns). Read-only actions: list, get, roles_list, members_list. Mutations: create, update, delete, reorder, role_create, role_rename, role_delete, member_create, member_update, member_delete, members_reorder, clear_cooldown. Needs workspace admin rights on the mag_ token; returns before/after for mutations.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: TIER_ACTIONS, description: "Action to perform." },
      tier_id: str("Tier UUID (required except list/create/roles_* and reorder)."),
      name: str("Tier name (create/update)."),
      idx: int("Tier order index."),
      runtime_id: str("Runtime UUID."),
      provider: str("Model provider (create/member_create)."),
      model: str("Model name (create/member_create)."),
      thinking_level: str("Thinking level."),
      service_tier: str("Service tier."),
      cost: str("Cost label."),
      quality: anyOf("Quality score or null."),
      provider_slots: int("Provider slot count."),
      enabled: bool("Enable or disable."),
      roles: strArr("Tier roles."),
      role_settings: {
        type: "array",
        items: { type: "object" },
        description: "Per-role tier settings.",
      },
      manual_only: bool("Manual-only tier."),
      auto_pick: bool("Auto-pick tier."),
      allow_fallback: bool("Allow fallback."),
      quota_kind: str("Quota kind."),
      quota_kinds: strArr("Quota kinds."),
      ctx_max_tokens: int("Context max tokens."),
      compact_at_pct: int("Compact at percentage."),
      context_ceiling_tokens: anyOf("Context ceiling tokens or null."),
      first_output_timeout_sec: anyOf("First output timeout seconds or null."),
      cost_model: str("Cost model (token_quota/hour_quota)."),
      cost_config: anyOf("Cost config object."),
      custom_args: strArr("Per-tier CLI arguments."),
      role_key: str("Tier role key (role_rename/role_delete)."),
      key: str("New role key (role_create/role_rename)."),
      ids: strArr("Ordered UUIDs (reorder/members_reorder)."),
      role: str("Role for reorder/member fields."),
      member_id: str("Tier member UUID (member_update/member_delete)."),
      position: int("Member position."),
      resume_concurrency: int("Member resume concurrency."),
    }),
  },
  async run(a) {
    const action = actionOf(a, TIER_ACTIONS);
    const base = `${wsBase()}/tiers`;
    const tierId = () => uuidArg(a, "tier_id");
    switch (action) {
      case "list":
        return read("tiers_admin", await call("GET", base));
      case "get": {
        const id = tierId();
        const all = await call("GET", base);
        return read("tiers_admin", fromList(all, id));
      }
      case "create": {
        const body = pick(a, TIER_FIELDS);
        body.name = need(a, "name");
        body.provider = need(a, "provider");
        body.model = need(a, "model");
        const after = await call("POST", base, body);
        return changed("tiers_admin", action, null, after);
      }
      case "update": {
        const id = tierId();
        const body = requireSome(pick(a, TIER_FIELDS), "at least one tier field");
        const before = await prior(base);
        const after = await call("PUT", `${base}/${enc(id)}`, body);
        return changed("tiers_admin", action, fromList(before, id), after);
      }
      case "delete": {
        const id = tierId();
        const before = await prior(base);
        const after = await call("DELETE", `${base}/${enc(id)}`);
        return changed("tiers_admin", action, fromList(before, id), after);
      }
      case "reorder": {
        const ids = requireArray(a, "ids");
        if (!ids.length) throw new AdminError("ids must not be empty");
        const body = { ids };
        if (typeof a.role === "string" && a.role.trim()) body.role = a.role.trim();
        const before = await prior(base);
        const after = await call("PUT", `${base}/reorder`, body);
        return changed("tiers_admin", action, before, after);
      }
      case "roles_list":
        return read("tiers_admin", await call("GET", `${base}/roles`));
      case "role_create":
        return changed(
          "tiers_admin",
          action,
          null,
          await call("POST", `${base}/roles`, { key: need(a, "key") }),
        );
      case "role_rename": {
        const roleKey = need(a, "role_key");
        const before = await prior(`${base}/roles`);
        const after = await call("PUT", `${base}/roles/${enc(roleKey)}`, { key: need(a, "key") });
        return changed("tiers_admin", action, before, after);
      }
      case "role_delete": {
        const roleKey = need(a, "role_key");
        const before = await prior(`${base}/roles`);
        const after = await call("DELETE", `${base}/roles/${enc(roleKey)}`);
        return changed("tiers_admin", action, before, after);
      }
      case "members_list":
        return read("tiers_admin", await call("GET", `${base}/${enc(tierId())}/members`));
      case "member_create": {
        const id = tierId();
        const body = pick(a, TIER_MEMBER_FIELDS);
        body.provider = need(a, "provider");
        body.model = need(a, "model");
        const before = await prior(`${base}/${enc(id)}/members`);
        const after = await call("POST", `${base}/${enc(id)}/members`, body);
        return changed("tiers_admin", action, before, after);
      }
      case "member_update":
      case "member_delete": {
        const id = tierId();
        const memberId = uuidArg(a, "member_id");
        const before = await prior(`${base}/${enc(id)}/members`);
        const after =
          action === "member_update"
            ? await call(
                "PUT",
                `${base}/${enc(id)}/members/${enc(memberId)}`,
                requireSome(pick(a, TIER_MEMBER_FIELDS), "at least one member field"),
              )
            : await call("DELETE", `${base}/${enc(id)}/members/${enc(memberId)}`);
        return changed("tiers_admin", action, before, after);
      }
      case "members_reorder": {
        const id = tierId();
        const ids = requireArray(a, "ids");
        if (!ids.length) throw new AdminError("ids must not be empty");
        const before = await prior(`${base}/${enc(id)}/members`);
        const after = await call("PUT", `${base}/${enc(id)}/members/reorder`, { ids });
        return changed("tiers_admin", action, before, after);
      }
      case "clear_cooldown": {
        const id = tierId();
        const before = await prior(`${base}/${enc(id)}/members`);
        const after = await call("POST", `${base}/${enc(id)}/clear-cooldown`);
        return changed("tiers_admin", action, before, after);
      }
    }
  },
};

// ---- autopilots_admin ---------------------------------------------------------

const AUTOPILOT_ACTIONS = [
  "list",
  "get",
  "create",
  "update",
  "delete",
  "trigger",
  "runs",
  "deliveries",
  "replay_delivery",
  "trigger_create",
  "trigger_update",
  "trigger_delete",
  "trigger_rotate",
];
const AUTOPILOT_CREATE_FIELDS = [
  "description",
  "project_id",
  "assignee_type",
  "issue_title_template",
  "subscribers",
];
const AUTOPILOT_UPDATE_FIELDS = [
  "title",
  "description",
  "project_id",
  "assignee_type",
  "assignee_id",
  "status",
  "execution_mode",
  "issue_title_template",
  "subscribers",
];
const TRIGGER_FIELDS = [
  "kind",
  "cron_expression",
  "timezone",
  "label",
  "provider",
  "event_filters",
];
const TRIGGER_UPDATE_FIELDS = ["enabled", "cron_expression", "timezone", "label", "event_filters"];

const autopilotsTool = {
  def: {
    name: "autopilots_admin",
    title: "Autopilots & schedules admin",
    description:
      "Inspect and administer autopilots, their triggers and delivery history. Read-only actions: list, get, runs, deliveries. Mutations: create, update (including status paused/active, cadence fields), delete, trigger (start a run now), replay_delivery, trigger_create, trigger_update, trigger_delete, trigger_rotate. Triggering starts agent work; needs the workspace mag_ token (protected assignees need admin scope). Returns before/after for mutations.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: AUTOPILOT_ACTIONS, description: "Action to perform." },
      autopilot_id: str("Autopilot UUID (required except list/create)."),
      title: str("Autopilot title (create/update)."),
      description: str("Autopilot description."),
      project_id: str("Project UUID (empty string clears on update)."),
      assignee_type: str("Assignee type: agent or squad."),
      assignee_id: str("Assignee UUID."),
      execution_mode: str("Execution mode: create_issue or run_only."),
      issue_title_template: str("Title template for created issues."),
      subscribers: {
        type: "array",
        items: { type: "object" },
        description: "Subscriber list ({user_type, user_id}).",
      },
      status: str("Autopilot status (e.g. active, paused)."),
      trigger_id: str("Trigger UUID (trigger_update/delete/rotate)."),
      kind: str("Trigger kind (schedule or webhook; trigger_create)."),
      cron_expression: str("Cron expression for a schedule trigger."),
      timezone: str("Timezone for a schedule trigger."),
      label: str("Trigger label."),
      provider: str("Webhook provider (generic or github)."),
      event_filters: {
        type: "array",
        items: { type: "object" },
        description: "Webhook event filters.",
      },
      enabled: bool("Enable or disable a trigger."),
      delivery_id: str("Autopilot delivery UUID (replay_delivery)."),
      limit: int("Maximum rows for runs/deliveries (optional)."),
      offset: int("Row offset for runs/deliveries (optional)."),
    }),
  },
  async run(a) {
    const action = actionOf(a, AUTOPILOT_ACTIONS);
    const apId = () => uuidArg(a, "autopilot_id");
    const apBase = () => `/api/autopilots/${enc(apId())}`;
    switch (action) {
      case "list": {
        const q =
          typeof a.status === "string" && a.status.trim() ? `?status=${enc(a.status.trim())}` : "";
        return read("autopilots_admin", await call("GET", `/api/autopilots${q}`));
      }
      case "get":
        return read("autopilots_admin", await call("GET", apBase()));
      case "create": {
        const body = pick(a, AUTOPILOT_CREATE_FIELDS);
        body.title = need(a, "title");
        body.assignee_id = uuidArg(a, "assignee_id");
        body.execution_mode = need(a, "execution_mode");
        const after = await call("POST", "/api/autopilots", body);
        return changed("autopilots_admin", action, null, after);
      }
      case "update": {
        const body = requireSome(pick(a, AUTOPILOT_UPDATE_FIELDS), "at least one autopilot field");
        const before = await prior(apBase());
        const after = await call("PATCH", apBase(), body);
        return changed("autopilots_admin", action, before, after);
      }
      case "delete": {
        const before = await prior(apBase());
        const after = await call("DELETE", apBase());
        return changed("autopilots_admin", action, before, after);
      }
      case "trigger": {
        const before = await prior(apBase());
        const after = await call("POST", `${apBase()}/trigger`);
        return changed("autopilots_admin", action, before, after);
      }
      case "runs":
      case "deliveries": {
        const p = new URLSearchParams();
        if (a.limit !== undefined) p.set("limit", String(requireInt(a, "limit", 1, 500)));
        if (a.offset !== undefined) p.set("offset", String(requireInt(a, "offset", 0, 100000)));
        const q = p.toString() ? `?${p}` : "";
        return read("autopilots_admin", await call("GET", `${apBase()}/${action}${q}`));
      }
      case "replay_delivery": {
        const deliveryId = uuidArg(a, "delivery_id");
        const before = await prior(`${apBase()}/deliveries`);
        const after = await call("POST", `${apBase()}/deliveries/${enc(deliveryId)}/replay`);
        return changed("autopilots_admin", action, before, after);
      }
      case "trigger_create": {
        const body = pick(a, TRIGGER_FIELDS);
        body.kind = need(a, "kind");
        const before = await prior(apBase());
        const after = await call("POST", `${apBase()}/triggers`, body);
        return changed("autopilots_admin", action, before, after);
      }
      case "trigger_update":
      case "trigger_delete":
      case "trigger_rotate": {
        const triggerId = uuidArg(a, "trigger_id");
        const before = await prior(apBase());
        let after;
        if (action === "trigger_update") {
          after = await call(
            "PATCH",
            `${apBase()}/triggers/${enc(triggerId)}`,
            requireSome(pick(a, TRIGGER_UPDATE_FIELDS), "at least one trigger field"),
          );
        } else if (action === "trigger_delete") {
          after = await call("DELETE", `${apBase()}/triggers/${enc(triggerId)}`);
        } else {
          after = await call("POST", `${apBase()}/triggers/${enc(triggerId)}/rotate-webhook-token`);
        }
        return changed("autopilots_admin", action, before, after);
      }
    }
  },
};

// ---- mcp_servers_admin --------------------------------------------------------

const MCP_ACTIONS = [
  "list",
  "create",
  "update",
  "delete",
  "agent_bindings",
  "agent_add",
  "agent_enabled",
  "agent_remove",
];

const mcpServersTool = {
  def: {
    name: "mcp_servers_admin",
    title: "MCP library & agent bindings admin",
    description:
      "Inspect and administer workspace MCP library entries and their per-agent bindings. Read-only actions: list, agent_bindings. Mutations: create (name + config), update, delete, agent_add (attach library server to an agent), agent_enabled, agent_remove. Library writes need an admin-scoped mag_ token; agent bindings also need admin scope. Secret-bearing config is never echoed; results carry before/after.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: MCP_ACTIONS, description: "Action to perform." },
      server_id: str(
        "Workspace MCP library server UUID (update/delete; agent_enabled/agent_remove).",
      ),
      name: str("Server name (create/update)."),
      config: obj("MCP server entry object, write-only (create/update)."),
      agent_id: str("Agent UUID (agent_bindings/agent_add/agent_enabled/agent_remove)."),
      enabled: bool("Enable or disable the binding (agent_enabled)."),
    }),
  },
  async run(a) {
    const action = actionOf(a, MCP_ACTIONS);
    const base = `${wsBase()}/mcp-servers`;
    const agentIdArg = () => uuidArg(a, "agent_id");
    switch (action) {
      case "list":
        return read("mcp_servers_admin", await call("GET", base));
      case "create": {
        const body = { name: need(a, "name"), config: a.config };
        if (!body.config || typeof body.config !== "object" || Array.isArray(body.config))
          throw new AdminError("config must be an object");
        const after = await call("POST", base, body);
        return changed("mcp_servers_admin", action, null, after);
      }
      case "update": {
        const id = uuidArg(a, "server_id");
        const body = requireSome(pick(a, ["name", "config"]), "name or config");
        const before = fromList(await prior(base), id);
        const after = await call("PUT", `${base}/${enc(id)}`, body);
        return changed("mcp_servers_admin", action, before, after);
      }
      case "delete": {
        const id = uuidArg(a, "server_id");
        const before = fromList(await prior(base), id);
        const after = await call("DELETE", `${base}/${enc(id)}`);
        return changed("mcp_servers_admin", action, before, after);
      }
      case "agent_bindings":
        return read(
          "mcp_servers_admin",
          await call("GET", `/api/agents/${enc(agentIdArg())}/mcp-servers`),
        );
      case "agent_add": {
        const agent = agentIdArg();
        const serverId = uuidArg(a, "server_id");
        const before = await prior(`/api/agents/${enc(agent)}/mcp-servers`);
        const after = await call("POST", `/api/agents/${enc(agent)}/mcp-servers`, {
          server_id: serverId,
        });
        return changed("mcp_servers_admin", action, before, after);
      }
      case "agent_enabled":
      case "agent_remove": {
        const agent = agentIdArg();
        const serverId = uuidArg(a, "server_id");
        const before = await prior(`/api/agents/${enc(agent)}/mcp-servers`);
        const path = `/api/agents/${enc(agent)}/mcp-servers/${enc(serverId)}`;
        const after =
          action === "agent_enabled"
            ? await call("PUT", `${path}/enabled`, { enabled: requireBool(a, "enabled") })
            : await call("DELETE", path);
        return changed("mcp_servers_admin", action, before, after);
      }
    }
  },
};

// ---- projects_admin -----------------------------------------------------------

const PROJECT_ACTIONS = [
  "list",
  "get",
  "create",
  "update",
  "delete",
  "archive",
  "restore",
  "set_workflow",
  "resources_list",
  "resource_create",
  "resource_update",
  "resource_delete",
  "members_list",
  "members_add",
  "member_remove",
];
const PROJECT_CREATE_FIELDS = [
  "description",
  "icon",
  "status",
  "priority",
  "lead_type",
  "lead_id",
  "start_date",
  "due_date",
  "visibility",
  "member_ids",
  "workflow_id",
];
const PROJECT_UPDATE_FIELDS = [
  "title",
  "description",
  "icon",
  "status",
  "priority",
  "lead_type",
  "lead_id",
  "start_date",
  "due_date",
  "visibility",
  "member_ids",
];
const PROJECT_RESOURCE_FIELDS = ["resource_type", "resource_ref", "label", "position"];

const projectsTool = {
  def: {
    name: "projects_admin",
    title: "Projects admin",
    description:
      "Inspect and administer projects, resources, members and project workflow assignment. Read-only actions: list, get, resources_list, members_list. Mutations: create, update, delete, archive, restore, set_workflow, resource_create, resource_update, resource_delete, members_add, member_remove. Uses the workspace mag_ token; deleting a project needs admin scope. Returns before/after for mutations.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: PROJECT_ACTIONS, description: "Action to perform." },
      project_id: str("Project UUID (required except list/create)."),
      title: str("Project title (create/update)."),
      description: str("Project description."),
      icon: str("Project icon."),
      status: str("Project status."),
      priority: str("Project priority."),
      lead_type: str("Project lead type: member or agent."),
      lead_id: str("Project lead UUID."),
      start_date: str("Start date (YYYY-MM-DD)."),
      due_date: str("Due date (YYYY-MM-DD)."),
      visibility: {
        type: "string",
        enum: ["workspace", "private"],
        description: "Project visibility.",
      },
      member_ids: strArr("Project member user UUIDs."),
      workflow_id: str(
        "Workflow UUID for set_workflow or create (empty/null clears to the workspace default in set_workflow).",
      ),
      status_mapping: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Status key mapping for set_workflow.",
      },
      dry_run: bool("Validate set_workflow without writing."),
      resource_id: str("Project resource UUID (resource_update/resource_delete)."),
      resource_type: str("Resource type (resource_create/update)."),
      resource_ref: anyOf("Resource reference value (resource_create/update)."),
      label: str("Resource label."),
      position: int("Resource position."),
      user_ids: strArr("User UUIDs for members_add."),
      user_id: str("User UUID for member_remove."),
    }),
  },
  async run(a) {
    const action = actionOf(a, PROJECT_ACTIONS);
    const projId = () => uuidArg(a, "project_id");
    const projBase = () => `/api/projects/${enc(projId())}`;
    switch (action) {
      case "list":
        return read("projects_admin", await call("GET", "/api/projects"));
      case "get":
        return read("projects_admin", await call("GET", projBase()));
      case "create": {
        const body = pick(a, PROJECT_CREATE_FIELDS);
        body.title = need(a, "title");
        const after = await call("POST", "/api/projects", body);
        return changed("projects_admin", action, null, after);
      }
      case "update": {
        const body = requireSome(pick(a, PROJECT_UPDATE_FIELDS), "at least one project field");
        const before = await prior(projBase());
        const after = await call("PUT", projBase(), body);
        return changed("projects_admin", action, before, after);
      }
      case "delete": {
        const before = await prior(projBase());
        const after = await call("DELETE", projBase());
        return changed("projects_admin", action, before, after);
      }
      case "archive":
      case "restore": {
        const before = await prior(projBase());
        const after = await call("POST", `${projBase()}/${action}`, {});
        return changed("projects_admin", action, before, after);
      }
      case "set_workflow": {
        if (!("workflow_id" in a))
          throw new AdminError(
            "workflow_id is required (send null or an empty string to use the workspace default workflow)",
          );
        const body = { workflow_id: a.workflow_id === "" ? null : a.workflow_id };
        if (a.status_mapping && typeof a.status_mapping === "object")
          body.status_mapping = a.status_mapping;
        if (a.dry_run === true) body.dry_run = true;
        const before = await prior(projBase());
        const after = await call("POST", `${projBase()}/workflow`, body);
        return changed("projects_admin", action, before, after);
      }
      case "resources_list":
        return read("projects_admin", await call("GET", `${projBase()}/resources`));
      case "resource_create": {
        const body = pick(a, PROJECT_RESOURCE_FIELDS);
        body.resource_type = need(a, "resource_type");
        if (!("resource_ref" in a) || a.resource_ref === undefined)
          throw new AdminError("resource_ref is required");
        body.resource_ref = a.resource_ref;
        const before = await prior(`${projBase()}/resources`);
        const after = await call("POST", `${projBase()}/resources`, body);
        return changed("projects_admin", action, before, after);
      }
      case "resource_update":
      case "resource_delete": {
        const rid = uuidArg(a, "resource_id");
        const before = await prior(`${projBase()}/resources`);
        const after =
          action === "resource_update"
            ? await call(
                "PUT",
                `${projBase()}/resources/${enc(rid)}`,
                requireSome(pick(a, PROJECT_RESOURCE_FIELDS), "at least one resource field"),
              )
            : await call("DELETE", `${projBase()}/resources/${enc(rid)}`);
        return changed("projects_admin", action, before, after);
      }
      case "members_list":
        return read("projects_admin", await call("GET", `${projBase()}/members`));
      case "members_add": {
        const userIds = requireArray(a, "user_ids");
        if (!userIds.length) throw new AdminError("user_ids must not be empty");
        const before = await prior(`${projBase()}/members`);
        const after = await call("POST", `${projBase()}/members`, { user_ids: userIds });
        return changed("projects_admin", action, before, after);
      }
      case "member_remove": {
        const userId = uuidArg(a, "user_id");
        const before = await prior(`${projBase()}/members`);
        const after = await call("DELETE", `${projBase()}/members/${enc(userId)}`);
        return changed("projects_admin", action, before, after);
      }
    }
  },
};

// ---- issue_catalog_admin ------------------------------------------------------

const CATALOG_ACTIONS = [
  "labels_list",
  "label_get",
  "label_create",
  "label_update",
  "label_delete",
  "statuses_list",
  "status_create",
  "status_update",
  "status_archive",
  "statuses_reorder",
  "workflows_list",
  "workflow_get",
  "workflow_create",
  "workflow_update",
  "workflow_delete",
  "workflow_handoff",
];
const WORKFLOW_HANDOFF_FIELDS = [
  "handler",
  "instructions",
  "next_status_key",
  "back_status_key",
  "route_by_instructions",
  "copy_for_project_id",
];

const issueCatalogTool = {
  def: {
    name: "issue_catalog_admin",
    title: "Labels, statuses & workflows admin",
    description:
      "Inspect and administer the issue catalog: labels, statuses and project workflows/handoffs. Read-only actions: labels_list, label_get, statuses_list, workflows_list, workflow_get. Mutations: label_create, label_update, label_delete, status_create, status_update, status_archive, statuses_reorder, workflow_create, workflow_update, workflow_delete, workflow_handoff. Uses the workspace mag_ token; returns before/after for mutations.",
    annotations: ADMIN_ANN,
    inputSchema: schema({
      action: { type: "string", enum: CATALOG_ACTIONS, description: "Action to perform." },
      label_id: str("Label UUID (label_get/update/delete)."),
      resource_type: {
        type: "string",
        enum: ["issue", "agent", "skill"],
        description: "Label resource type.",
      },
      name: str("Label/status/workflow name."),
      description: str("Description."),
      color: str("Hex color (e.g. #3b82f6)."),
      icon: str("Status icon."),
      status_id: str("Status UUID (status_update/status_archive)."),
      category: str("Status category (backlog, unstarted, started, done, closed, ...)."),
      key: str("Status key (status_create; immutable after create)."),
      position: num("Sort position."),
      include_archived: bool("Include archived statuses (statuses_list)."),
      ids: strArr("Ordered status UUIDs (statuses_reorder)."),
      include_system: bool("Include system statuses in reorder."),
      workflow_id: str("Workflow UUID (workflow_get/update/delete/handoff)."),
      steps: { type: "array", items: { type: "object" }, description: "Workflow steps array." },
      status_mapping: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Status mapping for workflow updates.",
      },
      dry_run: bool("Validate workflow update without writing."),
      status_key: str("Status key for workflow_handoff (also status_create usage)."),
      handler: obj("Workflow handler payload ({type, id?})."),
      instructions: str("Workflow handoff instructions."),
      next_status_key: str("Next status key for the handoff."),
      back_status_key: str("Back status key for the handoff."),
      route_by_instructions: bool("Let the handler route by instructions."),
      copy_for_project_id: str("Copy the workflow for this project while setting the handoff."),
    }),
  },
  async run(a) {
    const action = actionOf(a, CATALOG_ACTIONS);
    const labelId = () => uuidArg(a, "label_id");
    const statusId = () => uuidArg(a, "status_id");
    const workflowId = () => uuidArg(a, "workflow_id");
    switch (action) {
      case "labels_list": {
        const q =
          typeof a.resource_type === "string" && a.resource_type
            ? `?resource_type=${enc(a.resource_type)}`
            : "";
        return read("issue_catalog_admin", await call("GET", `/api/labels${q}`));
      }
      case "label_get":
        return read("issue_catalog_admin", await call("GET", `/api/labels/${enc(labelId())}`));
      case "label_create": {
        const body = pick(a, ["resource_type", "name", "description", "color"]);
        body.name = need(a, "name");
        const after = await call("POST", "/api/labels", body);
        return changed("issue_catalog_admin", action, null, after);
      }
      case "label_update": {
        const id = labelId();
        const body = requireSome(
          pick(a, ["name", "description", "color"]),
          "at least one label field",
        );
        const before = await prior(`/api/labels/${enc(id)}`);
        const after = await call("PUT", `/api/labels/${enc(id)}`, body);
        return changed("issue_catalog_admin", action, before, after);
      }
      case "label_delete": {
        const id = labelId();
        const before = await prior(`/api/labels/${enc(id)}`);
        const after = await call("DELETE", `/api/labels/${enc(id)}`);
        return changed("issue_catalog_admin", action, before, after);
      }
      case "statuses_list": {
        const q = a.include_archived === true ? "?include_archived=true" : "";
        return read("issue_catalog_admin", await call("GET", `/api/issue-statuses${q}`));
      }
      case "status_create": {
        const body = pick(a, ["key", "name", "description", "category", "color", "icon"]);
        body.name = need(a, "name");
        body.category = need(a, "category");
        const before = await prior("/api/issue-statuses");
        const after = await call("POST", "/api/issue-statuses", body);
        return changed("issue_catalog_admin", action, before, after);
      }
      case "status_update": {
        const id = statusId();
        const body = requireSome(
          pick(a, ["name", "description", "color", "icon", "position"]),
          "at least one status field",
        );
        const before = await prior("/api/issue-statuses");
        const after = await call("PATCH", `/api/issue-statuses/${enc(id)}`, body);
        return changed("issue_catalog_admin", action, fromList(before, id), after);
      }
      case "status_archive": {
        const id = statusId();
        const before = await prior("/api/issue-statuses");
        const after = await call("DELETE", `/api/issue-statuses/${enc(id)}`);
        return changed("issue_catalog_admin", action, fromList(before, id), after);
      }
      case "statuses_reorder": {
        const category = need(a, "category");
        const ids = requireArray(a, "ids");
        if (!ids.length) throw new AdminError("ids must not be empty");
        const body = { category, ids };
        if (a.include_system === true) body.include_system = true;
        const before = await prior("/api/issue-statuses");
        const after = await call("PATCH", "/api/issue-statuses/reorder", body);
        return changed("issue_catalog_admin", action, before, after);
      }
      case "workflows_list":
        return read("issue_catalog_admin", await call("GET", "/api/issue-workflows"));
      case "workflow_get":
        return read(
          "issue_catalog_admin",
          await call("GET", `/api/issue-workflows/${enc(workflowId())}`),
        );
      case "workflow_create": {
        const body = pick(a, ["name", "description", "steps"]);
        body.name = need(a, "name");
        const after = await call("POST", "/api/issue-workflows", body);
        return changed("issue_catalog_admin", action, null, after);
      }
      case "workflow_update": {
        const id = workflowId();
        const body = requireSome(
          pick(a, ["name", "description", "steps", "status_mapping", "dry_run"]),
          "at least one workflow field",
        );
        const before = await prior(`/api/issue-workflows/${enc(id)}`);
        const after = await call("PATCH", `/api/issue-workflows/${enc(id)}`, body);
        return changed("issue_catalog_admin", action, before, after);
      }
      case "workflow_delete": {
        const id = workflowId();
        const before = await prior(`/api/issue-workflows/${enc(id)}`);
        const after = await call("DELETE", `/api/issue-workflows/${enc(id)}`);
        return changed("issue_catalog_admin", action, before, after);
      }
      case "workflow_handoff": {
        const id = workflowId();
        const statusKey = need(a, "status_key");
        const body = requireSome(pick(a, WORKFLOW_HANDOFF_FIELDS), "at least one handoff field");
        const before = await prior(`/api/issue-workflows/${enc(id)}`);
        const after = await call(
          "PUT",
          `/api/issue-workflows/${enc(id)}/handoffs/${enc(statusKey)}`,
          body,
        );
        return changed("issue_catalog_admin", action, before, after);
      }
    }
  },
};

export const ADMIN_TOOLS = [
  workspaceTool,
  agentsTool,
  squadsTool,
  runtimesTool,
  tiersTool,
  autopilotsTool,
  mcpServersTool,
  projectsTool,
  issueCatalogTool,
];
