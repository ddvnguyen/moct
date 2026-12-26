# server-01 Pocket ID SSO wiring (M-1101)

Live changes captured here (secrets excluded):

- `ctrl-termix/docker-compose.yml` + `sso.env.example`: Termix now loads Pocket ID
  OIDC config via `env_file: [./sso.env]`. Copy `sso.env.example` to `sso.env` and
  fill `OIDC_CLIENT_SECRET` (never commit).
- `ctrl-obs/docker-compose.yml`: Grafana OAuth token/userinfo URLs corrected to
  `/api/oidc/token` and `/api/oidc/userinfo`. Client secret via
  `${GRAFANA_OIDC_CLIENT_SECRET}` (set in the container env, never commit).
- `ufw-sso.sh`: ufw rules allowing 10.10.10.40 (ctrl-termix), 10.10.10.10 (ctrl-ops) and
  10.10.10.20 (ctrl-vault) -> 100.108.233.103:443.

Backups of the pre-change compose files exist on the hosts as `*.bak-m1101-sso`.
