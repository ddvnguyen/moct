#!/usr/bin/env bash
# M-1188: allow ctrl-mcp (10.10.10.60) to reach the Termix MCP upstream via
# the incus proxy device on server-01 (100.108.233.103:8095 -> ctrl-termix).
# Apply on cachyos-server-01 as root.
set -euo pipefail
ufw allow in on incusbr0 from 10.10.10.60 to 100.108.233.103 port 8095 proto tcp comment 'termix-mcp-proxy -> ctrl-termix MCP via host proxy (M-1188)'
