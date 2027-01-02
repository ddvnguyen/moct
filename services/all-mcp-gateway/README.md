# all-mcp-gateway

All-in-one Streamable HTTP MCP gateway exposing a constant 3-tool surface
(`search_tools`, `describe_tool`, `codemode`) over connected upstream MCP
servers, powered by `@earendil-works/pi-codemode` (QuickJS WASM sandbox).

## Run

```bash
cd services/all-mcp-gateway && npm ci && npm test
HOST=127.0.0.1 PORT=8799 GATE_PORT=8798 node server.mjs
```

## Listeners, tunnel and tailnet access

- **App listener:** `HOST:PORT` (default `127.0.0.1:8799`, loopback only).
  Handles `/mcp` and `/healthz`; accepts Access JWT or loopback/tailnet client bearer.
- **Access gate listener:** `GATE_HOST:GATE_PORT` (default `0.0.0.0:8798`).
  This is the only port exposed outside the container:
  - Cloudflare Tunnel `all-mcp.ddvnguyen.com` -> `ctrl-mcp` `:8798`
    (`cloudflared` connects to `10.10.10.60:8798`) with a `Cf-Access-Jwt-Assertion`.
  - Tailnet MCP clients call `http://<ctrl-mcp tailnet IP>:8798/mcp` with
    `Authorization: Bearer <token>` where the token is configured in
    `MMX_CLIENT_TOKENS` / `ALL_MCP_CLIENT_TOKENS` (format `label:token` or `token`).
  - Requests with no credentials or an invalid JWT/bearer get `403`; the public
    Cloudflare Access edge returns `401` with `WWW-Authenticate: Bearer realm="OAuth"`
    for unauthenticated clients.
- **Fail-closed Access auth:** `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` enable Access
  JWT validation. If they are set and `MMX_OWNER_EMAILS` /
  `ALL_MCP_OWNER_EMAILS` is empty, the server refuses to start (an empty owner
  list never accepts any JWT).

## Config

- Upstream registry: `/etc/all-mcp/mcpServers.json` (see `mcpServers.example.json`), hot-reloaded.
- Secrets: `/etc/all-mcp/env` (chmod 600), loaded into process.env before config is read; entries may use `${ENV_VAR}`.
  `STITCH_API_KEY` is not stored in that file: it is delivered from Infisical (vault) into the
  gateway's environment at service start, and must never be written to `/etc/all-mcp/env` or the repo.
- Unset secrets: an upstream whose `${ENV_VAR}` resolves to unset or empty is skipped
  (logged as `upstream <ns> skipped: unset secret(s) ...`), never connected unauthenticated.
  Other upstreams are unaffected. It connects on the next config reload (the watched
  `mcpServers.json` changing, or a restart) once the secret is present.
