# mmx-mcp

One MCP endpoint (`POST /mmx/mcp` and legacy `POST /mcp`, stateless streamable HTTP) for Claude Duet, Claude Code and Gemini CLI:

- **Status** (read only, local): `status_summary`, `machines`, `agents`, `open_tasks`, `active_runs`, `task_usage`
- **Multica**: every tool of Multica's `/mcp` gateway, passed through (issues, comments, docs, search, members)
- **MOCT**: every tool of `multica moct-mcp`, passed through (`memory_*`, `owner_presence`)

Write tools act as the token's owner. Commenting on, assigning or moving an agent's issue can start an agent run. Status tools only read.

Not included: `multica askplan-mcp` (`ask`, `plan`), which only works inside a running Multica task.

## Configuration

| Variable | Meaning |
|---|---|
| `MULTICA_URL`, `MULTICA_TOKEN`, `MULTICA_WORKSPACE_ID` | Required. The token needs full scope: `mcp:*` tokens cannot use the REST API the status tools read |
| `MULTICA_MCP_URL` | Gateway URL, default `$MULTICA_URL/mcp`. Use `/w/<slug>/mcp` to lock it to one workspace |
| `MOCT_BASE_URL` | Turns on the MOCT tools. Needs the `multica` CLI (`MULTICA_BIN`) |
| `MOCT_EXPERT_ID` | Required with MOCT: whose memory is read and written, `multica:agent:<uuid>` |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Cloudflare Access issuer URL and application AUD tag(s). `<ACCESS_AUD>` may be comma-separated when more than one Access app fronts the process. Required unless `HOST` is loopback |
| `HOST`, `PORT` | Default `127.0.0.1:8794` |

`GET /healthz` (also `/mmx/healthz`) is unauthenticated and only says the process is up.

## Deployment (M-1117)

- **Service:** `mmx-mcp.service` in Incus container `ctrl-mcp` (10.10.10.60) on server-01. Code in `/opt/mmx-mcp`, settings and token in `/etc/mmx-mcp/env` (root only).
- **Path in:** `https://multica.ddvnguyen.com/mmx/mcp` → Cloudflare Access app `MMX MCP (multica.ddvnguyen.com/mmx)` (owner only, Managed OAuth with localhost/loopback + claude.ai callback allow-list) → `Home-Server` tunnel path rule `^/mmx(/|$)` on `multica.ddvnguyen.com` → `100.108.233.103:8794` → container. The path rule must stay above the catch-all rule for `multica.ddvnguyen.com`.
- **Alias:** `https://mmx-mcp.ddvnguyen.com/mcp` (Access app `MMX MCP (server-01)`, AUD listed in `ACCESS_AUD`) stays live until the `/mmx` path is verified, then is removed.
- **Upstreams:** Multica `100.127.245.31:3702` and the live MOCT `100.127.245.31:8310`, both on server-00. The `moct-be` container on server-01 is a stale shadow copy: don't point at it until its cutover.
- **After a backend moves:** edit the env file and run `systemctl restart mmx-mcp`.
- **Turn off:** `systemctl disable --now mmx-mcp` in the container, and revoke the Multica token `mmx-mcp-claude-duet`.
