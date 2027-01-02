# gemini-web MCP server

HTTP hub exposing the agent-owned `hydra.app.01@gmail.com` Gemini web session (PRO tier)
to all runtime layers. Single Streamable HTTP endpoint at `http://127.0.0.1:8311/mcp`
(tailnet `http://100.127.245.31:8311/mcp`), fronted by `gemini-mcp-http.service`
(`http_entry.py`); cookies owned by one process to avoid rotation races.

## Account / tier

- Account: `hydra.app.01@gmail.com` (`GEMINI_ACCOUNT_LABEL=hydra.app.01@gmail.com`)
- Tier: **PRO** (`current_5h` ~2400 credits, `weekly` ~48k credits)
- Available models: `gemini-auto`, `gemini-helium` ("Everyday help"), `gemini-neon` ("Deeper analysis")

## Models & routing

`extended_thinking` is **boolean-only** in `gemini-webapi==2.1.1` (no effort levels).

| Use case | Model | extended_thinking |
| --- | --- | --- |
| Research | `gemini-auto` | `false` (or `gemini_research`) |
| Guiding | `gemini-helium` | `false` |
| Troubleshooting Help | `gemini-helium` | `true` (live-verified accepted) |
| Planning | `gemini-neon` | `false` |

Aliases: `neon`/`gemini-neon`, `helium`/`gemini-helium`/`everyday-help`, `auto`/`gemini-auto`,
`hydrogen` -> `gemini-helium` (legacy). Unknown names pass through.

## Tools

- `gemini_list_accounts()` (`readOnlyHint: true`) — `{ default, accounts: [{ slug, label, tier, default, enabled, cookie_present }] }` (never leaks cookies or secret file paths).
- `gemini_list_models(account="")` (`readOnlyHint: true`) — account, tier, models, quota.
- `gemini_chat(prompt, model="gemini-neon", extended_thinking=False, temporary=True, timeout_seconds=90, account="")` (`readOnlyHint: false`)
- `gemini_deep_research_plan(prompt, model="gemini-neon", timeout_seconds=90, account="")` (`readOnlyHint: true`)
- `gemini_deep_research_start(prompt, model="gemini-neon", timeout_seconds=900, poll_interval_seconds=10, account="")` (`readOnlyHint: false`) — starts a background `asyncio.Task` and returns `{ job_id, account, model, status: "running" }` immediately (`<5s`). Bounded store: max 50 jobs, 2h TTL.
- `gemini_deep_research_status(job_id)` (`readOnlyHint: true`) — returns `{ job_id, account, model, status, elapsed_seconds, report?, error? }`.
- `gemini_deep_research(prompt, model="gemini-neon", timeout_seconds=900, poll_interval_seconds=10, account="")` (`readOnlyHint: false`) — synchronous; retained for direct loopback/tailnet CLI callers.

## Multi-Account Registry

Configured via `$GEMINI_ACCOUNTS_FILE` (default `/etc/gemini-mcp/accounts.json`, hot-reloaded on mtime/size change). Falls back to legacy `$GEMINI_COOKIE_FILE` + `$GEMINI_COOKIE_PATH` + `$GEMINI_ACCOUNT_LABEL` when absent.

- Slugs must match `^[a-z0-9][a-z0-9_-]{0,31}$`.
- Unknown or disabled explicit `account` fails closed with enabled slugs.
- Omitted/empty `account` resolves to `default`.
- Per-account `asyncio.Lock` and task-local `ContextVar` isolation around `gemini_webapi`'s `_get_cookie_cache_dir` (patched in both `rotate_1psidts` and `get_access_token`).
- Onboard/refresh an account with `auto_capture.py --account <slug> [--label <email>] [--set-default]`.
- Without `--account`, a host with `accounts.json` refreshes the default account's cookie file.

## Service

```
systemctl --user status gemini-mcp-http.service   # PID, active
systemctl --user restart gemini-mcp-http.service  # after server.py / env changes
```

Env: `GEMINI_COOKIE_FILE`, `GEMINI_COOKIE_PATH` (default `cache/`), `GEMINI_ACCOUNT_LABEL`.

## Layer wiring (agent layers only; no dsh-x/dsh-z web restart)

- DSH multica: `dsh-z/data/home/profiles/multica/cordis.patch.yml` -> `mcp-gemini-web` sibling of `mcp-searxng` (`streamable-http`, `http://127.0.0.1:8311/mcp`, timeout 300000). Remote lanes use `http://100.127.245.31:8311/mcp`.
- OpenCode: `/home/ddv/.config/opencode/opencode.jsonc` -> `mcp.gemini-web` (remote, timeout 300000).
- Codebuddy: `codebuddy mcp add -s user -t http gemini-web http://127.0.0.1:8311/mcp` (verified connected).
- Freebuff Desktop + Native: `/home/ddv/.agents/mcp.json` -> `mcpServers.gemini-web` (`type: http`, url), read by both the Desktop orchestrator and the Native CLI.
  - Desktop discovered the connector (`GET http://127.0.0.1:4320/api/mcp/servers` -> `configKey: gemini-web`, `transport: http`, `http://127.0.0.1:8311/mcp`). It stays `enabled: false` / `awaiting_launch_approval` until a human clicks **Approve launch** + **Allow tools** in the Desktop Connectors UI: approval needs the Electron app's consent + secure storage, and the web orchestrator answers `Approving a connector needs the desktop app`. One click per connector, once.
  - Native CLI: `~/.agents` is always trusted (the user's own home dir), so `mcp.json` loads without a prompt. Only repository-scoped `.agents` dirs need `CODEBUFF_TRUST_AGENT_DIRS=1` or `--trust-agents` in non-interactive runs. The native `codebuff` binary is currently unavailable in this environment (missing `tar` module), so the Native path is config-verified, not run-verified.

Local `basalt/qwen4-35b-a3b` inherits gemini-web from DSH and OpenCode. Do not double-mount workspace entry `fd77af6b` on layer-wired agents.

## HTTP-CLI fallback

`/home/ddv/.agents/skills/gemini-web/scripts/gemini_web.py` (stdlib only) speaks MCP Streamable HTTP to the hub (loopback then tailnet). See skill `gemini-web`.

## Acceptance (verified 2026-12-22)

- `gemini_list_models`: account `hydra.app.01@gmail.com`, tier PRO, models auto/helium/neon available (also via the HTTP-CLI helper).
- 4 routes smoke-tested: `auto/false`, `helium/false`, `helium/true`, `neon/false` -> all OK.
- OpenCode: live run logged `mcp connected server=gemini-web tools=4` (opencode 2.5.1). Note: `opencode mcp list` in 2.5.1 still prints "No MCP servers configured" for `mcp.servers` entries — a CLI display bug, the runtime does connect.
- Codebuddy: `codebuddy mcp list` -> `gemini-web: http://127.0.0.1:8311/mcp (HTTP) - Connected`.
- DSH multica: `dsh --profile multica --dump-config` composes `mcp-gemini-web` (`streamable-http`, 127.0.0.1:8311). Live session boot not exercised here (the installed dsh 0.2.2-rc.5 rejects `@multica-ai/dsh-runtime@0.3.0-rc.3`, a pre-existing version mismatch).
- Tailnet: `POST http://100.127.245.31:8311/mcp` initialize -> HTTP 200.
- Freebuff Desktop: connector discovered from `~/.agents/mcp.json`; awaiting the one-click launch/tools approval in the Desktop UI. Freebuff Native: `~/.agents/mcp.json` loads trust-free; `codebuff` binary unavailable here.