- Access: `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `MMX_OWNER_EMAILS` (or `ALL_MCP_*`).
- Listeners: `HOST`, `PORT`, `GATE_HOST`, `GATE_PORT`.

## Stitch Loop upstream (stdio, Bun)

The `stitch` upstream uses the official `@google/stitch` MCP server (v0.14.2) over stdio
via Bun (latest stable v1.5.0), not the V1 HTTP endpoint. The example config uses:

```json
"stitch": {
  "transport": "stdio",
  "command": "/usr/local/bin/bun",
  "args": ["x", "--bun", "@google/stitch@0.14.2", "mcp", "start"],
  "env": {
    "STITCH_API_KEY": "${STITCH_API_KEY}",
    "STITCH_WORKSPACE": "d1343f3a-9b46-4325-9454-5663bd9dcc20",
    "BUN_INSTALL_CACHE_DIR": "/var/cache/all-mcp-bun"
  }
}
```

Notes:
- `STITCH_API_KEY` is referenced as `${STITCH_API_KEY}` so the gateway's secret-skip applies when it is missing.
  Do **not** pass `--api-key` on the CLI (it would leak in `ps`/`/proc`); the Stitch CLI reads `STITCH_API_KEY` from env.
- `STITCH_WORKSPACE` is a non-secret literal (not a `${...}` reference) so it never triggers secret-skip.
- `bun x` is built into `bun` and works even when `bunx` is not symlinked on `PATH`; confirm `which bun` on `ctrl-mcp`.
- `--bun` appears before the package name to force Bun's runtime. If `@google/stitch@0.14.2` hits a Node-only
  incompatibility under Bun v1.5.0, drop `--bun` (`["x", "@google/stitch@0.14.2", "mcp", "start"]`) while still launching via `bun`.
- Pin `@google/stitch@0.14.2` (do not float `@latest`).
- Set a persistent `BUN_INSTALL_CACHE_DIR=/var/cache/all-mcp-bun` (owned by the service user, never `/tmp` or `/root`)
  and pre-warm at deploy time so restarts don't block on registry fetches:
  ```bash
  BUN_INSTALL_CACHE_DIR=/var/cache/all-mcp-bun bun x --bun @google/stitch@0.14.2 --version
  ```

### Infisical runtime secret delivery (ctrl-mcp)

`STITCH_API_KEY` is delivered at service start from Infisical (vault.ddvnguyen.com) and must never be written
to `/etc/all-mcp/env` or committed. As deployed on `ctrl-mcp`:

- `all-mcp-fetch-secrets.sh` (this directory) is installed at `/usr/local/bin/` (`0755 root:root`).
- `/etc/all-mcp/infisical.env` (`0600 root:root`) holds `INFISICAL_URL` (`http://10.10.10.20`), `INFISICAL_CLIENT_ID`,
  `INFISICAL_CLIENT_SECRET`, `INFISICAL_PROJECT_ID`, `INFISICAL_ENV` (`prod`) and `INFISICAL_SECRET_PATH` (`/`).
- Machine identity `all-mcp-stitch-reader`: Universal Auth, `viewer` on project `Infra-MMX`. `viewer` is project-wide
  (every environment), so keep unrelated secrets out of that project or narrow the role first.
- Drop-in `all-mcp-gateway.service.d/stitch.conf`:
  ```ini
  [Service]
  CacheDirectory=all-mcp-bun
  RuntimeDirectory=all-mcp
  Environment=BUN_INSTALL_CACHE_DIR=/var/cache/all-mcp-bun
  Environment=TMPDIR=/var/cache/all-mcp-bun
  ExecStartPre=-+/usr/local/bin/all-mcp-fetch-secrets.sh
  EnvironmentFile=-/run/all-mcp/runtime.env
  KillMode=control-group
  ```
- The Stitch Loop experiment must be on for the service user, or `stitch_dismiss` and the `workspaces` resource are
  unavailable: `/var/lib/all-mcp-gateway/.stitch.json` = `{"yolo":{"loop":true}}` (`stitch enable loop`).
- Do **not** wrap `ExecStart` in `infisical run`: a vault outage would then stop the whole gateway, all upstreams included.
- A stdio child inherits only `PATH`, `HOME`, `TMPDIR`, `LANG` from the gateway; anything else it needs goes in its `env`.
- Fail-soft: when `STITCH_API_KEY` is absent/missing in Infisical, the gateway must still boot and keep other upstreams
  healthy; the `stitch` upstream is skipped by config secret-skip (`upstream stitch skipped: unset secret(s) STITCH_API_KEY`).
  Do not use an Infisical flag that crashes the whole gateway for one optional missing key.
- Secret rotation requires restarting `all-mcp-gateway.service` (no live Infisical polling / env hot-reload).

### Stitch Loop action upstream (`stitch_actions`, stdio, Node)

`stitch-actions.mjs` is a second stdio upstream exposing the Loop REST routes missing from `@google/stitch@0.14.2` (`https://stitch.googleapis.com/v2alpha`, `X-Goog-Api-Key`):

```json
"stitch_actions": {
  "transport": "stdio",
  "command": "/usr/local/bin/node",
  "args": ["/opt/all-mcp-gateway/stitch-actions.mjs"],
  "env": {
    "STITCH_API_KEY": "${STITCH_API_KEY}",
    "STITCH_WORKSPACE": "d1343f3a-9b46-4325-9454-5663bd9dcc20"
  }
}
```

