# mmx-mcp

One MCP endpoint (`POST /mmx/mcp` and legacy `POST /mcp`, stateless streamable HTTP) for Claude Duet, Claude Code, Gemini CLI and dsh (DeepSeek Harness):

- **Status** (read only, local): `status_summary`, `machines`, `agents`, `open_tasks`, `active_runs`, `task_usage`
- **Basalt** (read only, local): `basalt_health` (Basalt health/loaded-loading state and models over the tailnet; no arguments). Version and VRAM reporting are deferred to M-1185 (live `/health` and `/v1/models` expose no version field).
- **Multica reads**: the read-only tools of Multica's `/mcp` gateway, passed through with the owner PAT (search, list/get issues, docs, agents, members)
- **Multica writes** (`create_issue`, `update_issue`, `add_comment`, `create_doc`, `edit_doc`): served here over the REST API with a `mag_` agent token (M-983), so they are recorded as the Claude Arc agent, not the Owner. The gateway's own write tools are never exposed, and a write never falls back to the owner PAT: with a missing, invalid, expired or revoked agent token it fails with a clear error
- **Threads** (`thread_list`, `thread_read`, `thread_post`, M-1125): the MMX Workspace thread and Project threads (M-1062). A thread is a hidden backing issue found through `GET /api/workspaces/{id}/mmx/threads/resolve` (404 while Multica's `mmx_threads` flag is off); reads and posts use the same `mag_` agent token, so a post shows as Claude Arc, never the owner. A post cannot start an agent run: Multica only lets an owner/admin member trigger agents in a thread.
- **Run control** (M-1145): `cancel_run`, `cancel_agent_tasks` (dry-run preview unless `confirm:true`; filters agent/issue/kind/status), `get_run`, `run_logs`, `rerun_run`, `reassign_run`. Reads (`get_run`, `run_logs`, the preview) use the owner PAT; actions use the workspace's `mag_` agent token and fail closed. Every result carries the workspace, actor (`multica:agent:<id>`) and before/after state. `get_run` needs the multica-x `GET /api/tasks/{taskId}` endpoint (M-1145); an older server gets a clear "not available on this Multica server" error.
- **Config admin** (M-1145): grouped action tools for MMX configuration: `workspace_admin` (metadata, interactions, MOCT switch, turn-end router mode), `agents_admin` (create/update/archive/restore, skills, labels), `squads_admin` (squad CRUD, members), `runtimes_admin` (runtimes + custom runtime profiles), `tiers_admin` (tiers, roles, members, cooldown), `autopilots_admin` (autopilots, triggers, runs, deliveries), `mcp_servers_admin` (workspace MCP library + agent bindings), `projects_admin` (projects, resources, members, workflow), `issue_catalog_admin` (labels, statuses, workflows/handoffs). Every call uses the workspace's `mag_` token, never the owner PAT; read actions return `read_only: true`, mutations return `before`/`after` plus actor and workspace, and secret-bearing fields (`mcp_config`, `custom_env`, MCP `config`) are never echoed. Actions reserved for a person (workspace metadata/settings, MCP library, runtime profiles, `mcp_config`/`custom_args`, protected agents/squads/autopilots, project deletion) need an **admin-scoped** `mag_` token minted by a workspace owner (`POST /api/agents/{id}/tokens` with `{"scope":"admin"}`); an ordinary token gets a clear 403 with the mint steps, not a fallback. Permissions (members, invitations, tokens, share links, plugins) stay human-only.
- **Icon** (M-1145): `assets/icon.svg` / `assets/icon.png` (256×256) are served unauthenticated at `/icon.svg`, `/icon.png` (also under `/mmx/`), and advertised in `serverInfo.icons` as a `data:` URI plus `MMX_ICON_URL`.
- **MOCT**: every tool of `multica moct-mcp`, passed through (`memory_*`, `owner_presence`). MOCT tools also take `workspace`: the call routes to a lazy per-workspace `multica moct-mcp` process started with `MOCT_WORKSPACE_ID=multica:ws:<id>` and that workspace's expert from `MOCT_EXPERT_IDS` (fallback `MOCT_EXPERT_ID`); the home workspace keeps the shared home process and its original env. Each child also gets its workspace's `MOCT_TEAM_TOKEN` (M-1167): the home workspace uses `MOCT_TEAM_TOKEN`, other workspaces use `MOCT_TEAM_TOKENS`; a workspace without a token still reads, its memory writes fail 401.

Commenting on, assigning or moving an agent's issue can start an agent run. Status tools only read.

**All workspaces (M-1130).** The server covers every workspace of the owner. `workspaces` lists them (id, slug, name, `write_identity`) and with `include_status` adds a status summary for each. Every status, write, thread, run-control and MOCT tool, and the Multica read tools, take an optional `workspace` (slug, id or name); without it the home workspace (`MULTICA_WORKSPACE_ID`) is used. Each workspace writes with its own `mag_` token; a workspace without one has `write_identity: none` and its writes fail with the steps to enable them (mint a `mag_` token, add it to `MULTICA_AGENT_TOKENS`), never using the owner PAT.

If `MULTICA_MCP_URL` contains `/w/<slug>/mcp` the server logs a startup warning: that gateway lock rejects every other workspace, so it must be the unbound `…/mcp` (M-1145).

Not included: `multica askplan-mcp` (`ask`, `plan`), which only works inside a running Multica task.

## Configuration

| Variable | Meaning |
|---|---|
| `MULTICA_URL`, `MULTICA_TOKEN`, `MULTICA_WORKSPACE_ID` | Required. The token needs full scope (`mcp:*` tokens cannot use the REST API the status tools read) and must NOT be bound to one workspace, or only that workspace is listed. `MULTICA_WORKSPACE_ID` is the home (default) workspace |
| `MULTICA_AGENT_TOKENS` | JSON object, workspace slug or id -> `mag_` token, one per workspace that should accept writes, e.g. `{"hydrainfer":"mag_..."}`. Each token belongs to the Claude Arc agent of that workspace. A workspace not listed (and not the home one) rejects writes. For config admin actions reserved to a person, use a token minted with `scope:"admin"` by the workspace owner; ordinary worker tokens still work for the rest |
| `MULTICA_AGENT_TOKEN` | A `mag_` token minted for the Claude Arc agent (`POST /api/agents/{id}/tokens`, human-only, 1-90 days, revocable). The token of the home workspace. Without it reads work and writes fail. Optional `MULTICA_AGENT_ID` documents whose token it is |
| `MULTICA_MCP_URL` | Gateway URL, default `$MULTICA_URL/mcp`. Use `/w/<slug>/mcp` to lock it to one workspace |
| `MOCT_BASE_URL` | Turns on the MOCT tools. Needs the `multica` CLI (`MULTICA_BIN`) |
| `MOCT_EXPERT_ID` | Required with MOCT: whose memory is read and written, `multica:agent:<uuid>`. Set it to the Claude Arc agent so memory notes match the Multica identity. Also the fallback expert for workspaces missing from `MOCT_EXPERT_IDS` |
| `MOCT_EXPERT_IDS` | Optional. JSON object, workspace slug or id -> expert for MOCT calls in that workspace (`multica:agent:<uuid>`, or a bare UUID which is prefixed). A workspace without an entry uses `MOCT_EXPERT_ID` |
| `MOCT_TEAM_TOKEN` | Optional. Team credential for the home workspace's expert (Claude Arc), passed to its `multica moct-mcp` child as `MOCT_TEAM_TOKEN` (M-1167). It is the token in moct-be's `MOCT_TEAM_TOKENS` bound to `multica:agent:<home Claude Arc uuid>`. Unset: MOCT reads still work, memory writes fail 401 |
| `MOCT_TEAM_TOKENS` | Optional. JSON object, workspace slug or id -> team token, for other workspaces whose expert is a different agent id (each workspace has its own Claude Arc agent). No entry: that workspace's child gets no token (reads work, writes 401). Never falls back to the home token |
| `MMX_ICON_URL` | Public icon URL advertised in `serverInfo.icons` (default `https://multica.ddvnguyen.com/mmx/icon.png`; set empty to omit). The inline `data:` URI entry is always first unless `MMX_ICON_DATA_URI=0` |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Cloudflare Access issuer URL and application AUD tag(s). `<ACCESS_AUD>` may be comma-separated when more than one Access app fronts the process. Required unless `HOST` is loopback |
| `MMX_CLIENT_TOKENS` | Optional. JSON object, client name -> bearer token (32+ characters), e.g. `{"dsh":"..."}`. For tailnet clients that cannot do Access sign-in: dsh connects to `http://100.108.233.103:8794/mcp` with Authentication **Bearer token**. Such a client gets every tool, recorded as Claude Arc. Off when unset |
| `MMX_OWNER_EMAILS` | Optional. Comma-separated Cloudflare Access sign-in emails that may mark a write as Owner-requested (so an approved `mag_` token with `act_for_creator` starts a run). Empty marks nobody |
| `HOST`, `PORT` | Default `127.0.0.1:8794` |
| `BASALT_URL`, `BASALT_API_KEY`, `BASALT_TIMEOUT_MS` | Basalt read-only tool. `BASALT_URL` base URL of the Basalt server (default `http://127.0.0.1:8085`; from `ctrl-mcp` use `http://100.127.245.31:8085`). Optional bearer token for `/v1/models`. Version and VRAM reporting deferred to M-1185. |

`GET /healthz` (also `/mmx/healthz`) is unauthenticated and only says the process is up.

## Deployment (M-1117)

- **Service:** `mmx-mcp.service` in Incus container `ctrl-mcp` (10.10.10.60) on server-01. Code in `/opt/mmx-mcp`, settings and token in `/etc/mmx-mcp/env` (root only).
- **Path in:** `https://multica.ddvnguyen.com/mmx/mcp` → Cloudflare Access app `MMX MCP (multica.ddvnguyen.com/mmx)` (owner only, Managed OAuth with localhost/loopback + claude.ai callback allow-list) → `Home-Server` tunnel path rule `^/mmx(/|$)` on `multica.ddvnguyen.com` → `100.108.233.103:8794` → container. The path rule must stay above the catch-all rule for `multica.ddvnguyen.com`.
- **Alias:** `https://mmx-mcp.ddvnguyen.com/mcp` (Access app `MMX MCP (server-01)`, AUD listed in `ACCESS_AUD`) stays live until the `/mmx` path is verified, then is removed.
- **Upstreams:** Multica `100.127.245.31:3702` and the live MOCT `100.127.245.31:8310`, both on server-00. The `moct-be` container on server-01 is a stale shadow copy: don't point at it until its cutover.
- **After a backend moves:** edit the env file and run `systemctl restart mmx-mcp`.
- **Rotate the agent token:** an Owner mints a new `mag_` token for Claude Arc, replaces `MULTICA_AGENT_TOKEN` in the env file, `systemctl restart mmx-mcp`, then revokes the old token (`DELETE /api/agents/{id}/tokens/{tokenId}`). Tokens expire within 90 days.
- **Turn off:** `systemctl disable --now mmx-mcp` in the container, and revoke the Multica token `mmx-mcp-claude-duet`.

Tests: `npm test` (fake Multica server; checks the agent token is sent, the owner PAT never is, there is no fallback, run-control actions/audit, config-admin grouped tools/workspace routing/403 admin-scope error/before-after/secret scrubbing, MOCT per-workspace routing, and the icon route + `serverInfo.icons`).
