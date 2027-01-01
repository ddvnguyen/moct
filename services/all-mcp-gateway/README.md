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

## Guardrails

- Output cap: ~10K tokens (40 KB) host-side cap on the whole `codemode` result —
  `output` items (text and image data), returned `value`, `calls`, and error
  message/stack. `return await tools.x()` cannot flood the caller.
- Worker cap: max 8 concurrent QuickJS workers.
- Per-call timeout: 60s.
- `beforeToolCall` policy (full execution for connected upstreams): nested tool
  calls are allowed for the allow-listed namespaces (`mmx`, `github`, `termix`,
  `grafana`, `searxng`, `stitch`), including writes and admin actions.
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

## Tests

```bash
npm test
```