Tools (codemode names `stitch_actions_<tool>`):
- `list_tasks` (`readOnlyHint`), `get_task` (`readOnlyHint`, optional capped/truncated activities)
- `start_task({ solutionId, title?, description?, dryRun?, workspace? })`: refuses if `taskCreated` or any non-archived, non-`FAILED` task references the solution (paginates all tasks, compares last path segment); per-solution in-flight lock
- `send_message({ taskId, content, dryRun?, workspace? })`: posts to `tasks/{taskId}/activities` with `userMessaged` (does **not** use the broken SDK `tasks.sendMessage` route); 8 KB cap; 1/60s and 10/hr per task
- `get_investigation_report({ insightId, workspace? })` (`readOnlyHint`)
- `insight_action({ insightId, action: "undismiss" | "markAsRead", dryRun?, workspace? })`

All write tools support `dryRun: true` (returns `{ dryRun, method, url, body }` with no write request). Every non-read tool call emits a structured `tool_audit` JSON log line in the gateway with `actor`, `namespace`, `tool`, `workspace`, `targetId`, `outcome`, and `status` (never message content).

## Guardrails

- Output cap: ~10K tokens (40 KB) host-side cap on the whole `codemode` result —
  `output` items (text and image data), returned `value`, `calls`, and error
  message/stack. `return await tools.x()` cannot flood the caller.
- Worker cap: max 8 concurrent QuickJS workers.
- Per-call timeout: 60s default; optional `timeout_ms` on `codemode` is capped at `95_000` on the public Access gate (below Cloudflare's 100s read timeout) and `300_000` on loopback/tailnet bearer.
- `beforeToolCall` policy (full execution for connected upstreams): nested tool
  calls are allowed for the allow-listed namespaces (`mmx`, `github`, `termix`,
  `grafana`, `searxng`, `stitch`, `stitch_actions`, `gemini`), including writes and admin actions.
  Authorization boundaries are enforced by Cloudflare Access edge auth and each
  upstream's own token scopes, RBAC or approval gate (for example GitHub PAT
  permissions and Termix approvals). Namespaces not on the allow-list fail
  closed unless their tool declares `annotations.readOnlyHint === true`; add a
  new upstream's namespace to `FULL_ACCESS_NAMESPACES` in `policy.mjs`.
  `describe_tool` returns tool `annotations` so callers can see `readOnlyHint`.
- `store`/`load`: pass the current store map as the `store` argument of the
  `codemode` tool (in its input schema); successful results return
  `storeWrites` (`{ set, delete }`) for the caller to persist and send back on
  the next call. Failed executions report no writes.
- Auth: Cloudflare Access JWT (403 on invalid) or tailnet client bearer; no creds -> 401 with `WWW-Authenticate: Bearer realm="OAuth"` on the app listener, 403 on the gate listener.

## Stitch codemode filtering tip (40 KB cap)

Stitch workspaces can hold large result sets (insights/solutions). Raw unfiltered `stitch_find` responses may exceed
the 40 KB codemode output cap. Filter/summarize inside `codemode` and return only what you need, e.g.:

```js
// Arguments come from describe_tool; the call returns an MCP result, not the payload itself.
const r = await tools.stitch_stitch_find({ /* ... */ });
const data = r.structuredContent ?? JSON.parse(r.content[0].text);
return Object.keys(data); // inspect the shape first, then return only the fields you need
```

(Use `tools.stitch_stitch_find` / the exact names returned by `describe_tool`; codemode names are `${namespace}_${toolName}`.)

## Gemini Web upstream (`gemini`, streamable-http)

The `gemini` upstream points at `gemini-mcp-http.service` on loopback:

```json
"gemini": {
  "transport": "streamable-http",
  "url": "http://127.0.0.1:8311/mcp"
}
```

Tools (codemode names `gemini_<tool>`):
- `gemini_list_accounts` (`readOnlyHint`), `gemini_list_models` (`readOnlyHint`)
- `gemini_chat` (optional `account`, `timeout_seconds` default 90)
- `gemini_deep_research_plan` (`readOnlyHint`, optional `account`, `timeout_seconds` default 90)
- `gemini_deep_research_start` / `gemini_deep_research_status` (async job pair for 5–10m runs that would exceed QuickJS/Cloudflare timeouts)
- `gemini_deep_research` (synchronous; direct loopback/tailnet CLI callers)

Non-read `gemini` calls emit `tool_audit` with `targetId` set to `account` (when provided) and never log prompt text.

## Tests

```bash
npm test
```
