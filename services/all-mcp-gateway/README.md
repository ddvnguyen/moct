# all-mcp-gateway

All-in-one Streamable HTTP MCP gateway exposing a constant 3-tool surface
(`search_tools`, `describe_tool`, `codemode`) over connected upstream MCP
servers, powered by `@earendil-works/pi-codemode` (QuickJS WASM sandbox).

## Run

```bash
cd services/all-mcp-gateway && npm ci && npm test
HOST=127.0.0.1 PORT=8799 node server.mjs
```

## Config

- Upstream registry: `/etc/all-mcp/mcpServers.json` (see `mcpServers.example.json`), hot-reloaded.
- Secrets: `/etc/all-mcp/env` (chmod 600), loaded into process.env; entries may use `${ENV_VAR}`.
- Access: `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `MMX_OWNER_EMAILS` (or `ALL_MCP_*`).

## Guardrails

- Output cap: ~10K tokens (40 KB) host-side truncation.
- Worker cap: max 8 concurrent QuickJS workers.
- Per-call timeout: 60s.
- `beforeToolCall` write-gating: read-only namespaces pass; termix/github/dsh gated.
- Auth: Cloudflare Access JWT (403 on invalid) or tailnet client bearer; no creds -> 401 with `WWW-Authenticate: Bearer realm="OAuth"`.

## Tests

```bash
npm test
```
