# gh-mcp-proxy

Reverse proxy for GitHub's hosted cloud MCP server, gated by Cloudflare
Access and authenticated upstream with a scoped GitHub App installation
token (bot auth — no PAT).

## Purpose

Exposes the full GitHub MCP (read+write) at
`https://gh-mcp.ddvnguyen.com/mcp` for the Gemini app. The proxy:

1. Validates the Cloudflare Access JWT on every request (team issuer +
   this app's AUD), else `403`
2. Mints (and caches) a GitHub App installation token scoped to
   `GITHUB_MCP_REPOS` × `GITHUB_MCP_PERMISSIONS`, and injects it upstream
3. Forwards only `/mcp` to `https://api.githubcopilot.com/mcp/x/all`, with
   an allow-list of MCP headers only — the Access JWT, cookies, and any
   client-supplied `Authorization` never reach GitHub
4. Strips `WWW-Authenticate`, `Set-Cookie`, and hop-by-hop headers from
   responses; streams SSE unbuffered
5. On an upstream `401`, force-refreshes the token and retries once

## Upstream authentication (GitHub App bot auth)

Same pattern as `multica-x`'s `githubapp.go`: RS256 App JWT
(`iat=now-60`, `exp=now+540`, `iss=appId`) →
`POST /app/installations/{id}/access_tokens` with explicit `repositories`
+ `permissions`. The minter (`github-app.mjs`):

- refuses responses with no repositories or any unrequested repository
- caches in memory, renewing 5 minutes before expiry, singleflight
- never logs the private key, App JWT, token, or mint-failure body

Currently verified live (2026-12-24): App `hydra-z` (ID `3906823`,
installation `136596398`) mints a token scoped to `hydra_vortex` with
`{contents, pull_requests, issues, actions, workflows: write}`; that
token returns `200` on `initialize` and `tools/list` at
`api.githubcopilot.com/mcp/x/all`. Swapping to a narrower App later is
config-only. Repository/permission scoping in every mint is mandatory —
do not drop it, the App's installation grant is broader than this proxy
should ever hold.

## Configuration

`/etc/gh-mcp-proxy/env` on `ctrl-mcp` (mode `0640`, owned `root:gh-mcp-proxy`):

```bash
HOST=0.0.0.0
PORT=8795
ACCESS_TEAM_DOMAIN=https://ddvcloud.cloudflareaccess.com
ACCESS_AUD=98c5eec4450de326e6ca966acc60531903e2d2971973178308a950180f636267
GITHUB_APP_ID=3906823
GITHUB_APP_INSTALLATION_ID=136596398
GITHUB_MCP_REPOS=hydra_vortex
GITHUB_MCP_PERMISSIONS={"contents":"write","pull_requests":"write","issues":"write","actions":"write","workflows":"write"}
```

- `ACCESS_TEAM_DOMAIN` must match `/etc/mmx-mcp/env` on `ctrl-mcp`.
- `GITHUB_MCP_REPOS` (required): comma-separated repository names
  (`owner/name` is also accepted and normalized). Add repos here — no
  redeploy — to widen scope.
- `GITHUB_MCP_PERMISSIONS` (optional): JSON of permission → `read`|`write`.
  Omit the line for the default above; drop `workflows` (or set any
  permission to `read`) to reduce write blast radius.
- `GITHUB_API_BASE` (optional, default `https://api.github.com`).
- The App private key is **not** in the env file: `GITHUB_APP_PRIVATE_KEY_FILE`
  points directly at `/etc/gh-mcp-proxy/github-app.pem` (see the systemd
  unit). The key file, the env file, and `github-app.mjs` are all mode
  `0640`, owned `root:gh-mcp-proxy`, so the service user can read them.
  (For local dev, `GITHUB_APP_PRIVATE_KEY_FILE`/`GITHUB_APP_PRIVATE_KEY`
  env vars in `github-app.mjs` work too.)

  On Incus containers, Incus injects
  `/run/systemd/system/service.d/zzz-lxc-service.conf`, which clears
  `LoadCredential=` and sets `NoNewPrivileges=no`. Because this unit reads
  the key directly, the cleared `LoadCredential=` no longer breaks
  startup, but `NoNewPrivileges` is still reset to `no`. Restore it with
  a drop-in that sorts after Incus's, created on `ctrl-mcp`:

  ```bash
  incus exec ctrl-mcp -- mkdir -p /etc/systemd/system/gh-mcp-proxy.service.d
  printf '[Service]\nNoNewPrivileges=yes\n' | incus exec ctrl-mcp -- tee /etc/systemd/system/gh-mcp-proxy.service.d/zzzz-hardening.conf
  incus exec ctrl-mcp -- systemctl daemon-reload
  ```

  (Once this unit is installed and verified active, the now-redundant
  `10-key-path.conf` drop-in may be removed; `zzzz-hardening.conf` must
  stay on `ctrl-mcp` (and any Incus container), or
  `zzz-lxc-service.conf` silently resets `NoNewPrivileges` to `no`.)

## Deployment

### Owner action: place the App private key (ctrl-mcp)

Copy the `.pem` for the GitHub App onto `ctrl-mcp` yourself so it never
passes through an agent, git, a comment, or a shell history you don't
control:

```bash
# on ctrl-mcp, file already in place at /etc/gh-mcp-proxy/github-app.pem
chown root:gh-mcp-proxy /etc/gh-mcp-proxy/github-app.pem
chmod 640 /etc/gh-mcp-proxy/github-app.pem
```

### 1. Install service files (ctrl-mcp)

```bash
incus exec ctrl-mcp -- useradd -r -s /bin/false -d /var/lib/gh-mcp-proxy gh-mcp-proxy
incus exec ctrl-mcp -- mkdir -p /var/lib/gh-mcp-proxy /opt/gh-mcp-proxy /etc/gh-mcp-proxy
incus file push services/gh-mcp-proxy/server.mjs ctrl-mcp/opt/gh-mcp-proxy/
incus file push services/gh-mcp-proxy/github-app.mjs ctrl-mcp/opt/gh-mcp-proxy/
incus exec ctrl-mcp -- chown root:gh-mcp-proxy /opt/gh-mcp-proxy/github-app.mjs
incus exec ctrl-mcp -- chmod 640 /opt/gh-mcp-proxy/github-app.mjs
incus file push services/gh-mcp-proxy/package.json ctrl-mcp/opt/gh-mcp-proxy/
incus file push services/gh-mcp-proxy/package-lock.json ctrl-mcp/opt/gh-mcp-proxy/
incus exec ctrl-mcp -- bash -c 'cd /opt/gh-mcp-proxy && npm ci --omit=dev'
incus file push deploy/systemd/gh-mcp-proxy.service ctrl-mcp/etc/systemd/system/
```

Create `/etc/gh-mcp-proxy/env` from the Configuration block above
(mode `0640`, owned `root:gh-mcp-proxy`) — note there is no token line
to append later; bot auth needs no per-token secret in the env file.
Set its ownership/permissions the same way:

```bash
incus exec ctrl-mcp -- chown root:gh-mcp-proxy /etc/gh-mcp-proxy/env
incus exec ctrl-mcp -- chmod 640 /etc/gh-mcp-proxy/env
```

### 2. Enable and start

```bash
incus exec ctrl-mcp -- systemctl daemon-reload
incus exec ctrl-mcp -- systemctl enable gh-mcp-proxy
incus exec ctrl-mcp -- systemctl start gh-mcp-proxy
```

The service fails fast (non-zero exit, generic message) if the Access
config, App id/installation, repos, permissions, or key file are
missing/invalid.

## Cloudflare (already configured 2026-12-24 — verify, don't recreate)

- **Access app:** `GH MCP Proxy (server-01)`, domain
  `gh-mcp.ddvnguyen.com`, AUD
  `98c5eec4450de326e6ca966acc60531903e2d2971973178308a950180f636267`
- **Policy:** Owner-only (`ddvnguyen@gmail.com`)
- **Managed OAuth:** enabled, Dynamic Client Registration on, with all
  six Gemini redirect patterns allowed:
  `https://{oauth-redirect,oauth-redirect-sandbox,oauth-redirect-test}.googleusercontent.com/{r,a}/*`
  Update the app via `PUT` (not `PATCH`) and wait 20–60 s for the
  allow-list to propagate before testing.
- **Tunnel:** `Home-Server` tunnel ingress `gh-mcp.ddvnguyen.com` →
  `http://10.10.10.60:8795` (inserted before the `*.ddvnguyen.com`
  catch-all, `originRequest.access` bound to the AUD above). The
  wildcard DNS CNAME already covers the host.

## Configure Gemini (app)

1. Add a custom MCP connector: `https://gh-mcp.ddvnguyen.com/mcp`
2. Leave Client ID and Client Secret empty
3. Sign in through Cloudflare Access (Owner account only)
4. Approve only a sign-in you started

## Verification

- [ ] `GET`/`POST https://gh-mcp.ddvnguyen.com/mcp` unauthenticated → `401`
- [ ] Direct `http://10.10.10.60:8795/mcp` without a JWT → `403`
- [ ] Registering the six Gemini redirects → `201`; a foreign redirect → `400`
- [ ] Authenticated `initialize` → `200`, no `WWW-Authenticate` header
- [ ] `tools/list` shows read and write tools
- [ ] Gemini lists open PRs, reads a PR diff and Actions CI logs on
      `hydra_vortex`, and performs one write (comment on a test issue)
- [ ] No key/token material in git, comments, or the journal
  (`journalctl -u gh-mcp-proxy` shows only generic errors)

## Tests

Real HTTP tests against `server.mjs` (fake JWKS + fake GitHub App API +
fake upstream MCP) plus minter unit tests — run by root CI (`ci` job,
step "Test gh-mcp-proxy"):

```bash
cd services/gh-mcp-proxy && npm ci && npm test
```

## Security notes

- `DELETE /mcp` returns `405`: the hosted MCP is used stateless here,
  there is no session to clean up.
- Write access + untrusted repo text is prompt-injection surface: keep
  `main` protected, and consider dropping `workflows: write` from
  `GITHUB_MCP_PERMISSIONS` (workflow edits can run code on self-hosted
  runners).
- Rollback: `systemctl disable gh-mcp-proxy`, delete the tunnel ingress
  rule and Access app, and remove `/etc/gh-mcp-proxy/github-app.pem`.

## Troubleshooting

- **403**: Access JWT rejected — check `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD`
  match the live Access app, and JWKS is reachable from `ctrl-mcp`.
- **502 Upstream authentication failed**: token mint failed or was
  refused (scope mismatch, App not installed on the repo, permissions
  not granted to the installation). Check App id + installation id,
  that the key file is placed, and `GITHUB_MCP_REPOS`/`PERMISSIONS`.
  The journal error carries only the GitHub status code.
- **Connection refused**: tunnel route or service down — check
  `systemctl status gh-mcp-proxy` and that it listens on `0.0.0.0:8795`.
