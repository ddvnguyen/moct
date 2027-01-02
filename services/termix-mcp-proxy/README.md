# termix-mcp-proxy

Read-only MCP proxy for Termix's Operations Center (M-1188, Phase 1).

Reuses `createProxyServer` from the sibling `/opt/gh-mcp-proxy` package
(`../gh-mcp-proxy/server.mjs`) for Cloudflare Access JWT validation and
upstream token injection; adds the read-only gate in
`termix-read-policy.mjs`. Default deny: only methods/tools listed in
`read-policy.json` pass; everything else is rejected before reaching
Termix.

## Install layout

Both proxies must sit side by side so the relative import resolves:

```
/opt/gh-mcp-proxy/        # sibling dependency (server.mjs, github-app.mjs)
/opt/termix-mcp-proxy/    # this service (server.mjs, termix-read-policy.mjs, read-policy.json)
```

Install `gh-mcp-proxy` first (its `npm ci` provides `jose`), then this
package. The systemd unit sets `WorkingDirectory=/opt/termix-mcp-proxy`.

## Configuration

`/etc/termix-mcp-proxy/env` (mode `0640`, owned `root:termix-mcp-proxy`):

```bash
HOST=127.0.0.1
PORT=8796
ACCESS_TEAM_DOMAIN=https://ddvcloud.cloudflareaccess.com
ACCESS_AUD=<termix-mcp Access app AUD>
TERMIX_READ_POLICY=/etc/termix-mcp-proxy/read-policy.json
TERMIX_MCP_API_KEY_FILE=/etc/termix-mcp-proxy/api-key
TERMIX_MCP_UPSTREAM=http://100.108.233.103:8095/plugin-api/operations-center/mcp
```

- `TERMIX_MCP_API_KEY_FILE` holds the scoped non-admin `mcp` service
  token (mode `0600`), sourced from Infisical; never in prompts/comments.
- The proxy refuses to start if the Access config, policy manifest, or
  key file is missing/invalid (fail closed).
- Public exposure of `termix-mcp.ddvnguyen.com` is a manual step gated
  on M-1101; there is no `TERMIX_MCP_PUBLIC` flag.

## Read policy

`/etc/termix-mcp-proxy/read-policy.json` (default manifest install path;
override with `TERMIX_READ_POLICY`). Two allow-lists:

- `tools`: read-only tool ids.
- `gated`: change tools held for Termix approval (`ssh-terminal__run-command`,
  `service-manager__start`/`stop`/`restart`). Free-form command input is allowed
  only through `gated`; read-only tools never take it.

A proxy-provided `run_result(runId)` tool is always available and reads
`GET /operations/runs/{id}` with the same key. Add read-only tool ids only
after verifying the real `tools/list` from Termix with the scoped key.
Snippets are fixed `(tool, snippetId, host)` triples with pinned arguments.

## Tests

```bash
cd services/termix-mcp-proxy && npm ci && npm test
```
