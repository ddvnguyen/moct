# dsh-mcp-proxy (M-1246)

`app or agent -> https://dsh-mcp.ddvnguyen.com/mcp -> this service -> dsh-mcp-server-pro on dsh-z`

Pass-through only; tools come from the plugin. `mmx-mcp` is not involved, except that
`../mmx-mcp/auth.mjs` is imported for the client-token check.

Runs as `dsh-mcp-proxy.service` in `ctrl-mcp`, port 8797, code in `/opt/dsh-mcp-proxy`
(`npm ci --omit=dev`). Unit: `deploy/systemd/dsh-mcp-proxy.service`.

`/etc/dsh-mcp-proxy/env` (root only):

| Variable | Meaning |
| --- | --- |
| `DSH_MCP_URL` | Plugin endpoint on the private bridge, `http://10.10.10.254:8790/mcp` |
| `DSH_MCP_TOKEN` | Plugin bearer token |
| `ACCESS_TEAM_DOMAIN` | Same as `mmx-mcp` |
| `ACCESS_AUD` | AUD of the `dsh-mcp.ddvnguyen.com` Access app only |
| `MMX_CLIENT_TOKENS` | Copy of the `mmx-mcp` value; update both when rotating |
| `HOST`, `PORT` | Default `127.0.0.1:8797` |

Test: `npm ci && npm test`.
