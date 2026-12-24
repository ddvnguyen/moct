# gh-mcp-proxy

Reverse proxy for GitHub's hosted cloud MCP server, gated by Cloudflare Access.

## Purpose

Exposes the full GitHub MCP (read+write capabilities) at `https://gh-mcp.ddvnguyen.com/mcp` for use with Gemini CLI and other MCP clients. The proxy:

1. Validates Cloudflare Access JWT on every request
2. Injects a fine-grained PAT upstream (GitHub Copilot API)
3. Strips `WWW-Authenticate` to prevent OAuth challenge leakage
4. Streams SSE responses without buffering

## Architecture

```
Gemini → OAuth → Cloudflare Access (gh-mcp.ddvnguyen.com) → tunnel → gh-mcp-proxy (ctrl-mcp:8795) → PAT → api.githubcopilot.com/mcp/x/all
```

## Configuration

Environment variables (stored in `/etc/gh-mcp-proxy/env` on ctrl-mcp, root-only):

- `GITHUB_MCP_PAT` — Fine-grained PAT for GitHub MCP (Contents, PRs, Issues, Actions, Workflows)
- `ACCESS_TEAM_DOMAIN` — Cloudflare Access team domain (e.g., `https://ddvcloud.cloudflareaccess.com`)
- `ACCESS_AUD` — Cloudflare Access application AUD tag (comma-separated for multiple)
- `HOST` — Bind address (default: `127.0.0.1`, but `0.0.0.0` for container bridge)
- `PORT` — Listen port (default: `8795`)

## Deployment

### 1. Create dedicated user (on ctrl-mcp)

```bash
incus exec ctrl-mcp -- useradd -r -s /bin/false -d /var/lib/gh-mcp-proxy gh-mcp-proxy
incus exec ctrl-mcp -- mkdir -p /var/lib/gh-mcp-proxy /opt/gh-mcp-proxy /etc/gh-mcp-proxy
```

### 2. Install service files

```bash
# Copy service code
incus file push services/gh-mcp-proxy/server.mjs ctrl-mcp/opt/gh-mcp-proxy/
incus file push services/gh-mcp-proxy/package.json ctrl-mcp/opt/gh-mcp-proxy/

# Install dependencies
incus exec ctrl-mcp -- bash -c 'cd /opt/gh-mcp-proxy && npm install --production'

# Copy systemd unit
incus file push deploy/systemd/gh-mcp-proxy.service ctrl-mcp/etc/systemd/system/

# Create env file (root-only, owner will populate PAT manually)
incus exec ctrl-mcp -- bash -c 'cat > /etc/gh-mcp-proxy/env <<EOF
HOST=0.0.0.0
PORT=8795
ACCESS_TEAM_DOMAIN=https://ddvcloud.cloudflareaccess.com
ACCESS_AUD=<AUD_TAG_FROM_CLOUDFLARE>
GITHUB_MCP_PAT=<OWNER_WILL_ADD_PAT_HERE>
EOF
chmod 600 /etc/gh-mcp-proxy/env
chown root:root /etc/gh-mcp-proxy/env'
```

### 3. Enable and start service

```bash
incus exec ctrl-mcp -- systemctl daemon-reload
incus exec ctrl-mcp -- systemctl enable gh-mcp-proxy
incus exec ctrl-mcp -- systemctl start gh-mcp-proxy
```

### 4. Configure Cloudflare tunnel

Add public hostname route in Cloudflare Zero Trust dashboard:
- Hostname: `gh-mcp.ddvnguyen.com`
- Path: (leave empty, proxy handles `/mcp`)
- Service: `http://10.10.10.60:8795` (ctrl-mcp container bridge IP)

### 5. Create Cloudflare Access application

- Application name: `GitHub MCP Proxy`
- Session duration: 24 hours (or as preferred)
- Policies: Allow specific emails (e.g., Gemini service account)
- Note the AUD tag for the env file

### 6. Configure Gemini CLI

Add MCP server in Gemini settings:
```json
{
  "mcpServers": {
    "github": {
      "url": "https://gh-mcp.ddvnguyen.com/mcp",
      "transport": "http"
    }
  }
}
```

## Security

- **No secrets in git**: PAT stored only in root-only env file on ctrl-mcp
- **JWT validation**: Every request validated against Cloudflare Access JWKS
- **Header filtering**: Only allow-listed MCP headers forwarded upstream
- **Response stripping**: `WWW-Authenticate` removed to prevent OAuth leakage
- **Network isolation**: Service listens on container bridge, not exposed to host network

## Testing

```bash
cd services/gh-mcp-proxy
npm test
```

## Monitoring

Check service status:
```bash
incus exec ctrl-mcp -- systemctl status gh-mcp-proxy
incus exec ctrl-mcp -- journalctl -u gh-mcp-proxy -f
```

## Troubleshooting

**403 Forbidden**: Check Cloudflare Access JWT validation, ensure `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are correct.

**Upstream errors**: Verify PAT is valid and has required permissions (Contents, PRs, Issues, Actions, Workflows).

**Connection refused**: Check Cloudflare tunnel configuration and that service is listening on `0.0.0.0:8795`.